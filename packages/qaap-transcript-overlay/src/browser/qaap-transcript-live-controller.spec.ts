// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { Emitter } from '@theia/core/lib/common/event';
import type { QaapAgentConversationDTO, QaapAgentConversationSummaryDTO, QaapAgentMessageDTO } from '../common/qaap-transcript-agent-types';
import { buildConversationTranscriptFingerprint } from '../common/qaap-transcript-incremental-update';
import { applyConversationSummaryDelta } from '../common/qaap-transcript-sse-delta';
import { QaapTranscriptLiveController } from './qaap-transcript-live-controller';
import {
    enableTranscriptRenderMetrics,
    getTranscriptRenderMetricsSnapshot,
    resetTranscriptRenderMetrics,
} from '../common/qaap-transcript-render-metrics';

const summary = (partial: Partial<QaapAgentConversationSummaryDTO> = {}): QaapAgentConversationSummaryDTO => ({
    id: 'conv-1',
    cwd: '/repo',
    agentId: 'qaiq',
    title: 'Test',
    status: 'streaming',
    createdAt: 1,
    updatedAt: 10,
    messageCount: 1,
    ...partial,
});

const conv = (partial: Partial<QaapAgentConversationDTO> = {}): QaapAgentConversationDTO => ({
    id: 'conv-1',
    cwd: '/repo',
    agentId: 'qaiq',
    title: 'Test',
    status: 'streaming',
    createdAt: 1,
    updatedAt: 10,
    messages: [{ id: 'u1', role: 'user', content: 'hi', createdAt: 5 }],
    ...partial,
});

