// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { ChildProcess, execFileSync } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { QaapDevcontainerResolver } from './qaap-devcontainer-config';
import { QaapTaskSandboxBroker } from './qaap-task-sandbox-broker';
import { QaapTaskSandbox, QaapTaskSandboxService } from './qaap-task-sandbox';
import type { QaapTaskSandboxBrokerClient } from './qaap-task-sandbox-broker-client';
import {
    qaapTaskSandboxBrokerContainerName,
    type QaapTaskSandboxBrokerListed,
    type QaapTaskSandboxBrokerSandbox,
} from './qaap-task-sandbox-broker-protocol';
import { QaapTenantSpawnService } from './qaap-tenant-spawn-service';
import {
    QaapAgentBackgroundJobService,
    type QaapAgentBackgroundJobSpawned,
    type QaapAgentBackgroundJobSpawnRequest,
} from './qaap-agent-background-job-service';

/** Records every Docker CLI call instead of running it; `inspect` misses until a `run` happened. */
class FakeDockerSandboxService extends QaapTaskSandboxService {
    readonly calls: string[][] = [];
    readonly envs: Array<NodeJS.ProcessEnv | undefined> = [];
    readonly running = new Set<string>();
    /** `-v` destinations of each running container, as `docker inspect` would list its mounts. */
    readonly mounts = new Map<string, string[]>();
    builtImages = new Set<string>();
    psOutput = '';
    /** Per-command gates: a docker call of that command waits until the gate resolves. */
    readonly gates = new Map<string, Promise<void>>();

    protected override async docker(args: string[], _timeoutMs?: number, env?: NodeJS.ProcessEnv): Promise<string> {
        this.calls.push(args);
        this.envs.push(env);
        const [command] = args;
        await this.gates.get(command);
        if (command === 'run') {
            const name = args[args.indexOf('--name') + 1];
            this.running.add(name);
            this.mounts.set(name, args.flatMap((arg, i) => args[i - 1] === '-v' ? [arg.split(':')[1]] : []));
            return 'container-id\n';
        }
        if (command === 'inspect') {
            const name = args[args.length - 1];
            if (!this.running.has(name)) {
                throw new Error('No such object');
            }
            if (args.some(arg => arg.includes('.Mounts'))) {
                return (this.mounts.get(name) ?? []).map(destination => `${destination}\n`).join('');
            }
            return 'true\n';
        }
        if (command === 'image') {
            if (!this.builtImages.has(args[args.length - 1])) {
                throw new Error('No such image');
            }
            return 'sha256:x\n';
        }
        if (command === 'rm') {
            this.running.delete(args[args.length - 1]);
        }
        if (command === 'ps') {
            return this.psOutput;
        }
        return '';
    }

    callsOf(command: string): string[][] {
        return this.calls.filter(call => call[0] === command);
    }

    nameForRoot(root: string): string {
        return this.containerName(root);
    }

    hasPendingRoot(root: string): boolean {
        return this.pending.has(root);
    }
}

/** A promise plus its resolver, to hold a fake docker command until the spec releases it. */
const gate = (): { promise: Promise<void>; open: () => void } => {
    let open!: () => void;
    const promise = new Promise<void>(resolve => { open = resolve; });
    return { promise, open };
};

const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'sandbox-spec', GIT_AUTHOR_EMAIL: 'sandbox@spec',
    GIT_COMMITTER_NAME: 'sandbox-spec', GIT_COMMITTER_EMAIL: 'sandbox@spec',
};
const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: gitEnv });

type TestReapBroker = Pick<QaapTaskSandboxBrokerClient, 'create' | 'destroy' | 'list'>;

class BrokerReapSandboxService extends QaapTaskSandboxService {
    rootKeyComputations = 0;

    constructor(broker: TestReapBroker) {
        super();
        Object.defineProperty(this, 'broker', { value: broker });
        Object.defineProperty(this, 'devcontainers', { value: { plan: () => ({ kind: 'base' }) } });
    }

    override async resolveWorktreeRoot(cwd: string): Promise<string> {
        return cwd;
    }

    override async listPorts(): Promise<number[]> {
        return [];
    }

    brokerNameFor(root: string): string {
        const previousNamespace = process.env.QAAP_DOCKER_NAMESPACE;
        try {
            process.env.QAAP_DOCKER_NAMESPACE = 'stg';
            const name = new QaapTaskSandboxBroker().containerName('alice', root);
            expect(name).to.equal(qaapTaskSandboxBrokerContainerName('alice', root, { QAAP_DOCKER_NAMESPACE: 'stg' }));
            return name;
        } finally {
            if (previousNamespace === undefined) {
                delete process.env.QAAP_DOCKER_NAMESPACE;
            } else {
                process.env.QAAP_DOCKER_NAMESPACE = previousNamespace;
            }
        }
    }

    protected override sandboxNameForRoot(root: string): string {
        this.rootKeyComputations++;
        return super.sandboxNameForRoot(root);
    }

    get liveIndexSize(): number {
        return this.liveSandboxNameCounts.size;
    }

    get pendingRootCount(): number {
        return this.pending.size;
    }
}

describe('QaapTaskSandboxService platform support', () => {

    it('is unsupported on Windows hosts and refuses to start a sandbox there', async () => {
        const service = new FakeDockerSandboxService();
        expect(service.isSupported('linux')).to.equal(true);
        expect(service.isSupported('darwin')).to.equal(true);
        expect(service.isSupported('win32')).to.equal(false);
        service.isSupported = () => false;
        let error: Error | undefined;
        await service.acquire({ taskId: 't1', cwd: os.tmpdir() }).catch((caught: Error) => { error = caught; });
        expect(error?.message).to.contain('not supported');
        expect(service.calls).to.deep.equal([]);
        expect(service.sandboxFor(os.tmpdir())).to.equal(undefined);
    });
});

