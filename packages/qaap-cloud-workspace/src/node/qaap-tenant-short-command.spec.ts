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
import { computeTreeDiff } from '@theia/qaap-shared-core/lib/node/qaap-git-tree-diff';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import { QaapAgentConversationSseBatcher } from '../common/qaap-agent-conversation-sse-batcher';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';
import { runGitAsync, type QaapGitRunResult } from './qaap-agent-conversation-store-git';
import { captureCheckpointExtracted } from './qaap-agent-conversation-store-thought-brief2';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import type { TurnPrefetchCall, TurnPrefetchResult } from './qaap-agent-turn-context-prefetch';
import { QaapConversationWorktreeService } from './qaap-conversation-worktree';
import type { QaapTaskSandbox } from './qaap-task-sandbox';
import { QaapTaskSandboxService } from './qaap-task-sandbox';
import { QAAP_SANDBOX_DIRECT_EXEC_ENV } from './qaap-task-sandbox-direct-exec';
import { encodeQaapSandboxFrame, QaapSandboxFrame, QaapSandboxFrameDecoder } from './qaap-task-sandbox-exec-protocol';
import { headHasNoFiles, readDirtyWorkspace } from './qaap-task-workspace-dirty';
import { QaapTenantSpawnService } from './qaap-tenant-spawn-service';

const TOKEN = 'short-command-spec-token-short-command-spec-token';

