// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createHash } from 'node:crypto';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { MCPServerDescription, MCPServerStatus, RemoteMCPServerDescription } from '@theia/ai-mcp/lib/common/mcp-server-manager';
import type * as http from 'http';
import type * as https from 'https';
import type { MCPOAuthCallbackEndpoint } from '@theia/ai-mcp/lib/node/mcp-oauth-callback-endpoint';
import { MCPOAuthCallbackService, MCP_OAUTH_CALLBACK_TIMEOUT } from '@theia/ai-mcp/lib/node/mcp-oauth-callback-service';
import { deriveCredentialScope, mcpOAuthAccount, MCP_OAUTH_KEYSTORE_SERVICE, parseStoredTokens } from '@theia/ai-mcp/lib/node/mcp-oauth-keystore';
import { isQaapTenantBackendMode, QAAP_TENANT_LOGIN_ENV } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import {
    QAAP_USER_MCP_MAX_ATTACHED_SERVERS,
    QaapUserMcpConnectionState,
    QaapUserMcpConnectResult,
    QaapUserMcpGatewayService,
    QaapUserMcpProbeResult,
    QaapUserMcpServer,
    QaapUserMcpServerInput,
    QaapUserMcpServerList,
    QaapUserMcpServerPatch,
    QaapUserMcpServerSummary,
    QaapUserMcpStatus,
    QaapUserMcpStatusDetail,
} from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { isQaapHostedOrTenantBackendRuntime } from '../qaap-docker-control-plane';
import { QaapUserMcpConnection } from './qaap-user-mcp-connection';
import { QaapUserMcpEgressGuard, QaapUserMcpFetch, QaapUserMcpRefreshSingleFlight } from './qaap-user-mcp-egress-guard';
import { QaapUserMcpKeyStore } from './qaap-user-mcp-key-store';
import { QaapUserMcpProbe } from './qaap-user-mcp-probe';
import {
    isQaapUserMcpCallbackPublic,
    QaapUserMcpAuthorizationCapture,
    QaapUserMcpOAuthClientProviderFactory,
    resolveQaapUserMcpCallbackUrl,
} from './qaap-user-mcp-oauth';
import { QaapUserMcpRegistry, QaapUserMcpRegistryError } from './qaap-user-mcp-registry';

/** Environment switch: `0` keeps the gateway from reconnecting stored servers when the backend starts. */
export const QAAP_USER_MCP_AUTOSTART_ENV = 'QAAP_USER_MCP_AUTOSTART';
/** Environment override of the idle disconnect, in milliseconds. */
export const QAAP_USER_MCP_IDLE_MS_ENV = 'QAAP_USER_MCP_IDLE_MS';

const DEFAULT_IDLE_MS = 15 * 60_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
/** After a failed non-interactive start the gateway does not try again for this long (every turn would otherwise retry). */
const FAILURE_BACKOFF_MS = 30_000;
const RESTORE_CONCURRENCY = 4;
const MAX_DETAIL_LENGTH = 200;

/** A tool of a connected server as {@link QaapUserMcpGateway.listTools} reports it. */
export interface QaapUserMcpListedTool {
    readonly name: string;
    readonly description?: string;
    readonly readOnlyHint?: boolean;
    /** The server's own JSON Schema; untrusted text, to be cleaned before a model sees it. */
    readonly inputSchema?: unknown;
}

export type QaapUserMcpGatewayErrorCode = 'forbidden' | 'not-connected';

/** Stable, secret-free error of the gateway: callers branch on `code`. */
export class QaapUserMcpGatewayError extends Error {
    constructor(readonly code: QaapUserMcpGatewayErrorCode, message: string) {
        super(message);
        this.name = 'QaapUserMcpGatewayError';
    }
}

export interface QaapUserMcpGatewayOptions {
    readonly registry: QaapUserMcpRegistry;
    /** Shared with upstream's `/mcp/oauth/callback` route, which completes the flows that wait on it. */
    readonly callbackService: MCPOAuthCallbackService;
    /** Default: `https://<QAAP_PUBLIC_HOST>/mcp/oauth/callback`. */
    readonly callbackUrl?: string;
    /** The desktop app's own address for these redirects: its backend refuses a page without the app's token. */
    readonly callbackEndpoint?: MCPOAuthCallbackEndpoint;
    /** Default: hosted or per-tenant backends are strict (https only, public hosts only). */
    readonly strict?: boolean;
    /** The network call under the guard; `globalThis.fetch` unless a test replaces it. */
    readonly fetch?: QaapUserMcpFetch;
    readonly guard?: QaapUserMcpEgressGuard;
    /**
     * Strict gateways refuse to reach out unless the egress proxy is configured (`HTTPS_PROXY`): the proxy's
     * allowlist and private-destination denials are what actually bound the network, the guard only explains.
     * Default: required when strict and the environment has no proxy.
     */
    readonly requireProxy?: boolean;
    /** Idle time after which a live session is closed. Default 15 minutes (or `QAAP_USER_MCP_IDLE_MS`). */
    readonly idleMs?: number;
    /** How long `connect` / `ensureConnected` wait for an outcome before answering "still connecting". */
    readonly connectTimeoutMs?: number;
    readonly now?: () => number;
    /** The only owner this gateway serves (a tenant backend's own login). Default: the tenant login of the environment, if any. */
    readonly tenantLogin?: string;
    /** Run the idle sweep on a timer (default). Tests drive {@link QaapUserMcpGateway.sweepIdle} themselves. */
    readonly sweepTimer?: boolean;
}

