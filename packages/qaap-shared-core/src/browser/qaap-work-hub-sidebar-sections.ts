// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { Emitter, Event } from '@theia/core/lib/common/event';

/**
 * A block a package contributes to the Work Hub sidebar (below the task list). The Work Hub (`qaap-work-hub`)
 * renders it and sits above the contributing package in the dependency order, so the contract lives here
 * and the contributing package registers an implementation instead of the Work Hub importing it.
 */
export interface QaapWorkHubSidebarSection {
    /** Stable id; registering a second section with the same id replaces the first. */
    readonly id: string;
    /** Lower values come first; defaults to 0. Ties keep registration order. */
    readonly order?: number;
    /**
     * Renders the section into `host`, which the sidebar owns, and keeps it up to date until the returned
     * disposable is disposed. Leave `host` empty to show nothing (an empty host takes no space).
     */
    mount(host: HTMLElement): Disposable;
}

/**
 * The sections registered for the Work Hub sidebar. The sidebar is a plain DOM class built outside the
 * DI container (the panel is created by hand), so the registry is reached through
 * {@link qaapWorkHubSidebarSections} rather than injection.
 */
export class QaapWorkHubSidebarSectionRegistry {

    protected readonly sections = new Map<string, QaapWorkHubSidebarSection>();
    protected readonly onDidChangeEmitter = new Emitter<void>();

    /** Fires when a section is added, replaced or removed. */
    get onDidChange(): Event<void> {
        return this.onDidChangeEmitter.event;
    }

    register(section: QaapWorkHubSidebarSection): Disposable {
        this.sections.set(section.id, section);
        this.onDidChangeEmitter.fire();
        return Disposable.create(() => {
            if (this.sections.get(section.id) === section) {
                this.sections.delete(section.id);
                this.onDidChangeEmitter.fire();
            }
        });
    }

    /** The registered sections in display order. */
    getSections(): QaapWorkHubSidebarSection[] {
        return Array.from(this.sections.values())
            .map((section, index) => ({ section, index }))
            .sort((a, b) => ((a.section.order ?? 0) - (b.section.order ?? 0)) || (a.index - b.index))
            .map(entry => entry.section);
    }
}

/** The registry the Work Hub sidebar reads. */
export const qaapWorkHubSidebarSections = new QaapWorkHubSidebarSectionRegistry();
