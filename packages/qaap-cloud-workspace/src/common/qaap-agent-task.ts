// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapTurnLatencyMark } from '@theia/qaap-shared-core/lib/common/qaap-agent-stream-metrics';
import type { QaapAgentEffortLevel } from '@theia/qaap-shared-core/lib/common/qaap-agent-effort';
import type { QaapAgentReadOnlyEnforcement } from './qaap-agent-readonly-workspace';
import type { QaapAgentFailureKind } from '@theia/qaap-shared-core/lib/common/qaap-agent-failure-message';
import type { QaapAgentClosingReport } from './qaap-agent-closing-report';
import type { QaapTurnUsage } from './qaap-turn-usage';
import type { QaapAgentToolPlan } from './qaap-agent-tool-plan';

/** HTTP base path for the background agent-task endpoints. */
export const QAAP_AGENT_TASK_API_PATH = '/qaap/api/agent-tasks';

export type QaapAgentTaskState =
    /** Waiting for a free concurrency slot on the VPS. */
    | 'queued'
    /** The process is still running on the VPS. */
    | 'running'
    /** Finished with exit code 0. */
    | 'completed'
    /**
     * Finished with exit code 0, but the backend self-verification (typecheck/build/test)
     * was still failing after the fix-turn budget — see {@link QaapAgentTask.verification}.
     */
    | 'completed_with_warnings'
    /**
     * Finished with exit code 0, but the agent explicitly declared it cannot proceed without a
     * decision or information only the user can provide (blocked-signal sentinel in its final
     * message). Set post-finish by the conversation store via {@code markTaskBlocked}.
     */
    | 'blocked'
    /** Finished with a non-zero exit code or failed to start. */
    | 'failed'
    /** The process was lost (e.g. the backend restarted while it ran). */
    | 'interrupted'
    /** Cancelled by the user. */
    | 'cancelled';

/** A background task running independently of any browser tab. */
/** What a queued task waits for (see `QaapAgentConversationTurnPhase.waitingFor`). */
export interface QaapAgentTaskWait {
    readonly reason: 'plan' | 'project' | 'server';
    /** With `plan`: how many agents the owner's plan runs at once. */
    readonly limit?: number;
    /** With `plan`: a larger plan would run more. */
    readonly upgradable?: boolean;
}

