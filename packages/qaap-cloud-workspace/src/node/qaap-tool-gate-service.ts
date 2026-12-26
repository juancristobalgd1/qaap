// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { isQaapDelegationToolAutoAllowed } from '../common/qaap-agent-delegation-protocol';
import { isQaapAgentAutomationsToolCall } from '@theia/qaap-shared-core/lib/common/qaap-agent-automations-protocol';
import { isQaapAgentThreadsToolCall } from '@theia/qaap-shared-core/lib/common/qaap-agent-threads-protocol';
import { isQaapAgentPreviewToolCall } from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import { isQaapAgentOfficeToolCall } from '@theia/qaap-shared-core/lib/common/qaap-agent-office-protocol';
import { isQaapAgentVisualToolCall } from '@theia/qaap-shared-core/lib/common/qaap-agent-visual-protocol';
import { isQaapAgentQuestionToolCall } from '@theia/qaap-shared-core/lib/common/qaap-agent-question-protocol';
import {
    QAAP_AGENT_TERMINAL_READ_OPERATIONS,
    qaapAgentTerminalMcpOperation,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-terminal-protocol';
import { isQaapUserMcpToolCall } from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { isQaapAgentSecretToolCall } from '@theia/qaap-shared-core/lib/common/qaap-agent-secret-protocol';
import { isQaapAgentMcpCatalogToolCall, resolveQaapAgentMcpDispatchedToolName } from '@theia/qaap-shared-core/lib/common/qaap-agent-mcp-catalog-protocol';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { usesCodexToolGateHook } from './qaap-codex-gate-overlay';
import { injectable } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import { mapQaapToolKind } from '@theia/qaap-shared-core/lib/common/qaap-harness-capabilities';
import { QaapBashReadOnlyClassifier } from '@theia/qaap-shared-core/lib/common/qaap-bash-readonly-classifier';
import {
    QAAP_TOOL_GATE_MAX_ASK_TTL_SEC,
    type QaapToolGateDecision,
    type QaapToolGateRequest,
} from '@theia/qaap-shared-core/lib/common/qaap-tool-gate-protocol';
import type { QaapToolGateAskOutcome } from './qaap-tool-gate-ask-broker';
import { findQaiqDestructiveCommandGuardDenial } from '../common/qaap-agent-destructive-command-guard';
import { findQaiqDevServerGuardDenial } from '../common/qaap-agent-dev-server-guard';
import {
    buildQaiqAutoDeniedToolMessage,
    resolveQaiqControlRequestAutoAction,
    resolveQaiqControlRequestAutoDecision,
    type QaapQaiqControlAutoAction,
    type QaapQaiqControlAutoOptions,
    type QaapQaiqControlAutoReason,
} from '../common/qaap-qaiq-control-auto-response';
import type { QaapQaiqPendingControlRequest } from '../common/qaap-qaiq-stdio-approvals';
import { QaapTaskWorktreeContainment } from './qaap-task-worktree-containment';

/** Everything the service needs to decide one QAIQ `can_use_tool` control request. */
export interface QaapQaiqToolGateInput {
    /** Spawned CLI command line; the approval flags in it are the policy signal. */
    readonly command: string;
    /** Task `autoApprove`: `false` is request-approval, anything else auto-approves what the guards allow. */
    readonly autoApprove: boolean | undefined;
    readonly request: QaapQaiqPendingControlRequest;
    readonly cwd: string;
    /** Read-only shell preference and the runtime safety checks the classifier needs. */
    readonly options: QaapQaiqControlAutoOptions;
    /** Lazy: only consulted when the request is answered without queueing, like the legacy inline code. */
    readonly reservedPort?: () => number | undefined;
    /** The turn has the agent preview tools: a dev-server denial redirects to `preview_start` or `qaaq-preview start`. */
    readonly previewTools?: boolean | 'mcp' | 'cli';
    /**
     * The task's isolated git worktree, when it runs in one: write/edit tools may not target a path outside
     * it, and a shell command naming such a path is denied (auto-approve) or queued for the user.
     */
    readonly containWorkspace?: string;
}

export interface QaapQaiqToolGateOutcome {
    readonly action: QaapQaiqControlAutoAction;
    readonly reason?: QaapQaiqControlAutoReason;
    readonly detail?: string;
    /** Set when a read-only shell command was NOT auto-approved because of a runtime safety check. */
    readonly readOnlyBlockedReason?: string;
    readonly devServerDenial?: string;
    readonly destructiveDenial?: string;
    /** The reserved dev-preview port the dev-server denial was built with (resolved once per request). */
    readonly reservedPort?: number;
    /** Deny guidance for the agent; set only when {@link action} is not `queue`. */
    readonly denyMessage?: string;
    /** The `decision` the observability record carries for this answer. */
    readonly observabilityDecision: 'approve' | 'reject' | 'queue';
    /** True when a queued request must get the unattended-run grace timeout (auto-approve runs only). */
    readonly scheduleQueueTimeout: boolean;
}

/** What the PreToolUse hooks decided for one tool call (see `QaapAgentHookService.evaluatePreToolUse`). */
export interface QaapToolGateHookOutcome {
    readonly decision?: 'allow' | 'deny' | 'ask';
    readonly reason?: string;
    readonly updatedInput?: Record<string, unknown>;
}

/** What {@link QaapToolGateService.evaluate} needs to know about the task a gate token belongs to. */
export interface QaapToolGateEvaluationEnv {
    readonly taskId: string;
    readonly owner: string | undefined;
    /** Workspace the task runs in; the request cwd must lie inside it. */
    readonly workspace: string;
    /** Task `autoApprove`: `false` is request-approval, anything else auto-approves what the guards allow. */
    readonly autoApprove: boolean | undefined;
    readonly readOnlyWorkspace: boolean;
    /**
     * Per-task name of the delegation MCP server issued with this task's delegation token (`qaaq_<nonce>`). Exactly
     * its tools pass without a card, after the PreToolUse hooks (a hook deny or ask still wins) and never for a
     * read-only or one-shot task: they only start, wait for or stop child turns, gated under the same policy.
     */
    readonly delegationServer?: string;
    /** The task's MCP token holds the `preview` scope: dev-server denials redirect to `preview_start` or `qaaq-preview start`. */
    readonly previewTools?: boolean | 'mcp' | 'cli';
    /**
     * The task's MCP token holds the `mcp` scope (the user's own MCP servers): the `u_<alias>__<tool>` tools of
     * {@link delegationServer} pass without a card, because the user MCP endpoint decides each call itself.
     */
    readonly userMcpTools?: boolean;
    /** One-shot grants: only read tools and read-only shell commands pass; every other tool kind is denied. */
    readonly strictReadOnly?: boolean;
    /** PreToolUse hooks for this task's workspace; absent for one-shot grants. */
    readonly hooks?: (toolName: string, input: Record<string, unknown>, toolUseId: string | undefined) => Promise<QaapToolGateHookOutcome>;
    /**
     * Same runtime checks QAIQ requires before it trusts the read-only shell classifier: a reason when
     * git could run a program from config (fsmonitor, pager, textconv...), and when a path argument leaves
     * `cwd` once symlinks are resolved. Absent checks mean "not verified", i.e. NOT read-only.
     */
    readonly checkGitExecConfig?: (cwd: string) => string | undefined;
    readonly checkPathsInsideCwd?: (cwd: string, paths: readonly string[]) => string | undefined;
    /** Max seconds one ask may block (capability registry); capped at {@link QAAP_TOOL_GATE_MAX_ASK_TTL_SEC}. 0 = cannot ask. */
    readonly askTtlSec: number;
    /** Raises an approval card (same cards as QAIQ) and waits for the human. */
    readonly ask: (request: QaapQaiqPendingControlRequest, ttlMs: number, signal?: AbortSignal) => Promise<QaapToolGateAskOutcome>;
}

/**
 * Codex's own tools that change nothing in the workspace but have no known kind (a namespace is glued to the name).
 * `write_stdin` only talks to a command this turn started, and a read-only turn only starts commands that read.
 */
const CODEX_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
    'update_plan', 'view_image', 'write_stdin', 'clocksleep', 'clockcurr_time',
    'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
]);

