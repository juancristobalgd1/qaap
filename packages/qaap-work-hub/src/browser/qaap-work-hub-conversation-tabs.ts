// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { createWorkHubAddActionsIcon } from '@theia/qaap-adapters/lib/browser/qaap-lucide-icons';

/**
 * Open-conversation tabs of the Work Hub header (multi-chat, like a browser tab strip).
 *
 * A tab is either a saved conversation (`conversation`) or a "New chat" tab (`new`): the idle
 * composer before its first send. Clicking "+" opens a fresh New chat tab right next to the active
 * tab (just like a browser), and whatever opens a conversation (sidebar row, search, a notification)
 * calls {@link QaapConversationTabsModel.syncActive}, which focuses that conversation's tab, turns
 * the active New chat tab into it, or opens it in a new tab next to the active one.
 */
export type QaapConversationTab =
    | { readonly kind: 'conversation'; readonly id: string; readonly pinned?: true }
    | { readonly kind: 'new'; readonly id?: string; readonly pinned?: true };

/** Class of the Work Hub panel embedded in the IDE's right panel, which has no tab strip. */
export const QAAP_WORK_HUB_CHAT_VIEW_PANEL_CLASS = 'qaap-work-hub-chat-view-panel';

export const QAAP_CONVERSATION_TABS_MAX = 10;
const NEW_TAB_KEY = 'new';
const STORAGE_KEY = 'qaap.workHub.conversationTabs';
/** How long the transcript must stay on the idle composer before the strip treats it as a New chat. */
const IDLE_SETTLE_MS = 450;
/** Tolerance (px) for deciding whether the horizontal tab list has overflow on either edge. */
const SCROLL_FADE_EPSILON_PX = 1;
/** Closed conversation tabs remembered for "Reopen closed tab". */
const CLOSED_TABS_MAX = 10;
/** How long a touch must stay on a tab to open its menu (mobile has no right click). */
const LONG_PRESS_MS = 500;
/** A touch that moves more than this (px) is a scroll or a drag, not a long press. */
const LONG_PRESS_SLOP_PX = 10;

export function qaapConversationTabKey(tab: QaapConversationTab): string {
    if (tab.kind === 'conversation') {
        return `conversation:${tab.id}`;
    }
    return tab.id ? `${NEW_TAB_KEY}:${tab.id}` : NEW_TAB_KEY;
}

/** The same tab, pinned or not. */
export function withConversationTabPinned(tab: QaapConversationTab, pinned: boolean): QaapConversationTab {
    if (tab.kind === 'conversation') {
        return pinned ? { kind: 'conversation', id: tab.id, pinned: true } : { kind: 'conversation', id: tab.id };
    }
    const id = tab.id ? { id: tab.id } : {};
    return pinned ? { kind: 'new', ...id, pinned: true } : { kind: 'new', ...id };
}

export interface QaapConversationTabsScrollFades {
    readonly left: boolean;
    readonly right: boolean;
}

/** Which edges of the horizontal tab list have hidden tabs scrolled out of view. */
export function computeConversationTabsScrollFades(
    scrollLeft: number,
    clientWidth: number,
    scrollWidth: number,
): QaapConversationTabsScrollFades {
    if (clientWidth <= 0 || scrollWidth <= clientWidth + SCROLL_FADE_EPSILON_PX) {
        return { left: false, right: false };
    }
    return {
        left: scrollLeft > SCROLL_FADE_EPSILON_PX,
        right: scrollLeft + clientWidth < scrollWidth - SCROLL_FADE_EPSILON_PX,
    };
}

interface QaapClosedConversationTab {
    readonly id: string;
    /** Where it was, so reopening puts it back in place. */
    readonly index: number;
}

interface StoredConversationTabs {
    readonly tabs: readonly QaapConversationTab[];
    readonly active?: string;
    readonly closed?: readonly QaapClosedConversationTab[];
}

/** What a bulk close removed, and whether the active tab was among them. */
export interface QaapConversationTabsCloseResult {
    readonly closed: readonly QaapConversationTab[];
    readonly activeChanged: boolean;
}

/** The tab list and the active tab; pure, so the rules are specced without a DOM. */
export class QaapConversationTabsModel {
    protected list: QaapConversationTab[] = [];
    protected activeKey: string | undefined;
    protected nextNewTabSeq = 1;
    /** Most recently closed conversation tabs, newest last. */
    protected closedTabs: QaapClosedConversationTab[] = [];

    constructor(protected readonly max = QAAP_CONVERSATION_TABS_MAX) { }

    get tabs(): readonly QaapConversationTab[] {
        return this.list;
    }

    get active(): string | undefined {
        return this.activeKey;
    }

    /**
     * Opens a fresh "New chat" tab immediately next to the active tab and focuses it.
     * Used by the strip's "+" button so every click adds a new tab even if one is already open.
     */
    openNewTab(): string {
        const tab: QaapConversationTab = { kind: 'new', id: this.allocateNewTabId() };
        const key = qaapConversationTabKey(tab);
        this.insertAfterActive(tab);
        this.activeKey = key;
        this.trim();
        return key;
    }

    /** "New tab to the right": a fresh New chat tab right after `key` (after the pinned tabs at least), focused. */
    openNewTabAfter(key: string): string {
        const tab: QaapConversationTab = { kind: 'new', id: this.allocateNewTabId() };
        const newKey = qaapConversationTabKey(tab);
        this.insertAt(this.indexOf(key) + 1, tab);
        this.activeKey = newKey;
        this.trim();
        return newKey;
    }

    /** "Duplicate": opens `conversationId` (the copy) right after `key` and focuses it. */
    openConversationAfter(key: string, conversationId: string): string {
        const tab: QaapConversationTab = { kind: 'conversation', id: conversationId };
        const newKey = qaapConversationTabKey(tab);
        if (this.indexOf(newKey) < 0) {
            this.insertAt(this.indexOf(key) + 1, tab);
        }
        this.activeKey = newKey;
        this.trim();
        return newKey;
    }

