// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Emitter, Event } from '@theia/core/lib/common/event';
import { injectable } from '@theia/core/shared/inversify';
import { QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID } from '../common/qaap-agents-hub-landing';
import { QAAP_USER_MCP_MAX_ATTACHED_SERVERS } from '../common/qaap-user-mcp-protocol';

/** Ids of a new chat that has no conversation on the backend yet (see `isPendingNewChatSummary`). */
const PENDING_NEW_CHAT_ID_PREFIX = 'pending-new-chat-';

const STORAGE_KEY = 'qaap.user-mcp.attached';
const MAX_SCOPES = 200;
const SERVER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Which user MCP servers each conversation uses (the composer's per-conversation switch). A scope is an opaque
 * key the composer chooses (`conversation:<id>` once a conversation exists, `draft:<project>` before). Only
 * registry ids are kept. This is a per-viewer convenience that remembers the switches; what an agent may use is
 * decided by the ids that travel with each turn (`QAAP_USER_MCP_SERVER_IDS_FIELD`) and by the gateway.
 */
@injectable()
export class QaapUserMcpAttachmentStore {

    /**
     * The instance the app binds. The submit paths (plain classes that build a request body) read the switches
     * through it, as the composer writes them, without threading the store through every host contract.
     */
    static readonly shared = new QaapUserMcpAttachmentStore();

    /** Scope of the composer of a project that has no conversation yet. */
    static projectScope(projectId: string): string {
        return `project:${projectId}`;
    }

    /**
     * The scope of a composer showing `conversation`. A conversation the backend knows owns its attachments; a
     * placeholder that stands for "no conversation yet" (the Agents tab's idle shell, a pending new chat) and a chat
     * that lives only in the browser do not exist on the backend, so their switches stay in the project's local
     * scope and travel with the create request. `undefined` when there is not even a project to keep them in.
     */
    static composerScope(projectId: string | undefined, conversation: { readonly id: string; readonly source?: string } | undefined): string | undefined {
        const backendConversation = !!conversation
            && conversation.id !== QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID
            && !conversation.id.startsWith(PENDING_NEW_CHAT_ID_PREFIX)
            && conversation.source !== 'theia-chat';
        if (backendConversation) {
            return QaapUserMcpAttachmentStore.conversationScope(conversation.id);
        }
        return projectId ? QaapUserMcpAttachmentStore.projectScope(projectId) : undefined;
    }

    static conversationScope(conversationId: string): string {
        return `conversation:${conversationId}`;
    }

    protected scopes = new Map<string, string[]>();
    protected loaded = false;

    protected readonly onDidChangeEmitter = new Emitter<string>();
    /** Fires the scope whose attachments changed. */
    readonly onDidChange: Event<string> = this.onDidChangeEmitter.event;

    idsFor(scope: string): readonly string[] {
        this.ensureLoaded();
        return this.scopes.get(scope) ?? [];
    }

    isAttached(scope: string, serverId: string): boolean {
        return this.idsFor(scope).includes(serverId);
    }

    /** Returns `false` when attaching would exceed {@link QAAP_USER_MCP_MAX_ATTACHED_SERVERS}. */
    setAttached(scope: string, serverId: string, attached: boolean): boolean {
        this.ensureLoaded();
        if (!scope || !SERVER_ID_PATTERN.test(serverId)) {
            return false;
        }
        const current = this.scopes.get(scope) ?? [];
        const has = current.includes(serverId);
        if (attached === has) {
            return true;
        }
        if (attached && current.length >= QAAP_USER_MCP_MAX_ATTACHED_SERVERS) {
            return false;
        }
        const next = attached ? [...current, serverId] : current.filter(id => id !== serverId);
        this.writeScope(scope, next);
        return true;
    }

    /** Makes `ids` (as the backend reports them: it is the authority) the switches of `scope`. */
    replace(scope: string, ids: readonly string[]): void {
        this.ensureLoaded();
        const valid = [...new Set(ids)].filter(id => SERVER_ID_PATTERN.test(id)).slice(0, QAAP_USER_MCP_MAX_ATTACHED_SERVERS);
        const current = this.scopes.get(scope) ?? [];
        if (valid.length !== current.length || valid.some((id, index) => id !== current[index])) {
            this.writeScope(scope, valid);
        }
    }

    /**
     * The conversation a project's first message created takes over the project composer's switches, which are
     * then cleared (the next new conversation starts without them, like a fresh draft).
     */
    adoptDraft(projectId: string, conversationId: string): void {
        const draft = QaapUserMcpAttachmentStore.projectScope(projectId);
        const ids = this.idsFor(draft);
        if (ids.length === 0) {
            return;
        }
        this.writeScope(QaapUserMcpAttachmentStore.conversationScope(conversationId), [...ids]);
        this.writeScope(draft, []);
    }

    /** Drops attachments of servers that no longer exist. */
    prune(scope: string, existingIds: ReadonlySet<string>): void {
        this.ensureLoaded();
        const current = this.scopes.get(scope);
        if (current && current.some(id => !existingIds.has(id))) {
            this.writeScope(scope, current.filter(id => existingIds.has(id)));
        }
    }

    protected writeScope(scope: string, ids: string[]): void {
        if (ids.length === 0) {
            this.scopes.delete(scope);
        } else {
            // Re-insert so the most recently changed scope is the newest; the oldest ones are forgotten first.
            this.scopes.delete(scope);
            this.scopes.set(scope, ids);
            while (this.scopes.size > MAX_SCOPES) {
                const oldest = this.scopes.keys().next().value as string;
                this.scopes.delete(oldest);
            }
        }
        this.persist();
        this.onDidChangeEmitter.fire(scope);
    }

    protected ensureLoaded(): void {
        if (this.loaded) {
            return;
        }
        this.loaded = true;
        try {
            const raw = typeof localStorage === 'undefined' ? undefined : localStorage.getItem(STORAGE_KEY);
            const parsed: unknown = raw ? JSON.parse(raw) : undefined;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                for (const [scope, ids] of Object.entries(parsed as Record<string, unknown>)) {
                    if (Array.isArray(ids)) {
                        const valid = ids.filter((id): id is string => typeof id === 'string' && SERVER_ID_PATTERN.test(id)).slice(0, QAAP_USER_MCP_MAX_ATTACHED_SERVERS);
                        if (valid.length > 0) {
                            this.scopes.set(scope, valid);
                        }
                    }
                }
            }
        } catch {
            // Storage unavailable or corrupt: start empty.
        }
    }

    protected persist(): void {
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(this.scopes)));
            }
        } catch {
            // Storage unavailable (private window, quota): the switches still work for this page.
        }
    }
}