export interface QaapUserMcpStatusChange {
    readonly owner: string;
    readonly id: string;
    /** `undefined` once the server was removed. */
    readonly status: QaapUserMcpStatus | undefined;
}

interface GatewayEntry {
    readonly owner: string;
    readonly id: string;
    fingerprint: string;
    connection?: QaapUserMcpConnection;
    capture?: QaapUserMcpAuthorizationCapture;
    statusSubscription?: { dispose(): void };
    /** A sign-in page was handed out and the flow is waiting for its callback. */
    pending?: { readonly expiresAt: number };
    /** The sign-in wait ended without a callback. */
    signInExpired?: boolean;
    /** The in-flight start; later callers join it instead of starting another one (the per-server mutex). */
    starting?: Promise<void>;
    /** Whether the in-flight start is the user's Connect (it may still produce an authorization URL). */
    startInteractive?: boolean;
    /**
     * The start that is being PREPARED right now (stale connection closing, credentials being checked), before any
     * connection exists. It is published synchronously, before the first `await`, and every other start joins it, so
     * two callers can never each create a connection for one server (and refresh one rotating token twice).
     */
    launching?: { readonly interactive: boolean; readonly done: Promise<void>; readonly result?: Promise<QaapUserMcpConnectResult> };
    /**
     * Attempt counter. Disconnect, sign-out and removal increment it; a start that was prepared before that sees a
     * different value after each of its awaits and gives up before it creates a connection or a key store.
     */
    generation: number;
    /** This connection's own credential store, revoked before the connection closes (see {@link QaapUserMcpKeyStore.revoke}). */
    keyStore?: QaapUserMcpKeyStore;
    /** The server was removed while a call was in flight: nothing may start on this entry any more. */
    removed?: boolean;
    lastUsed: number;
    inFlight: number;
    toolCount?: number;
    closedForIdle?: boolean;
    lastFailureAt?: number;
    lastEmitted?: string;
}

/**
 * Root-level owner of the user's remote MCP sessions (one `MCPServer` per enabled server of the registry).
 *
 * Why not upstream's `MCPServerManager`: that one is per frontend connection, keeps its credentials in a
 * keystore that falls back to memory, and opens the authorization URL in whatever browser the frontend is.
 * Agents and background turns need the sessions with no browser tab open, so the gateway:
 * - lives once per backend (one backend per tenant in production) and is keyed by registry id;
 * - stores tokens in the owner's sealed {@link QaapUserMcpKeyStore}, so a restart reconnects silently;
 * - CAPTURES the authorization URL for the user's explicit Connect and never opens anything; every other
 *   start (restore, agents, idle reconnect) is non-interactive and can never request a sign-in;
 * - shares one in-flight start per server and one in-flight refresh per refresh token;
 * - closes sessions that were idle, keeping the tokens;
 * - reports `egress-blocked:<host>` when the egress proxy refuses a host the server needs.
 *
 * A gateway only serves its tenant: in a per-tenant backend any other owner is refused.
 */
export class QaapUserMcpGateway implements BackendApplicationContribution {

    protected readonly registry: QaapUserMcpRegistry;
    protected readonly callbackService: MCPOAuthCallbackService;
    protected callbackUrl: string;
    protected readonly callbackEndpoint: MCPOAuthCallbackEndpoint | undefined;
    /** `true` when the address was given, not worked out from where this backend listens. */
    protected readonly callbackFixed: boolean;
    protected httpServer: Pick<http.Server | https.Server, 'address'> | undefined;
    protected readonly strict: boolean;
    protected readonly guard: QaapUserMcpEgressGuard;
    protected readonly prober: QaapUserMcpProbe;
    protected readonly requireProxy: boolean;
    protected readonly idleMs: number;
    protected readonly connectTimeoutMs: number;
    protected readonly now: () => number;
    protected readonly tenantLogin: string | undefined;
    protected readonly sweepTimer: boolean;

    protected readonly entries = new Map<string, GatewayEntry>();
    protected readonly onDidChangeStatusEmitter = new Emitter<QaapUserMcpStatusChange>();
    readonly onDidChangeStatus: Event<QaapUserMcpStatusChange> = this.onDidChangeStatusEmitter.event;
    protected sweeper: NodeJS.Timeout | undefined;
    protected disposed = false;

    constructor(options: QaapUserMcpGatewayOptions) {
        this.registry = options.registry;
        this.callbackService = options.callbackService;
        this.callbackUrl = options.callbackUrl ?? resolveQaapUserMcpCallbackUrl();
        this.callbackEndpoint = options.callbackEndpoint;
        this.callbackFixed = options.callbackUrl !== undefined || isQaapUserMcpCallbackPublic(this.callbackUrl);
        this.strict = options.strict ?? isQaapHostedOrTenantBackendRuntime();
        this.guard = options.guard ?? new QaapUserMcpEgressGuard({ strict: this.strict, fetch: options.fetch });
        this.requireProxy = options.requireProxy ?? (this.strict && !QaapUserMcpGateway.proxyConfigured());
        this.prober = new QaapUserMcpProbe(this.guard, () => this.requireProxy);
        this.idleMs = options.idleMs ?? QaapUserMcpGateway.envIdleMs() ?? DEFAULT_IDLE_MS;
        this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
        this.now = options.now ?? Date.now;
        this.tenantLogin = (options.tenantLogin ?? (isQaapTenantBackendMode() ? process.env[QAAP_TENANT_LOGIN_ENV] : undefined))?.trim().toLowerCase() || undefined;
        this.sweepTimer = options.sweepTimer ?? true;
    }

    // ---- lifecycle -------------------------------------------------------------------------------------------

