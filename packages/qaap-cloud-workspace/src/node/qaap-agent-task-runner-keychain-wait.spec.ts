// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import { spawnProcessExtracted } from './qaap-agent-task-runner-timeline2';
import { QaapKeychainWaitingError } from './qaap-harness-env-secret-store';

const TASK_ID = 'task-keychain-wait-1';
const SETTINGS_PREF = 'ai-features.harness.settings';
/** The English text a failed task shows (nls default). */
const WAITING_TEXT = 'macOS is asking for permission to read your saved variables';

/** Desktop runtime with no hosted or tenant marker: the harness launch plan reads its variable names. */
const DESKTOP_ENV: Record<string, string | undefined> = {
    QAAP_DESKTOP: '1',
    QAAP_CLOUD_MODE: undefined,
    QAAP_TENANT_BACKEND_MODE: undefined,
};

function setEnv(values: Record<string, string | undefined>): () => void {
    const saved = Object.keys(values).map(key => [key, process.env[key]] as const);
    for (const [key, value] of Object.entries(values)) {
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }
    return () => {
        for (const [key, value] of saved) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    };
}

/** Polls (bounded) until the task log contains `needle`: the log stream is written asynchronously. */
async function waitForLog(file: string, needle: string): Promise<string> {
    for (let attempt = 0; attempt < 200; attempt++) {
        const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        if (content.includes(needle)) {
            return content;
        }
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

interface Overrides {
    readonly harnessEnvSecrets?: unknown;
    readonly userEnvVars?: unknown;
}

/**
 * The slice of the task runner context a claude turn reads before the child exists. Unknown keys answer a no-op
 * function, as in the harness environment spec; the harness key store and the user variables are the test's own.
 */
function runnerContext(logDir: string, task: QaapAgentTask, overrides: Overrides): {
    ctx: QaapAgentTaskRunnerContext;
    tasks: Map<string, QaapAgentTask>;
    spawnAgentCommand: sinon.SinonSpy;
    finishTask: sinon.SinonSpy;
    releaseTaskSandbox: sinon.SinonSpy;
    logFile: string;
} {
    const tasks = new Map<string, QaapAgentTask>([[task.id, task]]);
    const spawnAgentCommand = sinon.spy((): never => {
        // Reached only when the task is still running and the turn may start.
        throw new Error('spawn-called');
    });
    const finishTask = sinon.spy((id: string, state: QaapAgentTask['state']): QaapAgentTask => {
        const finished = { ...tasks.get(id)!, state, finishedAt: Date.now() };
        tasks.set(id, finished);
        return finished;
    });
    const releaseTaskSandbox = sinon.spy();
    const logFile = path.join(logDir, 'task.log');
    const stub: Record<string, unknown> = {
        tasks,
        stdinPrompts: new Map(),
        promptTempDirs: new Map(),
        processes: new Map(),
        detectedAgents: new Map([['claude', { id: 'claude', bin: 'claude' }]]),
        harnessEnvSecrets: overrides.harnessEnvSecrets,
        userEnvVars: overrides.userEnvVars,
        observability: undefined,
        acquireTaskSandbox: undefined,
        releaseTaskSandbox,
        logPath: (): string => logFile,
        resolveTaskAgentId: (): string => 'claude',
        buildChildEnv: (): NodeJS.ProcessEnv => ({ ...process.env }),
        preferenceReaderForOwner: () => (key: string) => key === SETTINGS_PREF
            ? { claude: { envNames: ['ANTHROPIC_API_KEY'] } }
            : undefined,
        toolGateWired: (): boolean => false,
        resolveAgentSpawnIdentity: (): { uid: undefined } => ({ uid: undefined }),
        spawnAgentCommand,
        finishTask,
    };
    const ctx = new Proxy(stub, { get: (target, key) => key in target ? target[key as string] : () => undefined }) as unknown as QaapAgentTaskRunnerContext;
    return { ctx, tasks, spawnAgentCommand, finishTask, releaseTaskSandbox, logFile };
}

function runningTask(dir: string): QaapAgentTask {
    return {
        id: TASK_ID,
        cwd: dir,
        ownerLogin: 'alice',
        agentId: 'claude',
        state: 'running',
        autoApprove: true,
        createdAt: 0,
        command: 'claude --print --output-format stream-json -p hello',
    } as unknown as QaapAgentTask;
}

describe('QaapAgentTaskRunner while the keychain waits for the person', () => {
    let dir: string;
    let restoreEnv: () => void;

    before(function (): void {
        if (globalThis.process.platform === 'win32') {
            this.skip();
        }
    });

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-keychain-runner-'));
        restoreEnv = setEnv(DESKTOP_ENV);
        sinon.stub(console, 'warn');
        sinon.stub(console, 'error');
    });

    afterEach(() => {
        restoreEnv();
        sinon.restore();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('ends the task failed with the readable reason and never spawns the agent (harness variables)', async () => {
        const resolve = sinon.stub().rejects(new QaapKeychainWaitingError());
        const harness = runnerContext(dir, runningTask(dir), { harnessEnvSecrets: { resolve } });

        await spawnProcessExtracted(harness.ctx, runningTask(dir));

        expect(resolve.callCount).to.equal(1);
        expect(harness.spawnAgentCommand.callCount).to.equal(0);
        expect(harness.finishTask.calledOnceWith(TASK_ID, 'failed')).to.equal(true);
        const log = await waitForLog(harness.logFile, 'Failed to start:');
        expect(log).to.contain(WAITING_TEXT);
    });

    it('ends the task failed the same way when the user variables wait (applyTo)', async () => {
        const applyTo = sinon.stub().rejects(new QaapKeychainWaitingError());
        const harness = runnerContext(dir, runningTask(dir), { userEnvVars: { applyTo } });

        await spawnProcessExtracted(harness.ctx, runningTask(dir));

        expect(applyTo.callCount).to.equal(1);
        expect(harness.spawnAgentCommand.callCount).to.equal(0);
        expect(harness.finishTask.calledOnceWith(TASK_ID, 'failed')).to.equal(true);
        const log = await waitForLog(harness.logFile, 'Failed to start:');
        expect(log).to.contain(WAITING_TEXT);
    });

    it('lets a Stop that lands during the wait win: no spawn, the sandbox released, the state kept', async () => {
        let harness!: ReturnType<typeof runnerContext>;
        const resolve = sinon.stub().callsFake(() => {
            harness.tasks.set(TASK_ID, { ...harness.tasks.get(TASK_ID)!, state: 'cancelled', finishedAt: Date.now() });
            return Promise.resolve({});
        });
        harness = runnerContext(dir, runningTask(dir), { harnessEnvSecrets: { resolve } });

        await spawnProcessExtracted(harness.ctx, runningTask(dir));

        expect(resolve.callCount).to.equal(1);
        expect(harness.spawnAgentCommand.callCount).to.equal(0);
        expect(harness.finishTask.called).to.equal(false);
        expect(harness.releaseTaskSandbox.calledWith(TASK_ID)).to.equal(true);
        expect(harness.tasks.get(TASK_ID)?.state).to.equal('cancelled');
    });

    it('keeps the task cancelled when the wait fails after a Stop', async () => {
        let harness!: ReturnType<typeof runnerContext>;
        const resolve = sinon.stub().callsFake(() => {
            harness.tasks.set(TASK_ID, { ...harness.tasks.get(TASK_ID)!, state: 'cancelled', finishedAt: Date.now() });
            return Promise.reject(new QaapKeychainWaitingError());
        });
        harness = runnerContext(dir, runningTask(dir), { harnessEnvSecrets: { resolve } });

        await spawnProcessExtracted(harness.ctx, runningTask(dir));

        expect(harness.spawnAgentCommand.callCount).to.equal(0);
        expect(harness.finishTask.called).to.equal(false);
        expect(harness.tasks.get(TASK_ID)?.state).to.equal('cancelled');
    });

    it('starts the agent normally when the variables read without waiting', async () => {
        const resolve = sinon.stub().resolves({});
        const applyTo = sinon.stub().resolves([]);
        const harness = runnerContext(dir, runningTask(dir), { harnessEnvSecrets: { resolve }, userEnvVars: { applyTo } });

        await spawnProcessExtracted(harness.ctx, runningTask(dir));

        expect(resolve.callCount).to.equal(1);
        expect(applyTo.callCount).to.equal(1);
        expect(harness.spawnAgentCommand.callCount).to.equal(1);
    });
});
