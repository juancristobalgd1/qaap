// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { QaapCodeThemeService } from '@theia/qaap-transcript-overlay/lib/browser/qaap-code-theme-service';
import { highlightTranscriptCodeInto } from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-code-view';

/** One line of the live preview: a context line, a removed line or an added line of a tiny diff. */
export interface QaapCodeThemePreviewLine {
    readonly kind: 'context' | 'removed' | 'added';
    readonly number: number;
    readonly text: string;
}

/** Sample shown in the Settings -> Appearance "Code" previews. */
export const QAAP_CODE_THEME_PREVIEW_LINES: readonly QaapCodeThemePreviewLine[] = [
    { kind: 'context', number: 1, text: 'function greet(name: string) {' },
    { kind: 'removed', number: 2, text: '  return "Hello, " + name;' },
    { kind: 'added', number: 2, text: '  return `Hello, ${name}!`;' },
    { kind: 'context', number: 3, text: '}' },
];

type CodeThemeSlot = 'light' | 'dark';

/**
 * Settings -> Appearance "Code" card: two selectors side by side (light mode / dark mode), each with a live preview
 * rendered in the colors of its own selected theme (custom properties on the preview element only, so a light
 * preview looks light inside a dark app). Token coloring goes through the transcript highlighter's classes.
 * Returns `undefined` when the code theme service is not available.
 */
export class MobileWorkHubCodeThemeCard {

    constructor(
        /** Transcript-overlay code theme service; unbound outside the Work Hub DI graph (the card is then hidden). */
        protected readonly codeThemeService?: QaapCodeThemeService,
    ) { }

    createCard(createCard: (className: string) => HTMLElement): HTMLElement | undefined {
        const service = this.codeThemeService;
        if (!service) {
            return undefined;
        }
        const card = createCard('theia-mobile-work-hub-settings-code-theme-card');
        const heading = document.createElement('h3');
        heading.textContent = nls.localize('qaap/workHubSettings/appearance/code', 'Code');
        const description = document.createElement('p');
        description.className = 'theia-mobile-work-hub-settings-code-theme-description';
        description.textContent = nls.localize(
            'qaap/workHubSettings/appearance/codeThemeDescription2',
            'Syntax highlighting colors for code blocks and editors, one theme per color mode.'
        );
        const grid = document.createElement('div');
        grid.className = 'theia-mobile-work-hub-settings-code-theme-grid';
        const error = document.createElement('p');
        error.className = 'theia-mobile-work-hub-settings-code-theme-error';
        error.setAttribute('role', 'alert');
        error.hidden = true;
        grid.append(this.createColumn(service, 'light', error), this.createColumn(service, 'dark', error));
        card.append(heading, description, grid, error);
        return card;
    }

    protected createColumn(service: QaapCodeThemeService, slot: CodeThemeSlot, error: HTMLElement): HTMLElement {
        const column = document.createElement('div');
        column.className = `theia-mobile-work-hub-settings-code-theme-column theia-mod-${slot}`;
        const label = slot === 'light'
            ? nls.localize('qaap/workHubSettings/appearance/codeThemeLight', 'Light mode code theme')
            : nls.localize('qaap/workHubSettings/appearance/codeThemeDark', 'Dark mode code theme');
        const select = document.createElement('select');
        select.className = 'theia-mobile-work-hub-settings-select theia-mobile-work-hub-settings-code-theme-select';
        select.setAttribute('aria-label', label);
        const preview = this.createPreview();
        const appliedProperties: string[] = [];
        let committed = service.getSelectedThemeId(slot);

        const renderPreview = (themeId: string): void => {
            for (const name of appliedProperties.splice(0)) {
                preview.style.removeProperty(name);
            }
            for (const [name, value] of Object.entries(service.getPreviewProperties(slot, themeId))) {
                preview.style.setProperty(name, value);
                appliedProperties.push(name);
            }
        };
        const populate = (): void => {
            const selected = committed;
            select.replaceChildren();
            for (const theme of service.getAvailableThemes(slot)) {
                const option = document.createElement('option');
                option.value = theme.id;
                option.textContent = theme.label;
                option.selected = theme.id === selected;
                select.append(option);
            }
            renderPreview(select.value || selected);
        };
        // Plugin themes register after startup: refresh the list when the user opens it.
        select.addEventListener('focus', () => {
            const current = select.value;
            populate();
            select.value = current;
        });
        select.addEventListener('change', () => {
            const previous = committed;
            const next = select.value;
            committed = next;
            error.hidden = true;
            renderPreview(next);
            service.setSelectedThemeId(next, slot).catch((reason: unknown) => {
                // The write failed (e.g. an unwritable settings file): go back to what is actually stored and say so.
                committed = previous;
                select.value = previous;
                renderPreview(previous);
                error.textContent = nls.localize(
                    'qaap/workHubSettings/appearance/codeThemeSaveFailed',
                    'Could not save the code theme: {0}',
                    reason instanceof Error ? reason.message : String(reason)
                );
                error.hidden = false;
            });
        });
        populate();
        column.append(select, preview);
        return column;
    }

    protected createPreview(): HTMLElement {
        const preview = document.createElement('div');
        preview.className = 'qaap-code-theme-preview theia-mobile-work-hub-settings-code-theme-preview';
        preview.setAttribute('role', 'img');
        preview.setAttribute('aria-label', nls.localize('qaap/workHubSettings/appearance/codeThemePreview', 'Code theme preview'));
        for (const line of QAAP_CODE_THEME_PREVIEW_LINES) {
            const row = document.createElement('div');
            row.className = `theia-mobile-work-hub-settings-code-theme-line theia-mod-${line.kind}`;
            const marker = document.createElement('span');
            marker.className = 'theia-mobile-work-hub-settings-code-theme-marker';
            const number = document.createElement('span');
            number.className = 'theia-mobile-work-hub-settings-code-theme-number';
            number.textContent = String(line.number);
            const code = document.createElement('span');
            code.className = 'theia-mobile-work-hub-settings-code-theme-code theia-mobile-agent-code-text';
            highlightTranscriptCodeInto(code, line.text, 'typescript');
            row.append(marker, number, code);
            preview.append(row);
        }
        return preview;
    }
}
