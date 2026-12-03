// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import type { QaapWorkHubSidebarSection, QaapWorkHubSidebarSectionRegistry } from '@theia/qaap-shared-core/lib/browser/qaap-work-hub-sidebar-sections';

export const QAAP_WORK_HUB_SIDEBAR_SECTIONS_CLASS = 'theia-mobile-work-hub-sessions-sidebar-sections';
export const QAAP_WORK_HUB_SIDEBAR_SECTION_CLASS = 'theia-mobile-work-hub-sessions-sidebar-section';

/**
 * Container under the sidebar's task list for the blocks other packages register
 * ({@link QaapWorkHubSidebarSection}). Each section gets its own host element, mounted once and rebuilt only
 * when the registry changes; a section that renders nothing leaves an empty host, which CSS collapses.
 */
export class MobileWorkHubSidebarSectionsHost implements Disposable {

    readonly element: HTMLElement;
    protected mounted = new DisposableCollection();
    protected readonly registrySubscription: Disposable;

    constructor(protected readonly registry: QaapWorkHubSidebarSectionRegistry) {
        this.element = document.createElement('div');
        this.element.className = QAAP_WORK_HUB_SIDEBAR_SECTIONS_CLASS;
        this.registrySubscription = registry.onDidChange(() => this.render());
        this.render();
    }

    protected render(): void {
        this.mounted.dispose();
        this.mounted = new DisposableCollection();
        const hosts: HTMLElement[] = [];
        for (const section of this.registry.getSections()) {
            const host = document.createElement('section');
            host.className = QAAP_WORK_HUB_SIDEBAR_SECTION_CLASS;
            host.dataset.qaapSidebarSection = section.id;
            this.mountSection(section, host);
            hosts.push(host);
        }
        this.element.replaceChildren(...hosts);
    }

    protected mountSection(section: QaapWorkHubSidebarSection, host: HTMLElement): void {
        try {
            this.mounted.push(section.mount(host));
        } catch (error) {
            // A faulty section must not take the task list down with it.
            console.error(`Work Hub sidebar section '${section.id}' failed to mount`, error);
            host.replaceChildren();
        }
    }

    dispose(): void {
        this.registrySubscription.dispose();
        this.mounted.dispose();
        this.element.remove();
    }
}
