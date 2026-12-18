// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import {
    QAAP_AGENT_BG_API_PATH,
    QAAP_AGENT_BG_ROUTES,
    QAAP_AGENT_BG_TOKEN_FILE_ENV,
    QAAP_AGENT_BG_TOKEN_HEADER,
    QAAP_AGENT_BG_URL_ENV,
    isQaapAgentBgCliEnabled,
    parseQaapAgentBgRunRequest,
} from '../common/qaap-agent-bg-protocol';
import { QAAP_DELEGATION_SANDBOX_NODE, applyQaapBgCli, releaseQaapDelegationMcpConfigFile, resolveQaapBgCliPath } from './qaap-agent-delegation-launch';
import { AGENT_PROMPT_WRITE_SCRIPT, agentPromptOwnerRunner } from './qaap-agent-task-runner-utils';

interface CliResult { exitCode: number; stdout: string; stderr: string }

interface QaaqBgModule {
    readonly BG_API_PATH: string;
    readonly BG_TOKEN_HEADER: string;
    readonly BG_URL_ENV: string;
    readonly BG_TOKEN_FILE_ENV: string;
    readonly BG_ROUTES: Record<string, string>;
    parseBgCliArgs(argv: string[]): { help?: boolean; operation?: string; body?: Record<string, unknown> };
    runBgCli(argv: string[], deps?: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch }): Promise<CliResult>;
}

