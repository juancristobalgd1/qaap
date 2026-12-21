// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { PreferenceContribution, PreferenceSchema, PreferenceScope, PreferenceService } from '@theia/core/lib/common/preferences';
import { Theme, getThemeMode } from '@theia/core/lib/common/theme';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { MonacoThemeRegistry } from '@theia/monaco/lib/browser/textmate/monaco-theme-registry';
import {
    QAAP_CODE_THEME_DARK_PREFERENCE,
    QAAP_CODE_THEME_DEFAULT,
    QAAP_CODE_THEME_LIGHT_PREFERENCE,
    QAAP_CODE_THEME_PREFERENCE,
    QaapCodeThemeResolver,
    QaapCodeThemeSlot,
    QaapCodeThemeTokenColors,
    QaapCodeThemeTokenSetting
} from '../common/qaap-code-theme-resolver';

/** A selectable code theme: `default` or the id of a color theme registered in the `ThemeService`. */
export interface QaapCodeThemeOption {
    readonly id: string;
    readonly label: string;
}

@injectable()
export class QaapCodeThemePreferenceContribution implements PreferenceContribution {
    readonly schema: PreferenceSchema = {
        properties: {
            [QAAP_CODE_THEME_LIGHT_PREFERENCE]: {
                type: 'string',
                default: QAAP_CODE_THEME_DEFAULT,
                description: nls.localize(
                    'qaap/preferences/codeThemeLight',
                    'Color theme used for syntax highlighting while a light workbench theme is active. "default" follows the current color theme.'
                ),
            },
            [QAAP_CODE_THEME_DARK_PREFERENCE]: {
                type: 'string',
                default: QAAP_CODE_THEME_DEFAULT,
                description: nls.localize(
                    'qaap/preferences/codeThemeDark',
                    'Color theme used for syntax highlighting while a dark workbench theme is active. "default" follows the current color theme.'
                ),
            },
            [QAAP_CODE_THEME_PREFERENCE]: {
                type: 'string',
                default: QAAP_CODE_THEME_DEFAULT,
                description: nls.localize(
                    'qaap/preferences/codeTheme',
                    'Deprecated: use the light and dark code theme settings. Still read as a fallback for the mode that matches the theme.'
                ),
            },
        },
    };
}

/**
 * Resolves the "Code theme" settings: one theme for light workbench themes and one for dark ones. The effective code
 * theme is the slot matching the current workbench theme. With `default` nothing is touched. With another registered
 * color theme:
 *  - the transcript highlighter's token classes are recolored through `--qaap-code-theme-*` custom properties
 *    on `<body>` (set at runtime because the colors come from theme data, not from the stylesheet), and
 *  - a derived Monaco theme (workbench colors + the code theme's token rules) is produced for the editors;
 *    `QaapMonacoTextmateService` applies it.
 *
 * Theme data: Theia registers a color theme in the `ThemeService` and its token data in the `MonacoThemeRegistry` in
 * the same step (`MonacoThemingService.registerParsedTheme`, or `setTheme` when restored from IndexedDB), so a theme
 * that is listed always has data even if it was never activated. A theme without token data is not listed.
 */
@injectable()
export class QaapCodeThemeService {

    /** `<body>` class present while a non-default code theme is active; gates the override rules in `qaap-code-theme.css`. */
    static readonly ACTIVE_BODY_CLASS = 'qaap-code-theme-custom';
    /** Name of the derived Monaco theme (valid CSS identifier: Monaco adds it as a class). */
    static readonly DERIVED_MONACO_THEME = 'qaap-code-theme';
    protected static readonly MAX_RESOLVE_RETRIES = 20;
    protected static readonly RESOLVE_RETRY_MS = 1500;

    @inject(PreferenceService) protected readonly preferences: PreferenceService;
    @inject(ThemeService) protected readonly themeService: ThemeService;
    @inject(MonacoThemeRegistry) protected readonly monacoThemeRegistry: MonacoThemeRegistry;
    @inject(QaapCodeThemeResolver) protected readonly resolver: QaapCodeThemeResolver;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    /** Fires when the effective code theme changes (selection, workbench mode, or a selected plugin theme becoming available). */
    readonly onDidChange: Event<void> = this.onDidChangeEmitter.event;

    protected appliedProperties: string[] = [];
    protected resolveRetries = 0;
    protected retryTimer: ReturnType<typeof setTimeout> | undefined;

    @postConstruct()
    protected init(): void {
        this.preferences.onPreferenceChanged(event => {
            if (this.isCodeThemePreference(event.preferenceName)) {
                this.resolveRetries = 0;
                this.apply();
            }
        });
        this.themeService.onDidColorThemeChange?.(() => {
            this.resolveRetries = 0;
            this.apply();
        });
        this.preferences.ready.then(() => this.apply(), () => undefined);
    }

    /** Slot of the current workbench theme: light and high-contrast light use the light slot, dark and high-contrast the dark one. */
    getCurrentSlot(): QaapCodeThemeSlot {
        return this.modeOf(this.themeService.getCurrentTheme());
    }

