// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ConfirmDialog } from '@theia/core/lib/browser/dialogs';
import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';

/** One open project: exactly one row per repository (the sessions sidebar's identity, never a clone or worktree path). */
export interface MobileWorkHubProjectRow {
    /** Canonical identity (`github:owner/repo`) or, for a folder without a repository, the project id. */
    readonly key: string;
    readonly name: string;
    /** `owner/repo` for a GitHub project, else the folder path. */
    readonly detail: string;
    readonly color?: string;
    readonly openThreads: number;
    readonly archivedThreads: number;
    readonly isCurrent: boolean;
    readonly canRemove: boolean;
}

/** Where an archived thread lives: this computer (desktop) or the cloud (web, or a thread moved to the cloud). */
export type MobileWorkHubThreadEnvironment = 'device' | 'cloud';

export interface MobileWorkHubArchivedThread {
    readonly id: string;
    readonly title: string;
    /** Key of the project row the thread belongs to; undefined when its project has no card any more. */
    readonly projectKey: string | undefined;
    readonly projectName: string;
    readonly projectColor?: string;
    readonly createdAt: number;
    /** When the thread was archived (its last update: archiving bumps it). */
    readonly archivedAt: number;
    readonly environment: MobileWorkHubThreadEnvironment;
}

export interface MobileWorkHubProjectsSource {
    loadProjects(): Promise<readonly MobileWorkHubProjectRow[]>;
    loadArchivedThreads(): Promise<readonly MobileWorkHubArchivedThread[]>;
    openProject(key: string): Promise<void>;
    /** Removes the project from the list (the source asks its own confirmation). */
    removeProject(key: string): Promise<void>;
    unarchiveThread(id: string): Promise<void>;
    /** Permanently deletes the thread. */
    deleteThread(id: string): Promise<void>;
    /** Fires when projects or threads changed elsewhere (sessions sidebar, live sync). */
    onDidChange?(listener: () => void): Disposable;
}

export interface MobileWorkHubProjectsSectionOptions {
    readonly source: MobileWorkHubProjectsSource;
    /** Asks before a permanent delete; defaults to a modal confirm dialog. */
    readonly confirmDelete?: (thread: MobileWorkHubArchivedThread) => Promise<boolean>;
    readonly now?: () => number;
}

type ProjectsTab = 'open' | 'archived';

const ALL = 'all';
const NO_PROJECT_GROUP = '';
/** Live changes (streaming deltas fire the source emitter) are coalesced into one reload per window. */
const CHANGE_RELOAD_DEBOUNCE_MS = 300;

export interface MobileWorkHubArchivedGroup {
    readonly projectKey: string | undefined;
    readonly projectName: string;
    readonly projectColor?: string;
    readonly threads: readonly MobileWorkHubArchivedThread[];
}

/** Applies the project / environment / search filters and groups the threads by project (most recently archived first). */
export function groupArchivedThreads(
    threads: readonly MobileWorkHubArchivedThread[],
    filter: { readonly project: string; readonly environment: string; readonly search: string },
): MobileWorkHubArchivedGroup[] {
    const needle = filter.search.trim().toLowerCase();
    const groups = new Map<string, { projectKey: string | undefined; projectName: string; projectColor?: string; threads: MobileWorkHubArchivedThread[] }>();
    const sorted = [...threads].sort((a, b) => b.archivedAt - a.archivedAt || a.id.localeCompare(b.id));
    for (const thread of sorted) {
        const groupKey = thread.projectKey ?? NO_PROJECT_GROUP;
        if (filter.project !== ALL && filter.project !== groupKey) {
            continue;
        }
        if (filter.environment !== ALL && filter.environment !== thread.environment) {
            continue;
        }
        if (needle && !thread.title.toLowerCase().includes(needle) && !thread.projectName.toLowerCase().includes(needle)) {
            continue;
        }
        let group = groups.get(groupKey);
        if (!group) {
            group = { projectKey: thread.projectKey, projectName: thread.projectName, projectColor: thread.projectColor, threads: [] };
            groups.set(groupKey, group);
        }
        group.threads.push(thread);
    }
    return [...groups.values()].sort((a, b) => a.projectName.localeCompare(b.projectName));
}