    /** Reconnects the tenant's stored servers (silently) so agents find them ready after a restart. */
    onStart(server?: http.Server | https.Server): void {
        this.httpServer = server;
        if (this.tenantLogin && process.env[QAAP_USER_MCP_AUTOSTART_ENV]?.trim() !== '0') {
            void this.restore(this.tenantLogin).catch(error =>
                console.warn(`[qaap-user-mcp] could not restore the stored servers: ${QaapUserMcpGateway.describeError(error)}`));
        }
    }

    async onStop(): Promise<void> {
        await this.dispose();
    }

    async dispose(): Promise<void> {
        this.disposed = true;
        if (this.sweeper) {
            clearInterval(this.sweeper);
            this.sweeper = undefined;
        }
        const entries = [...this.entries.values()];
        this.entries.clear();
        await Promise.all(entries.map(entry => this.closeConnection(entry)));
        this.onDidChangeStatusEmitter.dispose();
    }

    /** Throws `forbidden` unless this backend may serve `login`; returns the normalized owner. */
    assertServesOwner(login: string): string {
        return this.owner(login);
    }

    /** The operations of this gateway for one signed-in owner. */
    forOwner(owner: string): QaapUserMcpGatewayService {
        const login = this.owner(owner);
        return {
            list: () => this.list(login),
            status: id => this.status(login, id),
            connect: id => this.connect(login, id),
            disconnect: (id, options) => this.disconnect(login, id, options),
            remove: id => this.remove(login, id),
        };
    }

    // ---- queries ---------------------------------------------------------------------------------------------

    async list(ownerLogin: string): Promise<QaapUserMcpServerList> {
        const owner = this.owner(ownerLogin);
        const servers = this.registry.list(owner);
        return {
            localServers: !this.strict,
            servers: await Promise.all(servers.map(async server => ({
                server: QaapUserMcpRegistry.summarize(server),
                status: await this.statusOf(owner, server),
            }))),
        };
    }

    async status(ownerLogin: string, id: string): Promise<QaapUserMcpStatus> {
        const owner = this.owner(ownerLogin);
        return this.statusOf(owner, this.load(owner, id));
    }

    // ---- connect / disconnect / remove -----------------------------------------------------------------------

    /**
     * The user's explicit Connect. Resolves with the authorization URL when the server needs a sign-in; the
     * caller opens it (the gateway never does) and the connection completes by itself when the provider
     * redirects to the callback route. A second Connect while that page is still valid returns the same URL.
     */
    async connect(ownerLogin: string, id: string): Promise<QaapUserMcpConnectResult> {
        const owner = this.owner(ownerLogin);
        let server = this.load(owner, id);
        const blocked = this.refusal(server);
        if (blocked) {
            return { kind: 'unavailable', status: blocked };
        }
        const entry = this.entryFor(owner, server);
        let joinedSilentStart = false;
        for (;;) {
            entry.lastUsed = this.now();
            if (entry.connection?.isRunning()) {
                return { kind: 'connected', status: await this.statusOf(owner, server) };
            }
            const pendingUrl = entry.capture?.authorizationUrl;
            if (pendingUrl && entry.pending && entry.pending.expiresAt > this.now() && entry.starting) {
                return { kind: 'authorization', authorizationUrl: pendingUrl, expiresAt: entry.pending.expiresAt, status: await this.statusOf(owner, server) };
            }
            if (entry.launching?.interactive && entry.launching.result) {
                // A second Connect while the first is still being prepared: share it, never start another flow.
                return entry.launching.result;
            }
            if (entry.launching) {
                // A silent start is being prepared: let it publish its connection first.
                await entry.launching.done;
            } else if (entry.starting && entry.startInteractive && entry.connection && entry.capture) {
                // A second Connect while the first has not produced its URL yet: join it, never cancel it.
                return this.interactiveOutcome(entry, server, entry.connection, entry.capture, entry.starting);
            } else if (entry.starting && !joinedSilentStart) {
                // A healthy silent start (restore, agent) is not cancelled by a click: wait for it, then decide.
                joinedSilentStart = true;
                await Promise.race([entry.starting.catch(() => undefined), this.timeout()]);
            } else {
                break;
            }
            // Whatever happened while waiting (disconnect, edit, removal) is judged on fresh state.
            server = this.load(owner, id);
            if (this.entries.get(this.key(owner, id)) !== entry || this.refusal(server)) {
                return this.connect(owner, id);
            }
        }
        if (this.strict && !isQaapUserMcpCallbackPublic(this.callbackUrl)) {
            // The provider would redirect the authorization code to a loopback address: never start such a sign-in.
            return { kind: 'unavailable', status: this.attention(server, QaapUserMcpStatusDetail.CALLBACK_NOT_PUBLIC) };
        }
        // Published before anything is awaited: from here on every other start joins this one.
        const result = this.beginInteractive(entry, server, entry.generation);
        const launching = { interactive: true, result, done: result.then(() => undefined, () => undefined) };
        entry.launching = launching;
        void launching.done.then(() => {
            if (entry.launching === launching) {
                entry.launching = undefined;
            }
        });
        return result;
    }

    /** Where the provider sends the user back to, on the user's own computer: known only once this backend listens. */
    protected async locateCallback(): Promise<void> {
        if (this.callbackFixed || this.strict) {
            return;
        }
        const address = this.httpServer?.address();
        this.callbackUrl = this.callbackEndpoint
            ? await this.callbackEndpoint.getRedirectUrl()
            : resolveQaapUserMcpCallbackUrl(process.env, address && typeof address === 'object' ? address.port : undefined);
    }

