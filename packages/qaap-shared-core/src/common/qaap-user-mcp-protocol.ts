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

/** Base path of the gateway API served by the backend that runs the user's workspace (never by the control plane). */
export const QAAP_USER_MCP_API_PATH = '/qaap/api/user-mcp';

/**
 * Where a user MCP server stands, as the gateway reports it:
 * - `connected`: the gateway holds a live session and listed the tools;
 * - `connecting`: a start is in flight (including the wait for the user to finish the sign-in page);
 * - `needs-sign-in`: OAuth tokens are missing, revoked or the sign-in expired; only an explicit Connect fixes it;
 * - `disconnected`: ready, but not running (never started, idle disconnect or an explicit disconnect);
 * - `error`: the server could not be reached or answered with a failure (`detail` is a short, secret-free reason);
 * - `egress-blocked`: the workspace's egress proxy refused a host the server needs (`detail` is `egress-blocked:<host>`);
 * - `needs-attention`: the entry cannot start as stored (unreadable secrets, unsupported transport, invalid OAuth settings);
 * - `disabled`: switched off by the user.
 */
export type QaapUserMcpConnectionState =
    | 'connected'
    | 'connecting'
    | 'needs-sign-in'
    | 'disconnected'
    | 'error'
    | 'egress-blocked'
    | 'needs-attention'
    | 'disabled';

/** Stable `detail` codes of {@link QaapUserMcpStatus}; the browser localizes them. */
export namespace QaapUserMcpStatusDetail {
    export const SECRETS_UNREADABLE = 'secrets-unreadable';
    export const LOCAL_UNSUPPORTED = 'qaap-mcp/local-unsupported';
    export const INVALID_CONFIG = 'invalid-config';
    export const SIGN_IN_EXPIRED = 'sign-in-expired';
    export const AWAITING_SIGN_IN = 'awaiting-sign-in';
    /** The backend has no public https callback URL for OAuth (`QAAP_OAUTH_PUBLIC_URL`), so a sign-in cannot complete. */
    export const CALLBACK_NOT_PUBLIC = 'callback-not-public';
    /** A hosted backend without its egress proxy: the gateway does not reach out without the proxy's allowlist. */
    export const EGRESS_PROXY_MISSING = 'egress-proxy-missing';
    export const IDLE = 'idle';
    export const EGRESS_BLOCKED_PREFIX = 'egress-blocked:';

    export function egressBlocked(host: string): string {
        return `${EGRESS_BLOCKED_PREFIX}${host}`;
    }

    /** The blocked host of an `egress-blocked:<host>` detail, or `undefined` for any other detail. */
    export function blockedHost(detail: string | undefined): string | undefined {
        return detail?.startsWith(EGRESS_BLOCKED_PREFIX) ? detail.slice(EGRESS_BLOCKED_PREFIX.length) || undefined : undefined;
    }
}

export interface QaapUserMcpStatus {
    readonly id: string;
    readonly state: QaapUserMcpConnectionState;
    /** A {@link QaapUserMcpStatusDetail} code or a short error text; never a URL with a query, a token or a header value. */
    readonly detail?: string;
    /** Set with `egress-blocked`: the exact host the proxy refused. */
    readonly blockedHost?: string;
    /**
     * Set with `egress-blocked` when the refused host is neither the server's own address nor its configured
     * authorization server: the REMOTE SERVER named it (discovery metadata, a redirect). A UI must say so before
     * it offers to allow the host, because the allowlist applies to the whole workspace, agents included.
     */
    readonly blockedHostAdvertised?: boolean;
    /** Number of tools listed by the last successful start. */
    readonly toolCount?: number;
    readonly updatedAt: number;
}

/** What `connect` returns: the gateway never opens a browser, the caller does. */
export type QaapUserMcpConnectResult =
    /** Already connected (or connected without asking: stored credentials were enough). */
    | { readonly kind: 'connected'; readonly status: QaapUserMcpStatus }
    /** The user must open `authorizationUrl` (https) and approve; the gateway finishes by itself once the callback arrives. */
    | { readonly kind: 'authorization'; readonly authorizationUrl: string; readonly expiresAt: number; readonly status: QaapUserMcpStatus }
    /** The server cannot be connected now; `status` says why. */
    | { readonly kind: 'unavailable'; readonly status: QaapUserMcpStatus };

/** A server of the registry together with its live status. */
export interface QaapUserMcpServerView {
    readonly server: QaapUserMcpServerSummary;
    readonly status: QaapUserMcpStatus;
}

export interface QaapUserMcpServerList {
    readonly servers: readonly QaapUserMcpServerView[];
}