describe('QaapTranscriptLiveController', () => {
    beforeEach(() => {
        (global as unknown as { window: typeof globalThis }).window = globalThis;
        enableTranscriptRenderMetrics(true);
        resetTranscriptRenderMetrics();
    });

    afterEach(() => {
        resetTranscriptRenderMetrics();
        enableTranscriptRenderMetrics(false);
    });

    it('handleSummaryUpdated updates conv state but skips render for a metadata-only SSE tick while streaming', () => {
        // `updatedAt` alone is no longer part of the transcript fingerprint (see
        // qaap-transcript-incremental-update#fingerprintConversationHeader): a summary tick that only
        // bumps `updatedAt` with byte-identical messages must not force a DOM rebuild every tick.
        let rendered = 0;
        let lastConv = conv();
        const changeEmitter = new Emitter<void>();
        const controller = new QaapTranscriptLiveController({
            isWatching: () => true,
            getOpenSummary: () => summary(),
            setOpenSummary: () => undefined,
            getLastConv: () => lastConv,
            setLastConv: next => { if (next) { lastConv = next; } },
            getLastSseDeltaAt: () => Date.now(),
            setLastSseDeltaAt: () => undefined,
            findSummaryById: () => summary(),
            refreshConversation: async () => undefined,
            renderConversation: () => { rendered += 1; },
            onApprovalRefresh: () => undefined,
            conversationsOnDidChange: changeEmitter.event,
        });
        controller.handleSummaryUpdated(summary({ updatedAt: 11 }));
        expect(rendered).to.equal(0);
        expect(lastConv.updatedAt).to.equal(11);
        const metrics = getTranscriptRenderMetricsSnapshot();
        expect(metrics.sse_summary_metadata_skip).to.equal(1);
        expect(metrics.sse_summary_fingerprint_check).to.equal(0);
        controller.dispose();
        changeEmitter.dispose();
    });

    it('handleSummaryUpdated falls back to the fingerprint path when summary message count is ahead', () => {
        let rendered = 0;
        let lastConv = conv();
        const changeEmitter = new Emitter<void>();
        const controller = new QaapTranscriptLiveController({
            isWatching: () => true,
            getOpenSummary: () => summary(),
            setOpenSummary: () => undefined,
            getLastConv: () => lastConv,
            setLastConv: next => { if (next) { lastConv = next; } },
            getLastSseDeltaAt: () => Date.now(),
            setLastSseDeltaAt: () => undefined,
            findSummaryById: () => summary(),
            refreshConversation: async () => undefined,
            renderConversation: () => { rendered += 1; },
            onApprovalRefresh: () => undefined,
            conversationsOnDidChange: changeEmitter.event,
        });
        controller.handleSummaryUpdated(summary({ messageCount: 2, updatedAt: 11 }));
        expect(rendered).to.equal(0);
        const metrics = getTranscriptRenderMetricsSnapshot();
        expect(metrics.sse_summary_metadata_skip).to.equal(0);
        expect(metrics.sse_summary_fingerprint_check).to.equal(1);
        controller.dispose();
        changeEmitter.dispose();
    });

    it('handleSummaryUpdated forces a refetch when the conversation settles', async () => {
        let refreshCalls = 0;
        let settled = 0;
        let lastConv = conv();
        const changeEmitter = new Emitter<void>();
        const controller = new QaapTranscriptLiveController({
            // Deterministic regardless of any global `document` a sibling spec
            // file's jsdom lifecycle may have left in place — jsdom's default
            // `document.visibilityState` is 'prerender', not 'visible', which
            // would otherwise make `refreshNow()` skip silently depending on
            // test run order (see the isDocumentVisible fallback in the
            // controller). This test is about the settle-refetch behavior, not
            // document visibility, so pin it explicitly.
            isDocumentVisible: () => true,
            isWatching: () => true,
            getOpenSummary: () => summary({ status: 'idle' }),
            setOpenSummary: () => undefined,
            getLastConv: () => lastConv,
            setLastConv: next => { if (next) { lastConv = next; } },
            getLastSseDeltaAt: () => Date.now(),
            setLastSseDeltaAt: () => undefined,
            findSummaryById: () => summary({ status: 'idle' }),
            refreshConversation: async () => { refreshCalls += 1; },
            renderConversation: () => undefined,
            onApprovalRefresh: () => undefined,
            onStatusSettled: () => { settled += 1; },
            conversationsOnDidChange: changeEmitter.event,
        });
        (controller as unknown as { watchedConversationId: string }).watchedConversationId = 'conv-1';
        controller.handleSummaryUpdated(summary({ status: 'idle' }));
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(refreshCalls).to.be.greaterThan(0);
        expect(settled).to.equal(1);
        expect(lastConv.status).to.equal('idle');
        controller.dispose();
        changeEmitter.dispose();
    });

    it('holds a streaming summary at idle while its Stop is pending, so a stale frame cannot restore Stop', () => {
        let lastConv = conv({ status: 'idle' });
        const changeEmitter = new Emitter<void>();
        const controller = new QaapTranscriptLiveController({
            isWatching: () => true,
            isStopPending: () => true,
            getOpenSummary: () => summary({ status: 'idle' }),
            setOpenSummary: () => undefined,
            getLastConv: () => lastConv,
            setLastConv: next => { if (next) { lastConv = next; } },
            getLastSseDeltaAt: () => undefined,
            setLastSseDeltaAt: () => undefined,
            findSummaryById: () => summary({ status: 'idle' }),
            refreshConversation: async () => undefined,
            renderConversation: () => undefined,
            onApprovalRefresh: () => undefined,
            conversationsOnDidChange: changeEmitter.event,
        });
        controller.handleSummaryUpdated(summary({ status: 'streaming', updatedAt: 12 }));
        expect(lastConv.status).to.equal('idle');
        controller.dispose();
        changeEmitter.dispose();
    });

    it('handleSummaryUpdated force-polls when visual verification pending clears while idle', async () => {
        let forcePollCalls = 0;
        let openSummary = summary({ status: 'idle', visualVerificationPending: true });
        let lastConv = conv({ status: 'idle' });
        const changeEmitter = new Emitter<void>();
        const controller = new QaapTranscriptLiveController({
            isDocumentVisible: () => true,
            isWatching: () => true,
            getOpenSummary: () => openSummary,
            setOpenSummary: next => { openSummary = next; },
            getLastConv: () => lastConv,
            setLastConv: next => { if (next) { lastConv = next; } },
            getLastSseDeltaAt: () => Date.now(),
            setLastSseDeltaAt: () => undefined,
            findSummaryById: () => openSummary,
            refreshConversation: async options => {
                if (options?.forcePoll) {
                    forcePollCalls += 1;
                }
            },
            renderConversation: () => undefined,
            onApprovalRefresh: () => undefined,
            conversationsOnDidChange: changeEmitter.event,
        });
        (controller as unknown as { watchedConversationId: string }).watchedConversationId = 'conv-1';
        controller.handleSummaryUpdated(summary({
            status: 'idle',
            visualVerificationPending: undefined,
            updatedAt: 20,
        }));
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(forcePollCalls).to.be.greaterThan(0);
        expect(openSummary.visualVerificationPending).to.equal(undefined);
        controller.dispose();
        changeEmitter.dispose();
    });

    it('streaming fallback poll refetches when SSE is silent', async function (): Promise<void> {
        this.timeout(6_000);
        let refreshCalls = 0;
        let lastConv = conv();
        const changeEmitter = new Emitter<void>();
        const controller = new QaapTranscriptLiveController({
            // See the comment in the "forces a refetch when the conversation
            // settles" test above: pin document visibility so the fallback
            // poll's refetch isn't silently skipped by a sibling spec file's
            // leaked jsdom `document` (default visibilityState 'prerender').
            isDocumentVisible: () => true,
            isWatching: () => true,
            getOpenSummary: () => summary(),
            setOpenSummary: () => undefined,
            getLastConv: () => lastConv,
            setLastConv: next => { if (next) { lastConv = next; } },
            getLastSseDeltaAt: () => undefined,
            setLastSseDeltaAt: () => undefined,
            findSummaryById: () => summary(),
            refreshConversation: async options => {
                if (options?.forcePoll) {
                    refreshCalls += 1;
                }
            },
            renderConversation: () => undefined,
            onApprovalRefresh: () => undefined,
            conversationsOnDidChange: changeEmitter.event,
        });
        controller.watch('conv-1');
        await new Promise(resolve => setTimeout(resolve, 4_500));
        expect(refreshCalls).to.be.greaterThan(0);
        controller.dispose();
        changeEmitter.dispose();
    });

    describe('active-task fallback poll', () => {

        interface FakeTimer { at: number; handler: () => void }
        let now = 0;
        let timers = new Map<number, FakeTimer>();
        let nextTimerId = 1;
        const realSetTimeout = globalThis.setTimeout;
        const realClearTimeout = globalThis.clearTimeout;
        const realDateNow = Date.now;

        const advance = async (ms: number): Promise<void> => {
            const until = now + ms;
            await Promise.resolve();
            await Promise.resolve();
            for (;;) {
                const due = [...timers.entries()]
                    .filter(([, timer]) => timer.at <= until)
                    .sort((a, b) => a[1].at - b[1].at)[0];
                if (!due) {
                    break;
                }
                timers.delete(due[0]);
                now = due[1].at;
                due[1].handler();
                await Promise.resolve();
                await Promise.resolve();
            }
            now = until;
        };

        beforeEach(() => {
            now = 1_000_000;
            timers = new Map();
            nextTimerId = 1;
            Date.now = () => now;
            globalThis.setTimeout = ((handler: () => void, delay?: number) => {
                const id = nextTimerId++;
                timers.set(id, { at: now + (delay ?? 0), handler });
                return id;
            }) as unknown as typeof setTimeout;
            globalThis.clearTimeout = ((id: number) => { timers.delete(id); }) as unknown as typeof clearTimeout;
        });

        afterEach(() => {
            globalThis.setTimeout = realSetTimeout;
            globalThis.clearTimeout = realClearTimeout;
            Date.now = realDateNow;
        });

        function createPolledController(state: { lastConv: QaapAgentConversationDTO | undefined; sseAt?: number }): {
            controller: QaapTranscriptLiveController;
            forcePolls: number[];
            dispose: () => void;
        } {
            const forcePolls: number[] = [];
            const changeEmitter = new Emitter<void>();
            const controller = new QaapTranscriptLiveController({
                isDocumentVisible: () => true,
                isWatching: () => true,
                getOpenSummary: () => summary(),
                setOpenSummary: () => undefined,
                getLastConv: () => state.lastConv,
                setLastConv: next => { state.lastConv = next; },
                getLastSseDeltaAt: () => state.sseAt,
                setLastSseDeltaAt: at => { state.sseAt = at; },
                findSummaryById: () => summary(),
                refreshConversation: async options => {
                    if (options?.forcePoll) {
                        forcePolls.push(now);
                    }
                },
                renderConversation: () => undefined,
                onApprovalRefresh: () => undefined,
                conversationsOnDidChange: changeEmitter.event,
            });
            return {
                controller,
                forcePolls,
                dispose: () => {
                    controller.dispose();
                    changeEmitter.dispose();
                },
            };
        }

        it('keeps polling while the conversation has not loaded yet, then refetches once it streams', async () => {
            const state: { lastConv: QaapAgentConversationDTO | undefined } = { lastConv: undefined };
            const { controller, forcePolls, dispose } = createPolledController(state);
            controller.watch('conv-1');
            await advance(3_500);
            state.lastConv = conv({ status: 'streaming' });
            const before = forcePolls.length;
            await advance(6_000);
            expect(forcePolls.length).to.be.greaterThan(before);
            dispose();
        });

        it('ensureActivePoll re-arms the poll after a follow-up into an idle task', async () => {
            const state: { lastConv: QaapAgentConversationDTO | undefined } = { lastConv: conv({ status: 'idle' }) };
            const { controller, forcePolls, dispose } = createPolledController(state);
            controller.watch('conv-1');
            await advance(10_000);
            const idleCount = forcePolls.length;
            controller.ensureActivePoll();
            state.lastConv = conv({ status: 'streaming' });
            await advance(3_100);
            expect(forcePolls.length).to.be.greaterThan(idleCount);
            dispose();
        });

        it('backs off from 3s to 5s while live events are silent and stops once the turn settles', async () => {
            const state: { lastConv: QaapAgentConversationDTO | undefined } = { lastConv: conv({ status: 'streaming' }) };
            const { controller, forcePolls, dispose } = createPolledController(state);
            const start = Date.now();
            controller.watch('conv-1');
            await advance(30_000);
            const gaps = forcePolls.map((at, index) => at - (index === 0 ? start : forcePolls[index - 1]));
            expect(gaps.slice(0, 4)).to.deep.equal([3_000, 4_000, 5_000, 5_000]);
            state.lastConv = conv({ status: 'idle' });
            await advance(5_000);
            const settledCount = forcePolls.length;
            await advance(60_000);
            expect(forcePolls.length).to.equal(settledCount);
            expect(timers.size).to.equal(0);
            dispose();
        });

        it('does not poll while live deltas keep arriving', async () => {
            const state: { lastConv: QaapAgentConversationDTO | undefined; sseAt?: number } = { lastConv: conv({ status: 'streaming' }) };
            const { controller, forcePolls, dispose } = createPolledController(state);
            controller.watch('conv-1');
            for (let i = 0; i < 20; i++) {
                state.sseAt = Date.now();
                await advance(1_000);
            }
            expect(forcePolls).to.deep.equal([]);
            dispose();
        });

        it('rehydrates from the server when the tab becomes visible, even if the local copy looks idle', async () => {
            const state: { lastConv: QaapAgentConversationDTO | undefined } = { lastConv: conv({ status: 'idle' }) };
            const { controller, forcePolls, dispose } = createPolledController(state);
            controller.watch('conv-1');
            await advance(1_000);
            controller.handleDocumentVisible();
            await advance(0);
            expect(forcePolls.length).to.equal(1);
            dispose();
        });

        it('reports which conversation it is watching', () => {
            const { controller, dispose } = createPolledController({ lastConv: undefined });
            controller.watch('conv-1');
            expect(controller.isWatchingConversation('conv-1')).to.equal(true);
            expect(controller.isWatchingConversation('pending-new-chat-1')).to.equal(false);
            dispose();
        });
    });
});