describe('qaaq-bg agent background-job CLI', () => {
    let mod: QaaqBgModule;
    const dynamicImport = new Function('u', 'return import(u)') as (u: string) => Promise<QaaqBgModule>;
    let tmpDir: string;
    let tokenFile: string;

    before(async () => {
        mod = await dynamicImport(pathToFileURL(resolveQaapBgCliPath()).href);
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaaq-bg-test-'));
        tokenFile = path.join(tmpDir, 'token');
        fs.writeFileSync(tokenFile, 'task-bg-secret\n', { mode: 0o600 });
    });

    after(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function stubFetch(status: number, payload: unknown, seen: Array<{ url: string; header?: string; body?: string }>): typeof fetch {
        return (async (url: string | URL, init?: RequestInit) => {
            seen.push({
                url: String(url),
                header: (init?.headers as Record<string, string>)?.[QAAP_AGENT_BG_TOKEN_HEADER],
                body: typeof init?.body === 'string' ? init.body : undefined,
            });
            return new Response(JSON.stringify(payload), { status });
        }) as unknown as typeof fetch;
    }

    it('keeps its protocol constants aligned with qaap-agent-bg-protocol', () => {
        expect(mod.BG_API_PATH).to.equal(QAAP_AGENT_BG_API_PATH);
        expect(mod.BG_TOKEN_HEADER).to.equal(QAAP_AGENT_BG_TOKEN_HEADER);
        expect(mod.BG_URL_ENV).to.equal(QAAP_AGENT_BG_URL_ENV);
        expect(mod.BG_TOKEN_FILE_ENV).to.equal(QAAP_AGENT_BG_TOKEN_FILE_ENV);
        expect(mod.BG_ROUTES).to.deep.equal(QAAP_AGENT_BG_ROUTES);
    });

    it('parses run (argv after -- is shell-quoted, one word is a shell string), status, logs and stop', () => {
        expect(mod.parseBgCliArgs(['run', '--', 'npm', 'install'])).to.deep.equal({ operation: 'run', body: { command: 'npm install' } });
        expect(mod.parseBgCliArgs(['run', '--', 'sh', '-c', 'npm ci && npm test'])).to.deep.equal({
            operation: 'run', body: { command: 'sh -c \'npm ci && npm test\'' },
        });
        expect(mod.parseBgCliArgs(['run', 'npm ci && npm test'])).to.deep.equal({ operation: 'run', body: { command: 'npm ci && npm test' } });
        expect(mod.parseBgCliArgs(['run', '--', 'echo', 'it\'s'])).to.deep.equal({ operation: 'run', body: { command: 'echo \'it\'\\\'\'s\'' } });
        expect(mod.parseBgCliArgs(['status'])).to.deep.equal({ operation: 'status', body: {} });
        expect(mod.parseBgCliArgs(['status', 'bg-2'])).to.deep.equal({ operation: 'status', body: { id: 'bg-2' } });
        expect(mod.parseBgCliArgs(['logs', 'bg-1', '--tail', '20'])).to.deep.equal({ operation: 'logs', body: { id: 'bg-1', tail: 20 } });
        expect(mod.parseBgCliArgs(['logs', 'bg-1'])).to.deep.equal({ operation: 'logs', body: { id: 'bg-1' } });
        expect(mod.parseBgCliArgs(['stop', 'bg-3'])).to.deep.equal({ operation: 'stop', body: { id: 'bg-3' } });
        expect(mod.parseBgCliArgs([])).to.deep.equal({ help: true });
        expect(mod.parseBgCliArgs(['run', '--help'])).to.deep.equal({ help: true });
    });

    it('parses watch like run, sending kind watch in the run request body (a plain run sends no kind)', () => {
        expect(mod.parseBgCliArgs(['watch', '--', 'gh', 'run', 'watch', '42', '--exit-status'])).to.deep.equal({
            operation: 'run', body: { command: 'gh run watch 42 --exit-status', kind: 'watch' },
        });
        expect(mod.parseBgCliArgs(['watch', 'curl -fsS http://x && echo up'])).to.deep.equal({
            operation: 'run', body: { command: 'curl -fsS http://x && echo up', kind: 'watch' },
        });
        expect(mod.parseBgCliArgs(['watch', '--', 'sh', '-c', 'until curl -fsS u; do sleep 30; done'])).to.deep.equal({
            operation: 'run', body: { command: 'sh -c \'until curl -fsS u; do sleep 30; done\'', kind: 'watch' },
        });
        expect(mod.parseBgCliArgs(['watch', '--help'])).to.deep.equal({ help: true });
        expect(mod.parseBgCliArgs(['run', 'npm test'])).to.deep.equal({ operation: 'run', body: { command: 'npm test' } });
    });

    it('rejects bad arguments', () => {
        expect(() => mod.parseBgCliArgs(['run'])).to.throw('requires a command');
        expect(() => mod.parseBgCliArgs(['run', '--'])).to.throw('requires a command');
        expect(() => mod.parseBgCliArgs(['watch'])).to.throw('qaaq-bg watch requires a command');
        expect(() => mod.parseBgCliArgs(['watch', '--'])).to.throw('qaaq-bg watch requires a command');
        expect(() => mod.parseBgCliArgs(['logs'])).to.throw('requires a job id');
        expect(() => mod.parseBgCliArgs(['logs', 'bg-1', '--tail', 'x'])).to.throw('positive integer');
        expect(() => mod.parseBgCliArgs(['stop', '../etc'])).to.throw('Invalid job id');
        expect(() => mod.parseBgCliArgs(['stop'])).to.throw('exactly one job id');
        expect(() => mod.parseBgCliArgs(['nope'])).to.throw('Unknown command');
    });

    it('posts to the backend with the task token and prints the job id, never a log path', async () => {
        const seen: Array<{ url: string; header?: string; body?: string }> = [];
        const env = { [QAAP_AGENT_BG_URL_ENV]: 'http://127.0.0.1:4873/', [QAAP_AGENT_BG_TOKEN_FILE_ENV]: tokenFile };
        const job = { id: 'bg-1', command: 'npm install', startedAt: 1, state: 'running', logPath: '/tmp/qaap-agent-bg/c/bg-1.log' };
        const res = await mod.runBgCli(['run', '--', 'npm', 'install'], { env, fetch: stubFetch(200, { ok: true, job }, seen) });
        expect(res.exitCode).to.equal(0);
        expect(res.stdout).to.contain('Started background job bg-1: npm install');
        expect(res.stdout).not.to.contain('/tmp/qaap-agent-bg/c/bg-1.log');
        expect(res.stdout).to.contain('qaaq-bg logs bg-1').and.contain('End your turn now').and.contain('do not wait, sleep or poll');
        expect(seen[0]).to.deep.equal({
            url: 'http://127.0.0.1:4873/qaap/api/agent-bg/run',
            header: 'task-bg-secret',
            body: '{"command":"npm install"}',
        });
    });

    it('posts a watch with kind watch and says it started a watcher, not a job', async () => {
        const seen: Array<{ url: string; header?: string; body?: string }> = [];
        const env = { [QAAP_AGENT_BG_URL_ENV]: 'http://127.0.0.1:4873/', [QAAP_AGENT_BG_TOKEN_FILE_ENV]: tokenFile };
        const watcher = { id: 'bg-2', command: 'gh run watch 42', startedAt: 1, state: 'running', logPath: '/tmp/qaap-agent-bg/c/bg-2.log', kind: 'watch' };
        const res = await mod.runBgCli(['watch', '--', 'gh', 'run', 'watch', '42'], { env, fetch: stubFetch(200, { ok: true, job: watcher }, seen) });
        expect(res.exitCode).to.equal(0);
        expect(res.stdout).to.contain('Started watcher bg-2: gh run watch 42').and.not.contain('Started background job');
        expect(seen[0]).to.deep.equal({
            url: 'http://127.0.0.1:4873/qaap/api/agent-bg/run',
            header: 'task-bg-secret',
            body: '{"command":"gh run watch 42","kind":"watch"}',
        });
    });

    it('prints logs raw, status as JSON, and backend errors on stderr with exit 2', async () => {
        const env = { [QAAP_AGENT_BG_URL_ENV]: 'http://h', [QAAP_AGENT_BG_TOKEN_FILE_ENV]: tokenFile };
        const logs = await mod.runBgCli(['logs', 'bg-1'], { env, fetch: stubFetch(200, { id: 'bg-1', log: 'a\nb' }, []) });
        expect(logs).to.deep.equal({ exitCode: 0, stdout: 'a\nb\n', stderr: '' });
        const status = await mod.runBgCli(['status'], { env, fetch: stubFetch(200, { jobs: [] }, []) });
        expect(JSON.parse(status.stdout)).to.deep.equal({ jobs: [] });
        const refused = await mod.runBgCli(['run', 'x'], { env, fetch: stubFetch(429, { error: 'Too many jobs.' }, []) });
        expect(refused).to.deep.equal({ exitCode: 2, stdout: '', stderr: 'qaaq-bg: Too many jobs.\n' });
        const noEnv = await mod.runBgCli(['status'], { env: {}, fetch: stubFetch(200, {}, []) });
        expect(noEnv.exitCode).to.equal(2);
        expect(noEnv.stderr).to.contain('QAAP_BG_URL');
    });

    it('accepts the kind job or watch on run requests and refuses any other value', () => {
        expect(parseQaapAgentBgRunRequest({ command: 'gh run watch 1', kind: 'watch' })).to.deep.equal({
            ok: true, value: { command: 'gh run watch 1', kind: 'watch' },
        });
        expect(parseQaapAgentBgRunRequest({ command: 'npm ci', kind: 'job' })).to.deep.equal({ ok: true, value: { command: 'npm ci' } });
        expect(parseQaapAgentBgRunRequest({ command: 'npm ci' })).to.deep.equal({ ok: true, value: { command: 'npm ci' } });
        for (const kind of ['daemon', '', 'WATCH', 1, null]) {
            expect(parseQaapAgentBgRunRequest({ command: 'npm ci', kind }).ok, String(kind)).to.equal(false);
        }
    });

    it('validates run requests and the opt-out flag on the backend side', () => {
        expect(parseQaapAgentBgRunRequest({ command: '  npm ci ' })).to.deep.equal({ ok: true, value: { command: 'npm ci' } });
        expect(parseQaapAgentBgRunRequest({ command: '' }).ok).to.equal(false);
        expect(parseQaapAgentBgRunRequest({ command: 'x'.repeat(4001) }).ok).to.equal(false);
        expect(parseQaapAgentBgRunRequest({ command: 'a\0b' }).ok).to.equal(false);
        expect(parseQaapAgentBgRunRequest(undefined).ok).to.equal(false);
        expect(isQaapAgentBgCliEnabled({})).to.equal(true);
        expect(isQaapAgentBgCliEnabled({ QAAP_AGENT_BG_CLI: 'off' })).to.equal(false);
        expect(isQaapAgentBgCliEnabled({ QAAP_AGENT_BG_CLI: '0' })).to.equal(false);
    });

    // Task sandboxes are Linux/macOS only (they fail closed on win32).
    (process.platform === 'win32' ? it.skip : it)('stages the CLI, its wrapper and token below a task sandbox sharedRoot, run by the sandbox node', () => {
        const sharedRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaaq-bg-shared-')));
        const taskId = `bg-cli-sandbox-${Date.now()}`;
        try {
            const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
            const staged = applyQaapBgCli(env, taskId, { url: 'http://10.0.0.2:3000', token: 'tok-bg-sbx' }, undefined, { name: 'qaap-task-x', sharedRoot });
            expect(staged).to.not.equal(undefined);
            expect(staged!.binDir.startsWith(sharedRoot + path.sep)).to.equal(true);
            expect(staged!.tokenFile.startsWith(sharedRoot + path.sep)).to.equal(true);
            const wrapper = fs.readFileSync(path.join(staged!.binDir, 'qaaq-bg'), 'utf8');
            expect(wrapper).to.contain(QAAP_DELEGATION_SANDBOX_NODE).and.to.contain(sharedRoot);
            expect(env[QAAP_AGENT_BG_URL_ENV]).to.equal('http://10.0.0.2:3000');
            expect(applyQaapBgCli({}, `${taskId}-none`, { url: 'u', token: 't' }, undefined, { name: 'no-shared' })).to.equal(undefined);
            releaseQaapDelegationMcpConfigFile(taskId);
            expect(fs.existsSync(staged!.binDir)).to.equal(false);
        } finally {
            releaseQaapDelegationMcpConfigFile(taskId);
            fs.rmSync(sharedRoot, { recursive: true, force: true });
        }
    });

    it('stages an executable wrapper on PATH with a 0600 token file and cleans it up on task release', () => {
        const taskId = `bg-cli-stage-${Date.now()}`;
        const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
        const staged = applyQaapBgCli(env, taskId, { url: 'http://127.0.0.1:4873', token: 'tok-bg-123' }, undefined);
        expect(staged).to.not.equal(undefined);
        expect(env[QAAP_AGENT_BG_URL_ENV]).to.equal('http://127.0.0.1:4873');
        expect(env[QAAP_AGENT_BG_TOKEN_FILE_ENV]).to.equal(staged!.tokenFile);
        expect(env.PATH?.startsWith(staged!.binDir)).to.equal(true);
        expect(fs.readFileSync(staged!.tokenFile, 'utf8')).to.equal('tok-bg-123');
        expect(fs.existsSync(path.join(staged!.binDir, process.platform === 'win32' ? 'qaaq-bg.cmd' : 'qaaq-bg'))).to.equal(true);
        if (process.platform !== 'win32') {
            expect(fs.statSync(path.join(staged!.binDir, 'qaaq-bg')).mode & 0o777).to.equal(0o700);
        }

        releaseQaapDelegationMcpConfigFile(taskId);
        expect(fs.existsSync(staged!.binDir)).to.equal(false);
        expect(fs.existsSync(staged!.tokenFile)).to.equal(false);
    });

    it('creates the wrapper with mode 0700 via the owner runner when dropping privileges', () => {
        if (process.platform === 'win32') {
            return;
        }
        const taskId = `bg-cli-owner-${Date.now()}`;
        const recorded: Array<{ file: string; mode?: number }> = [];
        const originalRun = agentPromptOwnerRunner.run;
        const fakeUid = (process.getuid?.() ?? 0) + 1;
        const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaaq-bg-owner-'));
        agentPromptOwnerRunner.run = (_owner, script, input) => {
            if (script === AGENT_PROMPT_WRITE_SCRIPT) {
                const { dir: targetDir, file, text, mode } = input as { dir: string; file: string; text: string; mode?: number };
                fs.mkdirSync(targetDir, { mode: 0o700 });
                fs.writeFileSync(file, text, { mode: mode ?? 0o600, flag: 'wx' });
                recorded.push({ file, mode });
                return true;
            }
            const { dir: removeDir } = input as { dir: string };
            fs.rmSync(removeDir, { recursive: true, force: true });
            return true;
        };
        const originalLstat = fs.lstatSync;
        try {
            // Simulate stat.uid matching fakeUid on the created dirs while verifying mode 0700 reaches the script.
            (fs as unknown as { lstatSync: typeof fs.lstatSync }).lstatSync = ((target: fs.PathLike, opts?: fs.StatSyncOptions) => {
                const st = originalLstat(target, opts as never);
                if (typeof target === 'string' && target.includes('qaap-agent-prompt-')) {
                    return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: fakeUid });
                }
                return st;
            }) as typeof fs.lstatSync;
            const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
            const staged = applyQaapBgCli(env, taskId, { url: 'http://127.0.0.1:4873', token: 'tok-bg-owner' }, { uid: fakeUid, gid: fakeUid });
            expect(staged).to.not.equal(undefined);
            const wrapperWrite = recorded.find(entry => path.basename(entry.file) === 'qaaq-bg');
            expect(wrapperWrite?.mode).to.equal(0o700);
        } finally {
            (fs as unknown as { lstatSync: typeof fs.lstatSync }).lstatSync = originalLstat;
            agentPromptOwnerRunner.run = originalRun;
            releaseQaapDelegationMcpConfigFile(taskId);
            fs.rmSync(baseDir, { recursive: true, force: true });
        }
    });
});
