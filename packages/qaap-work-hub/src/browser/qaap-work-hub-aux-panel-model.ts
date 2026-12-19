// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// DOM-free state of the desktop Work Hub auxiliary (right) panel: its tabs, the
// recently closed list, width/maximized/open flags and their per-browser-tab
// persistence. The DOM component lives in `qaap-work-hub-aux-panel.ts`.

/**
 * Views backed by an existing execution surface (docked by the execution-surface UI).
 * Changes and Files are separate views over the same files surface: each opens it in its own mode
 * (the surface's own Changes/Files switch is hidden in the Work Hub).
 */
export type QaapWorkHubAuxPanelSurfaceKind = 'preview' | 'changes' | 'files' | 'terminal';

/**
 * Views the panel renders itself, without an execution surface. Add a new one here, then give it a
 * label, icon and body in `qaap-work-hub-aux-panel.ts` and an entry in {@link QAAP_WORK_HUB_AUX_PANEL_TAB_KINDS}.
 */
export type QaapWorkHubAuxPanelOwnViewKind = 'pull-request' | 'side-chat' | 'device';

/**
 * Views that can be open once per key: one tab for each plugin (the key is the plugin id, `name@marketplace`). They
 * never appear in the "New tab" launcher; a plugin tab opens from the launcher's Plugins section.
 */
export type QaapWorkHubAuxPanelKeyedViewKind = 'plugin';

/** Every kind a tab can hold: a surface, one of the panel's own views or a keyed view. */
export type QaapWorkHubAuxPanelTabKind = QaapWorkHubAuxPanelSurfaceKind | QaapWorkHubAuxPanelOwnViewKind | QaapWorkHubAuxPanelKeyedViewKind;

/** A view the right panel can host. `launcher` is the "New tab" page. */
export type QaapWorkHubAuxPanelViewKind = 'launcher' | QaapWorkHubAuxPanelTabKind;

export const QAAP_WORK_HUB_AUX_PANEL_SURFACE_KINDS: readonly QaapWorkHubAuxPanelSurfaceKind[] = ['preview', 'changes', 'files', 'terminal'];

export const QAAP_WORK_HUB_AUX_PANEL_KEYED_KINDS: readonly QaapWorkHubAuxPanelKeyedViewKind[] = ['plugin'];

/** `true` for the views that open once per key (a plugin tab), which carry a `key`. */
export function isQaapWorkHubAuxPanelKeyedKind(kind: QaapWorkHubAuxPanelViewKind): kind is QaapWorkHubAuxPanelKeyedViewKind {
    return (QAAP_WORK_HUB_AUX_PANEL_KEYED_KINDS as readonly string[]).includes(kind);
}

/** The single registry of the launcher's tab kinds, in "New tab" launcher order (keyed views are opened elsewhere). */
export const QAAP_WORK_HUB_AUX_PANEL_TAB_KINDS: readonly (QaapWorkHubAuxPanelSurfaceKind | QaapWorkHubAuxPanelOwnViewKind)[] = [
    ...QAAP_WORK_HUB_AUX_PANEL_SURFACE_KINDS,
    'pull-request',
    'side-chat',
    'device',
];

/** `true` for the views that dock an execution surface (as opposed to the launcher and the panel's own views). */
export function isQaapWorkHubAuxPanelSurfaceKind(kind: QaapWorkHubAuxPanelViewKind): kind is QaapWorkHubAuxPanelSurfaceKind {
    return (QAAP_WORK_HUB_AUX_PANEL_SURFACE_KINDS as readonly string[]).includes(kind);
}

export interface QaapWorkHubAuxPanelTab {
    readonly id: string;
    readonly kind: QaapWorkHubAuxPanelViewKind;
    /** The plugin id of a plugin tab; absent on every other kind. */
    readonly key?: string;
}

export interface QaapWorkHubAuxPanelClosedTab {
    readonly kind: QaapWorkHubAuxPanelTabKind;
    readonly key?: string;
    readonly closedAt: number;
}

/** A tab as stored: the bare kind, or `{ kind, key }` for a keyed view (old snapshots only hold bare kinds). */
export type QaapWorkHubAuxPanelSnapshotTab = QaapWorkHubAuxPanelViewKind | { readonly kind: QaapWorkHubAuxPanelKeyedViewKind; readonly key: string };

