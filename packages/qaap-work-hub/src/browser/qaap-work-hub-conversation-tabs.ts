// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { createWorkHubAddActionsIcon } from '@theia/qaap-adapters/lib/browser/qaap-lucide-icons';

/**
 * Open-conversation tabs of the desktop Work Hub header (multi-chat, like a browser tab strip).
 *
 * A tab is either a saved conversation (`conversation`) or the one "New chat" tab (`new`): the idle
 * composer before its first send. The strip follows the transcript instead of driving its own state:
 * whatever opens a conversation (sidebar row, search, a notification) calls {@link QaapConversationTabsModel.syncActive},
 * which focuses that conversation's tab, turns the New chat tab into it (its first send), or opens it in a new tab.
 */
export type QaapConversationTab =
    | { readonly kind: 'conversation'; readonly id: string }
    | { readonly kind: 'new' };

/** Class of the Work Hub panel embedded in the IDE's right panel, which has no tab strip. */
export const QAAP_WORK_HUB_CHAT_VIEW_PANEL_CLASS = 'qaap-work-hub-chat-view-panel';

export const QAAP_CONVERSATION_TABS_MAX = 10;
const NEW_TAB_KEY = 'new';
const STORAGE_KEY = 'qaap.workHub.conversationTabs';
/** How long the transcript must stay on the idle composer before the strip treats it as a New chat. */
const IDLE_SETTLE_MS = 450;

export function qaapConversationTabKey(tab: QaapConversationTab): string {
    return tab.kind === 'new' ? NEW_TAB_KEY : `conversation:${tab.id}`;
}

interface StoredConversationTabs {
    readonly tabs: readonly QaapConversationTab[];
    readonly active?: string;
}

/** The tab list and the active tab; pure, so the rules are specced without a DOM. */
export class QaapConversationTabsModel {
    protected list: QaapConversationTab[] = [];
    protected activeKey: string | undefined;

    constructor(protected readonly max = QAAP_CONVERSATION_TABS_MAX) { }

    get tabs(): readonly QaapConversationTab[] {
        return this.list;
    }

    get active(): string | undefined {
        return this.activeKey;
    }

    /**
     * The transcript now shows `conversationId` (or the idle New chat composer when undefined).
     * Returns true when the strip changed.
     */
    syncActive(conversationId: string | undefined): boolean {
        const before = this.signature();
        if (conversationId === undefined) {
            if (!this.list.some(tab => tab.kind === 'new')) {
                this.insertAfterActive({ kind: 'new' });
            }
            this.activeKey = NEW_TAB_KEY;
        } else {
            const key = qaapConversationTabKey({ kind: 'conversation', id: conversationId });
            if (!this.list.some(tab => qaapConversationTabKey(tab) === key)) {
                const index = this.indexOf(this.activeKey);
                if (index >= 0 && this.list[index].kind === 'new') {
                    // The New chat tab's first send (or a pick made from it) becomes that conversation.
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
                ? { kind: 'new' }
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
    /** "+" (or closing the last tab) asked for the idle composer: show its tab at once, no settle wait. */
    protected newChatRequested = false;
    /**
     * A conversation whose tab was just closed: until the transcript leaves it (for the next tab or a New chat),
     * renders still report it as open, and must not bring its tab back.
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
            }
        }, { passive: false });
        this.newButton = document.createElement('button');
        this.newButton.type = 'button';
        this.newButton.className = 'theia-workbench-nav-btn qaap-work-hub-conversation-tabs-new';
        this.newButton.title = nls.localize('qaap/workHub/newConversationTab', 'New chat');
        this.newButton.setAttribute('aria-label', this.newButton.title);
        this.newButton.append(createWorkHubAddActionsIcon());
        this.newButton.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            this.requestNewChat();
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
        this.node.remove();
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
            } else {
                this.requestNewChat();
            }
        }
        this.render();
    }

    protected requestNewChat(): void {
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
        if (qaapConversationTabKey(tab) === this.model.active) {
            return;
        }
        if (tab.kind === 'new') {
            this.requestNewChat();
        } else {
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
        } else {
            // A New chat tab next, or nothing left: the idle composer (sync() adds its tab back if needed).
            this.requestNewChat();
        }
        this.render();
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
