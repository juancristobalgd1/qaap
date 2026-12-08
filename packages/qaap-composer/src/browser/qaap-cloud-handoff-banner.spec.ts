// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import type { QaapCloudHandoffService } from '@theia/qaap-shared-core/lib/browser/qaap-cloud-handoff-service';
import { resolveQaapCloudHandoffUiState, type QaapCloudHandoffUiState } from '@theia/qaap-shared-core/lib/common/qaap-cloud-handoff-ui-model';
import { buildAgentsHubIdleConversationSummary } from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    applyQaapCloudHandoffComposerReadOnly,
    QAAP_CLOUD_HANDOFF_BANNER_CLASS,
    QAAP_CLOUD_HANDOFF_READONLY_CLASS,
    syncQaapCloudHandoffBanner,
} from './qaap-cloud-handoff-banner';
import { isTranscriptComposerHandoffReadOnlyExtracted, syncTranscriptCloudHandoffExtracted } from './mobile-projects-transcript-sticky-composer-ui-timeline';
import type { MobileProjectsTranscriptStickyComposerUiContext } from './mobile-projects-transcript-sticky-composer-ui-context';

disableImportJSDOM();

function transcript(): { parent: HTMLElement; chatHost: HTMLElement } {
    const parent = document.createElement('div');
    const chatHost = document.createElement('div');
    parent.append(chatHost);
    document.body.append(parent);
    return { parent, chatHost };
}

function composerColumn(): HTMLElement {
    const column = document.createElement('div');
    column.className = 'theia-mobile-projects-sticky-composer-column';
    const input = document.createElement('textarea');
    input.className = 'theia-mobile-projects-sticky-composer-input';
    input.placeholder = 'Follow up on this task…';
    const send = document.createElement('button');
    send.className = 'theia-mobile-projects-sticky-composer-send';
    column.append(input, send);
    return column;
}

function fakeService(available: boolean, calls: string[] = [], inFlight?: 'moving' | 'returning'): QaapCloudHandoffService {
    return {
        isAvailable: () => available,
        stateOf: (conversation: { id: string; handoff?: { state: QaapCloudHandoffUiState['phase'] } }) =>
            resolveQaapCloudHandoffUiState(conversation.handoff, inFlight),
        bringBack: async (id: string) => { calls.push(`bring-back:${id}`); return 'returned'; },
        moveToCloud: async (request: { conversationId: string; projectKey: string }) => { calls.push(`move:${request.conversationId}:${request.projectKey}`); return 'moved'; },
        openOnWeb: () => { calls.push('open-web'); },
    } as unknown as QaapCloudHandoffService;
}

const noop = (): void => undefined;