    protected async beginInteractive(entry: GatewayEntry, server: QaapUserMcpServer, generation: number): Promise<QaapUserMcpConnectResult> {
        // A stale attempt (expired sign-in, failed start) is cancelled before the new one starts.
        await this.closeConnection(entry);
        try {
            await this.locateCallback();
        } catch (error) {
            // Another app of this computer has the port the provider comes back to.
            console.warn(`[qaap-user-mcp] no address for the sign-in: ${QaapUserMcpGateway.describeError(error)}`);
            return { kind: 'unavailable', status: { id: server.id, state: 'error', detail: QaapUserMcpGateway.describeError(error), updatedAt: this.now() } };
        }
        if (this.launchCancelled(entry, generation)) {
            // A Disconnect, sign-out or removal came in while the old connection was closing: this Connect is void.
            return { kind: 'unavailable', status: await this.statusOf(entry.owner, server) };
        }
        entry.closedForIdle = false;
        entry.signInExpired = false;

        const { connection, capture, started } = this.startConnection(entry, server, true);
        return this.interactiveOutcome(entry, server, connection, capture, started);
    }

    /** What the user's Connect answers: the sign-in URL, "connected", or why the server is not available. */
    protected async interactiveOutcome(
        entry: GatewayEntry,
        server: QaapUserMcpServer,
        connection: QaapUserMcpConnection,
        capture: QaapUserMcpAuthorizationCapture,
        started: Promise<void>,
    ): Promise<QaapUserMcpConnectResult> {
        const outcome = await Promise.race([
            capture.whenCaptured().then(url => ({ kind: 'url' as const, url })),
            started.then(() => ({ kind: 'settled' as const })),
            this.timeout(),
        ]);
        if (outcome.kind === 'url') {
            entry.pending ??= { expiresAt: this.now() + MCP_OAUTH_CALLBACK_TIMEOUT };
            await this.emitIfChanged(entry, server);
            return {
                kind: 'authorization',
                authorizationUrl: outcome.url,
                expiresAt: entry.pending.expiresAt,
                status: await this.statusOf(entry.owner, server),
            };
        }
        const status = await this.statusOf(entry.owner, server);
        return connection.isRunning() ? { kind: 'connected', status } : { kind: 'unavailable', status };
    }

    /**
     * Brings a server up without any user interaction: stored tokens (refreshed if expired) or no OAuth at
     * all. A server that needs a sign-in is reported as such and nothing is requested. Concurrent callers
     * share one start. Used by agents, the restore after a restart and every tool call.
     */
    async ensureConnected(ownerLogin: string, id: string): Promise<QaapUserMcpStatus> {
        const owner = this.owner(ownerLogin);
        const server = this.load(owner, id);
        const blocked = this.refusal(server);
        if (blocked) {
            return blocked;
        }
        const entry = this.entryFor(owner, server);
        entry.lastUsed = this.now();
        if (entry.connection?.isRunning()) {
            return this.statusOf(owner, server);
        }
        if (entry.pending && entry.pending.expiresAt > this.now()) {
            // The user is signing in: never start a second flow next to it.
            return this.statusOf(owner, server);
        }
        if (!entry.launching && !entry.starting) {
            // Published before anything is awaited: every concurrent caller joins this one attempt.
            const launching = { interactive: false, done: this.launchSilently(entry, server, entry.generation) };
            entry.launching = launching;
            void launching.done.then(() => {
                if (entry.launching === launching) {
                    entry.launching = undefined;
                }
            });
        }
        await Promise.race([
            (async () => {
                await entry.launching?.done;
                await entry.starting?.catch(() => undefined);
            })(),
            this.timeout(),
        ]);
        return this.statusOf(owner, server);
    }

    /** Prepares and starts a silent connection. Never rejects; gives up whenever the attempt was invalidated meanwhile. */
    protected async launchSilently(entry: GatewayEntry, server: QaapUserMcpServer, generation: number): Promise<void> {
        try {
            if (server.oauth && !await this.hasUsableTokens(entry.owner, server)) {
                return;
            }
            if (this.launchCancelled(entry, generation)
                || (entry.lastFailureAt !== undefined && this.now() - entry.lastFailureAt < FAILURE_BACKOFF_MS)) {
                return;
            }
            await this.closeConnection(entry);
            if (this.launchCancelled(entry, generation)) {
                return;
            }
            entry.closedForIdle = false;
            entry.signInExpired = false;
            this.startConnection(entry, server, false);
        } catch (error) {
            console.warn(`[qaap-user-mcp] could not start server ${entry.id}: ${QaapUserMcpGateway.describeError(error)}`);
        }
    }

    /** Whether the attempt that read `generation` was invalidated (disconnect, sign-out, removal, edit, shutdown). */
    protected launchCancelled(entry: GatewayEntry, generation: number): boolean {
        return this.disposed || !!entry.removed || entry.generation !== generation || this.entries.get(this.key(entry.owner, entry.id)) !== entry;
    }

    /** Stops the session and any pending sign-in; `signOut` also deletes the stored OAuth credentials. */
    async disconnect(ownerLogin: string, id: string, options: { readonly signOut?: boolean } = {}): Promise<QaapUserMcpStatus> {
        const owner = this.owner(ownerLogin);
        const server = this.load(owner, id);
        const entry = this.entries.get(this.key(owner, id));
        if (entry) {
            // First, synchronously: a start that is still being prepared must not create a connection afterwards.
            entry.generation++;
            entry.pending = undefined;
            entry.signInExpired = false;
            entry.lastFailureAt = undefined;
            await this.closeConnection(entry);
        }
        if (options.signOut) {
            this.registry.clearOAuthCredentials(owner, id);
        }
        const status = await this.statusOf(owner, server);
        if (entry) {
            await this.emitIfChanged(entry, server);
        }
        return status;
    }

