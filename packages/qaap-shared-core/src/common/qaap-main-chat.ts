// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentConversationDTO } from './qaap-agent-conversation-client';

/**
 * The main chat: the one conversation of a user that belongs to no project. The user talks to it about anything, and it opens
 * threads in their projects when the work deserves one (`qaap-agent-threads-protocol.ts`). One per user, pinned at the top of
 * the sidebar; it works in an empty folder of its own that is never listed as a project.
 */
export const QAAP_MAIN_CHAT_ORIGIN = 'main-chat';

/** `GET`: whether this server offers it ({@link QaapMainChatStatus}). `POST`: the user's main chat, created when there is none. */
export const QAAP_MAIN_CHAT_API_PATH = '/qaap/api/main-chat';

/** Its folder under the user's repositories root. The dot keeps it out of every listing of repositories there. */
export const QAAP_MAIN_CHAT_FOLDER: readonly string[] = ['.qaaq', 'main-chat'];

export interface QaapMainChatStatus {
    readonly available: boolean;
}

/** True for the main chat, and only for it. */
export function isQaapMainChat(conversation: { readonly origin?: string } | undefined): boolean {
    return conversation?.origin === QAAP_MAIN_CHAT_ORIGIN;
}

/** True for the folder the main chat works in. */
export function isQaapMainChatFolder(cwd: string | undefined): boolean {
    return !!cwd && cwd.replace(/\\/g, '/').replace(/\/+$/, '').endsWith(`/${QAAP_MAIN_CHAT_FOLDER.join('/')}`);
}

/** Whether this server offers the main chat; `undefined` when it could not be asked. A server without the route has none. */
export async function fetchQaapMainChatAvailable(): Promise<boolean | undefined> {
    try {
        const response = await fetch(QAAP_MAIN_CHAT_API_PATH, { credentials: 'include' });
        return response.ok ? (await response.json() as QaapMainChatStatus).available === true : response.status === 404 ? false : undefined;
    } catch {
        return undefined;
    }
}

/** The user's main chat, created the first time. */
export async function openQaapMainChat(): Promise<QaapAgentConversationDTO> {
    const response = await fetch(QAAP_MAIN_CHAT_API_PATH, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (!response.ok) {
        const body = await response.json().catch(() => undefined) as { error?: string } | undefined;
        throw new Error(body?.error ?? `HTTP ${response.status}`);
    }
    return response.json() as Promise<QaapAgentConversationDTO>;
}
