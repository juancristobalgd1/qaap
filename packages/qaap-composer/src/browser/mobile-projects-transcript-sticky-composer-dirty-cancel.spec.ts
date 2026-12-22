// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QaapDirtyWorkspaceCancelledError,
    type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID } from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { MobileProjectsTranscriptStickyComposerUiContext } from './mobile-projects-transcript-sticky-composer-ui-context';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

/**
 * Sending into a working tree with uncommitted changes answers 409 and asks "Cancel / Continue here / Start clean"
 * after the composer was emptied. Cancel discarded the typed message (prod QA, Dec 2026): the draft state came back
 * but the box the user typed in stayed empty. Cancel must put the text and the attachments back, focused; Continue
 * sends exactly once.
 */
describe('sticky composer: dirty-workspace dialog after send', () => {

    useSuiteJSDOM();

    let liveStatusModule: typeof import('./mobile-projects-transcript-sticky-composer-ui-live-status');
    let helpersModule: typeof import('./mobile-projects-transcript-sticky-composer-helpers');
    let composerModule: typeof import('./mobile-projects-transcript-sticky-composer-ui');

    before(() => {
        const globals = globalThis as unknown as { DragEvent?: unknown };
        if (!globals.DragEvent) {
            globals.DragEvent = class DragEvent { };
        }
        composerModule = require('./mobile-projects-transcript-sticky-composer-ui');
        liveStatusModule = require('./mobile-projects-transcript-sticky-composer-ui-live-status');
        helpersModule = require('./mobile-projects-transcript-sticky-composer-helpers');
    });

    const project = { id: 'p1', name: 'demo' } as unknown as MobileProjectEntry;
    const summary = { id: 'c1', cwd: '/tmp/demo', status: 'idle' } as unknown as QaapAgentConversationSummaryDTO;
    const attachment = { id: 'ctx-1', request: { variable: { id: 'file', name: 'file' }, arg: 'src/a.ts' } };

    /** The composer box as it is right after Send: emptied, inside a connected host. */
    function mountEmptiedComposer(): { host: HTMLElement; input: HTMLTextAreaElement; inputEvents: string[] } {
        const host = document.createElement('div');
        const input = document.createElement('textarea');
        input.className = 'theia-mobile-projects-sticky-composer-input';
        host.appendChild(input);
        document.body.appendChild(host);
        const inputEvents: string[] = [];
        input.addEventListener('input', () => inputEvents.push(input.value));
        return { host, input, inputEvents };
    }

    function createSeam(host: Record<string, unknown>): Record<string, unknown> {
        const ui = Object.create(composerModule.MobileProjectsTranscriptStickyComposerUi.prototype) as Record<string, unknown>;
        ui.host = host;
        ui.isTranscriptStickyComposerAgentWorking = () => false;
        ui.resolveComposerTranscriptChatHost = () => undefined;
        ui.workHub = { renderIdleSubmitOptimistic: () => undefined };
        // The host was replaced while the dialog was open: the remount cannot rebuild the box.
        ui.remountTranscriptStickyComposer = () => undefined;
        return ui;
    }

    type ComposerHostStub = Record<string, unknown> & { transcriptComposerDraft: string; transcriptComposerContext: unknown[] };

    function baseHost(composerHost: HTMLElement): ComposerHostStub {
        return {
            transcriptComposerContext: [attachment],
            transcriptComposerDraft: '',
            transcriptComposerDraftPersistTimer: undefined,
            transcriptComposerModeId: undefined,
            transcriptComposerApprovalPolicyId: undefined,
            transcriptComposerAgentModel: undefined,
            transcriptComposerHost: composerHost,
            transcriptComposerSendRefresh: undefined,
            resolveAttachmentPreview: undefined,
            messageService: { warn: () => undefined, error: () => undefined },
            projectsService: { getProjectCwd: () => undefined },
            transcriptComposerUi: { resolveTranscriptComposerAgentModel: () => undefined },
            stickyComposerWorkspaceUi: {
                resolveComposerWorkspaceDestination: () => 'local',
                takeComposerWorkspaceDeviceForSubmit: () => undefined,
            },
            stickyComposerRenderUi: { renderStickyComposer: () => undefined },
        };
    }

    const flushTimers = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 5));

    afterEach(() => {
        document.body.replaceChildren();
    });

    it('Cancel on a follow-up puts the text and attachments back in the composer and focuses it', async () => {
        const { host: composerHost, input, inputEvents } = mountEmptiedComposer();
        const errors: string[] = [];
        let sends = 0;
        const host = {
            ...baseHost(composerHost),
            messageService: { warn: (m: string) => errors.push(m), error: (m: string) => errors.push(m) },
            submitTranscriptViaBackendConversation: async () => {
                sends++;
                throw new QaapDirtyWorkspaceCancelledError();
            },
        };
        await liveStatusModule.submitTranscriptComposerDraftExtracted(
            createSeam(host) as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            'fix the login redirect',
            project,
            summary,
            document.createElement('div'),
            { resolvedPinnedId: 'qaiq', showApprovalPolicy: false, isLegacyTheiaChat: false },
        );
        await flushTimers();

        expect(sends).to.equal(1);
        expect(host.transcriptComposerDraft).to.equal('fix the login redirect');
        expect(host.transcriptComposerContext).to.deep.equal([attachment]);
        expect(input.value).to.equal('fix the login redirect');
        expect(inputEvents).to.deep.equal(['fix the login redirect']);
        expect(document.activeElement).to.equal(input);
        expect(errors, 'a cancel is silent').to.deep.equal([]);
    });

    it('Cancel on a new task (create refused, dialog dismissed) also refills the box', async () => {
        const { host: composerHost, input } = mountEmptiedComposer();
        const host = {
            ...baseHost(composerHost),
            // submitBackgroundAgentTask resolves undefined when the dirty-workspace dialog is cancelled.
            submitBackgroundAgentTask: async () => undefined,
        };
        await liveStatusModule.submitTranscriptComposerDraftExtracted(
            createSeam(host) as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            'add a dark mode toggle',
            project,
            { ...summary, id: QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID },
            document.createElement('div'),
            { resolvedPinnedId: 'qaiq', showApprovalPolicy: false, isLegacyTheiaChat: false },
        );
        await flushTimers();

        expect(input.value).to.equal('add a dark mode toggle');
        expect(host.transcriptComposerContext).to.deep.equal([attachment]);
        expect(document.activeElement).to.equal(input);
    });

    it('preserves the draft and opens Connect when sending with an uninstalled harness (e.g. OpenCode + Big Pickle)', async () => {
        const { host: composerHost, input } = mountEmptiedComposer();
        const openedSignIn: string[] = [];
        let created = 0;
        const host = {
            ...baseHost(composerHost),
            transcriptComposerBackendAgents: [
                { id: 'claude', label: 'Claude Code', available: false, connectionState: 'disconnected', session: 'signed-out' },
                { id: 'opencode', label: 'OpenCode', available: false },
            ],
            openAgentSignInTerminal: (agentId?: string) => {
                if (agentId) {
                    openedSignIn.push(agentId);
                }
                // Simulate the Connect dialog opening in the DOM (must not drop the draft).
                const dialog = document.createElement('div');
                dialog.className = 'theia-mobile-agent-login-dialog';
                document.body.append(dialog);
            },
            submitBackgroundAgentTask: async () => {
                created++;
                return undefined;
            },
        };
        await liveStatusModule.submitTranscriptComposerDraftExtracted(
            createSeam(host) as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            'check the homepage',
            project,
            { ...summary, id: QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID },
            document.createElement('div'),
            { resolvedPinnedId: 'opencode', showApprovalPolicy: false, isLegacyTheiaChat: false },
        );
        await flushTimers();

        expect(created, 'never creates a task for an uninstalled harness').to.equal(0);
        expect(openedSignIn).to.deep.equal(['opencode']);
        expect(input.value).to.equal('check the homepage');
        expect(host.transcriptComposerDraft).to.equal('check the homepage');
        expect(host.transcriptComposerContext).to.deep.equal([attachment]);
    });

    it('Continue here sends exactly once and leaves the composer empty', async () => {
        const { host: composerHost, input } = mountEmptiedComposer();
        const sent: string[] = [];
        const host = {
            ...baseHost(composerHost),
            // The dirty-workspace decision retries inside the send; the composer sees one successful submit.
            submitTranscriptViaBackendConversation: async (_p: MobileProjectEntry, _s: QaapAgentConversationSummaryDTO, draft: string) => {
                sent.push(draft);
                return true;
            },
        };
        await liveStatusModule.submitTranscriptComposerDraftExtracted(
            createSeam(host) as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            'fix the login redirect',
            project,
            summary,
            document.createElement('div'),
            { resolvedPinnedId: 'qaiq', showApprovalPolicy: false, isLegacyTheiaChat: false },
        );
        await flushTimers();

        expect(sent).to.deep.equal(['fix the login redirect']);
        expect(input.value).to.equal('');
        expect(host.transcriptComposerDraft).to.equal('');
    });

    describe('showRestoredComposerDraft', () => {
        it('leaves a box that already shows text alone', () => {
            const { host, input, inputEvents } = mountEmptiedComposer();
            input.value = 'something else';
            expect(helpersModule.showRestoredComposerDraft(host, 'draft')).to.equal(false);
            expect(input.value).to.equal('something else');
            expect(inputEvents).to.deep.equal([]);
        });

        it('does nothing without a composer or a draft', () => {
            expect(helpersModule.showRestoredComposerDraft(undefined, 'draft')).to.equal(false);
            const { host, input } = mountEmptiedComposer();
            expect(helpersModule.showRestoredComposerDraft(host, '   ')).to.equal(false);
            expect(input.value).to.equal('');
        });
    });

    describe('prefillStickyComposerInput (Move to cloud: "Ask the agent to remove them")', () => {
        it('puts the prompt in an empty box without sending, focused with the caret at the end', () => {
            const { host, input, inputEvents } = mountEmptiedComposer();
            expect(helpersModule.prefillStickyComposerInput(host, 'Remove big.dmg')).to.equal(true);
            expect(input.value).to.equal('Remove big.dmg');
            expect(inputEvents).to.have.length(1);
            expect(input.ownerDocument.activeElement).to.equal(input);
            expect(input.selectionStart).to.equal(input.value.length);
        });

        it('keeps what the user typed, adds the prompt after a blank line, and never twice', () => {
            const { host, input } = mountEmptiedComposer();
            input.value = 'also fix the tests';
            helpersModule.prefillStickyComposerInput(host, 'Remove big.dmg');
            helpersModule.prefillStickyComposerInput(host, 'Remove big.dmg');
            expect(input.value).to.equal('also fix the tests\n\nRemove big.dmg');
        });

        it('does nothing without a composer or a prompt', () => {
            expect(helpersModule.prefillStickyComposerInput(undefined, 'x')).to.equal(false);
            const { host } = mountEmptiedComposer();
            expect(helpersModule.prefillStickyComposerInput(host, ' ')).to.equal(false);
        });
    });
});