describe('QaapTaskSandboxService', function (): void {
    this.timeout(20_000);

    const saved: Record<string, string | undefined> = {};
    const setEnv = (values: Record<string, string | undefined>): void => {
        for (const [key, value] of Object.entries(values)) {
            if (!(key in saved)) {
                saved[key] = process.env[key];
            }
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    };

    let scratch: string;
    let repo: string;
    let worktreeA: string;
    let worktreeB: string;
    let home: string;

    before(function (): void {
        // Task sandboxes are unsupported on Windows hosts (see QaapTaskSandboxService.isSupported):
        // Linux containers cannot bind `C:\...` paths at the same path, and on Windows runners
        // fs.realpathSync keeps 8.3 short names (RUNNER~1) that git's --show-toplevel expands.
        if (process.platform === 'win32') {
            this.skip();
        }
        scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-sandbox-spec-')));
        repo = path.join(scratch, 'repo');
        fs.mkdirSync(repo);
        git(repo, 'init', '-q');
        fs.writeFileSync(path.join(repo, 'README.md'), 'spec\n');
        git(repo, 'add', '-A');
        git(repo, 'commit', '-qm', 'init');
        worktreeA = path.join(scratch, 'worktrees', 'a');
        worktreeB = path.join(scratch, 'worktrees', 'b');
        git(repo, 'worktree', 'add', '-q', '-b', 'qaap/worktree/a', worktreeA);
        git(repo, 'worktree', 'add', '-q', '-b', 'qaap/worktree/b', worktreeB);
        home = path.join(scratch, 'home');
        fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
        fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
    });

    after(() => {
        if (scratch) {
            fs.rmSync(scratch, { recursive: true, force: true });
        }
    });

    beforeEach(() => {
        setEnv({
            QAAP_TASK_SANDBOX: '1',
            QAAP_TASK_SANDBOX_IMAGE: 'qaap-base:test',
            QAAP_TASK_SANDBOX_LINGER_MS: '0',
            QAAP_TASK_SANDBOX_ON_END: undefined,
            QAAP_TASK_SANDBOX_TOOLCHAIN: undefined,
            QAAP_TASK_SANDBOX_HOME_DIRS: undefined,
            QAAP_TASK_SANDBOX_OWNER: undefined,
            QAAP_DOCKER_NAMESPACE: undefined,
        });
    });

    afterEach(() => {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
            delete saved[key];
        }
    });

    it('is off unless QAAP_TASK_SANDBOX is 1/true', () => {
        const service = new FakeDockerSandboxService();
        expect(service.isEnabled({})).to.equal(false);
        expect(service.isEnabled({ QAAP_TASK_SANDBOX: '0' })).to.equal(false);
        expect(service.isEnabled({ QAAP_TASK_SANDBOX: 'true' })).to.equal(true);
    });

    it('gives each worktree its own hardened container holding only that worktree', async () => {
        const service = new FakeDockerSandboxService();
        const a = await service.acquire({ taskId: 't1', cwd: path.join(worktreeA), env: { HOME: home }, uid: 20001, gid: 20002 });
        const b = await service.acquire({ taskId: 't2', cwd: worktreeB, env: { HOME: home }, uid: 20001, gid: 20002 });
        expect(a.name).to.not.equal(b.name);
        expect(a.created && b.created).to.equal(true);
        const runs = service.callsOf('run');
        expect(runs).to.have.length(2);
        const run = runs[0];
        const binds = run.flatMap((arg, i) => run[i - 1] === '-v' ? [arg] : []);
        const common = fs.realpathSync(path.join(repo, '.git'));
        expect(binds).to.include(`${worktreeA}:${worktreeA}:rw`);
        expect(binds).to.include(`${common}:${common}:rw`);
        // Metadata the backend later runs git over is read-only inside the sandbox.
        expect(binds).to.include(`${path.join(common, 'config')}:${path.join(common, 'config')}:ro`);
        expect(binds).to.include(`${path.join(common, 'hooks')}:${path.join(common, 'hooks')}:ro`);
        expect(binds).to.include(`${path.join(worktreeA, '.git')}:${path.join(worktreeA, '.git')}:ro`);
        expect(binds.some(bind => bind.startsWith(`${path.join(common, 'worktrees', 'a')}/commondir:`) && bind.endsWith(':ro'))).to.equal(true);
        // Neither the other worktree nor the main checkout is mounted.
        expect(binds.some(bind => bind.startsWith(worktreeB) || bind.startsWith(`${repo}:`))).to.equal(false);
        expect(binds).to.include(`${path.join(home, '.claude')}:/tmp/qaap-home/.claude:rw`);
        // Pi keeps its `/login` providers in ~/.pi/agent/auth.json; without it every Pi task says "No API key".
        expect(binds).to.include(`${path.join(home, '.pi')}:/tmp/qaap-home/.pi:rw`);
        expect(run).to.include.members(['--init', '--read-only']);
        expect(run.join(' ')).to.contain('--cap-drop ALL').and.to.contain('--security-opt no-new-privileges:true')
            .and.to.contain('--user 20001:20002').and.to.contain('--network bridge');
        expect(run[run.indexOf('--entrypoint') + 2]).to.equal('qaap-base:test');
    });

    it('binds a backend-owned shared dir read-write at its identical path (Codex gate overlay)', async () => {
        const service = new FakeDockerSandboxService();
        const sandbox = await service.acquire({ taskId: 't1', cwd: worktreeA, env: { HOME: home }, uid: 20001, gid: 20002 });
        const shared = sandbox.sharedRoot!;
        expect(shared).to.be.a('string');
        // Canonical: Codex keys hook trust by the realpath of hooks.json, inside and outside alike.
        expect(shared).to.equal(fs.realpathSync(shared));
        const run = service.callsOf('run')[0];
        const binds = run.flatMap((arg, i) => run[i - 1] === '-v' ? [arg] : []);
        // Same path inside and outside. Read-write: Codex writes sessions and a refreshed login into its
        // CODEX_HOME; the gate files are protected by ownership (root-owned sticky base), not by the mount.
        expect(binds).to.include(`${shared}:${shared}:rw`);
        const stat = fs.lstatSync(shared);
        expect(stat.isDirectory()).to.equal(true);
        expect(stat.mode & 0o777).to.equal(0o755);
        if (process.getuid) {
            expect(stat.uid).to.equal(process.getuid());
        }
    });

    it('recreates a running sandbox that predates the shared dir, and reuses one that has it', async () => {
        const first = new FakeDockerSandboxService();
        const created = await first.acquire({ taskId: 't1', cwd: worktreeA, env: { HOME: home } });
        // A backend restart finds the container still running: reused as is when it has the bind.
        const restarted = new FakeDockerSandboxService();
        restarted.running.add(created.name);
        restarted.mounts.set(created.name, first.mounts.get(created.name)!);
        const reused = await restarted.acquire({ taskId: 't2', cwd: worktreeA, env: { HOME: home } });
        expect(reused.created).to.equal(false);
        expect(restarted.callsOf('run')).to.have.length(0);
        // One from before this change lacks it: a bind cannot be added to a live container, so it is recreated.
        const legacy = new FakeDockerSandboxService();
        legacy.running.add(created.name);
        legacy.mounts.set(created.name, [worktreeA]);
        const recreated = await legacy.acquire({ taskId: 't3', cwd: worktreeA, env: { HOME: home } });
        expect(recreated.created).to.equal(true);
        expect(legacy.callsOf('rm').map(call => call[call.length - 1])).to.include(created.name);
        expect(legacy.callsOf('run')).to.have.length(1);
        expect(recreated.sharedRoot).to.equal(created.sharedRoot);
    });

    it('shares the tenant config root in broker mode (the broker binds it at the same path)', async () => {
        class BrokerSandboxService extends FakeDockerSandboxService {
            override mode(): 'broker' {
                return 'broker';
            }
            protected override requireBroker(): any {
                return {
                    create: async (args: { root: string }) => ({
                        name: 'qaap-sbx-broker', root: args.root, host: 'qaap-sbx-broker', port: 7000, token: 'tok',
                        image: 'qaap-base:test', imageKind: 'base', startupMs: 1, created: true, backendHost: '172.24.0.50',
                    }),
                };
            }
            protected override async seedPortBaseline(): Promise<void> { /* no exec server here */ }
        }
        setEnv({ QAAP_TENANT_CONFIG_ROOT: '/home/theia/.qaap/' });
        const sandbox = await new BrokerSandboxService().acquire({ taskId: 't1', cwd: worktreeA, env: { HOME: home } });
        expect(sandbox.sharedRoot).to.equal('/home/theia/.qaap');
        setEnv({ QAAP_TENANT_CONFIG_ROOT: undefined });
        const without = await new BrokerSandboxService().acquire({ taskId: 't2', cwd: worktreeB, env: { HOME: home } });
        expect(without.sharedRoot).to.equal(undefined);
    });

    it('shares one container between tasks of the same worktree and ends it after the last release', async () => {
        const service = new FakeDockerSandboxService();
        const [first, second] = await Promise.all([
            service.acquire({ taskId: 't1', cwd: worktreeA }),
            service.acquire({ taskId: 't2', cwd: path.join(worktreeA, '.') }),
        ]);
        expect(first.name).to.equal(second.name);
        expect(service.callsOf('run')).to.have.length(1);
        service.release('t1');
        expect(service.callsOf('rm')).to.have.length(0);
        service.release('t2');
        await new Promise(resolve => setImmediate(resolve));
        expect(service.callsOf('rm')).to.deep.equal([['rm', '-f', first.name]]);
        expect(service.sandboxFor(worktreeA)).to.equal(undefined);
    });

    it('archives instead of destroying when QAAP_TASK_SANDBOX_ON_END=archive', async () => {
        setEnv({ QAAP_TASK_SANDBOX_ON_END: 'archive' });
        const service = new FakeDockerSandboxService();
        const sandbox = await service.acquire({ taskId: 't1', cwd: worktreeA });
        service.release('t1');
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(service.callsOf('stop')[0]).to.deep.equal(['stop', '-t', '5', sandbox.name]);
        expect(service.callsOf('rename')[0][2]).to.match(new RegExp(`^${sandbox.name}-archived-\\d+$`));
        expect(service.callsOf('rm')).to.have.length(0);
    });

    it('keeps the sandbox for the linger period so a follow-up turn reuses it', async () => {
        setEnv({ QAAP_TASK_SANDBOX_LINGER_MS: '60000' });
        const service = new FakeDockerSandboxService();
        const sandbox = await service.acquire({ taskId: 't1', cwd: worktreeA });
        service.release('t1');
        const again = await service.acquire({ taskId: 't2', cwd: worktreeA });
        expect(again).to.equal(sandbox);
        expect(service.callsOf('run')).to.have.length(1);
        await service.end(sandbox.root);
    });

    it('keeps a sandbox held by a background job alive after its task is released, and ends it once the job lets go', async () => {
        const service = new FakeDockerSandboxService();
        const sandbox = await service.acquire({ taskId: 't1', cwd: worktreeA });
        expect(service.hold('qaaq-bg:c1:bg-1', path.join(worktreeA, '.'))).to.equal(sandbox);
        service.release('t1');
        await new Promise(resolve => setImmediate(resolve));
        expect(service.callsOf('rm')).to.have.length(0);
        expect(service.sandboxFor(worktreeA)).to.equal(sandbox);
        service.release('qaaq-bg:c1:bg-1');
        await new Promise(resolve => setImmediate(resolve));
        expect(service.callsOf('rm')).to.deep.equal([['rm', '-f', sandbox.name]]);
    });

    it('a hold cancels a pending linger end, never creates a sandbox, and a held sandbox is reused instead of replaced', async () => {
        setEnv({ QAAP_TASK_SANDBOX_LINGER_MS: '60000' });
        const service = new FakeDockerSandboxService();
        expect(service.hold('qaaq-bg:c1:bg-1', worktreeA)).to.equal(undefined);
        expect(service.callsOf('run')).to.have.length(0);
        const sandbox = await service.acquire({ taskId: 't1', cwd: worktreeA });
        service.release('t1'); // linger timer armed
        expect(service.hold('qaaq-bg:c1:bg-1', worktreeA)).to.equal(sandbox);
        // A later turn of the same worktree joins the held sandbox: no new container (direct run or broker
        // create, where a spare would be adopted) can replace the one the job runs in.
        const again = await service.acquire({ taskId: 't2', cwd: worktreeA });
        expect(again).to.equal(sandbox);
        expect(service.callsOf('run')).to.have.length(1);
        service.release('t2');
        service.release('qaaq-bg:c1:bg-1');
        expect(service.callsOf('rm')).to.have.length(0); // lingering again, as after any last release
        await service.end(sandbox.root);
    });

    it('routes a cwd to the sandbox of its worktree, never a sibling', async () => {
        const service = new FakeDockerSandboxService();
        const a = await service.acquire({ taskId: 't1', cwd: worktreeA });
        fs.mkdirSync(path.join(worktreeA, 'src'), { recursive: true });
        expect(service.sandboxFor(path.join(worktreeA, 'src'))?.name).to.equal(a.name);
        expect(service.sandboxFor(worktreeB)).to.equal(undefined);
        expect(service.sandboxFor(`${worktreeA}-other`)).to.equal(undefined);
        await service.end(a.root);
    });

    it('passes variables to exec by name only and sets the sandbox PATH and HOME itself', async () => {
        const service = new FakeDockerSandboxService();
        const sandbox = await service.acquire({ taskId: 't1', cwd: worktreeA });
        const wrapped = service.wrapExec(sandbox, worktreeA, '/bin/sh', ['-c', 'qaiq'], {
            ANTHROPIC_API_KEY: 'sk-secret', PATH: '/host/bin', HOME: '/Users/host', DOCKER_HOST: 'unix:///x',
        }, 'x1');
        expect(wrapped.file).to.equal('docker');
        const joined = wrapped.args.join(' ');
        expect(joined).to.not.contain('sk-secret');
        expect(wrapped.args).to.include('ANTHROPIC_API_KEY');
        expect(joined).to.not.contain('/host/bin').and.to.not.contain('/Users/host').and.to.not.contain('DOCKER_HOST');
        expect(joined).to.contain('HOME=/tmp/qaap-home').and.to.contain(`-w ${worktreeA} ${sandbox.name} /tmp/.qaap-exec/run x1 /bin/sh -c qaiq`);
        // Backend-staged CLI wrapper dirs below `<sharedRoot>/.qaap-delegation/` stay on PATH (for devcontainers without /usr/local/bin/qaaq-*).
        const stagedBin = `${sandbox.sharedRoot}/.qaap-delegation/qaap-agent-prompt-delegation-bg-bin-123`;
        const withStaged = service.wrapExec(sandbox, worktreeA, '/bin/sh', ['-c', 'qaaq-bg status'], {
            PATH: `${stagedBin}:/host/bin:${sandbox.sharedRoot}/.qaap-delegation/../escape`,
        }, 'x2');
        const pathArg = withStaged.args.find(arg => arg.startsWith('PATH='));
        expect(pathArg).to.satisfy((value: string) => value.startsWith(`PATH=${stagedBin}:`));
        expect(pathArg).to.not.contain('/host/bin').and.to.not.contain('escape');
        // Secrets are never part of the container's persisted create-time config either.
        expect(service.callsOf('run')[0].join(' ')).to.not.contain('ANTHROPIC_API_KEY');
        await service.end(sandbox.root);
    });

    it('runs the exec client under a trap that kills the in-container process group on TERM', async () => {
        const service = new FakeDockerSandboxService();
        const sandbox = await service.acquire({ taskId: 't1', cwd: worktreeA });
        const launches: Array<{ file: string; args: string[]; options: { env: NodeJS.ProcessEnv } }> = [];
        service.spawnInSandbox(sandbox, 'npm', ['run', 'dev'], { cwd: worktreeA, env: { TASK_TOKEN: 't' }, stdio: ['ignore', 'pipe', 'pipe'] },
            (file, args, options) => {
                launches.push({ file, args, options: options as { env: NodeJS.ProcessEnv } });
                return new EventEmitter() as ChildProcess;
            });
        const [launch] = launches;
        expect(launch.file).to.equal('/bin/sh');
        expect(launch.args[1]).to.contain('trap').and.to.contain('TERM INT HUP');
        const execId = launch.args[launch.args.indexOf('/tmp/.qaap-exec/run') + 1];
        expect(launch.args.slice(3, 6)).to.deep.equal(['docker', sandbox.name, service.killScript(execId)]);
        expect(service.killScript(execId)).to.contain(`/tmp/.qaap-exec/${execId}.pid`).and.to.contain('kill -TERM -"$p"');
        expect(launch.args.slice(-3)).to.deep.equal(['npm', 'run', 'dev']);
        // The docker CLI itself gets the backend PATH; the task's own variables still reach it by name.
        expect(launch.options.env.PATH).to.equal(process.env.PATH);
        expect(launch.options.env.TASK_TOKEN).to.equal('t');
        await service.end(sandbox.root);
    });

    it('reaps only its own orphans and archives past their TTL, never another backend\'s live sandboxes', async () => {
        setEnv({ QAAP_TASK_SANDBOX_OWNER: 'backend-a' });
        const service = new FakeDockerSandboxService();
        const live = await service.acquire({ taskId: 't1', cwd: worktreeA });
        expect(service.callsOf('run')[0]).to.include('com.qaap.task-sandbox.owner=backend-a');
        const now = Date.parse('2026-10-16T12:00:00Z');
        const hour = 60 * 60_000;
        service.psOutput = [
            `${live.name}\trunning\tbackend-a`,
            'qaap-task-aaaaaaaaaaaa\trunning\tbackend-a',
            'qaap-task-dddddddddddd\texited\tbackend-a',
            'qaap-task-eeeeeeeeeeee\trunning\tbackend-b',
            `qaap-task-bbbbbbbbbbbb-archived-${now - hour}\texited\tbackend-b`,
            // Created long ago but archived one hour ago: the TTL counts from the archive time.
            `qaap-task-ffffffffffff-archived-${now - hour}\texited\tbackend-a`,
            `qaap-task-cccccccccccc-archived-${now - 25 * hour}\texited\tbackend-b`,
            'someone-else\trunning\tbackend-a',
        ].join('\n');
        expect(await service.reapOrphans(now)).to.equal(3);
        expect(service.callsOf('rm').map(call => call[2])).to.deep.equal([
            'qaap-task-aaaaaaaaaaaa', 'qaap-task-dddddddddddd', `qaap-task-cccccccccccc-archived-${now - 25 * hour}`,
        ]);
        await service.end(live.root);
    });

    it('waits for a direct rm already in flight before creating a resumed sandbox', async () => {
        setEnv({ QAAP_TASK_SANDBOX: '1', QAAP_TENANT_BACKEND_MODE: undefined, QAAP_TASK_SANDBOX_OWNER: 'backend-a' });
        const service = new FakeDockerSandboxService();
        service.resolveWorktreeRoot = async cwd => cwd;
        const removal = gate();
        service.gates.set('rm', removal.promise);
        const root = worktreeA;
        const name = service.nameForRoot(root);
        service.psOutput = `${name}\trunning\tbackend-a\t${root}`;

        const reaping = service.reapOrphans();
        await new Promise(resolve => setImmediate(resolve));
        expect(service.callsOf('rm')).to.have.length(1);
        const acquiring = service.acquire({ taskId: 'resumed-direct', cwd: root });
        for (let attempt = 0; attempt < 20 && !service.hasPendingRoot(root); attempt++) {
            await new Promise(resolve => setImmediate(resolve));
        }
        expect(service.callsOf('run')).to.have.length(0);
        expect(service.hasPendingRoot(root)).to.equal(false);
        removal.open();

        expect(await reaping).to.equal(1);
        expect((await acquiring).name).to.equal(name);
        expect(service.callsOf('run')).to.have.length(1);
        await service.end(root);
    });

    it('does not destroy a resumed sandbox acquired while the broker list is pending', async () => {
        setEnv({ QAAP_TENANT_BACKEND_MODE: '1', QAAP_TENANT_LOGIN: 'alice' });
        let listStarted!: () => void;
        let finishList!: (sandboxes: QaapTaskSandboxBrokerListed[]) => void;
        const listingStarted = new Promise<void>(resolve => { listStarted = resolve; });
        const listing = new Promise<QaapTaskSandboxBrokerListed[]>(resolve => { finishList = resolve; });
        const destroyed: string[] = [];
        let sandbox!: QaapTaskSandboxBrokerSandbox;
        const service = new BrokerReapSandboxService({
            isEnabled: () => true,
            create: async () => sandbox,
            destroy: async ({ name }) => { destroyed.push(name); },
            list: () => {
                listStarted();
                return listing;
            },
        } as TestReapBroker);
        sandbox = {
            name: service.brokerNameFor(worktreeA), root: worktreeA, image: 'qaap-base', imageKind: 'base', created: false,
            startupMs: 0, host: '127.0.0.1', port: 4321, token: 'test-token',
        };

        const reaping = service.reapOrphans();
        await listingStarted;
        expect(process.env.QAAP_DOCKER_NAMESPACE).to.equal(undefined);
        const resumed = await service.acquire({ taskId: 'resumed', cwd: worktreeA });
        expect(resumed.name).to.equal(sandbox.name);
        finishList([{ name: sandbox.name, root: worktreeA, running: true, archived: false }]);

        expect(await reaping).to.equal(0);
        expect(destroyed).to.deep.equal([]);
        expect(service.sandboxFor(worktreeA)?.name).to.equal(sandbox.name);
        await service.end(worktreeA);
        expect((await service.acquire({ taskId: 'after-end', cwd: worktreeA })).name).to.equal(sandbox.name);
        await service.end(worktreeA);
    });

    it('keeps an acquisition already pending before the broker list starts', async () => {
        setEnv({ QAAP_TENANT_BACKEND_MODE: '1', QAAP_TENANT_LOGIN: 'alice' });
        const create = gate();
        let createStarted!: () => void;
        const creationStarted = new Promise<void>(resolve => { createStarted = resolve; });
        const destroyed: string[] = [];
        let sandbox!: QaapTaskSandboxBrokerSandbox;
        const service = new BrokerReapSandboxService({
            isEnabled: () => true,
            create: async () => {
                createStarted();
                await create.promise;
                return sandbox;
            },
            destroy: async ({ name }) => { destroyed.push(name); },
            // After a broker restart, an adopted spare may advertise an empty or placeholder root.
            list: async () => [{ name: sandbox.name, root: '', running: true, archived: false }],
        } as TestReapBroker);
        sandbox = {
            name: service.brokerNameFor(worktreeA), root: worktreeA, image: 'qaap-base', imageKind: 'base', created: false,
            startupMs: 0, host: '127.0.0.1', port: 4321, token: 'test-token',
        };

        const acquiring = service.acquire({ taskId: 'resumed', cwd: worktreeA });
        await creationStarted;
        expect(await service.reapOrphans()).to.equal(0);
        create.open();
        expect((await acquiring).name).to.equal(sandbox.name);
        expect(destroyed).to.deep.equal([]);
        await service.end(worktreeA);
    });

    it('rechecks liveness after an earlier orphan removal yields', async () => {
        setEnv({ QAAP_TENANT_BACKEND_MODE: '1', QAAP_TENANT_LOGIN: 'alice' });
        const orphan = 'qaap-task-first-orphan';
        let sandbox!: QaapTaskSandboxBrokerSandbox;
        const removal = gate();
        let removalStarted!: () => void;
        const removalHasStarted = new Promise<void>(resolve => { removalStarted = resolve; });
        const destroyed: string[] = [];
        const service = new BrokerReapSandboxService({
            isEnabled: () => true,
            create: async () => sandbox,
            destroy: async ({ name }) => {
                destroyed.push(name);
                if (name === orphan) {
                    removalStarted();
                    await removal.promise;
                }
            },
            list: async () => [
                { name: orphan, root: worktreeB, running: true, archived: false },
                { name: sandbox.name, root: worktreeA, running: true, archived: false },
            ],
        } as TestReapBroker);
        sandbox = {
            name: service.brokerNameFor(worktreeA), root: worktreeA, image: 'qaap-base', imageKind: 'base', created: false,
            startupMs: 0, host: '127.0.0.1', port: 4321, token: 'test-token',
        };

        const reaping = service.reapOrphans();
        await removalHasStarted;
        expect((await service.acquire({ taskId: 'resumed', cwd: worktreeA })).name).to.equal(sandbox.name);
        removal.open();

        expect(await reaping).to.equal(1);
        expect(destroyed).to.deep.equal([orphan]);
        await service.end(worktreeA);
    });

    it('waits for an in-flight orphan destroy before starting a resumed acquisition', async () => {
        setEnv({ QAAP_TENANT_BACKEND_MODE: '1', QAAP_TENANT_LOGIN: 'alice' });
        let sandbox!: QaapTaskSandboxBrokerSandbox;
        let unrelatedSandbox!: QaapTaskSandboxBrokerSandbox;
        const removal = gate();
        let removalStarted!: () => void;
        const removalHasStarted = new Promise<void>(resolve => { removalStarted = resolve; });
        let removed = false;
        const createdRoots: string[] = [];
        const service = new BrokerReapSandboxService({
            isEnabled: () => true,
            create: async ({ root }) => {
                createdRoots.push(root);
                if (root === worktreeA) {
                    expect(removed).to.equal(true);
                    return sandbox;
                }
                return unrelatedSandbox;
            },
            destroy: async () => {
                removalStarted();
                await removal.promise;
                removed = true;
            },
            // An empty root has the same fallback behavior as stale placeholder metadata.
            list: async () => [{ name: sandbox.name, root: '', running: true, archived: false }],
        } as TestReapBroker);
        sandbox = {
            name: service.brokerNameFor(worktreeA), root: worktreeA, image: 'qaap-base', imageKind: 'base', created: false,
            startupMs: 0, host: '127.0.0.1', port: 4321, token: 'test-token',
        };
        unrelatedSandbox = {
            name: service.brokerNameFor(worktreeB), root: worktreeB, image: 'qaap-base', imageKind: 'base', created: false,
            startupMs: 0, host: '127.0.0.1', port: 4322, token: 'other-token',
        };

        const reaping = service.reapOrphans();
        await removalHasStarted;
        expect((await service.acquire({ taskId: 'independent', cwd: worktreeB })).name).to.equal(unrelatedSandbox.name);
        const acquiring = service.acquire({ taskId: 'resumed', cwd: worktreeA });
        await new Promise(resolve => setImmediate(resolve));
        expect(createdRoots).to.deep.equal([worktreeB]);
        removal.open();

        expect(await reaping).to.equal(1);
        expect((await acquiring).name).to.equal(sandbox.name);
        expect(createdRoots).to.deep.equal([worktreeB, worktreeA]);
        await service.end(worktreeB);
        await service.end(worktreeA);
    });

    it('reaps a genuine orphan after a failed acquisition clears its pending entry', async () => {
        setEnv({ QAAP_TENANT_BACKEND_MODE: '1', QAAP_TENANT_LOGIN: 'alice' });
        const orphan = 'qaap-task-orphan';
        const destroyed: string[] = [];
        const service = new BrokerReapSandboxService({
            isEnabled: () => true,
            create: async () => { throw new Error('broker create failed'); },
            destroy: async ({ name }) => { destroyed.push(name); },
            list: async () => [{ name: orphan, root: worktreeB, running: true, archived: false }],
        } as TestReapBroker);

        await service.acquire({ taskId: 'failed', cwd: worktreeA }).then(
            () => expect.fail('acquisition should fail'),
            error => expect(error.message).to.equal('broker create failed'),
        );
        expect(await service.reapOrphans()).to.equal(1);
        expect(destroyed).to.deep.equal([orphan]);
    });

    it('does not count a failed destroy and retries the remaining orphan later', async () => {
        setEnv({ QAAP_TENANT_BACKEND_MODE: '1', QAAP_TENANT_LOGIN: 'alice' });
        let fail = true;
        let destroys = 0;
        const service = new BrokerReapSandboxService({
            isEnabled: () => true,
            create: async () => { throw new Error('not used'); },
            destroy: async () => {
                destroys++;
                if (fail) {
                    throw new Error('broker destroy failed');
                }
            },
            list: async () => [{ name: 'qaap-task-orphan', root: '', running: true, archived: false }],
        } as TestReapBroker);

        expect(await service.reapOrphans()).to.equal(0);
        fail = false;
        expect(await service.reapOrphans()).to.equal(1);
        expect(destroys).to.equal(2);
    });

    it('checks a large stale-root broker listing against the live-name index without rescanning roots', async () => {
        setEnv({ QAAP_TENANT_BACKEND_MODE: '1', QAAP_TENANT_LOGIN: 'alice', QAAP_DOCKER_NAMESPACE: undefined });
        const pendingCreate = gate();
        const pendingCount = 1_000;
        let startedCreates = 0;
        const service = new BrokerReapSandboxService({
            isEnabled: () => true,
            create: async () => {
                startedCreates++;
                await pendingCreate.promise;
                throw new Error('test cancellation');
            },
            destroy: async () => undefined,
            list: async () => Array.from({ length: pendingCount }, (_, index) => ({
                name: `stg-qaap-task-${index.toString(16).padStart(12, '0')}`,
                root: '', running: true, archived: false,
            })),
        } as TestReapBroker);

        const acquires = Array.from({ length: pendingCount }, (_, index) => service.acquire({
            taskId: `cancel-${index}`, cwd: `/fixture/obsolete/${index}`,
        }).catch(() => undefined));
        for (let attempt = 0; attempt < 100 && startedCreates < pendingCount; attempt++) {
            await new Promise(resolve => setImmediate(resolve));
        }
        expect(startedCreates).to.equal(pendingCount);
        expect(service.rootKeyComputations).to.equal(pendingCount);
        expect(await service.reapOrphans()).to.equal(pendingCount);
        expect(service.rootKeyComputations).to.equal(pendingCount);

        pendingCreate.open();
        await Promise.all(acquires);
        expect(service.rootKeyComputations).to.equal(pendingCount);
        expect(service.liveIndexSize).to.equal(0);
        expect(service.pendingRootCount).to.equal(0);
    });

    it('never registers a task released while its sandbox was still starting, and ends the sandbox', async () => {
        const service = new FakeDockerSandboxService();
        const run = gate();
        service.gates.set('run', run.promise);
        const acquiring = service.acquire({ taskId: 't1', cwd: worktreeA });
        await new Promise(resolve => setTimeout(resolve, 50));
        service.release('t1'); // cancelled during startup
        run.open();
        const sandbox = await acquiring;
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(service.callsOf('rm')).to.deep.equal([['rm', '-f', sandbox.name]]);
        expect(service.sandboxFor(worktreeA)).to.equal(undefined);
    });

    it('waits for an end in flight instead of reusing the container being removed', async () => {
        const service = new FakeDockerSandboxService();
        const first = await service.acquire({ taskId: 't1', cwd: worktreeA });
        const rm = gate();
        service.gates.set('rm', rm.promise);
        service.release('t1');
        const next = service.acquire({ taskId: 't2', cwd: worktreeA });
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(service.callsOf('run')).to.have.length(1); // still waiting for rm
        service.gates.delete('rm');
        rm.open();
        const second = await next;
        expect(second.created).to.equal(true);
        expect(second).to.not.equal(first);
        expect(service.callsOf('run')).to.have.length(2);
        await service.end(second.root);
    });

    it('awaits the removal of every live sandbox on a graceful stop', async () => {
        const service = new FakeDockerSandboxService();
        await service.acquire({ taskId: 't1', cwd: worktreeA });
        await service.acquire({ taskId: 't2', cwd: worktreeB });
        const rm = gate();
        service.gates.set('rm', rm.promise);
        let stopped = false;
        const stopping = service.onStop().then(() => { stopped = true; });
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(stopped).to.equal(false);
        rm.open();
        await stopping;
        expect(service.callsOf('rm')).to.have.length(2);
    });

    it('forwards only the allocated preview port, never the inherited PORT', async () => {
        const service = new FakeDockerSandboxService();
        const sandbox = await service.acquire({ taskId: 't1', cwd: worktreeA });
        const forwarded: number[] = [];
        service.forwardPort = async (_sandbox, containerPort) => { forwarded.push(containerPort); return containerPort; };
        const launch = (): ChildProcess => new EventEmitter() as ChildProcess;
        service.spawnInSandbox(sandbox, 'npm', ['start'], { cwd: worktreeA, env: { PORT: '4873' }, stdio: ['ignore', 'pipe', 'pipe'] }, launch);
        service.spawnInSandbox(sandbox, 'npm', ['run', 'dev'], { cwd: worktreeA, env: { PORT: '4873', QAAP_PREVIEW_PORT: '5180' }, stdio: ['ignore', 'pipe', 'pipe'] }, launch);
        expect(forwarded).to.deep.equal([5180]);
        await service.end(sandbox.root);
    });

    describe('forwarded port ownership (QaapDevPreviewForwardedPorts)', () => {
        afterEach(() => setEnv({ QAAP_TENANT_BACKEND_MODE: undefined, QAAP_TENANT_LOGIN: undefined }));

        it('names the login the sandbox was created for, scoped to its own worktree', async () => {
            setEnv({ QAAP_TENANT_BACKEND_MODE: undefined, QAAP_TENANT_LOGIN: undefined });
            const service = new FakeDockerSandboxService();
            const sandbox = await service.acquire({ taskId: 't1', cwd: worktreeA, ownerLogin: 'Alice' });
            const port = await service.forwardPort(sandbox, 5180);
            try {
                expect(service.ownerOf(port)).to.equal('alice');
                expect(service.ownerOf(port, path.join(worktreeA, 'web'))).to.equal('alice');
                expect(service.ownerOf(port, worktreeB)).to.equal(undefined);
                expect(service.ownerOf(port + 1 === 65536 ? port - 1 : port + 1)).to.equal(undefined);
            } finally {
                await service.end(sandbox.root);
            }
            expect(service.ownerOf(port)).to.equal(undefined);
        });

        it('has no owner for a sandbox created without a login on a shared backend', async () => {
            setEnv({ QAAP_TENANT_BACKEND_MODE: undefined, QAAP_TENANT_LOGIN: undefined });
            const service = new FakeDockerSandboxService();
            const sandbox = await service.acquire({ taskId: 't1', cwd: worktreeA });
            const port = await service.forwardPort(sandbox, 5180);
            try {
                expect(service.ownerOf(port, worktreeA)).to.equal(undefined);
            } finally {
                await service.end(sandbox.root);
            }
        });

        it('serves the pinned tenant in a tenant backend, and nobody when the sandbox names someone else', async () => {
            const service = new FakeDockerSandboxService();
            const unnamed = await service.acquire({ taskId: 't1', cwd: worktreeA });
            const foreign = await service.acquire({ taskId: 't2', cwd: worktreeB, ownerLogin: 'mallory' });
            const unnamedPort = await service.forwardPort(unnamed, 5180);
            const foreignPort = await service.forwardPort(foreign, 5181);
            try {
                setEnv({ QAAP_TENANT_BACKEND_MODE: '1', QAAP_TENANT_LOGIN: 'Alice' });
                expect(service.ownerOf(unnamedPort, worktreeA)).to.equal('alice');
                expect(service.ownerOf(foreignPort, worktreeB)).to.equal(undefined);
                setEnv({ QAAP_TENANT_LOGIN: undefined });
                expect(service.ownerOf(unnamedPort, worktreeA)).to.equal(undefined);
            } finally {
                setEnv({ QAAP_TENANT_BACKEND_MODE: undefined, QAAP_TENANT_LOGIN: undefined });
                await service.end(unnamed.root);
                await service.end(foreign.root);
            }
        });
    });

    describe('preview forwarder release (QaapDevPreviewForwardedPorts.releasePreviewPort)', () => {
        const freePort = async (): Promise<number> => {
            const probe = net.createServer();
            await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', () => resolve()));
            const port = (probe.address() as net.AddressInfo).port;
            await new Promise<void>(resolve => probe.close(() => resolve()));
            return port;
        };
        const canBind = async (port: number): Promise<boolean> => {
            const probe = net.createServer();
            const bound = await new Promise<boolean>(resolve => {
                probe.once('error', () => resolve(false));
                probe.listen(port, '127.0.0.1', () => resolve(true));
            });
            if (bound) {
                await new Promise<void>(resolve => probe.close(() => resolve()));
            }
            return bound;
        };
        const waitForForward = async (service: QaapTaskSandboxService, port: number): Promise<void> => {
            for (let attempt = 0; attempt < 100 && service.ownerOf(port) === undefined; attempt++) {
                await new Promise(resolve => setTimeout(resolve, 10));
            }
        };
        const expectedPorts = (service: QaapTaskSandboxService, root: string): Map<number, Set<number>> =>
            (service as unknown as { entries: Map<string, { expectedPorts: Map<number, Set<number>> }> }).entries.get(root)!.expectedPorts;

        beforeEach(() => setEnv({ QAAP_TENANT_BACKEND_MODE: undefined, QAAP_TENANT_LOGIN: undefined, QAAP_TASK_SANDBOX_PORT_WATCH_MS: '600000' }));

        it('closes the forwarder opened for its owner\'s preview and forgets the expected port', async () => {
            const service = new FakeDockerSandboxService();
            const sandbox = await service.acquire({ taskId: 't1', cwd: worktreeA, ownerLogin: 'alice' });
            const port = await freePort();
            try {
                service.expectPreviewPort(sandbox, port);
                await waitForForward(service, port);
                expect(await canBind(port)).to.equal(false);

                service.releasePreviewPort(port, 'Alice');

                expect(service.ownerOf(port)).to.equal(undefined);
                expect(expectedPorts(service, sandbox.root).has(port)).to.equal(false);
                await new Promise(resolve => setTimeout(resolve, 20));
                expect(await canBind(port)).to.equal(true);
                // The next run of the preview on this port is forwarded again.
                service.expectPreviewPort(sandbox, port);
                await waitForForward(service, port);
                expect(service.ownerOf(port)).to.equal('alice');
            } finally {
                await service.end(sandbox.root);
            }
        });

        it('never closes it for another owner, or when the sandbox owner is unknown', async () => {
            const service = new FakeDockerSandboxService();
            const owned = await service.acquire({ taskId: 't1', cwd: worktreeA, ownerLogin: 'alice' });
            const unowned = await service.acquire({ taskId: 't2', cwd: worktreeB });
            // The kernel picks each port and the forwarder keeps it, so no other process can take it between a probe and
            // the bind (the freePort() probe left that window, and a lost bind surfaced as "undefined" owners here).
            const ownedPort = await service.forwardPort(owned, 5180, 0, 'preview');
            const unownedPort = await service.forwardPort(unowned, 5181, 0, 'preview');
            try {
                service.expectPreviewPort(owned, ownedPort);
                service.expectPreviewPort(unowned, unownedPort);

                service.releasePreviewPort(ownedPort, 'bob');
                service.releasePreviewPort(unownedPort, 'alice');
                service.releasePreviewPort(unownedPort, '');

                expect(service.ownerOf(ownedPort)).to.equal('alice');
                expect(expectedPorts(service, owned.root).has(ownedPort)).to.equal(true);
                expect(expectedPorts(service, unowned.root).has(unownedPort)).to.equal(true);
                expect(await canBind(unownedPort)).to.equal(false);
            } finally {
                await service.end(owned.root);
                await service.end(unowned.root);
            }
        });

        it('keeps a forwarder the terminal port watcher or a direct forward also uses', async () => {
            const service = new FakeDockerSandboxService();
            const sandbox = await service.acquire({ taskId: 't1', cwd: worktreeA, ownerLogin: 'alice' });
            const shared = await freePort();
            const manual = await freePort();
            try {
                // A server started from the terminal was forwarded first; the preview then expects it.
                await service.forwardPort(sandbox, shared, shared, 'watch');
                service.expectPreviewPort(sandbox, shared);
                service.releasePreviewPort(shared, 'alice');
                expect(service.ownerOf(shared)).to.equal('alice');
                expect(expectedPorts(service, sandbox.root).has(shared)).to.equal(false);
                expect(await canBind(shared)).to.equal(false);

                // A forward that never was a preview's is not the preview's to close.
                await service.forwardPort(sandbox, manual, manual);
                service.releasePreviewPort(manual, 'alice');
                expect(service.ownerOf(manual)).to.equal('alice');
            } finally {
                await service.end(sandbox.root);
            }
        });
    });

    it('passes the devcontainer remoteEnv to exec by name, under the task\'s own variables', async () => {
        const service = new FakeDockerSandboxService();
        const base = await service.acquire({ taskId: 't1', cwd: worktreeA });
        const sandbox = { ...base, remoteEnv: { REMOTE_TOKEN: 'r-secret', SHARED: 'remote' } };
        const wrapped = service.wrapExec(sandbox, worktreeA, 'env', [], { SHARED: 'task' }, 'x1');
        expect(wrapped.args.join(' ')).to.not.contain('r-secret');
        expect(wrapped.args).to.include('REMOTE_TOKEN');
        const env = service.execClientEnv(sandbox, { SHARED: 'task' });
        expect(env.REMOTE_TOKEN).to.equal('r-secret');
        expect(env.SHARED).to.equal('task');
        await service.end(base.root);
    });

    it('uses a devcontainer image, and falls back to the base image while a Dockerfile build runs', async () => {
        const service = new FakeDockerSandboxService();
        fs.mkdirSync(path.join(worktreeB, '.devcontainer'), { recursive: true });
        fs.writeFileSync(path.join(worktreeB, '.devcontainer', 'devcontainer.json'),
            '{ // comment\n "image": "mcr.microsoft.com/devcontainers/javascript-node:22", "containerEnv": {"FOO": "bar"}, "postCreateCommand": "npm ci", }');
        const withImage = await service.acquire({ taskId: 't1', cwd: worktreeB });
        expect(withImage.imageKind).to.equal('image');
        const run = service.callsOf('run')[0];
        expect(run).to.include('mcr.microsoft.com/devcontainers/javascript-node:22');
        // containerEnv goes to `docker run` by name; its value travels in the CLI's env, not on the argv.
        expect(run[run.indexOf('FOO') - 1]).to.equal('-e');
        expect(run.join(' ')).to.not.contain('FOO=bar');
        expect(service.envs[service.calls.indexOf(run)]?.FOO).to.equal('bar');
        expect(run).to.not.include('--read-only');
        expect(service.callsOf('exec').some(call => call.includes('npm ci'))).to.equal(true);
        await service.end(withImage.root);

        fs.writeFileSync(path.join(worktreeB, '.devcontainer', 'devcontainer.json'), '{ "build": { "dockerfile": "Dockerfile" } }');
        fs.writeFileSync(path.join(worktreeB, '.devcontainer', 'Dockerfile'), 'FROM node:22\n');
        const cold = await service.acquire({ taskId: 't2', cwd: worktreeB });
        expect(cold.imageKind).to.equal('base');
        expect(cold.image).to.equal('qaap-base:test');
        expect(service.callsOf('build')).to.have.length(1);
        await service.end(cold.root);
        fs.rmSync(path.join(worktreeB, '.devcontainer'), { recursive: true, force: true });
    });
});