describe('QaapTranscriptLiveController secretRequestPending', () => {
    beforeEach(() => {
        (global as unknown as { window: typeof globalThis }).window = globalThis;
    });

    /** Applies one summary tick to an open conversation and counts the approval refreshes it asked for. */
    function refreshesFor(previous: boolean | undefined, incoming: boolean | undefined): number {
        let refreshes = 0;
        let lastConv = conv({ updatedAt: 10, secretRequestPending: previous });
        const changeEmitter = new Emitter<void>();
        const controller = new QaapTranscriptLiveController({
            isWatching: () => true,
            getOpenSummary: () => summary(),
            setOpenSummary: () => undefined,
            getLastConv: () => lastConv,
            setLastConv: next => { if (next) { lastConv = next; } },
            getLastSseDeltaAt: () => Date.now(),
            setLastSseDeltaAt: () => undefined,
            findSummaryById: () => summary(),
            refreshConversation: async () => undefined,
            renderConversation: () => undefined,
            onApprovalRefresh: () => { refreshes += 1; },
            conversationsOnDidChange: changeEmitter.event,
        });
        controller.handleSummaryUpdated(summary({ updatedAt: 11, secretRequestPending: incoming }));
        controller.dispose();
        changeEmitter.dispose();
        return refreshes;
    }

    it('arms the approval poll when a helper secret request starts', () => {
        expect(refreshesFor(undefined, true)).to.equal(1);
    });

    it('arms the approval poll again when the request ends', () => {
        expect(refreshesFor(true, undefined)).to.equal(1);
    });

    it('does not refresh approvals on a summary tick that leaves the flag unchanged', () => {
        expect(refreshesFor(undefined, undefined)).to.equal(0);
        expect(refreshesFor(true, true)).to.equal(0);
    });
});