    isPinned(key: string): boolean {
        return this.list[this.indexOf(key)]?.pinned === true;
    }

    /**
     * Pins (or unpins) a tab. Pinned tabs sit at the left in the order they were pinned, have no close button and
     * survive "Close other tabs", "Close tabs to the right" and the tab cap.
     */
    setPinned(key: string, pinned: boolean): boolean {
        const index = this.indexOf(key);
        if (index < 0 || (this.list[index].pinned === true) === pinned) {
            return false;
        }
        const [tab] = this.list.splice(index, 1);
        // Pinning appends to the pinned block; unpinning puts the tab first among the unpinned ones.
        this.list.splice(this.pinnedCount(), 0, withConversationTabPinned(tab, pinned));
        return true;
    }

    /** Unpinned tabs other than `key`: what "Close other tabs" would close. */
    countClosableOthers(key: string): number {
        return this.list.filter(tab => !tab.pinned && qaapConversationTabKey(tab) !== key).length;
    }

    /** Unpinned tabs right of `key`: what "Close tabs to the right" would close. */
    countClosableToRight(key: string): number {
        const index = this.indexOf(key);
        return index < 0 ? 0 : this.list.slice(index + 1).filter(tab => !tab.pinned).length;
    }

    /** Closes every unpinned tab but `key`; `key` becomes active when the active tab was closed. */
    closeOthers(key: string): QaapConversationTabsCloseResult {
        return this.closeWhere(key, (tab, index, keyIndex) => index !== keyIndex);
    }

    /** Closes the unpinned tabs right of `key`; `key` becomes active when the active tab was closed. */
    closeToRight(key: string): QaapConversationTabsCloseResult {
        return this.closeWhere(key, (tab, index, keyIndex) => index > keyIndex);
    }

    /** True when "Reopen closed tab" has something to bring back. */
    canReopenClosed(isAvailable: (conversationId: string) => boolean): boolean {
        return this.closedTabs.some(entry => isAvailable(entry.id) && this.indexOf(qaapConversationTabKey({ kind: 'conversation', id: entry.id })) < 0);
    }

    /**
     * Brings back the most recently closed conversation tab that still exists and is not open, where it was, and
     * focuses it. Entries for deleted or already open conversations are dropped on the way.
     */
    reopenClosed(isAvailable: (conversationId: string) => boolean): QaapConversationTab | undefined {
        while (this.closedTabs.length) {
            const entry = this.closedTabs.pop()!;
            const tab: QaapConversationTab = { kind: 'conversation', id: entry.id };
            const key = qaapConversationTabKey(tab);
            if (!isAvailable(entry.id) || this.indexOf(key) >= 0) {
                continue;
            }
            this.insertAt(Math.min(entry.index, this.list.length), tab);
            this.activeKey = key;
            this.trim();
            return tab;
        }
        return undefined;
    }

    /** Focuses an already-open tab by key (for switching between New chat tabs or conversations). */
    activateKey(key: string): boolean {
        if (this.indexOf(key) < 0 || this.activeKey === key) {
            return false;
        }
        this.activeKey = key;
        return true;
    }

    /**
     * The transcript now shows `conversationId` (or the idle New chat composer when undefined).
     * Returns true when the strip changed.
     */
    syncActive(conversationId: string | undefined): boolean {
        const before = this.signature();
        if (conversationId === undefined) {
            const currentIndex = this.indexOf(this.activeKey);
            if (currentIndex >= 0 && this.list[currentIndex].kind === 'new') {
                // Already on a New chat tab: keep it active instead of jumping or spawning another.
                this.trim();
                return before !== this.signature();
            }
            const existingNew = this.list.find(tab => tab.kind === 'new');
            if (existingNew) {
                this.activeKey = qaapConversationTabKey(existingNew);
            } else {
                const tab: QaapConversationTab = { kind: 'new' };
                this.insertAfterActive(tab);
                this.activeKey = qaapConversationTabKey(tab);
            }
        } else {
            const key = qaapConversationTabKey({ kind: 'conversation', id: conversationId });
            if (!this.list.some(tab => qaapConversationTabKey(tab) === key)) {
                const index = this.indexOf(this.activeKey);
                if (index >= 0 && this.list[index].kind === 'new') {
                    // The active New chat tab's first send (or a pick made from it) becomes that conversation.
                    this.list[index] = withConversationTabPinned({ kind: 'conversation', id: conversationId }, this.list[index].pinned === true);
                } else {
                    this.insertAfterActive({ kind: 'conversation', id: conversationId });
                }
            }
            this.activeKey = key;
        }
        this.trim();
        return before !== this.signature();
    }

    /**
     * Removes the tab `key`. When it was the active one, returns the tab to show next (right neighbour,
     * else left); `undefined` means nothing is left, so the caller opens a New chat.
     */
    close(key: string): { readonly next?: QaapConversationTab; readonly wasActive: boolean } {
        const index = this.indexOf(key);
        if (index < 0) {
            return { wasActive: false };
        }
        const wasActive = this.activeKey === key;
        this.rememberClosed(this.list[index], index);
        this.list.splice(index, 1);
        if (!wasActive) {
            return { wasActive };
        }
        const next = this.list[index] ?? this.list[index - 1];
        this.activeKey = next ? qaapConversationTabKey(next) : undefined;
        return { next, wasActive };
    }

