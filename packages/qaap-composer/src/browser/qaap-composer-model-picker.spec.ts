// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { renderQaapComposerModelPicker, type QaapComposerModelPickerProps } from './qaap-composer-model-picker';
import { QaapComposerModelPickerModel, type QaapPickerState } from '../common/qaap-composer-model-picker-model';

function state(overrides: Partial<QaapPickerState> = {}): QaapPickerState {
    return {
        harnesses: [{ id: 'claude', label: 'Claude' }, { id: 'codex', label: 'Codex' }],
        models: [
            { agentId: 'claude', modelId: 'opus-4-6', label: 'Opus 4.6', available: true },
            { agentId: 'claude', modelId: 'sonnet-4-6', label: 'Sonnet 4.6', available: true },
            { agentId: 'claude', modelId: 'haiku-4-5', label: 'Haiku 4.5', available: false, unavailableReason: 'Requires a paid plan' },
        ],
        favorites: [],
        railSelection: 'claude',
        query: '',
        currentAgentId: 'claude',
        currentModelId: 'opus-4-6',
        ...overrides,
    };
}

function props(overrides: Partial<QaapComposerModelPickerProps> = {}): QaapComposerModelPickerProps {
    return {
        state: state(),
        effort: { support: { levels: ['low', 'medium', 'high'], defaultLevel: 'high' }, current: 'high' },
        approval: { current: 'approve-for-me' },
        onSelectModel: () => undefined,
        onSelectEffort: () => undefined,
        onSelectApproval: () => undefined,
        onToggleFavorite: () => undefined,
        onQuery: () => undefined,
        onRail: () => undefined,
        onClose: () => undefined,
        ...overrides,
    };
}

function rows(host: HTMLElement): HTMLButtonElement[] {
    return Array.from(host.querySelectorAll<HTMLButtonElement>('.qaap-model-picker-row'));
}