describe('cloud handoff banner and read-only composer', () => {

    useSuiteJSDOM();

    it('shows "Running in the cloud" with Open on qaaq.dev and a primary Bring back, above the transcript', () => {
        const { parent, chatHost } = transcript();
        const calls: string[] = [];
        const banner = syncQaapCloudHandoffBanner({
            anchor: chatHost, conversationId: 'c1', state: { phase: 'cloud', inFlight: false },
            onBringBack: () => calls.push('bring-back'), onRetryMove: noop, onOpenWeb: () => calls.push('open-web'),
        })!;
        expect(parent.firstElementChild).to.equal(banner);
        expect(banner.querySelector('.codicon-cloud')).to.not.equal(null);
        expect(banner.textContent).to.contain('Running in the cloud').and.to.contain('Open on qaaq.dev');
        const bringBack = banner.querySelector<HTMLButtonElement>('.qaap-cloud-handoff-banner-bring-back')!;
        expect(bringBack.classList.contains('main')).to.equal(true);
        bringBack.click();
        banner.querySelector<HTMLButtonElement>('.qaap-cloud-handoff-banner-open')!.click();
        expect(calls).to.deep.equal(['bring-back', 'open-web']);
    });

    it('shows a spinner and no actions while moving or returning; Try again after an interruption; nothing when local', () => {
        const { parent, chatHost } = transcript();
        const sync = (state: QaapCloudHandoffUiState | undefined): HTMLElement | undefined =>
            syncQaapCloudHandoffBanner({ anchor: chatHost, conversationId: 'c1', state, onBringBack: noop, onRetryMove: noop, onOpenWeb: noop });
        const moving = sync({ phase: 'moving', inFlight: true })!;
        expect(moving.querySelector('.codicon-loading')).to.not.equal(null);
        expect(moving.textContent).to.contain('Moving to the cloud');
        expect(moving.querySelector('button')).to.equal(null);
        // Same state: the very same node (no re-render churn on every tick).
        expect(sync({ phase: 'moving', inFlight: true })).to.equal(moving);
        const returning = sync({ phase: 'returning', inFlight: true })!;
        expect(returning.textContent).to.contain('Bringing it back');
        expect(returning.querySelector('button')).to.equal(null);
        const interrupted = sync({ phase: 'moving', inFlight: false })!;
        expect(interrupted.textContent).to.contain('interrupted');
        expect(interrupted.querySelector('.qaap-cloud-handoff-banner-retry')).to.not.equal(null);
        expect(parent.querySelectorAll(`.${QAAP_CLOUD_HANDOFF_BANNER_CLASS}`)).to.have.length(1);
        expect(sync({ phase: 'local', inFlight: false })).to.equal(undefined);
        expect(sync(undefined)).to.equal(undefined);
        expect(parent.querySelector(`.${QAAP_CLOUD_HANDOFF_BANNER_CLASS}`)).to.equal(null);
    });

    it('makes the composer read-only with a hint while the conversation is away, and restores it', () => {
        const column = composerColumn();
        const input = column.querySelector('textarea')!;
        applyQaapCloudHandoffComposerReadOnly(column, { phase: 'cloud', inFlight: false });
        expect(column.classList.contains(QAAP_CLOUD_HANDOFF_READONLY_CLASS)).to.equal(true);
        expect(input.disabled).to.equal(true);
        expect(input.placeholder).to.equal('This conversation is running in the cloud. Bring it back to continue here.');
        expect(column.querySelector<HTMLButtonElement>('button')!.disabled).to.equal(true);
        applyQaapCloudHandoffComposerReadOnly(column, { phase: 'local', inFlight: false });
        expect(input.disabled).to.equal(false);
        expect(input.placeholder).to.equal('Follow up on this task…');
        expect(column.classList.contains(QAAP_CLOUD_HANDOFF_READONLY_CLASS)).to.equal(false);
    });

    describe('composer sync from the conversation lease', () => {
        const summary = { id: 'c1', cwd: '/wt/c1', parallelBaseCwd: '/repo', status: 'idle' } as QaapAgentConversationSummaryDTO;

        function context(service: QaapCloudHandoffService | undefined, handoffState?: 'cloud' | 'local',
            mounted: QaapAgentConversationSummaryDTO = summary): { ctx: MobileProjectsTranscriptStickyComposerUiContext; parent: HTMLElement; column: HTMLElement } {
            const { parent, chatHost } = transcript();
            const composerHost = document.createElement('div');
            const column = composerColumn();
            composerHost.append(column);
            document.body.append(composerHost);
            const ctx = {
                host: {
                    cloudHandoff: service,
                    transcriptComposerSummary: mounted,
                    transcriptLastConv: handoffState ? { id: mounted.id, handoff: { state: handoffState, epoch: 1 } } : undefined,
                    transcriptOpenSummary: undefined,
                    transcriptChatHost: chatHost,
                    transcriptComposerHost: composerHost,
                },
            } as unknown as MobileProjectsTranscriptStickyComposerUiContext;
            return { ctx, parent, column };
        }

        it('shows the banner and locks the composer in the cloud; Bring back and retry go to the service', () => {
            const calls: string[] = [];
            const { ctx, parent, column } = context(fakeService(true, calls), 'cloud');
            syncTranscriptCloudHandoffExtracted(ctx);
            expect(parent.querySelector(`.${QAAP_CLOUD_HANDOFF_BANNER_CLASS}`)).to.not.equal(null);
            expect(column.querySelector('textarea')!.disabled).to.equal(true);
            expect(isTranscriptComposerHandoffReadOnlyExtracted(ctx)).to.equal(true);
            parent.querySelector<HTMLButtonElement>('.qaap-cloud-handoff-banner-bring-back')!.click();
            expect(calls).to.deep.equal(['bring-back:c1']);
            // A live update that brought it back unlocks it.
            syncTranscriptCloudHandoffExtracted(ctx, { id: 'c1', handoff: { state: 'local', epoch: 2 } });
            expect(parent.querySelector(`.${QAAP_CLOUD_HANDOFF_BANNER_CLASS}`)).to.equal(null);
            expect(column.querySelector('textarea')!.disabled).to.equal(false);
        });

        it('retries an interrupted move for the source project (one sidebar card)', () => {
            const calls: string[] = [];
            const { ctx, parent } = context(fakeService(true, calls));
            syncTranscriptCloudHandoffExtracted(ctx, { id: 'c1', handoff: { state: 'moving', epoch: 1 } });
            parent.querySelector<HTMLButtonElement>('.qaap-cloud-handoff-banner-retry')!.click();
            expect(calls).to.deep.equal(['move:c1:/repo']);
        });

        it('renders nothing off the desktop app / with the flag off, and never for the new-task composer', () => {
            for (const service of [undefined, fakeService(false)]) {
                const { ctx, parent, column } = context(service, 'cloud');
                syncTranscriptCloudHandoffExtracted(ctx);
                expect(parent.querySelector(`.${QAAP_CLOUD_HANDOFF_BANNER_CLASS}`)).to.equal(null);
                expect(column.querySelector('textarea')!.disabled).to.equal(false);
                expect(isTranscriptComposerHandoffReadOnlyExtracted(ctx)).to.equal(false);
            }
            const idle = buildAgentsHubIdleConversationSummary('/repo');
            const { ctx, parent } = context(fakeService(true), 'cloud', idle);
            syncTranscriptCloudHandoffExtracted(ctx);
            expect(parent.querySelector(`.${QAAP_CLOUD_HANDOFF_BANNER_CLASS}`)).to.equal(null);
        });
    });
});