    /** Drops conversation tabs whose conversation no longer exists (deleted elsewhere). */
    prune(exists: (conversationId: string) => boolean): boolean {
        const before = this.list.length;
        this.list = this.list.filter(tab => tab.kind === 'new' || exists(tab.id));
        if (this.activeKey && this.indexOf(this.activeKey) < 0) {
            this.activeKey = this.list[0] ? qaapConversationTabKey(this.list[0]) : undefined;
        }
        return this.list.length !== before;
    }

    toJSON(): StoredConversationTabs {
        return { tabs: this.list, active: this.activeKey, closed: this.closedTabs };
    }

    restore(stored: unknown): void {
        const value = stored as Partial<StoredConversationTabs> | undefined;
        if (!value || !Array.isArray(value.tabs)) {
            return;
        }
        const tabs: QaapConversationTab[] = [];
        const seen = new Set<string>();
        for (const raw of value.tabs as unknown[]) {
            const tab = raw as Partial<{ kind: string; id: unknown }> | undefined;
            const base: QaapConversationTab | undefined = tab?.kind === 'new'
                ? (typeof tab.id === 'string' && tab.id ? { kind: 'new', id: tab.id } : { kind: 'new' })
                : tab?.kind === 'conversation' && typeof tab.id === 'string' && tab.id
                    ? { kind: 'conversation', id: tab.id }
                    : undefined;
            const parsed = base && (raw as { pinned?: unknown }).pinned === true ? { ...base, pinned: true as const } : base;
            if (parsed && !seen.has(qaapConversationTabKey(parsed))) {
                seen.add(qaapConversationTabKey(parsed));
                tabs.push(parsed);
            }
        }
        // Pinned tabs first, each group in its stored order.
        this.list = [...tabs.filter(tab => tab.pinned), ...tabs.filter(tab => !tab.pinned)].slice(0, this.max);
        this.closedTabs = Array.isArray(value.closed)
            ? (value.closed as unknown[])
                .map(entry => entry as Partial<QaapClosedConversationTab> | undefined)
                .filter((entry): entry is QaapClosedConversationTab => typeof entry?.id === 'string' && !!entry.id
                    && typeof entry.index === 'number' && Number.isInteger(entry.index) && entry.index >= 0)
                .slice(-CLOSED_TABS_MAX)
            : [];
        this.activeKey = typeof value.active === 'string' && seen.has(value.active) ? value.active : undefined;
        this.advanceNewTabSeq();
    }

    protected allocateNewTabId(): string {
        let candidate = String(this.nextNewTabSeq++);
        while (this.indexOf(`${NEW_TAB_KEY}:${candidate}`) >= 0) {
            candidate = String(this.nextNewTabSeq++);
        }
        return candidate;
    }

    protected advanceNewTabSeq(): void {
        for (const tab of this.list) {
            if (tab.kind === 'new' && tab.id) {
                const parsed = Number(tab.id);
                if (Number.isInteger(parsed) && parsed >= this.nextNewTabSeq) {
                    this.nextNewTabSeq = parsed + 1;
                }
            }
        }
    }

    protected insertAfterActive(tab: QaapConversationTab): void {
        const index = this.indexOf(this.activeKey);
        this.insertAt(index >= 0 ? index + 1 : this.list.length, tab);
    }

    /** Inserts an unpinned tab at `index`, never inside the pinned block. */
    protected insertAt(index: number, tab: QaapConversationTab): void {
        const at = Math.max(tab.pinned ? 0 : this.pinnedCount(), Math.min(index < 0 ? this.list.length : index, this.list.length));
        this.list.splice(at, 0, tab);
    }

    protected pinnedCount(): number {
        let count = 0;
        while (count < this.list.length && this.list[count].pinned) {
            count++;
        }
        return count;
    }

    protected closeWhere(key: string, closes: (tab: QaapConversationTab, index: number, keyIndex: number) => boolean): QaapConversationTabsCloseResult {
        const keyIndex = this.indexOf(key);
        if (keyIndex < 0) {
            return { closed: [], activeChanged: false };
        }
        const closed: QaapConversationTab[] = [];
        const kept: QaapConversationTab[] = [];
        this.list.forEach((tab, index) => {
            if (!tab.pinned && closes(tab, index, keyIndex)) {
                closed.push(tab);
                this.rememberClosed(tab, index);
            } else {
                kept.push(tab);
            }
        });
        this.list = kept;
        const activeChanged = this.activeKey !== undefined && this.indexOf(this.activeKey) < 0;
        if (activeChanged) {
            this.activeKey = key;
        }
        return { closed, activeChanged };
    }

    /** Only conversations are worth reopening: a closed New chat tab had nothing in it. */
    protected rememberClosed(tab: QaapConversationTab | undefined, index: number): void {
        if (tab?.kind !== 'conversation') {
            return;
        }
        this.closedTabs = [...this.closedTabs.filter(entry => entry.id !== tab.id), { id: tab.id, index }].slice(-CLOSED_TABS_MAX);
    }

    /** Over the cap, the leftmost tabs that are neither active nor pinned go first. */
    protected trim(): void {
        while (this.list.length > this.max) {
            let victim = this.list.findIndex(tab => !tab.pinned && qaapConversationTabKey(tab) !== this.activeKey);
            if (victim < 0) {
                victim = this.list.findIndex(tab => qaapConversationTabKey(tab) !== this.activeKey);
            }
            this.list.splice(victim, 1);
        }
    }

    protected indexOf(key: string | undefined): number {
        return key === undefined ? -1 : this.list.findIndex(tab => qaapConversationTabKey(tab) === key);
    }

    protected signature(): string {
        return `${this.activeKey ?? ''}|${this.list.map(tab => `${qaapConversationTabKey(tab)}${tab.pinned ? '*' : ''}`).join(',')}`;
    }
}

export interface QaapConversationTabInfo {
    readonly title: string;
    readonly streaming?: boolean;
    readonly unread?: boolean;
}

