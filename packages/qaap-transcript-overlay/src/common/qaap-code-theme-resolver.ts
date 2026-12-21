// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';

/** Value of `qaap.appearance.codeTheme` that follows the current workbench color theme (today's behavior). */
export const QAAP_CODE_THEME_DEFAULT = 'default';

/**
 * Legacy single-slot preference holding the selected code theme id. Still read (as a fallback for the slot that matches
 * the theme's type) but no longer written; see `QAAP_CODE_THEME_LIGHT_PREFERENCE` / `QAAP_CODE_THEME_DARK_PREFERENCE`.
 */
export const QAAP_CODE_THEME_PREFERENCE = 'qaap.appearance.codeTheme';

/** Preference holding the code theme used while the workbench theme is light (or high-contrast light). */
export const QAAP_CODE_THEME_LIGHT_PREFERENCE = 'qaap.codeTheme.light';

/** Preference holding the code theme used while the workbench theme is dark (or high-contrast dark). */
export const QAAP_CODE_THEME_DARK_PREFERENCE = 'qaap.codeTheme.dark';

/** The two code theme slots: one per workbench mode. */
export type QaapCodeThemeSlot = 'light' | 'dark';

/** Colors of a theme (`ThemeMix.colors`, VS Code color ids) used by the live preview. */
export type QaapCodeThemeWorkbenchColors = Readonly<Record<string, string | undefined>>;

/** Fallbacks for preview colors a theme does not define (VS Code's own defaults per mode). */
const PREVIEW_FALLBACKS: Readonly<Record<QaapCodeThemeSlot, Readonly<Record<string, string>>>> = {
    light: {
        background: '#ffffff',
        foreground: '#000000',
        lineNumber: '#237893',
        removedBackground: '#ff00001a',
        addedBackground: '#9bb95540',
        removedMarker: '#e5484d',
        addedMarker: '#2e7d32'
    },
    dark: {
        background: '#1e1e1e',
        foreground: '#d4d4d4',
        lineNumber: '#858585',
        removedBackground: '#ff000033',
        addedBackground: '#9ccc2c26',
        removedMarker: '#f14c4c',
        addedMarker: '#3fb950'
    }
};

/** Token classes emitted by the transcript highlighter (`theia-mobile-agent-token theia-mod-<class>`) that a code theme can recolor. */
export type QaapCodeThemeTokenClass =
    | 'keyword'
    | 'string'
    | 'number'
    | 'comment'
    | 'function'
    | 'parameter'
    | 'operator'
    | 'key'
    | 'type'
    | 'sep';

/** One TextMate token-color rule, as stored by Theia in `ThemeMix.settings` (`tokenColors` of a VS Code theme). */
export interface QaapCodeThemeTokenSetting {
    readonly scope?: string | readonly string[];
    readonly settings?: { readonly foreground?: string };
}

export type QaapCodeThemeTokenColors = Partial<Record<QaapCodeThemeTokenClass, string>>;

/**
 * Pure scope to color resolution for code themes. No DOM and no Monaco dependency, so it is unit-testable.
 */
@injectable()
export class QaapCodeThemeResolver {

    /**
     * Representative TextMate scope paths for each highlighter token class, most characteristic first. The first
     * path that some theme rule colors wins (the most specific matching rule within that path).
     */
    protected readonly tokenScopePaths: Readonly<Record<QaapCodeThemeTokenClass, readonly string[]>> = {
        comment: ['comment'],
        keyword: ['storage.type', 'keyword.control', 'keyword', 'storage'],
        string: ['string.quoted', 'string'],
        number: ['constant.numeric', 'constant.language', 'constant'],
        function: ['entity.name.function', 'support.function'],
        parameter: ['variable.parameter', 'variable'],
        operator: ['keyword.operator', 'punctuation'],
        key: ['support.type.property-name', 'variable.other.property', 'variable'],
        type: ['entity.name.type', 'support.type', 'support.class'],
        sep: ['punctuation']
    };

    /** The token classes a code theme can recolor. */
    get tokenClasses(): readonly QaapCodeThemeTokenClass[] {
        return Object.keys(this.tokenScopePaths) as QaapCodeThemeTokenClass[];
    }

    /** Name of the CSS custom property that carries the color of `tokenClass`. */
    cssVariableName(tokenClass: QaapCodeThemeTokenClass): string {
        return `--qaap-code-theme-${tokenClass}`;
    }

