// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentPreviewState } from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import { createMobilePreviewToolCardElement, type MobilePreviewToolCardCallbacks, MOBILE_PREVIEW_TOOL_CARD_CLASS } from './mobile-preview-tool-card';
import {
    MOBILE_PREVIEW_LIVE_MAX_POLLS,
    type MobilePreviewLiveState,
    type MobilePreviewToolCardScheduler,
    mapQaapCurrentDevPreviewToLiveState,
    syncMobilePreviewToolCardLiveState,
} from './mobile-preview-tool-card-live';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

describe('mobile-preview-tool-card-live', () => {
    useSuiteJSDOM();

    const readyState: QaapAgentPreviewState = {
        previewId: 'p1',
        status: 'ready',
        url: '/qaap-preview/p1/',
        httpStatus: 200,
        command: 'npm run start',
        cwd: '.',
        ownership: 'agent',
    };

    /** Scheduler that holds callbacks until the test runs them, so polling is driven explicitly. */
    function manualScheduler(): MobilePreviewToolCardScheduler & { readonly pending: Array<() => void>; fire(): void } {
        const pending: Array<() => void> = [];
        return {
            pending,
            setTimeout: (callback: () => void) => { pending.push(callback); return pending.length; },
            fire: () => {
                const next = pending.splice(0);
                next.forEach(callback => callback());
            },
        };
    }

    /** Lets queued promise continuations run; the sync function only awaits promises, never timers. */
    async function settle(): Promise<void> {
        for (let i = 0; i < 20; i++) {
            await Promise.resolve();
        }
    }

    /** Resolver that answers the given states in order, repeating the last one. */
    function sequence(...states: Array<MobilePreviewLiveState | Error>): { resolve: () => Promise<MobilePreviewLiveState>; calls: () => number } {
        let index = 0;
        return {
            calls: () => index,
            resolve: async () => {
                const next = states[Math.min(index, states.length - 1)];
                index++;
                if (next instanceof Error) {
                    throw next;
                }
                return next;
            },
        };
    }

    function mountReadyCard(callbacks: MobilePreviewToolCardCallbacks): HTMLElement {
        const card = createMobilePreviewToolCardElement(readyState, callbacks);
        document.body.append(card);
        return card;
    }

    const titleOf = (card: HTMLElement): string | null | undefined => card.querySelector(`.${MOBILE_PREVIEW_TOOL_CARD_CLASS}-title`)?.textContent;

    it('shows Preview stopped with a Run app button that calls onRunApp', async () => {
        let runs = 0;
        const callbacks: MobilePreviewToolCardCallbacks = {
            onOpenPreview: () => undefined,
            resolveLiveState: sequence('stopped').resolve,
            onRunApp: () => { runs++; },
        };
        const card = mountReadyCard(callbacks);
        await syncMobilePreviewToolCardLiveState(card, readyState, callbacks, { scheduler: manualScheduler() });

        expect(card.classList.contains('theia-mod-stopped')).to.equal(true);
        expect(card.classList.contains('theia-mod-ready')).to.equal(false);
        expect(card.querySelector('.codicon-debug-stop')).to.exist;
        expect(titleOf(card)).to.equal('Preview stopped');
        expect(card.querySelector(`.${MOBILE_PREVIEW_TOOL_CARD_CLASS}-open`)).to.not.exist;
        const runButton = card.querySelector<HTMLButtonElement>(`.${MOBILE_PREVIEW_TOOL_CARD_CLASS}-run`);
        expect(runButton?.textContent).to.equal('Run app');
        runButton!.click();
        expect(runs).to.equal(1);
        card.remove();
    });

    it('hides the Run app button when no onRunApp is given', async () => {
        const callbacks: MobilePreviewToolCardCallbacks = { resolveLiveState: sequence('stopped').resolve };
        const card = mountReadyCard(callbacks);
        await syncMobilePreviewToolCardLiveState(card, readyState, callbacks, { scheduler: manualScheduler() });

        expect(card.classList.contains('theia-mod-stopped')).to.equal(true);
        expect(card.querySelector(`.${MOBILE_PREVIEW_TOOL_CARD_CLASS}-run`)).to.not.exist;
        card.remove();
    });

    it('polls a starting preview until it is live, then restores Open preview', async () => {
        const opened: string[] = [];
        const scheduler = manualScheduler();
        const resolver = sequence('starting', 'starting', 'live');
        const callbacks: MobilePreviewToolCardCallbacks = {
            onOpenPreview: url => opened.push(url),
            resolveLiveState: resolver.resolve,
        };
        const card = mountReadyCard(callbacks);
        const done = syncMobilePreviewToolCardLiveState(card, readyState, callbacks, { scheduler });

        await settle();
        expect(titleOf(card)).to.equal('Preview starting…');
        expect(card.querySelector('.codicon-loading.codicon-modifier-spin')).to.exist;
        expect(scheduler.pending.length).to.equal(1);

        scheduler.fire();
        await settle();
        expect(resolver.calls()).to.equal(2);
        expect(titleOf(card)).to.equal('Preview starting…');

        scheduler.fire();
        await done;
        expect(resolver.calls()).to.equal(3);
        expect(card.classList.contains('theia-mod-ready')).to.equal(true);
        expect(card.classList.contains('theia-mod-starting')).to.equal(false);
        expect(titleOf(card)).to.equal('Preview live (HTTP 200)');
        const openButton = card.querySelector<HTMLButtonElement>(`.${MOBILE_PREVIEW_TOOL_CARD_CLASS}-open`);
        expect(openButton?.textContent).to.equal('Open preview');
        openButton!.click();
        expect(opened).to.deep.equal(['/qaap-preview/p1/']);
        expect(card.querySelector(`.${MOBILE_PREVIEW_TOOL_CARD_CLASS}-run`)).to.not.exist;
        card.remove();
    });

    it('leaves the stored rendering alone when the check is unknown', async () => {
        const callbacks: MobilePreviewToolCardCallbacks = {
            onOpenPreview: () => undefined,
            resolveLiveState: sequence('unknown').resolve,
            onRunApp: () => undefined,
        };
        const card = mountReadyCard(callbacks);
        await syncMobilePreviewToolCardLiveState(card, readyState, callbacks, { scheduler: manualScheduler() });

        expect(card.classList.contains('theia-mod-ready')).to.equal(true);
        expect(card.classList.contains('theia-mod-stopped')).to.equal(false);
        expect(titleOf(card)).to.equal('Preview live (HTTP 200)');
        expect(card.querySelector(`.${MOBILE_PREVIEW_TOOL_CARD_CLASS}-open`)).to.exist;
        expect(card.querySelector(`.${MOBILE_PREVIEW_TOOL_CARD_CLASS}-run`)).to.not.exist;
        card.remove();
    });

    it('treats a throwing resolver as unknown', async () => {
        const callbacks: MobilePreviewToolCardCallbacks = {
            onOpenPreview: () => undefined,
            resolveLiveState: sequence(new Error('network down')).resolve,
        };
        const card = mountReadyCard(callbacks);
        await syncMobilePreviewToolCardLiveState(card, readyState, callbacks, { scheduler: manualScheduler() });

        expect(card.classList.contains('theia-mod-ready')).to.equal(true);
        expect(card.querySelector(`.${MOBILE_PREVIEW_TOOL_CARD_CLASS}-open`)).to.exist;
        card.remove();
    });

    it('stops polling once a starting card is detached from the transcript', async () => {
        const scheduler = manualScheduler();
        const resolver = sequence('starting', 'starting');
        const callbacks: MobilePreviewToolCardCallbacks = { resolveLiveState: resolver.resolve };
        const card = mountReadyCard(callbacks);
        const done = syncMobilePreviewToolCardLiveState(card, readyState, callbacks, { scheduler });
        await settle();
        expect(scheduler.pending.length).to.equal(1);

        card.remove();
        scheduler.fire();
        await done;
        expect(resolver.calls()).to.equal(1);
        expect(scheduler.pending.length).to.equal(0);
    });

    it('stops polling after the maximum number of polls', async () => {
        const scheduler = manualScheduler();
        const resolver = sequence('starting');
        const callbacks: MobilePreviewToolCardCallbacks = { resolveLiveState: resolver.resolve };
        const card = mountReadyCard(callbacks);
        const done = syncMobilePreviewToolCardLiveState(card, readyState, callbacks, { scheduler });
        for (let i = 0; i < MOBILE_PREVIEW_LIVE_MAX_POLLS + 2; i++) {
            await settle();
            scheduler.fire();
        }
        await done;
        expect(resolver.calls()).to.equal(MOBILE_PREVIEW_LIVE_MAX_POLLS + 1);
        expect(titleOf(card)).to.equal('Preview starting…');
        card.remove();
    });

    it('checks once without polling when poll is false', async () => {
        const scheduler = manualScheduler();
        const resolver = sequence('starting');
        const callbacks: MobilePreviewToolCardCallbacks = { resolveLiveState: resolver.resolve };
        const card = mountReadyCard(callbacks);
        await syncMobilePreviewToolCardLiveState(card, readyState, callbacks, { scheduler, poll: false });
        expect(resolver.calls()).to.equal(1);
        expect(scheduler.pending.length).to.equal(0);
        card.remove();
    });

    it('does nothing without a resolver or for a non-ready stored status', async () => {
        const starting: QaapAgentPreviewState = { ...readyState, status: 'starting' };
        const card = createMobilePreviewToolCardElement(starting, {});
        const resolver = sequence('stopped');
        await syncMobilePreviewToolCardLiveState(card, starting, { resolveLiveState: resolver.resolve }, { scheduler: manualScheduler() });
        expect(resolver.calls()).to.equal(0);
        expect(titleOf(card)).to.equal('Preview starting…');
    });

    it('maps the current-claim outcome to a live state', () => {
        expect(mapQaapCurrentDevPreviewToLiveState({ unreachable: true })).to.equal('unknown');
        expect(mapQaapCurrentDevPreviewToLiveState({ unreachable: false })).to.equal('stopped');
        expect(mapQaapCurrentDevPreviewToLiveState({ unreachable: false, claim: { ready: false, previewUrl: 'x' } })).to.equal('starting');
        expect(mapQaapCurrentDevPreviewToLiveState({ unreachable: false, claim: { ready: true, previewUrl: 'x' } })).to.equal('live');
    });
});
