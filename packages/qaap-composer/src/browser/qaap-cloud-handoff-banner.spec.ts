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
import { qaapStopAck } from '@theia/qaap-shared-core/lib/browser/qaap-stop-ack';
import { createCloudMoveNextActionButton } from './qaap-sticky-composer-activity-stack';
import {
    applyQaapCloudHandoffComposerReadOnly,
    QAAP_CLOUD_HANDOFF_BANNER_CLASS,
    QAAP_CLOUD_HANDOFF_READONLY_CLASS,
    syncQaapCloudHandoffBanner,
} from './qaap-cloud-handoff-banner';
import {
    copyQaapCloudHandoffDraft,
    readTranscriptComposerHandoffDraft,
    refreshTranscriptComposerActivityIfNeededExtracted,
    isTranscriptComposerHandoffReadOnlyExtracted,
    resolveTranscriptComposerCloudMoveExtracted,
    syncTranscriptCloudHandoffExtracted,
} from './mobile-projects-transcript-sticky-composer-ui-timeline';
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
    const controls = document.createElement('div');
    controls.className = 'theia-mobile-projects-sticky-composer-controls-row';
    const picker = document.createElement('button');
    picker.className = 'theia-mobile-projects-sticky-composer-agent';
    controls.append(picker);
    column.append(input, send, controls);
    return column;
}

function fakeService(available: boolean, calls: string[] = [], inFlight?: 'moving' | 'returning', cloudSide = false,
    preparing = false, moveFails = false): QaapCloudHandoffService {
    return {
        isPreparing: () => preparing,
        isAvailable: () => available,
        isCloudSide: () => cloudSide,
        showContinueOnPhone: (id: string) => { calls.push(`phone:${id}`); },
        stateOf: (conversation: { id: string; handoff?: { state: QaapCloudHandoffUiState['phase'] } }) =>
            resolveQaapCloudHandoffUiState(conversation.handoff, inFlight),
        bringBack: async (id: string) => { calls.push(`bring-back:${id}`); return 'returned'; },
        moveToCloud: async (request: { conversationId: string; projectKey: string }) => {
            calls.push(`move:${request.conversationId}:${request.projectKey}`);
            if (moveFails) {
                throw new Error('unexpected');
            }
            return 'moved';
        },
        openOnWeb: (id?: string) => { calls.push(id ? `open-web:${id}` : 'open-web'); },
        listDevices: () => [],
        // No task runs on a computer in these fakes: the remote view stays undefined.
        remoteControlOf: () => undefined,
        areDevicesAvailable: () => true,
    } as unknown as QaapCloudHandoffService;
}

const noop = (): void => undefined;