    /**
     * Color of the most specific rule matching `scopePath` (a dotted TextMate scope such as `entity.name.function`).
     * A selector matches when it equals the path or is a dot-boundary prefix of it; longer selectors are more
     * specific; on a tie the later rule wins (TextMate order). Rules without a foreground, descendant selectors
     * (`a b`, which need parent context) and exclusions (`-x`) are ignored.
     */
    resolveScopeColor(settings: readonly QaapCodeThemeTokenSetting[], scopePath: string): string | undefined {
        let bestSpecificity = 0;
        let bestColor: string | undefined;
        for (const entry of settings) {
            const color = this.normalizeColor(entry.settings?.foreground);
            if (!color) {
                continue;
            }
            for (const selector of this.selectorsOf(entry)) {
                if (!this.matches(selector, scopePath)) {
                    continue;
                }
                const specificity = selector.split('.').length;
                if (specificity >= bestSpecificity) {
                    bestSpecificity = specificity;
                    bestColor = color;
                }
            }
        }
        return bestColor;
    }

    /** Colors of every token class that the theme colors. Classes the theme does not color are omitted. */
    resolveTokenColors(settings: readonly QaapCodeThemeTokenSetting[]): QaapCodeThemeTokenColors {
        const result: QaapCodeThemeTokenColors = {};
        for (const tokenClass of this.tokenClasses) {
            for (const scopePath of this.tokenScopePaths[tokenClass]) {
                const color = this.resolveScopeColor(settings, scopePath);
                if (color) {
                    result[tokenClass] = color;
                    break;
                }
            }
        }
        return result;
    }

    /** Custom properties (`--qaap-code-theme-<class>`: color) for a set of token colors. */
    toCssProperties(colors: QaapCodeThemeTokenColors): Record<string, string> {
        const properties: Record<string, string> = {};
        for (const tokenClass of this.tokenClasses) {
            const color = colors[tokenClass];
            if (color) {
                properties[this.cssVariableName(tokenClass)] = color;
            }
        }
        return properties;
    }

    /** Name of the preview custom property for a preview color key (`lineNumber` -> `--qaap-code-preview-line-number`). */
    previewPropertyName(key: string): string {
        return `--qaap-code-preview-${key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`;
    }

    /**
     * Custom properties that paint a self-contained preview in a theme's own colors: every token class
     * (`--qaap-code-theme-<class>`) plus editor background/foreground, line numbers and the diff row colors
     * (`--qaap-code-preview-*`). Colors the theme does not define fall back to the mode's VS Code defaults.
     */
    toPreviewProperties(colors: QaapCodeThemeTokenColors, workbench: QaapCodeThemeWorkbenchColors, mode: QaapCodeThemeSlot): Record<string, string> {
        const fallback = PREVIEW_FALLBACKS[mode];
        const pick = (key: string, ...ids: string[]): string => {
            for (const id of ids) {
                const color = this.normalizeColor(workbench[id]);
                if (color) {
                    return color;
                }
            }
            return fallback[key];
        };
        const foreground = pick('foreground', 'editor.foreground');
        // Every token property is set locally (unresolved ones to the foreground) so none inherits the body's active code theme.
        const tokens: Record<string, string> = {};
        for (const tokenClass of this.tokenClasses) {
            tokens[this.cssVariableName(tokenClass)] = colors[tokenClass] ?? foreground;
        }
        return {
            ...tokens,
            [this.previewPropertyName('background')]: pick('background', 'editor.background'),
            [this.previewPropertyName('foreground')]: pick('foreground', 'editor.foreground'),
            [this.previewPropertyName('lineNumber')]: pick('lineNumber', 'editorLineNumber.foreground'),
            [this.previewPropertyName('removedBackground')]: pick('removedBackground', 'diffEditor.removedLineBackground', 'diffEditor.removedTextBackground'),
            [this.previewPropertyName('addedBackground')]: pick('addedBackground', 'diffEditor.insertedLineBackground', 'diffEditor.insertedTextBackground'),
            [this.previewPropertyName('removedMarker')]: pick('removedMarker', 'editorGutter.deletedBackground'),
            [this.previewPropertyName('addedMarker')]: pick('addedMarker', 'editorGutter.addedBackground')
        };
    }

    protected selectorsOf(entry: QaapCodeThemeTokenSetting): string[] {
        const raw = entry.scope === undefined ? [] : typeof entry.scope === 'string' ? entry.scope.split(',') : [...entry.scope];
        return raw
            .map(selector => selector.trim())
            .filter(selector => selector.length > 0 && !/\s/.test(selector) && !selector.startsWith('-'));
    }

    protected matches(selector: string, scopePath: string): boolean {
        return scopePath === selector || scopePath.startsWith(selector + '.');
    }

    protected normalizeColor(color: string | undefined): string | undefined {
        return color && /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color) ? color : undefined;
    }
}