/** Body of a status event on `GET ${QAAP_USER_MCP_API_PATH}/events` (server-sent events, event name `status`). */
export interface QaapUserMcpStatusEvent {
    readonly id: string;
    /** `undefined` once the server was removed. */
    readonly status?: QaapUserMcpStatus;
}

/** Operations of the gateway for one signed-in owner; the HTTP API and in-process callers share it. */
export interface QaapUserMcpGatewayService {
    list(): Promise<QaapUserMcpServerList>;
    status(id: string): Promise<QaapUserMcpStatus>;
    /** Interactive start: resolves with the authorization URL when the user has to sign in. */
    connect(id: string): Promise<QaapUserMcpConnectResult>;
    /** Stops the session and any pending sign-in. With `signOut`, also deletes the stored OAuth credentials. */
    disconnect(id: string, options?: { readonly signOut?: boolean }): Promise<QaapUserMcpStatus>;
    remove(id: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------------------------
// Agent side ("PR E"): the user's tools reach an agent through the per-task `qaaq` MCP server
// ---------------------------------------------------------------------------------------------

/** HTTP base path of the token-authenticated user-tools API (called by the per-task MCP shim, never by a browser). */
export const QAAP_AGENT_USER_MCP_API_PATH = '/qaap/api/agent-mcp/user';

/** Route (relative to {@link QAAP_AGENT_USER_MCP_API_PATH}) of each operation. `tools` is a `GET`, `call` a `POST` with a JSON body. */
export const QAAP_AGENT_USER_MCP_ROUTES = { tools: '/tools', call: '/call' } as const;

/** Backend switch: `0` keeps the user's MCP tools out of agent turns (the registry and the Settings UI keep working). */
export const QAAP_USER_MCP_AGENT_TOOLS_ENV = 'QAAP_USER_MCP_AGENT_TOOLS';

/** Prefix of every user tool name an agent sees: `u_<alias>__<tool>`. */
export const QAAP_USER_MCP_TOOL_PREFIX = 'u_';

/**
 * Longest exposed tool name. Harnesses show a tool as `mcp__qaaq_<16hex>__<name>`, which is 28 characters before
 * the name, and the strictest provider limit on a whole tool name is 64.
 */
export const QAAP_USER_MCP_EXPOSED_NAME_MAX = 36;

/** An exposed user tool name: `u_<alias>__<tool>` over the characters every harness accepts. */
export const QAAP_USER_MCP_EXPOSED_NAME_PATTERN = /^u_([a-z0-9]{1,8})__([A-Za-z0-9_-]+)$/;

/** Time a server gets, at the start of a turn, to connect and list its tools before the turn goes on without it. */
export const QAAP_USER_MCP_TURN_CONNECT_BUDGET_MS = 5_000;
/** One tool call is cut off after this long (the approval wait is not part of it). */
export const QAAP_USER_MCP_CALL_TIMEOUT_MS = 55_000;
/** Text of a tool result is cut to this many UTF-8 bytes, with a marker. */
export const QAAP_USER_MCP_RESULT_TEXT_MAX_BYTES = 64 * 1024;
/** An image of a tool result larger than this many bytes (decoded) is replaced by a note. */
export const QAAP_USER_MCP_RESULT_IMAGE_MAX_BYTES = 1024 * 1024;
/** A tool description is cut to this many UTF-8 bytes. */
export const QAAP_USER_MCP_DESCRIPTION_MAX_BYTES = 1024;
/** How long the user has to answer the approval card of a tool call. */
export const QAAP_USER_MCP_ASK_TTL_SEC = 300;
/**
 * Most bytes of arguments a call may carry when it needs the user's approval: the card shows ALL of them, so a call
 * with more is refused instead of being approved on a truncated view.
 */
export const QAAP_USER_MCP_APPROVAL_ARGUMENTS_MAX_BYTES = 16 * 1024;
/** Most bytes of tool descriptions and schemas one turn lists in all (the model's context is not free). */
export const QAAP_USER_MCP_TURN_LIST_BUDGET_BYTES = 64 * 1024;
/** Most bytes of one tool's input schema; a bigger one becomes a permissive object schema. */
export const QAAP_USER_MCP_SCHEMA_MAX_BYTES = 4 * 1024;
/** An approval card of a user MCP tool call starts its tool name with this, followed by the server name and `] <tool>`. */
export const QAAP_USER_MCP_APPROVAL_PREFIX = '[User MCP: ';

/**
 * The detail an approval card shows for the arguments of a user MCP tool call: ALL of them, pretty-printed, with every
 * character that could hide text (bidirectional overrides, zero-width marks, line separators) written out as
 * `\uXXXX`, so what the user reads is what runs. JSON already escapes control characters.
 */
export function formatQaapUserMcpApprovalDetail(args: unknown): string {
    // eslint-disable-next-line no-control-regex
    const hidden = /[\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/g;
    return JSON.stringify(args ?? {}, undefined, 2).replace(hidden, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** The harness spellings of a tool of the task's own server (see `qaapAgentPreviewMcpOperation`, which this mirrors). */
const QAAP_USER_MCP_SERVER_NAME_PATTERN = /^qaaq_[0-9a-f]{16}$/;

/**
 * The exposed name (`u_<alias>__<tool>`) of a tool call a harness reports as `mcp__<server>__<name>`,
 * `mcp_<server>_<name>`, `<server>_<name>`, `<server>-<name>` or `<server>/<name>`, where `<server>` is EXACTLY the
 * task's own per-turn server. `undefined` for anything else (another server, a preview or delegation tool).
 */
export function qaapUserMcpExposedName(toolName: string | undefined, serverName: string | undefined): string | undefined {
    const name = toolName?.trim() ?? '';
    if (!serverName || !QAAP_USER_MCP_SERVER_NAME_PATTERN.test(serverName)) {
        return undefined;
    }
    for (const prefix of [`mcp__${serverName}__`, `mcp_${serverName}_`, `${serverName}_`, `${serverName}-`, `${serverName}/`]) {
        const exposed = name.startsWith(prefix) ? name.slice(prefix.length) : undefined;
        if (exposed !== undefined && exposed.length <= QAAP_USER_MCP_EXPOSED_NAME_MAX && QAAP_USER_MCP_EXPOSED_NAME_PATTERN.test(exposed)) {
            return exposed;
        }
    }
    return undefined;
}

/**
 * True when `toolName` is a user MCP tool of the task's own `qaaq` server. The Tool Gate then answers `allow`
 * (origin `gateway`) without a card: the endpoint that runs the call makes the one and only approval decision.
 */
export function isQaapUserMcpToolCall(toolName: string | undefined, serverName: string | undefined): boolean {
    return qaapUserMcpExposedName(toolName, serverName) !== undefined;
}

/** A tool as the shim lists it. No annotations: a remote server's own `readOnlyHint` must never reach the harness. */
export interface QaapAgentUserMcpTool {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: Readonly<Record<string, unknown>>;
}

/** Answer of `GET ${QAAP_AGENT_USER_MCP_API_PATH}/tools`: the turn's snapshot. */
export interface QaapAgentUserMcpToolsResponse {
    readonly tools: readonly QaapAgentUserMcpTool[];
}

/** Body of `POST ${QAAP_AGENT_USER_MCP_API_PATH}/call`. */
export interface QaapAgentUserMcpCallRequest {
    readonly name: string;
    readonly arguments?: Readonly<Record<string, unknown>>;
}

/** One block of a tool result as the shim relays it (text or image only). */
export type QaapAgentUserMcpContent =
    | { readonly type: 'text'; readonly text: string }
    | { readonly type: 'image'; readonly data: string; readonly mimeType: string };

/** Answer of `POST ${QAAP_AGENT_USER_MCP_API_PATH}/call`. A refusal or a tool failure is `isError`, not an HTTP error. */
export interface QaapAgentUserMcpCallResponse {
    readonly content: readonly QaapAgentUserMcpContent[];
    readonly isError?: boolean;
}

export type QaapAgentUserMcpErrorCode = 'unauthorized' | 'forbidden' | 'invalid-request' | 'not-found' | 'internal';

export const QAAP_AGENT_USER_MCP_ERROR_STATUS: Readonly<Record<QaapAgentUserMcpErrorCode, number>> = {
    'unauthorized': 401,
    'forbidden': 403,
    'invalid-request': 400,
    'not-found': 404,
    'internal': 500,
};

// ---------------------------------------------------------------------------------------------
// Attachments: which servers a conversation uses (the composer toggle; consumed by the UI, PR F)
// ---------------------------------------------------------------------------------------------

/** `GET` / `PUT ${QAAP_USER_MCP_API_PATH}/conversations/:conversationId`: the servers attached to a conversation. */
export const QAAP_USER_MCP_CONVERSATIONS_ROUTE = '/conversations';

/** Body of the attachments `PUT` and answer of the `GET`. `serverIds` are registry ids; unknown ids are refused. */
export interface QaapUserMcpAttachments {
    readonly serverIds: readonly string[];
}

/** Most servers one conversation may attach. */
export const QAAP_USER_MCP_MAX_ATTACHED_SERVERS = 16;

/** `POST ${QAAP_USER_MCP_API_PATH}/probe`: finds out, from the backend, whether a server URL needs a sign-in. */
export const QAAP_USER_MCP_PROBE_PATH = `${QAAP_USER_MCP_API_PATH}/probe`;

/** `POST ${QAAP_USER_MCP_API_PATH}/migrate`: one-time, idempotent import of `ai-features.mcp.mcpServers`. */
export const QAAP_USER_MCP_MIGRATE_PATH = `${QAAP_USER_MCP_API_PATH}/migrate`;

/**
 * What the backend learned by calling a server URL once (an MCP `initialize` request). The answer never carries
 * response bodies or headers of the remote server.
 * - `open`: the server answered without asking for credentials;
 * - `oauth`: it answered `401`, so it needs a sign-in (OAuth) or an API key;
 * - `egress-blocked`: the workspace's egress proxy refused `host`; the user may allow it (control plane) and probe again;
 * - `unreachable`: the host did not answer as an MCP server (`detail` is a short code such as `http-404` or `network`);
 * - `invalid-url`: the URL cannot be used (not https, not a public host name).
 */
export type QaapUserMcpProbeResult =
    | { readonly kind: 'open'; readonly host: string }
    | { readonly kind: 'oauth'; readonly host: string }
    /** `advertised`: `host` is not the address that was probed; a redirect named it. The UI must say so before it offers to allow it. */
    | { readonly kind: 'egress-blocked'; readonly host: string; readonly advertised?: boolean }
    | { readonly kind: 'unreachable'; readonly host: string; readonly detail: string }
    | { readonly kind: 'invalid-url' };

/** Body of `POST ${QAAP_USER_MCP_API_PATH}` (adds a remote server; the alias is derived by the backend). */
export interface QaapUserMcpCreateRequest {
    readonly name: string;
    readonly url: string;
    /** Static request headers (an API key, for instance). Sealed at rest and never returned to a browser. */
    readonly headers?: Readonly<Record<string, string>>;
    /** `true` when the server signs in with OAuth (as {@link QaapUserMcpProbeResult} `oauth` suggests). */
    readonly oauth?: boolean;
    readonly policy?: QaapUserMcpPolicy;
    readonly attachMode?: QaapUserMcpAttachMode;
}

/** Body of `PATCH ${QAAP_USER_MCP_API_PATH}/:id`. The URL cannot change: remove the server and add it again. */
export interface QaapUserMcpUpdateRequest {
    readonly name?: string;
    readonly policy?: QaapUserMcpPolicy;
    readonly attachMode?: QaapUserMcpAttachMode;
    readonly enabled?: boolean;
    /** Replaces every static header (`{}` clears them). */
    readonly headers?: Readonly<Record<string, string>>;
}

/** What the one-time import of the old `ai-features.mcp.mcpServers` preference did. Counts only: nothing about the entries. */
export interface QaapUserMcpMigrationResult {
    /** Entries moved into the registry by this call. */
    readonly imported: number;
    /** Entries that were already in the registry (an earlier run) and were only cleaned out of the settings. */
    readonly alreadyImported: number;
    /** Entries left in the settings on purpose: GitHub's managed entry, marketplace plugins, local servers outside a hosted backend. */
    readonly kept: number;
    /** Entries that could not be imported (invalid for the registry) and stay in the settings. */
    readonly failed: number;
    /**
     * Names (the keys the person chose) of the entries removed from the settings files. The browser drops the same
     * keys from its in-memory preference, so a later preference change cannot write the old entries back.
     * Names only: nothing else about an entry is ever returned.
     */
    readonly movedNames: readonly string[];
}

/**
 * Attachments: which servers a conversation uses (the composer toggle). Same names and shapes as the agent side
 * (PR E, `feat/user-mcp-agent-tools`) defines them, so the two merge without a conflict of meaning.
 */
/** `GET` / `PUT ${QAAP_USER_MCP_API_PATH}/conversations/:conversationId`: the servers attached to a conversation. */
export const QAAP_USER_MCP_CONVERSATIONS_ROUTE = '/conversations';

/** Body of the attachments `PUT` and answer of the `GET`. `serverIds` are registry ids; unknown ids are refused. */
export interface QaapUserMcpAttachments {
    readonly serverIds: readonly string[];
}

/**
 * Minimal contract for "this conversation uses these user MCP servers" (the composer toggle). A conversation is
 * identified by an opaque scope key; the agent side (PR E) reads {@link QAAP_USER_MCP_SERVER_IDS_FIELD} from the
 * turn request. Only registry ids travel: never URLs, names or credentials.
 */
export const QAAP_USER_MCP_SERVER_IDS_FIELD = 'userMcpServerIds';

/** At most this many servers are attached to one conversation. */
export const QAAP_USER_MCP_MAX_ATTACHED = 16;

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
