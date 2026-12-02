// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QAAP_USER_MCP_MAX_ATTACHED_SERVERS } from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import type { QaapUserMcpGateway } from './qaap-user-mcp-gateway';

const SERVER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The servers a composer attached BEFORE its conversation existed travel in the create request
 * (`QAAP_USER_MCP_SERVER_IDS_FIELD`). The conversation's id is only known once it is created, and its first turn
 * reads the attachments from the registry when it starts, so the endpoint stores them right after the create and
 * before anything awaits. The body is the browser's: ids are shape-checked here and the registry then refuses any id
 * that is not one of the owner's servers (`setAttachments`), so a request can never attach someone else's server.
 * A failure never blocks the create: the conversation simply starts without them and the composer's switches (read
 * back from the backend) show that.
 */
export namespace QaapUserMcpCreateAttachments {

    /** The well-formed ids of a request field, or `undefined` when there is nothing (valid) to attach. */
    export function parse(value: unknown): string[] | undefined {
        if (!Array.isArray(value) || value.length === 0 || value.length > QAAP_USER_MCP_MAX_ATTACHED_SERVERS
            || value.some(id => typeof id !== 'string' || !SERVER_ID_PATTERN.test(id))) {
            return undefined;
        }
        return [...new Set(value as string[])];
    }

    /** Stores the attachments of a freshly created conversation. Never throws; returns whether they were stored. */
    export function apply(
        gateway: Pick<QaapUserMcpGateway, 'setAttachments'> | undefined,
        owner: string | undefined,
        conversationId: string,
        serverIds: unknown,
    ): boolean {
        const ids = parse(serverIds);
        if (!gateway || !owner || !ids) {
            return false;
        }
        try {
            gateway.setAttachments(owner, conversationId, ids);
            return true;
        } catch (error) {
            console.warn(`[qaap-user-mcp] conversation ${conversationId} starts without its attached servers: ${error instanceof Error ? error.name : 'error'}`);
            return false;
        }
    }
}