/**
 * Loaded messages from global index `oldestIndex`; odd indexes are agent rows with 15 trace events.
 * `onTraceRead` fires on every read of such a row's trace, which a full fingerprint walk always does.
 */
function loadedMessages(count: number, oldestIndex: number, onTraceRead: () => void = () => undefined): QaapAgentMessageDTO[] {
    return Array.from({ length: count }, (_, index) => {
        const globalIndex = oldestIndex + index;
        const message: QaapAgentMessageDTO = {
            id: `msg-${globalIndex}`,
            role: globalIndex % 2 === 1 ? 'agent' : 'user',
            content: `Message ${globalIndex}`,
            createdAt: 1000 + globalIndex,
        };
        if (message.role === 'agent') {
            const traceEvents = Array.from({ length: 15 }, (_event, eventIndex) => ({
                type: 'tool_call' as const,
                id: `tc-${globalIndex}-${eventIndex}`,
                name: 'Bash',
                args: `{"cmd":"echo ${globalIndex}-${eventIndex}"}`,
                status: 'completed' as const,
                result: `ok-${globalIndex}-${eventIndex}`,
            }));
            Object.defineProperty(message, 'traceEvents', {
                enumerable: true,
                get: (): typeof traceEvents => {
                    onTraceRead();
                    return traceEvents;
                },
            });
        }
        return message;
    });
}