export interface QaapAgentTask {
    readonly id: string;
    readonly title: string;
    readonly command: string;
    /** Absolute working directory the command runs in. */
    readonly cwd: string;
    /**
     * Id of the coding agent the runner resolved for this task (e.g. `'qaiq'`, `'claude'`, `'codex'`,
     * `'shell'`). Absent on tasks persisted before this field existed — use
     * {@code resolveTaskAgentId} in the runner to infer it from {@link command} for those.
     */
    readonly agentId?: string;
    /**
     * Harness instance from Settings → Harness ("Add harness", e.g. `codex#2`) this task runs as. The
     * task runs the base harness {@link agentId} with that instance's binary path and configuration folder.
     */
    readonly harnessInstanceId?: string;
    readonly state: QaapAgentTaskState;
    readonly exitCode?: number;
    /** Epoch milliseconds. */
    readonly createdAt: number;
    /** Epoch milliseconds when the agent process actually started; absent while queued. */
    readonly startedAt?: number;
    readonly finishedAt?: number;
    /**
     * Stable ordering key for queued tasks. Lower values run first; it is persisted so a restart
     * does not silently undo a user's queue arrangement. Only queued tasks expose this field.
     */
    readonly queuePosition?: number;
    /** Why a queued task waits; absent once it runs. */
    readonly waitingFor?: QaapAgentTaskWait;
    /**
     * Id of the task that spawned this one — set when an agent calls the `qaap-task` helper.
     * Lets the UI render sub-tasks under their parent.
     */
    readonly parentId?: string;
    /** Whether skip-permission flags were applied when the CLI was spawned. */
    readonly autoApprove?: boolean;
    /** The caller required this turn not to modify {@link cwd} — see {@link readOnlyEnforcement}. */
    readonly readOnlyWorkspace?: boolean;
    /**
     * The turn was classified as small talk (see `isConversationalTurn`): it runs with the minimal
     * preamble and skips post-turn self-verification, review and auto-continue.
     */
    readonly conversationalTurn?: boolean;
    /**
     * What the resolved backend can actually enforce for {@link readOnlyWorkspace}. Recorded rather
     * than assumed: `'none'` means the turn ran unrestricted and the read-only claim is only prompt
     * text, which is exactly the state a reader must be able to tell apart from a real guarantee.
     */
    readonly readOnlyEnforcement?: QaapAgentReadOnlyEnforcement;
    /**
     * Set when the runner refused the task before spawning its agent because the provider the turn
     * routes to has no API key for the owner. Nothing a retry on another model of the same agent
     * could fix: model fallback must not re-spawn it.
     */
    readonly preflightFailure?: 'provider_key_missing' | 'sign_in_required';
    /**
     * Set when an orchestrator (a workflow run) owns the adversarial review for this turn, so the
     * runner must not also run its own. Without it a workflow-driven turn is reviewed twice — once
     * by the runner and once by the workflow's judge node — at double the latency and cost.
     */
    readonly externalReview?: boolean;
    /**
     * A person started this turn from the composer and can answer the agent's multiple-choice
     * questions (`AskUserQuestion`) mid-turn. Set only by the authenticated send/create endpoints,
     * never by unattended callers (goal loop, routines, plan fan-out, external intake, auto-continue).
     */
    readonly interactiveQuestions?: boolean;
    /**
     * A person started this turn (the same authenticated send/create endpoints that set {@link interactiveQuestions} at
     * creation). Unlike that flag, it is NOT cleared when the harness or approval policy cannot show questions, so it
     * stays the record of "attended" for the whole turn (Codex, Pi, OpenCode, full access and plan turns included).
     * Servers of the user's MCP gateway marked "always available" are exposed only to such turns.
     */
    readonly startedByPerson?: boolean;
    /**
     * A delegated helper's turn that a person's turn attended: the id of the parent task (started by a person) the
     * helper was delegated from. Set only server-side, from the helper's conversation. It alone lets a helper have
     * `request_secret`; a helper never gets `startedByPerson`.
     */
    readonly secretAttendedViaParentTaskId?: string;
    /** Model the user picked in the mobile agent sheet (provider + vendor + modelId). */
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
    /** Reasoning effort the task was created with; retries and resumes reuse it. */
    readonly effort?: QaapAgentEffortLevel;
    /** @deprecated Use {@link agentModel}. Kept for persisted tasks and older clients. */
    readonly qaiqModel?: QaapCreateAgentTaskQaiqModel;
    /**
     * What the runner's provider preflight confirmed after a failed run (`key_rejected`, `no_credits`,
     * `free_model_refused`): the user's BYOK key, not the model, stopped the turn.
     */
    readonly providerKeyVerdict?: 'key_rejected' | 'no_credits' | 'free_model_refused';
    /** Login of the user who owns this task — used for multi-tenant isolation. */
    readonly ownerLogin?: string;
    /** Client-generated idempotency key for the create request that produced this task. */
    readonly clientRequestId?: string;
    /**
     * True when the task runs in the repository's shared working tree (no worktree of its own). Two active shared
     * tasks of the same owner in the same cwd would edit the same files, so the later one queues until the first ends.
     */
    readonly sharedWorkingTree?: boolean;
    /** Server-only, see {@link QaapCreateAgentTaskRequest.delegationRole}. */
    readonly delegationRole?: QaapAgentTaskDelegationRole;
    /** Id of the interrupted task this execution is continuing, when applicable. */
    readonly resumedFromTaskId?: string;
    /**
     * Id of the failed standalone task this one re-runs on the next model of the agent's fallback
     * chain (see `qaap-standalone-task-model-fallback.ts`). Same request, different model.
     */
    readonly fallbackFromTaskId?: string;
    /**
     * Set on a failed standalone task once a model-fallback retry replaced it: the id of that
     * retry. Clients follow it to the task whose outcome counts; the chain ends at a task without it.
     */
    readonly modelFallbackTaskId?: string;
    /** What the finished run consumed, when the harness reported it; copied to the turn verdict at settle. */
    readonly usage?: QaapTurnUsage;
    /** Opt-in latency marks for submit → first output diagnostics. */
    readonly latencyMarks?: Partial<Record<QaapTurnLatencyMark, number>>;
    /**
     * Internal snapshot captured immediately before the agent process starts. It lets the runner
     * distinguish changes made by this task from dirty files that already belonged to the user.
     * Absent on legacy tasks and when the working directory is not a readable Git repository.
     */
    readonly worktreeBaselineFingerprint?: string;
    /** Snapshot at command completion; absent when the workspace cannot be fingerprinted. */
    readonly worktreeFinishedFingerprint?: string;
    /**
     * Normalized `git status --porcelain` captured with {@link worktreeBaselineFingerprint}. Used as
     * a fail-closed fallback when the content fingerprint cannot be re-computed (budget exceeded,
     * git error) so pre-existing dirty files are still not attributed to the task.
     */
    readonly worktreeBaselineStatus?: string;
    /** Repo-relative dirty paths that already existed before this task started. */
    readonly worktreeBaselinePaths?: readonly string[];
    /**
     * `HEAD` commit when the task started, so paths the agent committed during the turn (`git commit`,
     * `qaaq-git push`) still count as the task's own changes after `git status` turns clean.
     */
    readonly worktreeBaselineHead?: string;
    /** Task-owned paths over the default cap that caused the runner to stop and request review. */
    readonly scopeLimitExceededFiles?: readonly string[];
    /**
     * Content hashes of root-level secrets files (`.env`, `.env.*`) captured at task start.
     * Git-based edit detection cannot see gitignored files, so without this an agent that
     * overwrote a `.env` looked like "no edits" and skipped verification and review entirely.
     */
    readonly sensitiveBaselineHashes?: Readonly<Record<string, string>>;
    /**
     * Absolute path to a private per-task directory holding copies of root `.env*` files
     * captured at task start (mode 0700/0600). Used for mechanical restore after a failed
     * review — contents are never inlined in index.json or prompts.
     */
    readonly sensitiveSnapshotDir?: string;
    /**
     * The user's own words for this turn (mention-stripped, bounded). {@link command} holds the
     * built CLI line, so without this a verification fix turn could not repeat the user's
     * constraints ("only that text", "do not push").
     */
    readonly userRequest?: string;
    /**
     * On-demand tools (`QAAP_AGENT_TOOLS_ON_DEMAND`): the turn's hot/cold toolset decision, taken once when the command
     * is built and read again when the harness is spawned, so the prompt and the listed tools always agree. Absent:
     * every granted toolset is listed with its full guidance (the behaviour before).
     */
    readonly agentToolPlan?: QaapAgentToolPlan;
    /**
     * One line per composer attachment of the turn's user message (absolute storage path, type, size). Repeated in the
     * verification fix and adversarial review prompts so those turns can open the same files.
     */
    readonly attachmentPromptLines?: readonly string[];
    /**
     * The owner's attachment directory when this turn carries attachments: harnesses that confine file tools to the
     * workspace are allowed to READ there (OpenCode `external_directory`; others `--add-dir`). The OS keeps it read-only.
     */
    readonly attachmentReadDirectory?: string;
    /** Backend self-verification result for QAIQ tasks that edited files. */
    readonly verification?: QaapAgentTaskVerification;
    /** Independent adversarial review verdict for high-risk tasks (second agent, clean context). */
    readonly review?: QaapAgentTaskReview;
    /**
     * Deterministic closing report (`qaap-agent-closing-report.ts`): {@link verification},
     * {@link review}, the blocked signal and the turn's diff folded into one object by the runner
     * when the task settles in one of the four closing states. Never built from agent output.
     */
    readonly closingReport?: QaapAgentClosingReport;
    /**
     * Live phase of the automatic post-turn verification (repo checks + bounded fix turns). Present
     * only while the task is still `'running'` and the runner is executing verification scripts or
     * a fix turn; cleared before the task settles. Announced with a task event of type `'updated'`.
     */
    readonly verificationPhase?: QaapAgentTaskVerificationPhase;
    /** Set when Stop could not signal the agent: the task is not stopped and its process may still run. */
    readonly stopFailure?: string;
}