    async remove(ownerLogin: string, id: string): Promise<boolean> {
        const owner = this.owner(ownerLogin);
        const entry = this.entries.get(this.key(owner, id));
        if (entry) {
            this.entries.delete(this.key(owner, id));
            entry.removed = true;
            entry.generation++;
            entry.pending = undefined;
            await this.closeConnection(entry);
        }
        const removed = this.registry.remove(owner, id);
        if (removed) {
            this.onDidChangeStatusEmitter.fire({ owner, id, status: undefined });
        }
        return removed;
    }

    // ---- create / update / probe -----------------------------------------------------------------------------

    /**
     * Adds a remote server. The URL must be one the gateway will actually call (`https` and a public host name in a
     * hosted backend), so a server that could never connect is refused here instead of being stored.
     */
    async create(ownerLogin: string, input: Omit<QaapUserMcpServerInput, 'alias'> & { readonly alias?: string }): Promise<QaapUserMcpServerSummary> {
        const owner = this.owner(ownerLogin);
        this.assertCallable(input.target);
        const alias = input.alias || this.registry.suggestAlias(owner, input.name);
        const server = this.registry.create(owner, { ...input, alias, transport: 'http' });
        this.onDidChangeStatusEmitter.fire({ owner, id: server.id, status: await this.statusOf(owner, server) });
        return QaapUserMcpRegistry.summarize(server);
    }

    /**
     * Changes a server. Name, policy, attach mode and static headers never touch the live session unless they
     * change what it depends on (headers do: the old session is replaced); switching a server off closes it.
     */
    async update(ownerLogin: string, id: string, patch: QaapUserMcpServerPatch): Promise<QaapUserMcpServerSummary> {
        const owner = this.owner(ownerLogin);
        if (patch.target !== undefined) {
            this.assertCallable(patch.target);
        }
        const server = this.registry.update(owner, id, patch);
        if (this.entries.has(this.key(owner, id))) {
            // A changed fingerprint closes the stale session.
            this.entryFor(owner, server);
        }
        if (patch.enabled === false) {
            await this.disconnect(owner, id);
        }
        this.onDidChangeStatusEmitter.fire({ owner, id, status: await this.statusOf(owner, server) });
        return QaapUserMcpRegistry.summarize(server);
    }

    /** Calls `url` once and reports whether it needs a sign-in (see {@link QaapUserMcpProbe}). */
    async probe(ownerLogin: string, url: string): Promise<QaapUserMcpProbeResult> {
        this.owner(ownerLogin);
        return this.prober.probe(url);
    }

    protected assertCallable(url: string): void {
        try {
            this.guard.assertAllowed(typeof url === 'string' ? url.trim() : '');
        } catch {
            throw new QaapUserMcpRegistryError('url-not-allowed', 'The gateway does not call this URL');
        }
    }

    // ---- tools -----------------------------------------------------------------------------------------------

    /** The tools of a connected server (connecting it without interaction first). */
    async listTools(ownerLogin: string, id: string): Promise<QaapUserMcpListedTool[]> {
        const entry = await this.requireConnected(ownerLogin, id);
        const { tools } = await this.run(entry, () => entry.connection!.getTools());
        entry.toolCount = tools.length;
        return tools.map(tool => ({
            name: tool.name,
            description: tool.description,
            readOnlyHint: tool.annotations?.readOnlyHint,
            inputSchema: tool.inputSchema,
        }));
    }

    /**
     * Calls a tool of a connected server. The arguments are data for the server; nothing here interprets them.
     * With `options` the call gets a deadline and an abort signal that reach the request (the agent endpoint's).
     */
    async callTool(
        ownerLogin: string,
        id: string,
        toolName: string,
        args: Record<string, unknown>,
        options?: { readonly signal?: AbortSignal; readonly timeoutMs: number },
    ): ReturnType<QaapUserMcpConnection['callTool']> {
        const entry = await this.requireConnected(ownerLogin, id);
        return this.run(entry, () => options
            ? entry.connection!.callToolBounded(toolName, args ?? {}, options)
            : entry.connection!.callTool(toolName, JSON.stringify(args ?? {})));
    }

    /** Ids of the servers the owner attached to a conversation. */
    getAttachments(ownerLogin: string, conversationId: string): string[] {
        return this.registry.getAttachments(this.owner(ownerLogin), conversationId);
    }

    /** Replaces the servers attached to a conversation (the composer toggle); see {@link QaapUserMcpRegistry.setAttachments}. */
    setAttachments(ownerLogin: string, conversationId: string, serverIds: readonly string[]): string[] {
        return this.registry.setAttachments(this.owner(ownerLogin), conversationId, serverIds, QAAP_USER_MCP_MAX_ATTACHED_SERVERS);
    }

    /** `alias → server id` of the owner's servers: the map behind the `u_<alias>__<tool>` names agents see. */
    aliasMap(ownerLogin: string): ReadonlyMap<string, string> {
        const owner = this.owner(ownerLogin);
        return new Map(this.registry.list(owner).map(server => [server.alias, server.id]));
    }

    // ---- restore and idle ------------------------------------------------------------------------------------

    /** Reconnects every enabled server that can start by itself (no sign-in needed). Failures stay per server. */
    async restore(ownerLogin: string): Promise<void> {
        const owner = this.owner(ownerLogin);
        const candidates = this.registry.list(owner).filter(server => server.enabled && !this.refusal(server));
        let next = 0;
        const worker = async (): Promise<void> => {
            while (next < candidates.length && !this.disposed) {
                const server = candidates[next++];
                try {
                    await this.ensureConnected(owner, server.id);
                } catch (error) {
                    console.warn(`[qaap-user-mcp] restore of server ${server.id} failed: ${QaapUserMcpGateway.describeError(error)}`);
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(RESTORE_CONCURRENCY, candidates.length) }, worker));
    }