/**
 * The single place that decides whether a tool call runs. P0-1: the QAIQ stdio decision logic moved
 * here from the task runner, byte-for-byte; the runner keeps only the side effects (stdin response,
 * approval queue, observability, logging). Stateless and synchronous on purpose, so the golden
 * corpus (`qaap-tool-gate-service.spec.ts`) can lock it.
 */
@injectable()
export class QaapToolGateService {

    /**
     * Precedence: dev-server deny > destructive guard > core `--tools` allowlist deny > read-only shell
     * auto-approval > preset rules (see {@link resolveQaiqControlRequestAutoDecision}); then, for any
     * answer other than queue, the dev-server / destructive guard messages take priority over the
     * generic headless-tool deny message.
     */
    evaluateQaiqControlRequest(input: QaapQaiqToolGateInput): QaapQaiqToolGateOutcome {
        const { command, autoApprove, request, cwd } = input;
        const autoDecision = resolveQaiqControlRequestAutoDecision(command, autoApprove, request, input.options);
        let action: QaapQaiqControlAutoAction = autoDecision.action;
        // Claude's native background shell is refused before any other rule: it dies at turn end (see the guard below).
        const nativeBackgroundDenial = this.findNativeBackgroundShellDenial(
            mapQaapToolKind(request.toolName ?? '') === 'shell',
            request.toolInput ?? {},
        );
        if (nativeBackgroundDenial) {
            action = 'deny';
        }
        const containmentDenial = action === 'deny' ? undefined : this.findQaiqContainmentDenial(input);
        if (containmentDenial) {
            // A shell command is queued for the user in request-approval runs; a write tool is always refused.
            action = containmentDenial.queue && autoApprove === false ? 'queue' : 'deny';
        }
        let devServerDenial: string | undefined;
        let destructiveDenial: string | undefined;
        let denyMessage: string | undefined;
        let reservedPort: number | undefined;
        if (action !== 'queue') {
            reservedPort = input.reservedPort?.();
            devServerDenial = findQaiqDevServerGuardDenial(request, { reservedPort, ...(input.previewTools ? { previewTools: input.previewTools } : {}) });
            destructiveDenial = findQaiqDestructiveCommandGuardDenial(request, cwd);
            denyMessage = devServerDenial
                ?? destructiveDenial
                ?? nativeBackgroundDenial
                ?? containmentDenial?.reason
                ?? (action === 'deny' && request.toolName
                    ? buildQaiqAutoDeniedToolMessage(request.toolName, request.toolInput)
                    : undefined);
        }
        const keepsReason = !containmentDenial && !nativeBackgroundDenial && autoDecision.reason !== undefined;
        return {
            action,
            ...(keepsReason ? { reason: autoDecision.reason } : {}),
            ...(autoDecision.detail !== undefined ? { detail: autoDecision.detail } : {}),
            ...(autoDecision.readOnlyBlockedReason !== undefined ? { readOnlyBlockedReason: autoDecision.readOnlyBlockedReason } : {}),
            ...(devServerDenial !== undefined ? { devServerDenial } : {}),
            ...(destructiveDenial !== undefined ? { destructiveDenial } : {}),
            ...(reservedPort !== undefined ? { reservedPort } : {}),
            ...(denyMessage !== undefined ? { denyMessage } : {}),
            observabilityDecision: action === 'allow' ? 'approve' : action === 'deny' ? 'reject' : 'queue',
            scheduleQueueTimeout: action === 'queue' && autoApprove !== false,
        };
    }