/** Progress of the automatic verification loop for a task that is still running. */
export interface QaapAgentTaskVerificationPhase {
    /** `'running'`: repo checks are executing; `'fixing'`: an agent fix turn is repairing a red check. */
    readonly status: 'running' | 'fixing';
    /** Fix attempt number (0 while the first verification pass runs, 1..maxAttempts during/after fix turns). */
    readonly attempt: number;
    /** Maximum number of fix turns the runner will attempt. */
    readonly maxAttempts: number;
    /** Failing command the current fix turn is repairing (set while fixing). */
    readonly command?: string;
    /** Epoch ms when the verification loop started. */
    readonly startedAt: number;
}

export type QaapAgentTaskVerification =
    | { readonly status: 'skipped' }
    | { readonly status: 'passed'; readonly command: string; readonly attempts: number }
    | { readonly status: 'failed'; readonly command: string; readonly attempts: number; readonly summary: string }
    /**
     * The checks are red only in files this task did not edit — they were already failing before
     * the turn. Reported, never fed back to the agent, and does not downgrade the task to warnings.
     */
    | { readonly status: 'preexisting'; readonly command: string; readonly attempts: number; readonly summary: string };

export interface QaapAgentTaskReview {
    /** 'inconclusive' = the reviewer ran but produced no verdict (fail-open to 'completed'). */
    readonly status: 'passed' | 'failed' | 'inconclusive';
    readonly reason: string;
    /** Agent CLI that performed the review. */
    readonly agentId?: string;
}