    /**
     * Light or dark mode of a theme. Theia's `stateToTheme` maps every Monaco base other than `vs` / `vs-dark` to type
     * `hc`, so VS Code's "Light High Contrast" (`hc-light`) arrives as `hc`; the Monaco base of its token data tells
     * the truth, with the declared type as the fallback.
     */
    protected modeOf(theme: Theme): QaapCodeThemeSlot {
        const base = theme.editorTheme ? this.monacoThemeRegistry.getThemeData(theme.editorTheme)?.base : undefined;
        if (base === 'vs' || base === 'hc-light') {
            return 'light';
        }
        if (base === 'vs-dark' || base === 'hc-black') {
            return 'dark';
        }
        return getThemeMode(theme.type);
    }

    /** `default` plus every color theme of the slot's mode that is registered right now and carries token rules. */
    getAvailableThemes(slot: QaapCodeThemeSlot = this.getCurrentSlot()): QaapCodeThemeOption[] {
        const options = this.themeService.getThemes()
            .filter(theme => this.modeOf(theme) === slot && this.getTokenSettings(theme.id).length > 0)
            .map(theme => ({ id: theme.id, label: theme.label }))
            .sort((a, b) => a.label.localeCompare(b.label));
        return [{ id: QAAP_CODE_THEME_DEFAULT, label: nls.localize('qaap/codeTheme/default', 'Default') }, ...options];
    }

    /**
     * Selected theme id of a slot (default: the current one). An explicitly stored value of the slot wins; otherwise
     * the legacy single-slot preference applies when it names a theme of this slot's mode.
     */
    getSelectedThemeId(slot: QaapCodeThemeSlot = this.getCurrentSlot()): string {
        const name = this.preferenceName(slot);
        const stored = this.preferences.get<string>(name, QAAP_CODE_THEME_DEFAULT) || QAAP_CODE_THEME_DEFAULT;
        if (this.isExplicitlySet(name)) {
            return stored;
        }
        const legacy = this.preferences.get<string>(QAAP_CODE_THEME_PREFERENCE, QAAP_CODE_THEME_DEFAULT) || QAAP_CODE_THEME_DEFAULT;
        if (legacy !== QAAP_CODE_THEME_DEFAULT && this.findTheme(legacy) && this.slotOfTheme(legacy) === slot) {
            return legacy;
        }
        return stored;
    }

    /** Stores the selection for a slot (default: the current one). Only the per-slot keys are written. */
    async setSelectedThemeId(id: string, slot: QaapCodeThemeSlot = this.getCurrentSlot()): Promise<void> {
        await this.preferences.set(this.preferenceName(slot), id, PreferenceScope.User);
    }

    /** Token colors of the active code theme, or `undefined` for `default` / an unavailable theme. */
    getActiveTokenColors(): QaapCodeThemeTokenColors | undefined {
        const id = this.getSelectedThemeId();
        if (id === QAAP_CODE_THEME_DEFAULT) {
            return undefined;
        }
        const settings = this.getTokenSettings(id);
        if (!settings.length) {
            return undefined;
        }
        const colors = this.resolver.resolveTokenColors(settings);
        return Object.keys(colors).length ? colors : undefined;
    }

    /**
     * Custom properties that paint a preview with the colors of `themeId` (default: the slot's selection), whatever
     * the current workbench theme is. `default` previews the current workbench theme when it matches the slot's mode,
     * otherwise Theia's built-in light/dark theme. Set them on the preview element, never on `<body>`.
     */
    getPreviewProperties(slot: QaapCodeThemeSlot, themeId: string = this.getSelectedThemeId(slot)): Record<string, string> {
        const data = this.getPreviewThemeData(slot, themeId);
        const colors = this.resolver.resolveTokenColors(this.tokenSettingsOf(data));
        // A theme without `editor.foreground` still declares its default text color in the scope-less first rule.
        const defaultForeground = data?.settings?.find(setting => setting.scope === undefined)?.settings?.foreground;
        const workbench = { ...(defaultForeground ? { 'editor.foreground': defaultForeground } : {}), ...(data?.colors ?? {}) };
        return this.resolver.toPreviewProperties(colors, workbench, slot);
    }

    /**
     * Registers (or refreshes) the derived Monaco theme and returns its name; `undefined` for `default`.
     * Base = the current workbench theme (colors, base type); token rules = the selected code theme's.
     */
    prepareMonacoTheme(): string | undefined {
        const id = this.getSelectedThemeId();
        if (id === QAAP_CODE_THEME_DEFAULT) {
            return undefined;
        }
        const tokenColors = this.getTokenSettings(id);
        const workbench = this.monacoThemeRegistry.getThemeData(
            this.themeService.getCurrentTheme().editorTheme || MonacoThemeRegistry.DARK_DEFAULT_THEME
        );
        if (!tokenColors.length || !workbench) {
            return undefined;
        }
        this.monacoThemeRegistry.register(
            { colors: { ...workbench.colors }, tokenColors: tokenColors.map(setting => ({ scope: setting.scope, settings: { ...setting.settings } })) },
            undefined,
            QaapCodeThemeService.DERIVED_MONACO_THEME,
            workbench.base
        );
        return QaapCodeThemeService.DERIVED_MONACO_THEME;
    }