export interface QaapWorkHubConversationTabsHost {
    /** Id of the conversation the transcript shows; undefined on the idle New chat composer. */
    activeConversationId(): string | undefined;
    /** Title and status for a tab, or undefined while the conversation list does not know it (yet). */
    describeConversation(conversationId: string): QaapConversationTabInfo | undefined;
    /** True when the conversation was deleted (here or on another device), so its tab goes away. */
    isConversationDeleted(conversationId: string): boolean;
    openConversation(conversationId: string): void | Promise<void>;
    /**
     * Asked once the conversation list knows the tab a reload would reopen: false keeps it in the strip but
     * lands on New chat (e.g. the URL named another project's workspace). Absent means true.
     */
    shouldRestoreConversation?(conversationId: string): boolean;
    openNewChat(): void | Promise<void>;
    /** Forks the conversation for the tab menu's "Duplicate" and returns the copy's id (undefined if it failed). */
    duplicateConversation?(conversationId: string): Promise<string | undefined>;
}

/** What the Work Hub tab commands (keyboard, palette) ask the strip to do. */
export type QaapConversationTabsAction = 'new' | 'close' | 'reopen' | 'next' | 'previous';

/** One row of a tab's context menu. */
interface QaapConversationTabMenuItem {
    readonly label: string;
    readonly icon?: string;
    readonly enabled: boolean;
    readonly run: () => void | Promise<void>;
}

/** How long a reload waits for the previously active conversation before settling on New chat. */
const RESTORE_ACTIVE_TIMEOUT_MS = 20_000;
/** How often the strip looks again while it waits for that conversation. */
const RESTORE_ACTIVE_RETRY_MS = 250;

/** The tab strip (left of the header) and its "+" (new chat); one per Work Hub panel. */
export class QaapWorkHubConversationTabs {
    readonly node: HTMLElement;
    protected readonly list: HTMLElement;
    protected readonly newButton: HTMLButtonElement;
    protected readonly model = new QaapConversationTabsModel();
    protected idleSyncTimer: ReturnType<typeof setTimeout> | undefined;
    protected scrollFadeFrame: number | undefined;
    /** The tabs and the active one when the strip last scrolled to it. */
    protected revealedTabs: string | undefined;
    protected listResizeObserver: ResizeObserver | undefined;
    /** "+" (or closing the last tab) asked for the idle composer: show its tab at once, no settle wait. */
    protected newChatRequested = false;
    /**
     * A conversation we are leaving (tab closed, or "+" clicked): until the transcript leaves it for the next
     * tab or New chat, intermediate renders still report it as open and must not snap back to it.
     */
    protected closingConversationId: string | undefined;
    /**
     * The conversation tab that was active when this browser tab was last left (F5 / reload): reopened once on
     * the first sync, so a reload in the middle of a turn lands back on the live thread instead of New chat.
     */
    protected pendingRestoreConversationId: string | undefined;
    /** openConversation was called for {@link pendingRestoreConversationId}. */
    protected restoreRequested = false;
    protected restoreDeadline: number | undefined;
    protected restoreRetryTimer: ReturnType<typeof setTimeout> | undefined;
    /** The open tab menu (right click, long press, or the menu key) and what removes it. */
    protected tabMenu: HTMLElement | undefined;
    protected tabMenuDispose: (() => void) | undefined;
    protected longPressTimer: ReturnType<typeof setTimeout> | undefined;
    /** A long press opened the menu: swallow the click (and the browser's own contextmenu) that follow it. */
    protected longPressOpenedAt = 0;

