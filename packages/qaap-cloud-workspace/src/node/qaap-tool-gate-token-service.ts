// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createHash, createHmac, randomBytes } from 'crypto';
import { injectable } from '@theia/core/shared/inversify';
import { QAAP_AGENT_DELEGATION_MAX_DEPTH } from '../common/qaap-agent-delegation-protocol';

/**
 * What a token may authenticate. Every token holds `gate`. `delegate` additionally opens the
 * agent-delegation routes, and is granted only to tasks that may delegate (parents at depth 0).
 */
/**
 * `gate`: the harness's tool gate token. `delegate` / `preview` / `mcp` / `automations` / `terminal`: the per-task
 * Qaap MCP server's token (agent delegation, agent preview tools, the user's own MCP servers, scheduled tasks,
 * integrated terminals); one MCP token carries whichever of these the turn gets, never `gate`.
 */
export type QaapToolGateTokenScope = 'gate' | 'delegate' | 'preview' | 'office' | 'mcp' | 'automations' | 'terminal' | 'git' | 'bg' | 'secret' | 'secret-consume' | 'device' | 'threads' | 'visual' | 'question';

/** The scopes the per-task Qaap MCP token can carry. */
export type QaapAgentMcpTokenScope = 'delegate' | 'preview' | 'office' | 'mcp' | 'automations' | 'terminal' | 'secret' | 'device' | 'threads' | 'visual' | 'question';

/** What a gate token stands for. The server reads it from here, never from a request body. */
export interface QaapToolGateTokenGrant {
    readonly taskId: string;
    readonly owner: string | undefined;
    /**
     * Workspace the task runs in. The gate checks only that the request `cwd` lies inside it; validating
     * paths inside the tool input (file arguments, shell words) is future work.
     */
    readonly workspace: string;
    /**
     * Set for the grant of a one-shot agent call (prompt improve, goal-loop evaluator): it has no running
     * task behind it, is read-only, and lives only as long as its process.
     */
    readonly oneShot?: { readonly agentId: string };
}

/** Hard ceiling on a token's life even if the task end is never reported. */
export const QAAP_TOOL_GATE_TOKEN_MAX_AGE_MS = 12 * 60 * 60 * 1000;
/** Hard ceiling for a one-shot grant, which should be revoked with its process long before this. */
export const QAAP_TOOL_GATE_ONE_SHOT_MAX_AGE_MS = 30 * 60 * 1000;

/** A grant plus the scopes it holds; returned by {@link QaapToolGateTokenService.authorize}. */
export interface QaapToolGateScopedGrant extends QaapToolGateTokenGrant {
    readonly scopes: readonly QaapToolGateTokenScope[];
    /** Per-task name of the delegation MCP server, on a delegation grant. */
    readonly mcpServerName?: string;
}

/** A delegation credential: its own token (scope `delegate` only) and the task's MCP server name. */
export interface QaapDelegationGrantIssued {
    readonly token: string;
    readonly mcpServerName: string;
}

/** Why {@link QaapToolGateTokenService.authorize} refused: unknown/revoked/expired, missing scope, other tenant. */
export type QaapToolGateAuthorizeFailure = 'invalid' | 'scope' | 'owner';

export type QaapToolGateAuthorizeResult =
    | { readonly ok: true; readonly grant: QaapToolGateScopedGrant }
    | { readonly ok: false; readonly reason: QaapToolGateAuthorizeFailure };

interface StoredGrant extends QaapToolGateTokenGrant {
    readonly previewLifetime?: AbortController;
    readonly expiresAt: number;
    readonly scopes: readonly QaapToolGateTokenScope[];
    readonly mcpServerName?: string;
}

/**
 * Per-task credential for the harness-facing tool gate. Tokens are random, live only in memory
 * (never persisted, never logged), are keyed by their SHA-256 so a heap or log dump of the map does
 * not leak usable tokens, and stop resolving once the task is revoked or the max age passes.
 */
@injectable()
export class QaapToolGateTokenService {

