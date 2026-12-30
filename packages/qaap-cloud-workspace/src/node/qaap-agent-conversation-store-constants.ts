// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// Constants, types, and error class for the agent conversation store.
// Extracted from qaap-agent-conversation-store.ts.

import * as os from 'os';
import * as path from 'path';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import type { QaapConversationCheckpoint } from '../common/qaap-agent-conversation';

// ─── Store paths ─────────────────────────────────────────────────────────────

export const STORE_DIR = path.join(os.homedir(), '.qaap', 'agent-conversations');
export const STREAMING_PERSIST_DEBOUNCE_MS = 500;
export const INDEX_PATH = path.join(STORE_DIR, 'index.json');
export const VISUAL_EVIDENCE_DIR = path.join(STORE_DIR, 'visual-evidence');

/** Hard cap of stored PNGs per conversation — bounds disk use across multi-step flows and retries. */
export const VISUAL_EVIDENCE_MAX_FILES_PER_CONVERSATION = 40;

/** Recorded tours are short (seconds), but webm still dwarfs PNGs — cap them separately. */
export const VISUAL_EVIDENCE_MAX_VIDEO_BYTES = 25 * 1024 * 1024;

// ─── Concurrency ─────────────────────────────────────────────────────────────

/**
 * How many peer runs may stream at once inside a single conversation when the user explicitly
 * chooses delivery mode `'parallel'`. Further requests stay in the conversation's pending queue.
 * Override with `QAAP_MAX_PARALLEL_VARIANTS`.
 */
export const QAAP_MAX_PARALLEL_VARIANTS_PER_CONVERSATION = (() => {
    const parsed = Number.parseInt(process.env.QAAP_MAX_PARALLEL_VARIANTS?.trim() ?? '', 10);
    return Number.isFinite(parsed) && parsed >= 1 ? parsed : 3;
})();

/**
 * Legacy alias kept for backward compatibility. It applies to explicit in-session parallel
 * peer runs, not to queued messages (which are unbounded).
 * @deprecated Use {@link QAAP_MAX_PARALLEL_VARIANTS_PER_CONVERSATION}.
 */
export const MAX_CONCURRENT_CONVERSATION_RUNS = QAAP_MAX_PARALLEL_VARIANTS_PER_CONVERSATION;

/** Wire code for {@link QaapMaxConcurrentRunsError} — the client falls back to queueing on it. */
export const QAAP_MAX_CONCURRENT_RUNS_CODE = 'max-concurrent-runs';

/**
 * Raised when a conversation already holds {@link QAAP_MAX_PARALLEL_VARIANTS_PER_CONVERSATION}
 * live parallel peer runs. Typed (not a bare Error) so the endpoint can answer 429 + code and
 * the composer can queue the message instead of surfacing it as a failed send.
 */
export class QaapMaxConcurrentRunsError extends Error {
    readonly code = QAAP_MAX_CONCURRENT_RUNS_CODE;
}

// ─── Queue / batching ─────────────────────────────────────────────────────────

/**
 * Maximum number of queued user messages to batch into a single agent turn when draining the
 * pending queue. Batching saves tokens (one LLM call instead of N) but too many messages in one
 * turn can overwhelm the context window. Override with `QAAP_MAX_BATCH_SIZE`.
 */
export const QAAP_MAX_BATCH_SIZE = (() => {
    const parsed = Number.parseInt(process.env.QAAP_MAX_BATCH_SIZE?.trim() ?? '', 10);
    return Number.isFinite(parsed) && parsed >= 1 ? parsed : 5;
})();

/**
 * Default coalescing window. Long enough to merge a double-send or two follow-ups typed in quick
 * succession into one turn, short enough that a queued message does not sit idle for seconds
 * before the agent starts. Nothing in the specs needs more: they read the constant itself, and the
 * drain re-checks the conversation status before dispatching, so a short window cannot start a
 * turn over one that is still running.
 */
export const QAAP_COALESCE_WINDOW_DEFAULT_MS = 300;