/** A task plus its captured stdout/stderr log. */
export interface QaapAgentTaskDetail extends QaapAgentTask {
    readonly log: string;
}

/** Picker selection on create-task / create-conversation requests (accepts legacy `qaiqModel`). */
export function resolveRequestAgentModel(request: {
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
    readonly qaiqModel?: QaapCreateAgentTaskQaiqModel;
}): QaapCreateAgentTaskQaiqModel | undefined {
    return request.agentModel ?? request.qaiqModel;
}

export function resolveTaskAgentModel(task: {
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
    readonly qaiqModel?: QaapCreateAgentTaskQaiqModel;
}): QaapCreateAgentTaskQaiqModel | undefined {
    return task.agentModel ?? task.qaiqModel;
}

/**
 * Model-routing classification for a task: `'exploration'` (read-only/cheap work),
 * `'implementation'` (writes/expensive work), `'review'` (adversarial review of someone else's
 * work), or `'general'` (no strong signal either way).
 * A value supplied by the task's creator (e.g. a workflow node's capability/costTier via
 * {@link QaapCreateAgentTaskRequest.taskKind}) has more authority than the text-heuristic
 * classifier (`classifyAgentTaskKind`) but less than an explicit {@link QaapCreateAgentTaskRequest.agentModel}
 * pick — see `resolveEffectiveRequestAgentModel` in `qaap-agent-task-model-routing.ts`.
 *
 * `'review'` exists as its own kind precisely so a judge turn can be pinned AWAY from the writer's
 * model instead of sharing `'implementation'`; the text heuristic never produces it (only a caller
 * that knows the node is a judge can assert it).
 */
export type QaapAgentTaskKind = 'exploration' | 'implementation' | 'review' | 'general';