    protected readonly grants = new Map<string, StoredGrant>();
    /**
     * Per-process secret behind the per-conversation MCP server names ({@link issueAgentMcp} `stableNameKey`): the name
     * is an HMAC of the conversation, so it is unguessable from outside and changes when the backend restarts.
     */
    protected readonly serverNameSecret = randomBytes(32);
    protected readonly tokenHashByTask = new Map<string, string>();
    /** The separate delegation token of a task (scope `delegate` only), by task id. */
    protected readonly delegationHashByTask = new Map<string, string>();
    /** Separate sealed-git CLI token of a task (scope `git` only), by task id. */
    protected readonly gitHashByTask = new Map<string, string>();
    /** Separate background-job CLI token of a task (scope `bg` only), by task id. */
    protected readonly bgHashByTask = new Map<string, string>();
    /** Separate integrated-terminal CLI fallback token of a task (scope `terminal` only), by task id. */
    protected readonly terminalHashByTask = new Map<string, string>();
    /** Separate secret-consume CLI token of a task (`qaaq-secret`, scope `secret-consume` only), by task id. */
    protected readonly secretConsumeHashByTask = new Map<string, string>();
    /** Tasks whose harness plugin reported in (`/arm`): the gate is really in the loop for them. */
    protected readonly armedTasks = new Set<string>();
    /** SHA-256 of the one-time nonce `/arm` requires, per task. Removed when used or when the task is revoked. */
    protected readonly armNonceHashByTask = new Map<string, string>();

    /**
     * Issue (or replace) the token for a task. Returns the secret exactly once. It holds only the `gate` scope:
     * the `delegate` scope lives in a separate token ({@link issueDelegation}).
     */
    issue(taskId: string, owner: string | undefined, workspace: string): string {
        // Replaces the gate token only; the task's separate delegation, git, bg and terminal CLI tokens stay valid.
        const delegationHash = this.delegationHashByTask.get(taskId);
        const gitHash = this.gitHashByTask.get(taskId);
        const bgHash = this.bgHashByTask.get(taskId);
        const terminalHash = this.terminalHashByTask.get(taskId);
        const secretConsumeHash = this.secretConsumeHashByTask.get(taskId);
        this.delegationHashByTask.delete(taskId);
        this.gitHashByTask.delete(taskId);
        this.bgHashByTask.delete(taskId);
        this.terminalHashByTask.delete(taskId);
        this.secretConsumeHashByTask.delete(taskId);
        this.revoke(taskId);
        if (secretConsumeHash && this.grants.has(secretConsumeHash)) {
            this.secretConsumeHashByTask.set(taskId, secretConsumeHash);
        }
        if (delegationHash && this.grants.has(delegationHash)) {
            this.delegationHashByTask.set(taskId, delegationHash);
        }
        if (gitHash && this.grants.has(gitHash)) {
            this.gitHashByTask.set(taskId, gitHash);
        }
        if (bgHash && this.grants.has(bgHash)) {
            this.bgHashByTask.set(taskId, bgHash);
        }
        if (terminalHash && this.grants.has(terminalHash)) {
            this.terminalHashByTask.set(taskId, terminalHash);
        }
        const token = randomBytes(32).toString('hex');
        const hash = this.hash(token);
        this.grants.set(hash, { taskId, owner, workspace, scopes: ['gate'], expiresAt: this.now() + QAAP_TOOL_GATE_TOKEN_MAX_AGE_MS });
        this.tokenHashByTask.set(taskId, hash);
        return token;
    }

    /**
     * Issues (or replaces) the task's sealed-git CLI token holding only the `git` scope. It cannot
     * authenticate the tool gate, delegation, or preview endpoints, and is revoked when the task ends.
     */
    issueAgentGit(taskId: string, owner: string | undefined, workspace: string): string {
        this.revokeGit(taskId);
        const token = randomBytes(32).toString('hex');
        const hash = this.hash(token);
        this.grants.set(hash, { taskId, owner, workspace, scopes: ['git'], expiresAt: this.now() + QAAP_TOOL_GATE_TOKEN_MAX_AGE_MS });
        this.gitHashByTask.set(taskId, hash);
        return token;
    }

    /**
     * Issues (or replaces) the task's background-job CLI token (`qaaq-bg`) holding only the `bg` scope. It cannot
     * authenticate the tool gate, delegation, preview or git endpoints, and is revoked when the task ends (jobs it
     * started keep running; only new `qaaq-bg` calls from that task stop working).
     */
    issueAgentBg(taskId: string, owner: string | undefined, workspace: string): string {
        this.revokeBg(taskId);
        const token = randomBytes(32).toString('hex');
        const hash = this.hash(token);
        this.grants.set(hash, { taskId, owner, workspace, scopes: ['bg'], expiresAt: this.now() + QAAP_TOOL_GATE_TOKEN_MAX_AGE_MS });
        this.bgHashByTask.set(taskId, hash);
        return token;
    }

