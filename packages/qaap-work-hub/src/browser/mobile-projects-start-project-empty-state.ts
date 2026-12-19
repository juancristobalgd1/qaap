// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';

/** Options of the centred "Start with a project" state shown in the Work Hub landing when there are no projects. */
export interface StartProjectEmptyStateOptions {
    /** True in the desktop app: a folder on this computer can be opened directly. */
    readonly isDesktop: boolean;
    /** Opens the native folder picker ("Open local project"); only used on desktop. */
    onOpenLocalFolder(): void;
    /** Opens the Add repository dialog (clone, import or new project). */
    onAddRepository(): void;
}

/**
 * Builds the landing empty state for a user with zero projects. Desktop offers "Open local folder…"
 * as the primary action and "Clone repository…" as the secondary one; the web offers only "Add repository".
 * The element is rendered only while there is no project, so it disappears as soon as one exists.
 * @param options the desktop flag and the two actions
 * @returns the empty state element (classes `q-empty` and `theia-mobile-start-project-empty`)
 */
export function createStartProjectEmptyState(options: StartProjectEmptyStateOptions): HTMLElement {
    const empty = document.createElement('div');
    empty.className = 'q-empty theia-mobile-start-project-empty';

    const icon = document.createElement('span');
    icon.className = 'q-empty-icon codicon codicon-repo';
    icon.setAttribute('aria-hidden', 'true');

    const title = document.createElement('p');
    title.className = 'q-empty-title';
    title.textContent = nls.localize('qaap/workHub/emptyProjectsTitle', 'Start with a project');

    const hint = document.createElement('p');
    hint.className = 'q-empty-hint';
    hint.textContent = options.isDesktop
        ? nls.localize('qaap/workHub/emptyProjectsHintDesktop', 'Open a folder on this computer or clone a repository.')
        : nls.localize('qaap/workHub/emptyProjectsHintWeb', 'Add a repository to start.');

    empty.append(icon, title, hint);

    if (options.isDesktop) {
        const openFolder = document.createElement('button');
        openFolder.type = 'button';
        openFolder.className = 'q-empty-action theia-mobile-start-project-primary';
        openFolder.textContent = nls.localize('qaap/workHub/emptyProjectsOpenFolder', 'Open local folder…');
        openFolder.addEventListener('click', () => options.onOpenLocalFolder());

        const clone = document.createElement('button');
        clone.type = 'button';
        clone.className = 'theia-mobile-start-project-secondary';
        clone.textContent = nls.localize('qaap/workHub/emptyProjectsClone', 'Clone repository…');
        clone.addEventListener('click', () => options.onAddRepository());

        empty.append(openFolder, clone);
    } else {
        const add = document.createElement('button');
        add.type = 'button';
        add.className = 'q-empty-action theia-mobile-start-project-primary';
        add.textContent = nls.localize('qaap/mobileProjects/newRepository', 'Add repository');
        add.addEventListener('click', () => options.onAddRepository());

        empty.append(add);
    }
    return empty;
}