/** Shape written to `sessionStorage` (one entry per browser tab, never `localStorage`). */
export interface QaapWorkHubAuxPanelSnapshot {
    open: boolean;
    width: number;
    maximized: boolean;
    tabs: QaapWorkHubAuxPanelSnapshotTab[];
    activeIndex: number;
    recentlyClosed: QaapWorkHubAuxPanelClosedTab[];
}

export const QAAP_WORK_HUB_AUX_PANEL_STORAGE_KEY = 'qaap.workHub.auxPanel';
/** What the panel of an SSH server window opens with the first time (the last view is the active one). */
export const QAAP_WORK_HUB_AUX_PANEL_SSH_FIRST_VIEWS: readonly QaapWorkHubAuxPanelTabKind[] = ['files', 'terminal'];
export const QAAP_WORK_HUB_AUX_PANEL_DEFAULT_WIDTH = 480;
export const QAAP_WORK_HUB_AUX_PANEL_MIN_WIDTH = 320;
/** The chat column never shrinks below this while the panel is docked (not maximized). */
export const QAAP_WORK_HUB_AUX_PANEL_MIN_CHAT_WIDTH = 360;
export const QAAP_WORK_HUB_AUX_PANEL_RECENT_LIMIT = 8;

const VIEW_KINDS: readonly QaapWorkHubAuxPanelViewKind[] = ['launcher', ...QAAP_WORK_HUB_AUX_PANEL_TAB_KINDS, ...QAAP_WORK_HUB_AUX_PANEL_KEYED_KINDS];

/** Whether a plugin tab's plugin may still be shown (installed and enabled). */
export type QaapWorkHubAuxPanelKeyAvailability = (kind: QaapWorkHubAuxPanelKeyedViewKind, key: string) => boolean;

/** Narrow storage contract so specs can pass an in-memory map. */
export interface QaapWorkHubAuxPanelStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

/** Clamp a requested panel width so both the panel and the chat column stay usable. */
export function clampQaapWorkHubAuxPanelWidth(width: number, availableWidth: number): number {
    const max = Math.max(QAAP_WORK_HUB_AUX_PANEL_MIN_WIDTH, availableWidth - QAAP_WORK_HUB_AUX_PANEL_MIN_CHAT_WIDTH);
    if (!Number.isFinite(width)) {
        return Math.min(QAAP_WORK_HUB_AUX_PANEL_DEFAULT_WIDTH, max);
    }
    return Math.round(Math.min(max, Math.max(QAAP_WORK_HUB_AUX_PANEL_MIN_WIDTH, width)));
}

/** Tab list, active tab and recently-closed history of the desktop right panel. */
export class QaapWorkHubAuxPanelModel {
    protected tabList: QaapWorkHubAuxPanelTab[] = [];
    protected activeTabId: string | undefined;
    protected closed: QaapWorkHubAuxPanelClosedTab[] = [];
    /** Tab titles set at runtime (a side chat is named after its first message). Not persisted. */
    protected readonly titles = new Map<string, string>();
    protected nextId = 1;

    open = false;
    width = QAAP_WORK_HUB_AUX_PANEL_DEFAULT_WIDTH;
    maximized = false;

    constructor(protected readonly now: () => number = () => Date.now()) { }

    get tabs(): readonly QaapWorkHubAuxPanelTab[] {
        return this.tabList;
    }

    get activeTab(): QaapWorkHubAuxPanelTab | undefined {
        return this.tabList.find(tab => tab.id === this.activeTabId);
    }

    get recentlyClosed(): readonly QaapWorkHubAuxPanelClosedTab[] {
        return this.closed;
    }

    /** Opening an empty panel shows the launcher, like a fresh "New tab". */
    ensureTab(): QaapWorkHubAuxPanelTab {
        return this.activeTab ?? this.tabList[0] ?? this.addLauncher();
    }