    /**
     * Issues (or replaces) the task's secret-consume CLI token (`qaaq-secret`) holding the `secret-consume` scope. It
     * cannot authenticate the tool gate, delegation, preview, git, bg or terminal endpoints, and is revoked when the task
     * ends. With `canRequest` the same token also holds `secret`, so a harness without the MCP transport can park
     * requests through the CLI (`/request-start`, `/request-wait`). Only the caller decides that; it is never a default.
     */
    issueAgentSecretConsume(
        taskId: string,
        owner: string | undefined,
        workspace: string,
        options: { readonly canRequest?: boolean } = {}
    ): { token: string } | undefined {
        this.revokeSecretConsume(taskId);
        const token = randomBytes(32).toString('hex');
        const hash = this.hash(token);
        const scopes: QaapToolGateTokenScope[] = options.canRequest ? ['secret-consume', 'secret'] : ['secret-consume'];
        this.grants.set(hash, { taskId, owner, workspace, scopes, expiresAt: this.now() + QAAP_TOOL_GATE_TOKEN_MAX_AGE_MS });
        this.secretConsumeHashByTask.set(taskId, hash);
        return { token };
    }

    /**
     * Issues (or replaces) the task's integrated-terminal CLI fallback token (`qaaq-terminal`) holding only
     * the `terminal` scope. Coexists with `qaaq-preview`, `qaaq-git`, `qaaq-bg` and MCP delegation tokens,
     * and is revoked when the task ends.
     */
    issueAgentTerminal(taskId: string, owner: string | undefined, workspace: string): string {
        this.revokeTerminal(taskId);
        const token = randomBytes(32).toString('hex');
        const hash = this.hash(token);
        this.grants.set(hash, { taskId, owner, workspace, scopes: ['terminal'], expiresAt: this.now() + QAAP_TOOL_GATE_TOKEN_MAX_AGE_MS });
        this.terminalHashByTask.set(taskId, hash);
        return token;
    }

    /**
     * Issues (or replaces) the task's DELEGATION token: a second secret holding only the `delegate` scope, so the
     * gate token the harness and its tools carry cannot create children. It names the task's random MCP server,
     * against which the auto-allow compares tool names. Refused (undefined) for depth ≥ max: children never delegate.
     */
    issueDelegation(taskId: string, owner: string | undefined, workspace: string, delegationDepth: number = 0): QaapDelegationGrantIssued | undefined {
        return this.issueAgentMcp(taskId, owner, workspace, ['delegate'], delegationDepth);
    }

    /**
     * Issues (or replaces) the task's Qaap MCP token holding `scopes` (`delegate`, `preview` and/or `mcp`, never
     * `gate`), with a fresh random server name. `delegate` is dropped at depth ≥ max (children never delegate);
     * undefined when no scope is left. It replaces the task's previous MCP token, like {@link issueDelegation}.
     *
     * `options.stableNameKey` (flag `QAAP_MCP_SERVER_NAME_PER_CONVERSATION`, owner + conversation): the server name is
     * `qaaq_` + 16 hex of HMAC-SHA256(per-process secret, key) instead of random, so every turn of one conversation
     * spells its tools the same way and the harness's prompt-cache prefix survives across turns. Only the NAME is
     * stable: the token, its scopes, its expiry and its revocation stay per turn, exactly as without the key.
     */
    issueAgentMcp(
        taskId: string,
        owner: string | undefined,
        workspace: string,
        scopes: readonly QaapAgentMcpTokenScope[],
        delegationDepth: number = 0,
        options: { readonly stableNameKey?: string } = {},
    ): QaapDelegationGrantIssued | undefined {
        const depthOk = Number.isInteger(delegationDepth) && delegationDepth >= 0 && delegationDepth < QAAP_AGENT_DELEGATION_MAX_DEPTH;
        const granted = [...new Set(scopes)].filter(scope => scope === 'preview' || scope === 'office' || scope === 'mcp'
            || scope === 'automations' || scope === 'terminal' || scope === 'secret' || scope === 'device' || scope === 'threads' || scope === 'visual' || scope === 'question' || (scope === 'delegate' && depthOk));
        if (granted.length === 0) {
            return undefined;
        }
        this.revokeDelegation(taskId);
        const token = randomBytes(32).toString('hex');
        const hash = this.hash(token);
        const mcpServerName = options.stableNameKey
            ? `qaaq_${createHmac('sha256', this.serverNameSecret).update(`qaap-mcp-server-name\0${options.stableNameKey}`).digest('hex').slice(0, 16)}`
            : `qaaq_${randomBytes(8).toString('hex')}`;
        this.grants.set(hash, {
            taskId, owner, workspace, scopes: granted, mcpServerName, expiresAt: this.now() + QAAP_TOOL_GATE_TOKEN_MAX_AGE_MS,
            ...(granted.includes('preview') ? { previewLifetime: new AbortController() } : {}),
        });
        this.delegationHashByTask.set(taskId, hash);
        return { token, mcpServerName };
    }

