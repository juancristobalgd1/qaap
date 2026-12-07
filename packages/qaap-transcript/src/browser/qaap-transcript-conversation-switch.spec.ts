// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { Disposable } from '@theia/core/lib/common/disposable';
import type { QaapAgentConversationDTO, QaapAgentMessageDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    enableTranscriptRenderMetrics,
    getTranscriptRenderMetricsSnapshot,
    resetTranscriptRenderMetrics,
} from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-render-metrics';
import { MobileProjectsTranscriptUi } from '@theia/qaap-transcript-overlay/lib/browser/mobile-projects-transcript-ui';
import { ensureTranscriptScrollController } from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-scroll-controller';
import type { WorkHubTranscriptBridge } from '@theia/qaap-transcript-overlay/lib/browser/work-hub-transcript-bridge';
import { useSuiteAnimationFrameStub, useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileProjectsTranscriptMessagesArtifactsUi } from './mobile-projects-transcript-messages-artifacts-ui';
import { MobileProjectsTranscriptMessagesContentUi } from './mobile-projects-transcript-messages-content-ui';
import { MobileProjectsTranscriptMessagesRenderUi } from './mobile-projects-transcript-messages-render-ui';
import { MobileProjectsTranscriptMessagesResolversUi } from './mobile-projects-transcript-messages-resolvers-ui';
import { MobileProjectsTranscriptMessagesToolUi } from './mobile-projects-transcript-messages-tool-ui';
import { MobileProjectsTranscriptMessagesUserUi } from './mobile-projects-transcript-messages-user-ui';
import type { MobileProjectsTranscriptMessagesHost } from './mobile-projects-transcript-messages-ui';
import { TRANSCRIPT_APPROVAL_CARD_CLASS } from './qaap-transcript-approval-card-ui';
import { QaapTranscriptDetachedRowPool } from './qaap-transcript-detached-row-pool';
import { attachTranscriptReadPositionPersistence, freezeTranscriptReadPosition } from './qaap-transcript-read-position';

disableImportJSDOM();

