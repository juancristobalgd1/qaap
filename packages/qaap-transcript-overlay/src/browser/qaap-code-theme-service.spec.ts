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
        // The first import pulls in Monaco; on Windows runners that alone can exceed Mocha's 2 s default.
        this.timeout(60_000);
        disableJSDOM = enableJSDOM();
        ({ QaapCodeThemeService } = await import('./qaap-code-theme-service.js'));
    });

    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    interface FakeTheme { id: string, type: string, settings: unknown[], colors?: Record<string, string>, base?: string }

    const KEYWORD = [{ scope: 'keyword', settings: { foreground: '#f92672' } }];

    function createService(
        stored: { light?: string, dark?: string, legacy?: string },
        themes: FakeTheme[],
        currentType = 'dark'
    ): { service: any, registerCalls: unknown[], setCalls: unknown[][], fireThemeChange: () => void } { // eslint-disable-line @typescript-eslint/no-explicit-any
        const registerCalls: unknown[] = [];
        const setCalls: unknown[][] = [];
        const listeners: Array<() => void> = [];
        const values: Record<string, string | undefined> = {
            'qaap.codeTheme.light': stored.light,
            'qaap.codeTheme.dark': stored.dark,
            'qaap.appearance.codeTheme': stored.legacy
        };
        const service = new QaapCodeThemeService();
        service.resolver = new QaapCodeThemeResolver();
        service.preferences = {
            get: (name: string, fallback: string) => values[name] ?? fallback,
            inspect: (name: string) => ({ globalValue: values[name] }),
            set: async (...args: unknown[]) => { setCalls.push(args); },
            onPreferenceChanged: () => ({ dispose: () => undefined }),
            ready: new Promise<void>(() => undefined)
        };
        const all = [
            { id: 'light-default', type: 'light', settings: KEYWORD, colors: { 'editor.background': '#ffffff' } },
            { id: 'dark-default', type: 'dark', settings: KEYWORD, colors: { 'editor.background': '#1e1e1e' } },
            ...themes
        ];
        let current = all.find(theme => theme.type === currentType)!;
        service.themeService = {
            getThemes: () => all.map(theme => ({ id: theme.id, label: theme.id, type: theme.type, editorTheme: theme.id })),
            getCurrentTheme: () => ({ id: current.id, type: current.type, editorTheme: current.id }),
            onDidColorThemeChange: (listener: () => void) => { listeners.push(listener); return { dispose: () => undefined }; }
        };
        service.monacoThemeRegistry = {
            getThemeData: (name: string) => {
                const theme = all.find(candidate => candidate.id === name);
                return theme && { base: theme.base ?? (theme.type === 'light' || theme.type === 'hcLight' ? 'vs' : 'vs-dark'), colors: theme.colors ?? {}, settings: theme.settings };
            },
            register: (...args: unknown[]) => { registerCalls.push(args); }
        };
        return {
            service, registerCalls, setCalls,
            fireThemeChange: () => {
                const next = all.find(theme => theme.type === (current.type === 'dark' ? 'light' : 'dark'));
                current = next ?? current;
                listeners.forEach(listener => listener());
            }
        };
    }

    const MONO_LIGHT: FakeTheme = { id: 'mono-light', type: 'light', settings: KEYWORD };
    const MONO_DARK: FakeTheme = { id: 'mono-dark', type: 'dark', settings: KEYWORD };

    function resetBody(): void {
        document.body.classList.remove('qaap-code-theme-custom');
        document.body.style.removeProperty('--qaap-code-theme-keyword');
    }

    beforeEach(resetBody);

    it('Default changes nothing: no token colors, no derived Monaco theme, no body class', () => {
        const { service, registerCalls } = createService({}, [MONO_DARK]);
        expect(service.getActiveTokenColors()).to.equal(undefined);
        expect(service.prepareMonacoTheme()).to.equal(undefined);
        service.apply();
        expect(document.body.classList.contains('qaap-code-theme-custom')).to.equal(false);
        expect(document.body.style.getPropertyValue('--qaap-code-theme-keyword')).to.equal('');
        expect(registerCalls).to.have.length(0);
    });

    it('lists Default first, then only themes of the slot mode that carry token rules', () => {
        const { service } = createService({}, [MONO_LIGHT, MONO_DARK, { id: 'empty-dark', type: 'dark', settings: [] }, { id: 'hc-black', type: 'hc', settings: KEYWORD }]);
        const ids = (slot: string): string[] => service.getAvailableThemes(slot).map((theme: { id: string }) => theme.id);
        expect(ids('light')).to.deep.equal([QAAP_CODE_THEME_DEFAULT, 'light-default', 'mono-light']);
        expect(ids('dark')).to.deep.equal([QAAP_CODE_THEME_DEFAULT, 'dark-default', 'hc-black', 'mono-dark']);
    });

    it('classifies Light High Contrast (type hc, Monaco base hc-light) as light, not dark', () => {
        const hcLight: FakeTheme = { id: 'hc-light-vscode', type: 'hc', base: 'hc-light', settings: KEYWORD };
        const hcDark: FakeTheme = { id: 'hc-black-vscode', type: 'hc', base: 'hc-black', settings: KEYWORD };
        const { service } = createService({}, [hcLight, hcDark]);
        const ids = (slot: string): string[] => service.getAvailableThemes(slot).map((theme: { id: string }) => theme.id);
        expect(ids('light')).to.include('hc-light-vscode').and.not.include('hc-black-vscode');
        expect(ids('dark')).to.include('hc-black-vscode').and.not.include('hc-light-vscode');
        const current = createService({}, [hcLight], 'hc');
        expect(current.service.getCurrentSlot()).to.equal('light');
    });

    it('preview default foreground falls back to the scope-less rule when editor.foreground is missing', () => {
        const { service } = createService({}, [{ id: 'plain', type: 'light', settings: [{ settings: { foreground: '#222222' } }, ...KEYWORD] }]);
        expect(service.getPreviewProperties('light', 'plain')['--qaap-code-preview-foreground']).to.equal('#222222');
    });

    it('the effective code theme is the slot of the current workbench type', () => {
        const dark = createService({ light: 'mono-light', dark: 'mono-dark' }, [MONO_LIGHT, MONO_DARK], 'dark');
        expect(dark.service.getCurrentSlot()).to.equal('dark');
        expect(dark.service.getSelectedThemeId()).to.equal('mono-dark');
        const light = createService({ light: 'mono-light', dark: 'mono-dark' }, [MONO_LIGHT, MONO_DARK], 'light');
        expect(light.service.getCurrentSlot()).to.equal('light');
        expect(light.service.getSelectedThemeId()).to.equal('mono-light');
        const hcLight = createService({ light: 'mono-light', dark: 'mono-dark' }, [MONO_LIGHT, MONO_DARK, { id: 'hcl', type: 'hcLight', settings: KEYWORD }], 'hcLight');
        expect(hcLight.service.getCurrentSlot()).to.equal('light');
        const hc = createService({ light: 'mono-light', dark: 'mono-dark' }, [MONO_LIGHT, MONO_DARK, { id: 'hc', type: 'hc', settings: KEYWORD }], 'hc');
        expect(hc.service.getCurrentSlot()).to.equal('dark');
    });

    it('applies the active slot theme and re-applies when the workbench theme changes', () => {
        const { service, fireThemeChange } = createService({ light: 'mono-light' }, [{ id: 'mono-light', type: 'light', settings: [{ scope: 'keyword', settings: { foreground: '#111111' } }] }, MONO_DARK], 'dark');
        service.init();
        service.apply();
        // dark slot is Default: nothing applied
        expect(document.body.classList.contains('qaap-code-theme-custom')).to.equal(false);
        fireThemeChange();
        expect(service.getCurrentSlot()).to.equal('light');
        expect(document.body.classList.contains('qaap-code-theme-custom')).to.equal(true);
        expect(document.body.style.getPropertyValue('--qaap-code-theme-keyword')).to.equal('#111111');
        fireThemeChange();
        expect(document.body.classList.contains('qaap-code-theme-custom')).to.equal(false);
    });

    it('a selected theme sets token custom properties and registers a derived Monaco theme', () => {
        const { service, registerCalls } = createService({ dark: 'mono-dark' }, [MONO_DARK]);
        service.apply();
        expect(document.body.classList.contains('qaap-code-theme-custom')).to.equal(true);
        expect(document.body.style.getPropertyValue('--qaap-code-theme-keyword')).to.equal('#f92672');
        expect(service.prepareMonacoTheme()).to.equal('qaap-code-theme');
        expect(registerCalls).to.have.length(1);
    });

    it('migration: the legacy key is the fallback for the slot of its theme, an explicit slot value wins', () => {
        const legacyLight = createService({ legacy: 'mono-light' }, [MONO_LIGHT, MONO_DARK]);
        expect(legacyLight.service.getSelectedThemeId('light')).to.equal('mono-light');
        expect(legacyLight.service.getSelectedThemeId('dark')).to.equal(QAAP_CODE_THEME_DEFAULT);
        const legacyDark = createService({ legacy: 'mono-dark' }, [MONO_LIGHT, MONO_DARK]);
        expect(legacyDark.service.getSelectedThemeId('dark')).to.equal('mono-dark');
        expect(legacyDark.service.getSelectedThemeId('light')).to.equal(QAAP_CODE_THEME_DEFAULT);
        const explicit = createService({ dark: 'dark-default', legacy: 'mono-dark' }, [MONO_LIGHT, MONO_DARK]);
        expect(explicit.service.getSelectedThemeId('dark')).to.equal('dark-default');
        const explicitDefault = createService({ dark: QAAP_CODE_THEME_DEFAULT, legacy: 'mono-dark' }, [MONO_LIGHT, MONO_DARK]);
        expect(explicitDefault.service.getSelectedThemeId('dark')).to.equal(QAAP_CODE_THEME_DEFAULT);
    });

    it('writes only the per-slot keys', async () => {
        const { service, setCalls } = createService({ legacy: 'mono-dark' }, [MONO_DARK]);
        await service.setSelectedThemeId('mono-light', 'light');
        await service.setSelectedThemeId('mono-dark', 'dark');
        expect(setCalls.map(call => call[0])).to.deep.equal(['qaap.codeTheme.light', 'qaap.codeTheme.dark']);
    });

    it('previews use the selected theme colors regardless of the workbench theme', () => {
        const { service } = createService({}, [{ id: 'paper', type: 'light', settings: [{ scope: 'keyword', settings: { foreground: '#0000ff' } }], colors: { 'editor.background': '#fefefe' } }], 'dark');
        const preview = service.getPreviewProperties('light', 'paper');
        expect(preview['--qaap-code-preview-background']).to.equal('#fefefe');
        expect(preview['--qaap-code-theme-keyword']).to.equal('#0000ff');
        // Default of the light slot while the workbench is dark: Theia's built-in light theme, not the dark workbench.
        service.monacoThemeRegistry.getThemeData = (name: string) => name === 'light-theia'
            ? { colors: { 'editor.background': '#fafafa' }, settings: KEYWORD } : undefined;
        expect(service.getPreviewProperties('light', QAAP_CODE_THEME_DEFAULT)['--qaap-code-preview-background']).to.equal('#fafafa');
        expect(document.body.style.getPropertyValue('--qaap-code-preview-background')).to.equal('');
    });

    it('a legacy-only plugin theme registered after some retries is applied to its slot', () => {
        const { service } = createService({ legacy: 'late-dark' }, [], 'dark');
        const timers: Array<() => void> = [];
        const realSetTimeout = global.setTimeout;
        (global as any).setTimeout = (fn: () => void) => { timers.push(fn); return 1; }; // eslint-disable-line @typescript-eslint/no-explicit-any
        try {
            service.apply();
            expect(timers).to.have.length(1);
            expect(document.body.classList.contains('qaap-code-theme-custom')).to.equal(false);
            // Still unregistered: another retry is scheduled.
            timers.shift()!();
            expect(timers).to.have.length(1);
            // The plugin theme registers; the next retry resolves it into the dark slot.
            const base = service.themeService.getThemes;
            service.themeService.getThemes = () => [...base(), { id: 'late-dark', label: 'late', type: 'dark', editorTheme: 'late-dark' }];
            const baseData = service.monacoThemeRegistry.getThemeData;
            service.monacoThemeRegistry.getThemeData = (name: string) => name === 'late-dark'
                ? { base: 'vs-dark', colors: {}, settings: [{ scope: 'keyword', settings: { foreground: '#abcdef' } }] } : baseData(name);
            timers.shift()!();
            expect(document.body.classList.contains('qaap-code-theme-custom')).to.equal(true);
            expect(document.body.style.getPropertyValue('--qaap-code-theme-keyword')).to.equal('#abcdef');
        } finally {
            global.setTimeout = realSetTimeout;
        }
    });
});