    protected readonly containment: QaapTaskWorktreeContainment = QaapTaskWorktreeContainment.shared;

    /** Worktree containment for a QAIQ / Claude Code stdio control request; `queue` marks a shell command. */
    protected findQaiqContainmentDenial(input: QaapQaiqToolGateInput): { reason: string; queue: boolean } | undefined {
        const workspace = input.containWorkspace;
        const toolName = input.request.toolName ?? '';
        if (!workspace || !toolName) {
            return undefined;
        }
        const toolInput = input.request.toolInput ?? {};
        const kind = mapQaapToolKind(toolName);
        if (kind === 'shell') {
            const shellReason = this.containment.findShellEscape(typeof toolInput.command === 'string' ? toolInput.command : undefined, input.cwd, workspace);
            return shellReason ? { reason: shellReason, queue: true } : undefined;
        }
        const writeReason = this.containment.findWriteEscape(toolName, kind, toolInput, input.cwd, workspace);
        return writeReason ? { reason: writeReason, queue: false } : undefined;
    }

    protected readonly inflight = new Map<string, Promise<QaapToolGateDecision>>();

    /**
     * Decision for one tool call made by an external harness (HTTP gate). The task, owner and workspace
     * come from `env` (derived from the gate token), never from `req`. Order: workspace containment,
     * read-only policy, destructive guard, dev-server guard, then the approval policy. A repeated
     * `(taskId, harnessCallId)` while one is pending shares the pending answer. Any internal error is a deny.
     */
    async evaluate(req: QaapToolGateRequest, env: QaapToolGateEvaluationEnv, signal?: AbortSignal): Promise<QaapToolGateDecision> {
        const key = req.harnessCallId ? `${env.taskId}:${req.harnessCallId}` : undefined;
        const existing = key ? this.inflight.get(key) : undefined;
        if (existing) {
            return existing;
        }
        const run = this.decide(req, env, signal).catch((): QaapToolGateDecision => ({
            kind: 'deny',
            source: 'gate-error',
            retryable: true,
            reason: nls.localize('theia/qaap-cloud-workspace/toolGateError', 'The Qaap safety gate failed to evaluate this tool call; it was blocked.'),
        }));
        if (key) {
            this.inflight.set(key, run);
            void run.finally(() => this.inflight.delete(key));
        }
        return run;
    }