describe('qaap-transcript-conversation-switch', () => {

    useSuiteJSDOM();
    useSuiteAnimationFrameStub();

    let restoreRect: (() => void) | undefined;

    beforeEach(() => {
        window.localStorage.clear();
        if (!HTMLElement.prototype.scrollTo) {
            HTMLElement.prototype.scrollTo = () => undefined;
        }
    });

    afterEach(() => {
        restoreRect?.();
        restoreRect = undefined;
        resetTranscriptRenderMetrics();
        enableTranscriptRenderMetrics(false);
    });

    function createRenderUi(): { renderUi: MobileProjectsTranscriptMessagesRenderUi; host: MobileProjectsTranscriptMessagesHost } {
        const host = {
            transcriptUi: new MobileProjectsTranscriptUi(),
            transcriptUserScrollPinDispose: Disposable.NULL,
            transcriptComposerDraft: '',
            transcriptPreviewRequestPending: false,
            transcriptPreviewRequestRunning: false,
            transcriptMarkdownIt: { render: (content: string) => content },
            projectsService: {},
            projects: [],
            projectRowsUi: { localizeActivityLabel: (label: string) => label },
            transcriptHeaderUi: { refreshTranscriptExecutionChrome: () => undefined },
            transcriptLiveUi: { refreshTranscriptApprovals: async () => undefined },
            transcriptStickyComposerUi: {},
            executionSurfaceTabsUi: {},
            maybeSyncTranscriptVisuallySettledChrome: () => undefined,
        } as unknown as MobileProjectsTranscriptMessagesHost;
        const workHub = {
            isAgentsHubLanding: () => true,
            shouldEmbedAgentsHubRecentsInWorkspaceTranscript: () => false,
            renderTeamSectionInTranscript: () => undefined,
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

    function createChatHost(): HTMLElement {
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        document.body.append(chatHost);
        return chatHost;
    }

    /** Settled conversation with `turns` user/agent pairs whose agent replies carry raw CLI output (parsed on render). */
    function settled(id: string, turns: number, edit?: { readonly index: number; readonly content: string }): QaapAgentConversationDTO {
        const messages: QaapAgentMessageDTO[] = [];
        for (let turn = 0; turn < turns; turn++) {
            messages.push({ id: `${id}-u${turn}`, role: 'user', content: `Task ${turn}`, createdAt: turn * 2 });
            messages.push({ id: `${id}-a${turn}`, role: 'agent', content: `Answer ${turn} for ${id}`, createdAt: turn * 2 + 1 });
        }
        if (edit) {
            messages[edit.index] = { ...messages[edit.index], content: edit.content };
        }
        return { id, cwd: '/workspace', agentId: 'claude', title: id, status: 'idle', createdAt: 0, updatedAt: 1, messages };
    }

    function rowFor(chatHost: HTMLElement, messageId: string): HTMLElement | undefined {
        return chatHost.querySelector<HTMLElement>(`[data-transcript-message-id="${messageId}"]`) ?? undefined;
    }

    function countRowBuilds(renderUi: MobileProjectsTranscriptMessagesRenderUi): { readonly count: () => number } {
        let builds = 0;
        const original = renderUi.createTranscriptMessageRowAtIndex.bind(renderUi);
        renderUi.createTranscriptMessageRowAtIndex = (conv, index) => {
            builds++;
            return original(conv, index);
        };
        return { count: () => builds };
    }

    /** Layout stub: rows listed in `above` sit above the viewport, the rest stack from `top`. */
    function stubLayout(above: ReadonlySet<string>): void {
        const original = Element.prototype.getBoundingClientRect;
        Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
            const id = this.getAttribute('data-transcript-message-id');
            const rect = (top: number, height: number): DOMRect => ({
                top, bottom: top + height, left: 0, right: 300, width: 300, height, x: 0, y: top, toJSON: () => undefined,
            });
            if (!id) {
                return rect(0, 400);
            }
            return above.has(id) ? rect(-200, 100) : rect(40, 100);
        };
        restoreRect = () => { Element.prototype.getBoundingClientRect = original; };
    }

    function storedReadMessageId(conversationId: string): string | undefined {
        const raw = window.localStorage.getItem(`qaap.transcript.readPosition.${conversationId}`);
        return raw ? (JSON.parse(raw) as { messageId?: string }).messageId : undefined;
    }

    it('revisiting a conversation reuses its settled rows instead of rebuilding them', () => {
        const { renderUi } = createRenderUi();
        const chatHost = createChatHost();
        const a = settled('conv-a', 4);
        renderUi.renderTranscriptMessages(chatHost, a);
        const firstUserRow = rowFor(chatHost, 'conv-a-u0');
        const firstAgentRow = rowFor(chatHost, 'conv-a-a0');
        const tailRow = rowFor(chatHost, 'conv-a-a3');
        renderUi.renderTranscriptMessages(chatHost, settled('conv-b', 4));
        expect(rowFor(chatHost, 'conv-a-u0')).to.equal(undefined);

        const builds = countRowBuilds(renderUi);
        enableTranscriptRenderMetrics(true);
        resetTranscriptRenderMetrics();
        renderUi.renderTranscriptMessages(chatHost, a);

        // Only the tail is rebuilt (it is never stamped, so never pooled); every other row moves back.
        expect(builds.count()).to.equal(1);
        expect(getTranscriptRenderMetricsSnapshot().render_full_rows_reused).to.equal(7);
        expect(rowFor(chatHost, 'conv-a-u0')).to.equal(firstUserRow);
        expect(rowFor(chatHost, 'conv-a-a0')).to.equal(firstAgentRow);
        expect(rowFor(chatHost, 'conv-a-a3')).to.not.equal(tailRow);
        chatHost.remove();
    });

    it('rebuilds pooled rows when the run settled while another conversation was open', () => {
        const { renderUi, host } = createRenderUi();
        (host as { retryOpenTranscriptConversation?: () => Promise<void> }).retryOpenTranscriptConversation = async () => undefined;
        const chatHost = createChatHost();
        const running: QaapAgentConversationDTO = { ...settled('conv-a', 2), status: 'streaming' };
        renderUi.renderTranscriptMessages(chatHost, running);
        const runningUserRow = rowFor(chatHost, 'conv-a-u1');
        expect(runningUserRow?.querySelector<HTMLButtonElement>('.theia-mod-edit')?.disabled).to.equal(true);
        expect(runningUserRow?.querySelector('.theia-mod-retry') ?? undefined).to.equal(undefined);
        renderUi.renderTranscriptMessages(chatHost, settled('conv-b', 2));

        // A finishes while B is open; switching back must not reuse its running-state controls.
        renderUi.renderTranscriptMessages(chatHost, settled('conv-a', 2));

        const userRow = rowFor(chatHost, 'conv-a-u1');
        expect(userRow).to.not.equal(runningUserRow);
        expect(userRow?.querySelector<HTMLButtonElement>('.theia-mod-edit')?.disabled).to.equal(false);
        expect(userRow?.querySelector<HTMLButtonElement>('.theia-mod-undo')?.disabled).to.equal(false);
        expect(userRow?.querySelector('.theia-mod-retry') ?? undefined).to.not.equal(undefined);
        expect(rowFor(chatHost, 'conv-a-u0')?.querySelector<HTMLButtonElement>('.theia-mod-edit')?.disabled).to.equal(false);
        chatHost.remove();
    });

    it('rebuilds pooled rows when the conversation got new messages while closed', () => {
        const { renderUi } = createRenderUi();
        const chatHost = createChatHost();
        renderUi.renderTranscriptMessages(chatHost, settled('conv-a', 2));
        const firstUserRow = rowFor(chatHost, 'conv-a-u0');
        renderUi.renderTranscriptMessages(chatHost, settled('conv-b', 2));

        renderUi.renderTranscriptMessages(chatHost, settled('conv-a', 3));

        expect(rowFor(chatHost, 'conv-a-u0')).to.not.equal(firstUserRow);
        chatHost.remove();
    });

    it('rebuilds a message that changed while the conversation was closed', () => {
        const { renderUi } = createRenderUi();
        const chatHost = createChatHost();
        renderUi.renderTranscriptMessages(chatHost, settled('conv-a', 3));
        const editedRow = rowFor(chatHost, 'conv-a-a0');
        const untouchedRow = rowFor(chatHost, 'conv-a-u1');
        renderUi.renderTranscriptMessages(chatHost, settled('conv-b', 3));

        renderUi.renderTranscriptMessages(chatHost, settled('conv-a', 3, { index: 1, content: 'Answer 0, edited' }));

        const rebuilt = rowFor(chatHost, 'conv-a-a0');
        expect(rebuilt).to.not.equal(editedRow);
        expect(rebuilt?.textContent).to.contain('Answer 0, edited');
        expect(rowFor(chatHost, 'conv-a-u1')).to.equal(untouchedRow);
        chatHost.remove();
    });

    it('never keeps a row in the pool once it is mounted again', () => {
        const { renderUi } = createRenderUi();
        const chatHost = createChatHost();
        const a = settled('conv-a', 2);
        renderUi.renderTranscriptMessages(chatHost, a);
        renderUi.renderTranscriptMessages(chatHost, settled('conv-b', 2));
        // A's three stamped rows (tail excluded) wait in the pool.
        expect(renderUi.transcriptDetachedRowPool.size).to.equal(3);
        renderUi.renderTranscriptMessages(chatHost, a);
        // A's rows left the pool when they were mounted; B's three stamped rows took their place.
        expect(renderUi.transcriptDetachedRowPool.size).to.equal(3);
        for (const id of ['conv-a-u0', 'conv-a-a0', 'conv-a-u1']) {
            expect(renderUi.transcriptDetachedRowPool.take(renderUi.transcriptRowRenderKey(a, a.messages.findIndex(m => m.id === id))!)).to.equal(undefined);
        }
        chatHost.remove();
    });

    it('bounds the pool and skips rows that hold a pending approval', () => {
        const pool = new QaapTranscriptDetachedRowPool(2);
        const messageHost = document.createElement('div');
        for (const key of ['k1', 'k2', 'k3']) {
            const row = document.createElement('div');
            row.setAttribute('data-transcript-message-id', key);
            row.dataset.qaapRowRenderKey = key;
            messageHost.append(row);
        }
        const approvalRow = document.createElement('div');
        approvalRow.setAttribute('data-transcript-message-id', 'k4');
        approvalRow.dataset.qaapRowRenderKey = 'k4';
        const card = document.createElement('div');
        card.className = TRANSCRIPT_APPROVAL_CARD_CLASS;
        approvalRow.append(card);
        messageHost.append(approvalRow);

        expect(pool.stash(messageHost)).to.equal(3);

        expect(pool.size).to.equal(2);
        expect(pool.take('k4')).to.equal(undefined);
        expect(pool.take('k1')).to.equal(undefined);
        expect(pool.take('k3')).to.not.equal(undefined);
        expect(pool.take('k3')).to.equal(undefined);
    });

    it('paints a streaming conversation on switch even when it was seeded as the last document', () => {
        const { renderUi, host } = createRenderUi();
        const chatHost = createChatHost();
        renderUi.renderTranscriptMessages(chatHost, settled('conv-a', 2));
        const streaming: QaapAgentConversationDTO = { ...settled('conv-b', 2), status: 'streaming' };
        // The open/switch path stores the target document before asking for its render.
        host.transcriptLastConv = streaming;

        renderUi.renderTranscriptMessages(chatHost, streaming);

        expect(rowFor(chatHost, 'conv-b-u0')).to.not.equal(undefined);
        expect(rowFor(chatHost, 'conv-a-u0')).to.equal(undefined);
        chatHost.remove();
    });

    it('saves the outgoing read position before the switch so switching back restores it', () => {
        const { renderUi } = createRenderUi();
        const chatHost = createChatHost();
        stubLayout(new Set(['conv-a-u0', 'conv-a-a0']));
        const a = settled('conv-a', 3);
        renderUi.renderTranscriptMessages(chatHost, a);

        renderUi.renderTranscriptMessages(chatHost, settled('conv-b', 3));

        // The reader was on A's second turn; B's rows must not overwrite A's saved position.
        expect(storedReadMessageId('conv-a')).to.equal('conv-a-u1');

        const restored: boolean[] = [];
        const restore = renderUi.restoreTranscriptOpeningPosition.bind(renderUi);
        renderUi.restoreTranscriptOpeningPosition = (messageHost, conv) => {
            const result = restore(messageHost, conv);
            restored.push(result);
            return result;
        };
        let lastTurnFallbacks = 0;
        renderUi.scrollTranscriptToLastUserTurn = () => { lastTurnFallbacks++; };
        renderUi.renderTranscriptMessages(chatHost, a);

        expect(restored).to.deep.equal([true]);
        expect(lastTurnFallbacks).to.equal(0);
        chatHost.remove();
    });

    it('freezing the read position keeps the disposer from recording the next conversation', () => {
        stubLayout(new Set());
        const scroller = document.createElement('div');
        const rowA = document.createElement('div');
        rowA.setAttribute('data-transcript-message-id', 'a-1');
        scroller.append(rowA);
        document.body.append(scroller);
        const persistence = attachTranscriptReadPositionPersistence(scroller, 'conv-a');

        freezeTranscriptReadPosition(scroller);
        const rowB = document.createElement('div');
        rowB.setAttribute('data-transcript-message-id', 'b-1');
        scroller.replaceChildren(rowB);
        persistence.dispose();

        expect(storedReadMessageId('conv-a')).to.equal('a-1');
        scroller.remove();
    });

    it('restores the opening position when the messages land after an empty placeholder', () => {
        const { renderUi } = createRenderUi();
        const chatHost = createChatHost();
        renderUi.renderTranscriptMessages(chatHost, settled('conv-a', 2));
        // Untrusted cache: the switch paints an empty shell first, the GET brings the messages later.
        renderUi.renderTranscriptMessages(chatHost, { ...settled('conv-b', 0), updatedAt: 1 });
        const restoredIds: string[] = [];
        const restore = renderUi.restoreTranscriptOpeningPosition.bind(renderUi);
        renderUi.restoreTranscriptOpeningPosition = (messageHost, conv) => {
            restoredIds.push(conv.id);
            return restore(messageHost, conv);
        };

        renderUi.renderTranscriptMessages(chatHost, { ...settled('conv-b', 2), updatedAt: 2 });
        expect(restoredIds).to.deep.equal(['conv-b']);

        // Later renders of the same conversation keep the reader where they are.
        renderUi.renderTranscriptMessages(chatHost, { ...settled('conv-b', 3), updatedAt: 3 });
        expect(restoredIds).to.deep.equal(['conv-b']);
        chatHost.remove();
    });

    it('keeps patching and following a streaming conversation in place after switching back to it', async () => {
        const { renderUi, host } = createRenderUi();
        const chatHost = createChatHost();
        const cssHost = globalThis as unknown as { CSS?: { escape(v: string): string; supports(...a: unknown[]): boolean } };
        if (!cssHost.CSS) {
            cssHost.CSS = { escape: (value: string) => value, supports: () => false };
        }
        const agent = (text: string): QaapAgentMessageDTO => ({
            id: 'agent-1', role: 'agent', content: '', createdAt: 2,
            traceEvents: [{ type: 'assistant_text', id: 'text-1', content: text, status: 'streaming' }],
        });
        const user: QaapAgentMessageDTO = { id: 'user-1', role: 'user', content: 'Explain this bug', createdAt: 1 };
        const streamingConv = (text: string): QaapAgentConversationDTO => ({
            id: 'conv-live', cwd: '/workspace', agentId: 'claude', title: 'Live', status: 'streaming', createdAt: 0, updatedAt: Date.now(),
            messages: [user, agent(text)],
        });
        const first = streamingConv('First chunk');
        renderUi.renderTranscriptMessages(chatHost, first);
        const userRow = rowFor(chatHost, 'user-1');
        renderUi.renderTranscriptMessages(chatHost, settled('conv-b', 2));
        renderUi.renderTranscriptMessages(chatHost, first);
        expect(rowFor(chatHost, 'user-1')).to.equal(userRow);

        const messageHost = renderUi.resolveTranscriptMessageHost(chatHost);
        let scrollTop = 0;
        let scrollHeight = 1200;
        Object.defineProperties(messageHost, {
            scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } },
            clientHeight: { configurable: true, value: 400 },
            scrollHeight: { configurable: true, get: () => scrollHeight },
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
        controller.jumpToLatest();
        scrollTop = 800;

        host.transcriptLastConv = first;
        enableTranscriptRenderMetrics(true);
        resetTranscriptRenderMetrics();
        scrollHeight = 1400;
        renderUi.renderTranscriptMessages(chatHost, streamingConv('First chunk with more streaming tokens'));

        const metrics = getTranscriptRenderMetricsSnapshot();
        expect(metrics.render_patch_last_agent_in_place).to.equal(1);
        expect(metrics.render_full).to.equal(0);
        expect(controller.phase).to.equal('following');
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        expect(scrollTop).to.equal(1000); // max scrollTop = scrollHeight - clientHeight
        chatHost.remove();
    });
});