    /** Closes the live sessions that were idle for `idleMs` (and have no call in flight). Tokens stay stored. */
    async sweepIdle(): Promise<number> {
        const cutoff = this.now() - this.idleMs;
        const idle = [...this.entries.values()].filter(entry =>
            entry.connection?.isRunning() && entry.inFlight === 0 && entry.lastUsed <= cutoff);
        await Promise.all(idle.map(async entry => {
            await this.closeConnection(entry);
            entry.closedForIdle = true;
            const server = this.registry.get(entry.owner, entry.id);
            if (server) {
                await this.emitIfChanged(entry, server);
            }
        }));
        return idle.length;
    }

    // ---- internals -------------------------------------------------------------------------------------------

    protected owner(login: string): string {
        const owner = QaapUserMcpRegistry.normalizeOwner(login);
        if (this.strict && !this.tenantLogin) {
            // A hosted process that serves several users shares one OAuth callback table: a sign-in started by one
            // user could be completed by another's authorization code. Only a per-tenant backend keeps them apart.
            throw new QaapUserMcpGatewayError('forbidden', 'User MCP servers run in the per-tenant backend only');
        }
        if (this.tenantLogin && owner !== this.tenantLogin) {
            throw new QaapUserMcpGatewayError('forbidden', 'This gateway serves a single user');
        }
        return owner;
    }

    protected key(owner: string, id: string): string {
        return `${owner}\n${id}`;
    }

    protected load(owner: string, id: string): QaapUserMcpServer {
        const server = this.registry.get(owner, id);
        if (!server) {
            throw new QaapUserMcpRegistryError('not-found', 'User MCP server not found');
        }
        return server;
    }

    protected attention(server: QaapUserMcpServer, detail: string): QaapUserMcpStatus {
        return { id: server.id, state: 'needs-attention', detail, updatedAt: this.now() };
    }

    /** The status that keeps a server from starting at all, or `undefined` when it may start. */
    protected refusal(server: QaapUserMcpServer): QaapUserMcpStatus | undefined {
        const status = (state: QaapUserMcpConnectionState, detail?: string): QaapUserMcpStatus =>
            ({ id: server.id, state, ...(detail ? { detail } : {}), updatedAt: this.now() });
        if (!server.enabled) {
            return status('disabled');
        }
        if (server.transport !== 'http') {
            return status('needs-attention', QaapUserMcpStatusDetail.LOCAL_UNSUPPORTED);
        }
        if (server.secretsUnreadable) {
            return status('needs-attention', QaapUserMcpStatusDetail.SECRETS_UNREADABLE);
        }
        if (this.requireProxy) {
            return status('needs-attention', QaapUserMcpStatusDetail.EGRESS_PROXY_MISSING);
        }
        // A static client secret would otherwise go to whichever authorization server the remote server advertises.
        if (server.oauth?.clientSecret && !server.oauth.authorizationServer) {
            return status('needs-attention', QaapUserMcpStatusDetail.INVALID_CONFIG);
        }
        // Rows written by an older build or edited on disk skip the registry's own validation: check again.
        for (const value of [server.oauth?.authorizationServer, server.oauth?.resource]) {
            if (value !== undefined && value !== '' && QaapUserMcpRegistry.oauthUrlProblem(value)) {
                return status('needs-attention', QaapUserMcpStatusDetail.INVALID_CONFIG);
            }
        }
        try {
            this.guard.assertAllowed(server.target);
        } catch {
            return status('needs-attention', QaapUserMcpStatusDetail.INVALID_CONFIG);
        }
        return undefined;
    }

    protected description(server: QaapUserMcpServer): RemoteMCPServerDescription {
        const headers = Object.keys(server.headers).length > 0 ? { ...server.headers } : undefined;
        return {
            // The registry id is the OAuth account prefix: it routes the credentials of this server only.
            name: server.id,
            serverUrl: server.target.trim(),
            autostart: false,
            ...(headers && { headers }),
            ...(server.oauth && {
                oauth: {
                    clientId: server.oauth.clientId || undefined,
                    clientSecret: server.oauth.clientSecret || undefined,
                    scopes: server.oauth.scopes ? [...server.oauth.scopes] : undefined,
                    authorizationServer: server.oauth.authorizationServer || undefined,
                    resource: server.oauth.resource || undefined,
                },
            }),
        };
    }

    /** What the live connection depends on; a change replaces it. */
    protected fingerprint(server: QaapUserMcpServer): string {
        return createHash('sha256').update(JSON.stringify([server.target, server.headers, server.oauth ?? null])).digest('hex');
    }

    protected entryFor(owner: string, server: QaapUserMcpServer): GatewayEntry {
        const key = this.key(owner, server.id);
        const fingerprint = this.fingerprint(server);
        let entry = this.entries.get(key);
        if (entry && entry.fingerprint !== fingerprint) {
            // The server was edited: the old session belongs to the old configuration.
            const stale = entry;
            stale.pending = undefined;
            void this.closeConnection(stale);
            entry = undefined;
        }
        if (!entry) {
            entry = { owner, id: server.id, fingerprint, lastUsed: this.now(), inFlight: 0, generation: 0 };
            this.entries.set(key, entry);
        }
        return entry;
    }

