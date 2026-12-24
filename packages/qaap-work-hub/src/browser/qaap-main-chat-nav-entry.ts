// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { fetchQaapMainChatAvailable } from '@theia/qaap-shared-core/lib/common/qaap-main-chat';

/** What the pinned row needs from the Work Hub. */
export interface QaapMainChatNavHost {
    /** The main chat, once it exists and is loaded. */
    summary(): QaapAgentConversationSummaryDTO | undefined;
    /** Its transcript is the one on screen. */
    isOpen(summary: QaapAgentConversationSummaryDTO): boolean;
    isUnread(summary: QaapAgentConversationSummaryDTO): boolean;
    open(): Promise<void>;
}

type State = 'working' | 'unread' | undefined;

/** Last answer of the server, so the row does not appear late on every load and push the list down. */
const AVAILABLE_KEY = 'qaap.mainChat.available';

export const mainChatLabel = (): string => nls.localize('qaap/mainChat/title', 'Main chat');

/**
 * The main chat's row, pinned above everything else in the sidebar: one per user, in no project (see `qaap-main-chat.ts`).
 * It says when the chat is working and when it has something new to read.
 */
export class QaapMainChatNavEntry {

    protected readonly mark = document.createElement('span');
    protected opening = false;

    constructor(readonly button: HTMLButtonElement, protected readonly host: QaapMainChatNavHost, onOpen: () => void) {
        button.classList.add('theia-mod-main-chat');
        button.hidden = !this.remembered();
        this.mark.className = 'qaap-main-chat-mark';
        this.mark.hidden = true;
        button.append(this.mark);
        button.addEventListener('click', () => {
            onOpen();
            void this.open();
        });
        this.sync();
    }

    /** Asks the server again: the user may have turned the agents' helpers on or off in Settings. */
    async refreshAvailability(): Promise<void> {
        const available = await fetchQaapMainChatAvailable();
        if (available === undefined) {
            return;
        }
        this.button.hidden = !available;
        try {
            window.localStorage.setItem(AVAILABLE_KEY, available ? '1' : '0');
        } catch {
            /* private browsing */
        }
    }

    sync(): void {
        const summary = this.host.summary();
        const open = !!summary && this.host.isOpen(summary);
        this.button.classList.toggle('theia-mod-active', open);
        if (open) {
            this.button.setAttribute('aria-current', 'page');
        } else {
            this.button.removeAttribute('aria-current');
        }
        const state: State = !summary ? undefined : summary.status === 'streaming' ? 'working' : !open && this.host.isUnread(summary) ? 'unread' : undefined;
        if (this.mark.dataset.state === state) {
            return;
        }
        this.mark.hidden = !state;
        const label = state === 'working' ? nls.localize('qaap/mainChat/working', 'Working') : state ? nls.localize('qaap/mainChat/unread', 'New messages') : '';
        this.mark.title = label;
        this.button.setAttribute('aria-label', label ? `${mainChatLabel()}, ${label}` : mainChatLabel());
        if (state) {
            this.mark.dataset.state = state;
        } else {
            delete this.mark.dataset.state;
        }
    }

    /** A second tap while the first one is still opening it does nothing. */
    protected async open(): Promise<void> {
        if (this.opening) {
            return;
        }
        this.opening = true;
        try {
            await this.host.open();
        } finally {
            this.opening = false;
            this.sync();
        }
    }

    protected remembered(): boolean {
        try {
            return window.localStorage.getItem(AVAILABLE_KEY) === '1';
        } catch {
            return false;
        }
    }
}