class SpecRunner extends QaapAgentTaskRunner {
    override runPrefetchCall(call: TurnPrefetchCall): Promise<TurnPrefetchResult> {
        return super.runPrefetchCall(call);
    }
}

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

    it('never takes a stopped command for a finished one, whatever the sandbox reports', async () => {
        // A command that ends well just as it is stopped: the rest of its output is dropped, its exit code is still 0.
        const fake = net.createServer(socket => {
            const decoder = new QaapSandboxFrameDecoder();
            let requested = false;
            socket.on('error', () => undefined);
            socket.on('data', chunk => {
                if (!requested) {
                    requested = true;
                    chunk = chunk.subarray(chunk.indexOf(10) + 1);
                }
                if (decoder.push(chunk).some(({ type }) => type === QaapSandboxFrame.Signal)) {
                    socket.write(encodeQaapSandboxFrame(QaapSandboxFrame.Stdout, '?? dirty.txt\0'));
                    socket.end(encodeQaapSandboxFrame(QaapSandboxFrame.Exit, JSON.stringify({ code: 0, signal: null }))); // eslint-disable-line no-null/no-null
                }
            });
        });
        await new Promise<void>(resolve => fake.listen(0, '127.0.0.1', () => resolve()));
        const lost = { ...sandbox, exec: { host: '127.0.0.1', port: (fake.address() as net.AddressInfo).port, token: TOKEN } };
        box.sandboxFor = () => lost;
        const read = (cwd: string, args: readonly string[]): ReturnType<typeof ctx.mutatingGit> => ctx.mutatingGit(cwd, [...args], undefined, 100);
        try {
            expect(await read(repo, ['status'])).to.include({ status: null, timedOut: true, stdout: '' }); // eslint-disable-line no-null/no-null
            // Where no output means that nothing changed.
            expect(await computeTreeDiff(repo, 'HEAD', 'HEAD', read)).to.equal(undefined);
            expect((await readDirtyWorkspace(repo, read)).kind).to.equal('unknown');
            expect(await headHasNoFiles(repo, read)).to.equal(false);
            const runner = new SpecRunner();
            Object.assign(runner, { tenantSpawn });
            const status = await runner.runPrefetchCall({ kind: 'git', cwd: repo, file: 'git', args: ['status'], maxBuffer: 1024 });
            expect(status.status).to.equal(null); // eslint-disable-line no-null/no-null
            expect(status.error).to.be.instanceOf(Error);
        } finally {
            fake.close();
        }
    });

    it('takes the baseline from the files on disk when the sandbox did not answer the reads made ahead', async () => {
        const runner = new QaapAgentTaskRunner();
        Object.assign(runner, { tenantSpawn });
        const broken = net.createServer(socket => { socket.on('error', () => undefined).once('data', () => socket.destroy()); });
        await new Promise<void>(resolve => broken.listen(0, '127.0.0.1', () => resolve()));
        const lost = { ...sandbox, exec: { host: '127.0.0.1', port: (broken.address() as net.AddressInfo).port, token: TOKEN } };
        const connected = box.sandboxFor;
        try {
            box.sandboxFor = () => lost;
            await runner.prefetchTurnContext(repo, undefined);
            box.sandboxFor = connected;
            const fingerprint = await runner.captureWorktreeFingerprintAsync(repo, undefined, true);
            const baseline = runner.captureWorktreeBaseline(repo, { fingerprint });
            expect(baseline.worktreeBaselinePaths).to.have.members(['a.txt', 'new.txt']);
            expect(baseline.worktreeBaselineHead).to.equal(git('rev-parse', 'HEAD').trim());
            expect(baseline.worktreeBaselineStatus).to.contain('new.txt');
            expect(baseline.worktreeBaselineFingerprint).to.be.a('string');
        } finally {
            runner.discardTurnContextPrefetch(repo, undefined);
            broken.close();
        }
    });

    it('waits only once for a sandbox that stopped answering while a turn starts', async () => {
        const runner = new QaapAgentTaskRunner();
        Object.assign(runner, { tenantSpawn });
        const listen = async (onRequest: (socket: net.Socket) => void): Promise<net.Server> => {
            const fake = net.createServer(socket => { socket.on('error', () => undefined).once('data', () => onRequest(socket)); });
            await new Promise<void>(resolve => fake.listen(0, '127.0.0.1', () => resolve()));
            return fake;
        };
        const at = (fake: net.Server): QaapTaskSandbox =>
            ({ ...sandbox, exec: { host: '127.0.0.1', port: (fake.address() as net.AddressInfo).port, token: TOKEN } });
        const dropping = await listen(socket => socket.destroy());
        const silent = await listen(() => undefined);
        const connected = box.sandboxFor;
        try {
            box.sandboxFor = () => at(dropping);
            await runner.prefetchTurnContext(repo, undefined);
            box.sandboxFor = () => at(silent);
            clients.splice(0);
            const baseline = runner.captureWorktreeBaseline(repo, { fingerprint: undefined });
            runner.readGitStatusSnapshot(repo, baseline.worktreeBaselineStatus);
            runner.buildRecentlyChangedFiles(repo);
            expect(clients, 'reads that block the backend').to.have.length(1);
            // Unknown, as after a timeout: never an empty list of changes.
            expect(baseline).to.not.have.any.keys('worktreeBaselinePaths', 'worktreeBaselineHead', 'worktreeBaselineStatus');
            // Only for that turn, and only for what it reads to start.
            box.sandboxFor = connected;
            expect(runner.listWorktreeChanges(repo)).to.have.length(2);
            runner.endTurnStartReads(repo);
            expect(runner.captureWorktreeBaseline(repo, { fingerprint: undefined }).worktreeBaselinePaths).to.have.members(['a.txt', 'new.txt']);
        } finally {
            runner.discardTurnContextPrefetch(repo, undefined);
            dropping.close();
            silent.close();
        }
    });

    describe('posting a message', () => {
        let gates: Promise<unknown>[];

        const answer = (stdout: string): QaapGitRunResult => ({ status: 0, stdout, stderr: '' });
        const conversation = (id: string): QaapAgentConversation => store.conversations.get(id)!;
        const post = (id: string, content: string): void => {
            store.postUserMessage(id, content, 'claude', undefined, true, undefined, undefined, undefined, undefined, undefined, 'parallel');
        };

        beforeEach(() => {
            gates = [];
            Object.assign(store, {
                persist: async () => undefined,
                sseBatcher: new QaapAgentConversationSseBatcher(() => undefined),
                isKnownAgentId: () => true,
                resolveTurnAgent: () => 'claude',
                modelForTurnAgent: () => undefined,
                captureCheckpoint: async () => undefined,
                taskRunner: {
                    create: (_request: unknown, _owner: unknown, options: { spawnGate: Promise<unknown> }) => {
                        gates.push(options.spawnGate);
                        return { id: `task-${gates.length}`, state: 'running' };
                    },
                    get: (id: string) => ({ id, state: 'running' }),
                    listAgents: () => [],
                },
            });
            store.conversations.set('c', { id: 'c', cwd: repo, agentId: 'claude', title: 't', status: 'idle', createdAt: 1, updatedAt: 1, messages: [] });
        });

        it('stores it at once, in order, however slow the sandbox is, and starts the agent once the commit is known', async () => {
            const waiting: (() => void)[] = [];
            const head = git('rev-parse', 'HEAD').trim();
            store.readGit = (_cwd, args) => new Promise(resolve => waiting.push(() => resolve(answer(
                args[0] === 'remote' ? 'https://github.com/o/r.git\n' : args.includes('--abbrev-ref') ? 'main\n' : `${head}\n`))));
            post('c', 'first');
            post('c', 'second');
            expect(conversation('c').messages.map(message => message.content)).to.deep.equal(['first', 'second']);
            // Stop finds the turns through these.
            expect([...store.taskToConversation.keys()]).to.deep.equal(['task-1', 'task-2']);
            expect(clients, 'reads that block the backend').to.deep.equal([]);
            let started = false;
            const start = gates[0].then(() => { started = true; });
            await new Promise(resolve => setTimeout(resolve, 50));
            expect(started).to.equal(false);
            waiting.forEach(resolve => resolve());
            await start;
            expect(store.taskToConversation.get('task-1')!.startSha).to.equal(head);
            expect(conversation('c').linkedPullRequest).to.include({ owner: 'o', repo: 'r', branch: 'main' });
            expect(conversation('c').messages.map(message => message.content)).to.deep.equal(['first', 'second']);
        });

        it('links the branch late without counting it as activity after a Stop', async () => {
            const waiting: (() => void)[] = [];
            store.readGit = (_cwd, args) => args.includes('--is-inside-work-tree') ? Promise.resolve(answer('false'))
                : new Promise(resolve => waiting.push(() => resolve(answer(args[0] === 'remote' ? 'https://github.com/o/r.git\n' : 'main\n'))));
            post('c', 'first');
            const stoppedAt = 1_000;
            store.conversations.set('c', { ...conversation('c'), status: 'idle', updatedAt: stoppedAt });
            waiting.forEach(resolve => resolve());
            await gates[0];
            expect(conversation('c').linkedPullRequest?.branch).to.equal('main');
            expect(conversation('c').updatedAt).to.equal(stoppedAt);
        });

        it('does not hold the agent back for longer than a synchronous read would', async () => {
            // The turn's own reads get no answer; the undo copy's question does.
            store.readGit = (_cwd, args) => args.includes('--is-inside-work-tree') ? Promise.resolve(answer('false')) : new Promise(() => undefined);
            const started = Date.now();
            post('c', 'first');
            await gates[0];
            expect(Date.now() - started).to.be.within(3_500, 6_000);
            expect(store.taskToConversation.get('task-1')!.startSha).to.equal(undefined);
        });

        it('starts the turn also when it cannot be told who owns the folder', () => {
            box.sandboxFor = () => { throw new Error('gone'); };
            post('c', 'first');
            expect(conversation('c').status).to.equal('streaming');
            expect([...store.taskToConversation.keys()]).to.deep.equal(['task-1']);
        });

        it('reads the same synchronously outside a sandbox', () => {
            box.sandboxFor = () => undefined;
            post('c', 'first');
            expect(store.taskToConversation.get('task-1')!.startSha).to.equal(git('rev-parse', 'HEAD').trim());
        });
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

    it('does not start watchPorts when running short commands via startInSandboxDirectly', async () => {
        let watchCalls = 0;
        box.watchPorts = () => { watchCalls++; };
        const result = await ctx.readGit(repo, ['rev-parse', 'HEAD']);
        expect(result.status).to.equal(0);
        expect(watchCalls).to.equal(0);
    });
});

describe('Commands of the backend whose time ran out while the event loop was busy', function (): void {
    this.timeout(20_000);

    const block = (milliseconds: number): void => {
        const end = Date.now() + milliseconds;
        while (Date.now() < end) { /* the command ends and its timeout passes meanwhile */ }
    };

    it('are not reported as finished without output', async () => {
        const tenantSpawn = { wrapGitForTenant: (_cwd: string, args: string[]) => ({ file: 'git', args }) };
        const runner = new SpecRunner();
        Object.assign(runner, { tenantSpawn });
        const store = runGitAsync('git', ['--version'], { cwd: os.tmpdir(), timeoutMs: 1_000 });
        const ahead = runner.runPrefetchCall({ kind: 'git', cwd: os.tmpdir(), file: 'git', args: ['--version'], maxBuffer: 1024 });
        block(4_200);
        const [first, second] = await Promise.all([store, ahead]);
        for (const { status, stdout } of [first, second]) {
            expect(status === 0 && stdout === '').to.equal(false);
        }
        expect(first.status === 0 || first.timedOut).to.equal(true);
    });
});