    protected startConnection(entry: GatewayEntry, server: QaapUserMcpServer, interactive: boolean): {
        readonly connection: QaapUserMcpConnection;
        readonly capture: QaapUserMcpAuthorizationCapture;
        readonly started: Promise<void>;
    } {
        if (entry.removed) {
            throw new QaapUserMcpRegistryError('not-found', 'User MCP server not found');
        }
        if (entry.connection) {
            // Every caller closes the previous connection first; two live connections would refresh one token twice.
            throw new Error('A connection is already live for this server');
        }
        const capture = new QaapUserMcpAuthorizationCapture(this.callbackUrl, this.strict);
        const keyStore = new QaapUserMcpKeyStore(this.registry, entry.owner);
        const factory = new QaapUserMcpOAuthClientProviderFactory({
            keyStore,
            callbackService: this.callbackService,
            capture,
        });
        const connection = new QaapUserMcpConnection(
            this.description(server) as MCPServerDescription,
            factory,
            new QaapUserMcpRefreshSingleFlight(this.guard.fetch).fetch,
        );
        entry.connection = connection;
        entry.capture = capture;
        entry.keyStore = keyStore;
        entry.startInteractive = interactive;
        entry.statusSubscription = connection.onDidUpdateStatus(() => void this.emitIfChanged(entry, server));
        this.ensureSweeper();
        const started = connection.start({ interactive }).then(
            () => this.afterStart(entry, server, connection),
            error => this.afterStart(entry, server, connection, error),
        );
        entry.starting = started.finally(() => {
            if (entry.connection === connection) {
                entry.starting = undefined;
            }
        });
        // Nobody may be awaiting `starting` (connect returns on the URL): never an unhandled rejection.
        entry.starting.catch(() => undefined);
        return { connection, capture, started: entry.starting };
    }

    protected async afterStart(entry: GatewayEntry, server: QaapUserMcpServer, connection: QaapUserMcpConnection, error?: unknown): Promise<void> {
        if (entry.connection !== connection) {
            return;
        }
        const wasWaitingForSignIn = !!entry.pending;
        const signInWindowOver = !!entry.pending && entry.pending.expiresAt <= this.now() + 1_000;
        entry.pending = undefined;
        if (error) {
            console.warn(`[qaap-user-mcp] start of server ${server.id} failed: ${QaapUserMcpGateway.describeError(error)}`);
        }
        if (connection.isRunning()) {
            entry.lastFailureAt = undefined;
            entry.signInExpired = false;
            try {
                entry.toolCount = (await connection.getTools()).tools.length;
            } catch {
                // The tool list is informational here; the next listTools surfaces a real failure.
            }
        } else {
            entry.signInExpired = wasWaitingForSignIn && signInWindowOver;
            if (!wasWaitingForSignIn) {
                entry.lastFailureAt = this.now();
            }
        }
        await this.emitIfChanged(entry, server);
    }

    protected async requireConnected(ownerLogin: string, id: string): Promise<GatewayEntry> {
        const owner = this.owner(ownerLogin);
        const status = await this.ensureConnected(owner, id);
        const entry = this.entries.get(this.key(owner, id));
        if (status.state !== 'connected' || !entry?.connection?.isRunning()) {
            throw new QaapUserMcpGatewayError('not-connected', `The MCP server is not connected (${status.state})`);
        }
        return entry;
    }

    protected async run<T>(entry: GatewayEntry, operation: () => Promise<T>): Promise<T> {
        entry.inFlight++;
        entry.lastUsed = this.now();
        try {
            return await operation();
        } catch (error) {
            // A refused destination during a call changes what the user has to fix.
            const server = this.registry.get(entry.owner, entry.id);
            if (server) {
                await this.emitIfChanged(entry, server);
            }
            throw error;
        } finally {
            entry.inFlight--;
            entry.lastUsed = this.now();
        }
    }

    protected async closeConnection(entry: GatewayEntry): Promise<void> {
        const connection = entry.connection;
        // First: a token request already in flight must not write its answer back once this connection is closed
        // (sign out, idle close, edit, removal). The next connection gets a store of its own.
        entry.keyStore?.revoke();
        entry.keyStore = undefined;
        entry.statusSubscription?.dispose();
        entry.statusSubscription = undefined;
        entry.connection = undefined;
        entry.capture = undefined;
        entry.starting = undefined;
        entry.startInteractive = undefined;
        entry.toolCount = undefined;
        if (connection) {
            try {
                // `stop()` also cancels an authorization that is waiting for its callback.
                await connection.stop();
            } catch (error) {
                console.warn(`[qaap-user-mcp] closing server ${entry.id} failed: ${QaapUserMcpGateway.describeError(error)}`);
            }
        }
    }