    protected async decide(req: QaapToolGateRequest, env: QaapToolGateEvaluationEnv, signal?: AbortSignal): Promise<QaapToolGateDecision> {
        if (!this.isInsideWorkspace(req.cwd, env.workspace)) {
            return {
                kind: 'deny',
                source: 'policy',
                reason: nls.localize('theia/qaap-cloud-workspace/toolGateOutsideWorkspace', 'The tool call targets a directory outside the task workspace.'),
            };
        }
        const isShell = req.toolKind === 'shell';
        // A task in its own git worktree stays in it: writes outside are refused, and a shell command naming a
        // path outside is refused in auto-approve runs or shown to the user otherwise. Shared-tree tasks skip this.
        const worktree = this.containment.isIsolatedWorktree(env.workspace) ? env.workspace : undefined;
        let shellEscapeNeedsAsk = false;
        // Guards key on the QAIQ shell tool name; the adapter already normalized the kind.
        const toolName = isShell ? 'Bash' : req.rawToolName;
        const requestFor = (toolInput: Record<string, unknown>): QaapQaiqPendingControlRequest => ({
            requestId: `gate-${req.harnessCallId ?? randomUUID()}`,
            toolUseId: req.harnessCallId,
            toolName,
            toolInput,
        });
        // Steps 1-3 (read-only, destructive guard, dev-server guard) run in every mode, and again on any
        // input a hook rewrites, so a hook can never smuggle a guarded command past them.
        const denialFor = (toolInput: Record<string, unknown>): QaapToolGateDecision | undefined => {
            const nativeBackground = this.findNativeBackgroundShellDenial(isShell, toolInput);
            if (nativeBackground) {
                return { kind: 'deny', source: 'policy', reason: nativeBackground };
            }
            // html_render only shows a visual; ask_user_question only asks the user a card (no file/network effect): plan mode keeps both.
            const visualTool = isQaapAgentVisualToolCall(req.rawToolName, env.delegationServer);
            const questionTool = isQaapAgentQuestionToolCall(req.rawToolName, env.delegationServer);
            if (env.strictReadOnly && req.toolKind !== 'read' && !isShell && !visualTool) {
                return {
                    kind: 'deny',
                    source: 'read-only',
                    reason: nls.localize('theia/qaap-cloud-workspace/toolGateStrictReadOnly', 'This call may only read the workspace; this tool was blocked.'),
                };
            }
            if (env.readOnlyWorkspace && !visualTool && !questionTool) {
                const command = typeof toolInput.command === 'string' ? toolInput.command : undefined;
                const writes = req.toolKind === 'edit' || req.toolKind === 'write'
                    // Codex may run without its own sandbox: a built-in tool nobody classified is not proven to only read.
                    || (usesCodexToolGateHook(req.agentId) && req.toolKind === 'other' && !this.isKnownReadOnlyCodexTool(req.rawToolName))
                    || (isShell && !this.isVerifiedReadOnlyShell(command, req.cwd, env));
                if (writes) {
                    return {
                        kind: 'deny',
                        source: 'read-only',
                        reason: nls.localize('theia/qaap-cloud-workspace/toolGateReadOnly', 'This task is read-only; it may not modify the workspace.'),
                    };
                }
            }
            if (worktree) {
                const escape = isShell
                    ? this.containment.findShellEscape(typeof toolInput.command === 'string' ? toolInput.command : undefined, req.cwd, worktree)
                    : this.containment.findWriteEscape(req.rawToolName, req.toolKind, toolInput, req.cwd, worktree);
                if (escape && (!isShell || env.autoApprove !== false)) {
                    return { kind: 'deny', source: 'policy', reason: escape };
                }
                shellEscapeNeedsAsk = shellEscapeNeedsAsk || !!escape;
            }
            const guarded = requestFor(toolInput);
            const destructive = findQaiqDestructiveCommandGuardDenial(guarded, req.cwd);
            if (destructive) {
                return { kind: 'deny', source: 'destructive-guard', reason: destructive };
            }
            const devServer = findQaiqDevServerGuardDenial(guarded, env.previewTools ? { previewTools: env.previewTools } : {});
            return devServer ? { kind: 'deny', source: 'dev-server-guard', reason: devServer } : undefined;
        };
        const firstDenial = denialFor(req.input);
        if (firstDenial) {
            return firstDenial;
        }
        // Step 4: user / workspace PreToolUse hooks (digest-trusted by the hook service, so an untrusted
        // workspace's hooks never run). Same semantics as QAIQ: deny rejects, allow approves (only past the
        // guards above), ask forces a user card, no decision falls through to the approval policy, and a
        // hook that fails never blocks (the hook service surfaces it as a warning).
        let input = req.input;
        let updatedInput: Record<string, unknown> | undefined;
        let forceAsk = false;
        if (env.hooks) {
            let outcome: QaapToolGateHookOutcome = {};
            try {
                outcome = await env.hooks(toolName, req.input, req.harnessCallId);
            } catch {
                outcome = {};
            }
            if (outcome.decision !== 'deny' && outcome.updatedInput) {
                const rewrittenDenial = denialFor({ ...req.input, ...outcome.updatedInput });
                if (rewrittenDenial) {
                    return rewrittenDenial;
                }
                // Hooks may return a partial input; clients replace the whole input, so the merge on top of the
                // original happens here and the gate only ever returns the COMPLETE input.
                updatedInput = { ...req.input, ...outcome.updatedInput };
                input = updatedInput;
            }
            if (outcome.decision === 'deny') {
                return {
                    kind: 'deny',
                    source: 'hook',
                    reason: nls.localize('theia/qaap-cloud-workspace/toolGateHookDenied', 'Blocked by a PreToolUse hook: {0}', outcome.reason ?? 'Denied by a PreToolUse hook.'),
                };
            }
            if (outcome.decision === 'allow' && !shellEscapeNeedsAsk) {
                return { kind: 'allow', source: 'hook', ...(updatedInput ? { updatedInput } : {}) };
            }
            forceAsk = outcome.decision === 'ask';
        }
        // A request-approval run shows a shell command that leaves the worktree to the user, even past a hook allow.
        forceAsk = forceAsk || shellEscapeNeedsAsk;
        // On-demand Qaap tools: `qaaq_tools` only returns static schemas of tools this turn was granted, and a `qaaq_call`
        // of the task's own server is judged as the tool it runs (same rule as the direct call, never a broader one).
        if (!forceAsk && isQaapAgentMcpCatalogToolCall(req.rawToolName, env.delegationServer)) {
            return { kind: 'allow', source: 'policy', ...(updatedInput ? { updatedInput } : {}) };
        }
        const policyToolName = resolveQaapAgentMcpDispatchedToolName(req.rawToolName, input, env.delegationServer) ?? req.rawToolName;
        if (!forceAsk && !env.strictReadOnly && !env.readOnlyWorkspace && isQaapDelegationToolAutoAllowed(policyToolName, env.delegationServer, env.autoApprove)) {
            return { kind: 'allow', source: 'policy', ...(updatedInput ? { updatedInput } : {}) };
        }
        // Preview tools of the task's own server never need approval (decision D1), read-only turns included: the
        // backend lets those only read the preview (D7) and answers process changes with a clear refusal.
        if (!forceAsk && isQaapAgentPreviewToolCall(policyToolName, env.delegationServer)) {
            return { kind: 'allow', source: 'policy', ...(updatedInput ? { updatedInput } : {}) };
        }
        // Office viewer tools of the task's own server: same rule as the preview tools. Read-only turns and children may
        // only read the viewer; the endpoint refuses control operations for them.
        if (!forceAsk && isQaapAgentOfficeToolCall(policyToolName, env.delegationServer)) {
            return { kind: 'allow', source: 'policy', ...(updatedInput ? { updatedInput } : {}) };
        }
        // Integrated terminal tools of the task's own server: read-only turns may only list/read; writable turns may
        // create, write and close terminals without a separate card (the endpoint still enforces tenant + workspace cwd).
        const terminalOp = qaapAgentTerminalMcpOperation(policyToolName, env.delegationServer);
        if (!forceAsk && !env.strictReadOnly && terminalOp !== undefined
            && (!env.readOnlyWorkspace || QAAP_AGENT_TERMINAL_READ_OPERATIONS.has(terminalOp))) {
            return { kind: 'allow', source: 'policy', ...(updatedInput ? { updatedInput } : {}) };
        }
        // request_secret of the task's own server: it only shows the user the private secret card (that card is the
        // decision). The endpoint refuses read-only turns and delegated children.
        if (!forceAsk && isQaapAgentSecretToolCall(policyToolName, env.delegationServer)) {
            return { kind: 'allow', source: 'policy', ...(updatedInput ? { updatedInput } : {}) };
        }
        // html_render of the task's own server: harmless (no network, no file access, no backend call), so it never needs
        // approval, read-only turns and delegated children included.
        if (!forceAsk && isQaapAgentVisualToolCall(policyToolName, env.delegationServer)) {
            return { kind: 'allow', source: 'policy', ...(updatedInput ? { updatedInput } : {}) };
        }
        // ask_user_question of the task's own server: it only shows the user the interactive question card (that card is
        // the user's decision), so it never needs a second tool-approval card. Plan/read-only attended turns keep it too.
        if (!forceAsk && !env.strictReadOnly && isQaapAgentQuestionToolCall(policyToolName, env.delegationServer)) {
            return { kind: 'allow', source: 'policy', ...(updatedInput ? { updatedInput } : {}) };
        }
        // Scheduled-task tools of the task's own server (only granted to attended writable human chat turns).
        if (!forceAsk && !env.strictReadOnly && !env.readOnlyWorkspace && isQaapAgentAutomationsToolCall(policyToolName, env.delegationServer)) {
            return { kind: 'allow', source: 'policy', ...(updatedInput ? { updatedInput } : {}) };
        }
        // The threads tools (same turns as above): their endpoint makes the one decision and asks the user when another project is involved.
        if (!forceAsk && !env.strictReadOnly && !env.readOnlyWorkspace && isQaapAgentThreadsToolCall(policyToolName, env.delegationServer)) {
            return { kind: 'allow', source: 'policy', ...(updatedInput ? { updatedInput } : {}) };
        }
        // The user's MCP tools of the task's own server: the gateway endpoint that runs the call makes the one decision
        // (ask, read-only refusal, limits), full access included, so the gate adds no second card. A hook ask still wins.
        if (!forceAsk && env.userMcpTools && isQaapUserMcpToolCall(policyToolName, env.delegationServer)) {
            return { kind: 'allow', source: 'gateway', ...(updatedInput ? { updatedInput } : {}) };
        }
        const request = requestFor(input);
        // Read-only shell commands (same proof as the read-only workspace: classifier plus git-config and
        // path-containment checks) run without a card in every mode, but never past a hook ask (forceAsk).
        const readOnlyShell = !forceAsk && isShell
            && this.isVerifiedReadOnlyShell(typeof input.command === 'string' ? input.command : undefined, req.cwd, env);
        if (!forceAsk && (env.autoApprove !== false || req.toolKind === 'read' || readOnlyShell)) {
            return {
                kind: 'allow',
                source: 'policy',
                ...(readOnlyShell ? { reason: 'read-only-shell' as const } : {}),
                ...(updatedInput ? { updatedInput } : {}),
            };
        }
        const ttlSec = Math.min(env.askTtlSec, QAAP_TOOL_GATE_MAX_ASK_TTL_SEC);
        if (!(ttlSec > 0)) {
            return {
                kind: 'deny',
                source: 'policy',
                reason: nls.localize('theia/qaap-cloud-workspace/toolGateCannotAsk',
                    'This agent cannot ask for approval, so the tool call was blocked.'),
            };
        }
        const outcome = await env.ask(request, ttlSec * 1000, signal);
        if (outcome === 'approve') {
            return { kind: 'allow', source: 'user', ...(updatedInput ? { updatedInput } : {}) };
        }
        if (outcome === 'reject') {
            return {
                kind: 'deny',
                source: 'user',
                reason: nls.localize('theia/qaap-cloud-workspace/toolGateRejected', 'The user rejected this tool call.'),
            };
        }
        if (outcome === 'ttl') {
            return {
                kind: 'deny',
                source: 'ttl',
                retryable: true,
                reason: nls.localize('theia/qaap-cloud-workspace/toolGateExpired', 'Approval timed out; ask the user again.'),
            };
        }
        return {
            kind: 'deny',
            source: 'policy',
            reason: nls.localize('theia/qaap-cloud-workspace/toolGateCancelled', 'The task ended before this tool call was approved.'),
        };
    }

