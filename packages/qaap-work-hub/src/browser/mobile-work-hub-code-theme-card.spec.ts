// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

describe('MobileWorkHubCodeThemeCard', () => {
    let disableJSDOM: (() => void) | undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let MobileWorkHubCodeThemeCard: any;

    before(async () => {
        disableJSDOM = enableJSDOM();
        ({ MobileWorkHubCodeThemeCard } = await import('./mobile-work-hub-code-theme-card.js'));
    });

    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    function createService(failWith?: Error): { service: any, setCalls: Array<[string, string]> } { // eslint-disable-line @typescript-eslint/no-explicit-any
        const setCalls: Array<[string, string]> = [];
        const selected: Record<string, string> = { light: 'paper', dark: 'default' };
        const themes: Record<string, Array<{ id: string, label: string }>> = {
            light: [{ id: 'default', label: 'Default' }, { id: 'paper', label: 'Paper' }, { id: 'snow', label: 'Snow' }],
            dark: [{ id: 'default', label: 'Default' }, { id: 'night', label: 'Night' }]
        };
        const colors: Record<string, string> = { default: '#ffffff', paper: '#fefefe', snow: '#f0f8ff', night: '#101010' };
        const service = {
            getSelectedThemeId: (slot: string) => selected[slot],
            getAvailableThemes: (slot: string) => themes[slot],
            getPreviewProperties: (slot: string, id: string) => ({
                '--qaap-code-preview-background': slot === 'dark' && id === 'default' ? '#1e1e1e' : colors[id],
                '--qaap-code-theme-keyword': id === 'snow' ? '#00f' : '#f0f'
            }),
            setSelectedThemeId: async (id: string, slot: string) => { if (failWith) { throw failWith; } selected[slot] = id; setCalls.push([slot, id]); }
        };
        return { service, setCalls };
    }

    function build(service: unknown): HTMLElement {
        const card = new MobileWorkHubCodeThemeCard(service).createCard((className: string) => {
            const element = document.createElement('div');
            element.className = className;
            return element;
        });
        document.body.append(card);
        return card;
    }

    afterEach(() => document.body.replaceChildren());

    it('is hidden without a service', () => {
        expect(new MobileWorkHubCodeThemeCard(undefined).createCard(() => document.createElement('div'))).to.equal(undefined);
    });

    it('renders a light and a dark select with their own lists and selection', () => {
        const { service } = createService();
        const card = build(service);
        const selects = card.querySelectorAll('select');
        expect(selects).to.have.length(2);
        const [light, dark] = Array.from(selects);
        expect(Array.from(light.options).map(option => option.value)).to.deep.equal(['default', 'paper', 'snow']);
        expect(light.value).to.equal('paper');
        expect(Array.from(dark.options).map(option => option.value)).to.deep.equal(['default', 'night']);
        expect(dark.value).to.equal('default');
    });

    it('scopes per-theme custom properties to each preview element, not to the body', () => {
        const { service } = createService();
        const card = build(service);
        const [light, dark] = Array.from(card.querySelectorAll<HTMLElement>('.qaap-code-theme-preview'));
        expect(light.style.getPropertyValue('--qaap-code-preview-background')).to.equal('#fefefe');
        expect(dark.style.getPropertyValue('--qaap-code-preview-background')).to.equal('#1e1e1e');
        expect(document.body.style.getPropertyValue('--qaap-code-preview-background')).to.equal('');
        expect(light.querySelectorAll('.theia-mod-removed')).to.have.length(1);
        expect(light.querySelectorAll('.theia-mod-added')).to.have.length(1);
        expect(light.querySelectorAll('.theia-mobile-work-hub-settings-code-theme-number')).to.have.length(4);
    });

    it('changing a select writes the matching slot and re-renders only that preview', () => {
        const { service, setCalls } = createService();
        const card = build(service);
        const [lightSelect, darkSelect] = Array.from(card.querySelectorAll('select'));
        const [lightPreview, darkPreview] = Array.from(card.querySelectorAll<HTMLElement>('.qaap-code-theme-preview'));
        lightSelect.value = 'snow';
        lightSelect.dispatchEvent(new window.Event('change'));
        expect(setCalls).to.deep.equal([['light', 'snow']]);
        expect(lightPreview.style.getPropertyValue('--qaap-code-preview-background')).to.equal('#f0f8ff');
        expect(lightPreview.style.getPropertyValue('--qaap-code-theme-keyword')).to.equal('#00f');
        expect(darkPreview.style.getPropertyValue('--qaap-code-preview-background')).to.equal('#1e1e1e');
        darkSelect.value = 'night';
        darkSelect.dispatchEvent(new window.Event('change'));
        expect(setCalls[1]).to.deep.equal(['dark', 'night']);
        expect(darkPreview.style.getPropertyValue('--qaap-code-preview-background')).to.equal('#101010');
        expect(lightPreview.style.getPropertyValue('--qaap-code-preview-background')).to.equal('#f0f8ff');
    });

    it('a failed save reverts the select and the preview and shows one error line', async () => {
        const { service } = createService(new Error('Unable to write to User Settings.'));
        const card = build(service);
        const lightSelect = card.querySelector('select')!;
        const lightPreview = card.querySelector<HTMLElement>('.qaap-code-theme-preview')!;
        const error = card.querySelector<HTMLElement>('.theia-mobile-work-hub-settings-code-theme-error')!;
        expect(error.hidden).to.equal(true);
        lightSelect.value = 'snow';
        lightSelect.dispatchEvent(new window.Event('change'));
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(lightSelect.value).to.equal('paper');
        expect(lightPreview.style.getPropertyValue('--qaap-code-preview-background')).to.equal('#fefefe');
        expect(error.hidden).to.equal(false);
        expect(error.textContent).to.equal('Could not save the code theme: Unable to write to User Settings.');
    });
});