export namespace QaapAgentTaskKind {
    const VALUES: ReadonlySet<string> = new Set<QaapAgentTaskKind>(['exploration', 'implementation', 'review', 'general']);
    /** Narrows an untrusted value (an HTTP body field) to a task kind. */
    export function is(value: unknown): value is QaapAgentTaskKind {
        return typeof value === 'string' && VALUES.has(value);
    }
}

/** See {@link QaapCreateAgentTaskRequest.delegationRole}. */
export type QaapAgentTaskDelegationRole = 'parent' | 'child';

export interface QaapCreateAgentTaskRequest {
    readonly pluginIds?: readonly string[];
    /**
     * Server-only (the HTTP endpoint drops it): the attachment lines of the turn's user message, already in
     * {@link prompt}; kept apart for the verification fix and review prompts.
     */
    readonly attachmentPromptLines?: readonly string[];
    /** Server-only (the HTTP endpoint drops it): absolute storage paths of the turn's image attachments (Codex `--image`). */
    readonly imagePaths?: readonly string[];
    /**
     * Server-only (the HTTP endpoint drops it): absolute path of the owner's attachment directory, when the turn's user
     * message has attachments. A harness adds it as a read-only extra directory so the agent can open the files.
     */
    readonly attachmentReadDirectory?: string;
    /** Reused by a client retry so a slow POST cannot start the same task twice. */
    readonly clientRequestId?: string;
    /** True when the task runs in its own git worktree. Omitted or false means the shared working tree of `cwd`. */
    readonly ownWorkingTree?: boolean;
    /**
     * Server-only (the HTTP endpoint drops it): the task's place in agent delegation
     * (`qaap-agent-delegation-protocol.ts`). `parent`: a top-level conversation turn, which may receive the
     * delegation tools. `child`: a turn of a delegated child, which never does. Absent: neither.
     */
    readonly delegationRole?: QaapAgentTaskDelegationRole;
    /**
     * Server-only (the HTTP endpoint drops it): the parent task a delegated helper's turn is attended through, from the
     * helper's conversation (`secretAttendedViaParentTaskId` on the task). See {@link QaapAgentTask.secretAttendedViaParentTaskId}.
     */
    readonly secretAttendedViaParentTaskId?: string;
    /** Internal durable marker used to make Continue idempotent across backend restarts. */
    readonly resumedFromTaskId?: string;
    /**
     * Internal: the failed standalone task this request re-runs on a fallback model. Never read from
     * an HTTP body — only the backend's model-fallback service sets it.
     */
    readonly fallbackFromTaskId?: string;
    readonly title?: string;
    /** A raw shell command to run. Provide this OR {@link prompt}. */
    readonly command?: string;
    /**
     * A natural-language task for the coding agent. The backend wraps it with the selected
     * agent ({@link agent}), the QAAP_AGENT_COMMAND env template, or — as a last resort —
     * runs the prompt verbatim as a shell command.
     */
    readonly prompt?: string;
    /**
     * Id of an agent returned by the list endpoint, e.g. `'claude'`, `'codex'`, `'grok'`,
     * `'opencode'`, `'goose'`, `'hermes'`, `'openclaw'`, `'cursor'`, `'gemini'`, `'copilot'`, `'qwen'`, `'kimi'`,
     * or a custom id configured through `QAAP_AGENT_COMMANDS`. Use the special value `'shell'`
     * to bypass any agent and run the prompt verbatim as a command.
     */
    readonly agent?: string;
    /** Optional model selected from the frontend picker (any VPS agent). */
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
    /** @deprecated Use {@link agentModel}. */
    readonly qaiqModel?: QaapCreateAgentTaskQaiqModel;
    readonly cwd: string;
    /**
     * Resolved cross-project context (the editable `qaap-tasks-background-context` fragment),
     * prepended to the agent prompt by the runner ahead of the per-project `project-info` it reads
     * from {@link cwd}. The frontend resolves this because the backend has no PromptService.
     */
    readonly contextPreamble?: string;
    /**
     * The latest user message, clean (mention-stripped, no transcript), for query-specific relevance
     * retrieval. Distinct from {@link prompt}, which is the full assembled transcript. Opt-in
     * (QAAP_AGENT_RETRIEVAL) — the runner ripgreps its keywords to inject likely-relevant files.
     */
    readonly userQuery?: string;
    /** Forwarded by the `qaap-task` helper so spawned tasks attribute to their parent. */
    readonly parentId?: string;
    /**
     * YOLO / full-auto mode — inject skip-permission flags into the agent CLI. Defaults to on
     * for background tasks; set `false` to require manual CLI approval (will hang if unattended).
     */
    readonly autoApprove?: boolean;
    /**
     * The turn must not modify {@link cwd}. Set by callers that dispatch read-only work — a workflow
     * node with `isolation: 'cwd-readonly'`, i.e. an explorer or a judge. It wins over
     * {@link autoApprove} and {@link approvalPolicyId}: those decide who approves a write, this
     * decides that the backend is launched without the ability to write in the first place.
     *
     * How much of that is a real guarantee depends on the backend — the runner records the answer on
     * {@link QaapAgentTask.readOnlyEnforcement}.
     */
    readonly readOnlyWorkspace?: boolean;
    /**
     * The caller runs its own adversarial review for this turn, so the runner must skip its
     * internal one. Used by workflow runs, whose graph owns the judge node.
     */
    readonly externalReview?: boolean;
    /** Composer interaction mode for QAIQ (`agent`, `plan`, `ask`). */
    readonly interactionModeId?: string;
    /** Reasoning effort for this turn; the runner drops it when the harness/model does not take it. */
    readonly effort?: QaapAgentEffortLevel;
    /** Composer approval preset (`request-approval`, `approve-for-me`, `full-access`). */
    readonly approvalPolicyId?: string;
    /** Optional scopes under {@code approve-for-me} (shell / network). */
    readonly toolApprovalRules?: import('./qaap-agent-conversation').QaapAgentToolApprovalRules;
    /** Optional submit diagnostics forwarded by the browser for end-to-end latency logs. */
    readonly latencyMarks?: Partial<Record<QaapTurnLatencyMark, number>>;
    /**
     * Model-routing hint supplied by the task's creator (e.g. a workflow node's capability/costTier
     * — see `resolveQaapWorkflowTaskKind`). Used by `resolveEffectiveRequestAgentModel` in place of
     * the text-heuristic classifier when no explicit {@link agentModel} was sent; an explicit
     * {@link agentModel} still wins over this hint.
     */
    readonly taskKind?: QaapAgentTaskKind;
    /**
     * A person started this turn from the composer and can answer the agent's multiple-choice
     * questions (`AskUserQuestion`) mid-turn. Set only by the authenticated send/create endpoints,
     * never by unattended callers (goal loop, routines, plan fan-out, external intake, auto-continue).
     */
    readonly interactiveQuestions?: boolean;
}