    /**
     * A shell call started with `run_in_background` (Claude's native Bash background mode) is refused in every mode:
     * the process dies when the turn ends and Qaap cannot wake the agent when it finishes, so `qaaq-bg run` owns it
     * instead. Only the shell tool's own input carries that key; other kinds and `false` or absent pass through.
     * Qaap's `qaaq-bg` availability is not known to the gate (the turn's `bgCli` flag is not passed here), so the
     * message is the same whether or not the CLI is on the turn.
     */
    protected findNativeBackgroundShellDenial(isShell: boolean, toolInput: Record<string, unknown>): string | undefined {
        if (!isShell || toolInput.run_in_background !== true) {
            return undefined;
        }
        return nls.localize('theia/qaap-cloud-workspace/toolGateNativeBackground',
            'Background shells started with run_in_background are killed when your turn ends, and Qaap cannot wake you when they finish. Run the command with `qaaq-bg run -- <command>` instead, then end your turn: Qaap resumes you with its exit code and log tail.');
    }

    /** MCP tools have their own rules below; any other name must be on the list. */
    protected isKnownReadOnlyCodexTool(rawToolName: string): boolean {
        const name = rawToolName.trim().toLowerCase();
        return name.startsWith('mcp__') || CODEX_READ_ONLY_TOOLS.has(name);
    }

