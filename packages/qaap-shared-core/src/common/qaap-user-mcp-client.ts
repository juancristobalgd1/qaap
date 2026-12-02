// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import {
    QAAP_USER_MCP_API_PATH,
    QAAP_USER_MCP_CONVERSATIONS_ROUTE,
    QAAP_USER_MCP_MIGRATE_PATH,
    QAAP_USER_MCP_PROBE_PATH,
    QaapUserMcpAttachments,
    QaapUserMcpConnectResult,
    QaapUserMcpCreateRequest,
    QaapUserMcpMigrationResult,
    QaapUserMcpProbeResult,
    QaapUserMcpServerList,
    QaapUserMcpServerSummary,
    QaapUserMcpStatus,
    QaapUserMcpStatusEvent,
    QaapUserMcpUpdateRequest,
} from './qaap-user-mcp-protocol';

/** The slice of `EventSource` the client needs, so tests (and runtimes without one) can supply their own. */
export interface QaapUserMcpEventSourceLike {
    addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
    close(): void;
}

export type QaapUserMcpEventSourceFactory = (url: string) => QaapUserMcpEventSourceLike | undefined;

/**
 * Typed browser client of the user MCP gateway API (`QAAP_USER_MCP_API_PATH`). Every refusal throws a
 * `QaapUserFacingError` with the backend's localized text and the stable `user-mcp-*` code. Nothing here ever
 * sees a secret: the API returns summaries and statuses only, and the one URL it returns (the sign-in page of
 * {@link QaapUserMcpClient.connect}) goes to the caller that clicked Connect.
 */
export class QaapUserMcpClient {

    constructor(
        protected readonly eventSourceFactory: QaapUserMcpEventSourceFactory = QaapUserMcpClient.defaultEventSourceFactory,
    ) { }

    async list(): Promise<QaapUserMcpServerList> {
        return this.send<QaapUserMcpServerList>('GET', QAAP_USER_MCP_API_PATH);
    }

    async status(id: string): Promise<QaapUserMcpStatus> {
        return this.send<QaapUserMcpStatus>('GET', `${QAAP_USER_MCP_API_PATH}/${encodeURIComponent(id)}/status`);
    }

    /** The user's explicit Connect. The caller opens `authorizationUrl` (see `QaapUserMcpConnectFlow`). */
    async connect(id: string): Promise<QaapUserMcpConnectResult> {
        return this.send<QaapUserMcpConnectResult>('POST', `${QAAP_USER_MCP_API_PATH}/${encodeURIComponent(id)}/connect`, {});
    }

    /** Stops the session. With `signOut`, the stored OAuth credentials are deleted too. */
    async disconnect(id: string, options: { readonly signOut?: boolean } = {}): Promise<QaapUserMcpStatus> {
        return this.send<QaapUserMcpStatus>('POST', `${QAAP_USER_MCP_API_PATH}/${encodeURIComponent(id)}/disconnect`, { signOut: options.signOut === true });
    }

    async remove(id: string): Promise<boolean> {
        const result = await this.send<{ removed: boolean }>('DELETE', `${QAAP_USER_MCP_API_PATH}/${encodeURIComponent(id)}`);
        return result.removed;
    }

    async create(request: QaapUserMcpCreateRequest): Promise<QaapUserMcpServerSummary> {
        return this.send<QaapUserMcpServerSummary>('POST', QAAP_USER_MCP_API_PATH, request);
    }

    async update(id: string, request: QaapUserMcpUpdateRequest): Promise<QaapUserMcpServerSummary> {
        return this.send<QaapUserMcpServerSummary>('PATCH', `${QAAP_USER_MCP_API_PATH}/${encodeURIComponent(id)}`, request);
    }

    /** Asks the backend to call `url` once and report whether it needs a sign-in, or which host the egress proxy refused. */
    async probe(url: string): Promise<QaapUserMcpProbeResult> {
        return this.send<QaapUserMcpProbeResult>('POST', QAAP_USER_MCP_PROBE_PATH, { url });
    }

    /** Imports the legacy `ai-features.mcp.mcpServers` entries into the registry and cleans them from the settings (idempotent). */
    async migrate(): Promise<QaapUserMcpMigrationResult> {
        return this.send<QaapUserMcpMigrationResult>('POST', QAAP_USER_MCP_MIGRATE_PATH, {});
    }

    /** The servers attached to a conversation (needs the agent-side routes of PR E; rejects on a backend without them). */
    async getAttachments(conversationId: string): Promise<QaapUserMcpAttachments> {
        return this.send<QaapUserMcpAttachments>('GET', `${QAAP_USER_MCP_API_PATH}${QAAP_USER_MCP_CONVERSATIONS_ROUTE}/${encodeURIComponent(conversationId)}`);
    }

    /** Replaces the servers attached to a conversation (needs the agent-side routes of PR E). */
    async putAttachments(conversationId: string, serverIds: readonly string[]): Promise<QaapUserMcpAttachments> {
        return this.send<QaapUserMcpAttachments>('PUT', `${QAAP_USER_MCP_API_PATH}${QAAP_USER_MCP_CONVERSATIONS_ROUTE}/${encodeURIComponent(conversationId)}`, { serverIds });
    }

    /**
     * Live status changes (`QaapUserMcpStatusEvent`) of the owner's servers. Returns a disposer. When the runtime
     * has no `EventSource` nothing is subscribed: callers still refresh after their own actions.
     */
    subscribe(listener: (event: QaapUserMcpStatusEvent) => void): { dispose(): void } {
        const source = this.eventSourceFactory(`${QAAP_USER_MCP_API_PATH}/events`);
        source?.addEventListener('status', message => {
            const event = QaapUserMcpClient.parseStatusEvent(message.data);
            if (event) {
                listener(event);
            }
        });
        return { dispose: () => source?.close() };
    }

    protected async send<T>(method: string, path: string, body?: unknown): Promise<T> {
        const response = await fetch(path, {
            method,
            credentials: 'include',
            headers: body === undefined
                ? { Accept: 'application/json' }
                : { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (!response.ok) {
            throw await QaapUserFacingErrors.fromResponse(response);
        }
        return await response.json() as T;
    }

    /** Parses the `data` of a status event; `undefined` for anything that is not one (the stream is not trusted blindly). */
    static parseStatusEvent(data: unknown): QaapUserMcpStatusEvent | undefined {
        if (typeof data !== 'string') {
            return undefined;
        }
        try {
            const parsed: unknown = JSON.parse(data);
            if (parsed && typeof parsed === 'object' && typeof (parsed as { id?: unknown }).id === 'string') {
                return parsed as QaapUserMcpStatusEvent;
            }
        } catch {
            // Not JSON: ignore.
        }
        return undefined;
    }

    protected static defaultEventSourceFactory(url: string): QaapUserMcpEventSourceLike | undefined {
        return typeof EventSource === 'undefined' ? undefined : new EventSource(url, { withCredentials: true });
    }
}
