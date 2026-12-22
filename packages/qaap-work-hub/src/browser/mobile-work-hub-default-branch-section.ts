// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import {
    effectiveDefaultBranchAutoSync,
    type QaapDefaultBranchSyncPreferenceEntry,
    QaapDefaultBranchSyncPreferenceUpdate,
    QaapDefaultBranchSyncPreferencesResponse,
} from '@theia/qaap-shared-core/lib/common/qaap-default-branch-sync';
import { qaapCloneRootIdentity, qaapProjectCloneIdentities, type QaapCloneIdentityProject } from '@theia/qaap-shared-core/lib/common/qaap-project-clone-identity';

/** A Work Hub project card as far as this section needs it. */
export type MobileWorkHubDefaultBranchProject = QaapCloneIdentityProject & { readonly name: string };

export interface MobileWorkHubDefaultBranchSectionOptions {
    readonly client: {
        listPreferences(): Promise<QaapDefaultBranchSyncPreferencesResponse>;
        updatePreference(update: QaapDefaultBranchSyncPreferenceUpdate): Promise<void>;
        updateGlobal(autoSyncAll: boolean): Promise<void>;
    };
    /** The Work Hub project cards; the current one is listed even before the backend knows it. */
    readonly loadProjects?: () => Promise<readonly MobileWorkHubDefaultBranchProject[]>;
    /** Folder of the project the Work Hub header shows; covers a current card that carries no usable cwd. */
    readonly currentProjectCwd?: () => string | undefined;
    /** Inside the Git section: the section supplies the heading, so this one keeps only its explanation. */
    readonly embedded?: boolean;
}

/** Path of a project card's folder as the backend expects it (`uri.path`), if it has one. */
function projectCwd(project: MobileWorkHubDefaultBranchProject): string | undefined {
    const path = (project.uri as { path?: { toString(): string } } | undefined)?.path?.toString();
    return path || undefined;
}

function normalizeCwd(cwd: string): string {
    return cwd.replace(/[\\/]+$/, '').toLowerCase();
}

function basename(cwd: string): string {
    return cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || cwd;
}

/**
 * One row per repository: the backend's preference entries (deduped by `projectKey`), plus the current project when
 * none of them is the same repository. "Same repository" is decided by the canonical clone identity the sessions
 * sidebar uses (a desktop clone, a prod clone and a task worktree are one repository) or an identical cwd, so a
 * project is never listed twice. The current project's folder is `currentProjectCwd` (what the Work Hub header
 * shows) when given, else the card's own folder.
 */