/** Parses `QAAP_COALESCE_WINDOW_MS`: non-negative integers are honoured, anything else falls back to the default. */
export function parseQaapCoalesceWindowMs(raw: string | undefined): number {
    const parsed = Number.parseInt(raw?.trim() ?? '', 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : QAAP_COALESCE_WINDOW_DEFAULT_MS;
}

/**
 * Coalescing window in milliseconds: after an agent finishes its turn, wait this long before
 * draining the pending queue, in case more messages arrive. Override with
 * `QAAP_COALESCE_WINDOW_MS`.
 */
export const QAAP_COALESCE_WINDOW_MS = parseQaapCoalesceWindowMs(process.env.QAAP_COALESCE_WINDOW_MS);

// ─── Watchdog ────────────────────────────────────────────────────────────────

/** How often the turn watchdog scans for conversations stuck 'streaming' past the max duration. */
export const TURN_WATCHDOG_SWEEP_MS = 60 * 1000;

// ─── Feature flags ───────────────────────────────────────────────────────────

/**
 * Strict mode. Set `QAAP_AGENT_AUTO_CONTINUE=0` (or `false`/`off`) to stop the backend from
 * auto-re-prompting the agent to "keep going" after a turn — the agent then does only what the
 * user asked and stops. Default on (preserves the auto-continue / scaffold-to-preview behavior).
 */
/**
 * A failed visual check offers a repair as a proposal the user accepts. `QAAP_VISUAL_REPAIR_AUTO=1`
 * restores the automatic repair turn for unattended runs (benchmarks, CI scripts) that have no UI.
 */
export function isVisualRepairAutoStartEnabled(): boolean {
    return /^(1|true|on)$/i.test(process.env.QAAP_VISUAL_REPAIR_AUTO?.trim() ?? '');
}
export const QAAP_AGENT_AUTO_CONTINUE_ENABLED = !/^(0|false|off)$/i.test(process.env.QAAP_AGENT_AUTO_CONTINUE?.trim() ?? '');

/**
 * Auto-resume a turn that a backend restart (OOM-kill / redeploy) interrupted, instead of only
 * marking it failed with a manual "Retry to continue". Default ON; set QAAP_AUTO_RESUME_TURNS to
 * 0/false/off to disable during an incident without a redeploy.
 */
export const QAAP_AUTO_RESUME_TURNS_ENABLED = !/^(0|false|off)$/i.test(process.env.QAAP_AUTO_RESUME_TURNS?.trim() ?? '');

/**
 * Max auto-resumes per human-authored turn across ALL restarts. 2 lets a turn survive a redeploy
 * that lands while it is already resuming from an earlier one, and still bounds the worst case (a
 * turn whose own work is what OOMs the container) to two extra restart cycles before it degrades
 * to the manual retry. Override with QAAP_MAX_RESTART_RESUMES.
 */
export const MAX_RESTART_RESUMES = (() => {
    const parsed = Number.parseInt(process.env.QAAP_MAX_RESTART_RESUMES?.trim() ?? '', 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 2;
})();

/**
 * Hard ceiling on agent re-spawns triggered by ALL loops (auto-continue + model-fallback) for a
 * single user message. Each loop has its own smaller cap, but without a shared budget they multiply
 * (2 auto-continues × N fallback models), so one turn could fan out into many CLI invocations. 4
 * bounds the worst case while leaving room for a couple of continues plus one or two fallbacks.
 */
export const MAX_LOOP_SPAWNS_PER_USER_MESSAGE = 4;

/** A real render failure may re-enter the same agent twice before the conversation fails closed. */
export const MAX_VISUAL_REPAIR_ATTEMPTS = 2;

// ─── Internal types ──────────────────────────────────────────────────────────

export interface PostUserMessageInternalOptions {
    /**
     * The text was written by a model (a delegated child's prompt, a follow-up carrying child reports): its
     * `@agent` mentions are neutralized and never pick the turn's agent.
     */
    readonly noMentionRouting?: boolean;
    /** See {@link QaapAgentMessage.delegatedFollowUp}. */
    readonly delegatedFollowUp?: boolean;
    /**
     * Suppress `@agent` mention routing when resolving the turn's harness without mutating the literal
     * user text (preserves scoped npm packages like `@angular/core`, emails, and source literals).
     */
    readonly ignoreMentionRouting?: boolean;
    /** Keeps every backend-generated continuation charged to the original human turn. */
    readonly autoContinueRootMessageId?: string;
    /** Correlates a browser optimistic row with the persisted user message. */
    readonly clientMessageId?: string;
    /** Set by the client mirror of a queued follow-up: never starts a turn on a stopped conversation. */
    readonly queueOnly?: boolean;
    /** The authenticated user sent this turn and can answer agent questions mid-turn. */
    readonly interactiveQuestions?: boolean;
    readonly pluginIds?: readonly string[];
    /** Attachments of this message, already resolved and owner-checked against the attachment store. */
    readonly attachments?: readonly import('@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract').QaapAgentAttachmentRef[];
    /** Durable visual repair identity; all three fields are written before its task id is sealed. */
    readonly visualRepair?: {
        readonly rootUserMessageId: string;
        readonly attempt: number;
        readonly sourceAgentMessageId: string;
    };
    /**
     * IDs of original pending messages that were batched into this single user message when
     * draining the queue. Preserved on the persisted {@link QaapAgentMessage.batchedFromMessageIds}
     * for traceability.
     */
    readonly batchedFromMessageIds?: ReadonlyArray<string>;
    /** Client correlation IDs of the pending messages batched into this single user message. */
    readonly batchedFromClientMessageIds?: ReadonlyArray<string>;
    /** Set by the goal loop runner: the loop iteration this backend-generated turn is. */
    readonly goalLoopIteration?: number;
    /** Set by the pull request watch: this turn was woken by GitHub, not typed by the user. */
    readonly pullRequestWake?: { readonly mode: 'watch' | 'autofix'; readonly attempt?: number };
    /** Set by Retry: which attempt of the same request this turn is (2 = first retry). */
    readonly retryAttempt?: number;
    /**
     * Side chat background for this user message (see {@link QaapAgentMessage.contextPreamble}). Set by the create of
     * a side chat, and copied by Retry so the retried turn reads the same background.
     */
    readonly contextPreamble?: string;
    /**
     * Writes into the worktree after the pre-turn checkpoint is recorded and before the agent spawns,
     * inside the same serialized git section (so the snapshot excludes and the post checkpoint includes
     * what it writes). Unlike the plain checkpoint gate it waits without a budget, and a failure (or a
     * checkpoint that could not be recorded) cancels the turn instead of running the agent. It must not
     * call `runSerializedGit` itself. Used by the task plan's integration turn.
     */
    readonly prepareWorkspace?: (cwd: string, preTurn: QaapConversationCheckpoint) => Promise<void>;
}

/** How an agent turn settled, as reported to the goal loop runner. */
export type QaapGoalLoopTurnOutcome = 'success' | 'failed' | 'cancelled' | 'blocked';

/** Reported by `applyTaskOutcome` once a turn is terminally settled (never for a fallback retry). */
export interface QaapGoalLoopTurnSettlement {
    readonly conversationId: string;
    readonly userMessageId: string;
    readonly task: QaapAgentTask;
    readonly outcome: QaapGoalLoopTurnOutcome;
    /** Failure reason (`failed`) or the agent's question (`blocked`). */
    readonly detail?: string;
}

/** Registered by the goal loop runner; the store calls it without awaiting. */
export interface QaapGoalLoopStoreHooks {
    onTurnSettled(settlement: QaapGoalLoopTurnSettlement): void;
}

/** Immutable routing/provenance for one task-backed turn inside a multi-run conversation. */
export interface QaapConversationTaskRef {
    readonly conversationId: string;
    readonly userMessageId: string;
    readonly turnAgentId: string;
    agentMessageId?: string;
    /** Epoch ms when the first visible assistant/tool output was emitted for this turn. */
    firstAssistantOutputAt?: number;
    /** Commit the turn starts from; in a task sandbox set just before its agent may start. */
    startSha?: string;
    /**
     * Set while the task log streams a post-agent phase (verification command, independent reviewer): its output is
     * not the turn's reply, so the live transcript skips it the way {@link agentVisibleLog} does at settle.
     */
    inPostAgentPhase?: boolean;
}

// ─── Git helpers ─────────────────────────────────────────────────────────────

export function parseGitNumstat(output: string): { added: number; removed: number; paths: string[] } {
    let added = 0;
    let removed = 0;
    const paths: string[] = [];
    for (const line of output.split('\n')) {
        const parts = line.trim().split('\t');
        if (parts.length >= 2) {
            const a = parseInt(parts[0], 10);
            const r = parseInt(parts[1], 10);
            if (!isNaN(a)) { added += a; }
            if (!isNaN(r)) { removed += r; }
            if (parts.length >= 3 && parts[2]) { paths.push(parts.slice(2).join('\t')); }
        }
    }
    return { added, removed, paths };
}
