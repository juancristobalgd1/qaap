// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import URI from '@theia/core/lib/common/uri';
import type { QaapAgentPreviewState, QaapAgentPreviewStatus } from '../common/qaap-agent-preview-protocol';
import type { QaapProjectBootstrapServiceContext } from './qaap-project-bootstrap-service-context';

const ROOT = URI.fromFilePath('/workspace/app');
const PLAN = { command: 'python3 -m http.server', cwd: ROOT, expectedPort: 8080, kind: 'static' as const };
const DESCRIPTOR = { rootUri: ROOT, name: 'app', apps: [], nodeModulesPresent: true, packageManager: 'npm' };

function agentState(status: QaapAgentPreviewStatus): QaapAgentPreviewState {
    return { status, previewId: 'agent-preview', port: 4100, command: 'npm run web' } as QaapAgentPreviewState;
}

describe('QaapProjectBootstrapService over a preview the agent started', () => {
    let disableJSDOM: (() => void) | undefined;
    let activity: typeof import('./qaap-project-bootstrap-service-activity');
    let streaming: typeof import('./qaap-project-bootstrap-service-streaming');
    let agentPreview: typeof import('./qaap-project-bootstrap-service-agent-preview');
    let original: typeof agentPreview.qaapAgentPreviewDeps;

    before(() => {
        disableJSDOM = enableJSDOM();
        const frameModule = require.resolve('@theia/qaap-adapters/lib/browser/qaap-mini-browser-preview-frame');
        require.cache[frameModule] = {
            id: frameModule, filename: frameModule, loaded: true,
            exports: { syncQaapMiniBrowserPreviewSuspension: () => undefined },
        } as NodeJS.Module;
        activity = require('./qaap-project-bootstrap-service-activity');
        streaming = require('./qaap-project-bootstrap-service-streaming');
        agentPreview = require('./qaap-project-bootstrap-service-agent-preview');
        original = { ...agentPreview.qaapAgentPreviewDeps };
    });

    after(() => disableJSDOM?.());
    afterEach(() => Object.assign(agentPreview.qaapAgentPreviewDeps, original));

    interface Harness {
        readonly ctx: QaapProjectBootstrapServiceContext;
        readonly calls: string[];
        readonly phases: string[];
        /** Lets the status loop run until it ends by itself or `polls` waits passed. */
        settle(): Promise<void>;
    }

    /** `answers` are the backend's successive status answers; the last one repeats. */
    function harness(answers: (QaapAgentPreviewState | undefined)[], overrides: object = {}, polls = 4): Harness {
        const calls: string[] = [];
        const phases: string[] = [];
        let waited = 0;
        const ctx = {
            activePreviewConversationId: 'conv-1',
            activePreviewRunId: 'agent-dev',
            activePreviewClaim: { previewId: 'agent-preview', previewUrl: '/qaap-preview/agent-preview/', port: 4100 },
            previewRunIdByConversation: new Map<string, string>(),
            previewClaimByConversation: new Map(),
            activeWorkspaceRoot: ROOT,
            _descriptor: DESCRIPTOR,
            _phase: 'running',
            devRunGeneration: 1,
            devRunCancelledByUser: false,
            devTerminal: undefined,
            devOutputTail: '',
            previewAutoRetryAttempts: 0,
            devRunOomKillBaseline: Promise.resolve(undefined),
            readOomKillCount: async () => undefined,
            collectProbePorts: () => [],
            tryAttachToExistingServer: async () => false,
            releaseActivePreview: () => calls.push('release'),
            cleanupDevTerminal: () => calls.push('cleanup-terminal'),
            cancelDevPreviewFallbacks: () => undefined,
            cancelDevPreviewHealthMonitor: () => undefined,
            beginDevRun: () => calls.push('spawn'),
            startDevServer: async () => { calls.push('spawn'); },
            rememberActivePreviewClaim: () => undefined,
            openPreview: async () => { calls.push('open'); },
            setPhase(phase: string): void {
                this._phase = phase;
                phases.push(phase);
            },
            ...overrides,
        };
        const queue = [...answers];
        const next = (): QaapAgentPreviewState => (queue.length > 1 ? queue.shift() : queue[0]) ?? { status: 'none' } as QaapAgentPreviewState;
        Object.assign(agentPreview.qaapAgentPreviewDeps, {
            config: async () => ({ previewService: true, agentPreviewTools: true, agentDriven: false }),
            status: async () => next(),
            start: async () => { calls.push('restart-agent-command'); return agentState('ready'); },
            stop: async () => { calls.push('stop-agent'); return agentState('stopped'); },
            probe: async () => ({ ready: true, previewUrl: '/qaap-preview/agent-preview/' }),
            delay: async () => {
                if (++waited >= polls) {
                    ctx.devRunGeneration++;
                }
            },
        });
        return {
            ctx: ctx as unknown as QaapProjectBootstrapServiceContext,
            calls,
            phases,
            settle: async () => {
                for (let i = 0; i < 100; i++) {
                    await new Promise(resolve => setImmediate(resolve));
                }
            },
        };
    }

    const stoppedResponding = (h: Harness): Promise<void> => activity.failDevRunExtracted(h.ctx, 'The dev server stopped responding.', PLAN, 1);

    it('waits for the agent\'s restart instead of releasing the preview and guessing a command', async () => {
        const h = harness([agentState('starting'), agentState('starting'), agentState('ready')]);
        await stoppedResponding(h);
        await h.settle();
        expect(h.calls).to.deep.equal(['open']);
        expect(h.phases).to.deep.equal(['starting', 'running']);
    });

    it('reports the preview stopped when the agent\'s process is gone, and spawns nothing', async () => {
        const h = harness([agentState('exited')]);
        await stoppedResponding(h);
        await h.settle();
        expect(h.calls).to.deep.equal([]);
        expect(h.phases).to.deep.equal(['starting', 'run-failed']);
        expect(h.ctx._error).to.contain('Retry');
    });

    it('takes one dead answer for the gap of a restart', async () => {
        const h = harness([agentState('starting'), agentState('stopped'), agentState('ready')]);
        await stoppedResponding(h);
        await h.settle();
        expect(h.phases).to.deep.equal(['starting', 'running']);
    });

    it('keeps the automatic retry of a preview this frontend started', async () => {
        const h = harness([undefined], {
            activePreviewRunId: 'frontend-run', activePreviewClaim: { previewId: 'own', previewUrl: '/x/', port: 8080 },
            devTerminal: { isDisposed: false },
        });
        await stoppedResponding(h);
        expect(h.calls).to.deep.equal(['cleanup-terminal', 'release']);
        expect(h.ctx.previewAutoRetryAttempts).to.equal(1);
        window.clearTimeout(h.ctx.previewAutoRetryTimer);
    });

    for (const status of ['starting', 'exited', 'stopped'] as const) {
        it(`never spawns a guess by itself while the agent's preview is ${status}`, async () => {
            const h = harness([agentState(status)], { _phase: 'ready-to-run' });
            await streaming.startDevServerExtracted(h.ctx, PLAN, DESCRIPTOR as never);
            await h.settle();
            expect(h.calls).to.deep.equal([]);
        });
    }

    it('goes straight to stopped, never "starting", on automatic starts over a dead preview', async () => {
        const h = harness([agentState('exited')], { _phase: 'ready-to-run' });
        await streaming.startDevServerExtracted(h.ctx, PLAN, DESCRIPTOR as never);
        await streaming.startDevServerExtracted(h.ctx, PLAN, DESCRIPTOR as never);
        await h.settle();
        expect(h.phases).to.deep.equal(['run-failed']);
    });

    it('runs the agent\'s command again when the user presses Run on a dead preview', async () => {
        const h = harness([agentState('exited'), agentState('ready')], { _phase: 'ready-to-run', devRunIntent: 'user' });
        await streaming.startDevServerExtracted(h.ctx, PLAN, DESCRIPTOR as never);
        await h.settle();
        expect(h.calls).to.deep.equal(['restart-agent-command', 'open']);
    });

    it('stops the agent\'s process too when the user presses Stop', async () => {
        const h = harness([agentState('ready')]);
        agentPreview.stopQaapAgentPreview(h.ctx);
        await h.ctx.agentPreviewStop;
        expect(h.calls).to.deep.equal(['stop-agent']);
    });

    it('does not adopt the agent preview when the user cancels while reading its status', async () => {
        let resolveStatus!: (value: QaapAgentPreviewState) => void;
        const h = harness([], { _phase: 'ready-to-run', activePreviewRunId: undefined });
        agentPreview.qaapAgentPreviewDeps.status = () => new Promise(resolve => { resolveStatus = resolve; });
        const pending = streaming.startDevServerExtracted(h.ctx, PLAN, DESCRIPTOR as never);
        await new Promise(resolve => setImmediate(resolve));
        h.ctx.devRunCancelledByUser = true;
        h.ctx.devRunGeneration++;
        resolveStatus(agentState('starting'));
        await pending;
        await h.settle();
        expect(h.ctx.devRunCancelledByUser).to.equal(true);
        expect(h.phases).to.deep.equal([]);
        expect(h.calls).to.deep.equal([]);
    });

    it('stops the backend preview when the user cancels while waiting for it to become ready', async () => {
        const h = harness([agentState('starting')], { _phase: 'ready-to-run', activePreviewRunId: undefined }, 1);
        agentPreview.qaapAgentPreviewDeps.delay = async () => {
            agentPreview.stopQaapAgentPreview(h.ctx);
            h.ctx.devRunCancelledByUser = true;
            h.ctx.devRunGeneration++;
        };
        await streaming.startDevServerExtracted(h.ctx, PLAN, DESCRIPTOR as never);
        await h.ctx.agentPreviewStop;
        await h.settle();
        expect(h.phases).to.deep.equal(['starting']);
        expect(h.calls).to.deep.equal(['stop-agent']);
    });
});