    /** Bound to this exact grant, so cancellation cannot spill into a retry or a different task. */
    previewSignal(taskId: string): AbortSignal | undefined {
        const hash = this.delegationHashByTask.get(taskId);
        return hash ? this.grants.get(hash)?.previewLifetime?.signal : undefined;
    }

    /** The MCP server name of the task's live delegation grant, if any. */
    delegationServerName(taskId: string): string | undefined {
        const hash = this.delegationHashByTask.get(taskId);
        const grant = hash ? this.grants.get(hash) : undefined;
        return grant && grant.expiresAt > this.now() ? grant.mcpServerName : undefined;
    }

    /**
     * Ephemeral read-only grant for a one-shot agent call that is not a task. Returns the secret and a
     * `release` that revokes it (call it when the process ends); it also expires after 30 minutes.
     */
    issueOneShot(agentId: string, owner: string | undefined, workspace: string): { readonly token: string; readonly release: () => void } {
        const taskId = `one-shot:${randomBytes(8).toString('hex')}`;
        const token = randomBytes(32).toString('hex');
        const hash = this.hash(token);
        this.grants.set(hash, { taskId, owner, workspace, oneShot: { agentId }, scopes: ['gate'], expiresAt: this.now() + QAAP_TOOL_GATE_ONE_SHOT_MAX_AGE_MS });
        this.tokenHashByTask.set(taskId, hash);
        return { token, release: () => this.revoke(taskId) };
    }

    /**
     * The grant behind a presented token, or `undefined` when unknown, revoked or expired. This is the
     * tool gate's check: every token holds `gate`, so its result does not depend on scopes.
     */
    resolve(token: string | undefined): QaapToolGateTokenGrant | undefined {
        const grant = this.liveGrant(token);
        // A delegation-only token never authenticates the gate.
        if (!grant || !grant.scopes.includes('gate')) {
            return undefined;
        }
        return { taskId: grant.taskId, owner: grant.owner, workspace: grant.workspace, ...(grant.oneShot ? { oneShot: grant.oneShot } : {}) };
    }

    /**
     * Authenticates `token` for `scope`. The caller derives the task, owner and workspace from the returned
     * grant, never from its request. When `options` is given, the grant must also belong to
     * `options.expectedOwner` (the tenant this backend serves, or the authenticated user), so a token issued
     * for one tenant is refused by another. Logins compare trimmed and case-insensitively (GitHub logins are).
     */
    authorize(
        token: string | undefined,
        scope: QaapToolGateTokenScope,
        options?: { readonly expectedOwner: string | undefined },
    ): QaapToolGateAuthorizeResult {
        const grant = this.liveGrant(token);
        if (!grant) {
            return { ok: false, reason: 'invalid' };
        }
        if (options && this.normalizeOwner(grant.owner) !== this.normalizeOwner(options.expectedOwner)) {
            return { ok: false, reason: 'owner' };
        }
        if (!grant.scopes.includes(scope)) {
            return { ok: false, reason: 'scope' };
        }
        return {
            ok: true,
            grant: {
                taskId: grant.taskId,
                owner: grant.owner,
                workspace: grant.workspace,
                scopes: [...grant.scopes],
                ...(grant.mcpServerName ? { mcpServerName: grant.mcpServerName } : {}),
                ...(grant.oneShot ? { oneShot: grant.oneShot } : {}),
            },
        };
    }

    /** Whether the live token for `taskId` holds `scope` (false when the task has no live token). */
    hasScope(taskId: string, scope: QaapToolGateTokenScope): boolean {
        return [
            this.tokenHashByTask.get(taskId),
            this.delegationHashByTask.get(taskId),
            this.gitHashByTask.get(taskId),
            this.bgHashByTask.get(taskId),
            this.terminalHashByTask.get(taskId),
            this.secretConsumeHashByTask.get(taskId),
        ].some(hash => {
            const grant = hash ? this.grants.get(hash) : undefined;
            return !!grant && grant.expiresAt > this.now() && grant.scopes.includes(scope);
        });
    }

    /**
     * Whether the task holds a live secret-consume token (issued when `qaaq-secret` was staged for it). Without one, a
     * `request_secret` would park a card whose refs nothing can use.
     */
    hasAgentSecretConsume(taskId: string): boolean {
        const hash = this.secretConsumeHashByTask.get(taskId);
        const grant = hash ? this.grants.get(hash) : undefined;
        return !!grant && grant.expiresAt > this.now() && grant.scopes.includes('secret-consume');
    }