/** A streaming thread of 400 loaded messages (600..999) out of 1000 on the server. */
function pagedConv(onTraceRead: () => void, partial: Partial<QaapAgentConversationDTO> = {}): QaapAgentConversationDTO {
    return conv({
        status: 'streaming',
        totalMessageCount: 1000,
        oldestLoadedIndex: 600,
        hasOlderMessages: true,
        messages: loadedMessages(400, 600, onTraceRead),
        ...partial,
    });
}

class LiveControllerProbe extends QaapTranscriptLiveController {
    resolveChange(last: QaapAgentConversationDTO, next: QaapAgentConversationDTO): boolean | undefined {
        return this.resolveSummaryFingerprintChange(last, next);
    }
}

interface LiveHarness {
    readonly controller: LiveControllerProbe;
    readonly state: { conv: QaapAgentConversationDTO; rendered: number; settled: number };
    dispose(): void;
}

function createLiveHarness(initial: QaapAgentConversationDTO): LiveHarness {
    const changeEmitter = new Emitter<void>();
    const state = { conv: initial, rendered: 0, settled: 0 };
    const controller = new LiveControllerProbe({
        isWatching: () => true,
        getOpenSummary: () => undefined,
        setOpenSummary: () => undefined,
        getLastConv: () => state.conv,
        setLastConv: next => { if (next) { state.conv = next; } },
        getLastSseDeltaAt: () => Date.now(),
        setLastSseDeltaAt: () => undefined,
        findSummaryById: () => undefined,
        refreshConversation: async () => undefined,
        renderConversation: () => { state.rendered += 1; },
        onApprovalRefresh: () => undefined,
        onStatusSettled: () => { state.settled += 1; },
        conversationsOnDidChange: changeEmitter.event,
    });
    return {
        controller,
        state,
        dispose: (): void => {
            controller.dispose();
            changeEmitter.dispose();
        },
    };
}