/** Compact relative age ("5 min", "3 h", "22 d"), reusing the Work Hub strings so translations stay shared. */
export function formatProjectsSettingsAge(timestamp: number, now: number): string {
    const diff = Math.max(0, now - timestamp);
    const minute = 60 * 1000;
    const hour = 60 * minute;
    const day = 24 * hour;
    if (diff < hour) {
        return nls.localize('qaap/mobileProjects/updatedMinutes', '{0} min', String(Math.max(1, Math.round(diff / minute))));
    }
    if (diff < day) {
        return nls.localize('qaap/mobileProjects/updatedHours', '{0} h', String(Math.round(diff / hour)));
    }
    return nls.localize('qaap/mobileProjects/updatedDays', '{0} d', String(Math.round(diff / day)));
}

/** One or two letters for a project avatar. */
export function projectInitials(name: string): string {
    const words = name.split(/[\s/_.-]+/).filter(word => word.length > 0);
    const letters = words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? '?').slice(0, 2);
    return letters.toUpperCase();
}

/**
 * Settings → Projects. Two tabs: Open (one row per repository, with the actions a project has elsewhere) and Archived
 * (archived threads grouped by project, filterable and searchable, each with Unarchive and a confirmed, permanent Delete).
 * Every text that comes from a project or a thread is inserted with `textContent`.
 */
export class MobileWorkHubProjectsSection implements Disposable {

    readonly node: HTMLElement;

    protected readonly tabButtons = new Map<ProjectsTab, HTMLButtonElement>();
    protected readonly panel: HTMLElement;
    protected readonly status: HTMLElement;

    protected tab: ProjectsTab = 'open';
    protected projects: readonly MobileWorkHubProjectRow[] = [];
    protected archived: readonly MobileWorkHubArchivedThread[] = [];
    protected loaded = false;
    protected loadFailed: string | undefined;
    protected projectFilter = ALL;
    protected environmentFilter = ALL;
    protected search = '';
    protected busyIds = new Set<string>();
    protected loadToken = 0;
    protected disposed = false;
    protected changeSubscription: Disposable | undefined;
    protected reloadTimer: number | undefined;
    /** Cheap signature of the last rendered data; an identical reload does not touch the DOM. */
    protected fingerprint: string | undefined;

    /** Archived tab controls, created once so live updates never replace the focused search input. */
    protected archivedRoot: HTMLElement | undefined;
    protected archivedHeader: HTMLElement | undefined;
    protected archivedSearch: HTMLInputElement | undefined;
    protected archivedBody: HTMLElement | undefined;
    protected archivedEmpty: HTMLElement | undefined;

    constructor(protected readonly options: MobileWorkHubProjectsSectionOptions) {
        this.node = document.createElement('section');
        this.node.className = 'qaap-projects-settings';

        const tabs = document.createElement('div');
        tabs.className = 'qaap-projects-settings-tabs';
        tabs.setAttribute('role', 'tablist');
        tabs.setAttribute('aria-label', nls.localize('qaap/projectsSettings/tabsLabel', 'Projects'));
        const labels: Record<ProjectsTab, string> = {
            open: nls.localize('qaap/projectsSettings/tabOpen', 'Open'),
            archived: nls.localize('qaap/projectsSettings/tabArchived', 'Archived'),
        };
        for (const id of ['open', 'archived'] as const) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'qaap-projects-settings-tab';
            button.id = `qaap-projects-settings-tab-${id}`;
            button.dataset.tab = id;
            button.setAttribute('role', 'tab');
            button.setAttribute('aria-controls', 'qaap-projects-settings-panel');
            button.textContent = labels[id];
            button.addEventListener('click', () => this.selectTab(id));
            button.addEventListener('keydown', event => this.onTabKeyDown(event, id));
            this.tabButtons.set(id, button);
            tabs.append(button);
        }

        this.status = document.createElement('div');
        this.status.className = 'qaap-projects-settings-status';
        this.status.setAttribute('role', 'alert');
        this.status.hidden = true;

        this.panel = document.createElement('div');
        this.panel.className = 'qaap-projects-settings-panel';
        this.panel.id = 'qaap-projects-settings-panel';
        this.panel.setAttribute('role', 'tabpanel');