/** A coding agent the runner knows how to invoke. */
export type QaapAgentConnectionState = 'connected' | 'disconnected' | 'unknown' | 'not-required';

/** Installation and per-user state for a harness settings card. */
/**
 * Why the user's last turn with an agent failed: the shared failure kinds (auth, quota, …) or
 * `exit_code` when the CLI exited non-zero without a recognisable cause.
 */
export type QaapAgentLastTurnFailureKind = QaapAgentFailureKind | 'exit_code';

/** Outcome of the user's most recent finished turn with one agent (see QaapAgentLastTurnStore). */
export interface QaapAgentLastTurn {
    readonly outcome: 'ok' | 'failed';
    /** Set when {@link outcome} is `failed`. */
    readonly kind?: QaapAgentLastTurnFailureKind;
    /** Server-clock milliseconds when the turn finished. */
    readonly at: number;
    readonly taskId: string;
    /** The plan is out of quota until this time (epoch ms), when the failure named one. */
    readonly limitResetAt?: number;
}

export interface QaapAgentHarnessStatus {
    readonly id: string;
    readonly installed: boolean;
    readonly enabled: boolean;
    readonly connectionState: QaapAgentConnectionState;
    readonly installSupported: boolean;
    /** False when the harness has no installable package at all (vs. installs disabled on this server). */
    readonly installPackageAvailable?: boolean;
    readonly version?: string;
    /**
     * The user's per-user harness install directory. Terminals do not get it on PATH, so the
     * Connect flow prepends it to the login command; otherwise a per-user install is "not found".
     */
    readonly cliBinDirectory?: string;
    /**
     * The Antigravity CLI the host resolved (`gemini`, `agy` or `antigravity`); only set for the
     * Antigravity harness. The TUI menu, Connect and the status probe all use this one binary.
     */
    readonly cliBin?: string;
    /** Server-validated binary path override for Connect on desktop (never trusted from the browser). */
    readonly loginBinaryPath?: string;
    /** Server-validated configuration folder env (`CODEX_HOME` / `CLAUDE_CONFIG_DIR`) for Connect on desktop. */
    readonly loginEnv?: Readonly<Record<string, string>>;
    /** Validation failure message when the harness's desktop binary or folder override cannot be used. */
    readonly loginOverrideError?: string;
    /** The user's last finished turn with this agent, when there is one. */
    readonly lastTurn?: QaapAgentLastTurn;
}