    /** The stored grant behind `token` if it is live; drops it when expired. */
    protected liveGrant(token: string | undefined): StoredGrant | undefined {
        if (!token) {
            return undefined;
        }
        const hash = this.hash(token);
        const grant = this.grants.get(hash);
        if (!grant) {
            return undefined;
        }
        if (grant.expiresAt <= this.now()) {
            this.grants.delete(hash);
            grant.previewLifetime?.abort();
            if (this.tokenHashByTask.get(grant.taskId) === hash) {
                this.tokenHashByTask.delete(grant.taskId);
            }
            if (this.delegationHashByTask.get(grant.taskId) === hash) {
                this.delegationHashByTask.delete(grant.taskId);
            }
            if (this.gitHashByTask.get(grant.taskId) === hash) {
                this.gitHashByTask.delete(grant.taskId);
            }
            if (this.bgHashByTask.get(grant.taskId) === hash) {
                this.bgHashByTask.delete(grant.taskId);
            }
            if (this.secretConsumeHashByTask.get(grant.taskId) === hash) {
                this.secretConsumeHashByTask.delete(grant.taskId);
            }
            return undefined;
        }
        return grant;
    }

    /**
     * Issues the one-time nonce that `/arm` demands next to the token. The agent inherits the token, so the
     * token alone must not be able to claim "the plugin is running": the plugin takes the nonce from its env
     * and removes it from `process.env` on load, so tool subprocesses do not see it.
     */
    issueArmNonce(taskId: string): string | undefined {
        if (!this.tokenHashByTask.has(taskId)) {
            return undefined;
        }
        const nonce = randomBytes(16).toString('hex');
        this.armNonceHashByTask.set(taskId, this.hash(nonce));
        return nonce;
    }

    /** Marks the task armed if `nonce` is the live one-time nonce. A nonce works once. */
    arm(taskId: string, nonce: string | undefined): boolean {
        const expected = this.armNonceHashByTask.get(taskId);
        if (!nonce || !expected || !this.tokenHashByTask.has(taskId) || this.hash(nonce) !== expected) {
            return false;
        }
        this.armNonceHashByTask.delete(taskId);
        this.armedTasks.add(taskId);
        return true;
    }

    isArmed(taskId: string): boolean {
        return this.armedTasks.has(taskId);
    }

    /** Called when the task completes, fails or is cancelled. Idempotent. */
    revoke(taskId: string): void {
        this.armedTasks.delete(taskId);
        this.armNonceHashByTask.delete(taskId);
        const hash = this.tokenHashByTask.get(taskId);
        if (hash) {
            this.grants.delete(hash);
            this.tokenHashByTask.delete(taskId);
        }
        this.revokeDelegation(taskId);
        this.revokeGit(taskId);
        this.revokeBg(taskId);
        this.revokeTerminal(taskId);
        this.revokeSecretConsume(taskId);
    }

    protected revokeDelegation(taskId: string): void {
        const hash = this.delegationHashByTask.get(taskId);
        if (hash) {
            const lifetime = this.grants.get(hash)?.previewLifetime;
            this.grants.delete(hash);
            this.delegationHashByTask.delete(taskId);
            lifetime?.abort();
        }
    }

    protected revokeGit(taskId: string): void {
        const hash = this.gitHashByTask.get(taskId);
        if (hash) {
            this.grants.delete(hash);
            this.gitHashByTask.delete(taskId);
        }
    }

    protected revokeBg(taskId: string): void {
        const hash = this.bgHashByTask.get(taskId);
        if (hash) {
            this.grants.delete(hash);
            this.bgHashByTask.delete(taskId);
        }
    }

    protected revokeTerminal(taskId: string): void {
        const hash = this.terminalHashByTask.get(taskId);
        if (hash) {
            this.grants.delete(hash);
            this.terminalHashByTask.delete(taskId);
        }
    }

    protected revokeSecretConsume(taskId: string): void {
        const hash = this.secretConsumeHashByTask.get(taskId);
        if (hash) {
            this.grants.delete(hash);
            this.secretConsumeHashByTask.delete(taskId);
        }
    }

    protected normalizeOwner(owner: string | undefined): string {
        return owner?.trim().toLowerCase() ?? '';
    }

    protected now(): number {
        return Date.now();
    }

    protected hash(token: string): string {
        return createHash('sha256').update(token).digest('hex');
    }
}