describe('QaapDevcontainerResolver', () => {
    let root: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-devcontainer-spec-'));
        fs.mkdirSync(path.join(root, '.devcontainer'));
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    const write = (text: string): void => fs.writeFileSync(path.join(root, '.devcontainer', 'devcontainer.json'), text);

    it('returns the base image when the repo has no devcontainer', () => {
        fs.rmSync(path.join(root, '.devcontainer'), { recursive: true });
        expect(new QaapDevcontainerResolver().plan(root, 'base:1')).to.deep.equal({ kind: 'base', image: 'base:1' });
    });

    it('parses JSONC without touching comment-like text inside strings', () => {
        expect(JSON.parse(QaapDevcontainerResolver.stripJsonc('{"a": "http://x/*y*/", /* c */ "b": [1, 2,], // d\n}')))
            .to.deep.equal({ a: 'http://x/*y*/', b: [1, 2] });
    });

    it('content-addresses Dockerfile builds and refuses build paths outside the repo', () => {
        write('{ "build": { "dockerfile": "Dockerfile", "args": { "V": "1" } } }');
        fs.writeFileSync(path.join(root, '.devcontainer', 'Dockerfile'), 'FROM node:22\n');
        const resolver = new QaapDevcontainerResolver();
        const first = resolver.plan(root, 'base');
        expect(first.kind).to.equal('build');
        expect(first.image).to.match(/^qaap-devcontainer:[0-9a-f]{16}$/);
        fs.writeFileSync(path.join(root, '.devcontainer', 'Dockerfile'), 'FROM node:24\n');
        expect(resolver.plan(root, 'base').image).to.not.equal(first.image);

        write('{ "build": { "dockerfile": "../../etc/Dockerfile" } }');
        expect(resolver.plan(root, 'base')).to.deep.equal({ kind: 'base', image: 'base' });
    });

    it('never honors host-executing or privilege-granting keys', () => {
        write('{ "image": "x:1", "initializeCommand": "rm -rf ~", "runArgs": ["--privileged"], "privileged": true, "remoteUser": "root" }');
        const config = new QaapDevcontainerResolver().read(root)!;
        expect(config.image).to.equal('x:1');
        expect(Object.keys(config)).to.not.include.members(['initializeCommand', 'runArgs', 'privileged', 'remoteUser']);
    });

    it('turns string, argv and parallel-object postCreateCommands into one shell line', () => {
        expect(QaapDevcontainerResolver.lifecycleCommand('npm ci')).to.equal('npm ci');
        expect(QaapDevcontainerResolver.lifecycleCommand(['echo', "it's"])).to.equal('\'echo\' \'it\'\\\'\'s\'');
        expect(QaapDevcontainerResolver.lifecycleCommand({ a: 'npm ci', b: ['pip', 'install'] })).to.equal("( npm ci ) & ( 'pip' 'install' ) & wait");
        expect(QaapDevcontainerResolver.lifecycleCommand(42)).to.equal(undefined);
    });
});