describe('QaapTranscriptLiveController summary ticks with paginated and unpaginated threads', () => {
    beforeEach(() => {
        (global as unknown as { window: typeof globalThis }).window = globalThis;
        enableTranscriptRenderMetrics(true);
        resetTranscriptRenderMetrics();
    });

    afterEach(() => {
        resetTranscriptRenderMetrics();
        enableTranscriptRenderMetrics(false);
    });

    it('does no transcript walk and no render on a plain streaming tick of a paginated thread', () => {
        let walks = 0;
        const harness = createLiveHarness(pagedConv(() => { walks += 1; }));
        for (let tick = 1; tick <= 20; tick++) {
            // Each SSE message render replaces the conversation object.
            harness.state.conv = { ...harness.state.conv, updatedAt: 100 + tick };
            harness.controller.handleSummaryUpdated(summary({ status: 'streaming', messageCount: 1000, lastMessageRole: 'agent', updatedAt: 200 + tick }));
        }
        expect(harness.state.rendered).to.equal(0);
        expect(walks).to.equal(0);
        const metrics = getTranscriptRenderMetricsSnapshot();
        expect(metrics.sse_summary_metadata_skip).to.equal(20);
        expect(metrics.sse_summary_fingerprint_check).to.equal(0);
        harness.dispose();
    });

    it('keeps a paginated thread quiet when a live append or an older page moves the loaded span', () => {
        let walks = 0;
        const onRead = (): void => { walks += 1; };
        const base = pagedConv(onRead);
        const appended: QaapAgentMessageDTO = { id: 'msg-1000', role: 'user', content: 'next', createdAt: 3000 };

        // The thread store bumps the total together with the append: the metadata skip applies.
        const bumped = createLiveHarness({ ...base, messages: [...base.messages, appended], totalMessageCount: 1001 });
        bumped.controller.handleSummaryUpdated(summary({ status: 'streaming', messageCount: 1001, lastMessageRole: 'user', updatedAt: 20 }));
        expect(bumped.state.rendered).to.equal(0);
        expect(getTranscriptRenderMetricsSnapshot().sse_summary_metadata_skip).to.equal(1);
        bumped.dispose();

        // A stale total fails the count check; the delta check still finds no change.
        const stale = createLiveHarness({ ...base, messages: [...base.messages, appended] });
        stale.controller.handleSummaryUpdated(summary({ status: 'streaming', messageCount: 1001, lastMessageRole: 'user', updatedAt: 21 }));
        expect(stale.state.rendered).to.equal(0);
        expect(getTranscriptRenderMetricsSnapshot().sse_summary_fingerprint_check).to.equal(1);
        stale.dispose();

        // An older page moves `oldestLoadedIndex` and keeps the total at 1000.
        const prepended = createLiveHarness({
            ...base,
            messages: [...loadedMessages(200, 400, onRead), ...base.messages],
            oldestLoadedIndex: 400,
        });
        prepended.controller.handleSummaryUpdated(summary({ status: 'streaming', messageCount: 1000, lastMessageRole: 'agent', updatedAt: 22 }));
        expect(prepended.state.rendered).to.equal(0);
        prepended.dispose();

        expect(walks).to.equal(0);
    });

    it('renders or settles on each summary field change of a paginated thread', () => {
        let walks = 0;
        const harness = createLiveHarness(pagedConv(() => { walks += 1; }));
        const tick = (patch: Partial<QaapAgentConversationSummaryDTO>): void => {
            harness.controller.handleSummaryUpdated(summary({ status: 'streaming', messageCount: 1000, lastMessageRole: 'agent', updatedAt: 300, ...patch }));
        };

        tick({ title: 'Renamed', linesAdded: 3, contextUsage: { inputTokens: 10, outputTokens: 2 } });
        expect(harness.state.rendered).to.equal(0);

        tick({ autoApprove: false });
        expect(harness.state.rendered).to.equal(1);
        expect(harness.state.conv.autoApprove).to.equal(false);

        tick({ autoApprove: false });
        expect(harness.state.rendered).to.equal(1);

        tick({ messageCount: 1001, lastMessageRole: 'user' });
        expect(harness.state.rendered).to.equal(1);

        harness.controller.handleSummaryUpdated(summary({ status: 'idle', messageCount: 1001, updatedAt: 400 }));
        expect(harness.state.settled).to.equal(1);
        expect(harness.state.rendered).to.equal(1);

        harness.controller.handleSummaryUpdated(summary({ status: 'streaming', messageCount: 1001, lastMessageRole: 'user', updatedAt: 401 }));
        expect(harness.state.rendered).to.equal(2);

        expect(walks).to.equal(0);
        harness.dispose();
    });

    it('keeps the unpaginated decisions: same-count and role-mismatch ticks stay quiet, autoApprove off and status changes render or settle', () => {
        let walks = 0;
        const harness = createLiveHarness(conv({
            status: 'streaming',
            messages: loadedMessages(2, 0, () => { walks += 1; }),
        }));
        harness.controller.handleSummaryUpdated(summary({ status: 'streaming', messageCount: 2, lastMessageRole: 'agent', updatedAt: 15 }));
        expect(harness.state.rendered).to.equal(0);
        expect(getTranscriptRenderMetricsSnapshot().sse_summary_metadata_skip).to.equal(1);

        harness.controller.handleSummaryUpdated(summary({ status: 'streaming', messageCount: 2, lastMessageRole: 'user', updatedAt: 16 }));
        expect(harness.state.rendered).to.equal(0);

        harness.controller.handleSummaryUpdated(summary({ status: 'streaming', messageCount: 2, lastMessageRole: 'agent', autoApprove: false, updatedAt: 17 }));
        expect(harness.state.rendered).to.equal(1);

        harness.controller.handleSummaryUpdated(summary({ status: 'idle', messageCount: 2, updatedAt: 18 }));
        expect(harness.state.settled).to.equal(1);
        expect(walks).to.equal(0);
        harness.dispose();
    });

    it('renders exactly when the fingerprint comparison does, for every summary field, with zero transcript walks', () => {
        let walks = 0;
        const onRead = (): void => { walks += 1; };
        const fixtures: readonly { readonly label: string; readonly serverTotal: number; readonly make: () => QaapAgentConversationDTO }[] = [
            { label: 'unpaginated streaming', serverTotal: 2, make: () => conv({ status: 'streaming', messages: loadedMessages(2, 0, onRead) }) },
            { label: 'unpaginated idle', serverTotal: 2, make: () => conv({ status: 'idle', messages: loadedMessages(2, 0, onRead) }) },
            { label: 'unpaginated autoApprove off', serverTotal: 2, make: () => conv({ status: 'streaming', autoApprove: false, messages: loadedMessages(2, 0, onRead) }) },
            { label: 'paginated streaming', serverTotal: 1000, make: () => pagedConv(onRead) },
            { label: 'paginated, append without total bump', serverTotal: 1001, make: () => pagedConv(onRead, { messages: loadedMessages(401, 600, onRead) }) },
            { label: 'paginated without total field', serverTotal: 1000, make: () => pagedConv(onRead, { totalMessageCount: undefined }) },
            {
                label: 'paginated idle with queue, checkpoint and limitResume',
                serverTotal: 1000,
                make: () => pagedConv(onRead, {
                    status: 'idle',
                    autoApprove: false,
                    pendingUserMessages: [{ id: 'p1', content: 'queued', createdAt: 60 }],
                    pendingUserMessagesPaused: true,
                    checkpoints: [{ id: 'cp-1', messageId: 'msg-999', label: 'turn', commit: 'abc', ref: 'refs/qaap/1', capturedAt: 50 }],
                    limitResume: { at: 99, messageId: 'msg-999', attempt: 1 },
                }),
            },
        ];
        const mutations: readonly { readonly label: string; readonly patch: (serverTotal: number) => Partial<QaapAgentConversationSummaryDTO> }[] = [
            { label: 'same tick', patch: () => ({}) },
            { label: 'updatedAt and title', patch: () => ({ updatedAt: 500, title: 'Renamed' }) },
            { label: 'autoApprove false', patch: () => ({ autoApprove: false }) },
            { label: 'autoApprove true', patch: () => ({ autoApprove: true }) },
            { label: 'autoApprove cleared', patch: () => ({ autoApprove: undefined }) },
            { label: 'messageCount plus one', patch: total => ({ messageCount: total + 1 }) },
            { label: 'messageCount minus two', patch: total => ({ messageCount: total - 2 }) },
            { label: 'last role user', patch: () => ({ lastMessageRole: 'user' }) },
            { label: 'last role agent', patch: () => ({ lastMessageRole: 'agent' }) },
            { label: 'autoApprove false and count plus one', patch: total => ({ autoApprove: false, messageCount: total + 1 }) },
            {
                label: 'git lines and context usage',
                patch: () => ({ linesAdded: 42, linesRemoved: 7, contextUsage: { inputTokens: 1200, outputTokens: 300 }, contextWindowSize: 200_000, contextUsageEstimated: true }),
            },
            { label: 'secretRequestPending', patch: () => ({ secretRequestPending: true }) },
            { label: 'activity, preview, priority, paused', patch: () => ({ activityLabel: 'Running tests', lastMessagePreview: 'preview', priority: true, paused: true }) },
            {
                label: 'turnPhase and contextCompaction (not read by the delta)',
                patch: () => ({
                    turnPhase: { kind: 'verifying', status: 'running', attempt: 1, maxAttempts: 2, startedAt: 515 },
                    contextCompaction: { status: 'complete', startedAt: 500, completedAt: 515, compactedMessageCount: 10, sourceMessageCount: 40 },
                } as Partial<QaapAgentConversationSummaryDTO>),
            },
        ];

        let renderCases = 0;
        for (const fixture of fixtures) {
            for (const mutation of mutations) {
                const incoming = summary({ status: 'streaming', messageCount: fixture.serverTotal, lastMessageRole: 'agent', ...mutation.patch(fixture.serverTotal) });
                const base = fixture.make();
                const expectedRender = buildConversationTranscriptFingerprint(base) !== buildConversationTranscriptFingerprint(applyConversationSummaryDelta(base, incoming));
                renderCases += expectedRender ? 1 : 0;

                walks = 0;
                const harness = createLiveHarness(base);
                harness.controller.handleSummaryUpdated(incoming);
                const label = `${fixture.label} + ${mutation.label}`;
                expect(harness.state.rendered === 1, label).to.equal(expectedRender);
                expect(walks, `${label} walks`).to.equal(0);
                harness.dispose();
            }
        }
        // The matrix must exercise real renders, not only skips.
        expect(renderCases).to.be.greaterThan(fixtures.length);
    });

    it('falls back to the full comparison when a structural field is not shared', () => {
        const base = pagedConv(() => undefined, {
            checkpoints: [{ id: 'cp-1', messageId: 'msg-999', label: 'turn', commit: 'abc', ref: 'refs/qaap/1', capturedAt: 50 }],
            pendingUserMessages: [{ id: 'p1', content: 'queued', createdAt: 60 }],
            limitResume: { at: 99, messageId: 'msg-999', attempt: 1 },
        });
        const { controller, dispose } = createLiveHarness(base);
        expect(controller.resolveChange(base, { ...base, messages: [...base.messages] })).to.equal(undefined);
        expect(controller.resolveChange(base, { ...base, oldestLoadedIndex: 550 })).to.equal(undefined);
        expect(controller.resolveChange(base, { ...base, hasOlderMessages: false })).to.equal(undefined);
        expect(controller.resolveChange(base, { ...base, pendingUserMessages: [] })).to.equal(undefined);
        expect(controller.resolveChange(base, { ...base, pendingUserMessagesPaused: true })).to.equal(undefined);
        expect(controller.resolveChange(base, { ...base, checkpoints: [] })).to.equal(undefined);
        expect(controller.resolveChange(base, { ...base, limitResume: { at: 101, messageId: 'msg-999', attempt: 2 } })).to.equal(undefined);
        expect(controller.resolveChange(base, { ...base, status: 'idle' })).to.equal(true);
        expect(controller.resolveChange(base, { ...base, updatedAt: 99 })).to.equal(false);
        dispose();
    });
});
