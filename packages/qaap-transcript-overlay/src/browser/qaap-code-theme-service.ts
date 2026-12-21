// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { PreferenceContribution, PreferenceSchema, PreferenceScope, PreferenceService } from '@theia/core/lib/common/preferences';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { MonacoThemeRegistry } from '@theia/monaco/lib/browser/textmate/monaco-theme-registry';
import {
    QAAP_CODE_THEME_DEFAULT,
    QAAP_CODE_THEME_PREFERENCE,
    QaapCodeThemeResolver,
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
            [QAAP_CODE_THEME_PREFERENCE]: {
                type: 'string',
                default: QAAP_CODE_THEME_DEFAULT,
                description: nls.localize(
                    'qaap/preferences/codeTheme',
                    'Color theme used for syntax highlighting in code blocks and editors. "default" follows the current color theme.'
                ),
            },
        },
    };
}

/**
 * Resolves the "Code theme" setting. With `default` nothing is touched. With another registered color theme:
 *  - the transcript highlighter's token classes are recolored through `--qaap-code-theme-*` custom properties
 *    on `<body>` (set at runtime because the colors come from theme data, not from the stylesheet), and
 *  - a derived Monaco theme (workbench colors + the code theme's token rules) is produced for the editors;
 *    `QaapMonacoTextmateService` applies it.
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
    /** Fires when the effective code theme changes (selection, or a selected plugin theme becoming available). */
    readonly onDidChange: Event<void> = this.onDidChangeEmitter.event;

    protected appliedProperties: string[] = [];
    protected resolveRetries = 0;
    protected retryTimer: ReturnType<typeof setTimeout> | undefined;

    @postConstruct()
    protected init(): void {
        this.preferences.onPreferenceChanged(event => {
            if (event.preferenceName === QAAP_CODE_THEME_PREFERENCE) {
                this.resolveRetries = 0;
                this.apply();
            }
        });
        this.preferences.ready.then(() => this.apply(), () => undefined);
    }

    /** `default` plus every color theme registered right now that carries token rules (built-in and plugin themes). */
    getAvailableThemes(): QaapCodeThemeOption[] {
        const options = this.themeService.getThemes()
            .filter(theme => this.getTokenSettings(theme.id).length > 0)
            .map(theme => ({ id: theme.id, label: theme.label }))
            .sort((a, b) => a.label.localeCompare(b.label));
        return [{ id: QAAP_CODE_THEME_DEFAULT, label: nls.localize('qaap/codeTheme/default', 'Default') }, ...options];
    }

    getSelectedThemeId(): string {
        return this.preferences.get<string>(QAAP_CODE_THEME_PREFERENCE, QAAP_CODE_THEME_DEFAULT) || QAAP_CODE_THEME_DEFAULT;
    }

    async setSelectedThemeId(id: string): Promise<void> {
        await this.preferences.set(QAAP_CODE_THEME_PREFERENCE, id, PreferenceScope.User);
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

    protected getTokenSettings(themeId: string): QaapCodeThemeTokenSetting[] {
        const theme = this.themeService.getThemes().find(candidate => candidate.id === themeId);
        if (!theme?.editorTheme) {
            return [];
        }
        const data = this.monacoThemeRegistry.getThemeData(theme.editorTheme);
        // The scope-less first entry is the theme's default foreground/background, not a token rule.
        return (data?.settings ?? []).filter(setting => setting.scope !== undefined && !!setting.settings?.foreground);
    }

    protected apply(): void {
        const colors = this.getActiveTokenColors();
        this.applyCssProperties(colors);
        this.onDidChangeEmitter.fire();
        const selected = this.getSelectedThemeId();
        if (selected !== QAAP_CODE_THEME_DEFAULT && !colors) {
            this.scheduleRetry();
        }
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
