// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type { QaapAgentTask } from '../../common/qaap-agent-task';
import type { QaapAgentTaskRunnerContext } from '../qaap-agent-task-runner-context';
import { spawnProcessExtracted } from '../qaap-agent-task-runner-timeline2';
import { childProcessEnv } from '../qaap-child-process-env';
import { buildQaapPreviewProcessEnv } from '../qaap-preview-supervisor';
import { QaapEnvVarInjection, applyQaapUserEnvVars, qaapEnvVarScopeForCwd } from './qaap-env-var-injection';
import { QaapEnvVarStore } from './qaap-env-var-store';

/** One registry per spec file: every registry installs its own process exit hook. */
const connections = new QaapSqliteConnectionRegistry();

/** Prints the variable the way a spawned agent / dev server / shell would see it. */
const readInChild = (env: NodeJS.ProcessEnv, name: string): string => execFileSync(
    process.execPath, ['-e', `process.stdout.write(process.env[${JSON.stringify(name)}] ?? '<unset>')`], { env, encoding: 'utf8' });

describe('qaapEnvVarScopeForCwd', () => {
    it('gives every layout of one repository the same canonical identity', () => {
        const expected = 'github:acme/web';
        for (const cwd of [
            '/workspace/repos/acme/web',
            '/workspace/repos/acme/web/',
            '/workspace/repos/users/alice/acme/web',
            '/workspace/repos/users/alice/Acme/Web/packages/app',
            '/Users/alice/.qaap/workspaces/users/_dev/acme/web',
            'file:///Users/alice/.qaap/workspaces/users/_dev/acme/web',
            'C:\\Users\\alice\\.qaap\\workspaces\\users\\_dev\\acme\\web',
        ]) {
            expect(qaapEnvVarScopeForCwd(cwd), cwd).to.equal(expected);
        }
    });

    it('maps a task worktree to its source project through parallelBaseCwd', () => {
        expect(qaapEnvVarScopeForCwd('/tmp/qaap-worktrees/alice/task-1', '/workspace/repos/users/alice/acme/web')).to.equal('github:acme/web');
    });

    it('maps a git linked worktree outside the clone to its source clone through its .git file', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-env-worktree-'));
        try {
            const clone = path.join(dir, 'repos', 'users', 'alice', 'acme', 'web');
            const worktree = path.join(dir, 'elsewhere', 'task-1');
            fs.mkdirSync(path.join(clone, '.git', 'worktrees', 'task-1'), { recursive: true });
            fs.mkdirSync(worktree, { recursive: true });
            fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(clone, '.git', 'worktrees', 'task-1')}\n`);
            expect(qaapEnvVarScopeForCwd(worktree)).to.equal('github:acme/web');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('has no project scope for a folder that is not a clone', () => {
        expect(qaapEnvVarScopeForCwd('/tmp/scratch')).to.equal(undefined);
        expect(qaapEnvVarScopeForCwd(undefined)).to.equal(undefined);
    });
});

describe('applyQaapUserEnvVars', () => {
    it('lets the runner win over a user variable and skips names that are not allowed', () => {
        const env: NodeJS.ProcessEnv = { RUNNER_SET: 'runner', INHERITED: 'backend' };
        const applied = applyQaapUserEnvVars(env, {
            RUNNER_SET: 'user', INHERITED: 'user', NEW_KEY: 'user', lower_case: 'user', PATH: '/evil', NODE_OPTIONS: '--require x', OPENAI_API_KEY: 'sk', QAAP_X: 'x', WITH_NUL: 'a\0b',
        }, { INHERITED: 'backend' });
        expect(applied).to.deep.equal(['INHERITED', 'NEW_KEY', 'lower_case']);
        expect(env).to.deep.equal({ RUNNER_SET: 'runner', INHERITED: 'user', NEW_KEY: 'user', lower_case: 'user' });
    });
});

describe('Environment variable injection', () => {
    let dir: string;
    let store: QaapEnvVarStore;
    let injection: QaapEnvVarInjection;

    const PROJECT_CWD = '/workspace/repos/users/alice/acme/web';
    const OTHER_PROJECT_CWD = '/workspace/repos/users/alice/acme/other';

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-env-inject-'));
        store = new QaapEnvVarStore().configure({
            databasePath: path.join(dir, 'env-vars.sqlite'),
            connections,
            mode: 'sealed',
            requireEncryption: true,
            cipher: new QaapSecretCipher([{ kid: 'k1', key: randomBytes(32) }]),
        });
        injection = new QaapEnvVarInjection();
        Object.assign(injection, { store });
        await store.upsert('alice', { scope: 'all', name: 'MY_VAR', value: 'from-all' });
        await store.upsert('alice', { scope: 'all', name: 'ALL_ONLY', value: 'all-only' });
        await store.upsert('alice', { scope: 'github:acme/web', name: 'MY_VAR', value: 'from-project' });
        await store.upsert('alice', { scope: 'github:acme/web', name: 'WEB_ONLY', value: 'web-only' });
        await store.upsert('bob', { scope: 'all', name: 'BOB_SECRET', value: 'bob-private' });
    });

    afterEach(() => {
        connections.closeUnder(dir);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('resolves the `all` variables overridden by the project ones, for the owner of the process only', async () => {
        expect(await injection.resolve('alice', PROJECT_CWD)).to.deep.equal({ MY_VAR: 'from-project', ALL_ONLY: 'all-only', WEB_ONLY: 'web-only' });
        expect(await injection.resolve('alice', OTHER_PROJECT_CWD)).to.deep.equal({ MY_VAR: 'from-all', ALL_ONLY: 'all-only' });
        expect(await injection.resolve('alice', '/tmp/not-a-clone')).to.deep.equal({ MY_VAR: 'from-all', ALL_ONLY: 'all-only' });
        expect(await injection.resolve('bob', PROJECT_CWD)).to.deep.equal({ BOB_SECRET: 'bob-private' });
        expect(await injection.resolve(undefined, PROJECT_CWD)).to.not.have.property('MY_VAR');
    });

    it('starts the process without the variables when the store cannot be read', async () => {
        Object.assign(injection, { store: { resolve: async () => { throw new Error('disk gone'); } } });
        const originalWarn = console.warn;
        console.warn = () => undefined;
        try {
            expect(await injection.resolve('alice', PROJECT_CWD)).to.deep.equal({});
        } finally {
            console.warn = originalWarn;
        }
    });

    describe('integrated terminals', () => {
        it('puts the variables under the env the terminal was opened with', async () => {
            const env = await injection.mergeTerminalEnv({ MY_VAR: 'explicit', PS1: '$ ', DROP_ME: null }, 'alice', PROJECT_CWD);
            expect(env).to.deep.equal({ MY_VAR: 'explicit', ALL_ONLY: 'all-only', WEB_ONLY: 'web-only', PS1: '$ ', DROP_ME: null });
        });

        it('gives another owner or another project their own set', async () => {
            expect(await injection.mergeTerminalEnv(undefined, 'bob', PROJECT_CWD)).to.deep.equal({ BOB_SECRET: 'bob-private' });
            expect(await injection.mergeTerminalEnv(undefined, 'alice', OTHER_PROJECT_CWD)).to.deep.equal({ MY_VAR: 'from-all', ALL_ONLY: 'all-only' });
        });
    });

    describe('agent CLI turns (real spawn path)', () => {
        const runTurn = async (ownerLogin: string | undefined, cwd: string): Promise<NodeJS.ProcessEnv | undefined> => {
            const task = {
                id: 'task-env-vars', cwd, ownerLogin, agentId: 'claude', state: 'running', autoApprove: true,
                command: 'claude --print --output-format stream-json -p hello',
            } as unknown as QaapAgentTask;
            let spawned: NodeJS.ProcessEnv | undefined;
            const stub: Record<string, unknown> = {
                tasks: new Map([[task.id, task]]),
                stdinPrompts: new Map(),
                promptTempDirs: new Map(),
                processes: new Map(),
                detectedAgents: new Map([['claude', { id: 'claude', bin: 'claude' }]]),
                userEnvVars: injection,
                observability: undefined,
                acquireTaskSandbox: undefined,
                releaseTaskSandbox: undefined,
                agentSandboxFor: undefined,
                logPath: () => path.join(dir, 'task.log'),
                resolveTaskAgentId: () => 'claude',
                // The runner's own value for one of the user's names: it must win.
                buildChildEnv: () => ({ ...childProcessEnv(), WEB_ONLY: 'runner-owned' }),
                preferenceReaderForOwner: () => () => undefined,
                toolGateWired: () => false,
                resolveAgentSpawnIdentity: () => ({ uid: undefined }),
                spawnAgentCommand: (_command: string, options: { env: NodeJS.ProcessEnv }) => {
                    spawned = options.env;
                    throw new Error('stop after spawn');
                },
            };
            const ctx = new Proxy(stub, { get: (target, key) => key in target ? target[key as string] : () => undefined }) as unknown as QaapAgentTaskRunnerContext;
            const originalLog = console.log;
            const originalWarn = console.warn;
            const originalError = console.error;
            console.log = console.warn = console.error = () => undefined;
            try {
                await spawnProcessExtracted(ctx, task);
            } finally {
                console.log = originalLog;
                console.warn = originalWarn;
                console.error = originalError;
            }
            return spawned;
        };

        it('hands MY_VAR to the agent process of its owner and project, and the runner-owned value still wins', async () => {
            const env = await runTurn('alice', PROJECT_CWD);
            expect(env, 'the turn reached the spawn').to.not.equal(undefined);
            expect(env!.MY_VAR).to.equal('from-project');
            expect(env!.ALL_ONLY).to.equal('all-only');
            expect(env!.WEB_ONLY).to.equal('runner-owned');
            expect(env!.BOB_SECRET).to.equal(undefined);
            // A real child started with exactly that env sees the variable.
            expect(readInChild(env!, 'MY_VAR')).to.equal('from-project');
            expect(readInChild(env!, 'BOB_SECRET')).to.equal('<unset>');
        });

        it('does not show the variable to another project of the same user, nor to another user', async () => {
            const otherProject = await runTurn('alice', OTHER_PROJECT_CWD);
            expect(readInChild(otherProject!, 'MY_VAR')).to.equal('from-all');
            expect(readInChild(otherProject!, 'WEB_ONLY')).to.equal('runner-owned');
            const otherUser = await runTurn('bob', PROJECT_CWD);
            expect(readInChild(otherUser!, 'MY_VAR')).to.equal('<unset>');
            expect(readInChild(otherUser!, 'ALL_ONLY')).to.equal('<unset>');
            expect(readInChild(otherUser!, 'BOB_SECRET')).to.equal('bob-private');
        });
    });

    describe('preview dev server env', () => {
        it('reaches the dev server process, while the port and NODE_ENV the supervisor pins win', async () => {
            await store.upsert('alice', { scope: 'all', name: 'CUSTOM_MODE', value: 'user-value' });
            const base = childProcessEnv();
            await injection.applyTo(base, 'alice', PROJECT_CWD);
            const env = buildQaapPreviewProcessEnv(base, 5199);
            expect(readInChild(env, 'MY_VAR')).to.equal('from-project');
            expect(readInChild(env, 'PORT')).to.equal('5199');
            expect(readInChild(env, 'NODE_ENV')).to.equal('development');
            const other: NodeJS.ProcessEnv = childProcessEnv();
            await injection.applyTo(other, 'bob', PROJECT_CWD);
            expect(readInChild(buildQaapPreviewProcessEnv(other, 5200), 'MY_VAR')).to.equal('<unset>');
        });
    });
});
