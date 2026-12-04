// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { Emitter, Event } from '@theia/core/lib/common/event';

/**
 * An entry other packages add to the "add a project" menus (the project picker of the composer, the project
 * switcher and the Work Hub sidebar `+` menu), e.g. the desktop app's "Open SSH server…". The menus live in
 * packages that sit above the contributing one in the dependency order, so the contract lives here and the
 * contributing package registers an implementation instead of the menus importing it.
 */
export interface QaapAddProjectAction {
    /** Stable id; registering a second action with the same id replaces the first. */
    readonly id: string;
    /** Already localized. */
    readonly label: string;
    /** Longer text for menus that have room for it (the project switcher quick pick). */
    readonly description?: string;
    /** Codicon class, e.g. `codicon-remote`. */
    readonly iconClass: string;
    /** Lower values come first; defaults to 0. Ties keep registration order. */
    readonly order?: number;
    /** Runs when the user picks the entry; the menu has already closed. Failures are the action's to report. */
    run(): void | Promise<void>;
}

/**
 * The actions registered for the "add a project" menus. The menus are plain DOM classes built outside the DI
 * container, so the registry is reached through {@link qaapAddProjectActions} rather than injection.
 * Nothing is registered in the browser app, so its menus keep their usual entries.
 */
export class QaapAddProjectActionRegistry {

    protected readonly actions = new Map<string, QaapAddProjectAction>();
    protected readonly onDidChangeEmitter = new Emitter<void>();

    /** Fires when an action is added, replaced or removed. */
    get onDidChange(): Event<void> {
        return this.onDidChangeEmitter.event;
    }

    register(action: QaapAddProjectAction): Disposable {
        this.actions.set(action.id, action);
        this.onDidChangeEmitter.fire();
        return Disposable.create(() => {
            if (this.actions.get(action.id) === action) {
                this.actions.delete(action.id);
                this.onDidChangeEmitter.fire();
            }
        });
    }

    /** The registered actions in display order. */
    getActions(): QaapAddProjectAction[] {
        return Array.from(this.actions.values())
            .map((action, index) => ({ action, index }))
            .sort((a, b) => ((a.action.order ?? 0) - (b.action.order ?? 0)) || (a.index - b.index))
            .map(entry => entry.action);
    }
}

/** The registry the "add a project" menus read. */
export const qaapAddProjectActions = new QaapAddProjectActionRegistry();
