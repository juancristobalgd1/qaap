import { QAAP_READONLY_GATED_CODEX_FLAGS } from '../common/qaap-agent-readonly-workspace';
import { QaapTaskWorktreeContainment } from './qaap-task-worktree-containment';
import { enqueueApproval } from './qaap-agent-approval-wait';
import { QaapDesktopTaskSandbox } from './qaap-desktop-task-sandbox';
import { formatTaskStartLog } from './qaap-agent-conversation-persist-policy';
import { lazyPreferenceReader } from './qaap-agent-task-runner-utils2';
import { TURN_PREFETCH_WAIT_MS } from './qaap-agent-turn-context-prefetch';
import { createAgySignInWaitWatcher } from './qaap-agy-sign-in-wait-watcher';
import { QAAP_HARNESS_ADAPTER_REGISTRY } from './harness/qaap-harness-adapter-registry';
import {
    buildQaapAcpDelegationMcpServers,
    qaapAcpFlavorPrintsStreamJson,
    resolveQaapAcpFlavor,
    resolveQaapAcpSpawnCommand,
} from './harness/acp/qaap-acp-bridge-launch';
import { QAAP_OPENCODE_GATE_PROBE } from './qaap-tool-gate-opencode-probe';
import {
    formatOpencodeSilentStartLogLine,
    opencodeSilentStartCutApplies,
    resolveOpencodeSilentStartTimeoutMs,
    startOpencodeSilentStartWatch,
} from './qaap-opencode-silent-start-watch';
import { agentProcessRunsCommand, listProcesses, resolveOpencodeMidTurnStallMs, startOpencodeMidTurnStallWatch } from './qaap-opencode-mid-turn-stall-watch';
import {
    opencodeGatePluginSeeded,
    resolveOpencodeArmTimeoutMs,
    resolveQaapToolGateOpencodePluginPath,
    startOpencodeArmWatch,
} from './qaap-tool-gate-opencode-adapter';
import {
    assertCodexGateTokenIssued, DEFAULT_QAAP_CODEX_GATE_OVERLAY_BUILDER, resolveCodexGateOverlayRoot, type QaapCodexGateOverlay,
} from './qaap-codex-gate-overlay';
import { resolveCodexAgentHome } from './qaap-agent-native-models';
import { IDLE_TASK_TIMEOUT_MS, QAAP_AGENT_VERIFY_ENABLED, QUEUED_APPROVAL_GRACE_TIMEOUT_MS, USER_REQUEST_MAX_CHARS } from './qaap-agent-task-runner-constants';
import { QaapQaiqProviderKeyMissingError } from './qaap-qaiq-provider-preflight';
import { QaapAgentSignInRequiredError } from './qaap-agent-sign-in-preflight';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import { awaitQaapAgentTaskSpawnGate } from './qaap-agent-task-spawn-gate';
import { replaceAgentTerminalToolsPromptBlockWithCli, withAgentSecretCliPromptBlock } from '../common/qaap-agent-default-workflow';
import {
    appendQaapDelegationLaunchArgs,
    applyQaapAgyPreviewMcp,
    resolveQaapAgyPreviewPermissions,
    applyQaapCopilotPreviewMcp,
    applyQaapCursorPreviewMcp,
    applyQaapGeminiPreviewMcp,
    applyQaapGrokPreviewMcp,
    applyQaapBgCli,
    applyQaapSecretCli,
    applyQaapGitCli,
    applyQaapOpencodeDelegation,
    applyQaapPiDelegation,
    applyQaapPreviewCli,
    applyQaapTerminalCli,
    buildQaapDelegationMcpConfig,
    currentQaapDelegationMcpConfigOptions,
    buildQaapAgentMcpGuidance,
    qaapOpencodeToolsetsForGatePlugin,
    releaseQaapAgentPluginStages,
    releaseQaapDelegationMcpConfigFile,
    resolveQaapDelegationPlacement,
    writeQaapDelegationMcpConfigFile,
    writeQaapDelegationTokenFile,
    type QaapDelegationPlacement,
    type QaapDelegationWiring,
} from './qaap-agent-delegation-launch';
import { appendQaapAgentPluginArgs } from './qaap-agent-plugin-injection';
import { insertQaapCodexImageArgs } from './qaap-codex-image-args';
import { insertQaapAttachmentReadDirArgs } from './qaap-attachment-read-dir-args';
import { isQaapAgentDelegationEnabled, QAAP_AGENT_DELEGATION_TOKEN_ENV, QAAP_AGENT_DELEGATION_URL_ENV } from '../common/qaap-agent-delegation-protocol';
import { formatQaapUserMcpDetachedHintNote } from './user-mcp/qaap-user-mcp-detached-hint-note';
import { finishTaskWithPauseCause, logCancelExitExtracted, releaseStoppingTaskSlotOnExitExtracted } from './qaap-agent-task-runner-streaming2';
import { createAgentFatalStreamErrorWatcher, type QaapAgentFatalStreamError } from './qaap-agent-fatal-stream-error';
import { createOpencodeFatalStderrWatcher } from './qaap-opencode-fatal-error';
import { createPiProviderErrorWatcher } from './qaap-pi-provider-error-watcher';
import { createOpencodeSessionErrorWatcher } from './qaap-opencode-fatal-error';
import { removeStaleOpencodeSnapshotLocks } from './qaap-opencode-snapshot-lock';
import { signalAgentDescendants, refreshAgentDescendantSnapshot, takeAgentDescendantSnapshot, type AgentDescendantSnapshot } from './qaap-agent-process-descendants';
import { type AgentProcessSignalOutcome, agentProcessIdentityOf, signalAgentProcessTree } from './qaap-agent-process-signal';
// Extracted from qaap-agent-task-runner.ts