    constructor(protected readonly host: QaapWorkHubConversationTabsHost) {
        this.node = document.createElement('div');
        this.node.className = 'qaap-work-hub-conversation-tabs';
        this.list = document.createElement('div');
        this.list.className = 'qaap-work-hub-conversation-tabs-list';
        this.list.setAttribute('role', 'tablist');
        this.list.setAttribute('aria-label', nls.localize('qaap/workHub/conversationTabs', 'Open conversations'));
        this.list.addEventListener('wheel', event => {
            // A vertical wheel scrolls the strip sideways once tabs overflow.
            if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && this.list.scrollWidth > this.list.clientWidth) {
                this.list.scrollLeft += event.deltaY;
                event.preventDefault();
                this.syncScrollFades();
            }
        }, { passive: false });
        this.list.addEventListener('scroll', () => this.syncScrollFades(), { passive: true });
        if (typeof ResizeObserver !== 'undefined') {
            this.listResizeObserver = new ResizeObserver(() => this.syncScrollFades());
            this.listResizeObserver.observe(this.list);
        }
        this.newButton = document.createElement('button');
        this.newButton.type = 'button';
        this.newButton.className = 'theia-workbench-nav-btn qaap-work-hub-conversation-tabs-new';
        this.newButton.title = nls.localize('qaap/workHub/newConversationTab', 'New chat');
        this.newButton.setAttribute('aria-label', this.newButton.title);
        this.newButton.append(createWorkHubAddActionsIcon());
        this.newButton.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            this.openNewChatTab();
        });
        this.node.append(this.list, this.newButton);
        this.model.restore(this.readStored());
        const restoredActive = this.model.tabs.find(tab => qaapConversationTabKey(tab) === this.model.active);
        this.pendingRestoreConversationId = restoredActive?.kind === 'conversation' ? restoredActive.id : undefined;
    }

    /**
     * Follows the transcript (call on every header render) and repaints. Switching conversations passes through
     * the idle composer for a moment, so an idle transcript only moves the strip to the New chat tab once it
     * stays idle (or "+" asked for it); a conversation applies at once.
     */
    sync(): void {
        const active = this.host.activeConversationId();
        this.clearIdleSync();
        if (this.restoreActiveConversationAfterReload(active)) {
            return;
        }
        if (this.closingConversationId !== undefined) {
            if (active === this.closingConversationId) {
                this.render();
                return;
            }
            this.closingConversationId = undefined;
        }
        const activeTab = this.model.tabs.find(tab => qaapConversationTabKey(tab) === this.model.active);
        if (active === undefined && !this.newChatRequested && activeTab?.kind === 'conversation') {
            this.idleSyncTimer = setTimeout(() => {
                this.idleSyncTimer = undefined;
                if (this.host.activeConversationId() === undefined) {
                    this.apply(undefined);
                }
            }, IDLE_SETTLE_MS);
            this.render();
            return;
        }
        this.apply(active);
    }

    /**
     * First syncs after a reload: reopens the conversation that was active, unless something else is already open
     * (e.g. a notification deep link), New chat was asked for, or it was deleted meanwhile. It waits until the
     * conversation list knows the thread (opening earlier finds no project for it), then holds the tab until the
     * transcript shows it, up to {@link RESTORE_ACTIVE_TIMEOUT_MS}. True while the strip must keep waiting.
     */
    protected restoreActiveConversationAfterReload(active: string | undefined): boolean {
        const pending = this.pendingRestoreConversationId;
        if (pending === undefined) {
            return false;
        }
        if (this.restoreDeadline === undefined) {
            this.restoreDeadline = Date.now() + RESTORE_ACTIVE_TIMEOUT_MS;
        }
        const give = (): false => {
            this.pendingRestoreConversationId = undefined;
            this.restoreRequested = false;
            this.clearRestoreRetry();
            return false;
        };
        if (active !== undefined || this.newChatRequested || this.host.isConversationDeleted(pending)
            || Date.now() > this.restoreDeadline) {
            return give();
        }
        if (!this.restoreRequested && this.host.describeConversation(pending) !== undefined) {
            if (this.host.shouldRestoreConversation?.(pending) === false) {
                return give();
            }
            this.restoreRequested = true;
            void Promise.resolve()
                .then(() => this.host.openConversation(pending))
                .catch(() => undefined);
        }
        // The conversation list and the transcript arrive asynchronously: look again shortly even if nothing
        // else re-syncs the strip.
        this.scheduleRestoreRetry();
        this.render();
        return true;
    }

    protected scheduleRestoreRetry(): void {
        if (this.restoreRetryTimer !== undefined) {
            return;
        }
        this.restoreRetryTimer = setTimeout(() => {
            this.restoreRetryTimer = undefined;
            this.sync();
        }, RESTORE_ACTIVE_RETRY_MS);
    }

    protected clearRestoreRetry(): void {
        if (this.restoreRetryTimer !== undefined) {
            clearTimeout(this.restoreRetryTimer);
            this.restoreRetryTimer = undefined;
        }
    }

    dispose(): void {
        this.clearIdleSync();
        this.clearRestoreRetry();
        this.cancelLongPress();
        this.closeTabMenu();
        if (this.scrollFadeFrame !== undefined && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(this.scrollFadeFrame);
            this.scrollFadeFrame = undefined;
        }
        this.listResizeObserver?.disconnect();
        this.listResizeObserver = undefined;
        this.node.remove();
    }

    /** Updates left/right scroll-edge fade classes to reflect hidden tabs off either side. */
    syncScrollFades(): void {
        const { left, right } = computeConversationTabsScrollFades(
            this.list.scrollLeft,
            this.list.clientWidth,
            this.list.scrollWidth,
        );
        this.list.classList.toggle('qaap-mod-fade-left', left);
        this.list.classList.toggle('qaap-mod-fade-right', right);
    }

    protected scheduleScrollFadesSync(): void {
        // Reading the strip's width right after it changed forces a layout of the page, so it waits for the frame.
        if (typeof requestAnimationFrame !== 'function') {
            this.revealActiveTab();
            this.syncScrollFades();
            return;
        }
        if (this.scrollFadeFrame !== undefined && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(this.scrollFadeFrame);
        }
        this.scrollFadeFrame = requestAnimationFrame(() => {
            this.scrollFadeFrame = undefined;
            this.revealActiveTab();
            this.syncScrollFades();
        });
    }

    /** Scrolls the strip to the active tab when the tabs or the active one changed; a running task repaints its tab all the time. */
    protected revealActiveTab(): void {
        const shown = `${this.model.active ?? ''}|${this.model.tabs.map(tab => qaapConversationTabKey(tab)).join(',')}`;
        if (shown === this.revealedTabs) {
            return;
        }
        const element = this.list.querySelector<HTMLElement>(':scope > .theia-mod-active');
        element?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        // A strip that is not laid out yet cannot scroll: try again on the next render.
        this.revealedTabs = this.list.clientWidth > 0 ? shown : undefined;
    }

    protected apply(active: string | undefined): void {
        if (active === undefined) {
            this.newChatRequested = false;
        }
        this.model.syncActive(active);
        const activeBeforePrune = this.model.active;
        this.model.prune(id => !this.host.isConversationDeleted(id));
        this.store();
        if (activeBeforePrune !== undefined && this.model.active !== activeBeforePrune && active !== undefined) {
            // The open conversation was deleted (here or on another device): the transcript still shows it, so
            // open the tab the strip now marks active instead of only highlighting it.
            this.closingConversationId = active;
            const next = this.model.tabs.find(tab => qaapConversationTabKey(tab) === this.model.active);
            if (next?.kind === 'conversation') {
                void this.host.openConversation(next.id);
            } else if (next?.kind === 'new') {
                this.focusNewChat();
            } else {
                this.openNewChatTab();
                return;
            }
        }
        this.render();
    }

    /** "+" (or closing the last tab): inserts a fresh New chat tab right next to the active one at once. */
    protected openNewChatTab(): void {
        const leaving = this.host.activeConversationId();
        if (leaving !== undefined) {
            this.closingConversationId = leaving;
        }
        this.newChatRequested = true;
        this.model.openNewTab();
        this.store();
        this.render();
        void this.host.openNewChat();
    }

    /** Switches the transcript to the idle composer for an already-open New chat tab. */
    protected focusNewChat(): void {
        const leaving = this.host.activeConversationId();
        if (leaving !== undefined) {
            this.closingConversationId = leaving;
        }
        this.newChatRequested = true;
        void this.host.openNewChat();
    }

    protected clearIdleSync(): void {
        if (this.idleSyncTimer !== undefined) {
            clearTimeout(this.idleSyncTimer);
            this.idleSyncTimer = undefined;
        }
    }

    protected render(): void {
        const tabs = this.model.tabs;
        const existing = new Map<string, HTMLElement>();
        for (const child of Array.from(this.list.children)) {
            const key = (child as HTMLElement).dataset.tabKey;
            if (key) {
                existing.set(key, child as HTMLElement);
            }
        }
        const ordered: HTMLElement[] = [];
        for (const tab of tabs) {
            const key = qaapConversationTabKey(tab);
            const element = existing.get(key) ?? this.createTab(tab, key);
            existing.delete(key);
            this.paintTab(element, tab, key === this.model.active);
            ordered.push(element);
        }
        for (const stale of existing.values()) {
            stale.remove();
        }
        ordered.forEach((element, index) => {
            if (this.list.children[index] !== element) {
                this.list.insertBefore(element, this.list.children[index] ?? null);
            }
        });
        this.scheduleScrollFadesSync();
    }

    protected createTab(tab: QaapConversationTab, key: string): HTMLElement {
        const element = document.createElement('div');
        element.className = 'qaap-work-hub-conversation-tab';
        element.dataset.tabKey = key;
        element.setAttribute('role', 'tab');
        element.tabIndex = 0;
        const status = document.createElement('span');
        status.className = 'qaap-work-hub-conversation-tab-status';
        status.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.className = 'qaap-work-hub-conversation-tab-label';
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'qaap-work-hub-conversation-tab-close codicon codicon-close';
        close.title = nls.localizeByDefault('Close');
        close.setAttribute('aria-label', close.title);
        close.tabIndex = -1;
        close.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            this.closeTab(key);
        });
        // A pinned tab shows a pin where the close button was (it closes from its menu).
        const pin = document.createElement('span');
        pin.className = 'qaap-work-hub-conversation-tab-pin codicon codicon-pinned';
        pin.setAttribute('aria-hidden', 'true');
        element.addEventListener('click', event => {
            if (this.consumeLongPressClick()) {
                event.preventDefault();
                return;
            }
            this.activate(tab);
        });
        element.addEventListener('contextmenu', event => {
            event.preventDefault();
            event.stopPropagation();
            if (Date.now() - this.longPressOpenedAt < 1000) {
                // Android also fires contextmenu for the long press that already opened the menu.
                return;
            }
            this.openTabMenu(key, event.clientX, event.clientY, false);
        });
        this.bindLongPress(element, key);
        element.addEventListener('auxclick', event => {
            if (event.button === 1) {
                event.preventDefault();
                this.closeTab(key);
            }
        });
        element.addEventListener('keydown', event => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                this.activate(tab);
            } else if (event.key === 'Delete' || event.key === 'Backspace') {
                event.preventDefault();
                this.closeTab(key);
            } else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
                event.preventDefault();
                const rect = element.getBoundingClientRect();
                this.openTabMenu(key, rect.left, rect.bottom + 4, true);
            }
        });
        element.append(status, label, pin, close);
        return element;
    }

    protected paintTab(element: HTMLElement, tab: QaapConversationTab, active: boolean): void {
        const info = tab.kind === 'conversation' ? this.host.describeConversation(tab.id) : undefined;
        const title = tab.kind === 'new'
            ? nls.localize('qaap/workHub/newConversationTab', 'New chat')
            : info?.title?.trim() || nls.localize('qaap/workHub/conversationTabUntitled', 'Conversation');
        const label = element.querySelector('.qaap-work-hub-conversation-tab-label');
        if (label && label.textContent !== title) {
            label.textContent = title;
        }
        element.title = title;
        element.classList.toggle('theia-mod-active', active);
        element.classList.toggle('qaap-mod-new', tab.kind === 'new');
        element.classList.toggle('qaap-mod-pinned', !!tab.pinned);
        element.classList.toggle('qaap-mod-streaming', !!info?.streaming);
        element.classList.toggle('qaap-mod-unread', !active && !!info?.unread);
        element.setAttribute('aria-selected', String(active));
    }

    protected activate(tab: QaapConversationTab): void {
        const key = qaapConversationTabKey(tab);
        if (key === this.model.active) {
            return;
        }
        if (tab.kind === 'new') {
            this.model.activateKey(key);
            this.store();
            this.render();
            this.focusNewChat();
        } else {
            this.closingConversationId = undefined;
            this.newChatRequested = false;
            void this.host.openConversation(tab.id);
        }
    }

    protected closeTab(key: string): void {
        const closing = this.model.tabs.find(tab => qaapConversationTabKey(tab) === key);
        const { next, wasActive } = this.model.close(key);
        this.store();
        if (!wasActive) {
            this.render();
            return;
        }
        this.closingConversationId = closing?.kind === 'conversation' ? closing.id : undefined;
        if (next?.kind === 'conversation') {
            void this.host.openConversation(next.id);
            this.render();
        } else if (next?.kind === 'new') {
            this.focusNewChat();
            this.render();
        } else {
            // Nothing left: open a fresh New chat tab and return to the idle composer.
            this.openNewChatTab();
        }
    }

    /**
     * Keyboard and palette actions on the strip; the active tab is the target. Returns false when there is
     * nothing to do (no tab to close, nothing to reopen, a single tab to cycle through).
     */
    runAction(action: QaapConversationTabsAction): boolean {
        this.closeTabMenu();
        const active = this.model.active;
        switch (action) {
            case 'new':
                this.openNewChatTab();
                return true;
            case 'close':
                if (active === undefined) {
                    return false;
                }
                this.closeTab(active);
                return true;
            case 'reopen':
                if (!this.model.canReopenClosed(id => !this.host.isConversationDeleted(id))) {
                    return false;
                }
                this.reopenClosedTab();
                return true;
            case 'next':
            case 'previous': {
                const tabs = this.model.tabs;
                if (tabs.length < 2) {
                    return false;
                }
                const index = Math.max(0, tabs.findIndex(tab => qaapConversationTabKey(tab) === active));
                const step = action === 'next' ? 1 : -1;
                this.activate(tabs[(index + step + tabs.length) % tabs.length]);
                return true;
            }
        }
    }

    /** Long press on touch: mobile has no right click (and iOS fires no contextmenu event). */
    protected bindLongPress(element: HTMLElement, key: string): void {
        let startX = 0;
        let startY = 0;
        element.addEventListener('pointerdown', event => {
            if (event.pointerType === 'mouse' || event.button !== 0) {
                return;
            }
            this.cancelLongPress();
            startX = event.clientX;
            startY = event.clientY;
            this.longPressTimer = setTimeout(() => {
                this.longPressTimer = undefined;
                this.longPressOpenedAt = Date.now();
                this.openTabMenu(key, startX, startY, false);
            }, LONG_PRESS_MS);
        });
        element.addEventListener('pointermove', event => {
            if (this.longPressTimer !== undefined && Math.hypot(event.clientX - startX, event.clientY - startY) > LONG_PRESS_SLOP_PX) {
                this.cancelLongPress();
            }
        });
        for (const type of ['pointerup', 'pointercancel', 'pointerleave'] as const) {
            element.addEventListener(type, () => this.cancelLongPress());
        }
    }

    protected cancelLongPress(): void {
        if (this.longPressTimer !== undefined) {
            clearTimeout(this.longPressTimer);
            this.longPressTimer = undefined;
        }
    }

    /** The click that ends a long press must not also switch tabs. */
    protected consumeLongPressClick(): boolean {
        if (this.longPressOpenedAt && Date.now() - this.longPressOpenedAt < 1500) {
            this.longPressOpenedAt = 0;
            return true;
        }
        return false;
    }

    protected tabMenuItems(key: string): (QaapConversationTabMenuItem | 'separator')[] {
        const tab = this.model.tabs.find(candidate => qaapConversationTabKey(candidate) === key);
        const pinned = this.model.isPinned(key);
        const canDuplicate = tab?.kind === 'new' || !!this.host.duplicateConversation;
        return [
            {
                label: nls.localize('qaap/workHub/tabMenuNewTabRight', 'New tab to the right'),
                icon: 'codicon-add',
                enabled: true,
                run: () => this.openNewTabRight(key),
            },
            {
                label: nls.localize('qaap/workHub/tabMenuDuplicate', 'Duplicate'),
                icon: 'codicon-copy',
                enabled: canDuplicate,
                run: () => this.duplicateTab(key),
            },
            {
                label: pinned ? nls.localize('qaap/workHub/tabMenuUnpin', 'Unpin') : nls.localize('qaap/workHub/tabMenuPin', 'Pin'),
                icon: pinned ? 'codicon-pinned' : 'codicon-pin',
                enabled: true,
                run: () => this.togglePin(key),
            },
            'separator',
            {
                label: nls.localize('qaap/workHub/tabMenuClose', 'Close tab'),
                icon: 'codicon-close',
                enabled: true,
                run: () => this.closeTab(key),
            },
            {
                label: nls.localize('qaap/workHub/tabMenuCloseOthers', 'Close other tabs'),
                enabled: this.model.countClosableOthers(key) > 0,
                run: () => this.closeOtherTabs(key, 'others'),
            },
            {
                label: nls.localize('qaap/workHub/tabMenuCloseRight', 'Close tabs to the right'),
                enabled: this.model.countClosableToRight(key) > 0,
                run: () => this.closeOtherTabs(key, 'right'),
            },
            'separator',
            {
                label: nls.localize('qaap/workHub/tabMenuReopenClosed', 'Reopen closed tab'),
                icon: 'codicon-history',
                enabled: this.model.canReopenClosed(id => !this.host.isConversationDeleted(id)),
                run: () => this.reopenClosedTab(),
            },
        ];
    }

    /** Opens the tab's menu at (x, y), kept inside the window; `keyboard` focuses its first item. */
    protected openTabMenu(key: string, x: number, y: number, keyboard: boolean): void {
        this.closeTabMenu();
        if (!this.model.tabs.some(tab => qaapConversationTabKey(tab) === key)) {
            return;
        }
        const doc = this.node.ownerDocument;
        const view = doc.defaultView ?? window;
        const menu = doc.createElement('div');
        menu.className = 'qaap-work-hub-conversation-tab-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('aria-label', nls.localize('qaap/workHub/tabMenu', 'Tab actions'));
        menu.tabIndex = -1;
        const buttons: HTMLButtonElement[] = [];
        for (const item of this.tabMenuItems(key)) {
            if (item === 'separator') {
                const separator = doc.createElement('div');
                separator.className = 'qaap-work-hub-conversation-tab-menu-separator';
                separator.setAttribute('role', 'separator');
                menu.append(separator);
                continue;
            }
            const button = doc.createElement('button');
            button.type = 'button';
            button.className = 'qaap-work-hub-conversation-tab-menu-item';
            button.setAttribute('role', 'menuitem');
            button.disabled = !item.enabled;
            button.setAttribute('aria-disabled', String(!item.enabled));
            const icon = doc.createElement('span');
            icon.className = `qaap-work-hub-conversation-tab-menu-icon codicon ${item.icon ?? ''}`.trim();
            icon.setAttribute('aria-hidden', 'true');
            const text = doc.createElement('span');
            text.className = 'qaap-work-hub-conversation-tab-menu-label';
            text.textContent = item.label;
            button.append(icon, text);
            button.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                if (!item.enabled) {
                    return;
                }
                this.closeTabMenu();
                void item.run();
            });
            buttons.push(button);
            menu.append(button);
        }
        doc.body.append(menu);
        const width = menu.offsetWidth;
        const height = menu.offsetHeight;
        const margin = 8;
        menu.style.left = `${Math.max(margin, Math.min(x, view.innerWidth - width - margin))}px`;
        menu.style.top = `${Math.max(margin, Math.min(y, view.innerHeight - height - margin))}px`;
        const enabled = (): HTMLButtonElement[] => buttons.filter(button => !button.disabled);
        const onKeydown = (event: KeyboardEvent): void => {
            const items = enabled();
            const index = items.indexOf(doc.activeElement as HTMLButtonElement);
            if (event.key === 'Escape') {
                event.preventDefault();
                this.closeTabMenu();
                (Array.from(this.list.children) as HTMLElement[]).find(child => child.dataset.tabKey === key)?.focus();
            } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                const step = event.key === 'ArrowDown' ? 1 : -1;
                items[(index + step + items.length) % items.length]?.focus();
            } else if (event.key === 'Home' || event.key === 'End') {
                event.preventDefault();
                (event.key === 'Home' ? items[0] : items[items.length - 1])?.focus();
            } else if (event.key === 'Tab') {
                event.preventDefault();
                this.closeTabMenu();
            }
        };
        const onOutside = (event: Event): void => {
            if (!menu.contains(event.target as Node)) {
                this.closeTabMenu();
            }
        };
        const onDismiss = (): void => this.closeTabMenu();
        menu.addEventListener('keydown', onKeydown);
        menu.addEventListener('contextmenu', event => event.preventDefault());
        // Next frame: the pointerdown/contextmenu that opened the menu must not close it again.
        const armTimer = view.setTimeout(() => {
            doc.addEventListener('pointerdown', onOutside, true);
        }, 0);
        view.addEventListener('resize', onDismiss);
        view.addEventListener('blur', onDismiss);
        this.list.addEventListener('scroll', onDismiss, { passive: true });
        this.tabMenu = menu;
        this.tabMenuDispose = () => {
            view.clearTimeout(armTimer);
            doc.removeEventListener('pointerdown', onOutside, true);
            view.removeEventListener('resize', onDismiss);
            view.removeEventListener('blur', onDismiss);
            this.list.removeEventListener('scroll', onDismiss);
        };
        (keyboard ? enabled()[0] : menu)?.focus();
    }

    protected closeTabMenu(): void {
        this.tabMenuDispose?.();
        this.tabMenuDispose = undefined;
        this.tabMenu?.remove();
        this.tabMenu = undefined;
    }

    /** Leaves the conversation on screen: intermediate renders still report it and must not snap back to it. */
    protected markLeaving(): void {
        const leaving = this.host.activeConversationId();
        if (leaving !== undefined) {
            this.closingConversationId = leaving;
        }
    }

    protected openNewTabRight(key: string): void {
        this.markLeaving();
        this.newChatRequested = true;
        this.model.openNewTabAfter(key);
        this.store();
        this.render();
        void this.host.openNewChat();
    }

    /** A conversation is forked into a tab right after it; a New chat tab gets another New chat tab. */
    protected async duplicateTab(key: string): Promise<void> {
        const tab = this.model.tabs.find(candidate => qaapConversationTabKey(candidate) === key);
        if (!tab) {
            return;
        }
        if (tab.kind === 'new') {
            this.openNewTabRight(key);
            return;
        }
        const copyId = await this.host.duplicateConversation?.(tab.id);
        if (!copyId) {
            return;
        }
        this.markLeaving();
        this.newChatRequested = false;
        this.model.openConversationAfter(key, copyId);
        this.store();
        this.render();
        void this.host.openConversation(copyId);
    }

    protected togglePin(key: string): void {
        if (this.model.setPinned(key, !this.model.isPinned(key))) {
            this.store();
            this.render();
        }
    }

    protected closeOtherTabs(key: string, which: 'others' | 'right'): void {
        const result = which === 'others' ? this.model.closeOthers(key) : this.model.closeToRight(key);
        this.store();
        if (result.activeChanged) {
            // The tab shown was closed: show the one the menu was opened on.
            const tab = this.model.tabs.find(candidate => qaapConversationTabKey(candidate) === key);
            this.markLeaving();
            if (tab?.kind === 'conversation') {
                this.newChatRequested = false;
                void this.host.openConversation(tab.id);
            } else {
                this.focusNewChat();
            }
        }
        this.render();
    }

    protected reopenClosedTab(): void {
        const tab = this.model.reopenClosed(id => !this.host.isConversationDeleted(id));
        if (tab?.kind !== 'conversation') {
            return;
        }
        this.markLeaving();
        this.newChatRequested = false;
        this.store();
        this.render();
        void this.host.openConversation(tab.id);
    }

    protected readStored(): unknown {
        try {
            const raw = window.sessionStorage?.getItem(STORAGE_KEY);
            return raw ? JSON.parse(raw) : undefined;
        } catch {
            return undefined;
        }
    }

    protected store(): void {
        try {
            window.sessionStorage?.setItem(STORAGE_KEY, JSON.stringify(this.model.toJSON()));
        } catch {
            // Storage full or disabled: the strip simply starts empty after a reload.
        }
    }
}
