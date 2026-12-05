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
    | { readonly kind: 'conversation'; readonly id: string }
    | { readonly kind: 'new'; readonly id?: string };

/** Class of the Work Hub panel embedded in the IDE's right panel, which has no tab strip. */
export const QAAP_WORK_HUB_CHAT_VIEW_PANEL_CLASS = 'qaap-work-hub-chat-view-panel';

export const QAAP_CONVERSATION_TABS_MAX = 10;
const NEW_TAB_KEY = 'new';
const STORAGE_KEY = 'qaap.workHub.conversationTabs';
/** How long the transcript must stay on the idle composer before the strip treats it as a New chat. */
const IDLE_SETTLE_MS = 450;
/** Tolerance (px) for deciding whether the horizontal tab list has overflow on either edge. */
const SCROLL_FADE_EPSILON_PX = 1;

export function qaapConversationTabKey(tab: QaapConversationTab): string {
    if (tab.kind === 'conversation') {
        return `conversation:${tab.id}`;
    }
    return tab.id ? `${NEW_TAB_KEY}:${tab.id}` : NEW_TAB_KEY;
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

interface StoredConversationTabs {
    readonly tabs: readonly QaapConversationTab[];
    readonly active?: string;
}

/** The tab list and the active tab; pure, so the rules are specced without a DOM. */
export class QaapConversationTabsModel {
    protected list: QaapConversationTab[] = [];
    protected activeKey: string | undefined;
    protected nextNewTabSeq = 1;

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
                    this.list[index] = { kind: 'conversation', id: conversationId };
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
        return { tabs: this.list, active: this.activeKey };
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
            const parsed: QaapConversationTab | undefined = tab?.kind === 'new'
                ? (typeof tab.id === 'string' && tab.id ? { kind: 'new', id: tab.id } : { kind: 'new' })
                : tab?.kind === 'conversation' && typeof tab.id === 'string' && tab.id
                    ? { kind: 'conversation', id: tab.id }
                    : undefined;
            if (parsed && !seen.has(qaapConversationTabKey(parsed))) {
                seen.add(qaapConversationTabKey(parsed));
                tabs.push(parsed);
            }
        }
        this.list = tabs.slice(0, this.max);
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
        this.list.splice(index >= 0 ? index + 1 : this.list.length, 0, tab);
    }

    /** Over the cap, the leftmost tabs that are not active go first. */
    protected trim(): void {
        while (this.list.length > this.max) {
            const victim = this.list.findIndex(tab => qaapConversationTabKey(tab) !== this.activeKey);
            this.list.splice(victim, 1);
        }
    }

    protected indexOf(key: string | undefined): number {
        return key === undefined ? -1 : this.list.findIndex(tab => qaapConversationTabKey(tab) === key);
    }

    protected signature(): string {
        return `${this.activeKey ?? ''}|${this.list.map(qaapConversationTabKey).join(',')}`;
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
    openNewChat(): void | Promise<void>;
}

/** The tab strip (left of the header) and its "+" (new chat); one per Work Hub panel. */
export class QaapWorkHubConversationTabs {
    readonly node: HTMLElement;
    protected readonly list: HTMLElement;
    protected readonly newButton: HTMLButtonElement;
    protected readonly model = new QaapConversationTabsModel();
    protected idleSyncTimer: ReturnType<typeof setTimeout> | undefined;
    protected scrollFadeFrame: number | undefined;
    protected listResizeObserver: ResizeObserver | undefined;
    /** "+" (or closing the last tab) asked for the idle composer: show its tab at once, no settle wait. */
    protected newChatRequested = false;
    /**
     * A conversation we are leaving (tab closed, or "+" clicked): until the transcript leaves it for the next
     * tab or New chat, intermediate renders still report it as open and must not snap back to it.
     */
    protected closingConversationId: string | undefined;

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
    }

    /**
     * Follows the transcript (call on every header render) and repaints. Switching conversations passes through
     * the idle composer for a moment, so an idle transcript only moves the strip to the New chat tab once it
     * stays idle (or "+" asked for it); a conversation applies at once.
     */
    sync(): void {
        const active = this.host.activeConversationId();
        this.clearIdleSync();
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

    dispose(): void {
        this.clearIdleSync();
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
        this.syncScrollFades();
        if (typeof requestAnimationFrame !== 'function') {
            return;
        }
        if (this.scrollFadeFrame !== undefined && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(this.scrollFadeFrame);
        }
        this.scrollFadeFrame = requestAnimationFrame(() => {
            this.scrollFadeFrame = undefined;
            this.syncScrollFades();
        });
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
        const activeElement = ordered.find(element => element.classList.contains('theia-mod-active'));
        activeElement?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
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
        element.addEventListener('click', () => this.activate(tab));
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
            }
        });
        element.append(status, label, close);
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
