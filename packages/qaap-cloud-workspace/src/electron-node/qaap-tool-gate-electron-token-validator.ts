// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import { injectable } from '@theia/core/shared/inversify';
import { ElectronTokenValidator } from '@theia/core/lib/electron-node/token/electron-token-validator';
import { QAAP_TOOL_GATE_API_PATH } from '@theia/qaap-shared-core/lib/common/qaap-tool-gate-protocol';
import { QAAP_AGENT_DELEGATION_API_PATH, QAAP_AGENT_DELEGATION_ROUTES } from '../common/qaap-agent-delegation-protocol';
import { QAAP_AGENT_PREVIEW_API_PATH, QAAP_AGENT_PREVIEW_ROUTES } from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import { QAAP_AGENT_USER_MCP_API_PATH, QAAP_AGENT_USER_MCP_ROUTES } from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { QAAP_AGENT_DEVICE_API_PATH, QAAP_AGENT_DEVICE_ROUTES } from '@theia/qaap-devices/lib/common/qaap-device-protocol';

import { QAAP_AGENT_OFFICE_API_PATH, QAAP_AGENT_OFFICE_ROUTES } from '@theia/qaap-shared-core/lib/common/qaap-agent-office-protocol';
import { QAAP_AGENT_TERMINAL_API_PATH, QAAP_AGENT_TERMINAL_ROUTES } from '@theia/qaap-shared-core/lib/common/qaap-agent-terminal-protocol';
import { QAAP_AGENT_AUTOMATIONS_API_PATH, QAAP_AGENT_AUTOMATIONS_ROUTES } from '@theia/qaap-shared-core/lib/common/qaap-agent-automations-protocol';
import { QAAP_AGENT_THREADS_API_PATH, QAAP_AGENT_THREADS_ROUTES } from '@theia/qaap-shared-core/lib/common/qaap-agent-threads-protocol';
import { QAAP_AGENT_SECRET_API_PATH, QAAP_AGENT_SECRET_ROUTES } from '@theia/qaap-shared-core/lib/common/qaap-agent-secret-protocol';
import { QAAP_AGENT_QUESTION_API_PATH, QAAP_AGENT_QUESTION_ROUTES } from '@theia/qaap-shared-core/lib/common/qaap-agent-question-protocol';

// Only the POST operations authenticated with a task token. Session routes such as agent-office/file stay private.
const AGENT_POST_ROUTES: ReadonlySet<string> = new Set([
    ...Object.values(QAAP_AGENT_OFFICE_ROUTES).map(route => `${QAAP_AGENT_OFFICE_API_PATH}${route}`),
    ...Object.values(QAAP_AGENT_TERMINAL_ROUTES).map(route => `${QAAP_AGENT_TERMINAL_API_PATH}${route}`),
    ...Object.values(QAAP_AGENT_AUTOMATIONS_ROUTES).map(route => `${QAAP_AGENT_AUTOMATIONS_API_PATH}${route}`),
    ...Object.values(QAAP_AGENT_THREADS_ROUTES).map(route => `${QAAP_AGENT_THREADS_API_PATH}${route}`),
    ...Object.values(QAAP_AGENT_SECRET_ROUTES).map(route => `${QAAP_AGENT_SECRET_API_PATH}${route}`),
    ...Object.values(QAAP_AGENT_QUESTION_ROUTES).map(route => `${QAAP_AGENT_QUESTION_API_PATH}${route}`),
]);

/**
 * The tool-gate routes, matched on the raw path (no normalization, so `..` or encoded segments never
 * match). They are called by the agent's own harness plugin (Pi, OpenCode, Codex hook), a separate
 * process without the window's cookie, and authenticate with the per-task gate token instead.
 */
const QAAP_TOOL_GATE_ELECTRON_ROUTES: ReadonlySet<string> = new Set([
    ...['health', 'arm', 'evaluate'].map(route => `${QAAP_TOOL_GATE_API_PATH}/${route}`),
    // Agent delegation: called by the MCP shim of a parent turn's harness, authenticated by its delegation token
    // (the endpoint answers 404 while the flag is off and 401 without a live token).
    ...Object.values(QAAP_AGENT_DELEGATION_ROUTES).map(route => `${QAAP_AGENT_DELEGATION_API_PATH}${route}`),
    // Agent preview tools: same MCP shim, authenticated by the task's preview-scoped token (404 while the flag is off).
    // The user-session preview routes (`/qaap/api/preview/*`) stay behind the window's token cookie.
    ...Object.values(QAAP_AGENT_PREVIEW_ROUTES).map(route => `${QAAP_AGENT_PREVIEW_API_PATH}${route}`),
    // The user's MCP tools (toolset `user`): same shim, authenticated by the task's `mcp`-scoped token.
    ...Object.values(QAAP_AGENT_USER_MCP_ROUTES).map(route => `${QAAP_AGENT_USER_MCP_API_PATH}${route}`),
    // Agent device tools (toolset `device`): same shim, authenticated by the task's `device`-scoped token (404 while devices are off).
    ...Object.values(QAAP_AGENT_DEVICE_ROUTES).map(route => `${QAAP_AGENT_DEVICE_API_PATH}${route}`),
]);

/**
 * On the desktop app the Electron backend refuses every HTTP request without the window's security
 * cookie. The tool gate is reached from agent processes, so that refusal turned every gated tool call
 * into "The Qaap safety gate returned an unusable answer (HTTP 403)". Only the gate's own routes skip
 * the cookie; the gate endpoint still requires a live per-task token (401 otherwise). WebSocket
 * upgrades keep the cookie check.
 */
@injectable()
export class QaapToolGateElectronTokenValidator extends ElectronTokenValidator {

    override allowWsUpgrade(request: http.IncomingMessage): boolean {
        return super.allowRequest(request);
    }

    override allowRequest(request: http.IncomingMessage): boolean {
        return this.isToolGateRequest(request) || super.allowRequest(request);
    }

    /**
     * Public so the SSH server's connection guard (`@theia/qaap-remote-electron`), which has its own cookie, leaves the same
     * token-authenticated routes alone for the agent processes that call them without any cookie.
     */
    isToolGateRequest(request: http.IncomingMessage): boolean {
        const method = request.method?.toUpperCase();
        if (method !== 'GET' && method !== 'POST') {
            return false;
        }
        const url = request.url ?? '';
        const queryStart = url.indexOf('?');
        const path = queryStart >= 0 ? url.slice(0, queryStart) : url;
        return QAAP_TOOL_GATE_ELECTRON_ROUTES.has(path) || (method === 'POST' && AGENT_POST_ROUTES.has(path));
    }
}