describe('qaap-composer-model-picker', () => {

    /** Waits for the next animation frame, which the edge-fade helper uses to sync classes. */
    const nextFrame = (): Promise<void> => new Promise<void>(resolve => window.setTimeout(resolve, 50));
    let host: HTMLElement;
    let disableJSDOM: () => void;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
        host = document.createElement('div');
        document.body.append(host);
    });

    afterEach(() => {
        host.remove();
        disableJSDOM();
    });

    it('paints the rail and the model list side by side, with no effort column', () => {
        renderQaapComposerModelPicker(host, props());
        expect(host.querySelector('.qaap-model-picker-body > .qaap-model-picker-rail-frame > .qaap-model-picker-rail')).to.not.equal(null);
        expect(host.querySelector('.qaap-model-picker-body > .qaap-model-picker-list')).to.not.equal(null);
        expect(host.querySelector('.qaap-model-picker-body .qaap-model-picker-effort')).to.equal(null);
        expect(rows(host).map(row => row.dataset.modelId)).to.deep.equal(['opus-4-6', 'sonnet-4-6', 'haiku-4-5']);
    });

    it('filters the rows by the query text', () => {
        renderQaapComposerModelPicker(host, props({ state: state({ query: 'sonnet' }) }));
        expect(rows(host).map(row => row.dataset.modelId)).to.deep.equal(['sonnet-4-6']);
    });

    it('selects the second row with Cmd+2', () => {
        const selected: string[] = [];
        renderQaapComposerModelPicker(host, props({ onSelectModel: (_agent, model) => selected.push(model) }));
        host.dispatchEvent(new KeyboardEvent('keydown', { key: '2', metaKey: true, bubbles: true, cancelable: true }));
        expect(selected).to.deep.equal(['sonnet-4-6']);
    });

    it('does not select an unavailable row and marks it with its reason', () => {
        const selected: string[] = [];
        renderQaapComposerModelPicker(host, props({ onSelectModel: (_agent, model) => selected.push(model) }));
        const haiku = rows(host)[2];
        expect(haiku.disabled).to.equal(true);
        expect(haiku.title).to.equal('Requires a paid plan');
        host.dispatchEvent(new KeyboardEvent('keydown', { key: '3', metaKey: true, bubbles: true, cancelable: true }));
        expect(selected).to.deep.equal([]);
    });

    it('labels rows with the backend tier and opens the sign-in when a signed-out Pro row is picked', () => {
        const selected: string[] = [];
        const signedIn: string[] = [];
        const tiered = state({
            models: [
                { agentId: 'claude', modelId: 'beam', label: 'Beam', available: true, tier: 'free' },
                { agentId: 'claude', modelId: 'opus-pro', label: 'Opus Pro', available: false, unavailableReason: 'Sign in to use this model', tier: 'pro', signInRequired: true },
            ],
        });
        renderQaapComposerModelPicker(host, props({
            state: tiered,
            onSelectModel: (_agent, model) => selected.push(model),
            onSignIn: (agentId, modelId) => signedIn.push(`${agentId}:${modelId}`),
        }));
        const [free, pro] = rows(host);
        expect(free.querySelector('.qaap-model-picker-row-paid')?.textContent).to.equal('Free');
        expect(pro.querySelector('.qaap-model-picker-row-paid')?.textContent).to.equal('Pro');
        expect(free.querySelector('.qaap-model-picker-row-signin'), 'a runnable row has no Sign in hint').to.equal(null);
        expect(pro.querySelector('.qaap-model-picker-row-signin')?.textContent, 'the row that opens the sign-in says so').to.equal('Sign in');
        expect(pro.disabled).to.equal(false);
        pro.click();
        expect(signedIn).to.deep.equal(['claude:opus-pro']);
        expect(selected).to.deep.equal([]);
    });

    it('shows a sign-in row like any other, never selects it, and opens the sign-in on click or shortcut', () => {
        const selected: string[] = [];
        const signedIn: string[] = [];
        const locked = state({
            models: [
                { agentId: 'claude', modelId: 'opus-pro', label: 'Opus Pro', available: false, unavailableReason: 'Sign in to use this model', tier: 'pro', signInRequired: true },
                { agentId: 'claude', modelId: 'beam', label: 'Beam', available: true, tier: 'free' },
            ],
        });
        renderQaapComposerModelPicker(host, props({
            state: locked,
            onSelectModel: (_agent, model) => selected.push(model),
            onSignIn: (agentId, modelId) => signedIn.push(`${agentId}:${modelId}`),
        }));
        const pro = rows(host)[0];
        expect(pro.dataset.modelId).to.equal('opus-pro');
        expect(pro.getAttribute('aria-disabled')).to.equal('false');
        expect(pro.classList.contains('theia-mod-disabled')).to.equal(false);

        pro.click();
        expect(signedIn).to.deep.equal(['claude:opus-pro']);
        expect(selected).to.deep.equal([]);

        host.dispatchEvent(new KeyboardEvent('keydown', { key: '1', metaKey: true, bubbles: true, cancelable: true }));
        expect(selected).to.deep.equal([]);
        expect(signedIn).to.deep.equal(['claude:opus-pro', 'claude:opus-pro']);
    });

    it('shows the connect-another action only when given one, and runs it on click', () => {
        let connected = 0;
        renderQaapComposerModelPicker(host, props({ state: state({ railSelection: 'pi' }) }));
        expect(host.querySelector('.qaap-model-picker-connect-another')).to.equal(null);

        renderQaapComposerModelPicker(host, props({
            state: state({ railSelection: 'pi' }),
            connectAnother: { label: 'Connect another provider', onAction: () => connected++ },
        }));
        const action = host.querySelector<HTMLButtonElement>('.qaap-model-picker-connect-another');
        expect(action?.textContent).to.equal('Connect another provider');
        action?.click();
        expect(connected).to.equal(1);
    });

    it('Enter in the search field acts on the first row, opening the sign-in when that model needs it', () => {
        const selected: string[] = [];
        const signedIn: string[] = [];
        const locked = state({
            models: [
                { agentId: 'claude', modelId: 'opus-pro', label: 'Opus Pro', available: false, unavailableReason: 'Sign in to use this model', tier: 'pro', signInRequired: true },
                { agentId: 'claude', modelId: 'beam', label: 'Beam', available: true, tier: 'free' },
            ],
        });
        renderQaapComposerModelPicker(host, props({
            state: locked,
            onSelectModel: (_agent, model) => selected.push(model),
            onSignIn: (agentId, modelId) => signedIn.push(`${agentId}:${modelId}`),
        }));
        expect(rows(host)[0].dataset.modelId).to.equal('opus-pro');
        const input = host.querySelector<HTMLInputElement>('.qaap-model-picker-search input')!;
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        expect(selected).to.deep.equal([]);
        expect(signedIn).to.deep.equal(['claude:opus-pro']);
    });

    it('leaves a row locked by its plan inert: natively disabled, aria-disabled, and no sign-in on click', () => {
        const signedIn: string[] = [];
        const selected: string[] = [];
        renderQaapComposerModelPicker(host, props({
            onSelectModel: (_agent, model) => selected.push(model),
            onSignIn: (agentId, modelId) => signedIn.push(`${agentId}:${modelId}`),
        }));
        const haiku = rows(host)[2];
        expect(haiku.getAttribute('aria-disabled')).to.equal('true');
        expect(haiku.classList.contains('theia-mod-disabled')).to.equal(true);
        haiku.click();
        expect(signedIn).to.deep.equal([]);
        expect(selected).to.deep.equal([]);
    });

    describe('Pi provider labels', () => {
        const piModels = (): QaapPickerState['models'] => [
            { agentId: 'pi', modelId: 'groq/llama-3.1-8b-instant', label: 'llama-3.1-8b-instant', available: true, vendor: 'groq', providerLabel: 'Groq' },
            { agentId: 'pi', modelId: 'nvidia/llama-3.1-70b', label: 'llama-3.1-70b', available: true, vendor: 'nvidia', providerLabel: 'NVIDIA' },
        ];
        const piState = (overrides: Partial<QaapPickerState> = {}): QaapPickerState => state({
            harnesses: [{ id: 'pi', label: 'Pi' }],
            models: piModels(),
            railSelection: 'pi',
            currentAgentId: 'pi',
            currentModelId: undefined,
            ...overrides,
        });
        const providerTexts = (): string[] => Array.from(host.querySelectorAll('.qaap-model-picker-row-provider'))
            .map(element => element.textContent ?? '');

        it('names the provider on each Pi row when the Pi models come from more than one provider', () => {
            renderQaapComposerModelPicker(host, props({ state: piState() }));
            expect(rows(host).map(row => row.querySelector('.qaap-model-picker-row-label')?.textContent)).to.deep.equal([
                'llama-3.1-8b-instant',
                'llama-3.1-70b',
            ]);
            expect(providerTexts()).to.deep.equal(['Groq', 'NVIDIA']);
        });

        it('names no provider when every Pi model comes from one provider', () => {
            const oneProvider = piModels().slice(0, 1);
            renderQaapComposerModelPicker(host, props({ state: piState({ models: oneProvider }) }));
            expect(providerTexts()).to.deep.equal([]);
        });

        it('never names a provider on the rows of another harness', () => {
            renderQaapComposerModelPicker(host, props({
                state: state({
                    models: [
                        ...piModels(),
                        { agentId: 'claude', modelId: 'opus-4-6', label: 'Opus 4.6', available: true, providerLabel: 'Groq' },
                    ],
                    railSelection: 'claude',
                }),
            }));
            expect(providerTexts()).to.deep.equal([]);
        });

        it('keeps search working on the provider name: "groq" matches the Groq rows', () => {
            renderQaapComposerModelPicker(host, props({ state: piState({ query: 'groq' }) }));
            expect(rows(host).map(row => row.dataset.modelId)).to.deep.equal(['groq/llama-3.1-8b-instant']);
        });
    });

    it('shows the favorites rail with only starred models', () => {
        const favorites = [QaapComposerModelPickerModel.favoriteKey('claude', 'sonnet-4-6')];
        renderQaapComposerModelPicker(host, props({ state: state({ railSelection: 'favorites', favorites }) }));
        expect(rows(host).map(row => row.dataset.modelId)).to.deep.equal(['sonnet-4-6']);
    });

    it('hides the effort menu when the harness takes no effort', () => {
        renderQaapComposerModelPicker(host, props({ effort: { current: undefined } }));
        expect(host.querySelector('.qaap-model-picker-effort')).to.equal(null);
    });

    it('lists the effort levels in a footer menu and marks the current one', () => {
        renderQaapComposerModelPicker(host, props());
        const trigger = host.querySelector<HTMLButtonElement>('.qaap-model-picker-effort');
        expect(trigger?.textContent).to.contain('High');
        const items = Array.from(host.querySelectorAll<HTMLButtonElement>('.qaap-model-picker-effort-wrap .qaap-model-picker-access-option'));
        expect(items.map(item => item.textContent)).to.deep.equal(['Low', 'Medium', 'High']);
        expect(items.filter(item => item.getAttribute('aria-checked') === 'true')).to.have.length(1);
    });

    it('picks an effort level from the footer menu', () => {
        const picked: string[] = [];
        renderQaapComposerModelPicker(host, props({ onSelectEffort: level => picked.push(level) }));
        host.querySelector<HTMLButtonElement>('.qaap-model-picker-effort')?.click();
        const low = Array.from(host.querySelectorAll<HTMLButtonElement>('.qaap-model-picker-effort-wrap .qaap-model-picker-access-option'))
            .find(item => item.textContent === 'Low');
        low?.click();
        expect(picked).to.deep.equal(['low']);
    });

    it('shows no access note under any approval', () => {
        renderQaapComposerModelPicker(host, props({ approval: { current: 'request-approval' } }));
        expect(host.querySelector('.qaap-model-picker-access-note')).to.equal(null);
    });

    it('places the access control on the right of the footer', () => {
        renderQaapComposerModelPicker(host, props());
        expect(host.querySelector('.qaap-model-picker-footer-right .qaap-model-picker-access')).to.not.equal(null);
        expect(host.querySelector('.qaap-model-picker-footer-left .qaap-model-picker-effort')).to.not.equal(null);
    });

    it('closes once on Escape', () => {
        let closed = 0;
        renderQaapComposerModelPicker(host, props({ onClose: () => { closed++; } }));
        host.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(closed).to.equal(1);
    });

    it('scrolls a long harness rail: the end fade shows first, the start fade after scrolling, and the selection comes into view', async () => {
        const harnesses = Array.from({ length: 12 }, (_, index) => ({ id: `agent-${index}`, label: `Agent ${index}` }));
        const scrollTopDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTop');
        const scrollHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
        const clientHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
        const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
        const revealed: string[] = [];
        Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
            configurable: true,
            get(this: HTMLElement) { return (this as unknown as { fakeTop?: number }).fakeTop ?? 0; },
            set(this: HTMLElement, value: number) { (this as unknown as { fakeTop?: number }).fakeTop = value; },
        });
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
            configurable: true,
            get(this: HTMLElement) { return this.classList.contains('qaap-model-picker-rail') ? 600 : 0; },
        });
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
            configurable: true,
            get(this: HTMLElement) { return this.classList.contains('qaap-model-picker-rail') ? 200 : 0; },
        });
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
            configurable: true,
            value(this: HTMLElement) { revealed.push(this.title); },
        });
        try {
            renderQaapComposerModelPicker(host, props({
                state: state({ harnesses, railSelection: 'agent-9', currentAgentId: 'agent-9' }),
            }));
            const rail = host.querySelector<HTMLElement>('.qaap-model-picker-rail')!;
            // The shared edge-fade helper syncs on the next frame.
            await nextFrame();
            expect(rail.classList.contains('qaap-mod-scroll-fade-bottom')).to.equal(true);
            expect(rail.classList.contains('qaap-mod-scroll-fade-top')).to.equal(false);
            expect(revealed).to.deep.equal(['Agent 9']);

            rail.scrollTop = 200;
            rail.dispatchEvent(new window.Event('scroll'));
            await nextFrame();
            expect(rail.classList.contains('qaap-mod-scroll-fade-top')).to.equal(true);
            expect(rail.classList.contains('qaap-mod-scroll-fade-bottom')).to.equal(true);
            expect(revealed).to.deep.equal(['Agent 9']);
        } finally {
            restoreDescriptor('scrollTop', scrollTopDescriptor);
            restoreDescriptor('scrollHeight', scrollHeightDescriptor);
            restoreDescriptor('clientHeight', clientHeightDescriptor);
            restoreDescriptor('scrollIntoView', scrollIntoViewDescriptor);
        }

        function restoreDescriptor(name: string, descriptor: PropertyDescriptor | undefined): void {
            if (descriptor) {
                Object.defineProperty(HTMLElement.prototype, name, descriptor);
            } else {
                delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
            }
        }
    });

    it('keeps the search field focused and its text while typing several characters', () => {
        let query = '';
        const paint = (): void => {
            renderQaapComposerModelPicker(host, props({
                state: state({ query }),
                onQuery: value => { query = value; paint(); },
            }));
        };
        paint();
        const input = host.querySelector<HTMLInputElement>('.qaap-model-picker-search input')!;
        input.focus();
        for (const character of 'opu') {
            input.value += character;
            input.dispatchEvent(new window.Event('input'));
        }
        expect(document.activeElement).to.equal(host.querySelector('.qaap-model-picker-search input'));
        expect(host.querySelector<HTMLInputElement>('.qaap-model-picker-search input')!.value).to.equal('opu');
        expect(rows(host).map(row => row.dataset.modelId)).to.deep.equal(['opus-4-6']);
    });

    it('sends a character typed on a focused row to the search field', () => {
        let query = '';
        const paint = (): void => {
            renderQaapComposerModelPicker(host, props({
                state: state({ query }),
                onQuery: value => { query = value; paint(); },
            }));
        };
        paint();
        const first = rows(host)[0];
        first.focus();
        first.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'o', bubbles: true, cancelable: true }));
        expect(query).to.equal('o');
        expect(document.activeElement).to.equal(host.querySelector('.qaap-model-picker-search input'));
    });

    it('sends a character typed outside the picker to the search field on desktop', () => {
        let query = '';
        const paint = (): void => {
            renderQaapComposerModelPicker(host, props({
                state: state({ query }),
                onQuery: value => { query = value; paint(); },
            }));
        };
        paint();
        // Simulate outside button having focus when user types
        const outsideButton = document.createElement('button');
        document.body.append(outsideButton);
        outsideButton.focus();
        document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'c', bubbles: true, cancelable: true }));
        expect(query).to.equal('c');
        expect(document.activeElement).to.equal(host.querySelector('.qaap-model-picker-search input'));
        outsideButton.remove();
    });

    it('shows a loading line, not "No models match.", while the selected harness list is still loading', () => {
        renderQaapComposerModelPicker(host, props({ state: state({ models: [], loading: true }) }));
        const empty = host.querySelector<HTMLElement>('.qaap-model-picker-empty');
        expect(empty?.textContent).to.equal('Loading models…');
        expect(empty?.getAttribute('role')).to.equal('status');
        expect(host.querySelector('.qaap-model-picker-rows')?.getAttribute('aria-busy')).to.equal('true');
        expect(host.textContent).to.not.contain('No models match.');
    });

    it('shows "No models match." once the list has loaded and the filter leaves nothing', () => {
        renderQaapComposerModelPicker(host, props({ state: state({ models: [], loading: false }) }));
        expect(host.querySelector('.qaap-model-picker-empty')?.textContent).to.equal('No models match.');
        expect(host.querySelector('.qaap-model-picker-rows')?.hasAttribute('aria-busy')).to.be.false;
    });

    it('keeps "No models match." when a loaded list is filtered down to nothing', () => {
        renderQaapComposerModelPicker(host, props({ state: state({ query: 'zzz', loading: false }) }));
        expect(host.querySelector('.qaap-model-picker-empty')?.textContent).to.equal('No models match.');
    });

    it('shows the rows, not the loading line, when models are already listed', () => {
        renderQaapComposerModelPicker(host, props({ state: state({ loading: true }) }));
        expect(host.querySelector('.qaap-model-picker-empty')).to.be.null;
        expect(rows(host).length).to.be.greaterThan(0);
    });

    describe('harness connection', () => {

        it('marks a disconnected harness on the rail with a plug, a sign-in title and an aria-label', () => {
            renderQaapComposerModelPicker(host, props({ harnessConnection: { claude: 'disconnected', codex: 'connected' } }));
            const claude = host.querySelector<HTMLButtonElement>('.qaap-model-picker-rail-item.is-disconnected');
            expect(claude?.title).to.equal('Claude is not connected — sign in to use it');
            expect(claude?.getAttribute('aria-label'), 'the accessible name stays the harness label').to.equal('Claude');
            expect(claude?.getAttribute('aria-description')).to.equal('Claude is not connected — sign in to use it');
            expect(claude?.querySelector('.codicon-plug')).to.not.equal(null);
            // The connected harness keeps its plain label and no marker.
            const codex = Array.from(host.querySelectorAll<HTMLButtonElement>('.qaap-model-picker-rail-item'))
                .find(item => item.title === 'Codex');
            expect(codex).to.not.equal(undefined);
            expect(codex?.classList.contains('is-disconnected')).to.equal(false);
            expect(codex?.querySelector('.codicon-plug')).to.equal(null);
        });

        it('adds a "Sign in" hint only to rows that open the sign-in, never to runnable ones', () => {
            const selected: string[] = [];
            const signedIn: string[] = [];
            const models = [
                { agentId: 'claude', modelId: 'opus-4-6', label: 'Opus 4.6', available: false, unavailableReason: 'not-connected', signInRequired: true },
                { agentId: 'claude', modelId: 'free-one', label: 'Free One', available: true, tier: 'free' as const },
            ];
            renderQaapComposerModelPicker(host, props({
                state: state({ railSelection: 'claude', models, currentAgentId: 'codex', currentModelId: 'gpt-5' }),
                harnessConnection: { claude: 'disconnected' },
                onSelectModel: (_agent, model) => selected.push(model),
                onSignIn: (agentId, modelId) => signedIn.push(`${agentId}:${modelId}`),
            }));
            const locked = rows(host).find(row => row.dataset.modelId === 'opus-4-6');
            const free = rows(host).find(row => row.dataset.modelId === 'free-one');
            expect(locked?.querySelector('.qaap-model-picker-row-signin')?.textContent).to.equal('Sign in');
            expect(free?.querySelector('.qaap-model-picker-row-signin')).to.equal(null);
            locked?.click();
            free?.click();
            expect(signedIn).to.deep.equal(['claude:opus-4-6']);
            expect(selected).to.deep.equal(['free-one']);
        });

        it('marks an uninstalled harness on the rail with an install marker and adds "Install" to every row including Free', () => {
            const models = [
                { agentId: 'opencode', modelId: 'opencode/big-pickle', label: 'Big Pickle', available: true, tier: 'free' as const },
                { agentId: 'opencode', modelId: 'opencode/pro-1', label: 'Pro One', available: false, unavailableReason: 'not-connected', signInRequired: true, tier: 'pro' as const },
            ];
            renderQaapComposerModelPicker(host, props({
                state: state({
                    harnesses: [{ id: 'claude', label: 'Claude' }, { id: 'opencode', label: 'OpenCode' }],
                    railSelection: 'opencode',
                    models,
                    currentAgentId: 'claude',
                    currentModelId: 'opus-4-6',
                }),
                harnessConnection: { claude: 'connected', opencode: 'not-installed' },
                onSignIn: () => undefined,
            }));
            const opencode = host.querySelector<HTMLButtonElement>('.qaap-model-picker-rail-item.is-not-installed');
            expect(opencode?.title).to.equal('OpenCode is not installed — install it to use it');
            expect(opencode?.getAttribute('aria-label'), 'the accessible name stays the harness label').to.equal('OpenCode');
            expect(opencode?.getAttribute('aria-description')).to.equal('OpenCode is not installed — install it to use it');
            expect(opencode?.querySelector('.codicon-cloud-download')).to.not.equal(null);
            expect(opencode?.classList.contains('is-disconnected')).to.equal(false);

            const free = rows(host).find(row => row.dataset.modelId === 'opencode/big-pickle');
            const pro = rows(host).find(row => row.dataset.modelId === 'opencode/pro-1');
            expect(free?.querySelector('.qaap-model-picker-row-install')?.textContent).to.equal('Install');
            expect(pro?.querySelector('.qaap-model-picker-row-install')?.textContent).to.equal('Install');
            // Only one hint per row (Install, not Install + Sign in).
            expect(pro?.querySelectorAll('.qaap-model-picker-row-signin')).to.have.length(1);
        });

        it('shows nothing new for an unknown or absent connection state', () => {
            renderQaapComposerModelPicker(host, props({ harnessConnection: { claude: 'unknown' } }));
            expect(host.querySelector('.is-disconnected')).to.equal(null);
            expect(host.querySelector('.is-not-installed')).to.equal(null);
            expect(host.querySelector('.codicon-plug')).to.equal(null);
            expect(host.querySelector('.codicon-cloud-download')).to.equal(null);
            expect(host.querySelector('.qaap-model-picker-row-signin')).to.equal(null);
            renderQaapComposerModelPicker(host, props());
            expect(host.querySelector('.qaap-model-picker-row-signin')).to.equal(null);
        });

    });
});
