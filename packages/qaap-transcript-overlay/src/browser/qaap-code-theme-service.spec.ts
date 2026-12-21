// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { QAAP_CODE_THEME_DEFAULT, QaapCodeThemeResolver } from '../common/qaap-code-theme-resolver';

describe('QaapCodeThemeService', () => {
    let disableJSDOM: (() => void) | undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let QaapCodeThemeService: any;

    before(async function (): Promise<void> {
        // The first import pulls in Monaco's theme registry; cold module loading takes over 2 s on the Windows CI runners.
        this.timeout(30_000);
        disableJSDOM = enableJSDOM();
        ({ QaapCodeThemeService } = await import('./qaap-code-theme-service'));
    });

    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    function createService(selected: string, registeredThemeSettings: Record<string, unknown[]> = {}): { service: any, registerCalls: unknown[] } { // eslint-disable-line @typescript-eslint/no-explicit-any
        const registerCalls: unknown[] = [];
        const service = new QaapCodeThemeService();
        service.resolver = new QaapCodeThemeResolver();
        service.preferences = { get: () => selected };
        service.themeService = {
            getThemes: () => Object.keys(registeredThemeSettings).map(id => ({ id, label: id, editorTheme: id })),
            getCurrentTheme: () => ({ id: 'dark', editorTheme: 'dark-theia' })
        };
        service.monacoThemeRegistry = {
            getThemeData: (name: string) => name === 'dark-theia'
                ? { base: 'vs-dark', colors: { 'editor.background': '#1e1e1e' }, settings: [] }
                : { settings: registeredThemeSettings[name] },
            register: (...args: unknown[]) => { registerCalls.push(args); }
        };
        return { service, registerCalls };
    }

    it('Default changes nothing: no token colors, no derived Monaco theme, no body class', () => {
        const { service, registerCalls } = createService(QAAP_CODE_THEME_DEFAULT, {
            mono: [{ scope: 'keyword', settings: { foreground: '#f92672' } }]
        });
        expect(service.getActiveTokenColors()).to.equal(undefined);
        expect(service.prepareMonacoTheme()).to.equal(undefined);
        service.apply();
        expect(document.body.classList.contains('qaap-code-theme-custom')).to.equal(false);
        expect(document.body.style.getPropertyValue('--qaap-code-theme-keyword')).to.equal('');
        expect(registerCalls).to.have.length(0);
    });

    it('lists Default first, then registered themes that carry token rules', () => {
        const { service } = createService(QAAP_CODE_THEME_DEFAULT, {
            mono: [{ scope: 'keyword', settings: { foreground: '#f92672' } }],
            empty: []
        });
        expect(service.getAvailableThemes().map((theme: { id: string }) => theme.id)).to.deep.equal([QAAP_CODE_THEME_DEFAULT, 'mono']);
    });

    it('a selected theme sets token custom properties and registers a derived Monaco theme', () => {
        const { service, registerCalls } = createService('mono', {
            mono: [{ scope: 'keyword', settings: { foreground: '#f92672' } }]
        });
        service.apply();
        expect(document.body.classList.contains('qaap-code-theme-custom')).to.equal(true);
        expect(document.body.style.getPropertyValue('--qaap-code-theme-keyword')).to.equal('#f92672');
        expect(service.prepareMonacoTheme()).to.equal('qaap-code-theme');
        expect(registerCalls).to.have.length(1);
        // Going back to Default removes everything it applied.
        service.preferences.get = () => QAAP_CODE_THEME_DEFAULT;
        service.apply();
        expect(document.body.classList.contains('qaap-code-theme-custom')).to.equal(false);
        expect(document.body.style.getPropertyValue('--qaap-code-theme-keyword')).to.equal('');
    });
});