describe('cloud handoff banner and read-only composer', () => {

    useSuiteJSDOM();

    it('shows "Running in Qaaq cloud" with Open in cloud and a primary "Bring back to this Mac", above the transcript', () => {
        const { parent, chatHost } = transcript();
        const calls: string[] = [];
        const banner = syncQaapCloudHandoffBanner({
            anchor: chatHost, conversationId: 'c1', state: { phase: 'cloud', inFlight: false },
            onBringBack: () => calls.push('bring-back'), onRetryMove: noop, onOpenWeb: () => calls.push('open-web'),
        })!;
        expect(parent.firstElementChild).to.equal(banner);
        expect(banner.querySelector('.codicon-cloud')).to.not.equal(null);
        expect(banner.textContent).to.contain('Running in Qaaq cloud').and.to.contain('Open in cloud');
        const bringBack = banner.querySelector<HTMLButtonElement>('.qaap-cloud-handoff-banner-bring-back')!;
        expect(bringBack.textContent).to.equal('Bring back to this Mac');
        expect(bringBack.classList.contains('main')).to.equal(true);
        expect(banner.querySelector('.qaap-cloud-handoff-banner-copy-draft'), 'no draft, no Copy').to.equal(null);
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

    it('offers Continue on phone in the desktop cloud banner only when the action is wired', () => {
        const { chatHost } = transcript();
        const calls: string[] = [];
        const state: QaapCloudHandoffUiState = { phase: 'cloud', inFlight: false };
        const withoutPhone = syncQaapCloudHandoffBanner({ anchor: chatHost, conversationId: 'c1', state, onBringBack: noop, onRetryMove: noop, onOpenWeb: noop })!;
        expect(withoutPhone.querySelector('.qaap-cloud-handoff-banner-phone')).to.equal(null);
        const withPhone = syncQaapCloudHandoffBanner({
            anchor: chatHost, conversationId: 'c1', state, onBringBack: noop, onRetryMove: noop, onOpenWeb: noop,
            onContinueOnPhone: () => calls.push('phone'),
        })!;
        expect(withPhone).to.not.equal(withoutPhone);
        const phone = withPhone.querySelector<HTMLButtonElement>('.qaap-cloud-handoff-banner-phone')!;
        expect(phone.textContent).to.contain('Continue on phone');
        expect(phone.querySelector('.codicon-device-mobile')).to.not.equal(null);
        phone.click();
        expect(calls).to.deep.equal(['phone']);
    });

    it('tells the web side the conversation is back on the computer, with no actions, and locks its composer', () => {
        const { chatHost } = transcript();
        const state: QaapCloudHandoffUiState = { phase: 'local', inFlight: false, returnedToDesktop: true };
        const banner = syncQaapCloudHandoffBanner({ anchor: chatHost, conversationId: 'c1', state, onBringBack: noop, onRetryMove: noop, onOpenWeb: noop })!;
        expect(banner.classList.contains('qaap-mod-returned-desktop')).to.equal(true);
        expect(banner.querySelector('.codicon-device-desktop')).to.not.equal(null);
        expect(banner.textContent).to.contain('Back on your computer');
        expect(banner.querySelector('button')).to.equal(null);
        const column = composerColumn();
        const input = column.querySelector('textarea')!;
        applyQaapCloudHandoffComposerReadOnly(column, { phase: 'cloud', inFlight: false });
        applyQaapCloudHandoffComposerReadOnly(column, state);
        expect(input.disabled).to.equal(true);
        expect(input.placeholder).to.contain('back on your computer');
        applyQaapCloudHandoffComposerReadOnly(column, undefined);
        // The original placeholder survives switching between the two read-only reasons.
        expect(input.placeholder).to.equal('Follow up on this task…');
        expect(input.disabled).to.equal(false);
    });

    it('says "Moving to <device>…" (not "in Qaaq cloud") while a move to a device waits, and the usual text once it is done', () => {
        const column = composerColumn();
        const input = column.querySelector('textarea')!;
        applyQaapCloudHandoffComposerReadOnly(column, { phase: 'returning', inFlight: true, movingToDevice: { deviceId: 'd1', deviceName: 'MacBook' } });
        expect(input.disabled).to.equal(true);
        expect(input.placeholder).to.equal('Moving to MacBook…');
        applyQaapCloudHandoffComposerReadOnly(column, { phase: 'returning', inFlight: true, movingToDevice: { deviceId: 'd1' } });
        expect(input.placeholder).to.equal('Moving to your computer…');
        applyQaapCloudHandoffComposerReadOnly(column, { phase: 'local', inFlight: false, returnedToDesktop: true });
        expect(input.placeholder).to.contain('back on your computer');
        applyQaapCloudHandoffComposerReadOnly(column, undefined);
        expect(input.disabled).to.equal(false);
    });

    it('banner reads "Moving to <device>…" for a move to a device, not "Bringing it back"', () => {
        const { chatHost } = transcript();
        const banner = syncQaapCloudHandoffBanner({
            anchor: chatHost, conversationId: 'c1', onBringBack: noop, onRetryMove: noop, onOpenWeb: noop,
            state: { phase: 'returning', inFlight: true, movingToDevice: { deviceId: 'd1', deviceName: 'MacBook' } },
        })!;
        expect(banner.textContent).to.contain('Moving to MacBook…');
        expect(banner.textContent).to.not.contain('Bringing it back');
    });

    it('makes the composer read-only with a hint while the conversation is away, and restores it', () => {
        const column = composerColumn();
        const input = column.querySelector('textarea')!;
        applyQaapCloudHandoffComposerReadOnly(column, { phase: 'cloud', inFlight: false });
        expect(column.classList.contains(QAAP_CLOUD_HANDOFF_READONLY_CLASS)).to.equal(true);
        expect(input.disabled).to.equal(true);
        expect(input.placeholder).to.equal('This conversation is in Qaaq cloud. Bring it back to this Mac to continue here.');
        expect(column.querySelector<HTMLButtonElement>('button')!.disabled).to.equal(true);
        // Model picker, attachments and Send are inert while locked.
        const controls = column.querySelector<HTMLElement>('.theia-mobile-projects-sticky-composer-controls-row')!;
        expect(controls.hasAttribute('inert')).to.equal(true);
        expect(controls.getAttribute('aria-disabled')).to.equal('true');
        applyQaapCloudHandoffComposerReadOnly(column, { phase: 'local', inFlight: false });
        expect(input.disabled).to.equal(false);
        expect(controls.hasAttribute('inert')).to.equal(false);
        expect(controls.hasAttribute('aria-disabled')).to.equal(false);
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

        it('keeps text typed before the lock and offers "Copy your draft" in the banner (never sent)', async () => {
            const calls: string[] = [];
            const { ctx, parent, column } = context(fakeService(true, calls), 'cloud');
            const input = column.querySelector('textarea')!;
            input.value = 'please also fix the footer';
            syncTranscriptCloudHandoffExtracted(ctx);
            expect(input.disabled).to.equal(true);
            expect(input.value, 'the draft stays in the composer').to.equal('please also fix the footer');
            expect(readTranscriptComposerHandoffDraft(ctx, column)).to.equal('please also fix the footer');
            const copy = parent.querySelector<HTMLButtonElement>('.qaap-cloud-handoff-banner-copy-draft')!;
            expect(copy.textContent).to.equal('Copy your draft');
            expect(calls.filter(call => call.startsWith('move')), 'nothing sent or moved').to.deep.equal([]);
            // From the draft state when the input was rebuilt empty.
            input.value = '';
            (ctx.host as { transcriptComposerDraft?: string }).transcriptComposerDraft = 'saved draft';
            expect(readTranscriptComposerHandoffDraft(ctx, column)).to.equal('saved draft');
        });

        it('copies the draft to the clipboard and says so; a failing clipboard keeps it in the composer', async () => {
            const written: string[] = [];
            expect(await copyQaapCloudHandoffDraft('my draft', { writeText: async (text: string) => { written.push(text); } })).to.equal(true);
            expect(written).to.deep.equal(['my draft']);
            expect(document.querySelector('.theia-mobile-snackbar')?.textContent).to.contain('Draft copied');
            expect(await copyQaapCloudHandoffDraft('my draft', { writeText: async () => { throw new Error('denied'); } })).to.equal(false);
            expect(document.querySelector('.theia-mobile-snackbar')?.textContent).to.contain('stays in the composer');
            expect(await copyQaapCloudHandoffDraft('my draft', undefined)).to.equal(false);
        });

        it('locks from a lease-only update even when the window is in the background, and unlocks when brought back', () => {
            const { ctx, parent, column } = context(fakeService(true), undefined);
            Object.assign(ctx.host, { transcriptComposerProject: { id: 'p1' } });
            Object.assign(ctx, { isComposerBackgroundWorkAllowed: () => false });
            refreshTranscriptComposerActivityIfNeededExtracted(ctx, { id: 'c1', handoff: { state: 'cloud', epoch: 1 } } as never);
            expect(column.querySelector('textarea')!.disabled).to.equal(true);
            expect(parent.querySelector(`.${QAAP_CLOUD_HANDOFF_BANNER_CLASS}`)).to.not.equal(null);
            refreshTranscriptComposerActivityIfNeededExtracted(ctx, { id: 'c1', handoff: { state: 'local', epoch: 2 } } as never);
            expect(column.querySelector('textarea')!.disabled).to.equal(false);
            expect(parent.querySelector(`.${QAAP_CLOUD_HANDOFF_BANNER_CLASS}`)).to.equal(null);
        });

        it('wires Continue on phone and Open on qaaq.dev to this conversation on the desktop', () => {
            const calls: string[] = [];
            const { ctx, parent } = context(fakeService(true, calls), 'cloud');
            syncTranscriptCloudHandoffExtracted(ctx);
            parent.querySelector<HTMLButtonElement>('.qaap-cloud-handoff-banner-phone')!.click();
            parent.querySelector<HTMLButtonElement>('.qaap-cloud-handoff-banner-open')!.click();
            expect(calls).to.deep.equal(['phone:c1', 'open-web:c1']);
        });

        it('on qaaq.dev, locks a conversation the desktop brought back and unlocks it once it is in the cloud again', () => {
            const calls: string[] = [];
            const { ctx, parent, column } = context(fakeService(false, calls, undefined, true), 'local');
            syncTranscriptCloudHandoffExtracted(ctx);
            const banner = parent.querySelector(`.${QAAP_CLOUD_HANDOFF_BANNER_CLASS}`)!;
            expect(banner.textContent).to.contain('Back on your computer');
            expect(banner.querySelector('.qaap-cloud-handoff-banner-phone')).to.equal(null);
            expect(column.querySelector('textarea')!.disabled).to.equal(true);
            expect(isTranscriptComposerHandoffReadOnlyExtracted(ctx)).to.equal(true);
            syncTranscriptCloudHandoffExtracted(ctx, { id: 'c1', handoff: { state: 'cloud', epoch: 3 } });
            expect(parent.querySelector(`.${QAAP_CLOUD_HANDOFF_BANNER_CLASS}`)).to.equal(null);
            expect(column.querySelector('textarea')!.disabled).to.equal(false);
        });

        it('never locks a returned conversation in the desktop app with the handoff flag off', () => {
            const { ctx, parent, column } = context(fakeService(false), 'local');
            syncTranscriptCloudHandoffExtracted(ctx);
            expect(parent.querySelector(`.${QAAP_CLOUD_HANDOFF_BANNER_CLASS}`)).to.equal(null);
            expect(column.querySelector('textarea')!.disabled).to.equal(false);
            expect(isTranscriptComposerHandoffReadOnlyExtracted(ctx)).to.equal(false);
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

        it('offers the composer "Move to cloud" chip only for a local conversation on the desktop, for the source project', () => {
            const calls: string[] = [];
            const move = resolveTranscriptComposerCloudMoveExtracted(context(fakeService(true, calls), 'local').ctx, false);
            expect(move?.disabled).to.equal(false);
            move!.onMove();
            expect(calls).to.deep.equal(['move:c1:/repo']);
            // A running turn keeps it, disabled, with the reason as its tooltip.
            const waiting = resolveTranscriptComposerCloudMoveExtracted(context(fakeService(true), 'local').ctx, true);
            expect(waiting?.disabled).to.equal(true);
            expect(waiting?.title).to.contain('Wait for the current turn');
            // In the cloud, moving or returning the banner owns the actions; off the desktop / flag off nothing shows.
            expect(resolveTranscriptComposerCloudMoveExtracted(context(fakeService(true), 'cloud').ctx, false)).to.equal(undefined);
            expect(resolveTranscriptComposerCloudMoveExtracted(context(fakeService(true, [], 'moving'), 'local').ctx, false)).to.equal(undefined);
            expect(resolveTranscriptComposerCloudMoveExtracted(context(fakeService(false), 'local').ctx, false)).to.equal(undefined);
            expect(resolveTranscriptComposerCloudMoveExtracted(context(undefined, 'local').ctx, false)).to.equal(undefined);
            // Never for the new-task composer or an Agents Chat session.
            const idle = buildAgentsHubIdleConversationSummary('/repo');
            expect(resolveTranscriptComposerCloudMoveExtracted(context(fakeService(true), 'local', idle).ctx, false)).to.equal(undefined);
            const chat = { ...summary, source: 'theia-chat' } as QaapAgentConversationSummaryDTO;
            expect(resolveTranscriptComposerCloudMoveExtracted(context(fakeService(true), 'local', chat).ctx, false)).to.equal(undefined);
        });

        it('turns the chip into a busy "Preparing…" while the click is being prepared', () => {
            const busy = resolveTranscriptComposerCloudMoveExtracted(context(fakeService(true, [], undefined, false, true), 'local').ctx, false);
            expect(busy).to.include({ disabled: true, busy: true });
            expect(busy?.title).to.contain('Preparing');
        });

        it('logs a click whose move rejects instead of leaving an unhandled rejection', async () => {
            const calls: string[] = [];
            const logged: unknown[][] = [];
            const original = console.error;
            console.error = (...args: unknown[]) => { logged.push(args); };
            try {
                resolveTranscriptComposerCloudMoveExtracted(context(fakeService(true, calls, undefined, false, false, true), 'local').ctx, false)!.onMove();
                await new Promise(resolve => setTimeout(resolve, 0));
            } finally {
                console.error = original;
            }
            expect(calls).to.deep.equal(['move:c1:/repo']);
            expect(logged).to.have.length(1);
        });
    });
});

describe('cloud handoff banner for an automatic handoff (the computer slept)', () => {

    useSuiteJSDOM();

    const sync = (anchor: HTMLElement, state: QaapCloudHandoffUiState | undefined, calls: string[] = []): HTMLElement | undefined =>
        syncQaapCloudHandoffBanner({
            anchor, conversationId: 'c1', state,
            onBringBack: () => calls.push('bring-back'), onRetryMove: () => calls.push('retry'), onOpenWeb: noop,
        });

    it('says "Moved to the cloud when this computer slept" while it settles, with nothing to retry by hand', () => {
        const { chatHost } = transcript();
        const banner = sync(chatHost, resolveQaapCloudHandoffUiState({ state: 'moving', auto: { reason: 'suspend', at: 1 } }, undefined))!;
        expect(banner.textContent).to.equal('Moved to the cloud when this computer slept');
        expect(banner.classList.contains('qaap-mod-auto')).to.equal(true);
        expect(banner.querySelector('button'), 'it settles by itself').to.equal(null);
        const lost = sync(chatHost, resolveQaapCloudHandoffUiState({ state: 'moving', auto: { reason: 'heartbeat_lost', at: 1 } }, undefined))!;
        expect(lost.textContent).to.equal('Moved to the cloud when this computer stopped responding');
        // A manual interrupted move still offers Try again.
        expect(sync(chatHost, resolveQaapCloudHandoffUiState({ state: 'moving' }, undefined))!.querySelector('.qaap-cloud-handoff-banner-retry')).to.not.equal(null);
    });

    it('says "Finishing in the cloud — comes back automatically" with a "Bring back now" button', () => {
        const { chatHost } = transcript();
        const calls: string[] = [];
        const banner = sync(chatHost, resolveQaapCloudHandoffUiState({ state: 'cloud', auto: { reason: 'suspend', at: 1 } }, undefined), calls)!;
        expect(banner.textContent).to.contain('Finishing in the cloud — comes back automatically');
        const bringBack = banner.querySelector<HTMLButtonElement>('.qaap-cloud-handoff-banner-bring-back')!;
        expect(bringBack.textContent).to.equal('Bring back now');
        bringBack.click();
        expect(calls).to.deep.equal(['bring-back']);
        // The manual copy is unchanged, and the banner goes away once the conversation is back.
        expect(sync(chatHost, { phase: 'cloud', inFlight: false })!.textContent).to.contain('Running in Qaaq cloud');
        expect(sync(chatHost, { phase: 'local', inFlight: false })).to.equal(undefined);
    });

    it('keeps the composer read-only while it moves automatically', () => {
        const column = composerColumn();
        applyQaapCloudHandoffComposerReadOnly(column, resolveQaapCloudHandoffUiState({ state: 'moving', auto: { reason: 'suspend', at: 1 } }, undefined));
        expect(column.classList.contains(QAAP_CLOUD_HANDOFF_READONLY_CLASS)).to.equal(true);
        expect(column.querySelector<HTMLTextAreaElement>('textarea')!.disabled).to.equal(true);
    });
});

describe('"Move to <device>" chip in the composer (the phone)', () => {

    useSuiteJSDOM();

    const mac = { id: 'device-aaaa-1111', deviceName: 'MacBook', createdAt: 1, scope: 'handoff' as const, online: true, lastSeenAt: 2_000 };
    const desk = { id: 'device-bbbb-2222', deviceName: 'Desk', createdAt: 1, scope: 'handoff' as const, online: true, lastSeenAt: 1_000 };
    const old = { id: 'device-cccc-3333', deviceName: 'Old laptop', createdAt: 1, scope: 'handoff' as const, online: false, lastSeenAt: 3 };

    function webService(devices: unknown[], calls: string[] = [], cloudSide = true): QaapCloudHandoffService {
        return {
            isAvailable: () => false,
            isCloudSide: () => cloudSide,
            listDevices: () => devices,
            remoteControlOf: () => undefined,
            areDevicesAvailable: () => true,
            moveToDevice: async (id: string, deviceId: string) => { calls.push(`move-to-device:${id}:${deviceId}`); return 'requested'; },
        } as unknown as QaapCloudHandoffService;
    }

    const summary = { id: 'c1', cwd: '/repo', agentId: 'claude', title: 'Task', status: 'idle', createdAt: 1, updatedAt: 1, messageCount: 2 } as unknown as QaapAgentConversationSummaryDTO;

    let activityStackRefreshes = 0;
    function context(service: QaapCloudHandoffService | undefined, handoff?: unknown): MobileProjectsTranscriptStickyComposerUiContext {
        activityStackRefreshes = 0;
        return {
            host: {
                cloudHandoff: service, transcriptComposerSummary: summary,
                transcriptLastConv: handoff ? { id: 'c1', handoff } : undefined, transcriptOpenSummary: undefined,
            },
            refreshComposerActivityStack: () => { activityStackRefreshes++; },
        } as unknown as MobileProjectsTranscriptStickyComposerUiContext;
    }

    it('is hidden unless a linked computer is online', () => {
        expect(resolveTranscriptComposerCloudMoveExtracted(context(webService([old])), false)).to.equal(undefined);
        expect(resolveTranscriptComposerCloudMoveExtracted(context(webService([])), false)).to.equal(undefined);
        expect(resolveTranscriptComposerCloudMoveExtracted(context(webService([mac])), false)).to.not.equal(undefined);
        // Never on the desktop app (it has the Move to cloud chip instead), and never for a conversation that is on a desktop.
        expect(resolveTranscriptComposerCloudMoveExtracted(context(webService([mac], [], false)), false)).to.equal(undefined);
        expect(resolveTranscriptComposerCloudMoveExtracted(context(webService([mac]), { state: 'local', epoch: 2 }), false)).to.equal(undefined);
    });

    it('names the computer seen last and moves there with one tap; a running turn does not hide it', () => {
        const calls: string[] = [];
        const action = resolveTranscriptComposerCloudMoveExtracted(context(webService([mac], calls)), true)!;
        expect(action.label).to.equal('Move to MacBook');
        expect(action.iconClass).to.equal('codicon-device-desktop');
        expect(action.disabled).to.equal(false);
        expect(action.menu).to.equal(undefined);
        action.onMove();
        expect(calls).to.deep.equal(['move-to-device:c1:device-aaaa-1111']);
        const button = createCloudMoveNextActionButton(action);
        expect(button.textContent).to.contain('Move to MacBook');
        expect(button.querySelector('.codicon-device-desktop')).to.not.equal(null);
    });

    it('opens a menu of the online computers when there are several, and moves to the chosen one', () => {
        const calls: string[] = [];
        const action = resolveTranscriptComposerCloudMoveExtracted(context(webService([desk, mac, old], calls)), false)!;
        expect(action.label).to.equal('Move to MacBook');
        expect(action.menu!.map(item => item.label)).to.deep.equal(['Move to MacBook', 'Move to Desk']);
        const holder = document.createElement('div');
        const button = createCloudMoveNextActionButton(action);
        holder.append(button);
        document.body.append(holder);
        button.click();
        const items = [...holder.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-device-menu-item')];
        expect(items.map(item => item.textContent)).to.deep.equal(['Move to MacBook', 'Move to Desk']);
        expect(calls).to.deep.equal([]);
        items[1].click();
        expect(calls).to.deep.equal(['move-to-device:c1:device-bbbb-2222']);
        expect(holder.querySelector('.theia-mobile-sticky-composer-device-menu')).to.equal(null);
    });

    it('reads "Moving to <device>…" and cannot be tapped again while the computer has not taken the task', () => {
        const action = resolveTranscriptComposerCloudMoveExtracted(context(webService([mac]),
            { state: 'cloud', epoch: 0, pendingDevice: { deviceId: mac.id, requestedAt: 1 } }), false)!;
        expect(action).to.include({ busy: true, disabled: true, label: 'Moving to MacBook…' });
        const button = createCloudMoveNextActionButton(action);
        expect(button.disabled).to.equal(true);
    });

    it('drops "Moving to <device>…" as soon as a live update says the move finished, even when the stored copies are stale', () => {
        const stale = { state: 'cloud', epoch: 1, pendingDevice: { deviceId: mac.id, requestedAt: 1 } };
        const ctx = context(webService([mac]), stale);
        expect(resolveTranscriptComposerCloudMoveExtracted(ctx, false)).to.include({ busy: true, label: 'Moving to MacBook…' });
        syncTranscriptCloudHandoffExtracted(ctx);
        expect(activityStackRefreshes).to.equal(0);
        // The move finished: the live update carries the new lease; the open document and summary still hold the old one.
        syncTranscriptCloudHandoffExtracted(ctx, { id: 'c1', handoff: { state: 'local', epoch: 2, movedToDevice: { deviceId: mac.id, at: 5 } } });
        expect(resolveTranscriptComposerCloudMoveExtracted(ctx, false)).to.equal(undefined);
        // The pill lives in the activity stack: it is rebuilt by the same sync that shows the banner, not seconds later.
        expect(activityStackRefreshes).to.equal(1);
        // A later refresh without the live update (the activity stack rebuild) must not bring the stale copy back.
        syncTranscriptCloudHandoffExtracted(ctx);
        expect(resolveTranscriptComposerCloudMoveExtracted(ctx, false)).to.equal(undefined);
    });

    it('releases a Stop that was waiting for its acknowledgement once the conversation left this side', () => {
        const ctx = context(webService([mac]), { state: 'cloud', epoch: 1, pendingDevice: { deviceId: mac.id, requestedAt: 1 } });
        void qaapStopAck.track('c1', new Promise<void>(() => undefined), { isStillStreaming: async () => true, onSettled: () => undefined });
        expect(qaapStopAck.isSendBlocked('c1')).to.equal(true);
        syncTranscriptCloudHandoffExtracted(ctx, { id: 'c1', handoff: { state: 'local', epoch: 2, movedToDevice: { deviceId: mac.id, at: 5 } } });
        expect(qaapStopAck.isSendBlocked('c1')).to.equal(false);
    });
});