export function mergeDefaultBranchSyncSettingsEntries(
    entries: readonly QaapDefaultBranchSyncPreferenceEntry[],
    projects: readonly MobileWorkHubDefaultBranchProject[],
    currentProjectCwd?: string,
): QaapDefaultBranchSyncPreferenceEntry[] {
    const byKey = new Map<string, QaapDefaultBranchSyncPreferenceEntry>();
    for (const entry of entries) {
        const key = entry.projectKey.toLowerCase();
        if (!byKey.has(key)) {
            byKey.set(key, entry);
        }
    }
    const current = projects.find(project => project.isCurrent);
    const cwd = currentProjectCwd || (current ? projectCwd(current) : undefined);
    if (cwd) {
        const cwdIdentity = qaapCloneRootIdentity(cwd);
        const identities = new Set<string>(current ? qaapProjectCloneIdentities(current).map(identity => identity.toLowerCase()) : []);
        if (cwdIdentity) {
            identities.add(cwdIdentity.toLowerCase());
        }
        const normalized = normalizeCwd(cwd);
        const known = [...byKey.values()].some(entry =>
            identities.has(entry.projectKey.toLowerCase()) || normalizeCwd(entry.cwd) === normalized);
        if (!known) {
            const projectKey = cwdIdentity ?? (current ? qaapProjectCloneIdentities(current)[0] : undefined) ?? `path:${cwd}`;
            // The card that names this folder gives the label; otherwise the folder's own name.
            const named = projects.find(project => {
                const projectPath = projectCwd(project);
                return (projectPath !== undefined && normalizeCwd(projectPath) === normalized)
                    || (cwdIdentity !== undefined && qaapProjectCloneIdentities(project).some(id => id.toLowerCase() === cwdIdentity.toLowerCase()));
            });
            const label = named?.name || (!currentProjectCwd ? current?.name : undefined) || basename(cwd);
            byKey.set(projectKey.toLowerCase(), { projectKey, label, cwd });
        }
    }
    return [...byKey.values()]
        .map(entry => ({ ...entry, label: backendEntryLabel(entry, projects) }))
        .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * The row label of a backend entry: the name of the project card for the same repository (matched by folder or clone
 * identity), else the folder's own name. The backend label (`owner/repo`) is only a last resort.
 */
function backendEntryLabel(entry: QaapDefaultBranchSyncPreferenceEntry, projects: readonly MobileWorkHubDefaultBranchProject[]): string {
    const entryCwd = entry.cwd ? normalizeCwd(entry.cwd) : undefined;
    const entryKey = entry.projectKey.toLowerCase();
    const cwdIdentity = entry.cwd ? qaapCloneRootIdentity(entry.cwd)?.toLowerCase() : undefined;
    const matchingCard = projects.find(project => {
        const projectPath = projectCwd(project);
        if (entryCwd !== undefined && projectPath !== undefined && normalizeCwd(projectPath) === entryCwd) {
            return true;
        }
        const identities = qaapProjectCloneIdentities(project).map(identity => identity.toLowerCase());
        return identities.includes(entryKey) || (cwdIdentity !== undefined && identities.includes(cwdIdentity));
    });
    return matchingCard?.name || (entry.cwd ? basename(entry.cwd) : '') || entry.label;
}

/**
 * The Sync group of Settings → Git. Explains what "Keep the default branch up to date" does and lists the user's projects, each with an
 * accessible switch for automatic sync. Backend text is inserted with `textContent` only.
 */
export class MobileWorkHubDefaultBranchSection implements Disposable {

    readonly node: HTMLElement;

    protected readonly status: HTMLElement;
    protected readonly list: HTMLElement;
    protected readonly globalRow: HTMLElement;
    protected globalToggle: HTMLButtonElement | undefined;
    protected autoSyncAll = true;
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
        this.globalRow = document.createElement('div');
        this.globalRow.className = 'qaap-default-branch-settings-global';
        this.node.append(...(options.embedded ? [] : [title]), intro, this.globalRow, this.status, this.list);
        this.renderGlobal();
    }

    async show(): Promise<void> {
        this.renderList();
        let entries: readonly QaapDefaultBranchSyncPreferenceEntry[] = [];
        try {
            const response = await this.options.client.listPreferences();
            entries = response.projects ?? [];
            this.autoSyncAll = response.autoSyncAll !== false;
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
        this.entries = mergeDefaultBranchSyncSettingsEntries(entries, projects, this.options.currentProjectCwd?.());
        this.loaded = true;
        this.renderGlobal();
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

    protected renderGlobal(): void {
        this.globalRow.replaceChildren();
        const text = document.createElement('div');
        text.className = 'qaap-default-branch-settings-global-text';
        const label = document.createElement('span');
        label.className = 'qaap-default-branch-settings-label';
        label.id = 'qaap-default-branch-settings-global-label';
        label.textContent = nls.localize('theia/qaap-work-hub/defaultBranchSync/globalLabel', 'Keep all projects up to date');
        const hint = document.createElement('span');
        hint.className = 'qaap-default-branch-settings-hint';
        hint.textContent = nls.localize('theia/qaap-work-hub/defaultBranchSync/globalHint', 'Applies to every project unless you change it below.');
        text.append(label, hint);
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'qaap-default-branch-settings-switch qaap-default-branch-settings-global-switch';
        toggle.setAttribute('role', 'switch');
        toggle.setAttribute('aria-labelledby', label.id);
        this.applySwitchState(toggle, this.autoSyncAll);
        toggle.addEventListener('click', () => void this.toggleGlobal(toggle));
        this.globalToggle = toggle;
        this.globalRow.append(text, toggle);
    }

    protected async toggleGlobal(toggle: HTMLButtonElement): Promise<void> {
        const next = toggle.getAttribute('aria-checked') !== 'true';
        this.autoSyncAll = next;
        this.applySwitchState(toggle, next);
        this.refreshRowSwitches();
        toggle.disabled = true;
        this.setStatus(undefined);
        try {
            await this.options.client.updateGlobal(next);
        } catch (error) {
            this.autoSyncAll = !next;
            this.applySwitchState(toggle, !next);
            this.refreshRowSwitches();
            this.setStatus(error instanceof Error ? error.message : String(error));
        } finally {
            toggle.disabled = false;
        }
    }

    /** Rows without an override follow the global switch: re-draw their switches after it changes. */
    protected refreshRowSwitches(): void {
        for (const row of Array.from(this.list.querySelectorAll<HTMLElement>('.qaap-default-branch-settings-row'))) {
            const index = Number(row.dataset.index);
            const entry = this.entries[index];
            const toggle = row.querySelector<HTMLButtonElement>('.qaap-default-branch-settings-switch');
            if (entry && toggle) {
                this.applySwitchState(toggle, this.effective(entry));
            }
        }
    }

    protected effective(entry: QaapDefaultBranchSyncPreferenceEntry): boolean {
        return effectiveDefaultBranchAutoSync(entry, this.autoSyncAll);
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
        const index = this.entries.indexOf(entry);
        row.dataset.index = String(index);
        const label = document.createElement('span');
        label.className = 'qaap-default-branch-settings-label';
        label.id = `qaap-default-branch-settings-${index}-label`;
        label.textContent = entry.label;
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'qaap-default-branch-settings-switch';
        toggle.setAttribute('role', 'switch');
        toggle.setAttribute('aria-labelledby', label.id);
        this.applySwitchState(toggle, this.effective(entry));
        toggle.addEventListener('click', () => void this.toggle(entry, toggle));
        const controls = document.createElement('div');
        controls.className = 'qaap-default-branch-settings-controls';
        this.fillControls(controls, entry, toggle);
        row.append(label, controls);
        return row;
    }

    /** "Default" caption (no override) or the "Use default" button (explicit override), then the switch. */
    protected fillControls(controls: HTMLElement, entry: QaapDefaultBranchSyncPreferenceEntry, toggle: HTMLButtonElement): void {
        controls.replaceChildren();
        if (entry.autoSync === undefined) {
            const caption = document.createElement('span');
            caption.className = 'qaap-default-branch-settings-default-caption';
            caption.textContent = nls.localize('theia/qaap-work-hub/defaultBranchSync/defaultCaption', 'Default');
            controls.append(caption, toggle);
            return;
        }
        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'qaap-default-branch-settings-reset';
        reset.textContent = nls.localize('theia/qaap-work-hub/defaultBranchSync/useDefault', 'Use default');
        reset.addEventListener('click', () => void this.reset(entry, reset, toggle));
        controls.append(reset, toggle);
    }

    /** Re-draws one row's caption/reset button and switch from the current entry, keeping the switch element. */
    protected refreshRow(projectKey: string): void {
        const index = this.entries.findIndex(candidate => candidate.projectKey === projectKey);
        const row = this.list.querySelector<HTMLElement>(`.qaap-default-branch-settings-row[data-index="${index}"]`);
        const controls = row?.querySelector<HTMLElement>('.qaap-default-branch-settings-controls');
        const toggle = row?.querySelector<HTMLButtonElement>('.qaap-default-branch-settings-switch');
        if (index >= 0 && controls && toggle) {
            this.applySwitchState(toggle, this.effective(this.entries[index]));
            this.fillControls(controls, this.entries[index], toggle);
        }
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
            this.refreshRow(entry.projectKey);
        } catch (error) {
            this.applySwitchState(toggle, !next);
            this.setStatus(error instanceof Error ? error.message : String(error));
        } finally {
            toggle.disabled = false;
        }
    }

    /** "Use default": removes the explicit override so the project follows the global switch again. */
    protected async reset(entry: QaapDefaultBranchSyncPreferenceEntry, button: HTMLButtonElement, toggle: HTMLButtonElement): Promise<void> {
        button.disabled = true;
        this.setStatus(undefined);
        try {
            await this.options.client.updatePreference({ cwd: entry.cwd, resetAutoSync: true });
            const index = this.entries.findIndex(candidate => candidate.projectKey === entry.projectKey);
            if (index >= 0) {
                const { autoSync: _removed, ...rest } = this.entries[index];
                this.entries[index] = rest;
            }
            this.refreshRow(entry.projectKey);
        } catch (error) {
            button.disabled = false;
            this.setStatus(error instanceof Error ? error.message : String(error));
        }
    }

    protected setStatus(message: string | undefined): void {
        this.status.hidden = !message;
        this.status.textContent = message ?? '';
    }
}