    /** Focus the existing "New tab" or add one; there is never more than one launcher. */
    addLauncher(): QaapWorkHubAuxPanelTab {
        const existing = this.tabList.find(candidate => candidate.kind === 'launcher');
        if (existing) {
            this.activeTabId = existing.id;
            return existing;
        }
        const tab = this.createTab('launcher');
        this.tabList.push(tab);
        this.activeTabId = tab.id;
        return tab;
    }

    /**
     * Show a surface. Each surface is a single live widget, so a kind appears at
     * most once: an open tab of that kind is focused, an active launcher turns
     * into the view (like picking from a browser's new-tab page), and otherwise
     * a tab is appended. A keyed view (a plugin) is one tab per `key`: its kind and key
     * must both match.
     */
    openView(kind: QaapWorkHubAuxPanelTabKind, key?: string): QaapWorkHubAuxPanelTab {
        const keyed = isQaapWorkHubAuxPanelKeyedKind(kind);
        const tabKey = keyed ? key ?? '' : undefined;
        const sameView = (candidate: { readonly kind: QaapWorkHubAuxPanelViewKind; readonly key?: string }): boolean =>
            candidate.kind === kind && (!keyed || candidate.key === tabKey);
        this.closed = this.closed.filter(entry => !sameView(entry));
        const existing = this.tabList.find(sameView);
        if (existing) {
            this.activeTabId = existing.id;
            return existing;
        }
        const tab = this.createTab(kind, tabKey);
        const active = this.activeTab;
        if (active?.kind === 'launcher') {
            this.tabList.splice(this.tabList.indexOf(active), 1, tab);
        } else {
            this.tabList.push(tab);
        }
        this.activeTabId = tab.id;
        return tab;
    }

    /** Names a tab at runtime, or clears the name with `undefined` so the kind's label shows again. */
    setTabTitle(id: string, title: string | undefined): void {
        if (title) {
            this.titles.set(id, title);
        } else {
            this.titles.delete(id);
        }
    }

    /**
     * The runtime name of a tab, or `undefined` when its kind's label applies. Only side chats are named:
     * a title can never be shown on another kind's tab (Browser, Changes, ...), whatever the map holds.
     */
    tabTitle(id: string): string | undefined {
        const tab = this.tabList.find(entry => entry.id === id);
        return tab?.kind === 'side-chat' ? this.titles.get(id) : undefined;
    }

    activate(id: string): QaapWorkHubAuxPanelTab | undefined {
        const tab = this.tabList.find(entry => entry.id === id);
        if (tab) {
            this.activeTabId = tab.id;
        }
        return tab;
    }

    /**
     * Close a tab and return the tab that becomes active (the right neighbour,
     * else the left one), or `undefined` when the panel ran out of tabs.
     */
    closeTab(id: string): QaapWorkHubAuxPanelTab | undefined {
        const index = this.tabList.findIndex(tab => tab.id === id);
        if (index < 0) {
            return this.activeTab;
        }
        const [removed] = this.tabList.splice(index, 1);
        this.titles.delete(removed.id);
        this.rememberClosed(removed);
        if (this.activeTabId === id) {
            const next = this.tabList[Math.min(index, this.tabList.length - 1)];
            this.activeTabId = next?.id;
        }
        return this.activeTab;
    }

    /** Reopen the most recently closed tab of `kind` (or the latest one). A keyed kind also needs its `key`. */
    reopenClosed(kind?: QaapWorkHubAuxPanelTabKind, key?: string): QaapWorkHubAuxPanelTab | undefined {
        const entry = kind
            ? this.closed.find(candidate => candidate.kind === kind && (!isQaapWorkHubAuxPanelKeyedKind(kind) || candidate.key === key))
            : this.closed[0];
        return entry ? this.openView(entry.kind, entry.key) : undefined;
    }