    /** Read-only per the classifier AND the git-config and path-containment checks, exactly like QAIQ. */
    protected isVerifiedReadOnlyShell(command: string | undefined, cwd: string, env: QaapToolGateEvaluationEnv): boolean {
        const verdict = QaapBashReadOnlyClassifier.classifyCommand(command, { cwd });
        if (!verdict.readOnly) {
            return false;
        }
        try {
            if (verdict.commands?.includes('git')) {
                const gitRisk = env.checkGitExecConfig ? env.checkGitExecConfig(cwd) : 'git config not verified';
                if (gitRisk) {
                    return false;
                }
            }
            if (verdict.paths?.length) {
                const pathRisk = env.checkPathsInsideCwd ? env.checkPathsInsideCwd(cwd, verdict.paths) : 'paths not verified';
                if (pathRisk) {
                    return false;
                }
            }
        } catch {
            return false;
        }
        return true;
    }

    protected isInsideWorkspace(cwd: string, workspace: string): boolean {
        if (typeof cwd !== 'string' || !cwd || !path.isAbsolute(cwd)) {
            return false;
        }
        const real = (value: string): string => {
            try {
                return fs.realpathSync(value);
            } catch {
                return path.resolve(value);
            }
        };
        const relative = path.relative(real(workspace), real(cwd));
        return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
    }

    /**
     * A PreToolUse hook may approve, but never past a Qaap deny rule (core `--tools` allowlist,
     * dev-server guard, destructive-command guard): such requests fall through to the normal path.
     */
    isHookAllowBlocked(command: string | undefined, autoApprove: boolean | undefined,
        request: QaapQaiqPendingControlRequest, cwd: string): boolean {
        return resolveQaiqControlRequestAutoAction(command ?? '', autoApprove, request) === 'deny'
            || !!findQaiqDevServerGuardDenial(request)
            || !!findQaiqDestructiveCommandGuardDenial(request, cwd)
            || !!this.findNativeBackgroundShellDenial(mapQaapToolKind(request.toolName ?? '') === 'shell', request.toolInput ?? {});
    }
}

/** Stateless fallback for bare test harnesses that build a runner context without DI. */
export const DEFAULT_QAAP_TOOL_GATE_SERVICE = new QaapToolGateService();
