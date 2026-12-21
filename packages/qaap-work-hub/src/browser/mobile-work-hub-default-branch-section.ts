// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import type {
    QaapDefaultBranchSyncPreferenceEntry,
    QaapDefaultBranchSyncPreferenceUpdate,
    QaapDefaultBranchSyncPreferencesResponse,
} from '@theia/qaap-shared-core/lib/common/qaap-default-branch-sync';
import { qaapProjectCloneIdentities, type QaapCloneIdentityProject } from '@theia/qaap-shared-core/lib/common/qaap-project-clone-identity';

/** A Work Hub project card as far as this section needs it. */
export type MobileWorkHubDefaultBranchProject = QaapCloneIdentityProject & { readonly name: string };

export interface MobileWorkHubDefaultBranchSectionOptions {
    readonly client: {
        listPreferences(): Promise<QaapDefaultBranchSyncPreferencesResponse>;
        updatePreference(update: QaapDefaultBranchSyncPreferenceUpdate): Promise<void>;
    };
    /** The Work Hub project cards; the current one is listed even before the backend knows it. */
    readonly loadProjects?: () => Promise<readonly MobileWorkHubDefaultBranchProject[]>;
}

/** Path of a project card's folder as the backend expects it (`uri.path`), if it has one. */
function projectCwd(project: MobileWorkHubDefaultBranchProject): string | undefined {
    const path = (project.uri as { path?: { toString(): string } } | undefined)?.path?.toString();
    return path || undefined;
}

/**
 * One row per repository: the backend's preference entries (deduped by `projectKey`), plus the current project when
 * none of them is the same repository. "Same repository" is decided by the canonical clone identity the sessions
 * sidebar uses (a desktop clone, a prod clone and a task worktree are one repository) or an identical cwd, so a
 * project is never listed twice.
 */