export interface QaapAgentHarnessStatusResponse {
    readonly harnesses: readonly QaapAgentHarnessStatus[];
    /**
     * True only on the desktop app: the binary path and configuration folder of Settings → Harness are
     * honoured. Elsewhere the settings panel hides those fields and the runner ignores them.
     */
    readonly launchOverridesSupported?: boolean;
}

export interface QaapAgentDescriptor {
    /** Stable identifier sent back in {@link QaapCreateAgentTaskRequest.agent}. */
    readonly id: string;
    /** Human-readable label for the picker. */
    readonly label: string;
    /** True when the agent's CLI was detected on the server's PATH (or env template is set). */
    readonly available: boolean;
    /** Authentication state is reported separately from CLI installation. */
    readonly connectionState?: QaapAgentConnectionState;
    /**
     * How the owner can run this agent right now: their own sign-in (`session`), nothing usable (`none`),
     * or not yet known (`unknown`).
     */
    readonly accessState?: QaapAgentAccessState;
    /**
     * Sign-in state for the owner (`QaapHarnessModelAvailability.session`). `available` keeps meaning "can run
     * now": an enabled harness that is signed out stays listed, and only its Free models are usable.
     */
    readonly session?: 'signed-in' | 'signed-out' | 'checking' | 'undetectable' | 'unknown';
    /** The Antigravity CLI the host resolved; only set for the Antigravity harness (see {@link QaapAgentHarnessStatus.cliBin}). */
    readonly cliBin?: string;
    /** The owner's plan with this agent is out of quota until this time (epoch ms). */
    readonly limitResetAt?: number;
}

/** See {@link QaapAgentDescriptor.accessState}. Resolved by `resolveAgentAccess` on the backend. */
export type QaapAgentAccessState = 'session' | 'none' | 'unknown';

/** Selectable QAIQ model option exposed to the frontend picker. */
export interface QaapQaiqModelOption {
    readonly provider: 'openai' | 'gemini' | 'ollama' | 'anthropic' | 'mistral';
    readonly vendor: string;
    readonly modelId: string;
    readonly label: string;
    /** Present for native catalogs when a model is visible but gated by the account plan. */
    readonly available?: boolean;
    /** Why a visible model cannot currently be selected, when it is unavailable. */
    readonly unavailableReason?: 'plan' | 'not-connected' | 'unknown' | 'checking';
    /** Free works without the harness session; Pro needs it (`QaapHarnessModelAvailability.tier`). */
    readonly tier?: 'free' | 'pro';
}

