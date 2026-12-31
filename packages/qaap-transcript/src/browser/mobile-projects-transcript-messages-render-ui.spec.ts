// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapTranscriptTraceEventDTO } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';
import { Disposable } from '@theia/core/lib/common/disposable';
import {
    QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID,
} from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { QaapAgentMessageDTO, QaapAgentMessageSegmentDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { TRANSCRIPT_ACTIVITY_ROW_ATTR } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-incremental-update';
import {
    enableTranscriptRenderMetrics,
    getTranscriptRenderMetricsSnapshot,
    resetTranscriptRenderMetrics,
} from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-render-metrics';
import { seedTranscriptSemanticProgressClock } from '../common/qaap-transcript-semantic-progress';
import { MobileProjectsTranscriptMessagesArtifactsUi } from './mobile-projects-transcript-messages-artifacts-ui';
import { MobileProjectsTranscriptMessagesContentUi } from './mobile-projects-transcript-messages-content-ui';
import { MobileProjectsTranscriptMessagesRenderUi } from './mobile-projects-transcript-messages-render-ui';
import { MobileProjectsTranscriptMessagesResolversUi } from './mobile-projects-transcript-messages-resolvers-ui';
import { MobileProjectsTranscriptMessagesToolUi } from './mobile-projects-transcript-messages-tool-ui';
import { MobileProjectsTranscriptMessagesUserUi } from './mobile-projects-transcript-messages-user-ui';
import { MobileProjectsTranscriptUi } from '@theia/qaap-transcript-overlay/lib/browser/mobile-projects-transcript-ui';
import { ensureTranscriptScrollController } from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-scroll-controller';
import type { MobileProjectsTranscriptMessagesHost } from './mobile-projects-transcript-messages-ui';
import type { WorkHubTranscriptBridge } from '@theia/qaap-transcript-overlay/lib/browser/work-hub-transcript-bridge';
import { useSuiteAnimationFrameStub, useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { QAAP_DAILY_WELCOME_PHRASES, qaapDailyWelcomePhraseIndex } from '../common/qaap-daily-welcome-phrase';

disableImportJSDOM();

describe('MobileProjectsTranscriptMessagesRenderUi', () => {

    useSuiteJSDOM();
    useSuiteAnimationFrameStub();

    beforeEach(() => {
        if (!HTMLElement.prototype.scrollTo) {
            HTMLElement.prototype.scrollTo = () => undefined;
        }
    });

    function createRenderUi(): {
        renderUi: MobileProjectsTranscriptMessagesRenderUi;
        host: MobileProjectsTranscriptMessagesHost;
    } {
        const host = {
            transcriptUi: new MobileProjectsTranscriptUi(),
            transcriptUserScrollPinDispose: Disposable.NULL,
            transcriptLastConv: undefined,
            transcriptLastRenderedConversationId: undefined,
            transcriptLastRenderedMessageId: undefined,
            transcriptLastFingerprint: undefined,
            transcriptLastStreamProgressAt: undefined,
            transcriptLastSemanticProgressKey: undefined,
            transcriptLastTransportEventAt: undefined,
            transcriptChatHost: undefined,
            transcriptComposerDraft: '',
            transcriptComposerHost: undefined,
            transcriptComposerProject: undefined,
            transcriptComposerSummary: undefined,
            transcriptOpenProject: undefined,
            transcriptOpenSummary: undefined,
            transcriptOpenSummaryId: undefined,
            transcriptPreviewRequestPending: false,
            transcriptPreviewRequestRunning: false,
            transcriptMarkdownIt: {
                render: (content: string) => content,
            },
            projectsService: {} as MobileProjectsTranscriptMessagesHost['projectsService'],
            projects: [],
            projectRowsUi: {
                localizeActivityLabel: (label: string) => label,
            },
            transcriptHeaderUi: { refreshTranscriptExecutionChrome: () => undefined },
            transcriptLiveUi: { refreshTranscriptApprovals: async () => undefined },
            transcriptStickyComposerUi: {} as MobileProjectsTranscriptMessagesHost['transcriptStickyComposerUi'],
            executionSurfaceTabsUi: {} as MobileProjectsTranscriptMessagesHost['executionSurfaceTabsUi'],
            maybeSyncTranscriptVisuallySettledChrome: () => undefined,
            workHub: {} as WorkHubTranscriptBridge,
        } as unknown as MobileProjectsTranscriptMessagesHost;
        const workHub = {
            isAgentsHubLanding: () => true,
            shouldEmbedAgentsHubRecentsInWorkspaceTranscript: () => false,
            createAgentsHubQuickActionsBlock: () => {
                const block = document.createElement('div');
                block.className = 'theia-mobile-agent-transcript-empty-actions';
                return block;
            },
            renderChatWorkInTranscript: () => undefined,
            renderInlineApproval: () => undefined,
        } as unknown as WorkHubTranscriptBridge;
        const contentUi = new MobileProjectsTranscriptMessagesContentUi(host as never);
        const resolversUi = new MobileProjectsTranscriptMessagesResolversUi(host as never, contentUi);
        const toolUi = new MobileProjectsTranscriptMessagesToolUi(host as never, contentUi, resolversUi);
        const artifactsUi = new MobileProjectsTranscriptMessagesArtifactsUi(host, contentUi, resolversUi, toolUi);
        let renderUi!: MobileProjectsTranscriptMessagesRenderUi;
        const userUi = new MobileProjectsTranscriptMessagesUserUi(host, contentUi, toolUi, (messageHost, conv) => {
            renderUi.renderTranscriptMessages(messageHost, conv);
        });
        renderUi = new MobileProjectsTranscriptMessagesRenderUi(host, workHub, contentUi, userUi, artifactsUi, toolUi);
        return { renderUi, host };
    }

    function streamingIdleConv(): QaapAgentConversationDTO {
        return {
            id: QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID,
            cwd: '/workspace',
            agentId: 'codex',
            title: '',
            status: 'streaming',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            messages: [{
                id: 'user-1',
                role: 'user',
                content: 'Fix a bug',
                createdAt: Date.now(),
            }],
        };
    }

    function emptyIdleConv(): QaapAgentConversationDTO {
        return {
            id: QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID,
            cwd: '/workspace',
            agentId: 'codex',
            title: '',
            status: 'idle',
            createdAt: 0,
            updatedAt: Date.now(),
            messages: [],
        };
    }

    function conversationWithMessages(messages: QaapAgentConversationDTO['messages']): QaapAgentConversationDTO {
        return {
            id: 'conv-scroll',
            cwd: '/workspace',
            agentId: 'codex',
            title: 'Scroll',
            status: 'streaming',
            createdAt: 0,
            updatedAt: Date.now(),
            messages,
        };
    }

    it('keeps empty landing chats as chat prompts without the project creation hero', () => {
        const { renderUi, host } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);
        const composerHost = document.createElement('div');
        host.transcriptComposerHost = composerHost;

        const conv: QaapAgentConversationDTO = {
            id: QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID,
            cwd: '/workspace',
            agentId: 'codex',
            title: 'Idle',
            status: 'idle',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            messages: [],
        };

        renderUi.renderTranscriptMessages(chatHost, conv);
        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);

        expect(messageHost.querySelector('.theia-mobile-agent-transcript-empty')).to.equal(null);
        expect(messageHost.querySelector('.theia-mobile-agent-transcript-empty-welcome')).to.not.equal(null);
        // The welcome line is the phrase of the day.
        expect(messageHost.querySelector('.theia-mobile-agent-transcript-empty-title')?.textContent)
            .to.equal(QAAP_DAILY_WELCOME_PHRASES[qaapDailyWelcomePhraseIndex()]);
        expect(messageHost.querySelector('.theia-mobile-agent-transcript-empty-subtitle')).to.equal(null);
        expect(messageHost.textContent).to.not.contain('Describe the outcome.');
        expect(composerHost.classList.contains('theia-mod-show-quick-actions')).to.equal(true);
    });

    it('clears streaming activity row when switching to an empty conversation', () => {
        const { renderUi, host } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        const streaming = streamingIdleConv();
        host.transcriptLastConv = streaming;
        host.transcriptLastRenderedConversationId = streaming.id;
        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
        const ghost = document.createElement('div');
        ghost.setAttribute(TRANSCRIPT_ACTIVITY_ROW_ATTR, 'true');
        ghost.className = 'theia-mobile-agent-transcript-msg theia-mod-agent theia-mod-streaming theia-mobile-agent-activity';
        ghost.innerHTML = '<div class="theia-mobile-agent-stream-line theia-mod-planning"><span class="theia-mobile-agent-stream-label">Planning next moves…</span></div>';
        messageHost.append(ghost);
        expect(messageHost.querySelector(`[${TRANSCRIPT_ACTIVITY_ROW_ATTR}]`)).to.not.equal(null);

        host.transcriptLastConv = emptyIdleConv();
        renderUi.renderTranscriptMessages(chatHost, emptyIdleConv());
        expect(messageHost.querySelector(`[${TRANSCRIPT_ACTIVITY_ROW_ATTR}]`)).to.equal(null);
        expect(messageHost.querySelector('.theia-mobile-agent-stream-line')).to.equal(null);
    });

    it('shows actionable timeout chrome when an agent turn has no first response', () => {
        const { renderUi, host } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        let cancelled = 0;
        let retried = 0;
        host.cancelOpenTranscriptStream = () => {
            cancelled += 1;
        };
        host.retryOpenTranscriptStream = () => {
            retried += 1;
            const seeded = seedTranscriptSemanticProgressClock();
            host.transcriptLastStreamProgressAt = seeded.at;
            host.transcriptLastSemanticProgressKey = seeded.key;
            host.transcriptLastTransportEventAt = seeded.at;
            renderUi.renderTranscriptMessages(chatHost, streaming);
        };
        // No agent output yet and the stream is stale (no heartbeat for 46 s): the failure card shows.
        // A live stream never shows it, see the next test.
        host.transcriptLastStreamProgressAt = Date.now() - 301_000;
        host.transcriptLastTransportEventAt = Date.now() - 46_000;

        const streaming = streamingIdleConv();
        host.transcriptLastConv = streaming;
        renderUi.renderTranscriptMessages(chatHost, streaming);

        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
        const activityRow = messageHost.querySelector<HTMLElement>(`[${TRANSCRIPT_ACTIVITY_ROW_ATTR}]`);
        expect(activityRow).to.not.equal(null);
        expect(activityRow?.classList.contains('theia-mod-stream-timed-out')).to.equal(true);
        expect(activityRow?.querySelector('.theia-mobile-agent-stream-label')?.textContent)
            .to.equal('The agent didn’t respond in time');

        const banner = activityRow?.querySelector<HTMLElement>('.theia-mobile-agent-stream-timeout-banner');
        expect(banner?.textContent).to.contain('The agent didn’t respond in time');
        const buttons = [...banner?.querySelectorAll<HTMLButtonElement>('button') ?? []];
        expect(buttons.map(button => button.textContent)).to.deep.equal(['Cancel', 'Retry']);
        buttons[0].click();
        buttons[1].click();
        expect(cancelled).to.equal(1);
        expect(retried).to.equal(1);
        const refreshedRow = messageHost.querySelector<HTMLElement>(`[${TRANSCRIPT_ACTIVITY_ROW_ATTR}]`);
        expect(refreshedRow?.classList.contains('theia-mod-stream-timed-out')).to.equal(false);
        expect(messageHost.querySelector('.theia-mobile-agent-stream-timeout-banner')).to.equal(null);
    });

    it('shows a slow notice, never the failure card, while a live stream has no agent output for minutes', () => {
        const { renderUi, host } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        // 5 min without output, but the heartbeat is fresh: the backend still says streaming.
        host.transcriptLastStreamProgressAt = Date.now() - 301_000;
        host.transcriptLastTransportEventAt = Date.now();

        const streaming = streamingIdleConv();
        host.transcriptLastConv = streaming;
        renderUi.renderTranscriptMessages(chatHost, streaming);

        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
        const activityRow = messageHost.querySelector<HTMLElement>(`[${TRANSCRIPT_ACTIVITY_ROW_ATTR}]`);
        expect(activityRow).to.not.equal(null);
        expect(activityRow?.classList.contains('theia-mod-stream-timed-out')).to.equal(false);
        expect(activityRow?.querySelector('.theia-mobile-agent-stream-label')?.textContent)
            .to.not.equal('The agent didn’t respond in time');
        expect(messageHost.querySelector('.theia-mobile-agent-stream-timeout-banner')).to.equal(null);
    });

    it('patches the live activity row in place while awaiting the agent response', () => {
        const { renderUi } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        enableTranscriptRenderMetrics(true);
        try {
            const streaming = streamingIdleConv();
            renderUi.renderTranscriptMessages(chatHost, streaming);
            const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
            const initialRow = messageHost.querySelector<HTMLElement>(`[${TRANSCRIPT_ACTIVITY_ROW_ATTR}]`);
            expect(initialRow).to.not.equal(null);

            resetTranscriptRenderMetrics();
            renderUi.renderTranscriptMessages(chatHost, {
                ...streaming,
                updatedAt: streaming.updatedAt + 1,
            });

            const patchedRow = messageHost.querySelector<HTMLElement>(`[${TRANSCRIPT_ACTIVITY_ROW_ATTR}]`);
            expect(patchedRow).to.equal(initialRow);
            expect(patchedRow?.getAttribute('aria-busy')).to.equal('true');
            expect(patchedRow?.dataset.qaapAgenticState).to.equal('streaming');
            const metrics = getTranscriptRenderMetricsSnapshot();
            expect(metrics.render_patch_activity).to.equal(1);
            expect(metrics.render_patch_activity_in_place).to.equal(1);
            expect(metrics.render_patch_activity_replace).to.equal(0);
            expect(metrics.render_full).to.equal(0);
        } finally {
            resetTranscriptRenderMetrics();
            enableTranscriptRenderMetrics(false);
        }
    });

    it('keeps only one live activity row when duplicate rows are mounted', () => {
        const { renderUi, host } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        const streaming = streamingIdleConv();
        host.transcriptLastConv = streaming;
        renderUi.renderTranscriptMessages(chatHost, streaming);
        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
        const activityRow = messageHost.querySelector<HTMLElement>(`[${TRANSCRIPT_ACTIVITY_ROW_ATTR}]`);
        expect(activityRow).to.not.equal(null);

        messageHost.append(activityRow!.cloneNode(true));
        expect(messageHost.querySelectorAll(`[${TRANSCRIPT_ACTIVITY_ROW_ATTR}]`)).to.have.length(2);

        renderUi.renderTranscriptMessages(chatHost, {
            ...streaming,
            updatedAt: streaming.updatedAt + 1,
        });

        expect(messageHost.querySelectorAll(`[${TRANSCRIPT_ACTIVITY_ROW_ATTR}]`)).to.have.length(1);
        expect(messageHost.querySelector(`[${TRANSCRIPT_ACTIVITY_ROW_ATTR}]`)).to.equal(activityRow);
    });

    it('streaming turn distribution — incremental patch tiers dominate over full rebuilds', () => {
        const { renderUi, host } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        // jsdom does not define the global `CSS` object that some rich-content/tool rendering
        // touches (CSS.escape / CSS.supports). Shim it for the bench; real browsers provide it.
        const cssHost = globalThis as unknown as { CSS?: { escape(v: string): string; supports(...a: unknown[]): boolean } };
        if (!cssHost.CSS) {
            cssHost.CSS = { escape: (value: string) => value, supports: () => false };
        }

        enableTranscriptRenderMetrics(true);
        resetTranscriptRenderMetrics();
        try {
            const base = Date.now();
            const user: QaapAgentMessageDTO = { id: 'user-1', role: 'user', content: 'Fix a bug', createdAt: base };
            const words = ('I inspected the module and found the off-by-one in the loop bound. '
                + 'The fix clamps the index and adds a guard so the tail element is never skipped. '
                + 'I also added a regression test covering the boundary. Everything compiles and the suite is green.')
                .split(' ');
            const mk = (segments: QaapAgentMessageSegmentDTO[], tick: number): QaapAgentConversationDTO => ({
                id: 'conv-bench', cwd: '/workspace', agentId: 'codex', title: '', status: 'streaming',
                createdAt: base, updatedAt: base + tick,
                messages: [user, { id: 'agent-1', role: 'agent', content: '', segments, createdAt: base + 1 }],
            });
            const tool = (finished: boolean): QaapAgentMessageSegmentDTO => ({
                type: 'tool', name: 'Read', toolUseId: 't1', args: JSON.stringify({ path: 'src/loop.ts' }),
                result: finished ? 'ok' : undefined, finished,
            });
            const snapshots: QaapAgentConversationDTO[] = [];
            let tick = 0;
            // Phase 1: the thinking segment grows word by word.
            const thinkWords = 'Planning the fix for the loop bound off by one'.split(' ');
            for (let i = 1; i <= thinkWords.length; i++) {
                snapshots.push(mk([{ type: 'thinking', content: thinkWords.slice(0, i).join(' ') }], tick++));
            }
            // Phase 2: a tool appears, runs, finishes.
            snapshots.push(mk([{ type: 'thinking', content: thinkWords.join(' ') }, tool(false)], tick++));
            snapshots.push(mk([{ type: 'thinking', content: thinkWords.join(' ') }, tool(true)], tick++));
            // Phase 3: the final answer paragraph streams in word by word.
            for (let w = 1; w <= words.length; w++) {
                snapshots.push(mk([
                    { type: 'thinking', content: thinkWords.join(' ') },
                    tool(true),
                    { type: 'text', content: words.slice(0, w).join(' ') },
                ], tick++));
            }

            let prev: QaapAgentConversationDTO | undefined;
            for (const snap of snapshots) {
                host.transcriptLastConv = prev;
                renderUi.renderTranscriptMessages(chatHost, snap);
                prev = snap;
            }

            const m = getTranscriptRenderMetricsSnapshot() as unknown as Record<string, number>;
            const full = m.render_full ?? 0;
            const patchTotal = Object.entries(m)
                .filter(([key]) => key.startsWith('render_patch_') && !key.startsWith('render_patch_none'))
                .reduce((sum, [, value]) => sum + (value ?? 0), 0);
            const pick = (prefix: string): Record<string, number> =>
                Object.fromEntries(Object.entries(m).filter(([key]) => key.startsWith(prefix)).filter(([, v]) => v));
            // This bench is also the measurement harness for the fine-grained-rendering backlog:
            // its console output is the render-tier distribution used to prioritise the remaining
            // coarse fallbacks (#2 agent-row replace). NOTE: the test host stubs `transcriptMarkdownIt`
            // and there is no markdown Web Worker under jsdom, so the streaming markdown tail cost
            // (#1) is NOT represented here — measure that one live with enableTranscriptRenderMetrics().
            // eslint-disable-next-line no-console
            console.log('[streaming-distribution-bench] ' + JSON.stringify({
                ticks: snapshots.length,
                render_full: full,
                render_full_rows_rebuilt: m.render_full_rows_rebuilt ?? 0,
                patchTotal,
                lastAgent: pick('render_patch_last_agent'),
                append: m.render_patch_append ?? 0,
                activity: pick('render_patch_activity'),
                none: pick('render_patch_none'),
                skip: pick('render_skip'),
            }, undefined, 2));

            // Regression guard: the incremental path must dominate — a full rebuild must NOT fire on
            // every tick, and in-place patches must outnumber full rebuilds for a normal growing turn.
            expect(patchTotal).to.be.greaterThan(0);
            expect(full).to.be.lessThan(snapshots.length);
            expect(patchTotal).to.be.greaterThan(full);
        } finally {
            resetTranscriptRenderMetrics();
            enableTranscriptRenderMetrics(false);
        }
    });

    it('keeps the whole answer on screen when the turn ends after its text grew inside one trace event', () => {
        const { renderUi, host } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);
        const base = Date.now();
        const mk = (text: string, status: 'streaming' | 'completed'): QaapAgentConversationDTO => ({
            id: 'conv-grown', cwd: '/workspace', agentId: 'claude', title: '', status: 'streaming', createdAt: base, updatedAt: base,
            messages: [
                { id: 'user-1', role: 'user', content: 'go', createdAt: base },
                {
                    id: 'agent-1', role: 'agent', content: '', createdAt: base + 1,
                    traceEvents: [
                        { type: 'tool_call', id: 't1', name: 'Read', args: '{}', status: 'completed', result: 'ok' },
                        { type: 'assistant_text', id: 'x1', content: text, status },
                    ],
                },
            ],
        });
        const opened = mk(`Opening. ${'The answer so far. '.repeat(20)}`, 'streaming');
        renderUi.renderTranscriptMessages(chatHost, opened);
        host.transcriptLastConv = opened;
        const whole = mk(`Opening. ${'The answer so far. '.repeat(20)}And its last words.`, 'completed');
        expect(renderUi.resolveTranscriptAgentSegments(opened, opened.messages[1])?.at(-1)).to.have.property('type', 'text');
        const text = renderUi.resolveTranscriptAgentSegments(whole, whole.messages[1])?.at(-1);
        expect(text?.type === 'text' && text.content).to.contain('And its last words.');
        renderUi.settleVisuallySettledAgentTranscript(renderUi.resolveTranscriptMessageHost(chatHost), whole);
        expect(chatHost.textContent).to.contain('And its last words.');
        chatHost.remove();
    });

    it('mounts the final answer when its first streaming tick read as process text', () => {
        // The first SSE flush of the closing answer can carry only a prefix that reads as process
        // text ('', 'Let me…'), so no block was mounted, and every later in-place tick found no
        // host and only refreshed the timeline: the answer stayed invisible until the turn settled.
        const { renderUi, host } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);
        const cssHost = globalThis as unknown as { CSS?: { escape(v: string): string; supports(...a: unknown[]): boolean } };
        if (!cssHost.CSS) {
            cssHost.CSS = { escape: (value: string) => value, supports: () => false };
        }
        const base = Date.now();
        const user: QaapAgentMessageDTO = { id: 'user-1', role: 'user', content: 'Explain anchoring', createdAt: base };
        // The live wire carries traceEvents only (trace-first storage drops segments).
        const tool = (id: string, name: string, finished: boolean): QaapTranscriptTraceEventDTO => ({
            type: 'tool_call', id, name, args: '{}', status: finished ? 'completed' : 'running', ...(finished ? { result: 'ok' } : {}),
        });
        const intro: QaapTranscriptTraceEventDTO = { type: 'assistant_text', id: 'text-1', content: 'I will read the transcript code first.', status: 'completed' };
        const mk = (traceEvents: QaapTranscriptTraceEventDTO[], tick: number): QaapAgentConversationDTO => ({
            id: 'conv-coalesced', cwd: '/workspace', agentId: 'qaiq', title: '', status: 'streaming',
            createdAt: base, updatedAt: base + tick,
            messages: [user, { id: 'agent-1', role: 'agent', content: '', traceEvents, createdAt: base + 1 }],
        });
        // Past 280 characters a closing text is an answer, not process prose.
        const longParagraph = 'The transcript keeps the reader anchored while new markdown streams into the tail. '.repeat(4);
        const answer = (text: string): QaapTranscriptTraceEventDTO[] =>
            [intro, tool('t1', 'Read', true), tool('t2', 'Grep', true), { type: 'assistant_text', id: 'text-2', content: text, status: 'streaming' }];
        const snapshots = [
            mk([{ ...intro, status: 'streaming' }], 0),
            mk([intro, tool('t1', 'Read', false)], 1),
            mk([intro, tool('t1', 'Read', true), tool('t2', 'Grep', false)], 2),
            // The answer's first flush holds only a prefix that reads as process text.
            mk(answer('Let me'), 3),
            mk(answer(`Let me explain. ${longParagraph}`), 4),
            mk(answer(`Let me explain. ${longParagraph} The reader stays anchored while the agent streams.`), 5),
        ];
        let prev: QaapAgentConversationDTO | undefined;
        for (const snap of snapshots) {
            host.transcriptLastConv = prev;
            renderUi.renderTranscriptMessages(chatHost, snap);
            prev = snap;
        }

        const row = renderUi.resolveTranscriptMessageHost(chatHost).querySelector<HTMLElement>('[data-transcript-message-id="agent-1"]');
        expect(row, 'the agent row is mounted').to.not.equal(null);
        expect(row!.querySelector('[data-transcript-segment-index="3"]'), 'the answer block exists').to.not.equal(null);
        expect(row!.textContent).to.contain('The reader stays anchored while the agent streams.');
        chatHost.remove();
    });

    it('keeps the setup indicator DOM mounted across activity refreshes and full rebuilds', () => {
        const { renderUi, host } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        const streaming = streamingIdleConv();
        host.transcriptLastConv = streaming;
        renderUi.renderTranscriptMessages(chatHost, streaming);
        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
        const activityRow = messageHost.querySelector<HTMLElement>(`[${TRANSCRIPT_ACTIVITY_ROW_ATTR}]`);
        const setup = activityRow?.querySelector<HTMLElement>('.qaap-agent-setup');
        expect(activityRow).to.not.equal(null);
        expect(setup).to.not.equal(null);
        expect(activityRow?.hidden).to.equal(false);

        renderUi.renderTranscriptMessages(chatHost, {
            ...streaming,
            updatedAt: streaming.updatedAt + 1,
        });
        const patchedRow = messageHost.querySelector<HTMLElement>(`[${TRANSCRIPT_ACTIVITY_ROW_ATTR}]`);
        expect(patchedRow).to.equal(activityRow);
        expect(patchedRow?.querySelector('.qaap-agent-setup')).to.equal(setup);
        expect(patchedRow?.hidden).to.equal(false);

        // Same conversation, but no previous snapshot → patch misses → full rebuild must remount
        // the same activity/setup DOM instead of destroying the shimmer indicator.
        host.transcriptLastConv = undefined;
        host.transcriptLastRenderedConversationId = streaming.id;
        renderUi.renderTranscriptMessages(chatHost, {
            ...streaming,
            updatedAt: streaming.updatedAt + 2,
        });
        const rebuiltRow = messageHost.querySelector<HTMLElement>(`[${TRANSCRIPT_ACTIVITY_ROW_ATTR}]`);
        expect(rebuiltRow).to.equal(activityRow);
        expect(rebuiltRow?.querySelector('.qaap-agent-setup')).to.equal(setup);
        expect(rebuiltRow?.hidden).to.equal(false);
        expect(rebuiltRow?.querySelector('.theia-mobile-agent-stream-meta')).to.not.equal(null);

        const reusedFooter = renderUi.buildTranscriptVirtualFooter(streaming, {
            existingActivityRow: rebuiltRow,
        });
        expect(reusedFooter).to.include(rebuiltRow!);
        expect(rebuiltRow?.querySelector('.qaap-agent-setup')).to.equal(setup);
    });

    it('renders optimistic image previews in pending user rows', () => {
        const { renderUi } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        const conv: QaapAgentConversationDTO = {
            id: QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID,
            cwd: '/workspace',
            agentId: 'codex',
            title: 'shot',
            status: 'streaming',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            messages: [{
                id: 'pending-user-1',
                role: 'user',
                content: '',
                createdAt: Date.now(),
                optimisticImagePreviews: [{ src: 'data:image/png;base64,ZmFrZQ==', fileName: 'shot.png' }],
            }],
        };
        renderUi.renderTranscriptMessages(chatHost, conv);
        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
        const img = messageHost.querySelector<HTMLImageElement>('.theia-mobile-agent-transcript-user-attachment-image');
        expect(img?.src).to.contain('data:image/png;base64,ZmFrZQ==');
        expect(messageHost.querySelector('.theia-mobile-agent-transcript-user-attachment-title')?.textContent).to.equal('shot.png');
    });

    it('renders optimistic SVG previews in pending user rows', () => {
        const { renderUi } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        const conv: QaapAgentConversationDTO = {
            id: QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID,
            cwd: '/workspace',
            agentId: 'codex',
            title: 'svg',
            status: 'streaming',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            messages: [{
                id: 'pending-user-2',
                role: 'user',
                content: '',
                createdAt: Date.now(),
                optimisticImagePreviews: [{
                    src: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
                    fileName: 'huggingface-color.svg',
                }],
            }],
        };
        renderUi.renderTranscriptMessages(chatHost, conv);
        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
        const img = messageHost.querySelector<HTMLImageElement>('.theia-mobile-agent-transcript-user-attachment-image');
        expect(img?.src).to.contain('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=');
        expect(messageHost.querySelector('.theia-mobile-agent-transcript-user-attachment-title')?.textContent)
            .to.equal('huggingface-color.svg');
    });

    it('places a newly submitted user turn into reading position', async () => {
        const { renderUi, host } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);
        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
        // Reader is scrolled up (far from the live edge) → the new turn must pin for reading.
        Object.defineProperty(messageHost, 'scrollHeight', { configurable: true, value: 4000 });
        let scrollToCalls = 0;
        messageHost.scrollTo = () => {
            scrollToCalls++;
        };

        const previous = conversationWithMessages([
            { id: 'user-1', role: 'user', content: 'First', createdAt: 1 },
            { id: 'agent-1', role: 'agent', content: 'Done', createdAt: 2 },
        ]);
        host.transcriptLastConv = previous;
        host.transcriptLastRenderedConversationId = previous.id;

        renderUi.renderTranscriptMessages(chatHost, conversationWithMessages([
            ...previous.messages,
            { id: 'user-2', role: 'user', content: 'Next', createdAt: 3 },
        ]));

        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        expect(scrollToCalls).to.equal(1);
        expect(messageHost.querySelectorAll('.theia-mod-transcript-reading-anchor')).to.have.length.at.least(2);
        expect(messageHost.classList.contains('theia-mod-transcript-reading-runway')).to.equal(true);
        expect(messageHost.style.getPropertyValue('--qaap-transcript-reading-context-px')).to.equal('40px');
        expect(messageHost.style.getPropertyValue('--qaap-transcript-reading-runway-px')).to.equal('0px');
        // New turn pins for reading; stream may grow off-screen until Jump to latest.
        expect(ensureTranscriptScrollController(messageHost).phase).to.equal('detached');
    });

    it('follows the live edge when a turn is submitted from the bottom', async () => {
        const { renderUi, host } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);
        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
        // Reader is sitting on the live edge (20px from bottom ≤ 32px band).
        Object.defineProperties(messageHost, {
            scrollTop: { configurable: true, writable: true, value: 0 },
            clientHeight: { configurable: true, value: 400 },
            scrollHeight: { configurable: true, value: 420 },
        });
        messageHost.scrollTo = () => { /* follow-tail is glued; no write expected */ };

        const previous = conversationWithMessages([
            { id: 'user-1', role: 'user', content: 'First', createdAt: 1 },
            { id: 'agent-1', role: 'agent', content: 'Done', createdAt: 2 },
        ]);
        host.transcriptLastConv = previous;
        host.transcriptLastRenderedConversationId = previous.id;

        renderUi.renderTranscriptMessages(chatHost, conversationWithMessages([
            ...previous.messages,
            { id: 'user-2', role: 'user', content: 'Next', createdAt: 3 },
        ]));

        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        const controller = ensureTranscriptScrollController(messageHost);
        // Submitting from the live edge follows the stream instead of pinning the turn.
        expect(controller.phase).to.equal('following');
        expect(controller.shouldFollowTail()).to.equal(true);
        expect(messageHost.classList.contains('theia-mod-transcript-reading-runway')).to.equal(false);
        expect(messageHost.querySelectorAll('.theia-mod-transcript-reading-anchor')).to.have.length(0);
    });

    it('positions a user turn when SSE coalesces it with the agent placeholder', async () => {
        const { renderUi, host } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);
        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
        // Reader is scrolled up (far from the live edge) → the coalesced turn must pin.
        Object.defineProperty(messageHost, 'scrollHeight', { configurable: true, value: 4000 });
        let scrollToCalls = 0;
        messageHost.scrollTo = () => {
            scrollToCalls++;
        };

        const previous = conversationWithMessages([
            { id: 'user-1', role: 'user', content: 'First', createdAt: 1 },
            { id: 'agent-1', role: 'agent', content: 'Done', createdAt: 2 },
        ]);
        host.transcriptLastConv = previous;
        host.transcriptLastRenderedConversationId = previous.id;

        renderUi.renderTranscriptMessages(chatHost, conversationWithMessages([
            ...previous.messages,
            { id: 'user-2', role: 'user', content: 'Next', createdAt: 3 },
            { id: 'agent-2', role: 'agent', content: '', createdAt: 4 },
        ]));

        expect(messageHost.querySelector('[data-transcript-message-id="user-2"]')).to.not.equal(null);
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        expect(scrollToCalls).to.equal(1);
        expect(ensureTranscriptScrollController(messageHost).phase).to.equal('detached');
    });

    it('positions a virtualized user turn by index even when its row is not mounted', () => {
        const { renderUi } = createRenderUi();
        const messageHost = document.createElement('div');
        Object.defineProperty(messageHost, 'clientHeight', { configurable: true, value: 400 });
        // Reader is scrolled up (far from the live edge) → position by index, do not follow.
        Object.defineProperty(messageHost, 'scrollHeight', { configurable: true, value: 4000 });
        const calls: Array<{ index: number; contextPx?: number }> = [];
        const list = {
            scrollToIndex: (index: number, contextPx?: number): void => {
                calls.push({ index, contextPx });
            },
        };

        (renderUi as unknown as {
            positionTranscriptVirtualListAtUserTurn(
                host: HTMLElement,
                virtualList: typeof list,
                index: number,
            ): void;
        }).positionTranscriptVirtualListAtUserTurn(messageHost, list, 63);

        expect(calls).to.deep.equal([{ index: 63, contextPx: 56 }]);
        expect(ensureTranscriptScrollController(messageHost).phase).to.equal('detached');
    });

    it('does not resolve or build offscreen virtual agent rows across streaming deltas', () => {
        const { renderUi, host } = createRenderUi();
        const messageHost = document.createElement('div');
        const previous = conversationWithMessages(Array.from({ length: 60 }, (_, index) => ({
            id: `message-${index}`,
            role: index % 2 === 0 ? 'user' as const : 'agent' as const,
            content: index === 59 ? 'answer' : `message ${index}`,
            createdAt: index,
        })));
        host.transcriptLastConv = previous;

        let findCalls = 0;
        let replaceCalls = 0;
        let rowBuilds = 0;
        let segmentResolutions = 0;
        let footerUpdates = 0;
        let itemCount = 0;
        let renderItem: ((index: number) => HTMLElement) | undefined;
        const transcriptUi = host.transcriptUi;
        const mount = transcriptUi.mount.bind(transcriptUi);
        transcriptUi.mount = (scrollHost, conv, callback) => {
            renderItem = callback;
            return mount(scrollHost, conv, callback);
        };

        const internals = renderUi as unknown as {
            resolveTranscriptMessageHost: () => HTMLElement;
            shouldFollowTranscriptTail: () => boolean;
            buildTranscriptVirtualFooter: () => HTMLElement[];
            resolveTranscriptAgentSegments: () => undefined;
            createTranscriptMessageRowAtIndex: () => HTMLElement;
        };
        const createTranscriptMessageRowAtIndex = internals.createTranscriptMessageRowAtIndex;
        internals.resolveTranscriptMessageHost = () => messageHost;
        internals.shouldFollowTranscriptTail = () => false;
        internals.buildTranscriptVirtualFooter = () => [document.createElement('div')];
        internals.resolveTranscriptAgentSegments = () => {
            segmentResolutions++;
            return undefined;
        };
        internals.createTranscriptMessageRowAtIndex = () => {
            rowBuilds++;
            return document.createElement('div');
        };
        renderUi.artifactsUi.ensurePinnedTranscriptLiveStatus = () => undefined;
        renderUi.renderTranscriptMessagesVirtual(messageHost, previous);
        const list = transcriptUi.activeList!;
        rowBuilds = 0;
        segmentResolutions = 0;
        const findRowByAttribute = list.findRowByAttribute.bind(list);
        const replaceRowByAttribute = list.replaceRowByAttribute.bind(list);
        const setItemCount = list.setItemCount.bind(list);
        const setFooter = list.setFooter.bind(list);
        list.findRowByAttribute = (...args) => {
            findCalls++;
            return findRowByAttribute(...args);
        };
        list.replaceRowByAttribute = (...args) => {
            replaceCalls++;
            return replaceRowByAttribute(...args);
        };
        list.setItemCount = (count, resetSizes) => {
            itemCount = count;
            setItemCount(count, resetSizes);
        };
        list.setFooter = children => {
            footerUpdates++;
            setFooter(children);
        };

        let latest = previous;
        for (let delta = 0; delta < 32; delta++) {
            const lastMessage = latest.messages[59];
            latest = {
                ...latest,
                messages: latest.messages.map((message, index) => index === 59
                    ? { ...message, content: `${lastMessage.content}!` }
                    : message),
            };
            expect(renderUi.tryPatchStreamingTranscriptVirtual(messageHost, latest, 'last-agent')).to.equal(true);
        }

        expect(findCalls).to.equal(32);
        expect(replaceCalls).to.equal(0);
        expect(segmentResolutions).to.equal(0);
        expect(rowBuilds).to.equal(0);
        expect(footerUpdates).to.equal(32);
        expect(itemCount).to.equal(60);
        expect(host.transcriptLastConv).to.equal(latest);
        expect(host.transcriptLastRenderedMessageId).to.equal('message-59');

        internals.createTranscriptMessageRowAtIndex = createTranscriptMessageRowAtIndex;
        const remountedRow = renderItem!(59);
        expect(remountedRow.textContent).to.contain(latest.messages[59].content);
    });

    it('opens an existing conversation at the latest user turn instead of the absolute bottom', () => {
        const { renderUi } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);
        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
        let scrollToCalls = 0;
        messageHost.scrollTo = () => {
            scrollToCalls++;
        };

        renderUi.renderTranscriptMessages(chatHost, conversationWithMessages([
            { id: 'user-1', role: 'user', content: 'First', createdAt: 1 },
            { id: 'agent-1', role: 'agent', content: 'Done', createdAt: 2 },
            { id: 'user-2', role: 'user', content: 'Continue here', createdAt: 3 },
            { id: 'agent-2', role: 'agent', content: 'Long answer', createdAt: 4 },
        ]));

        expect(scrollToCalls).to.equal(1);
        expect(ensureTranscriptScrollController(messageHost).phase).to.equal('detached');
    });

    it('keeps following the live edge after jump-to-latest while streaming with text selected', async () => {
        const { renderUi, host } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        const streaming = conversationWithMessages([
            { id: 'user-1', role: 'user', content: 'Explain this bug', createdAt: 1 },
            { id: 'agent-1', role: 'agent', content: 'First chunk', createdAt: 2 },
        ]);
        renderUi.renderTranscriptMessages(chatHost, streaming);
        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
        let scrollTop = 0;
        let scrollHeight = 1200;
        Object.defineProperties(messageHost, {
            scrollTop: {
                configurable: true,
                get: () => scrollTop,
                set: (value: number) => { scrollTop = value; },
            },
            clientHeight: { configurable: true, value: 400 },
            scrollHeight: {
                configurable: true,
                get: () => scrollHeight,
            },
            scrollTo: {
                configurable: true,
                value(options: ScrollToOptions): void {
                    if (typeof options.top === 'number') {
                        scrollTop = options.top;
                    }
                },
            },
        });
        scrollTop = 120;
        const controller = ensureTranscriptScrollController(messageHost);
        controller.notifyUserDetach('wheel');

        const content = messageHost.querySelector('.theia-mobile-agent-transcript-content');
        if (content?.firstChild) {
            const range = document.createRange();
            range.selectNodeContents(content.firstChild);
            const selection = document.getSelection()!;
            selection.removeAllRanges();
            selection.addRange(range);
            expect(selection.isCollapsed).to.equal(false);
        }
        // `selectionchange` is asynchronous: the text was already selected when the user jumps.
        await new Promise(resolve => setTimeout(resolve, 0));
        controller.jumpToLatest();
        scrollTop = 800;

        host.transcriptLastConv = streaming;
        host.transcriptLastRenderedConversationId = streaming.id;
        scrollHeight = 1400;
        renderUi.renderTranscriptMessages(chatHost, conversationWithMessages([
            { id: 'user-1', role: 'user', content: 'Explain this bug', createdAt: 1 },
            { id: 'agent-1', role: 'agent', content: 'First chunk with more streaming tokens', createdAt: 2 },
        ]));

        expect(controller.phase).to.equal('following');
        await new Promise<void>(resolve => {
            requestAnimationFrame(() => {
                requestAnimationFrame(() => resolve());
            });
        });
        expect(scrollTop).to.equal(1000); // max scrollTop = scrollHeight - clientHeight
    });

    it('does not apply a stale captured anchor after jump-to-latest on streaming patch', async () => {
        const { renderUi, host } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        const streaming = conversationWithMessages([
            { id: 'user-1', role: 'user', content: 'Explain this bug', createdAt: 1 },
            { id: 'agent-1', role: 'agent', content: 'First chunk', createdAt: 2 },
        ]);
        renderUi.renderTranscriptMessages(chatHost, streaming);
        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
        let scrollTop = 120;
        let scrollHeight = 1200;
        Object.defineProperties(messageHost, {
            scrollTop: {
                configurable: true,
                get: () => scrollTop,
                set: (value: number) => { scrollTop = value; },
            },
            clientHeight: { configurable: true, value: 400 },
            scrollHeight: {
                configurable: true,
                get: () => scrollHeight,
            },
            scrollTo: {
                configurable: true,
                value(options: ScrollToOptions): void {
                    if (typeof options.top === 'number') {
                        scrollTop = options.top;
                    }
                },
            },
        });
        const controller = ensureTranscriptScrollController(messageHost);
        controller.notifyUserDetach('wheel');
        const staleAnchor = { ...controller.captureAnchor(messageHost), top: 120 };
        controller.jumpToLatest();
        scrollTop = 800;

        host.transcriptLastConv = streaming;
        host.transcriptLastRenderedConversationId = streaming.id;
        scrollHeight = 1400;
        renderUi.renderTranscriptMessages(chatHost, conversationWithMessages([
            { id: 'user-1', role: 'user', content: 'Explain this bug', createdAt: 1 },
            { id: 'agent-1', role: 'agent', content: 'First chunk with more streaming tokens', createdAt: 2 },
        ]));

        (renderUi as unknown as {
            applyTranscriptScrollAfterMutation(host: HTMLElement, anchor?: { top: number }): void;
        }).applyTranscriptScrollAfterMutation(messageHost, staleAnchor);

        expect(controller.phase).to.equal('following');
        await new Promise<void>(resolve => {
            requestAnimationFrame(() => {
                requestAnimationFrame(() => resolve());
            });
        });
        expect(scrollTop).to.equal(1000); // max scrollTop = scrollHeight - clientHeight
    });

    it('skips the preserve-anchor pass after an in-place tail patch while the reader is detached', () => {
        // Each preserve-anchor costs two rAFs of forced layout reads; an in-place patch of the
        // last row cannot move a still-mounted anchor row, so it must not queue one per SSE flush.
        const { renderUi, host } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);
        const cssHost = globalThis as unknown as { CSS?: { escape(v: string): string; supports(...a: unknown[]): boolean } };
        if (!cssHost.CSS) {
            cssHost.CSS = { escape: (value: string) => value, supports: () => false };
        }
        const agent = (text: string): QaapAgentMessageDTO => ({
            id: 'agent-1', role: 'agent', content: '', createdAt: 2,
            traceEvents: [{ type: 'assistant_text', id: 'text-1', content: text, status: 'streaming' }],
        });
        const user: QaapAgentMessageDTO = { id: 'user-1', role: 'user', content: 'Explain this bug', createdAt: 1 };
        const first = conversationWithMessages([user, agent('First chunk')]);
        renderUi.renderTranscriptMessages(chatHost, first);
        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
        const controller = ensureTranscriptScrollController(messageHost);
        controller.notifyUserDetach('wheel');

        host.transcriptLastConv = first;
        host.transcriptLastRenderedConversationId = first.id;
        enableTranscriptRenderMetrics(true);
        resetTranscriptRenderMetrics();
        try {
            renderUi.renderTranscriptMessages(chatHost, conversationWithMessages([user, agent('First chunk with more streaming tokens')]));
            expect(getTranscriptRenderMetricsSnapshot().render_patch_last_agent_in_place).to.equal(1);
        } finally {
            resetTranscriptRenderMetrics();
            enableTranscriptRenderMetrics(false);
        }
        expect(controller.isPreserveAnchorPending()).to.equal(false);
        chatHost.remove();
    });

    function settledConversation(
        id: string,
        messages: QaapAgentConversationDTO['messages'],
    ): QaapAgentConversationDTO {
        return {
            id,
            cwd: '/workspace',
            agentId: 'codex',
            title: 'Settled',
            status: 'settled',
            createdAt: 0,
            updatedAt: Date.now(),
            messages,
        };
    }

    it('skips re-rendering an unchanged settled conversation into the same host (render storm guard)', () => {
        const { renderUi, host } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        enableTranscriptRenderMetrics(true);
        try {
            const settled = settledConversation('conv-settled', [
                { id: 'user-1', role: 'user', content: 'Done?', createdAt: 1 },
                { id: 'agent-1', role: 'agent', content: 'All done.', createdAt: 2 },
            ]);

            // First paint: full rebuild, stamps the host.
            renderUi.renderTranscriptMessages(chatHost, settled);
            let snapshot = getTranscriptRenderMetricsSnapshot();
            expect(snapshot.render_full).to.equal(1);
            expect(snapshot.render_patch_none).to.equal(1);
            expect(snapshot.render_skip_unchanged_settled).to.equal(0);

            // A background host repaints the same settled snapshot ~8x/s while another
            // conversation streams. Simulate the shared-state thrash a streaming host causes
            // by clobbering the shared last-rendered pointers between ticks.
            for (let tick = 0; tick < 8; tick++) {
                host.transcriptLastConv = undefined;
                host.transcriptLastRenderedConversationId = 'some-other-streaming-conv';
                renderUi.renderTranscriptMessages(chatHost, settledConversation('conv-settled', [
                    { id: 'user-1', role: 'user', content: 'Done?', createdAt: 1 },
                    { id: 'agent-1', role: 'agent', content: 'All done.', createdAt: 2 },
                ]));
            }
            snapshot = getTranscriptRenderMetricsSnapshot();
            expect(snapshot.render_full).to.equal(1);
            expect(snapshot.render_patch_none).to.equal(1);
            expect(snapshot.render_skip_unchanged_settled).to.equal(8);

            // A real content change on the settled conversation must still repaint once.
            renderUi.renderTranscriptMessages(chatHost, settledConversation('conv-settled', [
                { id: 'user-1', role: 'user', content: 'Done?', createdAt: 1 },
                { id: 'agent-1', role: 'agent', content: 'All done. Plus a follow-up.', createdAt: 2 },
            ]));
            snapshot = getTranscriptRenderMetricsSnapshot();
            expect(snapshot.render_full).to.equal(2);
            expect(snapshot.render_skip_unchanged_settled).to.equal(8);
        } finally {
            resetTranscriptRenderMetrics();
            enableTranscriptRenderMetrics(false);
        }
    });

    it('does not skip a streaming conversation and re-arms the settled guard after settling', () => {
        const { renderUi, host } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        enableTranscriptRenderMetrics(true);
        try {
            const settled = settledConversation('conv-x', [
                { id: 'user-1', role: 'user', content: 'Hi', createdAt: 1 },
                { id: 'agent-1', role: 'agent', content: 'Hello', createdAt: 2 },
            ]);
            renderUi.renderTranscriptMessages(chatHost, settled);
            renderUi.renderTranscriptMessages(chatHost, settledConversation('conv-x', settled.messages));
            expect(getTranscriptRenderMetricsSnapshot().render_skip_unchanged_settled).to.equal(1);

            // Same conversation goes back to streaming: must repaint and clear the settled stamp.
            host.transcriptLastConv = undefined;
            host.transcriptLastRenderedConversationId = undefined;
            const streaming: QaapAgentConversationDTO = { ...settled, status: 'streaming' };
            renderUi.renderTranscriptMessages(chatHost, streaming);
            const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
            expect(messageHost.dataset.qaapSettledRenderKey).to.equal(undefined);

            // Settling again must repaint once (guard was re-armed), not be wrongly skipped.
            const skipsBefore = getTranscriptRenderMetricsSnapshot().render_skip_unchanged_settled;
            host.transcriptLastConv = undefined;
            renderUi.renderTranscriptMessages(chatHost, settledConversation('conv-x', settled.messages));
            expect(getTranscriptRenderMetricsSnapshot().render_skip_unchanged_settled).to.equal(skipsBefore);
        } finally {
            resetTranscriptRenderMetrics();
            enableTranscriptRenderMetrics(false);
        }
    });

    it('derives streaming tool stdout from traceEvents even when legacy segments[] exist', () => {
        const { renderUi } = createRenderUi();
        const derived = (renderUi as MobileProjectsTranscriptMessagesRenderUi & {
            withDerivedTranscriptSegments(msg: QaapAgentMessageDTO): QaapAgentMessageDTO;
        }).withDerivedTranscriptSegments({
            id: 'a1',
            role: 'agent',
            content: '',
            createdAt: 1,
            segments: [{
                type: 'tool',
                toolUseId: 't1',
                name: 'Bash',
                args: '{}',
                finished: false,
            }],
            traceEvents: [{
                type: 'tool_call',
                id: 't1',
                name: 'Bash',
                args: '{}',
                status: 'running',
                result: 'line1\n',
            }],
        });
        expect(derived.segments?.[0]?.type).to.equal('tool');
        if (derived.segments?.[0]?.type === 'tool') {
            expect(derived.segments[0].result).to.equal('line1\n');
        }
    });

    it('adds direct message anchors and a retry action to the latest user turn only', () => {
        const { renderUi, host } = createRenderUi();
        let retryCalls = 0;
        host.retryOpenTranscriptConversation = () => {
            retryCalls++;
        };
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        renderUi.renderTranscriptMessages(chatHost, {
            ...conversationWithMessages([
                { id: 'user-earlier', role: 'user', content: 'Earlier turn', createdAt: 1 },
                { id: 'agent-reply', role: 'agent', content: 'Reply', createdAt: 2 },
                { id: 'user-link', role: 'user', content: 'Link this turn', createdAt: 3 },
            ]),
            status: 'idle',
        });

        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
        const row = messageHost.querySelector<HTMLElement>('#qaap-transcript-message-user-link');
        expect(row?.getAttribute('data-transcript-message-id')).to.equal('user-link');
        const retryButton = row?.querySelector<HTMLButtonElement>('.theia-mobile-agent-transcript-user-action.theia-mod-retry');
        expect(retryButton?.title).to.equal('Retry');
        retryButton?.click();
        expect(retryCalls).to.equal(1);
        const earlierRow = messageHost.querySelector<HTMLElement>('#qaap-transcript-message-user-earlier');
        expect(earlierRow?.querySelector('.theia-mod-retry')).to.equal(null);
        expect(messageHost.querySelector('.theia-mod-link')).to.equal(null);
    });

    function pausedQueueConv(messageCount: number, queued: boolean): QaapAgentConversationDTO {
        const messages: QaapAgentConversationDTO['messages'] = [];
        for (let index = 0; index < messageCount; index++) {
            messages.push(index % 2 === 0
                ? { id: `user-${index}`, role: 'user', content: `Question ${index}`, createdAt: index + 1 }
                : { id: `agent-${index}`, role: 'agent', content: `Answer ${index}`, createdAt: index + 1 });
        }
        return {
            id: 'conv-queued',
            cwd: '/workspace',
            agentId: 'codex',
            title: 'Queued',
            status: 'idle',
            createdAt: 0,
            updatedAt: 1000,
            messages,
            ...(queued ? {
                pendingUserMessages: [{ id: 'queued-1', content: 'queued follow-up', createdAt: 999 }],
                pendingUserMessagesPaused: true,
            } : {}),
        };
    }

    it('paints the queued follow-up with a paused hint in a short idle conversation', () => {
        const { renderUi } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        renderUi.renderTranscriptMessages(chatHost, pausedQueueConv(4, true));
        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);

        const rows = messageHost.querySelectorAll('.theia-mobile-agent-transcript-queued-message');
        expect(rows).to.have.length(1);
        expect(rows[0].classList.contains('theia-mod-paused')).to.equal(true);
        expect(rows[0].querySelectorAll('button.theia-mod-send-now')).to.have.length(1);
        expect(rows[0].querySelector('.theia-mobile-agent-transcript-queued-paused-hint')?.textContent)
            .to.equal('Paused — send or discard');
    });

    it('removes the queued rows when the queue is empty on the next render', () => {
        const { renderUi } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        renderUi.renderTranscriptMessages(chatHost, pausedQueueConv(4, true));
        renderUi.renderTranscriptMessages(chatHost, pausedQueueConv(4, false));
        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);

        expect(messageHost.querySelectorAll('.theia-mobile-agent-transcript-queued-message')).to.have.length(0);
    });

    it('paints the queued follow-up once in the virtualized path', () => {
        const { renderUi } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        renderUi.renderTranscriptMessages(chatHost, pausedQueueConv(60, true));
        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);

        expect(messageHost.querySelectorAll('.theia-mobile-agent-transcript-queued-message')).to.have.length(1);
    });

    it('does not stack duplicate queued rows across repeated renders of the same queue', () => {
        const { renderUi } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        const conv = pausedQueueConv(4, true);
        renderUi.renderTranscriptMessages(chatHost, conv);
        renderUi.renderTranscriptMessages(chatHost, conv);
        renderUi.renderTranscriptMessages(chatHost, { ...conv });
        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);

        expect(messageHost.querySelectorAll('.theia-mobile-agent-transcript-queued-message')).to.have.length(1);
    });

    it('paints queued messages immediately during streaming, keeps them after new messages, and clears all batched rows on delivery', () => {
        const { renderUi } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        const baseStreaming: QaapAgentConversationDTO = {
            id: 'conv-stream-queue',
            cwd: '/workspace',
            agentId: 'codex',
            title: 'Streaming queue test',
            status: 'streaming',
            createdAt: 1,
            updatedAt: 2,
            messages: [
                { id: 'u1', role: 'user', content: 'sleep 20', createdAt: 1 },
                {
                    id: 'a1',
                    role: 'agent',
                    content: '',
                    createdAt: 2,
                    segments: [{ type: 'text', content: 'Working...' }],
                },
            ],
        };
        renderUi.renderTranscriptMessages(chatHost, baseStreaming);
        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
        expect(messageHost.querySelectorAll('.theia-mobile-agent-transcript-queued-message')).to.have.length(0);

        // Enqueue 3 messages while the agent tail is unchanged — every one must paint immediately.
        const q1 = { id: 'q1', content: 'SUMA Z-37', createdAt: 3, clientMessageId: 'cm-1' };
        const q2 = { id: 'q2', content: 'SUMA A-08', createdAt: 4, clientMessageId: 'cm-2' };
        const q3 = { id: 'q3', content: 'SUMA R-92', createdAt: 5, clientMessageId: 'cm-3' };
        renderUi.renderTranscriptMessages(chatHost, { ...baseStreaming, pendingUserMessages: [q1] });
        expect(messageHost.querySelectorAll('.theia-mobile-agent-transcript-queued-message')).to.have.length(1);

        renderUi.renderTranscriptMessages(chatHost, { ...baseStreaming, pendingUserMessages: [q1, q2, q3] });
        const queuedDuringStream = [...messageHost.querySelectorAll('.theia-mobile-agent-transcript-queued-message')];
        expect(queuedDuringStream).to.have.length(3);
        expect(queuedDuringStream.map(el => el.querySelector('.theia-mobile-agent-transcript-content')?.textContent))
            .to.deep.equal(['SUMA Z-37', 'SUMA A-08', 'SUMA R-92']);

        // Streaming agent chunk arrives: queued rows remain mounted at the tail after the agent row.
        renderUi.renderTranscriptMessages(chatHost, {
            ...baseStreaming,
            messages: [
                baseStreaming.messages[0],
                {
                    id: 'a1',
                    role: 'agent',
                    content: '',
                    createdAt: 2,
                    segments: [{ type: 'text', content: 'Working... still going' }],
                },
            ],
            pendingUserMessages: [q1, q2, q3],
        });
        expect(messageHost.querySelectorAll('.theia-mobile-agent-transcript-queued-message')).to.have.length(3);

        // Even if a batched user message lands while stale pendingUserMessages is still present,
        // ALL 3 queued rows are dropped immediately and never left above the next agent reply.
        renderUi.renderTranscriptMessages(chatHost, {
            ...baseStreaming,
            messages: [
                ...baseStreaming.messages,
                {
                    id: 'u-batch',
                    role: 'user',
                    content: 'SUMA Z-37\n\n---\n\nSUMA A-08\n\n---\n\nSUMA R-92',
                    createdAt: 6,
                    clientMessageId: 'cm-1',
                    batchedFromMessageIds: ['q1', 'q2', 'q3'],
                    batchedFromClientMessageIds: ['cm-1', 'cm-2', 'cm-3'],
                },
                {
                    id: 'a2',
                    role: 'agent',
                    content: '',
                    createdAt: 7,
                    segments: [{ type: 'text', content: 'Applying all three.' }],
                },
            ],
            pendingUserMessages: [q1, q2, q3],
        });
        expect(messageHost.querySelectorAll('.theia-mobile-agent-transcript-queued-message')).to.have.length(0);
        chatHost.remove();
    });

    it('ends a turn that asks something with the question alone, no raw error and no row about it', () => {
        const { renderUi } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        const conv: QaapAgentConversationDTO = {
            id: 'conv-closing-blocked', cwd: '/workspace', agentId: 'codex', title: '', status: 'idle',
            createdAt: 0, updatedAt: 1,
            messages: [
                { id: 'user-1', role: 'user', content: 'q', createdAt: 0 },
                {
                    id: 'agent-1', role: 'agent', content: 'I compared both drivers.', createdAt: 1,
                    traceEvents: [{ type: 'error', id: 'blocked-1', message: 'Blocked — needs your input: Which database?', startedAt: 1 }],
                },
            ],
        };
        renderUi.renderTranscriptMessages(chatHost, conv);
        const row = renderUi.resolveTranscriptMessageHost(chatHost).querySelector<HTMLElement>('[data-transcript-message-id="agent-1"]');

        expect(row, 'the agent row is mounted').to.not.equal(null);
        expect(row!.querySelector('.theia-mobile-turn-closing-report')).to.equal(null);
        expect(row!.textContent).to.not.contain('Needs your input');
        expect(row!.textContent).to.not.contain('Error:');
        chatHost.remove();
    });

    it('renders no closing report for a settled text-only turn without a closing trace', () => {
        const { renderUi } = createRenderUi();
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);

        const conv: QaapAgentConversationDTO = {
            id: 'conv-closing-none', cwd: '/workspace', agentId: 'codex', title: '', status: 'idle',
            createdAt: 0, updatedAt: 1,
            messages: [
                { id: 'user-1', role: 'user', content: 'q', createdAt: 0 },
                { id: 'agent-1', role: 'agent', content: 'I compared both drivers.', createdAt: 1 },
            ],
        };
        renderUi.renderTranscriptMessages(chatHost, conv);
        const row = renderUi.resolveTranscriptMessageHost(chatHost).querySelector<HTMLElement>('[data-transcript-message-id="agent-1"]');

        expect(row, 'the agent row is mounted').to.not.equal(null);
        expect(row!.querySelector('.theia-mobile-turn-closing-report')).to.equal(null);
        chatHost.remove();
    });
});
