// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Wire types of the user MCP registry (Qaap "user MCP gateway"). The registry itself lives in
 * `qaap-cloud-workspace` (`src/node/user-mcp/`); the UI and the agent endpoint consume these types.
 */

/** Short alias used to name a server's tools for agents (`u_<alias>__<tool>`): lower-case alphanumerics, 1–8 chars. */
export const QAAP_USER_MCP_ALIAS_PATTERN = /^[a-z0-9]{1,8}$/;

/** `ask`: every tool call needs the user's approval; `allow`: read-only tools run without asking. */
export type QaapUserMcpPolicy = 'ask' | 'allow';

/** `conversation`: exposed only to conversations that attached the server; `always`: exposed to every turn. */
export type QaapUserMcpAttachMode = 'conversation' | 'always';

export type QaapUserMcpTransport = 'http' | 'stdio';

/** OAuth settings of a remote server. `clientSecret` is sealed at rest and never returned to a UI. */
export interface QaapUserMcpOAuthConfig {
    readonly clientId?: string;
    readonly clientSecret?: string;
    readonly scopes?: readonly string[];
    readonly authorizationServer?: string;
    readonly resource?: string;
}

/** A registry entry as the backend uses it (secrets in clear). Never send it to a browser: use {@link QaapUserMcpServerSummary}. */
export interface QaapUserMcpServer {
    readonly id: string;
    readonly alias: string;
    readonly name: string;
    readonly transport: QaapUserMcpTransport;
    /** Remote server URL (`http`) or the command line (`stdio`). */
    readonly target: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly env: Readonly<Record<string, string>>;
    readonly oauth?: QaapUserMcpOAuthConfig;
    readonly policy: QaapUserMcpPolicy;
    readonly attachMode: QaapUserMcpAttachMode;
    readonly enabled: boolean;
    /**
     * Set when a sealed field (headers, env, client secret) could not be opened, typically because the
     * key that sealed it is no longer in `QAAP_SECRETS_KEYS`. The unreadable fields come back empty; the
     * server should be shown as needing attention instead of being started with missing credentials.
     */
    readonly secretsUnreadable?: boolean;
    readonly createdAt: number;
    readonly updatedAt: number;
}

/** Fields a caller provides to create a server. `id` and timestamps are assigned by the registry. */
export interface QaapUserMcpServerInput {
    readonly alias: string;
    readonly name: string;
    readonly transport?: QaapUserMcpTransport;
    readonly target: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly env?: Readonly<Record<string, string>>;
    readonly oauth?: QaapUserMcpOAuthConfig;
    readonly policy?: QaapUserMcpPolicy;
    readonly attachMode?: QaapUserMcpAttachMode;
    readonly enabled?: boolean;
}

/** Fields that may change after creation (the transport is fixed). Fields left `undefined` keep their value. */
export type QaapUserMcpServerPatch = Partial<Omit<QaapUserMcpServerInput, 'transport'>>;

/** Browser-safe view: header and env values and the OAuth client secret are replaced by presence flags. */
export interface QaapUserMcpServerSummary {
    readonly id: string;
    readonly alias: string;
    readonly name: string;
    readonly transport: QaapUserMcpTransport;
    readonly target: string;
    readonly headerNames: readonly string[];
    readonly envNames: readonly string[];
    readonly oauth?: {
        readonly clientId?: string;
        readonly hasClientSecret: boolean;
        readonly scopes?: readonly string[];
        readonly authorizationServer?: string;
        readonly resource?: string;
    };
    readonly policy: QaapUserMcpPolicy;
    readonly attachMode: QaapUserMcpAttachMode;
    readonly enabled: boolean;
    readonly secretsUnreadable?: boolean;
    readonly createdAt: number;
    readonly updatedAt: number;
}