/** QAIQ model binding selected by the user in the agent picker submenu. */
export interface QaapCreateAgentTaskQaiqModel {
    readonly provider: 'openai' | 'gemini' | 'ollama' | 'anthropic' | 'mistral';
    readonly vendor: string;
    readonly modelId: string;
}

/** Result of a best-effort runner warm-up for a workspace cwd. */
export interface QaapAgentWarmResult {
    readonly cwd: string;
    readonly agentsReady: boolean;
    readonly projectInfoCached: boolean;
    readonly projectNameCached: boolean;
    readonly qaiqProbed: boolean;
}

export interface QaapAgentTaskListResponse {
    readonly tasks: QaapAgentTask[];
    /**
     * True when at least one agent is available — autodetected on the PATH or configured via
     * QAAP_AGENT_COMMAND. When false, a prompt is run verbatim as a shell command.
     */
    readonly agentConfigured: boolean;
    /** Agents available on the server, plus the always-present `'shell'` pseudo-agent. */
    readonly agents: QaapAgentDescriptor[];
    /** Id of the agent used when the request omits one (first available, else `'shell'`). */
    readonly defaultAgent: string;
    /** True only when the QAIQ executable was detected on the backend PATH at startup. */
    readonly qaiqInstalled?: boolean;
    /** QAIQ model options available from configured provider settings grouped client-side by provider. */
    readonly qaiqModels?: QaapQaiqModelOption[];
}

/** All tasks the runner knows about, grouped by their working directory. */
export interface QaapAgentTaskCwdGroup {
    /** Absolute, normalized working directory the tasks ran in. */
    readonly cwd: string;
    /** Best-effort human-readable name (typically `package.json#name` or the dir basename). */
    readonly projectName: string;
    /** Number of tasks currently in the `'running'` state in this group. */
    readonly activeCount: number;
    /** Tasks for this cwd, newest first (same ordering as {@link QaapAgentTaskListResponse.tasks}). */
    readonly tasks: QaapAgentTask[];
}

export interface QaapAgentTaskAllResponse {
    /**
     * One entry per distinct cwd known to the runner. Present on the WebSocket snapshot only —
     * HTTP `GET /all` omits it because the full history (with whole prompts in `command`) grows
     * into tens of MB and the HTTP consumers read agents/models exclusively.
     */
    readonly groups?: QaapAgentTaskCwdGroup[];
    readonly agentConfigured: boolean;
    readonly agents: QaapAgentDescriptor[];
    readonly defaultAgent: string;
    /** Whether users may install a missing npm-backed CLI in this backend environment. */
    readonly installSupported?: boolean;
    /** True only when the QAIQ executable was detected on the backend PATH at startup. */
    readonly qaiqInstalled?: boolean;
    readonly qaiqModels?: QaapQaiqModelOption[];
}

/** Payload pushed over SSE when a task changes state. */
export type QaapAgentTaskEvent =
    /**
     * `'updated'`: a running task changed live metadata (e.g. {@link QaapAgentTask.verificationPhase})
     * without changing state. Consumers that only care about state transitions can ignore it.
     */
    | { readonly type: 'created' | 'completed' | 'cancelled' | 'deleted' | 'reordered' | 'updated'; readonly task: QaapAgentTask }
    | { readonly type: 'output'; readonly task: QaapAgentTask; readonly chunk: string };

/** A harness's predicted next prompt for the turn a task ran (see `QaapAgentTaskRunner.onDidReceivePromptSuggestion`). */
export interface QaapAgentTaskPromptSuggestionEvent {
    readonly taskId: string;
    /** Already filtered by `offerableQaapPromptSuggestion`. */
    readonly text: string;
}

/** True once the task has stopped and will not change state again. */
export function isQaapAgentTaskFinished(state: QaapAgentTaskState): boolean {
    return state !== 'running' && state !== 'queued';
}