import { ChildProcess, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { nls } from '@theia/core/lib/common/nls';
import {
    type QaapAgentTask,
    type QaapCreateAgentTaskRequest,
} from '../common/qaap-agent-task';
import { isQaapHostedEnvironment } from '@theia/qaap-adapters/lib/common/qaap-hosted-runtime';
import {
    buildQaiqControlResponseLine,
    buildQaiqStdioPromptLine,
    parseQaiqStdioEvent,
    type QaapQaiqPendingControlRequest,
} from '../common/qaap-qaiq-stdio-approvals';
import { findQaiqDevServerGuardDenial } from '../common/qaap-agent-dev-server-guard';
import {
    QAAP_AGENT_QUESTION_DISMISSED_MESSAGE,
    QAAP_AGENT_QUESTION_MAX_PER_TURN,
    QAAP_AGENT_QUESTION_TOOL_NAME,
    QAAP_AGENT_QUESTION_TTL_MS,
    QAAP_AGENT_QUESTION_UNAVAILABLE_MESSAGE,
    agentQuestionTimeoutMessage,
    buildAgentQuestionUpdatedInput,
    parseAgentQuestionInput,
    type QaapAgentQuestionAnswer,
} from '../common/qaap-agent-question';
import { probeReservedDevPreviewStatus } from './qaap-dev-preview-status-probe';
import { buildLivePreviewPortHint } from '../common/qaap-agent-live-preview-port';
import {
    buildQaiqQueuedApprovalTimeoutMessage,
    commandMayChangeShellCwd,
} from '../common/qaap-qaiq-control-auto-response';
import { DEFAULT_QAAP_TOOL_GATE_SERVICE } from './qaap-tool-gate-service';
import {
    QAAP_AUTO_APPROVE_READONLY_SHELL_PREF,
    resolveAutoApproveReadOnlyShellPreference,
} from '@theia/qaap-shared-core/lib/common/qaap-bash-readonly-classifier';
import { resolveTaskAgentModel } from '../common/qaap-agent-task';
import {
    applyAntigravityModelSetting,
    isAntigravityCliCommand,
} from './qaap-antigravity-settings';
import { snapshotSensitiveFiles } from './qaap-sensitive-files';
import { findChangesExceedingScopeLimit, resolveAgentTaskChangedFilesLimit } from '../common/qaap-verification-scope';

/** `git status` runs synchronously, so the opt-in scope watch polls sparingly. */
const CHANGE_SCOPE_WATCH_INTERVAL_MS = 10_000;
import {
    findPendingControlRequestEntry as findPendingControlRequestEntryHelper,
    removeAgentPromptTempDir as removeAgentPromptTempDirHelper,
    quoteShellArg,
} from './qaap-agent-task-runner-utils';
import { applyPreTurnAgentHooks, createQaiqPreToolUseHookGate } from './qaap-agent-task-runner-hooks';
import { canProbeProviderKey, runProviderKeyPreflight } from './qaap-provider-key-preflight';
import { isPiProviderSignInRefusal } from '@theia/qaap-shared-core/lib/common/qaap-agent-failure-message';
import { applyQaapHarnessBinaryOverride, applyQaapHarnessUserEnv, resolveQaapHarnessLaunchPlan } from './qaap-harness-launch-overrides';
import { isConversationalTurn, isConversationalTurnTask } from '../common/qaap-agent-conversational-turn';
import {
    QAAP_AGENT_EXIT_AFTER_RESULT_GRACE_MS,
    QAAP_OPENCODE_EXIT_AFTER_STOP_GRACE_MS,
    QaapAgentFinalResultWatcher,
    QaapOpencodeFinalStepWatcher,
    type QaapAgentFinalResult,
} from './qaap-agent-final-result-watcher';
import { QaapAgentFirstStepMetrics } from './qaap-agent-first-step-metrics';
import { commandRequestsQaapPromptSuggestions, QAAP_PROMPT_SUGGESTION_WAIT_MS, QaapPromptSuggestionWatcher } from './qaap-claude-prompt-suggestions';
import {
    buildCodexPromptSuggestionEnv,
    QaapCodexThreadIdWatcher,
    sampleCodexPromptSuggestion,
    shouldWatchCodexPromptSuggestion,
} from './qaap-codex-prompt-suggestions';
import { QaapCodexAppServerPool } from './qaap-codex-app-server-pool';

export function enforceAgentTaskChangeScopeLimitExtracted(
    ctx: QaapAgentTaskRunnerContext,
    taskId: string,
    cwd: string,
    baselinePaths: readonly string[] | undefined,
    child: ChildProcess,
    maxFiles = resolveAgentTaskChangedFilesLimit(process.env),
): boolean {
    const currentTask = ctx.tasks.get(taskId);
    if (!currentTask || currentTask.state !== 'running' || maxFiles === undefined) {
        return false;
    }
    const currentChanges = ctx.listWorktreeChanges(cwd);
    const exceededFiles = currentChanges
        ? findChangesExceedingScopeLimit(currentChanges, baselinePaths, maxFiles)
        : undefined;
    if (!exceededFiles) {
        return false;
    }
    const summary = nls.localize(
        'qaap/agentTask/changeScopeLimitExceeded',
        'The agent reached the default scope limit of {0} changed files and was paused. Review these changes ({1}) and explicitly confirm before asking it to continue.',
        String(maxFiles),
        exceededFiles.slice(0, 10).join(', '),
    );
    const scopeLimitedTask: QaapAgentTask = {
        ...currentTask,
        scopeLimitExceededFiles: exceededFiles,
        verification: {
            status: 'failed',
            command: 'Qaap change-scope limit',
            attempts: 0,
            summary,
        },
    };
    ctx.tasks.set(taskId, scopeLimitedTask);
    void ctx.persist();
    ctx.onDidChangeTaskEmitter.fire({ type: 'updated', task: scopeLimitedTask });
    ctx.appendAndFireOutput(taskId, `\n[qaap] ${summary}\n`, currentTask.ownerLogin);
    ctx.killAgentProcessTree(child, { escalateAfterMs: 0 });
    return true;
}

/** A stream-json housekeeping record (`api_retry`, hook, status): the CLI is alive, the agent is not working. */
const AGENT_SYSTEM_RECORD_LINE = /^\{\s*"type"\s*:\s*"system"/;

/**
 * Whether an output chunk is agent progress for the no-output timer. Chunks made only of
 * stream-json `system` records do not count: a CLI looping on provider retries is not working.
 * Anything else counts — including a line split across chunks — so plain-text agents and
 * unknown formats keep the old "any output" behaviour.
 */
export function isAgentProgressChunk(chunk: unknown): boolean {
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    return text.split('\n').some(line => {
        const trimmed = line.trim();
        return trimmed.length > 0 && !AGENT_SYSTEM_RECORD_LINE.test(trimmed);
    });
}

/** What the no-output timer did when it fired: see {@link expireIdleAgentTask}. */
export type QaapIdleAgentTaskExpiry = 'not-running' | 'waiting-for-user' | 'interrupted';

/**
 * The runner's no-output timer fired. A run waiting on a permission approval is waiting for the
 * user, not hung, so it is kept. Otherwise the process is stopped and the task ends `interrupted`:
 * the agent went quiet rather than failing, so it offers Continue (not Retry) and does not move
 * the turn to a fallback model, whose retry contract only covers `failed` runs. The log line is
 * what the turn's failure message reads ("Timed out after 20 minutes without output").
 */
export function expireIdleAgentTask(
    ctx: Pick<QaapAgentTaskRunnerContext, 'tasks' | 'pendingQaiqControlRequests' | 'killAgentProcessTree' | 'finishTask'>
        & Partial<Pick<QaapAgentTaskRunnerContext, 'taskPauseCauses' | 'toolGateAsks'>>,
    taskId: string,
    child: ChildProcess,
    logStream: Pick<fs.WriteStream, 'write'>,
): QaapIdleAgentTaskExpiry {
    if (ctx.tasks.get(taskId)?.state !== 'running') {
        return 'not-running';
    }
    if (ctx.pendingQaiqControlRequests.get(taskId)?.length || (ctx.toolGateAsks?.count(taskId) ?? 0) > 0) {
        return 'waiting-for-user';
    }
    // Settle only once the line is flushed: the settle reads the log right away to build the turn
    // reason, and a read racing the buffered write would miss the timeout line. The process is
    // killed in the same callback, so its `close` cannot settle the task first as `failed`.
    logStream.write(`\n[qaap] task timed out after ${Math.round(IDLE_TASK_TIMEOUT_MS / 1000)}s without output.\n`, () => {
        if (ctx.tasks.get(taskId)?.state !== 'running') {
            return;
        }
        ctx.killAgentProcessTree(child);
        finishTaskWithPauseCause(ctx, taskId, { cause: 'idle', limitMinutes: IDLE_TASK_TIMEOUT_MS / 60_000 });
    });
    return 'interrupted';
}

/** Period of the event-loop gap sampler used by the stop timing log. */
const LOOP_SAMPLER_INTERVAL_MS = 100;

export function killAgentProcessTreeExtracted(ctx: QaapAgentTaskRunnerContext, child: ChildProcess,
        options?: { readonly escalateAfterMs?: number; readonly onGracePeriodElapsed?: () => void; readonly onSignalFailed?: () => void },): NodeJS.Timeout | undefined {
        const pid = child.pid;
        if (!pid) {
            options?.onGracePeriodElapsed?.();
            return undefined;
        }
        // Timing evidence for a slow exit: the epoch each signal left, and the largest event-loop gap
        // seen while the grace timer waited (a blocked loop delays the timer by the same amount). The
        // sampler stops when the escalation fires, which is at most one grace period after the signal.
        const armedAt = Date.now();
        let lastTick = armedAt;
        let maxLoopGapMs = 0;
        const loopSampler = setInterval(() => {
            const now = Date.now();
            maxLoopGapMs = Math.max(maxLoopGapMs, now - lastTick - LOOP_SAMPLER_INTERVAL_MS);
            lastTick = now;
        }, LOOP_SAMPLER_INTERVAL_MS);
        loopSampler.unref?.();
        // Taken before the first signal: once the leader dies its children (own process groups included) are re-parented
        // to init and can no longer be found. Undefined on Windows or when `ps` fails, which leaves the signals as before.
        const descendants = takeAgentDescendantSnapshot(pid);
        const sendSignal = (signal: NodeJS.Signals, descendantTargets: AgentDescendantSnapshot | undefined): AgentProcessSignalOutcome => {
            if (globalThis.process.platform === 'win32') {
                spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
                return 'sent';
            }
            console.warn(`[qaap-stop] signal pid=${pid} target=group sig=${signal} epoch=${Date.now()}`);
            // Group first, then the leader when the group is gone. EPERM is relayed as the agent uid inside.
            const outcome = signalAgentProcessTree(child, signal);
            if (outcome === 'failed') {
                console.error(`[qaap-stop] could not deliver ${signal} to pid=${pid}; the agent may still be running`);
            }
            // Its own descendants run in their own groups (`nohup`, `setsid`, a dev server's worker), which the group signal misses.
            // They run even when the leader was already gone: the snapshot still names them.
            if (descendantTargets) {
                signalAgentDescendants(descendantTargets, signal, agentProcessIdentityOf(child));
            }
            return outcome;
        };
        sendSignal('SIGTERM', descendants);
        const escalateAfterMs = options?.escalateAfterMs ?? 5_000;
        const sendKill = (): void => {
            const firedAt = Date.now();
            clearInterval(loopSampler);
            console.warn(`[qaap-stop] escalation-fired pid=${pid} armedAt=${armedAt} deadline=${armedAt + escalateAfterMs} fired=${firedAt} lagMs=${firedAt - armedAt - escalateAfterMs} maxLoopGapMs=${maxLoopGapMs}`);
            // Re-read the table before the group dies, so children forked since the snapshot are still under their parent.
            const survivors = descendants && refreshAgentDescendantSnapshot(descendants);
            // A failed SIGKILL leaves the agent alive: it is not stopped, so do not run the stopped continuation.
            if (sendSignal('SIGKILL', survivors) === 'failed') {
                options?.onSignalFailed?.();
                return;
            }
            options?.onGracePeriodElapsed?.();
        };
        if (escalateAfterMs <= 0) {
            sendKill();
            return undefined;
        }
        console.warn(`[qaap-stop] escalation-armed pid=${pid} armedAt=${armedAt} graceMs=${escalateAfterMs}`);
        const escalation = setTimeout(sendKill, escalateAfterMs);
        escalation.unref?.();
        return escalation;
}

/**
 * Whether a task answers permission prompts as `y`/`n` lines on its stdin (the `stdin` approval channel).
 * Only a run that asks for approvals does; Pi and Codex ask through their gate instead. A plain stdin prompt
 * (`opencode run`, `codex exec -`) closes stdin right after the prompt, so it can answer nothing: marking it
 * interactive turned every running Bash into a phantom "Agent waiting — allow Bash?" card (prod, 30 Nov 2026).
 */
export function offersStdinApprovals(
    autoApprove: boolean | undefined,
    gateWiring: string | undefined,
    stdinPromptMode: string | undefined,
): boolean {
    return autoApprove === false
        && gateWiring !== 'pi-extension'
        // Codex asks over its PreToolUse hook too; a piped stdin would make `codex exec` wait for EOF.
        && gateWiring !== 'codex-hook'
        && stdinPromptMode !== 'plain';
}

export function getApprovalChannelExtracted(ctx: QaapAgentTaskRunnerContext, taskId: string): 'qaiq-stdio' | 'stdin' | 'none' {
        if (!ctx.processes.get(taskId)?.stdin) {
            return 'none';
        }
        if (ctx.qaiqStdioTasks.has(taskId)) {
            return 'qaiq-stdio';
        }
        if (ctx.stdinInteractiveTasks.has(taskId)) {
            return 'stdin';
        }
        return 'none';
}

export function respondToApprovalPromptExtracted(ctx: QaapAgentTaskRunnerContext, taskId: string, action: 'approve' | 'reject', toolUseId?: string): boolean {
        const child = ctx.processes.get(taskId);
        if (!child?.stdin) {
            return false;
        }
        const pending = ctx.pendingQaiqControlRequests.get(taskId);
        if (pending?.length) {
            const entry = ctx.findPendingControlRequestEntry(pending, toolUseId);
            if (!entry) {
                return false;
            }
            const isQuestion = entry.toolName === QAAP_AGENT_QUESTION_TOOL_NAME;
            if (isQuestion && action === 'approve') {
                // A question is answered with its answers (respondToAgentQuestion); a bare Allow would run
                // the tool with none and the agent would carry on as if the user had said nothing.
                return false;
            }
            try {
                child.stdin.write(buildQaiqControlResponseLine(
                    entry,
                    action,
                    isQuestion ? { denyMessage: QAAP_AGENT_QUESTION_DISMISSED_MESSAGE } : {},
                ));
            } catch {
                return false;
            }
            const task = ctx.tasks.get(taskId);
            const command = typeof entry.toolInput?.command === 'string' ? entry.toolInput.command : undefined;
            ctx.observability?.recordAgentToolCommand({
                taskId,
                tenantLogin: task?.ownerLogin,
                agentId: task?.agentId,
                requestId: entry.requestId,
                toolUseId: entry.toolUseId,
                toolName: entry.toolName,
                command,
                decision: action,
            });
            pending.splice(pending.indexOf(entry), 1);
            ctx.clearQueuedApprovalTimer(taskId, entry.requestId);
            return true;
        }
        if (ctx.qaiqStdioTasks.has(taskId)) {
            return false;
        }
        if (!ctx.stdinInteractiveTasks.has(taskId)) {
            return false;
        }
        const payload = action === 'approve' ? 'y\n' : 'n\n';
        try {
            child.stdin.write(payload);
            return true;
        } catch {
            return false;
        }
}

export function findPendingControlRequestEntryExtracted(ctx: QaapAgentTaskRunnerContext, pending: QaapQaiqPendingControlRequest[],
        idFromApproval?: string,): QaapQaiqPendingControlRequest | undefined {
        return findPendingControlRequestEntryHelper(pending, idFromApproval);
}

export function scheduleQueuedApprovalTimeoutExtracted(ctx: QaapAgentTaskRunnerContext, taskId: string,
        request: QaapQaiqPendingControlRequest,
        logStream: fs.WriteStream,): void {
        const timers = ctx.queuedApprovalTimers.get(taskId) ?? new Map<string, NodeJS.Timeout>();
        ctx.queuedApprovalTimers.set(taskId, timers);
        const timer = setTimeout(() => {
            timers.delete(request.requestId);
            const pending = ctx.pendingQaiqControlRequests.get(taskId);
            const index = pending?.findIndex(entry => entry.requestId === request.requestId) ?? -1;
            if (!pending || index < 0) {
                return;
            }
            pending.splice(index, 1);
            const toolName = request.toolName ?? 'Tool';
            logStream.write(`\n[qaap] approval for ${toolName} not granted within `
                + `${Math.round(QUEUED_APPROVAL_GRACE_TIMEOUT_MS / 1000)}s — auto-denied.\n`);
            const task = ctx.tasks.get(taskId);
            const command = typeof request.toolInput?.command === 'string' ? request.toolInput.command : undefined;
            ctx.observability?.recordAgentToolCommand({
                taskId,
                tenantLogin: task?.ownerLogin,
                agentId: task?.agentId,
                requestId: request.requestId,
                toolUseId: request.toolUseId,
                toolName: request.toolName,
                command,
                decision: 'reject',
            });
            try {
                ctx.processes.get(taskId)?.stdin?.write(buildQaiqControlResponseLine(
                    request,
                    'reject',
                    { denyMessage: buildQaiqQueuedApprovalTimeoutMessage(toolName) },
                ));
            } catch {
                // stdin already closed — the turn is over anyway.
            }
        }, QUEUED_APPROVAL_GRACE_TIMEOUT_MS);
        timers.set(request.requestId, timer);
}

export function clearQueuedApprovalTimerExtracted(ctx: QaapAgentTaskRunnerContext, taskId: string, requestId: string): void {
        const timers = ctx.queuedApprovalTimers.get(taskId);
        const timer = timers?.get(requestId);
        if (timers && timer) {
            clearTimeout(timer);
            timers.delete(requestId);
            if (timers.size === 0) {
                ctx.queuedApprovalTimers.delete(taskId);
            }
        }
}

/**
 * Decide an `AskUserQuestion` permission request: queue it for the user's answer (returns true) or
 * deny it at once with the reason (returns false). Only an attended turn whose task carries
 * {@link QaapAgentTask.interactiveQuestions} may ask, one open question at a time, a few per turn.
 */
export function queueAgentQuestionRequest(ctx: QaapAgentTaskRunnerContext, taskId: string,
        request: QaapQaiqPendingControlRequest,
        askedThisTurn: number,
        logStream: Pick<fs.WriteStream, 'write'>,): boolean {
        const task = ctx.tasks.get(taskId);
        const parsed = parseAgentQuestionInput(request.toolInput);
        const pending = ctx.pendingQaiqControlRequests.get(taskId) ?? [];
        let denial: string | undefined;
        if (task?.interactiveQuestions !== true) {
            denial = QAAP_AGENT_QUESTION_UNAVAILABLE_MESSAGE;
        } else if (!parsed.ok) {
            denial = `${parsed.reason} Fix the call, or proceed with your best judgment and state the assumption.`;
        } else if (pending.some(entry => entry.toolName === QAAP_AGENT_QUESTION_TOOL_NAME)) {
            denial = 'Another question is already waiting for the user. Do not ask a second one; wait for that answer.';
        } else if (askedThisTurn >= QAAP_AGENT_QUESTION_MAX_PER_TURN) {
            denial = `You already asked the user ${QAAP_AGENT_QUESTION_MAX_PER_TURN} questions this turn. `
                + 'Proceed with your best judgment and state the assumptions you made.';
        }
        ctx.observability?.recordAgentToolCommand({
            taskId,
            tenantLogin: task?.ownerLogin,
            agentId: task?.agentId,
            requestId: request.requestId,
            toolUseId: request.toolUseId,
            toolName: request.toolName,
            decision: denial ? 'reject' : 'queue',
        });
        if (denial) {
            logStream.write(`\n[qaap] agent question not shown: ${denial}\n`);
            try {
                ctx.processes.get(taskId)?.stdin?.write(buildQaiqControlResponseLine(request, 'reject', { denyMessage: denial }));
            } catch {
                // stdin already closed — the turn is over anyway.
            }
            return false;
        }
        enqueueApproval(pending, request);
        ctx.pendingQaiqControlRequests.set(taskId, pending);
        logStream.write('\n[qaap] the agent asked the user a question; waiting for an answer.\n');
        scheduleAgentQuestionTimeout(ctx, taskId, request, logStream);
        return true;
}

/** Deny an unanswered question after its TTL, with a message the model treats as "nobody answered". */
function scheduleAgentQuestionTimeout(ctx: QaapAgentTaskRunnerContext, taskId: string,
        request: QaapQaiqPendingControlRequest,
        logStream: Pick<fs.WriteStream, 'write'>,): void {
        const timers = ctx.queuedApprovalTimers.get(taskId) ?? new Map<string, NodeJS.Timeout>();
        ctx.queuedApprovalTimers.set(taskId, timers);
        const timer = setTimeout(() => {
            timers.delete(request.requestId);
            const pending = ctx.pendingQaiqControlRequests.get(taskId);
            const index = pending?.findIndex(entry => entry.requestId === request.requestId) ?? -1;
            if (!pending || index < 0) {
                return;
            }
            pending.splice(index, 1);
            logStream.write(`\n[qaap] the agent's question got no answer within ${Math.round(QAAP_AGENT_QUESTION_TTL_MS / 60000)} min.\n`);
            try {
                ctx.processes.get(taskId)?.stdin?.write(buildQaiqControlResponseLine(
                    request,
                    'reject',
                    { denyMessage: agentQuestionTimeoutMessage() },
                ));
            } catch {
                // stdin already closed — the turn is over anyway.
            }
        }, QAAP_AGENT_QUESTION_TTL_MS);
        timer.unref?.();
        timers.set(request.requestId, timer);
}

export type QaapAgentQuestionResponseResult =
    | { readonly ok: true }
    | { readonly ok: false; readonly expired?: boolean; readonly error: string };

/**
 * Send the user's answers to a pending `AskUserQuestion`. The answers are checked against the tool
 * input the harness sent (never against anything the browser supplies), and the entry leaves the
 * pending list before stdin is written so a second answer finds nothing to answer.
 */
export function respondToAgentQuestionExtracted(ctx: QaapAgentTaskRunnerContext, taskId: string,
        toolUseId: string | undefined,
        answers: readonly QaapAgentQuestionAnswer[] | undefined,): QaapAgentQuestionResponseResult {
        const child = ctx.processes.get(taskId);
        const pending = ctx.pendingQaiqControlRequests.get(taskId);
        const entry = pending?.length ? ctx.findPendingControlRequestEntry(pending, toolUseId) : undefined;
        if (!child?.stdin || !pending || !entry || entry.toolName !== QAAP_AGENT_QUESTION_TOOL_NAME) {
            return { ok: false, expired: true, error: 'This question is no longer waiting for an answer.' };
        }
        const built = buildAgentQuestionUpdatedInput(entry.toolInput, answers);
        if (!built.ok) {
            return { ok: false, error: built.reason };
        }
        pending.splice(pending.indexOf(entry), 1);
        ctx.clearQueuedApprovalTimer(taskId, entry.requestId);
        try {
            child.stdin.write(buildQaiqControlResponseLine(entry, 'approve', { updatedInput: built.updatedInput }));
        } catch {
            return { ok: false, expired: true, error: 'The agent stopped before the answer could be delivered.' };
        }
        const task = ctx.tasks.get(taskId);
        ctx.observability?.recordAgentToolCommand({
            taskId,
            tenantLogin: task?.ownerLogin,
            agentId: task?.agentId,
            requestId: entry.requestId,
            toolUseId: entry.toolUseId,
            toolName: entry.toolName,
            decision: 'approve',
        });
        return { ok: true };
}

export function clearQueuedApprovalTimersExtracted(ctx: QaapAgentTaskRunnerContext, taskId: string): void {
        const timers = ctx.queuedApprovalTimers.get(taskId);
        if (timers) {
            for (const timer of timers.values()) {
                clearTimeout(timer);
            }
            ctx.queuedApprovalTimers.delete(taskId);
        }
}

/**
 * Leader-exit reap of the agent's process group. A stop (user cancel, or a turn-watchdog pause that
 * ends the task `interrupted`) owns the longer `cancelExtracted` grace window so active tools can
 * finish cleanup; reaping here would SIGKILL the group early and defeat it.
 */
export function reapAgentProcessGroupOnExitExtracted(
    ctx: Pick<QaapAgentTaskRunnerContext, 'tasks' | 'stoppingTaskIds' | 'reapAgentProcessGroupAfterExit'>,
    taskId: string,
    child: ChildProcess,
): void {
    if (ctx.tasks.get(taskId)?.state === 'cancelled' || ctx.stoppingTaskIds.has(taskId)) {
        return;
    }
    ctx.reapAgentProcessGroupAfterExit(child);
}

/** Thrown inside spawnProcessExtracted when Stop settled the task before its agent could spawn. */
class QaapAgentSpawnSkippedError extends Error {
    constructor() {
        super('Stopped before the agent started');
        this.name = 'QaapAgentSpawnSkippedError';
    }
}

interface PrestartedSpawnPrep {
    readonly promise: Promise<void>;
    adopted: boolean;
    aborted: boolean;
}

/**
 * In-flight isolation + sandbox preparation started right after the worktree baseline finishes
 * so cold sandbox startup overlaps with hooks, sign-in checks, plugin staging and command building.
 * Consumed once by {@link spawnProcessExtracted}; aborted and released in `finally` on any early exit.
 */
const prestartedSpawnPrepByTask = new Map<string, PrestartedSpawnPrep>();

async function prepareIsolationAndSandbox(
    ctx: QaapAgentTaskRunnerContext,
    task: QaapAgentTask,
    options?: { readonly isAborted?: () => boolean; readonly skipPolicyCheck?: boolean },
): Promise<void> {
    if (!options?.skipPolicyCheck) {
        ctx.enforceAgentIsolationPolicy();
    }
    ctx.recordTaskLatencyMark(task.id, 'tenant_isolation_start');
    await ctx.ensureAgentCwdOwnershipAsync(task.cwd);
    ctx.recordTaskLatencyMark(task.id, 'tenant_isolation_end');
    if (options?.isAborted?.() || ctx.tasks.get(task.id)?.state !== 'running') {
        throw new QaapAgentSpawnSkippedError();
    }
    if (ctx.acquireTaskSandbox) {
        ctx.recordTaskLatencyMark(task.id, 'task_sandbox_start');
        await ctx.acquireTaskSandbox(task);
        ctx.recordTaskLatencyMark(task.id, 'task_sandbox_end');
        if (options?.isAborted?.() || ctx.tasks.get(task.id)?.state !== 'running') {
            ctx.releaseTaskSandbox?.(task.id);
            throw new QaapAgentSpawnSkippedError();
        }
    }
}

function startPrestartedSpawnPrep(ctx: QaapAgentTaskRunnerContext, task: QaapAgentTask): PrestartedSpawnPrep {
    const entry: PrestartedSpawnPrep = {
        promise: Promise.resolve(),
        adopted: false,
        aborted: false,
    };
    const promise = prepareIsolationAndSandbox(ctx, task, { isAborted: () => entry.aborted });
    // Prevent Node unhandledRejection if the turn exits before spawnProcess adopts `promise`.
    promise.catch(() => undefined);
    const created: PrestartedSpawnPrep = {
        promise,
        get adopted(): boolean { return entry.adopted; },
        set adopted(value: boolean) { entry.adopted = value; },
        get aborted(): boolean { return entry.aborted; },
        set aborted(value: boolean) { entry.aborted = value; },
    };
    prestartedSpawnPrepByTask.set(task.id, created);
    return created;
}

function takePrestartedSpawnPrep(taskId: string): PrestartedSpawnPrep | undefined {
    const entry = prestartedSpawnPrepByTask.get(taskId);
    if (!entry) {
        return undefined;
    }
    prestartedSpawnPrepByTask.delete(taskId);
    entry.adopted = true;
    return entry;
}

/** Longest a pre-spawn step may wait on another subsystem before the task fails with its stage. */
export const QAAP_TASK_START_STEP_TIMEOUT_MS = 60_000;

/**
 * Entry point of every start (create, queue drain): a rejection before the agent command is built used to
 * be an unhandled promise rejection, which left the task `running` with an empty log. The steps are
 * {@link spawnProcessWhenReadyStepsExtracted}; any error they throw ends the task as `failed` with the stage.
 */
export async function spawnProcessWhenReadyExtracted(ctx: QaapAgentTaskRunnerContext, task: QaapAgentTask, request: QaapCreateAgentTaskRequest): Promise<void> {
        const progress: { stage: string } = { stage: 'preferences' };
        try {
            await spawnProcessWhenReadyStepsExtracted(ctx, task, request, progress);
        } catch (error) {
            failTaskStartExtracted(ctx, task.id, error, progress.stage);
        } finally {
            ctx.endTurnStartReads?.(task.cwd);
        }
}

/**
 * Records the task as `failed` with `Failed to start (<stage>): <message>`, unless Stop already settled it
 * (cancelled tasks keep their state) or a child process exists (its own exit handling owns the outcome).
 */
export function failTaskStartExtracted(ctx: QaapAgentTaskRunnerContext, taskId: string, error: unknown, stage: string): void {
        const message = error instanceof Error ? error.message : String(error);
        if (ctx.tasks.get(taskId)?.state !== 'running' || ctx.processes.has(taskId)) {
            console.warn(`[qaap-start] task=${taskId} stopped before spawn at ${stage}: ${message}`);
            return;
        }
        console.error(`[qaap-start] task=${taskId} failed to start before spawn: ${message}`);
        fs.mkdirSync(path.dirname(ctx.logPath(taskId)), { recursive: true });
        fs.writeFileSync(ctx.logPath(taskId), `Failed to start (${stage}): ${message}\n`, 'utf8');
        ctx.finishTask(taskId, 'failed', undefined);
}

/** Races a pre-spawn step against the start timeout; the timer is cleared when the step settles. */
/**
 * Waits at most {@link TURN_PREFETCH_WAIT_MS} for the turn-context prefetch. It never throws: a slow or failed
 * prefetch only means the synchronous readers do their own reads, as they did before.
 */
async function prefetchTurnContextBounded(ctx: QaapAgentTaskRunnerContext, cwd: string, userQuery: string | undefined): Promise<void> {
    if (!ctx.prefetchTurnContext) {
        return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<void>(resolve => {
        timer = setTimeout(resolve, TURN_PREFETCH_WAIT_MS);
    });
    try {
        await Promise.race([ctx.prefetchTurnContext(cwd, userQuery).catch(() => undefined), expired]);
    } finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
}

function withStartStepTimeout<T>(ctx: QaapAgentTaskRunnerContext, step: Promise<T>): Promise<T> {
        const timeoutMs = ctx.taskStartStepTimeoutMs ?? QAAP_TASK_START_STEP_TIMEOUT_MS;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const expired = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs >= 1000 ? `${timeoutMs / 1000}s` : `${timeoutMs}ms`}`)), timeoutMs);
        });
        return Promise.race([step, expired]).finally(() => {
            if (timer) {
                clearTimeout(timer);
            }
        });
}

async function spawnProcessWhenReadyStepsExtracted(ctx: QaapAgentTaskRunnerContext, task: QaapAgentTask, request: QaapCreateAgentTaskRequest, progress: { stage: string }): Promise<void> {
        if (ctx.preferenceService) {
            await withStartStepTimeout(ctx, ctx.preferenceService.ready);
        }
        progress.stage = 'spawn-gate';
        ctx.recordTaskLatencyMark(task.id, 'spawn_gate_start');
        // Bounded caller preparation (e.g. the conversation's pre-turn worktree snapshot) must
        // finish before the agent can write.
        await withStartStepTimeout(ctx, awaitQaapAgentTaskSpawnGate(request));
        ctx.recordTaskLatencyMark(task.id, 'spawn_gate_end');
        // Stop can arrive while preference initialization is pending, before a child exists.
        // Do not resurrect a task that cancel() has already transitioned out of running.
        if (ctx.tasks.get(task.id)?.state !== 'running') {
            return;
        }
        // Parallel, bounded prefetch of the git and search reads the baseline and the agent command make, so
        // those synchronous readers find their results ready. It runs before the baseline (which is one of
        // them) and before buildAgentCommand; on timeout or failure the readers fall back to their own reads.
        progress.stage = 'turn-context-prefetch';
        ctx.recordTaskLatencyMark(task.id, 'turn_context_prefetch_start');
        await prefetchTurnContextBounded(ctx, task.cwd, request.userQuery);
        ctx.recordTaskLatencyMark(task.id, 'turn_context_prefetch_end');
        // The baseline fingerprint hashes changed files: off the event loop, and before the Stop check below.
        const baselineFingerprint = ctx.captureWorktreeFingerprintAsync && await ctx.captureWorktreeFingerprintAsync(task.cwd, undefined, true)
            .then(fingerprint => ({ fingerprint }), () => undefined);
        // A Stop can land while the prefetch is pending (up to its bound). cancel() has already settled the
        // task, so end here exactly as the spawn gate does: keep the state, write nothing, spawn nothing. The
        // markedTask snapshot is taken only after this check, so the write-back below cannot restore 'running'.
        if (ctx.tasks.get(task.id)?.state !== 'running') {
            ctx.discardTurnContextPrefetch?.(task.cwd, request.userQuery);
            return;
        }
        const markedTask = ctx.tasks.get(task.id) ?? task;
        progress.stage = 'worktree-baseline';
        const baseline = ctx.captureWorktreeBaseline(task.cwd, baselineFingerprint);
        // Private disk copy of secrets — hashes alone cannot restore a destroyed `.env`.
        progress.stage = 'sensitive-files-snapshot';
        const sensitiveSnapshotDir = path.join(path.dirname(ctx.logPath(task.id)), task.id, 'sensitive-snapshot');
        const snapshotted = snapshotSensitiveFiles(task.cwd, sensitiveSnapshotDir);
        task = {
            ...markedTask,
            ...baseline,
            ...(snapshotted.length > 0 ? { sensitiveSnapshotDir } : {}),
        };
        ctx.tasks.set(task.id, task);
        ctx.recordTaskLatencyMark(task.id, 'worktree_baseline_end');
        void ctx.persist();
        // Baseline and secret snapshots are now captured, so tenant ACL/group prep and per-task
        // sandbox startup can safely overlap with hooks, sign-in checks, plugin staging and command building.
        const prestartedPrep = startPrestartedSpawnPrep(ctx, task);
        try {
            let prompt = (request.prompt ?? '').trim();
            if (prompt) {
                // Overlap auth probe settling with pre-turn hooks so independent waits run concurrently.
                const signInAgentId = ctx.normalizeAgentId(request.agent);
                const signInPromise = signInAgentId
                    ? ctx.awaitAgentSessionSettled(signInAgentId, task.ownerLogin)
                    : undefined;
                signInPromise?.catch(() => undefined);
                // SessionStart / UserPromptSubmit hooks (doc/qaap-agent-hooks.md): may block or extend the prompt.
                progress.stage = 'pre-turn-hooks';
                const hookedPrompt = await applyPreTurnAgentHooks(ctx, task, prompt, request.agent);
                ctx.recordTaskLatencyMark(task.id, 'pre_turn_hooks_end');
                // A Stop during the hooks settled the task: end as the spawn gate does, keep its state, and never write
                // the pre-hook snapshot back over it.
                if (ctx.tasks.get(task.id)?.state !== 'running') {
                    ctx.discardTurnContextPrefetch?.(task.cwd, request.userQuery);
                    return;
                }
                if (hookedPrompt === undefined) {
                    return;
                }
                prompt = hookedPrompt;
                // Classified on the hooked, mention-stripped prompt so it matches what buildAgentCommand sees.
                progress.stage = 'prompt-classification';
                if (isConversationalTurn(ctx.stripLeadingAgentMention(prompt), request.userQuery)) {
                    // Re-read the stored task: `task` is the snapshot taken before the hooks ran.
                    task = { ...(ctx.tasks.get(task.id) ?? task), conversationalTurn: true };
                    ctx.tasks.set(task.id, task);
                }
                // A Pro model needs a confirmed sign-in: give a pending probe its budget before the guard decides.
                progress.stage = 'sign-in-check';
                if (signInPromise) {
                    await signInPromise;
                }
                ctx.recordTaskLatencyMark(task.id, 'sign_in_check_end');
                // A Stop during the sign-in probe wait must not reach buildAgentCommand or spawnProcess.
                if (ctx.tasks.get(task.id)?.state !== 'running') {
                    ctx.discardTurnContextPrefetch?.(task.cwd, request.userQuery);
                    return;
                }
                progress.stage = 'agent-command';
                try {
                    ctx.recordTaskLatencyMark(task.id, 'build_agent_command_start');
                    const autoApprove = task.autoApprove !== false;
                    const agentModel = ctx.resolveAgentModelForRequest(request, prompt, task.ownerLogin);
                    // Every agent CLI gets its own preview port in the preamble (not the one in .qaap/preview.json).
                    const livePreviewPortHint = buildLivePreviewPortHint(ctx.reservedDevPreviewPort?.(task));
                    // The note about the user's MCP servers this turn does not get rides in the preamble, which every harness's prompt
                    // carries (argv, prompt file, stdin or plain), whatever its toolsets. It stays out of the prompt text itself, so
                    // the conversational classification of the prompt is unchanged (a greeting keeps its no-context path).
                    const detachedHintNote = formatQaapUserMcpDetachedHintNote(ctx.userMcpDetachedHintForTask?.(task));
                    // The owner's enabled plugins (flag on): read-only copies, native flags or a preamble per harness. Staged before the
                    // command is built so the preamble rides in the prompt; the native flags are appended to the command below.
                    const pluginTurn = await ctx.prepareAgentPluginsForTurn?.(task, ctx.normalizeAgentId(request.agent), quoteShellArg, request.pluginIds);
                    const turnPreamble = [request.contextPreamble?.trim(), livePreviewPortHint, detachedHintNote, pluginTurn?.preamble].filter(Boolean).join('\n\n');
                    // On-demand tools (flag): one hot/cold decision per turn, used by the prompt now and by the MCP wiring at spawn.
                    const plannedTools = ctx.planAgentTools?.(task, request, prompt);
                    const { command, stdinPrompt, stdinPromptMode, agentId, promptTempDir, agentQuestions, toolPlan } = ctx.buildAgentCommand(
                        prompt,
                        request.agent,
                        autoApprove,
                        agentModel,
                        task.cwd,
                        turnPreamble,
                        request.interactionModeId,
                        request.approvalPolicyId,
                        request.toolApprovalRules,
                        request.userQuery,
                        task.readOnlyWorkspace,
                        task.ownerLogin,
                        request.effort,
                        task.interactiveQuestions === true,
                        task.worktreeBaselineStatus,
                        plannedTools,
                        ctx.taskPullRequestFlowForTask?.(task.id),
                    );
                    ctx.recordTaskLatencyMark(task.id, 'build_agent_command_end');
                    if (stdinPrompt) {
                        ctx.stdinPrompts.set(task.id, {
                            text: stdinPrompt,
                            mode: stdinPromptMode ?? 'qaiq-stdio',
                        });
                    }
                    if (promptTempDir) {
                        ctx.promptTempDirs.set(task.id, promptTempDir);
                    }
                    const commandTask = ctx.tasks.get(task.id) ?? task;
                    // Codex is decided by the harness adapter the command speaks, not by the id: harness instances carry other ids.
                    const harnessKind = QAAP_HARNESS_ADAPTER_REGISTRY.forApprovalProtocol(command, agentId).agentId;
                    const isCodexHarness = harnessKind === 'codex';
                    // A turn with attachments: harnesses that confine file tools to the workspace get the owner's attachment
                    // directory as one extra directory (flag right after the binary). The OS keeps it read-only: the directory
                    // is backend-owned and the agent uid only holds r-x / r-- on it.
                    const withAttachmentDir = request.attachmentReadDirectory
                        ? insertQaapAttachmentReadDirArgs(command, harnessKind, request.attachmentReadDirectory, quoteShellArg)
                        : command;
                    const next: QaapAgentTask = {
                        ...commandTask,
                        // Codex reads the turn's images natively (`--image`); every harness also has their path lines in the prompt.
                        command: appendQaapAgentPluginArgs(insertQaapCodexImageArgs(withAttachmentDir, isCodexHarness, request.imagePaths, quoteShellArg), pluginTurn),
                        agentId,
                        ...(request.userQuery?.trim() ? { userRequest: request.userQuery.trim().slice(0, USER_REQUEST_MAX_CHARS) } : {}),
                        ...(toolPlan ? { agentToolPlan: toolPlan } : commandTask.agentToolPlan ? { agentToolPlan: undefined } : {}),
                        ...(request.attachmentPromptLines?.length ? { attachmentPromptLines: request.attachmentPromptLines } : {}),
                        ...(request.attachmentReadDirectory ? { attachmentReadDirectory: request.attachmentReadDirectory } : {}),
                        // Resolved here, not by the caller: only now is the concrete backend known (an
                        // unpinned dispatch falls through to the runner's own default agent).
                        ...(task.readOnlyWorkspace
                            ? { readOnlyEnforcement: isCodexHarness && command.includes(QAAP_READONLY_GATED_CODEX_FLAGS) ? 'gate' : ctx.noteReadOnlyEnforcement(task.id, agentId) }
                            : {}),
                        ...(agentModel ? { agentModel, qaiqModel: agentModel } : {}),
                        // From here on the flag means "the gate will show this turn's questions": an
                        // attended turn on a harness or policy without the stdio channel loses it.
                        interactiveQuestions: agentQuestions === true ? true : undefined,
                    };
                    ctx.tasks.set(task.id, next);
                    void ctx.persist();
                    await ctx.spawnProcess(next);
                    return;
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    fs.mkdirSync(path.dirname(ctx.logPath(task.id)), { recursive: true });
                    fs.writeFileSync(ctx.logPath(task.id), `${message}\n`, 'utf8');
                    if (error instanceof QaapAgentSignInRequiredError) {
                        // Refused before spawn for a sign-in: another model of the same agent cannot fix it either.
                        const current = ctx.tasks.get(task.id);
                        if (current) {
                            ctx.tasks.set(task.id, { ...current, preflightFailure: 'sign_in_required' });
                        }
                    }
                    if (error instanceof QaapQaiqProviderKeyMissingError) {
                        // Refused before spawn for a missing key: no other model of this agent can fix it.
                        const current = ctx.tasks.get(task.id);
                        if (current) {
                            ctx.tasks.set(task.id, { ...current, preflightFailure: 'provider_key_missing' });
                        }
                    }
                    ctx.finishTask(task.id, 'failed', 1);
                    return;
                }
            }
            progress.stage = 'spawn';
            await ctx.spawnProcess(task);
        } finally {
            if (!prestartedPrep.adopted) {
                prestartedPrep.aborted = true;
                prestartedSpawnPrepByTask.delete(task.id);
                ctx.releaseTaskSandbox?.(task.id);
            }
        }
}

export async function spawnProcessExtracted(ctx: QaapAgentTaskRunnerContext, task: QaapAgentTask): Promise<void> {
        console.warn(formatTaskStartLog('spawn', task.id)); // [qaap-task-start] every process start (create, drain, retry, resume)
        fs.mkdirSync(path.dirname(ctx.logPath(task.id)), { recursive: true });
        const logStream = fs.createWriteStream(ctx.logPath(task.id), { flags: 'w' });
        // The task log is best effort: a log folder removed under a running task (cleanup, disk full) must not
        // surface as an uncaught stream error that takes the backend down.
        logStream.on('error', error => {
            console.warn(`[qaap-task-log] task=${task.id} log write failed: ${error instanceof Error ? error.message : String(error)}`);
        });
        const stdinPromptEntry = ctx.stdinPrompts.get(task.id);
        const stdinPrompt = typeof stdinPromptEntry === 'string'
            ? { text: stdinPromptEntry, mode: 'qaiq-stdio' }
            : stdinPromptEntry;
        // Harnesses gated through an HTTP extension (Pi) ask over the gate, not over stdin: a piped stdin
        // makes Pi block waiting for input, so they keep a closed stdin even under request-approval.
        // What the harness is and how it reaches the gate is decided by its adapter, not by comparing ids here.
        const harnessAdapter = QAAP_HARNESS_ADAPTER_REGISTRY.get(ctx.resolveTaskAgentId(task));
        const requestedAdapter = QAAP_HARNESS_ADAPTER_REGISTRY.get(task.agentId);
        const stdinApprovals = offersStdinApprovals(task.autoApprove, harnessAdapter.gateWiring, stdinPrompt?.mode);
        // A stdin prompt needs piped stdio too, but piping the prompt does not make the CLI answer y/n prompts.
        const stdinInteractive = stdinApprovals || stdinPrompt !== undefined;
        const agentModel = resolveTaskAgentModel(task);
        // A shared Theia backend must never rewrite one global CLI settings file while another
        // tenant is spawning. Hosted workers own their HOME; until the worker itself applies a
        // model override inside that HOME, skip the unsafe host-side mutation.
        const restoreAntigravitySettings = !isQaapHostedEnvironment()
            && agentModel?.modelId?.trim()
            && isAntigravityCliCommand(task.command)
            ? applyAntigravityModelSetting(agentModel.modelId)?.restore
            : undefined;
        const finishAntigravitySettings = (): void => {
            restoreAntigravitySettings?.();
        };
        let firstStepMetrics: QaapAgentFirstStepMetrics | undefined;
        const measureTools = process.env.QAAP_AGENT_TOOL_METRICS === '1';
        let child: ChildProcess;
        let childEnv: NodeJS.ProcessEnv | undefined;
        let codexGateOverlay: QaapCodexGateOverlay | undefined;
        let codexSourceHome: string | undefined;
        let codexLaunchBin: string | undefined;
        let spawnCommand = task.command;
        let delegation: QaapDelegationWiring | undefined;
        let previewCliStaged = false;
        let terminalCliStaged = false;
        // The `qaaq-secret` CLI staged as the fallback for a turn without the MCP `secret` toolset (its prompt gets the CLI guidance).
        let secretCliFallbackStaged = false;
        // ACP delegation (`acp-stdio`): the 0600 file the bridge reads its session/new MCP servers from.
        let acpMcpServersFile: string | undefined;
        // ACP mode of this harness (per-harness flag): the turn runs through the ACP bridge, which prints Claude stream-json.
        const acpFlavor = resolveQaapAcpFlavor(ctx.resolveTaskAgentId(task));
        try {
            const prestarted = takePrestartedSpawnPrep(task.id);
            ctx.enforceAgentIsolationPolicy();
            const isolationAndSandbox = prestarted
                ? prestarted.promise
                : prepareIsolationAndSandbox(ctx, task, { skipPolicyCheck: true });
            // The user's own MCP servers (5 s connect budget each) do not depend on the sandbox or
            // child env, so connect them in parallel with isolation and cold sandbox startup.
            const userMcpPromise = ctx.prepareUserMcpTurn && ctx.tasks.get(task.id)?.state === 'running'
                ? (async (): Promise<void> => {
                    ctx.recordTaskLatencyMark(task.id, 'user_mcp_start');
                    try {
                        await ctx.prepareUserMcpTurn!(task);
                    } finally {
                        ctx.recordTaskLatencyMark(task.id, 'user_mcp_end');
                    }
                })()
                : undefined;
            if (userMcpPromise) {
                const [envOutcome] = await Promise.allSettled([isolationAndSandbox, userMcpPromise]);
                if (envOutcome.status === 'rejected') {
                    throw envOutcome.reason;
                }
            } else {
                await isolationAndSandbox;
            }
            // Bail out before recording a command start for a task Stop already settled.
            if (ctx.tasks.get(task.id)?.state !== 'running') {
                throw new QaapAgentSpawnSkippedError();
            }
            ctx.recordTaskLatencyMark(task.id, 'spawn_start');
            ctx.observability?.recordAgentCommandStarted(task, 'agent-cli');
            childEnv = ctx.buildChildEnv(task);
            // Settings → Harness binary path / configuration folder (desktop app only; empty elsewhere).
            // Applied before the Codex gate overlay, which copies the sign-in from CODEX_HOME.
            const launchPlan = resolveQaapHarnessLaunchPlan(
                task.harnessInstanceId ?? ctx.resolveTaskAgentId(task),
                lazyPreferenceReader(() => ctx.preferenceReaderForOwner(task.ownerLogin)),
            );
            if (launchPlan.envNames?.length && ctx.harnessEnvSecrets) {
                // Values stay in the spawn env only: never in the command line, a log or the task record.
                const harnessKey = task.harnessInstanceId ?? ctx.resolveTaskAgentId(task);
                // A keychain waiting for the person throws here: the turn fails below, it never starts without these values.
                applyQaapHarnessUserEnv(childEnv, await ctx.harnessEnvSecrets.resolve(harnessKey, launchPlan.envNames));
                // Stop may have landed while the keychain was waiting.
                if (ctx.tasks.get(task.id)?.state !== 'running') {
                    throw new QaapAgentSpawnSkippedError();
                }
            }
            if (ctx.userEnvVars) {
                // Settings → Environment variables (owner + project of this task). After the harness variables, so a
                // runner- or harness-owned value wins; the Tool Gate, Codex overlay and config folder write after.
                await ctx.userEnvVars.applyTo(childEnv, task.ownerLogin, task.cwd);
                if (ctx.tasks.get(task.id)?.state !== 'running') {
                    throw new QaapAgentSpawnSkippedError();
                }
            }
            if (launchPlan.homeEnvVar && launchPlan.homeDir) {
                childEnv[launchPlan.homeEnvVar] = launchPlan.homeDir;
            }
            if (launchPlan.binaryPath) {
                const harnessId = ctx.resolveTaskAgentId(task);
                spawnCommand = applyQaapHarnessBinaryOverride(
                    task.command,
                    ctx.detectedAgents.get(harnessId)?.bin ?? harnessId,
                    launchPlan.binaryPath,
                    quoteShellArg,
                );
            }
            if (harnessAdapter.gateWiring === 'opencode-plugin') {
                // Prove once per OpenCode version that the gate plugin loads and sees tool calls. Without the
                // proof the plugin is not wired and OpenCode's own `ask` rules keep refusing gated tools.
                const probe = await QAAP_OPENCODE_GATE_PROBE.ensure(resolveQaapToolGateOpencodePluginPath(), childEnv, 'opencode', ctx.resolveAgentSpawnIdentity(task.cwd));
                if (!probe.ok) {
                    logStream.write(`\n[qaap] OpenCode tool gate unavailable: ${probe.reason} Gated actions (edits, shell, network) are refused for this run.\n`);
                }
            }
            // Only the harness process gets gate credentials: issuing a token revokes the previous one.
            ctx.applyToolGateEnv(childEnv, task, { acpBridge: acpFlavor !== undefined });
            // Delegation / preview MCP (flag-gated): a separate token and a per-task server name.
            // User MCP tools were already snapshotted in parallel with sandbox startup above.
            delegation = ctx.applyAgentDelegationEnv?.(childEnv, task);
            if (delegation && (measureTools || delegation.toolPlan)) {
                // On-demand tools: what the shim lists in full versus what the turn is granted (for before/after measurements).
                const granted = delegation.toolsets ?? ['delegate'];
                const listed = (delegation.hotToolsets ?? granted).join(',') || '-';
                console.info(`[qaap-tools] task=${task.id} access=${delegation.toolPlan?.access ?? 'all'} granted=${granted.join(',')} listed=${listed}`);
            }
            let delegationPlacement: QaapDelegationPlacement | undefined;
            // Why the turn lost its Qaap MCP server below, for the one-line notice of a turn that had user MCP tools.
            const hadUserMcpTools = delegation?.toolsets?.includes('user') === true;
            let delegationDropReason = 'unknown';
            if (delegation) {
                // A re-spawn of the same task (retry, resume) starts from clean delegation directories.
                releaseQaapDelegationMcpConfigFile(task.id);
                const identity = ctx.resolveAgentSpawnIdentity(task.cwd);
                const owner = typeof identity?.uid === 'number' ? { uid: identity.uid, ...(identity.gid !== undefined ? { gid: identity.gid } : {}) } : undefined;
                try {
                    // In a task sandbox the shim and the credential file go below its shared root (same path inside).
                    delegationPlacement = resolveQaapDelegationPlacement(task.id, ctx.agentSandboxFor?.(task.cwd), owner);
                } catch (error) {
                    console.warn(`[qaap-delegation] the turn runs without delegation: ${error instanceof Error ? error.message : String(error)}`);
                    delegation = undefined;
                    delegationDropReason = 'placement-failed';
                    delete childEnv[QAAP_AGENT_DELEGATION_URL_ENV];
                    delete childEnv[QAAP_AGENT_DELEGATION_TOKEN_ENV];
                    releaseQaapDelegationMcpConfigFile(task.id);
                }
                if (delegation?.transport === 'claude-mcp-config' && delegationPlacement) {
                    // The config (with the token) goes to a private 0600 file; only its path is on the command line.
                    const file = writeQaapDelegationMcpConfigFile(task.id, buildQaapDelegationMcpConfig(delegationPlacement.options, delegation), owner, 'mcp.json', delegationPlacement.baseDir);
                    spawnCommand = appendQaapDelegationLaunchArgs(
                        spawnCommand,
                        file,
                        quoteShellArg,
                        buildQaapAgentMcpGuidance(delegation.toolsets, delegation.userMcpGuidance, delegation.externalMcpServers, delegation.toolPlan),
                    );
                } else if (delegation?.transport === 'opencode-config' && delegationPlacement) {
                    // Delegation and preview only next to the armed gate plugin: without it OpenCode's own rules refuse the tools
                    // anyway. A turn that carries ONLY the user's MCP tools does not need it: their endpoint makes the one approval
                    // decision itself, so a failed plugin probe must not take them away.
                    // Without the plugin, a turn that also carries delegation or preview keeps only the user's tools.
                    const opencodeToolsets = qaapOpencodeToolsetsForGatePlugin(delegation.toolsets, opencodeGatePluginSeeded(childEnv));
                    if (opencodeToolsets === undefined) {
                        delegation = undefined;
                        delegationDropReason = 'opencode-gate-plugin-not-loaded';
                    } else {
                        if (opencodeToolsets !== 'all') {
                            delegation = { ...delegation, toolsets: opencodeToolsets };
                        }
                        if (!applyQaapOpencodeDelegation(childEnv, task.id, delegation, owner, writeQaapDelegationTokenFile, delegationPlacement)) {
                            // The token goes to a private 0600 file; the inline config (inherited by OpenCode's bash and MCP servers) holds only its path.
                            delegation = undefined;
                            delegationDropReason = 'opencode-token-file-failed';
                        }
                    }
                } else if (delegation?.transport === 'acp-stdio' && delegationPlacement) {
                    // ACP harness through the bridge: the shim goes in session/new; the token in its own 0600 file, and the
                    // server list (paths only) in another, whose path is the bridge's --mcp-servers argument.
                    try {
                        const tokenFile = writeQaapDelegationTokenFile(task.id, delegation.token, owner, delegationPlacement.baseDir);
                        acpMcpServersFile = writeQaapDelegationMcpConfigFile(
                            task.id, buildQaapAcpDelegationMcpServers(delegationPlacement.options, delegation, tokenFile), owner, 'acp-mcp.json', delegationPlacement.baseDir,
                        );
                    } catch (error) {
                        console.warn(`[qaap-delegation] the turn runs without delegation: ${error instanceof Error ? error.message : String(error)}`);
                        delegation = undefined;
                        delegationDropReason = 'acp-config-failed';
                        acpMcpServersFile = undefined;
                    }
                } else if (delegation?.transport === 'pi-extension' && delegationPlacement) {
                    // Only with Pi's gate extension in the command: a Pi turn without it runs ungated and gets no delegation.
                    // In a task sandbox the config and the extension go below its shared root, like the shim.
                    const piCommand = harnessAdapter.gateWiring === 'pi-extension' && spawnCommand.includes(' -e ') && childEnv.QAAP_GATE_TOKEN
                        ? applyQaapPiDelegation(childEnv, spawnCommand, task.id, delegation, owner, quoteShellArg, writeQaapDelegationMcpConfigFile, delegationPlacement)
                        : undefined;
                    if (piCommand) {
                        spawnCommand = piCommand;
                    } else {
                        delegation = undefined;
                        delegationDropReason = 'pi-gate-extension-missing';
                    }
                } else if (delegation?.transport === 'copilot-mcp-config' && delegationPlacement) {
                    const copilotCommand = applyQaapCopilotPreviewMcp(spawnCommand, task.id, delegation, owner, quoteShellArg, delegationPlacement);
                    if (copilotCommand) {
                        spawnCommand = copilotCommand;
                    } else {
                        delegation = undefined;
                        delegationDropReason = 'copilot-config-failed';
                    }
                } else if (delegation?.transport === 'grok-config' && delegationPlacement) {
                    if (!applyQaapGrokPreviewMcp(childEnv, task.id, delegation, owner, delegationPlacement)) {
                        delegation = undefined;
                        delegationDropReason = 'grok-config-failed';
                    }
                } else if (delegation?.transport === 'cursor-plugin-dir' && delegationPlacement) {
                    const cursorCommand = applyQaapCursorPreviewMcp(spawnCommand, task.id, delegation, owner, quoteShellArg, delegationPlacement);
                    if (cursorCommand) {
                        spawnCommand = cursorCommand;
                    } else {
                        delegation = undefined;
                        delegationDropReason = 'cursor-config-failed';
                    }
                } else if (delegation?.transport === 'antigravity-mcp-config' && delegationPlacement) {
                    const isGeminiBin = /\bgemini\b/.test(spawnCommand) && !/\bagy\b/.test(spawnCommand);
                    let wired = isGeminiBin
                        ? applyQaapGeminiPreviewMcp(childEnv, task.id, delegation, owner, delegationPlacement)
                        : (!isQaapHostedEnvironment() && applyQaapAgyPreviewMcp(childEnv, task.id, delegation, owner, delegationPlacement));
                    if (wired && !isGeminiBin) {
                        // Headless agy auto-denies MCP tools without an allow rule: allow this task's preview tools.
                        const agyPermissions = resolveQaapAgyPreviewPermissions(spawnCommand, task.id, delegation, owner, quoteShellArg, delegationPlacement);
                        if (!agyPermissions.applied) {
                            console.debug(`[qaap-preview] agy settings overlay skipped for task ${task.id}: ${agyPermissions.reason}`);
                        }
                        // Whether the turn's preview tools are allowed in headless agy (the prompt is never logged).
                        ctx.observability?.record('agent.preview.wiring', {
                            taskId: task.id,
                            agentId: 'antigravity',
                            mcpServerName: delegation.mcpServerName,
                            settingsOverlay: agyPermissions.applied,
                            ...(agyPermissions.reason ? { settingsOverlaySkipped: agyPermissions.reason } : {}),
                        });
                        if (agyPermissions.command) {
                            spawnCommand = agyPermissions.command;
                        } else {
                            wired = false;
                        }
                    }
                    if (!wired) {
                        delegation = undefined;
                        delegationDropReason = 'antigravity-config-failed';
                    }
                }
            }
            if (hadUserMcpTools && !delegation) {
                ctx.noteUserMcpSkipped?.(task.id, delegationDropReason);
            }
            if (!delegation) {
                const previewCli = ctx.applyAgentPreviewCliEnv?.(childEnv, task, { fallback: true });
                if (previewCli) {
                    releaseQaapDelegationMcpConfigFile(task.id);
                    const identity = ctx.resolveAgentSpawnIdentity(task.cwd);
                    const owner = typeof identity?.uid === 'number' ? { uid: identity.uid, ...(identity.gid !== undefined ? { gid: identity.gid } : {}) } : undefined;
                    previewCliStaged = applyQaapPreviewCli(childEnv, task.id, previewCli, owner, ctx.agentSandboxFor?.(task.cwd)) !== undefined;
                }
            }
            // Stage the `qaaq-terminal` CLI fallback whenever this turn did not receive the `terminal` MCP toolset
            // (non-MCP harnesses, hosted non-ACP Antigravity, or fallback after MCP config drop).
            const stageTerminalCliFallback = (): void => {
                if (terminalCliStaged || delegation?.toolsets?.includes('terminal')) {
                    return;
                }
                const terminalCli = ctx.applyAgentTerminalCliEnv?.(childEnv!, task, { fallback: true });
                if (terminalCli) {
                    const identity = ctx.resolveAgentSpawnIdentity(task.cwd);
                    const owner = typeof identity?.uid === 'number' ? { uid: identity.uid, ...(identity.gid !== undefined ? { gid: identity.gid } : {}) } : undefined;
                    terminalCliStaged = applyQaapTerminalCli(childEnv!, task.id, terminalCli, owner, ctx.agentSandboxFor?.(task.cwd)) !== undefined;
                }
            };
            stageTerminalCliFallback();
            // Stage the sealed `qaaq-git` CLI after delegation/preview placement so cleanup tracks all dirs under task.id.
            const gitCli = ctx.applyAgentGitCliEnv?.(childEnv, task);
            if (gitCli) {
                const identity = ctx.resolveAgentSpawnIdentity(task.cwd);
                const owner = typeof identity?.uid === 'number' ? { uid: identity.uid, ...(identity.gid !== undefined ? { gid: identity.gid } : {}) } : undefined;
                applyQaapGitCli(childEnv, task.id, gitCli, owner, ctx.agentSandboxFor?.(task.cwd));
            }
            // Stage the `qaaq-bg` background-job CLI (host or sandbox sharedRoot; tracked under task.id for cleanup like qaaq-git).
            const bgCli = ctx.applyAgentBgCliEnv?.(childEnv, task);
            if (bgCli) {
                const identity = ctx.resolveAgentSpawnIdentity(task.cwd);
                const owner = typeof identity?.uid === 'number' ? { uid: identity.uid, ...(identity.gid !== undefined ? { gid: identity.gid } : {}) } : undefined;
                applyQaapBgCli(childEnv, task.id, bgCli, owner, ctx.agentSandboxFor?.(task.cwd));
            }
            // Stage the `qaaq-secret` CLI for turns granted `request_secret` over MCP (its refs are consumed through it).
            // Turns whose MCP transport did not carry `secret` (non-MCP harnesses, dropped MCP config) get it as the
            // request fallback instead: only then its token may park requests, and the prompt says how to use it.
            const secretMcpGranted = delegation?.toolsets?.includes('secret') === true;
            const secretCliFallbackWanted = !secretMcpGranted && ctx.wantsAgentSecretCli?.(task) === true;
            if (secretMcpGranted || secretCliFallbackWanted) {
                const secretCli = ctx.applyAgentSecretCliEnv?.(childEnv, task, { canRequest: secretCliFallbackWanted });
                if (secretCli) {
                    const identity = ctx.resolveAgentSpawnIdentity(task.cwd);
                    const owner = typeof identity?.uid === 'number' ? { uid: identity.uid, ...(identity.gid !== undefined ? { gid: identity.gid } : {}) } : undefined;
                    const staged = applyQaapSecretCli(childEnv, task.id, secretCli, owner, ctx.agentSandboxFor?.(task.cwd)) !== undefined;
                    secretCliFallbackStaged = staged && secretCliFallbackWanted;
                }
            }
            // Fails closed before any Codex process: no token while the gate is wired means no gate for its tool calls.
            assertCodexGateTokenIssued({
                agentId: ctx.resolveTaskAgentId(task),
                gateWired: ctx.toolGateWired(),
                gateToken: childEnv.QAAP_GATE_TOKEN,
            });
            codexLaunchBin = launchPlan.binaryPath;
            if (harnessAdapter.gateWiring === 'codex-hook') {
                codexSourceHome = resolveCodexAgentHome(childEnv);
            }
            if (childEnv.QAAP_GATE_TOKEN && harnessAdapter.gateWiring === 'codex-hook') {
                // Fails closed: if the overlay cannot be built or Codex does not trust its hook, nothing runs.
                ctx.recordTaskLatencyMark(task.id, 'codex_overlay_start');
                codexGateOverlay = await DEFAULT_QAAP_CODEX_GATE_OVERLAY_BUILDER.create({
                    taskId: task.id,
                    cwd: task.cwd,
                    folderTrusted: ctx.isProjectFolderTrusted(task.ownerLogin, task.cwd),
                    sourceCodexHome: codexSourceHome ?? resolveCodexAgentHome(childEnv),
                    // A harness instance's trust check runs its own Codex binary (undefined keeps the PATH `codex`).
                    codexBin: launchPlan.binaryPath,
                    askTtlSec: Number(childEnv.QAAP_GATE_ASK_TTL_SEC) || 0,
                    agentIdentity: ctx.resolveAgentSpawnIdentity(task.cwd),
                    // In a task sandbox Codex has its own /tmp: the overlay must sit where it sees the same path.
                    overlayRoot: resolveCodexGateOverlayRoot(ctx.agentSandboxFor?.(task.cwd)),
                    // Seatbelt cannot nest: under the desktop task sandbox Codex's own sandbox-exec would fail every shell call.
                    ownSandboxOff: ctx.runsInTaskSandbox?.() === true || QaapDesktopTaskSandbox.shared.appliesTo(task.cwd),
                    ...(delegation?.transport === 'codex-config'
                        ? {
                            delegationMcp: {
                                ...(delegationPlacement?.options ?? currentQaapDelegationMcpConfigOptions()),
                                serverName: delegation.mcpServerName,
                                instructions: buildQaapAgentMcpGuidance(delegation.toolsets, delegation.userMcpGuidance, delegation.externalMcpServers, delegation.toolPlan),
                                ...(delegation.toolsets ? { toolsets: delegation.toolsets } : {}),
                                ...(delegation.toolsets && delegation.hotToolsets ? { hotToolsets: delegation.hotToolsets } : {}),
                                ...(delegation.externalMcpServers?.length ? { externalMcpServers: delegation.externalMcpServers } : {}),
                            },
                        }
                        : {}),
                }, childEnv);
                ctx.recordTaskLatencyMark(task.id, 'codex_overlay_end');
                childEnv.CODEX_HOME = codexGateOverlay.codexHome;
                if (codexGateOverlay.delegationSkipped) {
                    // The owner's shell policy could not be merged safely: no delegation this turn, and the token
                    // must not sit in Codex's environment (its shell tool would inherit it).
                    if (delegation?.toolsets?.includes('user')) {
                        ctx.noteUserMcpSkipped?.(task.id, 'codex-shell-policy-not-mergeable');
                    }
                    delegation = undefined;
                    delete childEnv[QAAP_AGENT_DELEGATION_URL_ENV];
                    delete childEnv[QAAP_AGENT_DELEGATION_TOKEN_ENV];
                    stageTerminalCliFallback();
                }
                if (ctx.runsInTaskSandbox?.() === true) {
                    console.info('[qaap-codex] task sandbox container: Codex own sandbox off (container isolates)');
                }
            }
            if (acpFlavor) {
                // After the gate and delegation env: the bridge passes them to the agent as its flavor needs.
                // Staged after the delegation placement, which releases the task's sandbox directories first.
                const identity = ctx.resolveAgentSpawnIdentity(task.cwd);
                spawnCommand = resolveQaapAcpSpawnCommand({
                    flavor: acpFlavor,
                    taskId: task.id,
                    command: task.command,
                    autoApprove: task.autoApprove,
                    readOnlyWorkspace: task.readOnlyWorkspace,
                    attended: task.startedByPerson === true || task.secretAttendedViaParentTaskId !== undefined,
                    sandbox: ctx.agentSandboxFor?.(task.cwd),
                    ...(typeof identity?.uid === 'number' ? { owner: { uid: identity.uid, ...(identity.gid !== undefined ? { gid: identity.gid } : {}) } } : {}),
                    ...(launchPlan.binaryPath ? { agentBin: launchPlan.binaryPath } : {}),
                    env: childEnv,
                    quoteShellArg,
                    // Design 3.8: no ACP agent outside a task sandbox in a hosted deployment.
                    requireSandbox: isQaapHostedEnvironment(),
                    ...(acpMcpServersFile ? { mcpServersFile: acpMcpServersFile } : {}),
                });
            }
            if (requestedAdapter.spawnQuirks.removesStaleSnapshotLocks) {
                // A run killed mid-snapshot leaves index.lock in the tenant's persistent data dir,
                // and every later OpenCode run then fails to create its snapshot lock.
                await removeStaleOpencodeSnapshotLocks(childEnv.XDG_DATA_HOME);
            }
            // Every await above (cwd ownership, sandbox, OpenCode probe, lock cleanup, Codex overlay)
            // is a window in which Stop can land. A task Stop already settled must not get a child.
            if (ctx.tasks.get(task.id)?.state !== 'running') {
                throw new QaapAgentSpawnSkippedError();
            }
            if (QaapDesktopTaskSandbox.shared.appliesTo(task.cwd)) {
                // macOS desktop, own worktree: the harness and everything it runs may only write inside the worktree.
                // Fails closed: when sandbox-exec is missing or rejects the profile, the task fails before any spawn.
                spawnCommand = await QaapDesktopTaskSandbox.shared.wrapCommand(spawnCommand, task.cwd, childEnv, quoteShellArg);
                logStream.write(`[qaap] Task sandbox on: writes outside ${task.cwd} fail with "Operation not permitted" (QAAP_DESKTOP_TASK_SANDBOX).\n`);
                if (ctx.tasks.get(task.id)?.state !== 'running') {
                    throw new QaapAgentSpawnSkippedError();
                }
            }
            // Pipes stay attached (no unref()), so logging and stdio approvals are unaffected.
            if (measureTools) {
                firstStepMetrics = new QaapAgentFirstStepMetrics(Date.now(), sample =>
                    console.info(`[qaap-tools] task=${task.id} ${JSON.stringify(sample)}`));
            }
            child = ctx.spawnAgentCommand(spawnCommand, {
                cwd: task.cwd,
                env: childEnv,
                stdio: stdinInteractive ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
                // On Windows, cmd.exe can keep a detached child waiting after its stdin is closed.
                // Plain Codex stdin prompts therefore need a non-detached shell process.
                // POSIX: the agent leads its own process group, so a Stop signals the whole tree with kill(-pid).
                detached: globalThis.process.platform === 'win32' ? (stdinPrompt?.mode === 'plain' ? false : undefined) : true,
            });
            ctx.recordTaskLatencyMark(task.id, 'spawn_end');
        } catch (error) {
            finishAntigravitySettings();
            codexGateOverlay?.dispose();
            ctx.stdinPrompts.delete(task.id);
            removeAgentPromptTempDirHelper(ctx.promptTempDirs.get(task.id));
            releaseQaapDelegationMcpConfigFile(task.id);
            releaseQaapAgentPluginStages(task.id);
            ctx.promptTempDirs.delete(task.id);
            // A step that failed after Stop settled the task (e.g. the sandbox start aborted) is a
            // skipped spawn too: finishing it as `failed` would overwrite `cancelled`.
            if (error instanceof QaapAgentSpawnSkippedError || ctx.tasks.get(task.id)?.state !== 'running') {
                // Stop already settled this task as cancelled: release what the spawn path took, keep that state.
                ctx.releaseTaskSandbox?.(task.id);
                logStream.end('Stopped before the agent started.\n');
                console.warn(`[qaap-stop] spawn-skipped task=${task.id} state=${ctx.tasks.get(task.id)?.state ?? 'missing'}`);
                return;
            }
            // The stack is the only backend record of a spawn that never produced an agent process.
            console.error(`[qaap-start] task=${task.id} failed to start: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
            logStream.end(`Failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
            ctx.finishTask(task.id, 'failed', undefined);
            return;
        }
        ctx.processes.set(task.id, child);
        if (stdinApprovals) {
            ctx.stdinInteractiveTasks.add(task.id);
        }
        if (stdinPrompt !== undefined) {
            ctx.stdinPrompts.delete(task.id);
            const terminalPromptText = terminalCliStaged ? replaceAgentTerminalToolsPromptBlockWithCli(stdinPrompt.text) : stdinPrompt.text;
            const promptText = withAgentSecretCliPromptBlock(terminalPromptText, secretCliFallbackStaged);
            try {
                if (stdinPrompt.mode === 'plain') {
                    // Codex reads the complete instruction from stdin when its prompt argument is `-`.
                    child.stdin?.end(promptText);
                } else {
                    ctx.qaiqStdioTasks.add(task.id);
                    // stream-json input: the prompt travels over stdin, which stays open
                    // for control_responses until the end-of-turn `result` message.
                    child.stdin?.write(buildQaiqStdioPromptLine(promptText));
                }
            } catch (error) {
                logStream.write(`\n[qaap] failed to write prompt to agent stdin: ${error instanceof Error ? error.message : String(error)}\n`);
            }
        }
        let changeScopeWatch: NodeJS.Timeout | undefined;
        const clearChangeScopeWatch = (): void => {
            if (changeScopeWatch) {
                clearInterval(changeScopeWatch);
                changeScopeWatch = undefined;
            }
        };
        const changedFilesLimit = resolveAgentTaskChangedFilesLimit(process.env);
        // Without a baseline, pre-existing dirty files would count against the cap.
        if (changedFilesLimit !== undefined && task.worktreeBaselinePaths !== undefined) {
            changeScopeWatch = setInterval(() => {
                if (ctx.tasks.get(task.id)?.state !== 'running') {
                    clearChangeScopeWatch();
                    return;
                }
                if (enforceAgentTaskChangeScopeLimitExtracted(ctx, task.id, task.cwd, task.worktreeBaselinePaths, child, changedFilesLimit)) {
                    clearChangeScopeWatch();
                }
            }, CHANGE_SCOPE_WATCH_INTERVAL_MS);
            changeScopeWatch.unref?.();
        }
        let idleTimer: NodeJS.Timeout | undefined;
        const clearIdleTimer = (): void => {
            if (idleTimer) {
                clearTimeout(idleTimer);
                idleTimer = undefined;
            }
        };
        const bumpIdleTimer = (): void => {
            clearIdleTimer();
            idleTimer = setTimeout(() => {
                if (expireIdleAgentTask(ctx, task.id, child, logStream) === 'waiting-for-user') {
                    bumpIdleTimer();
                }
            }, IDLE_TASK_TIMEOUT_MS);
        };
        bumpIdleTimer();
        let stdioLineBuffer = '';
        // AskUserQuestion calls shown to the user in this turn (QAAP_AGENT_QUESTION_MAX_PER_TURN caps them).
        let agentQuestionsAsked = 0;
        // PreToolUse hooks hold a control request while they run; "no decision" re-feeds the line.
        const preToolUseHookGate = createQaiqPreToolUseHookGate(ctx, task, logStream, line => {
            stdioLineBuffer = `${line}\n${stdioLineBuffer}`;
            scanStdioApprovalChunk('');
        });
        // Read lazily (first control request) and once per run: the reader hits the per-tenant settings file.
        let autoApproveReadOnlyShell: boolean | undefined;
        // The agent shell keeps its cwd between calls; after any cd the classifier's cwd is stale.
        let shellCwdMayHaveMoved = false;
        const readAutoApproveReadOnlyShell = (): boolean => {
            if (shellCwdMayHaveMoved) {
                return false;
            }
            if (autoApproveReadOnlyShell === undefined) {
                try {
                    autoApproveReadOnlyShell = resolveAutoApproveReadOnlyShellPreference(
                        ctx.preferenceReaderForOwner(task.ownerLogin)(QAAP_AUTO_APPROVE_READONLY_SHELL_PREF),
                    );
                } catch {
                    autoApproveReadOnlyShell = resolveAutoApproveReadOnlyShellPreference(undefined);
                }
            }
            return autoApproveReadOnlyShell;
        };
        // A task in its own git worktree may not write outside it (see QaapTaskWorktreeContainment).
        const containWorkspace = QaapTaskWorktreeContainment.shared.isIsolatedWorktree(task.cwd) ? task.cwd : undefined;
        const scanStdioApprovalChunk = (chunk: unknown): void => {
            stdioLineBuffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
            let newline: number;
            while ((newline = stdioLineBuffer.indexOf('\n')) >= 0) {
                const line = stdioLineBuffer.slice(0, newline);
                stdioLineBuffer = stdioLineBuffer.slice(newline + 1);
                const event = parseQaiqStdioEvent(line);
                if (!event) {
                    continue;
                }
                if (event.type === 'control-request') {
                    if (preToolUseHookGate.screen(event.request, line)) {
                        continue;
                    }
                    if (event.request.toolName === QAAP_AGENT_QUESTION_TOOL_NAME) {
                        // Never through the generic gate: an Allow there would run the tool with no answers.
                        const queued = queueAgentQuestionRequest(ctx, task.id, event.request, agentQuestionsAsked, logStream);
                        if (queued) {
                            agentQuestionsAsked++;
                        }
                        continue;
                    }
                    const previewToolsMode = (delegation?.toolsets?.includes('preview')
                        || delegation?.toolsets?.includes('preview-dive')
                        || delegation?.toolsets?.includes('preview-server'))
                        ? 'mcp' as const
                        : (previewCliStaged ? 'cli' as const : undefined);
                    const gateOutcome = (ctx.toolGate ?? DEFAULT_QAAP_TOOL_GATE_SERVICE).evaluateQaiqControlRequest({
                        command: task.command,
                        autoApprove: task.autoApprove,
                        request: event.request,
                        cwd: task.cwd,
                        ...(previewToolsMode ? { previewTools: previewToolsMode } : {}),
                        options: {
                            autoApproveReadOnlyShell: readAutoApproveReadOnlyShell(),
                            allowSubagentTools: harnessAdapter.spawnQuirks.allowsSubagentTools,
                            ...(delegation ? { delegationServer: delegation.mcpServerName } : {}),
                            ...(delegation?.toolsets?.includes('user') ? { userMcpTools: true } : {}),
                            cwd: task.cwd,
                            checkGitExecConfig: () => ctx.checkGitExecConfig(task.cwd),
                            checkPathsInsideCwd: paths => ctx.checkShellPathsInsideCwd(task.cwd, paths),
                        },
                        reservedPort: () => ctx.reservedDevPreviewPort?.(task),
                        ...(containWorkspace ? { containWorkspace } : {}),
                    });
                    const autoAction = gateOutcome.action;
                    if (gateOutcome.readOnlyBlockedReason) {
                        logStream.write(`\n[qaap] read-only shell command needs approval: ${gateOutcome.readOnlyBlockedReason}.\n`);
                    }
                    const command = typeof event.request.toolInput?.command === 'string'
                        ? event.request.toolInput.command
                        : undefined;
                    if (!shellCwdMayHaveMoved && commandMayChangeShellCwd(command)) {
                        shellCwdMayHaveMoved = true;
                    }
                    ctx.observability?.recordAgentToolCommand({
                        taskId: task.id,
                        tenantLogin: task.ownerLogin,
                        agentId: task.agentId,
                        requestId: event.request.requestId,
                        toolUseId: event.request.toolUseId,
                        toolName: event.request.toolName,
                        command,
                        decision: gateOutcome.observabilityDecision,
                        ...(gateOutcome.reason ? { autoApprovalReason: gateOutcome.reason } : {}),
                    });
                    if (autoAction !== 'queue') {
                        const reservedPort = gateOutcome.reservedPort;
                        const devServerDenial = gateOutcome.devServerDenial;
                        const destructiveDenial = gateOutcome.destructiveDenial;
                        const denyMessage = gateOutcome.denyMessage;
                        if (gateOutcome.reason === 'read-only-shell') {
                            logStream.write(`\n[qaap] auto-approved: read-only shell command (${gateOutcome.detail ?? 'read-only'}).\n`);
                        } else if (devServerDenial) {
                            logStream.write('\n[qaap] auto-denied long-lived dev-server shell command; Qaap manages dev servers via the preview bootstrap.\n');
                        } else if (destructiveDenial) {
                            logStream.write('\n[qaap] auto-denied destructive shell command; the agent must propose it for explicit user approval.\n');
                        }
                        const writeControlResponse = (message: string | undefined): void => {
                            try {
                                child.stdin?.write(buildQaiqControlResponseLine(
                                    event.request,
                                    autoAction === 'allow' ? 'approve' : 'reject',
                                    message ? { denyMessage: message } : {},
                                ));
                            } catch {
                                // stdin already closed — the turn is over anyway.
                            }
                        };
                        if (devServerDenial && reservedPort !== undefined) {
                            // The denial states the live preview's measured health, so it is answered once the probe settles.
                            void probeReservedDevPreviewStatus(reservedPort).then(previewStatus => {
                                writeControlResponse(findQaiqDevServerGuardDenial(event.request, {
                                    reservedPort, previewStatus, ...(previewToolsMode ? { previewTools: previewToolsMode } : {}),
                                }) ?? devServerDenial);
                            });
                            continue;
                        }
                        writeControlResponse(denyMessage);
                        continue;
                    }
                    const pending = ctx.pendingQaiqControlRequests.get(task.id) ?? [];
                    enqueueApproval(pending, event.request);
                    ctx.pendingQaiqControlRequests.set(task.id, pending);
                    // "Request approval" runs wait indefinitely; auto-approve runs get a
                    // grace window so an unattended turn still finishes.
                    if (gateOutcome.scheduleQueueTimeout) {
                        ctx.scheduleQueuedApprovalTimeout(task.id, event.request, logStream);
                    }
                } else if (event.type === 'control-cancel') {
                    preToolUseHookGate.cancel(event.requestId);
                    const pending = ctx.pendingQaiqControlRequests.get(task.id);
                    const index = pending?.findIndex(entry => entry.requestId === event.requestId) ?? -1;
                    if (pending && index >= 0) {
                        pending.splice(index, 1);
                    }
                    ctx.clearQueuedApprovalTimer(task.id, event.requestId);
                } else if (event.type === 'result') {
                    // End of turn — close stdin so the headless CLI exits.
                    try {
                        child.stdin?.end();
                    } catch {
                        // Already closed — nothing to do.
                    }
                }
            }
        };
        // Pi exits 0 after a provider error; its JSON stream is the only place the failure shows.
        const piProviderErrorWatcher = requestedAdapter.spawnQuirks.watchesProviderErrors ? createPiProviderErrorWatcher() : undefined;
        // Claude Code may take long to exit after its final `result` (telemetry / update checks behind
        // the egress allowlist) while the answer is already complete: end it after a short grace.
        // The ACP bridge ends its stream with a Claude `result` line too (and exits right after it).
        const finalResultWatcher = requestedAdapter.spawnQuirks.emitsStreamJsonFinalResult || qaapAcpFlavorPrintsStreamJson(acpFlavor)
            ? new QaapAgentFinalResultWatcher()
            : undefined;
        const codexUsageWatcher = !acpFlavor && harnessAdapter.agentId === 'codex'
            ? new QaapAgentFinalResultWatcher('codex')
            : undefined;
        // OpenCode (`opencode run --format json`) emits `step_finish` with `reason: "stop"` when done,
        // but can linger with open LSP/MCP handles. End it after a quiet grace unless another step starts.
        const opencodeFinalStepWatcher = !finalResultWatcher && requestedAdapter.spawnQuirks.watchesFatalStderr && !acpFlavor
            ? new QaapOpencodeFinalStepWatcher()
            : undefined;
        // OpenCode prints its server-side model error (`UnknownError`) and exits 0: only its output shows the failure.
        // One watcher per stream, so a partial stdout line is never joined with stderr.
        const opencodeStdoutErrorWatcher = requestedAdapter.spawnQuirks.watchesFatalStderr && !acpFlavor
            ? createOpencodeSessionErrorWatcher()
            : undefined;
        const opencodeStderrErrorWatcher = opencodeStdoutErrorWatcher ? createOpencodeSessionErrorWatcher() : undefined;
        let exitAfterResultTimer: ReturnType<typeof setTimeout> | undefined;
        let endedAfterResult: QaapAgentFinalResult | undefined;
        // Claude Code with `--prompt-suggestions` predicts the next prompt AFTER its `result` (4–11 s, one more model
        // call) and only exits once it is sent. The turn settles at the result, as it would without the flag; the
        // process is then only read for that one line, for at most QAAP_PROMPT_SUGGESTION_WAIT_MS.
        const promptSuggestionWatcher = finalResultWatcher && commandRequestsQaapPromptSuggestions(task.command)
            ? new QaapPromptSuggestionWatcher()
            : undefined;
        const codexThreadIdWatcher = shouldWatchCodexPromptSuggestion(
            task,
            harnessAdapter.gateWiring === 'codex-hook' ? 'codex' : harnessAdapter.agentId,
            process.env,
        )
            ? new QaapCodexThreadIdWatcher()
            : undefined;
        let settledBeforeExit = false;
        let promptSuggestionWaitTimer: ReturnType<typeof setTimeout> | undefined;
        const readPromptSuggestion = (chunkText: string): void => {
            const suggestion = promptSuggestionWatcher?.push(chunkText);
            if (suggestion !== undefined) {
                ctx.onDidReceivePromptSuggestionEmitter?.fire({ taskId: task.id, text: suggestion });
                // Suggestion delivered: bound any lingering post-result exit to the short grace window.
                if (settledBeforeExit && promptSuggestionWaitTimer) {
                    clearTimeout(promptSuggestionWaitTimer);
                    promptSuggestionWaitTimer = setTimeout(() => {
                        if (child.exitCode === null && child.signalCode === null) {
                            ctx.killAgentProcessTree(child);
                        }
                    }, QAAP_AGENT_EXIT_AFTER_RESULT_GRACE_MS);
                    promptSuggestionWaitTimer.unref?.();
                }
            }
        };
        // agy without a usable session waits 60 s for a pasted code: stop it on its first sign-in wait line.
        const agySignInWatcher = harnessAdapter.spawnQuirks.watchesSignInWait ? createAgySignInWaitWatcher() : undefined;
        const stopOnAgySignInWait = (chunk: unknown): void => {
            if (!agySignInWatcher?.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))
                || ctx.tasks.get(task.id)?.state !== 'running') {
                return;
            }
            logStream.write('\n[qaap] Antigravity is waiting for a sign-in; stopping the run. Sign in to Antigravity and retry.\n');
            clearIdleTimer();
            ctx.killAgentProcessTree(child);
        };
        // A free OpenCode model whose API never answers prints nothing and retries for 9–12 min: cut it early so
        // the fallback chain moves to the next free model (see QAAP_OPENCODE_SILENT_START_TIMEOUT_MS). Through the ACP
        // bridge too (prod runs OpenCode that way): its init line and heartbeats are not model output.
        const silentStartTimeoutMs = opencodeSilentStartCutApplies(task.agentId, agentModel?.modelId, acpFlavor)
            ? resolveOpencodeSilentStartTimeoutMs(childEnv ?? process.env)
            : undefined;
        const opencodeSilentStartWatch = silentStartTimeoutMs !== undefined
            ? startOpencodeSilentStartWatch({
                timeoutMs: silentStartTimeoutMs,
                viaAcp: !!acpFlavor,
                isRunning: () => ctx.tasks.get(task.id)?.state === 'running',
                isWaitingForUser: () => !!ctx.pendingQaiqControlRequests.get(task.id)?.length,
                onSilent: () => {
                    // Settle only once the line is flushed, and only if the run is still live: a Stop that landed
                    // meanwhile stays `cancelled`. `failed` (not `interrupted`) is what qualifies for the fallback.
                    logStream.write(formatOpencodeSilentStartLogLine(silentStartTimeoutMs), () => {
                        if (ctx.tasks.get(task.id)?.state !== 'running') {
                            return;
                        }
                        clearIdleTimer();
                        ctx.killAgentProcessTree(child);
                        ctx.finishTask(task.id, 'failed', 1);
                    });
                },
            })
            : undefined;
        // The same free model can also go quiet in the middle of a turn, after it already answered: cut that too once
        // nothing comes for QAAP_OPENCODE_MID_TURN_STALL_MS and no command is running, so the next free model takes over
        // instead of the turn sitting until the runner's no-output timer pauses it.
        const midTurnStallMs = silentStartTimeoutMs !== undefined
            ? resolveOpencodeMidTurnStallMs(childEnv ?? process.env)
            : undefined;
        const opencodeMidTurnStallWatch = midTurnStallMs !== undefined && child.pid !== undefined
            ? startOpencodeMidTurnStallWatch({
                timeoutMs: midTurnStallMs,
                isRunning: () => ctx.tasks.get(task.id)?.state === 'running',
                isWaitingForUser: () => !!ctx.pendingQaiqControlRequests.get(task.id)?.length,
                runsCommand: async silentForSeconds => {
                    const processes = await listProcesses();
                    return processes && child.pid !== undefined ? agentProcessRunsCommand(child.pid, processes, silentForSeconds) : undefined;
                },
                onStalled: () => {
                    // Same line and settle as the silent-start cut: the fallback reads it as "the free model did not answer".
                    logStream.write(formatOpencodeSilentStartLogLine(midTurnStallMs), () => {
                        if (ctx.tasks.get(task.id)?.state !== 'running') {
                            return;
                        }
                        clearIdleTimer();
                        ctx.killAgentProcessTree(child);
                        ctx.finishTask(task.id, 'failed', 1);
                    });
                },
            })
            : undefined;
        // Every harness but OpenCode (which keeps its watchers below): a sign-in, quota or model error that the CLI prints
        // while it keeps running ends the turn at once, instead of after the CLI's own exit or the idle timeout.
        const agentFatalStreamErrorWatchers = requestedAdapter.spawnQuirks.watchesFatalStderr
            ? undefined
            : { stdout: createAgentFatalStreamErrorWatcher('stdout'), stderr: createAgentFatalStreamErrorWatcher('stderr') };
        let agentFatalStreamErrorStopped = false;
        const stopOnAgentFatalStreamError = (error: QaapAgentFatalStreamError): void => {
            if (agentFatalStreamErrorStopped || ctx.tasks.get(task.id)?.state !== 'running') {
                return;
            }
            agentFatalStreamErrorStopped = true;
            logStream.write(`\n[qaap] The agent reported: ${error.message}\n`);
            clearIdleTimer();
            ctx.killAgentProcessTree(child);
        };
        child.stdout?.on('data', chunk => {
            const chunkText = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
            if (settledBeforeExit) {
                // The turn is over and its log closed: only the prompt suggestion is still read.
                readPromptSuggestion(chunkText);
                return;
            }
            firstStepMetrics?.push(chunkText, Date.now());
            codexUsageWatcher?.push(chunkText);
            opencodeSilentStartWatch?.pushStdout(chunkText);
            opencodeMidTurnStallWatch?.pushStdout(chunkText);
            if (finalResultWatcher && !exitAfterResultTimer) {
                const finalResult = finalResultWatcher.push(chunkText);
                if (finalResult) {
                    exitAfterResultTimer = setTimeout(() => {
                        if (ctx.processes.get(task.id) !== child || child.exitCode !== null || child.signalCode !== null) {
                            return;
                        }
                        console.warn(`[qaap-agent-tasks] ${task.id}: ${task.agentId} still running ${QAAP_AGENT_EXIT_AFTER_RESULT_GRACE_MS}ms after its final result; ending it`);
                        endedAfterResult = finalResult;
                        ctx.killAgentProcessTree(child);
                    }, QAAP_AGENT_EXIT_AFTER_RESULT_GRACE_MS);
                    exitAfterResultTimer.unref?.();
                }
            } else if (opencodeFinalStepWatcher) {
                const stepEvent = opencodeFinalStepWatcher.push(chunkText);
                if (stepEvent?.kind === 'activity') {
                    clearTimeout(exitAfterResultTimer);
                    exitAfterResultTimer = undefined;
                } else if (stepEvent?.kind === 'final') {
                    clearTimeout(exitAfterResultTimer);
                    exitAfterResultTimer = setTimeout(() => {
                        if (ctx.processes.get(task.id) !== child || child.exitCode !== null || child.signalCode !== null) {
                            return;
                        }
                        console.warn(`[qaap-agent-tasks] ${task.id}: ${task.agentId} still running ${QAAP_OPENCODE_EXIT_AFTER_STOP_GRACE_MS}ms after step_finish(stop); ending it`);
                        endedAfterResult = stepEvent.result;
                        ctx.killAgentProcessTree(child);
                    }, QAAP_OPENCODE_EXIT_AFTER_STOP_GRACE_MS);
                    exitAfterResultTimer.unref?.();
                }
            }
            if (isAgentProgressChunk(chunk)) {
                bumpIdleTimer();
            }
            ctx.recordTaskLatencyMark(task.id, 'first_stdout_chunk');
            logStream.write(chunk);
            ctx.fireOutput(task.id, chunk);
            piProviderErrorWatcher?.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
            opencodeStdoutErrorWatcher?.push(chunkText);
            const fatalStdoutError = agentFatalStreamErrorWatchers?.stdout.push(chunkText);
            if (fatalStdoutError) {
                stopOnAgentFatalStreamError(fatalStdoutError);
            }
            if (ctx.qaiqStdioTasks.has(task.id)) {
                scanStdioApprovalChunk(chunk);
            }
            stopOnAgySignInWait(chunk);
            if (promptSuggestionWatcher) {
                readPromptSuggestion(chunkText);
                const finalResult = finalResultWatcher?.result;
                if (finalResult && !finalResult.isError && !settledBeforeExit
                    && ctx.processes.get(task.id) === child && ctx.tasks.get(task.id)?.state === 'running') {
                    settleBeforeExit(finalResult);
                }
            }
            codexThreadIdWatcher?.push(chunkText);
        });
        // OpenCode keeps running after a quota error and prints nothing on stdout: stop the run here
        // so the task settles `failed` with the provider reason in its log, not after the idle timeout.
        const opencodeFatalWatcher = requestedAdapter.spawnQuirks.watchesFatalStderr
            ? createOpencodeFatalStderrWatcher()
            : undefined;
        child.stderr?.on('data', chunk => {
            if (settledBeforeExit) {
                return;
            }
            bumpIdleTimer();
            ctx.recordTaskLatencyMark(task.id, 'first_stdout_chunk');
            logStream.write(chunk);
            ctx.fireOutput(task.id, chunk);
            stopOnAgySignInWait(chunk);
            opencodeStderrErrorWatcher?.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
            const fatalError = opencodeFatalWatcher?.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
            if (fatalError !== undefined && ctx.tasks.get(task.id)?.state === 'running') {
                logStream.write(`\n[qaap] OpenCode reported: ${fatalError}\n`);
                clearIdleTimer();
                ctx.killAgentProcessTree(child);
            }
            const fatalStderrError = agentFatalStreamErrorWatchers?.stderr.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
            if (fatalStderrError) {
                stopOnAgentFatalStreamError(fatalStderrError);
            }
        });
        // The gate plugin reports in at startup (`/arm`). The inline `ask` baseline keeps every gated tool
        // refused until then, so a plugin that never arms cannot let anything through: fail the task loudly.
        if (childEnv && opencodeGatePluginSeeded(childEnv)) {
            const stopArmWatch = startOpencodeArmWatch({
                isArmed: () => ctx.isToolGateArmed(task.id),
                isRunning: () => ctx.tasks.get(task.id)?.state === 'running',
                timeoutMs: resolveOpencodeArmTimeoutMs(childEnv),
                onTimeout: () => {
                    logStream.write('\n[qaap] OpenCode tool gate plugin did not start; cancelling the run (nothing was allowed without the gate).\n', () => {
                        if (ctx.tasks.get(task.id)?.state !== 'running') {
                            return;
                        }
                        clearIdleTimer();
                        ctx.killAgentProcessTree(child);
                        ctx.finishTask(task.id, 'failed', 1);
                    });
                },
            });
            child.once('exit', stopArmWatch);
        }
        child.on('error', error => {
            logStream.write(`\n[qaap] process error: ${error.message}\n`);
        });
        child.once('exit', () => {
            ctx.recordTaskLatencyMark(task.id, 'process_exit');
            logCancelExitExtracted(ctx, task.id);
            reapAgentProcessGroupOnExitExtracted(ctx, task.id, child);
            // The slot of a stopped task is held until the process is really gone.
            releaseStoppingTaskSlotOnExitExtracted(ctx, task.id);
        });
        /**
         * Settles the turn at its final result while the CLI is still sending the prompt suggestion: the same settle as
         * a process ended by Qaap after a complete result, then the process is only read (and ended at the latest after
         * QAAP_PROMPT_SUGGESTION_WAIT_MS). It runs no tool any more, so nothing it does belongs to the turn.
         */
        const settleBeforeExit = (finalResult: QaapAgentFinalResult): void => {
            settledBeforeExit = true;
            endedAfterResult = finalResult;
            clearTimeout(exitAfterResultTimer);
            exitAfterResultTimer = undefined;
            const waitMs = promptSuggestionWatcher?.suggestion !== undefined
                ? QAAP_AGENT_EXIT_AFTER_RESULT_GRACE_MS
                : QAAP_PROMPT_SUGGESTION_WAIT_MS;
            promptSuggestionWaitTimer = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) {
                    ctx.killAgentProcessTree(child);
                }
            }, waitMs);
            promptSuggestionWaitTimer.unref?.();
            settleProcessClose(null);
        };
        child.on('close', exitCode => {
            clearTimeout(promptSuggestionWaitTimer);
            if (settledBeforeExit) {
                return;
            }
            settleProcessClose(exitCode);
        });
        const settleProcessClose = (exitCode: number | null): void => {
            clearTimeout(exitAfterResultTimer);
            opencodeSilentStartWatch?.stop();
            opencodeMidTurnStallWatch?.stop();
            // Conversation settlement copies task usage to the verdict. Other harnesses retain the delegation gate.
            const recordUsage = codexUsageWatcher || acpFlavor === 'opencode' || isQaapAgentDelegationEnabled(process.env);
            const turnUsage = recordUsage
                ? codexUsageWatcher?.result?.usage ?? finalResultWatcher?.result?.usage ?? opencodeFinalStepWatcher?.result?.usage
                : undefined;
            const usageTask = ctx.tasks.get(task.id);
            if (turnUsage && usageTask?.state === 'running') {
                ctx.tasks.set(task.id, { ...usageTask, usage: turnUsage });
                void ctx.persist();
            }
            // Ended by Qaap after a complete result: settle on the result, whatever the process then exited with. A CLI
            // that handles the SIGTERM Qaap sent exits 143 (or is SIGKILLed), and that is not a failed turn.
            const code = endedAfterResult ? (endedAfterResult.isError ? 1 : 0) : exitCode;
            clearChangeScopeWatch();
            clearIdleTimer();
            finishAntigravitySettings();
            codexGateOverlay?.dispose();
            logStream.end();
            ctx.processes.delete(task.id);
            ctx.deletedTaskIds.delete(task.id);
            ctx.stdinInteractiveTasks.delete(task.id);
            ctx.stdinPrompts.delete(task.id);
            removeAgentPromptTempDirHelper(ctx.promptTempDirs.get(task.id));
            ctx.promptTempDirs.delete(task.id);
            ctx.pendingQaiqControlRequests.delete(task.id);
            ctx.clearQueuedApprovalTimers(task.id);
            ctx.qaiqStdioTasks.delete(task.id);
            // A SIGTERM-killed task is already marked 'cancelled' by cancel().
            if (ctx.tasks.get(task.id)?.state !== 'running') {
                return;
            }
            if (ctx.tasks.get(task.id)?.scopeLimitExceededFiles?.length) {
                ctx.finishTask(task.id, 'completed_with_warnings', code ?? undefined);
                return;
            }
            // A Pi provider error is a failed turn even though the process exited 0.
            const piProviderError = piProviderErrorWatcher?.finalError();
            // Likewise OpenCode's server-side model error: the task settles `failed`, so the fallback chain can move on.
            const opencodeServerError = opencodeStdoutErrorWatcher?.finalError() ?? opencodeStderrErrorWatcher?.finalError();
            const turnFailed = code !== 0 || piProviderError !== undefined || opencodeServerError !== undefined;
            const settledExitCode = code === 0 && turnFailed ? 1 : code ?? undefined;
            if (isPiProviderSignInRefusal(piProviderError)) {
                // The provider refused Pi's own sign-in (or key): every model of Pi runs on it, so no
                // fallback model is tried, and the settle locks Pi until the owner signs in again.
                const refused = ctx.tasks.get(task.id);
                if (refused?.state === 'running') {
                    ctx.tasks.set(task.id, { ...refused, providerKeyVerdict: 'key_rejected' });
                }
            }
            // After a successful attended Codex turn (and after `codexGateOverlay.dispose()` harvested
            // the rollout into `codexSourceHome`), sample a predicted next prompt via `codex app-server`
            // without delaying turn settlement or mutating the thread.
            if (!turnFailed && codexThreadIdWatcher?.threadId && childEnv && ctx.onDidReceivePromptSuggestionEmitter) {
                const sampleEnv = buildCodexPromptSuggestionEnv(childEnv, codexSourceHome);
                const identity = ctx.resolveAgentSpawnIdentity(task.cwd);
                const poolKey = `${task.ownerLogin ?? ''}:${identity?.uid ?? ''}:${identity?.gid ?? ''}`;
                void sampleCodexPromptSuggestion({
                    cwd: task.cwd,
                    threadId: codexThreadIdWatcher.threadId,
                    env: sampleEnv,
                    codexBin: codexLaunchBin,
                    pool: QaapCodexAppServerPool.shared,
                    poolKey,
                    spawnAppServer: (command, options) => ctx.spawnAgentCommand(command, options),
                    killProcessTree: proc => ctx.killAgentProcessTree(proc),
                }).then(suggestion => {
                    if (suggestion !== undefined) {
                        ctx.onDidReceivePromptSuggestionEmitter?.fire({ taskId: task.id, text: suggestion });
                    }
                });
            }
            if (!turnFailed && QAAP_AGENT_VERIFY_ENABLED && !isConversationalTurnTask(ctx.tasks.get(task.id) ?? task)) {
                void ctx.finishSuccessfulTaskAfterVerification(task, code ?? undefined);
                return;
            }
            if (turnFailed && childEnv && canProbeProviderKey(childEnv, agentModel?.vendor, agentModel?.modelId)) {
                // QAIQ blames "the selected model" for any OpenRouter 4xx: ask OpenRouter about the
                // BYOK key before settling, so the failure names the key instead of the model. A
                // global cap keeps a stuck stream or probe from leaving the task `running`.
                let capTimer: ReturnType<typeof setTimeout> | undefined;
                void Promise.race([
                    explainProviderKeyFailure(ctx, task.id, logStream, childEnv, agentModel),
                    new Promise<void>(resolve => {
                        capTimer = setTimeout(resolve, PROVIDER_KEY_EXPLAIN_TIMEOUT_MS);
                    }),
                ])
                    .finally(() => {
                        clearTimeout(capTimer);
                        if (ctx.tasks.get(task.id)?.state === 'running') {
                            ctx.finishTask(task.id, 'failed', settledExitCode);
                        }
                    });
                return;
            }
            ctx.finishTask(task.id, turnFailed ? 'failed' : 'completed', settledExitCode);
        };
}

/** Upper bound on waiting for the log flush plus the provider preflight before settling. */
const PROVIDER_KEY_EXPLAIN_TIMEOUT_MS = 10_000;

async function explainProviderKeyFailure(
    ctx: QaapAgentTaskRunnerContext,
    taskId: string,
    logStream: fs.WriteStream,
    env: NodeJS.ProcessEnv,
    agentModel: { readonly vendor?: string; readonly modelId?: string } | undefined,
): Promise<void> {
    try {
        if (logStream.errored || logStream.destroyed) {
            return;
        }
        if (!logStream.writableFinished) {
            await new Promise<void>(resolve => {
                logStream.once('finish', resolve);
                logStream.once('error', () => resolve());
            });
        }
        const logPath = ctx.logPath(taskId);
        const log = await fs.promises.readFile(logPath, 'utf8');
        const preflight = await runProviderKeyPreflight({ log, env, vendor: agentModel?.vendor, modelId: agentModel?.modelId });
        if (preflight) {
            const current = ctx.tasks.get(taskId);
            if (current?.state !== 'running') {
                return;
            }
            // Recorded on the task so a rejected key or missing credits never triggers a silent
            // fallback-model retry: every model of this agent runs on the same key.
            ctx.tasks.set(taskId, { ...current, providerKeyVerdict: preflight.verdict });
            await fs.promises.appendFile(logPath, `\n${preflight.note}\n`, 'utf8');
            ctx.fireOutput(taskId, `\n${preflight.note}\n`);
        }
    } catch {
        /* best effort: the run already failed; keep its own reason */
    }
}

export function maxConcurrentVerificationPassesExtracted(ctx: QaapAgentTaskRunnerContext): number {
        const raw = process.env.QAAP_AGENT_VERIFY_MAX_CONCURRENT?.trim();
        const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
        return Number.isFinite(parsed) && parsed > 0 ? parsed : ctx.maxConcurrentAgents();
}

export function acquireVerificationPassExtracted(ctx: QaapAgentTaskRunnerContext): Promise<void> {
        if (ctx.activeVerificationPasses < ctx.maxConcurrentVerificationPasses()) {
            ctx.activeVerificationPasses++;
            return Promise.resolve();
        }
        return new Promise(resolve => {
            ctx.verificationPassWaiters.push(resolve);
        });
}