export function mergeDefaultBranchSyncSettingsEntries(
    entries: readonly QaapDefaultBranchSyncPreferenceEntry[],
    projects: readonly MobileWorkHubDefaultBranchProject[],
): QaapDefaultBranchSyncPreferenceEntry[] {
    const byKey = new Map<string, QaapDefaultBranchSyncPreferenceEntry>();
    for (const entry of entries) {
        const key = entry.projectKey.toLowerCase();
        if (!byKey.has(key)) {
            byKey.set(key, entry);
        }
    }
    const current = projects.find(project => project.isCurrent);
    const cwd = current ? projectCwd(current) : undefined;
    if (current && cwd) {
        const identities = qaapProjectCloneIdentities(current).map(identity => identity.toLowerCase());
        const known = [...byKey.values()].some(entry =>
            identities.includes(entry.projectKey.toLowerCase()) || entry.cwd === cwd);
        if (!known) {
            const projectKey = identities[0] ?? current.id;
            byKey.set(projectKey.toLowerCase(), { projectKey, label: current.name || projectKey, cwd });
        }
    }
    return [...byKey.values()].sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * Settings → Git sync. Explains what "Keep the default branch up to date" does and lists the user's projects, each with an
 * accessible switch for automatic sync. Backend text is inserted with `textContent` only.
 */
export class MobileWorkHubDefaultBranchSection implements Disposable {

    readonly node: HTMLElement;

    protected readonly status: HTMLElement;
    protected readonly list: HTMLElement;
    protected entries: QaapDefaultBranchSyncPreferenceEntry[] = [];
    protected loaded = false;
    protected loadFailed: string | undefined;
    protected disposed = false;

    constructor(protected readonly options: MobileWorkHubDefaultBranchSectionOptions) {
        this.node = document.createElement('section');
        this.node.className = 'qaap-default-branch-settings';

        const title = document.createElement('h3');
        title.className = 'qaap-default-branch-settings-title';
        title.textContent = nls.localize('theia/qaap-work-hub/defaultBranchSync/settingsTitle', 'Keep the default branch up to date');
        const intro = document.createElement('p');
        intro.className = 'qaap-default-branch-settings-intro';
        intro.textContent = nls.localize('theia/qaap-work-hub/defaultBranchSync/settingsIntro',
            'Fast-forwards the local default branch to origin when it is safe: never with uncommitted changes, local-only commits or a running agent.');
        this.status = document.createElement('p');
        this.status.className = 'qaap-default-branch-settings-status';
        this.status.setAttribute('role', 'status');
        this.status.hidden = true;
        this.list = document.createElement('div');
        this.list.className = 'qaap-default-branch-settings-list';
        this.node.append(title, intro, this.status, this.list);
    }

    async show(): Promise<void> {
        this.renderList();
        let entries: readonly QaapDefaultBranchSyncPreferenceEntry[] = [];
        try {
            entries = (await this.options.client.listPreferences()).projects ?? [];
            this.loadFailed = undefined;
        } catch (error) {
            this.loadFailed = error instanceof Error ? error.message : String(error);
        }
        let projects: readonly MobileWorkHubDefaultBranchProject[] = [];
        try {
            projects = await this.options.loadProjects?.() ?? [];
        } catch {
            // The list of known projects is optional.
        }
        if (this.disposed) {
            return;
        }
        this.entries = mergeDefaultBranchSyncSettingsEntries(entries, projects);
        this.loaded = true;
        this.renderList();
    }

    dispose(): void {
        this.disposed = true;
        this.node.remove();
    }

    /** The rows the section lists now (a copy). */
    getEntries(): readonly QaapDefaultBranchSyncPreferenceEntry[] {
        return [...this.entries];
    }

    protected renderList(): void {
        this.list.replaceChildren();
        if (!this.loaded) {
            const skeleton = document.createElement('div');
            skeleton.className = 'q-skeleton qaap-default-branch-settings-skeleton';
            skeleton.setAttribute('aria-hidden', 'true');
            this.list.append(skeleton);
            return;
        }
        if (this.entries.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'q-empty qaap-default-branch-settings-empty';
            if (this.loadFailed) {
                empty.setAttribute('role', 'alert');
                empty.textContent = this.loadFailed;
            } else {
                empty.textContent = nls.localize('theia/qaap-work-hub/defaultBranchSync/settingsEmpty',
                    'Projects you open will appear here.');
            }
            this.list.append(empty);
            return;
        }
        const rows = document.createElement('div');
        rows.className = 'qaap-default-branch-settings-rows';
        for (const entry of this.entries) {
            rows.append(this.createRow(entry));
        }
        this.list.append(rows);
    }

    protected createRow(entry: QaapDefaultBranchSyncPreferenceEntry): HTMLElement {
        const row = document.createElement('div');
        row.className = 'qaap-default-branch-settings-row';
        const label = document.createElement('span');
        label.className = 'qaap-default-branch-settings-label';
        label.id = `qaap-default-branch-settings-${this.entries.indexOf(entry)}-label`;
        label.textContent = entry.label;
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'qaap-default-branch-settings-switch';
        toggle.setAttribute('role', 'switch');
        toggle.setAttribute('aria-labelledby', label.id);
        this.applySwitchState(toggle, entry.autoSync === true);
        toggle.addEventListener('click', () => void this.toggle(entry, toggle));
        row.append(label, toggle);
        return row;
    }

    protected applySwitchState(toggle: HTMLButtonElement, on: boolean): void {
        toggle.setAttribute('aria-checked', String(on));
        toggle.classList.toggle('qaap-mod-on', on);
    }

    protected async toggle(entry: QaapDefaultBranchSyncPreferenceEntry, toggle: HTMLButtonElement): Promise<void> {
        const next = toggle.getAttribute('aria-checked') !== 'true';
        this.applySwitchState(toggle, next);
        toggle.disabled = true;
        this.setStatus(undefined);
        try {
            await this.options.client.updatePreference({ cwd: entry.cwd, autoSync: next });
            const index = this.entries.findIndex(candidate => candidate.projectKey === entry.projectKey);
            if (index >= 0) {
                this.entries[index] = { ...this.entries[index], autoSync: next };
            }
        } catch (error) {
            this.applySwitchState(toggle, !next);
            this.setStatus(error instanceof Error ? error.message : String(error));
        } finally {
            toggle.disabled = false;
        }
    }

    protected setStatus(message: string | undefined): void {
        this.status.hidden = !message;
        this.status.textContent = message ?? '';
    }
}
