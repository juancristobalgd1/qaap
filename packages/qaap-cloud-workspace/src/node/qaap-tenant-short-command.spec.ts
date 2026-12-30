// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { ChildProcess, execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';
import { captureCheckpointExtracted } from './qaap-agent-conversation-store-thought-brief2';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { QaapConversationWorktreeService } from './qaap-conversation-worktree';
import type { QaapTaskSandbox } from './qaap-task-sandbox';
import { QaapTaskSandboxService } from './qaap-task-sandbox';
import { QAAP_SANDBOX_DIRECT_EXEC_ENV } from './qaap-task-sandbox-direct-exec';
import { QaapTenantSpawnService } from './qaap-tenant-spawn-service';

const TOKEN = 'short-command-spec-token-short-command-spec-token';

class SpecWorktrees extends QaapConversationWorktreeService {
    constructor(tenantSpawn: QaapTenantSpawnService) {
        super();
        Object.assign(this, { tenantSpawn });
    }

    read(cwd: string, args: string[], neutral = false): Promise<string> {
        return this.git(cwd, args, neutral);
    }
}

// The exec server is POSIX only.
(process.platform === 'win32' ? describe.skip : describe)('Short backend commands in a broker-mode task sandbox', function (): void {
    this.timeout(30_000);

    let work: string;
    let repo: string;
    let server: ChildProcess;
    let sandbox: QaapTaskSandbox;
    let box: QaapTaskSandboxService;
    let tenantSpawn: QaapTenantSpawnService;
    let store: QaapAgentConversationStore;
    let ctx: QaapAgentConversationStoreContext;
    /** Commands handed to the exec client, that is, local Node processes started. */
    let clients: string[];
    let savedSwitch: string | undefined;

    const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    const freePort = (): Promise<number> => new Promise(resolve => {
        const probe = net.createServer().listen(0, '127.0.0.1', () => {
            const { port } = probe.address() as net.AddressInfo;
            probe.close(() => resolve(port));
        });
    });
    /** Runs `job` over the backend's connection and then through the exec client. */
    const both = async <T>(job: () => Promise<T>): Promise<{ direct: T; client: T; clientStarts: number }> => {
        const direct = await job();
        expect(clients, 'exec client processes').to.deep.equal([]);
        process.env[QAAP_SANDBOX_DIRECT_EXEC_ENV] = '0';
        const client = await job();
        delete process.env[QAAP_SANDBOX_DIRECT_EXEC_ENV];
        return { direct, client, clientStarts: clients.splice(0).length };
    };

    before(async () => {
        work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-short-command-')));
        repo = path.join(work, 'repo');
        fs.mkdirSync(repo);
        fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
        git('init', '-q', '-b', 'main');
        git('config', 'user.name', 'spec');
        git('config', 'user.email', 'spec@local');
        git('add', '-A');
        git('commit', '-qm', 'init');
        fs.appendFileSync(path.join(repo, 'a.txt'), 'two\n');
        fs.writeFileSync(path.join(repo, 'new.txt'), 'new\n');
        const port = await freePort();
        server = spawn(process.execPath, [path.join(__dirname, 'qaap-task-sandbox-exec-server.js')], {
            env: { PATH: process.env.PATH, HOME: path.join(work, 'home'), QAAP_SANDBOX_EXEC_PORT: String(port) },
            stdio: ['pipe', 'pipe', 'inherit'],
        });
        server.stdin!.end(`${TOKEN}\n`);
        await new Promise<void>(resolve => server.stdout!.once('data', () => resolve()));
        sandbox = { name: 'spec', root: repo, remoteEnv: {}, exec: { host: '127.0.0.1', port, token: TOKEN } } as unknown as QaapTaskSandbox;
    });

    after(() => {
        server.kill('SIGKILL');
        fs.rmSync(work, { recursive: true, force: true });
    });

    beforeEach(() => {
        savedSwitch = process.env[QAAP_SANDBOX_DIRECT_EXEC_ENV];
        delete process.env[QAAP_SANDBOX_DIRECT_EXEC_ENV];
        clients = [];
        box = new QaapTaskSandboxService();
        box.isEnabled = () => true;
        box.sandboxFor = cwd => cwd.startsWith(repo) ? sandbox : undefined;
        const wrap = box.wrapInteractive.bind(box);
        box.wrapInteractive = (target, cwd, file, args, env) => {
            clients.push([file, ...args].join(' '));
            return wrap(target, cwd, file, args, env);
        };
        tenantSpawn = new QaapTenantSpawnService();
        Object.assign(tenantSpawn, { taskSandbox: box });
        store = new QaapAgentConversationStore();
        Object.assign(store, { tenantSpawn });
        ctx = store as unknown as QaapAgentConversationStoreContext;
    });

    afterEach(() => {
        if (savedSwitch === undefined) {
            delete process.env[QAAP_SANDBOX_DIRECT_EXEC_ENV];
        } else {
            process.env[QAAP_SANDBOX_DIRECT_EXEC_ENV] = savedSwitch;
        }
    });

    it('answers as the exec client does: output, failures, input and bytes', async () => {
        const patch = git('diff', '--binary');
        for (const job of [
            () => ctx.readGit(repo, ['status', '--porcelain']),
            () => ctx.readGit(repo, ['rev-parse', '--verify', 'no-such-ref']),
            () => ctx.readGit(repo, ['rev-parse', '--verify', '--quiet', 'no-such-ref']),
            () => ctx.mutatingGit(repo, ['apply', '--check', '-R', '-'], undefined, undefined, patch),
            () => ctx.mutatingGit(repo, ['apply', '--check', '-'], undefined, undefined, patch),
            () => ctx.mutatingGit(repo, ['hash-object', '--stdin'], undefined, undefined, Buffer.from([0, 255, 10, 13])),
            () => store.mutatingGitBuffer(repo, ['diff', '--binary']),
        ]) {
            const { direct, client, clientStarts } = await both<unknown>(job as () => Promise<unknown>);
            // Without output of its own, the message names the command that failed: the client file or git.
            const comparable = (result: unknown): unknown => JSON.parse(JSON.stringify(result), (key, value) =>
                key === 'stderr' && String(value).startsWith('Command failed:') ? 'Command failed' : value);
            expect(comparable(direct)).to.deep.equal(comparable(client));
            expect(clientStarts).to.equal(1);
        }
    });

    it('reports a timeout and too much output as the exec client does', async () => {
        const slow = ['-c', 'alias.wait=!sleep 20', 'wait'];
        const started = Date.now();
        const timeout = await both(() => ctx.mutatingGit(repo, slow, undefined, 300));
        expect(timeout.direct).to.include({ status: null, timedOut: true }); // eslint-disable-line no-null/no-null
        expect(timeout.client).to.include({ status: null, timedOut: true }); // eslint-disable-line no-null/no-null
        expect(Date.now() - started).to.be.lessThan(10_000);
        const large = await both(() => store.mutatingGitBuffer(repo, ['-c', 'alias.much=!yes | head -c 300000', 'much'], undefined, undefined, 100_000));
        for (const { status, stdout } of [large.direct, large.client]) {
            expect(status).to.equal(null); // eslint-disable-line no-null/no-null
            expect(stdout.length).to.equal(100_000);
        }
    });

    it('records the same undo copy without a Node process per command, and leaves the index alone', async () => {
        const index = path.join(repo, '.git', 'index');
        const before = fs.readFileSync(index);
        const { direct, client, clientStarts } = await both(() => captureCheckpointExtracted(ctx, repo, 'conv', 'message', 'label'));
        const tree = (commit: string | undefined): string => git('rev-parse', `${commit}^{tree}`);
        expect(tree(direct?.commit)).to.equal(tree(client?.commit));
        expect(git('show', `${direct!.commit}:new.txt`)).to.equal('new\n');
        expect(git('rev-parse', direct!.ref).trim()).to.equal(direct!.commit);
        expect(fs.readFileSync(index).equals(before)).to.equal(true);
        expect(fs.readdirSync(path.join(repo, '.git')).filter(name => name.startsWith('qaap-ckpt-'))).to.deep.equal([]);
        // cp, add, write-tree, rm, commit-tree and update-ref: one Node process each before.
        expect(clientStarts).to.equal(6);
    });

    it('takes the same turn baseline without a Node process, synchronous reads included', async () => {
        const runner = new QaapAgentTaskRunner();
        Object.assign(runner, { tenantSpawn });
        const { direct, client, clientStarts } = await both(async () => {
            await runner.prefetchTurnContext(repo, undefined);
            const fingerprint = await runner.captureWorktreeFingerprintAsync(repo, undefined, true);
            const baseline = runner.captureWorktreeBaseline(repo, { fingerprint });
            runner.discardTurnContextPrefetch(repo, undefined);
            return baseline;
        });
        expect(direct).to.deep.equal(client);
        expect(direct.worktreeBaselineHead).to.equal(git('rev-parse', 'HEAD').trim());
        expect(direct.worktreeBaselinePaths).to.have.members(['a.txt', 'new.txt']);
        expect(clientStarts).to.be.greaterThan(6);
    });

    it('reads what a posted message needs before posting it, and only for that message', async () => {
        const read = (): unknown => [store.readGitBranch(repo), store.captureGitSha(repo), store.parseGithubRepoFromCwd(repo)];
        const expected = ['main', git('rev-parse', 'HEAD').trim(), undefined];
        const post = await store.readTurnStartGit(repo);
        expect(post!(read)).to.deep.equal(expected);
        expect(clients).to.deep.equal([]);
        expect(read()).to.deep.equal(expected);
        expect(clients).to.have.length(3);
        expect(() => post!(() => { throw new Error('refused'); })).to.throw('refused');
        store.readGitBranch(repo);
        expect(clients).to.have.length(4);
        expect(await store.readTurnStartGit(work)).to.equal(undefined);
    });

    it('gives worktree operations the same answers and errors', async () => {
        const worktrees = new SpecWorktrees(tenantSpawn);
        const failure = (args: string[]): Promise<unknown> => worktrees.read(repo, args).then(() => 'no error', error => [error.code, error.stderr, error.stdout]);
        for (const job of [
            () => worktrees.read(repo, ['rev-parse', 'HEAD']),
            () => worktrees.read(repo, ['config', '--list', '--show-origin'], true),
            () => failure(['rev-parse', '--verify', 'no-such-ref']),
        ]) {
            const { direct, client, clientStarts } = await both<unknown>(job);
            expect(direct).to.deep.equal(client);
            expect(clientStarts).to.equal(1);
        }
    });

    it('never runs a command outside the sandbox it chose', async () => {
        const gone = { ...sandbox, exec: { host: '127.0.0.1', port: await freePort(), token: TOKEN } };
        let asked = 0;
        // The sandbox ends while the backend connects: from then on nothing owns the folder.
        box.sandboxFor = () => asked++ < 2 ? gone : undefined;
        const result = await ctx.mutatingGit(repo, ['update-ref', 'refs/heads/outside', 'HEAD']);
        expect(result.status).to.equal(126);
        expect(clients).to.have.length(1);
        expect(git('for-each-ref', 'refs/heads/outside')).to.equal('');
    });
});