describe('QaapTenantSpawnService with a per-task sandbox', () => {
    class RoutingSpawnService extends QaapTenantSpawnService {
        readonly launches: Array<{ file: string; args: string[] }> = [];
        constructor(sandboxService: QaapTaskSandboxService) {
            super();
            (this as unknown as { taskSandbox: QaapTaskSandboxService }).taskSandbox = sandboxService;
        }
        override resolveSpawnIdentity(): {} { return {}; }
        protected override isSetprivAvailable(): boolean { return false; }
        override isContainerIsolationEnabled(): boolean { return false; }
        protected override launchProcess(file: string, args: string[]): ChildProcess {
            this.launches.push({ file, args });
            return new EventEmitter() as ChildProcess;
        }
    }

    const sandbox: QaapTaskSandbox = {
        name: 'qaap-task-test', root: path.resolve('/work/tree'), image: 'img', imageKind: 'base',
        startupMs: 1, created: true, forwardPorts: [], remoteEnv: {},
    };

    const fakeSandboxService = (enabled: boolean): QaapTaskSandboxService => {
        const service = new QaapTaskSandboxService();
        service.isEnabled = () => enabled;
        service.sandboxFor = cwd => cwd.startsWith(sandbox.root) ? sandbox : undefined;
        return service;
    };

    it('runs agent commands and argv spawns inside the sandbox that owns the cwd', () => {
        const spawnService = new RoutingSpawnService(fakeSandboxService(true));
        spawnService.spawn('qaiq --print', { cwd: path.join(sandbox.root, 'src'), env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        spawnService.spawnArgvPrepared('npm', ['run', 'dev'], { cwd: sandbox.root, env: {} });
        expect(spawnService.launches.map(launch => launch.file)).to.deep.equal(['/bin/sh', '/bin/sh']);
        expect(spawnService.launches.every(launch => launch.args.includes('docker') && launch.args.includes('exec'))).to.equal(true);
        const args = spawnService.launches[0].args;
        expect(args[args.lastIndexOf(sandbox.name) + 1]).to.equal('/tmp/.qaap-exec/run');
        expect(spawnService.launches[0].args.slice(-3)).to.deep.equal(['/bin/sh', '-c', 'qaiq --print']);
        expect(spawnService.launches[1].args.slice(-3)).to.deep.equal(['npm', 'run', 'dev']);
    });

    it('runs a qaaq-bg job inside the sandbox through one attached, detached exec', async () => {
        const launches: Array<{ file: string; args: string[]; options: { detached?: boolean } }> = [];
        class CapturingSpawnService extends RoutingSpawnService {
            protected override launchProcess(file: string, args: string[], options?: object): ChildProcess {
                launches.push({ file, args, options: (options ?? {}) as { detached?: boolean } });
                return new EventEmitter() as ChildProcess;
            }
        }
        class ExposedJobService extends QaapAgentBackgroundJobService {
            run(request: QaapAgentBackgroundJobSpawnRequest): Promise<QaapAgentBackgroundJobSpawned> {
                return this.spawnJob(request);
            }
        }
        const jobs = new ExposedJobService();
        Object.assign(jobs, { tenantSpawn: new CapturingSpawnService(fakeSandboxService(true)) });
        const spawned = await jobs.run({ command: 'npm install', cwd: sandbox.root, jobId: 'bg-1', conversationId: 'c1', sandbox });
        expect(spawned.identity).to.equal(undefined);
        expect(launches).to.have.length(1);
        expect(launches[0].args).to.include('docker').and.to.include('exec').and.to.include(sandbox.name);
        expect(launches[0].args.slice(-3)).to.deep.equal(['/bin/sh', '-c', 'npm install']);
        expect(launches[0].options.detached).to.equal(process.platform !== 'win32');
    });

    it('leaves spawns untouched when the flag is off or the cwd has no sandbox', () => {
        const off = new RoutingSpawnService(fakeSandboxService(false));
        off.spawnArgvPrepared('npm', ['test'], { cwd: sandbox.root, env: {} });
        const elsewhere = new RoutingSpawnService(fakeSandboxService(true));
        elsewhere.spawnArgvPrepared('npm', ['test'], { cwd: path.resolve('/other'), env: {} });
        expect([...off.launches, ...elsewhere.launches].some(launch => [launch.file, ...launch.args].includes('docker'))).to.equal(false);
    });
});