    protected preferenceName(slot: QaapCodeThemeSlot): string {
        return slot === 'light' ? QAAP_CODE_THEME_LIGHT_PREFERENCE : QAAP_CODE_THEME_DARK_PREFERENCE;
    }

    protected isCodeThemePreference(name: string): boolean {
        return name === QAAP_CODE_THEME_LIGHT_PREFERENCE || name === QAAP_CODE_THEME_DARK_PREFERENCE || name === QAAP_CODE_THEME_PREFERENCE;
    }

    protected isExplicitlySet(name: string): boolean {
        const inspection = this.preferences.inspect?.<string>(name);
        return !!inspection && (inspection.globalValue !== undefined || inspection.workspaceValue !== undefined || inspection.workspaceFolderValue !== undefined);
    }

    protected findTheme(themeId: string): Theme | undefined {
        return this.themeService.getThemes().find(candidate => candidate.id === themeId);
    }

    protected slotOfTheme(themeId: string): QaapCodeThemeSlot | undefined {
        const theme = this.findTheme(themeId);
        return theme ? this.modeOf(theme) : undefined;
    }

    protected getPreviewThemeData(slot: QaapCodeThemeSlot, themeId: string): ReturnType<MonacoThemeRegistry['getThemeData']> | undefined {
        const theme = themeId === QAAP_CODE_THEME_DEFAULT ? undefined : this.findTheme(themeId);
        if (theme?.editorTheme) {
            const data = this.monacoThemeRegistry.getThemeData(theme.editorTheme);
            if (data) {
                return data;
            }
        }
        const current = this.themeService.getCurrentTheme();
        const base = this.modeOf(current) === slot && current.editorTheme
            ? current.editorTheme
            : slot === 'light' ? MonacoThemeRegistry.LIGHT_DEFAULT_THEME : MonacoThemeRegistry.DARK_DEFAULT_THEME;
        return this.monacoThemeRegistry.getThemeData(base);
    }

    protected getTokenSettings(themeId: string): QaapCodeThemeTokenSetting[] {
        const theme = this.findTheme(themeId);
        if (!theme?.editorTheme) {
            return [];
        }
        return this.tokenSettingsOf(this.monacoThemeRegistry.getThemeData(theme.editorTheme));
    }

    protected tokenSettingsOf(data: { settings?: readonly QaapCodeThemeTokenSetting[] } | undefined): QaapCodeThemeTokenSetting[] {
        // The scope-less first entry is the theme's default foreground/background, not a token rule.
        return (data?.settings ?? []).filter(setting => setting.scope !== undefined && !!setting.settings?.foreground);
    }

    protected apply(): void {
        const colors = this.getActiveTokenColors();
        this.applyCssProperties(colors);
        this.onDidChangeEmitter.fire();
        const selected = this.getSelectedThemeId();
        if ((selected !== QAAP_CODE_THEME_DEFAULT && !colors) || this.hasPendingLegacySelection()) {
            this.scheduleRetry();
        }
    }

    /** The legacy key names a theme that is not registered yet (plugin themes load late), so its mode is still unknown. */
    protected hasPendingLegacySelection(): boolean {
        if (this.isExplicitlySet(this.preferenceName(this.getCurrentSlot()))) {
            return false;
        }
        const legacy = this.preferences.get<string>(QAAP_CODE_THEME_PREFERENCE, QAAP_CODE_THEME_DEFAULT) || QAAP_CODE_THEME_DEFAULT;
        return legacy !== QAAP_CODE_THEME_DEFAULT && !this.findTheme(legacy);
    }

    /** Plugin themes register asynchronously after startup: keep looking for a saved selection for a while. */
    protected scheduleRetry(): void {
        if (this.retryTimer !== undefined || this.resolveRetries >= QaapCodeThemeService.MAX_RESOLVE_RETRIES) {
            return;
        }
        this.resolveRetries++;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            this.apply();
        }, QaapCodeThemeService.RESOLVE_RETRY_MS);
    }

    protected applyCssProperties(colors: QaapCodeThemeTokenColors | undefined): void {
        const body = document.body;
        for (const name of this.appliedProperties) {
            body.style.removeProperty(name);
        }
        this.appliedProperties = [];
        body.classList.toggle(QaapCodeThemeService.ACTIVE_BODY_CLASS, !!colors);
        if (!colors) {
            return;
        }
        const properties = this.resolver.toCssProperties(colors);
        for (const [name, value] of Object.entries(properties)) {
            body.style.setProperty(name, value);
            this.appliedProperties.push(name);
        }
    }
}