    /**
     * Drops the plugin tabs (open and recently closed) whose plugin is no longer installed and enabled. The panel calls
     * it once the plugin list arrives, since a restored snapshot is read before the list is known.
     */
    prune(isAvailable: QaapWorkHubAuxPanelKeyAvailability): void {
        const unavailable = (tab: { readonly kind: QaapWorkHubAuxPanelViewKind; readonly key?: string }): boolean =>
            isQaapWorkHubAuxPanelKeyedKind(tab.kind) && !isAvailable(tab.kind, tab.key ?? '');
        this.closed = this.closed.filter(entry => !unavailable(entry));
        const activeId = this.activeTabId;
        const activeIndex = this.tabList.findIndex(tab => tab.id === activeId);
        this.tabList = this.tabList.filter(tab => !unavailable(tab));
        this.titles.forEach((_, id) => {
            if (!this.tabList.some(tab => tab.id === id)) {
                this.titles.delete(id);
            }
        });
        if (!this.tabList.some(tab => tab.id === activeId)) {
            this.activeTabId = this.tabList[Math.min(Math.max(activeIndex, 0), this.tabList.length - 1)]?.id;
        }
    }

    /** Case-insensitive match of open and recently closed tabs against their labels. */
    search(query: string, labelOf: (kind: QaapWorkHubAuxPanelViewKind, key?: string) => string): {
        open: QaapWorkHubAuxPanelTab[];
        recentlyClosed: QaapWorkHubAuxPanelClosedTab[];
    } {
        const needle = query.trim().toLocaleLowerCase();
        const matches = (kind: QaapWorkHubAuxPanelViewKind, key?: string): boolean => !needle || labelOf(kind, key).toLocaleLowerCase().includes(needle);
        return {
            open: this.tabList.filter(tab => matches(tab.kind, tab.key)),
            recentlyClosed: this.closed.filter(entry => matches(entry.kind, entry.key)),
        };
    }

    snapshot(): QaapWorkHubAuxPanelSnapshot {
        const active = this.activeTab;
        return {
            open: this.open,
            width: this.width,
            maximized: this.maximized,
            tabs: this.tabList.map((tab): QaapWorkHubAuxPanelSnapshotTab => tab.key !== undefined ? { kind: 'plugin', key: tab.key } : tab.kind),
            activeIndex: active ? this.tabList.indexOf(active) : -1,
            recentlyClosed: [...this.closed],
        };
    }

    /**
     * Restores a snapshot. Old snapshots hold bare kinds and restore as before; a keyed tab is `{ kind, key }`. With
     * `isAvailable`, plugin tabs whose plugin is gone are dropped here (see {@link prune} for later checks).
     */
    restore(snapshot: Partial<QaapWorkHubAuxPanelSnapshot> | undefined, isAvailable?: QaapWorkHubAuxPanelKeyAvailability): void {
        if (!snapshot || typeof snapshot !== 'object') {
            return;
        }
        this.open = snapshot.open === true;
        this.maximized = snapshot.maximized === true;
        if (typeof snapshot.width === 'number' && Number.isFinite(snapshot.width)) {
            this.width = snapshot.width;
        }
        const seen = new Set<string>();
        const items: readonly unknown[] = Array.isArray(snapshot.tabs) ? snapshot.tabs : [];
        this.tabList = [];
        // Restored tabs get new ids: titles keyed by the old ids must not reach them.
        this.titles.clear();
        for (const item of items) {
            const stored = QaapWorkHubAuxPanelModel.parseSnapshotTab(item);
            if (!stored) {
                continue;
            }
            const identity = `${stored.kind}\u0000${stored.key ?? ''}`;
            if (seen.has(identity)) {
                continue;
            }
            if (stored.key !== undefined && isAvailable && !isAvailable(stored.kind as QaapWorkHubAuxPanelKeyedViewKind, stored.key)) {
                continue;
            }
            seen.add(identity);
            this.tabList.push(this.createTab(stored.kind, stored.key));
        }
        const activeIndex = typeof snapshot.activeIndex === 'number' ? snapshot.activeIndex : -1;
        this.activeTabId = (this.tabList[activeIndex] ?? this.tabList[0])?.id;
        const closed = Array.isArray(snapshot.recentlyClosed) ? snapshot.recentlyClosed : [];
        this.closed = closed
            .filter(entry => !!entry && typeof entry.closedAt === 'number' && QaapWorkHubAuxPanelModel.isClosedKind(entry.kind, entry.key))
            .filter(entry => !isQaapWorkHubAuxPanelKeyedKind(entry.kind) || !isAvailable || isAvailable(entry.kind, entry.key ?? ''))
            .map(entry => isQaapWorkHubAuxPanelKeyedKind(entry.kind)
                ? { kind: entry.kind, key: entry.key, closedAt: entry.closedAt }
                : { kind: entry.kind, closedAt: entry.closedAt })
            .slice(0, QAAP_WORK_HUB_AUX_PANEL_RECENT_LIMIT);
    }

