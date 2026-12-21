// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { QaapCodeThemeService } from '@theia/qaap-transcript-overlay/lib/browser/qaap-code-theme-service';
import { highlightTranscriptCodeInto } from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-code-view';

/** Sample shown in the Settings -> Appearance "Code theme" preview. */
export const QAAP_CODE_THEME_PREVIEW_SAMPLE = [
    '// Fetch user data',
    'async function getUser(id: number): Promise<User> {',
    '    const response = await fetch(`/api/users/${id}`);',
    '    const data = response.json();',
    '    return { name: data.name, active: true };',
    '}',
].join('\n');

/**
 * Settings -> Appearance "Code theme" card: a selector (Default + the color themes registered in the app) and a
 * live preview rendered by the transcript highlighter, so it is recolored by the exact mechanism the transcript uses.
 * Returns `undefined` when the code theme service is not available.
 */
export class MobileWorkHubCodeThemeCard {

    constructor(
        /** Transcript-overlay code theme service; unbound outside the Work Hub DI graph (the card is then hidden). */
        protected readonly codeThemeService?: QaapCodeThemeService,
    ) { }

    createCard(createCard: (className: string) => HTMLElement, createRow: (title: string, description: string, control: HTMLElement) => HTMLElement): HTMLElement | undefined {
        const service = this.codeThemeService;
        if (!service) {
            return undefined;
        }
        const title = nls.localize('qaap/workHubSettings/appearance/codeTheme', 'Code theme');
        const select = document.createElement('select');
        select.className = 'theia-mobile-work-hub-settings-select theia-mobile-work-hub-settings-code-theme-select';
        select.setAttribute('aria-label', title);
        const selected = service.getSelectedThemeId();
        const options = service.getAvailableThemes();
        for (const theme of options) {
            const option = document.createElement('option');
            option.value = theme.id;
            option.textContent = theme.label;
            option.selected = theme.id === selected;
            select.append(option);
        }
        select.addEventListener('change', () => { void service.setSelectedThemeId(select.value); });

        const card = createCard('theia-mobile-work-hub-settings-code-theme-card');
        card.append(createRow(
            title,
            nls.localize('qaap/workHubSettings/appearance/codeThemeDescription', 'Syntax highlighting colors for code blocks and editors.'),
            select,
        ));
        card.append(this.createPreview());
        return card;
    }

    protected createPreview(): HTMLElement {
        const preview = document.createElement('div');
        preview.className = 'theia-mobile-work-hub-settings-code-theme-preview';
        preview.setAttribute('role', 'img');
        preview.setAttribute('aria-label', nls.localize('qaap/workHubSettings/appearance/codeThemePreview', 'Code theme preview'));
        for (const line of QAAP_CODE_THEME_PREVIEW_SAMPLE.split('\n')) {
            const row = document.createElement('div');
            row.className = 'theia-mobile-work-hub-settings-code-theme-line theia-mobile-agent-code-text';
            highlightTranscriptCodeInto(row, line, 'typescript');
            preview.append(row);
        }
        return preview;
    }
}