    protected async statusOf(owner: string, server: QaapUserMcpServer): Promise<QaapUserMcpStatus> {
        const refused = this.refusal(server);
        if (refused) {
            return refused;
        }
        let entry = this.entries.get(this.key(owner, server.id));
        if (entry && entry.fingerprint !== this.fingerprint(server)) {
            // Edited since the session was opened: that session no longer describes this server.
            entry = this.entryFor(owner, server);
        }
        const connection = entry?.connection;
        const make = (state: QaapUserMcpConnectionState, detail?: string, extra: Partial<QaapUserMcpStatus> = {}): QaapUserMcpStatus =>
            ({ id: server.id, state, ...(detail ? { detail } : {}), ...extra, updatedAt: this.now() });

        if (entry && connection && entry.pending && entry.pending.expiresAt > this.now() && !connection.isRunning()) {
            // The sign-in page was handed out: the transport reaches AuthenticationRequired only a moment later.
            return make('connecting', QaapUserMcpStatusDetail.AWAITING_SIGN_IN);
        }
        if (!entry || !connection) {
            if (server.oauth && !await this.hasUsableTokens(owner, server)) {
                return make('needs-sign-in');
            }
            return make('disconnected', entry?.closedForIdle ? QaapUserMcpStatusDetail.IDLE : undefined);
        }
        const blockedHost = connection.getEgressBlockedHost();
        if (blockedHost && !connection.isRunning()) {
            // Own address or configured authorization server: the user's choice. Any other host was named by the remote server.
            const configured = new Set([server.target, server.oauth?.authorizationServer, server.oauth?.resource]
                .map(url => QaapUserMcpGateway.hostnameOf(url)).filter((host): host is string => !!host));
            return make('egress-blocked', QaapUserMcpStatusDetail.egressBlocked(blockedHost), {
                blockedHost,
                ...(configured.has(blockedHost) ? {} : { blockedHostAdvertised: true }),
            });
        }
        switch (connection.getStatus()) {
            case MCPServerStatus.Connected:
            case MCPServerStatus.Running:
                return make('connected', undefined, entry.toolCount === undefined ? {} : { toolCount: entry.toolCount });
            case MCPServerStatus.Starting:
            case MCPServerStatus.Connecting:
                return make('connecting');
            case MCPServerStatus.AuthenticationRequired:
                return server.oauth
                    ? make('needs-sign-in', entry.signInExpired ? QaapUserMcpStatusDetail.SIGN_IN_EXPIRED : undefined)
                    : make('error', 'authentication-required');
            case MCPServerStatus.Errored:
                if (entry.signInExpired) {
                    return make('needs-sign-in', QaapUserMcpStatusDetail.SIGN_IN_EXPIRED);
                }
                return make('error', QaapUserMcpGateway.safeDetail(connection.getCachedDescription().error));
            default:
                if (server.oauth && !await this.hasUsableTokens(owner, server)) {
                    return make('needs-sign-in');
                }
                return make('disconnected', entry.closedForIdle ? QaapUserMcpStatusDetail.IDLE : undefined);
        }
    }

    /** Whether stored tokens could start the server by themselves (a refresh token, or an access token that has not expired). */
    protected async hasUsableTokens(owner: string, server: QaapUserMcpServer): Promise<boolean> {
        if (!server.oauth) {
            return true;
        }
        let account: string;
        try {
            account = mcpOAuthAccount(server.id, deriveCredentialScope(server.target.trim(), this.description(server).oauth ?? {}), 'tokens');
        } catch {
            return false;
        }
        const value = await new QaapUserMcpKeyStore(this.registry, owner).getPassword(MCP_OAUTH_KEYSTORE_SERVICE, account);
        const tokens = parseStoredTokens(value);
        if (!tokens) {
            return false;
        }
        if (typeof tokens.refresh_token === 'string' && tokens.refresh_token.length > 0) {
            return true;
        }
        if (typeof tokens.access_token !== 'string' || !tokens.access_token || tokens.saved_at === undefined) {
            return false;
        }
        return tokens.expires_in === undefined || this.now() < tokens.saved_at + tokens.expires_in * 1000;
    }

    protected async emitIfChanged(entry: GatewayEntry, server: QaapUserMcpServer): Promise<void> {
        if (this.disposed) {
            return;
        }
        const status = await this.statusOf(entry.owner, server);
        const { updatedAt: _updatedAt, ...stable } = status;
        const signature = JSON.stringify(stable);
        if (signature === entry.lastEmitted) {
            return;
        }
        entry.lastEmitted = signature;
        this.onDidChangeStatusEmitter.fire({ owner: entry.owner, id: entry.id, status });
    }

    protected timeout(): Promise<{ readonly kind: 'timeout' }> {
        return new Promise(resolve => setTimeout(() => resolve({ kind: 'timeout' }), this.connectTimeoutMs).unref());
    }

    protected ensureSweeper(): void {
        if (this.sweeper || !this.sweepTimer || this.disposed) {
            return;
        }
        this.sweeper = setInterval(() => {
            this.sweepIdle().catch(error =>
                console.warn(`[qaap-user-mcp] idle sweep failed: ${QaapUserMcpGateway.describeError(error)}`));
        }, Math.max(1_000, Math.min(this.idleMs / 2, 60_000)));
        this.sweeper.unref();
    }

    protected static hostnameOf(url: string | undefined): string | undefined {
        try {
            return url ? new URL(url).hostname : undefined;
        } catch {
            return undefined;
        }
    }

    /** Whether this process sends its outbound traffic through the egress proxy (what a tenant backend is started with). */
    protected static proxyConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
        return !!(env.HTTPS_PROXY?.trim() || env.https_proxy?.trim());
    }

    protected static envIdleMs(): number | undefined {
        const parsed = Number.parseInt(process.env[QAAP_USER_MCP_IDLE_MS_ENV]?.trim() ?? '', 10);
        return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
    }

    /** A short reason that is safe to show and to log: no URL query, no control characters, bounded. */
    static safeDetail(message: string | undefined): string | undefined {
        if (!message) {
            return undefined;
        }
        const cleaned = message
            .replace(/(https?:\/\/[^\s?#]+)[?#]\S*/gi, '$1')
            .replace(/[\u0000-\u001f\u007f]+/g, ' ')
            .trim();
        return cleaned.length > MAX_DETAIL_LENGTH ? `${cleaned.slice(0, MAX_DETAIL_LENGTH)}…` : cleaned || undefined;
    }

    protected static describeError(error: unknown): string {
        return QaapUserMcpGateway.safeDetail(error instanceof Error ? `${error.name}: ${error.message}` : String(error)) ?? 'unknown error';
    }
}