    /** One stored tab as `{ kind, key? }`, or `undefined` for anything the model does not know. */
    protected static parseSnapshotTab(item: unknown): { kind: QaapWorkHubAuxPanelViewKind; key?: string } | undefined {
        if (typeof item === 'string') {
            return VIEW_KINDS.includes(item as QaapWorkHubAuxPanelViewKind) && !isQaapWorkHubAuxPanelKeyedKind(item as QaapWorkHubAuxPanelViewKind)
                ? { kind: item as QaapWorkHubAuxPanelViewKind }
                : undefined;
        }
        if (item && typeof item === 'object') {
            const { kind, key } = item as { kind?: unknown; key?: unknown };
            if (kind === 'plugin' && typeof key === 'string' && key.length > 0) {
                return { kind, key };
            }
        }
        return undefined;
    }

    /** Whether a stored recently-closed entry names a kind the panel can reopen (a keyed kind needs its key). */
    protected static isClosedKind(kind: unknown, key: unknown): kind is QaapWorkHubAuxPanelTabKind {
        if (typeof kind !== 'string') {
            return false;
        }
        if ((QAAP_WORK_HUB_AUX_PANEL_TAB_KINDS as readonly string[]).includes(kind)) {
            return true;
        }
        return isQaapWorkHubAuxPanelKeyedKind(kind as QaapWorkHubAuxPanelViewKind) && typeof key === 'string' && key.length > 0;
    }

    /** Remembers a closed tab (a launcher is not remembered), keeping one entry per view. */
    protected rememberClosed(removed: QaapWorkHubAuxPanelTab): void {
        if (removed.kind === 'launcher') {
            return;
        }
        const sameView = (entry: QaapWorkHubAuxPanelClosedTab): boolean => entry.kind === removed.kind && entry.key === removed.key;
        this.closed = [
            { kind: removed.kind, ...(removed.key !== undefined ? { key: removed.key } : {}), closedAt: this.now() },
            ...this.closed.filter(entry => !sameView(entry)),
        ].slice(0, QAAP_WORK_HUB_AUX_PANEL_RECENT_LIMIT);
    }

    save(storage: QaapWorkHubAuxPanelStorage | undefined): void {
        try {
            storage?.setItem(QAAP_WORK_HUB_AUX_PANEL_STORAGE_KEY, JSON.stringify(this.snapshot()));
        } catch {
            /* private browsing / quota */
        }
    }

    /**
     * Restores the snapshot of this browser tab. `firstOpenViews` are the views a tab that has no snapshot yet
     * opens with: the panel starts open on them and the last one is the active tab (the SSH window starts with
     * Files and Terminal, on the Terminal). A snapshot, even one saying the panel is closed, wins over them, so
     * closing the panel is remembered across reloads.
     */
    load(
        storage: QaapWorkHubAuxPanelStorage | undefined,
        firstOpenViews: readonly QaapWorkHubAuxPanelTabKind[] = [],
        isAvailable?: QaapWorkHubAuxPanelKeyAvailability,
    ): void {
        let stored = false;
        try {
            const raw = storage?.getItem(QAAP_WORK_HUB_AUX_PANEL_STORAGE_KEY);
            if (raw) {
                stored = true;
                this.restore(JSON.parse(raw), isAvailable);
            }
        } catch {
            /* corrupt entry: keep defaults */
        }
        if (!stored && firstOpenViews.length > 0) {
            this.open = true;
            for (const kind of firstOpenViews) {
                this.openView(kind);
            }
        }
    }

    protected createTab(kind: QaapWorkHubAuxPanelViewKind, key?: string): QaapWorkHubAuxPanelTab {
        return key !== undefined ? { id: `aux-${this.nextId++}`, kind, key } : { id: `aux-${this.nextId++}`, kind };
    }
}