        this.node.append(tabs, this.status, this.panel);
        this.syncTabs();
        this.renderPanel();
    }

    /** Loads (or reloads) both lists and starts following live changes. */
    async show(): Promise<void> {
        this.changeSubscription ??= this.options.source.onDidChange?.(() => this.scheduleReload());
        await this.load();
    }

    /** Stops following live changes (the section is not visible); `show()` subscribes again. */
    suspend(): void {
        this.changeSubscription?.dispose();
        this.changeSubscription = undefined;
        this.clearReloadTimer();
    }

    dispose(): void {
        this.disposed = true;
        this.suspend();
        this.node.remove();
    }

    protected scheduleReload(): void {
        if (this.disposed || this.reloadTimer !== undefined) {
            return;
        }
        const view = this.node.ownerDocument.defaultView ?? window;
        this.reloadTimer = view.setTimeout(() => {
            this.reloadTimer = undefined;
            void this.load();
        }, CHANGE_RELOAD_DEBOUNCE_MS);
    }

    protected clearReloadTimer(): void {
        if (this.reloadTimer !== undefined) {
            (this.node.ownerDocument.defaultView ?? window).clearTimeout(this.reloadTimer);
            this.reloadTimer = undefined;
        }
    }

    protected async load(): Promise<void> {
        const token = ++this.loadToken;
        try {
            const [projects, archived] = await Promise.all([
                this.options.source.loadProjects(),
                this.options.source.loadArchivedThreads(),
            ]);
            if (this.disposed || token !== this.loadToken) {
                return;
            }
            const nextProjects = dedupeProjectRows(projects);
            const nextFingerprint = JSON.stringify([nextProjects, archived]);
            if (this.loaded && !this.loadFailed && nextFingerprint === this.fingerprint) {
                return;
            }
            this.fingerprint = nextFingerprint;
            this.projects = nextProjects;
            this.archived = archived;
            this.loadFailed = undefined;
            if (this.projectFilter !== ALL && !this.projectFilterOptions().some(option => option.key === this.projectFilter)) {
                this.projectFilter = ALL;
            }
        } catch (error) {
            if (this.disposed || token !== this.loadToken) {
                return;
            }
            this.loadFailed = error instanceof Error ? error.message : String(error);
            this.fingerprint = undefined;
        }
        this.loaded = true;
        this.renderPanel();
    }

    protected selectTab(tab: ProjectsTab): void {
        if (tab === this.tab) {
            return;
        }
        this.tab = tab;
        this.syncTabs();
        this.renderPanel();
    }

    protected onTabKeyDown(event: KeyboardEvent, current: ProjectsTab): void {
        if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft' && event.key !== 'Home' && event.key !== 'End') {
            return;
        }
        event.preventDefault();
        const next: ProjectsTab = event.key === 'Home' ? 'open' : event.key === 'End' ? 'archived' : current === 'open' ? 'archived' : 'open';
        this.selectTab(next);
        this.tabButtons.get(next)?.focus();
    }

    protected syncTabs(): void {
        for (const [id, button] of this.tabButtons) {
            const selected = id === this.tab;
            button.setAttribute('aria-selected', String(selected));
            button.tabIndex = selected ? 0 : -1;
            button.classList.toggle('theia-mod-active', selected);
        }
        this.panel.setAttribute('aria-labelledby', `qaap-projects-settings-tab-${this.tab}`);
    }

    protected setStatus(message: string | undefined): void {
        this.status.textContent = message ?? '';
        this.status.hidden = !message;
    }

    protected renderPanel(): void {
        if (!this.loaded) {
            this.panel.replaceChildren(this.createMessage(nls.localize('qaap/projectsSettings/loading', 'Loading…'), 'loading'));
            return;
        }
        if (this.loadFailed) {
            this.panel.replaceChildren(this.createMessage(
                nls.localize('qaap/projectsSettings/loadFailed', 'Could not load projects: {0}', this.loadFailed), 'error'));
            return;
        }
        const content = this.tab === 'open' ? this.createOpenPanel() : this.createArchivedPanel();
        // Re-attaching the same (persistent) Archived root would blur the focused search input.
        if (this.panel.firstChild !== content || this.panel.childNodes.length !== 1) {
            this.panel.replaceChildren(content);
        }
    }

    protected createMessage(text: string, kind: string): HTMLElement {
        const message = document.createElement('p');
        message.className = `qaap-projects-settings-empty theia-mod-${kind}`;
        message.textContent = text;
        return message;
    }

    // ---- Open ----

    protected createOpenPanel(): HTMLElement {
        if (this.projects.length === 0) {
            return this.createMessage(nls.localize('qaap/projectsSettings/noProjects', 'No open projects.'), 'empty');
        }
        const list = document.createElement('ul');
        list.className = 'qaap-projects-settings-list';
        for (const project of this.projects) {
            list.append(this.createProjectRow(project));
        }
        return list;
    }

    protected createProjectRow(project: MobileWorkHubProjectRow): HTMLElement {
        const row = document.createElement('li');
        row.className = 'qaap-projects-settings-row';
        row.dataset.projectKey = project.key;
        const text = document.createElement('div');
        text.className = 'qaap-projects-settings-row-text';
        const name = document.createElement('span');
        name.className = 'qaap-projects-settings-row-title';
        name.textContent = project.name;
        const detail = document.createElement('span');
        detail.className = 'qaap-projects-settings-row-meta';
        detail.textContent = project.detail;
        const counts = document.createElement('span');
        counts.className = 'qaap-projects-settings-row-meta qaap-projects-settings-row-counts';
        counts.textContent = project.openThreads === 1
            ? nls.localize('qaap/projectsSettings/oneOpenThread', '1 open thread')
            : nls.localize('qaap/projectsSettings/openThreads', '{0} open threads', String(project.openThreads));
        text.append(name, detail, counts);

        const actions = document.createElement('div');
        actions.className = 'qaap-projects-settings-row-actions';
        const open = this.createTextButton(nls.localize('qaap/projectsSettings/open', 'Open'), 'open');
        open.setAttribute('aria-label', nls.localize('qaap/projectsSettings/openProject', 'Open {0}', project.name));
        open.addEventListener('click', () => void this.run(`open:${project.key}`, () => this.options.source.openProject(project.key), false));
        actions.append(open);
        if (project.canRemove) {
            const remove = this.createTextButton(nls.localize('qaap/projectsSettings/remove', 'Remove'), 'remove');
            remove.classList.add('qaap-projects-settings-danger');
            remove.setAttribute('aria-label', nls.localize('qaap/projectsSettings/removeProject', 'Remove {0} from the list', project.name));
            remove.addEventListener('click', () => void this.run(`remove:${project.key}`, () => this.options.source.removeProject(project.key), true));
            actions.append(remove);
        }
        row.append(this.createAvatar(project.name), text, actions);
        return row;
    }

    // ---- Archived ----

    protected projectFilterOptions(): Array<{ key: string; name: string }> {
        const options = new Map<string, string>();
        for (const project of this.projects) {
            options.set(project.key, project.name);
        }
        for (const thread of this.archived) {
            const key = thread.projectKey ?? NO_PROJECT_GROUP;
            if (!options.has(key)) {
                options.set(key, thread.projectName);
            }
        }
        return [...options].map(([key, name]) => ({ key, name })).sort((a, b) => a.name.localeCompare(b.name));
    }

    protected environmentsPresent(): MobileWorkHubThreadEnvironment[] {
        return (['device', 'cloud'] as const).filter(environment => this.archived.some(thread => thread.environment === environment));
    }

    /** Builds the Archived tab once; later renders only refresh the filter options and the list (see `syncArchivedPanel`). */
    protected createArchivedPanel(): HTMLElement {
        if (!this.archivedRoot) {
            const root = document.createElement('div');
            root.className = 'qaap-projects-settings-archived';
            const header = document.createElement('div');
            header.className = 'qaap-projects-settings-scope';
            const search = document.createElement('input');
            search.type = 'search';
            search.className = 'theia-input qaap-projects-settings-search';
            search.placeholder = nls.localize('qaap/projectsSettings/searchArchived', 'Search archived threads');
            search.setAttribute('aria-label', search.placeholder);
            search.addEventListener('input', () => {
                this.search = search.value;
                this.renderArchivedBody();
            });
            const body = document.createElement('div');
            body.className = 'qaap-projects-settings-archived-body';
            const empty = this.createMessage(nls.localize('qaap/projectsSettings/noArchived', 'No archived threads.'), 'empty');
            root.append(header, search, body, empty);
            this.archivedRoot = root;
            this.archivedHeader = header;
            this.archivedSearch = search;
            this.archivedBody = body;
            this.archivedEmpty = empty;
        }
        this.syncArchivedPanel();
        return this.archivedRoot;
    }

    /** Refreshes the selects (in place when they exist) and the list; the search input is never replaced. */
    protected syncArchivedPanel(): void {
        const header = this.archivedHeader!;
        const search = this.archivedSearch!;
        const body = this.archivedBody!;
        const hasThreads = this.archived.length > 0;
        header.hidden = !hasThreads;
        search.hidden = !hasThreads;
        body.hidden = !hasThreads;
        if (!hasThreads) {
            header.replaceChildren();
            body.replaceChildren();
            this.archivedRoot!.append(this.archivedEmpty!);
            return;
        }
        this.archivedEmpty!.remove();
        const environments = this.environmentsPresent();
        if (environments.length <= 1) {
            this.environmentFilter = ALL;
        }
        const projectSelect = this.createSelect(
            nls.localize('qaap/projectsSettings/projectFilter', 'Project'),
            [{ value: ALL, label: nls.localize('qaap/projectsSettings/allProjects', 'All projects') },
            ...this.projectFilterOptions().map(option => ({
                value: option.key,
                label: option.name || nls.localize('qaap/projectsSettings/otherProjects', 'Other threads'),
            }))],
            this.projectFilter,
            value => { this.projectFilter = value; this.renderArchivedBody(); },
        );
        projectSelect.dataset.filter = 'project';
        const nodes: Node[] = [document.createTextNode(`${nls.localize('qaap/projectsSettings/applyingFor', 'Applying settings for')} `), projectSelect];
        if (environments.length > 1) {
            const environmentSelect = this.createSelect(
                nls.localize('qaap/projectsSettings/environmentFilter', 'Environment'),
                [{ value: ALL, label: nls.localize('qaap/projectsSettings/allEnvironments', 'All environments') },
                { value: 'device', label: nls.localize('qaap/projectsSettings/thisComputer', 'This computer') },
                { value: 'cloud', label: nls.localize('qaap/projectsSettings/cloud', 'Cloud') }],
                this.environmentFilter,
                value => { this.environmentFilter = value; this.renderArchivedBody(); },
            );
            environmentSelect.dataset.filter = 'environment';
            nodes.push(document.createTextNode(` ${nls.localize('qaap/projectsSettings/across', 'across')} `), environmentSelect);
        }
        const focusedFilter = header.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.filter : undefined;
        header.replaceChildren(...nodes);
        if (focusedFilter) {
            header.querySelector<HTMLElement>(`[data-filter="${focusedFilter}"]`)?.focus();
        }
        if (search.value !== this.search) {
            search.value = this.search;
        }
        this.fillArchivedBody(body);
    }

    protected renderArchivedBody(): void {
        if (this.archivedBody) {
            this.fillArchivedBody(this.archivedBody);
        }
    }

    protected fillArchivedBody(body: HTMLElement): void {
        const groups = groupArchivedThreads(this.archived, { project: this.projectFilter, environment: this.environmentFilter, search: this.search });
        if (groups.length === 0) {
            body.replaceChildren(this.createMessage(nls.localize('qaap/projectsSettings/noMatches', 'No archived threads match.'), 'empty'));
            return;
        }
        body.replaceChildren(...groups.map(group => this.createArchivedGroup(group)));
    }

    protected createArchivedGroup(group: MobileWorkHubArchivedGroup): HTMLElement {
        const section = document.createElement('section');
        section.className = 'qaap-projects-settings-group';
        section.dataset.projectKey = group.projectKey ?? NO_PROJECT_GROUP;
        const head = document.createElement('div');
        head.className = 'qaap-projects-settings-group-head';
        const name = document.createElement('h4');
        name.className = 'qaap-projects-settings-group-title';
        const label = group.projectName || nls.localize('qaap/projectsSettings/otherProjects', 'Other threads');
        name.textContent = label;
        head.append(this.createAvatar(label), name);
        const list = document.createElement('ul');
        list.className = 'qaap-projects-settings-list';
        for (const thread of group.threads) {
            list.append(this.createThreadRow(thread));
        }
        section.append(head, list);
        return section;
    }

    protected createThreadRow(thread: MobileWorkHubArchivedThread): HTMLElement {
        const now = (this.options.now ?? Date.now)();
        const row = document.createElement('li');
        row.className = 'qaap-projects-settings-row';
        row.dataset.threadId = thread.id;
        const text = document.createElement('div');
        text.className = 'qaap-projects-settings-row-text';
        const title = document.createElement('span');
        title.className = 'qaap-projects-settings-row-title';
        title.textContent = thread.title;
        const meta = document.createElement('span');
        meta.className = 'qaap-projects-settings-row-meta';
        meta.textContent = nls.localize('qaap/projectsSettings/threadAges', 'Archived {0} ago · Created {1} ago',
            formatProjectsSettingsAge(thread.archivedAt, now), formatProjectsSettingsAge(thread.createdAt, now));
        text.append(title, meta);

        const actions = document.createElement('div');
        actions.className = 'qaap-projects-settings-row-actions';
        const unarchive = this.createIconButton('archive', nls.localizeByDefault('Unarchive'), 'unarchive');
        unarchive.setAttribute('aria-label', nls.localize('qaap/projectsSettings/unarchiveThread', 'Unarchive {0}', thread.title));
        unarchive.addEventListener('click', () => void this.run(`unarchive:${thread.id}`, () => this.options.source.unarchiveThread(thread.id), true));
        const remove = this.createIconButton('trash', nls.localizeByDefault('Delete'), 'delete');
        remove.classList.add('qaap-projects-settings-danger');
        remove.setAttribute('aria-label', nls.localize('qaap/projectsSettings/deleteThread', 'Delete {0} permanently', thread.title));
        remove.addEventListener('click', () => void this.deleteThread(thread));
        actions.append(unarchive, remove);
        row.append(text, actions);
        return row;
    }

    protected async deleteThread(thread: MobileWorkHubArchivedThread): Promise<void> {
        const confirmed = await (this.options.confirmDelete ?? defaultConfirmDelete)(thread);
        if (!confirmed || this.disposed) {
            return;
        }
        await this.run(`delete:${thread.id}`, () => this.options.source.deleteThread(thread.id), true);
    }

    // ---- shared ----

    /** Runs one action once at a time per target; reloads afterwards when it changed data. */
    protected async run(id: string, action: () => Promise<void>, reload: boolean): Promise<void> {
        if (this.busyIds.has(id)) {
            return;
        }
        this.busyIds.add(id);
        this.setStatus(undefined);
        try {
            await action();
        } catch (error) {
            this.setStatus(nls.localize('qaap/projectsSettings/actionFailed', 'Could not complete the action: {0}',
                error instanceof Error ? error.message : String(error)));
        } finally {
            this.busyIds.delete(id);
        }
        if (reload && !this.disposed) {
            await this.load();
        }
    }

    protected createAvatar(name: string): HTMLElement {
        const avatar = document.createElement('span');
        avatar.className = 'qaap-projects-settings-avatar';
        avatar.setAttribute('aria-hidden', 'true');
        avatar.textContent = projectInitials(name);
        return avatar;
    }

    protected createTextButton(label: string, action: string): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'theia-button secondary qaap-projects-settings-button';
        button.dataset.action = action;
        button.textContent = label;
        return button;
    }

    protected createIconButton(icon: string, title: string, action: string): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'qaap-projects-settings-icon-button';
        button.dataset.action = action;
        button.title = title;
        const glyph = document.createElement('span');
        glyph.className = `codicon codicon-${icon}`;
        glyph.setAttribute('aria-hidden', 'true');
        button.append(glyph);
        return button;
    }

    protected createSelect(
        label: string,
        options: ReadonlyArray<{ value: string; label: string }>,
        selected: string,
        onChange: (value: string) => void,
    ): HTMLSelectElement {
        const select = document.createElement('select');
        select.className = 'qaap-projects-settings-select';
        select.setAttribute('aria-label', label);
        for (const option of options) {
            const element = document.createElement('option');
            element.value = option.value;
            element.textContent = option.label;
            select.append(element);
        }
        select.value = options.some(option => option.value === selected) ? selected : ALL;
        select.addEventListener('change', () => onChange(select.value));
        return select;
    }
}

/** A repository is listed once: rows that share a key (a clone and a worktree card of one project) collapse into the first. */
export function dedupeProjectRows(rows: readonly MobileWorkHubProjectRow[]): MobileWorkHubProjectRow[] {
    const seen = new Set<string>();
    return rows.filter(row => {
        if (seen.has(row.key)) {
            return false;
        }
        seen.add(row.key);
        return true;
    });
}

async function defaultConfirmDelete(thread: MobileWorkHubArchivedThread): Promise<boolean> {
    return !!await new ConfirmDialog({
        title: nls.localize('qaap/projectsSettings/deleteTitle', 'Delete thread'),
        msg: nls.localize('qaap/projectsSettings/deleteConfirm', 'Delete this thread permanently? "{0}" cannot be restored.', thread.title),
        ok: nls.localizeByDefault('Delete'),
    }).open();
}
