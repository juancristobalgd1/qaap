import { SHELL_AGENT_ID, EMPTY_TURN_GATE_COMMAND, MAX_LOG_BYTES, QAAP_AGENT_FIX_PROMPT_OUTPUT_CHARS, type QaapGenericCommandResult } from './qaap-agent-task-runner-constants';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import { isConversationalTurnTask } from '../common/qaap-agent-conversational-turn';
// Extracted from qaap-agent-task-runner.ts

import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import {
    type QaapAgentTask,
    type QaapAgentTaskReview,
    type QaapAgentTaskVerification,
    type QaapAgentTaskVerificationPhase,
} from '../common/qaap-agent-task';
import { detectEmptyAgentTurn, type QaapEmptyAgentTurnResult } from '../common/qaap-agent-empty-turn';
import { resolveTaskAgentModel } from '../common/qaap-agent-task';
import { QAAP_AGENT_DEFAULT_WORKFLOW_MARKER } from '../common/qaap-agent-default-workflow';
import type { QaapWorktreeChange } from '../common/qaap-verification-scope';
import { isUnusableNarrowedRun, type QaapNarrowedVerificationScript } from '../common/qaap-verification-narrowing';
import { QAAP_VERIFY_SLOW_SCRIPT_MS, QaapSlowVerificationScripts, resolveNarrowedVerificationScripts } from './qaap-agent-task-verification-narrowing';
import { hashSensitiveFiles, restoreSensitiveFiles } from './qaap-sensitive-files';
import { formatQaapProjectClosingRulesBlock } from './qaap-agent-verification';
import { readProjectVerifyConfigSyncForCwd } from './qaap-agent-task-runner-utils2';
import {
    reviewSuccessfulAgentTask as reviewSuccessfulAgentTaskHelper,
    verifySuccessfulAgentTask as verifySuccessfulAgentTaskHelper,
    QAAP_AGENT_VERIFY_MAX_ATTEMPTS,
    QAAP_AGENT_VERIFY_WALL_CLOCK_MS,
} from './qaap-agent-task-runner-utils3';

export function releaseVerificationPassExtracted(ctx: QaapAgentTaskRunnerContext): void {
        const next = ctx.verificationPassWaiters.shift();
        if (next) {
            // Transfer the occupied slot directly. Decrementing first would let a newly arriving
            // task overtake this FIFO waiter and briefly exceed the configured process budget.
            next();
            return;
        }
        ctx.activeVerificationPasses = Math.max(0, ctx.activeVerificationPasses - 1);
}

/**
 * Record the live verification phase on a still-running task and announce it with an `'updated'`
 * task event so the conversation store / UI can show "automatic verification in progress".
 * Passing `undefined` clears the phase (fires only when one was set). No-op once the task settled.
 */
export function setTaskVerificationPhaseExtracted(ctx: QaapAgentTaskRunnerContext, taskId: string,
        phase: QaapAgentTaskVerificationPhase | undefined): void {
        // Progress reporting only: it must never break the verification it describes (partial
        // runners in tests have no task map / emitter).
        const current = ctx.tasks?.get(taskId);
        if (!current || current.state !== 'running') {
            return;
        }
        if (!phase && !current.verificationPhase) {
            return;
        }
        const updated: QaapAgentTask = { ...current, verificationPhase: phase };
        ctx.tasks.set(taskId, updated);
        ctx.onDidChangeTaskEmitter?.fire({ type: 'updated', task: updated });
}

export async function finishSuccessfulTaskAfterVerificationExtracted(ctx: QaapAgentTaskRunnerContext, task: QaapAgentTask, exitCode: number | undefined): Promise<void> {
        // Conversational turns have no change to verify: skip the empty-turn gate, verification and review.
        if (isConversationalTurnTask(ctx.tasks.get(task.id) ?? task)) {
            ctx.finishTask(task.id, 'completed', exitCode);
            return;
        }
        // Verification/fix turns use their own bounded lane. A saturated lane waits FIFO instead of
        // silently upgrading an unverified change to `completed`. The commands inside the lane have
        // hard wall clocks, so a waiter cannot be held indefinitely by a healthy runner.
        await ctx.acquireVerificationPass();
        try {
            if (ctx.tasks.get(task.id)?.state !== 'running') {
                return;
            }
            // Empty-turn gate, BEFORE the diff-centric gates: a turn that ran no tool and said
            // nothing changed no files, so verification and review would both be skipped and a
            // clean exit would earn 'completed' on work that never happened. Observed live with a
            // free model that wrote its Edit call as plain text.
            const emptyTurn = await ctx.detectEmptyAgentTurnForTask(task);
            if (emptyTurn.empty) {
                // A backend that returns nothing is not a slow backend, it is a broken one for this
                // workload — the observed cause is a model that writes tool calls as prose. Feed the
                // health tracker so later turns route around it instead of repeating the no-op.
                ctx.agentHealth?.noteFailure(ctx.resolveTaskAgentId(task));
                const current = ctx.tasks.get(task.id);
                if (current) {
                    ctx.tasks.set(task.id, {
                        ...current,
                        verification: {
                            status: 'failed',
                            command: EMPTY_TURN_GATE_COMMAND,
                            attempts: 0,
                            summary: emptyTurn.reason ?? 'The agent turn produced no work.',
                        },
                    });
                }
                ctx.finishTask(task.id, 'completed_with_warnings', exitCode);
                return;
            }
            let verification: QaapAgentTaskVerification | undefined;
            try {
                verification = await ctx.verifySuccessfulAgentTask(task);
            } catch (error) {
                verification = {
                    status: 'failed',
                    command: 'qaap self-verification',
                    attempts: 0,
                    summary: error instanceof Error ? error.message : String(error),
                };
            }
            if (ctx.tasks.get(task.id)?.state !== 'running') {
                return;
            }
            if (verification) {
                const current = ctx.tasks.get(task.id);
                if (current) {
                    ctx.tasks.set(task.id, { ...current, verification });
                }
            }
            // Independent adversarial review (phase C): only when the deterministic gate did not
            // already flag the task — a red verification closes as warnings without paying for a
            // second agent. Runs inside the verification slot held above, so concurrency stays
            // bounded by the same cap.
            let review: QaapAgentTaskReview | undefined;
            if (verification?.status !== 'failed') {
                try {
                    review = await ctx.reviewSuccessfulAgentTask(task, verification);
                } catch (error) {
                    review = {
                        status: 'inconclusive',
                        reason: error instanceof Error ? error.message : String(error),
                    };
                }
                if (ctx.tasks.get(task.id)?.state !== 'running') {
                    return;
                }
                if (review) {
                    const current = ctx.tasks.get(task.id);
                    if (current) {
                        ctx.tasks.set(task.id, { ...current, review });
                    }
                }
            }
            // Blocking gate: a clean exit does not earn 'completed' while the repo's own checks
            // are red or the independent reviewer rejected the change — surface it as a distinct
            // terminal state instead of badge-only metadata so the conversation store and the UI
            // can react to it. An inconclusive review fails OPEN: the deterministic gates already
            // ran, and closing every reviewer timeout as a warning would erode trust in the state.
            const withWarnings = verification?.status === 'failed' || review?.status === 'failed';
            // Mechanical secrets restore (never a model): after a rejected change, put baseline
            // `.env*` back. Also runs when verification failed and skipped review — otherwise a
            // destroyed `.env` would survive behind a red typecheck.
            if (withWarnings) {
                const latest = ctx.tasks.get(task.id) ?? task;
                ctx.restoreBaselineSensitiveFiles(latest);
            }
            setTaskVerificationPhaseExtracted(ctx, task.id, undefined);
            ctx.finishTask(task.id, withWarnings ? 'completed_with_warnings' : 'completed', exitCode);
        } finally {
            ctx.releaseVerificationPass();
        }
}

export async function detectEmptyAgentTurnForTaskExtracted(ctx: QaapAgentTaskRunnerContext, task: QaapAgentTask): Promise<QaapEmptyAgentTurnResult> {
        try {
            const stat = await fsp.stat(ctx.logPath(task.id));
            if (stat.size > MAX_LOG_BYTES) {
                return { empty: false };
            }
            const log = await fsp.readFile(ctx.logPath(task.id), 'utf8');
            const detected = detectEmptyAgentTurn(log, { complete: true });
            if (!detected.empty) {
                return detected;
            }
            // Second, independent witness: if anything in the workspace moved, the turn did work
            // the log did not show, and the normal verification path must own it.
            return await ctx.hasEditedFilesForVerification(task, ctx.buildChildEnv(task))
                ? { empty: false }
                : detected;
        } catch {
            // Unreadable log or git failure: never accuse a turn we cannot inspect.
            return { empty: false };
        }
}

/** Longest a verification waits for the agent's background jobs: one that never ends must not hold the turn. */
const VERIFY_BACKGROUND_JOBS_WAIT_MS = 10 * 60_000;
const VERIFY_BACKGROUND_JOBS_POLL_MS = 3_000;

/** The jobs end and only then the checks run, without the verification slot meanwhile: other tasks may need it. */
async function waitForBackgroundJobsOf(ctx: QaapAgentTaskRunnerContext, taskId: string): Promise<void> {
    const busy = (): boolean => ctx.isTaskStillRunning(taskId) && ctx.hasBackgroundJobsForTask?.(taskId) === true;
    if (!busy()) {
        return;
    }
    ctx.releaseVerificationPass();
    try {
        for (const until = Date.now() + VERIFY_BACKGROUND_JOBS_WAIT_MS; busy() && Date.now() < until;) {
            await new Promise(resolve => setTimeout(resolve, VERIFY_BACKGROUND_JOBS_POLL_MS));
        }
    } finally {
        await ctx.acquireVerificationPass();
    }
}

export async function verifySuccessfulAgentTaskExtracted(ctx: QaapAgentTaskRunnerContext, task: QaapAgentTask): Promise<QaapAgentTaskVerification | undefined> {
        return verifySuccessfulAgentTaskHelper(task, {
            buildChildEnv: t => ctx.buildChildEnv(t),
            hasEditedFilesForVerification: (t, e) => ctx.hasEditedFilesForVerification(t, e),
            resolveVerificationScriptsForCwd: cwd => ctx.resolveVerificationScriptsForCwd(cwd),
            isTaskStillRunning: id => ctx.isTaskStillRunning(id),
            runVerificationScripts: (t, e, s, sa, n) => ctx.runVerificationScripts(t, e, s, sa, n),
            narrowVerificationScripts: (t, scripts, changedPaths) => resolveNarrowedVerificationScripts(t, scripts, changedPaths),
            fingerprintWorktree: t => readWorktreeFingerprint(ctx, t.cwd),
            runAgentVerificationFixTurn: (t, e, c, r, a, sa, sp) => ctx.runAgentVerificationFixTurn(t, e, c, r, a, sa, sp),
            summarizeVerificationFailure: (c, r) => ctx.summarizeVerificationFailure(c, r),
            onFlakyVerification: (t, command) => ctx.appendAndFireOutput(
                t.id,
                `\n[qaap] ${command} failed, then passed on an identical rerun: treated as a flaky test, not as a failure of this task.\n`,
            ),
            runVerificationScriptOnBaseline: (t, e, script, timeoutMs, packages) => runVerificationScriptOnBaselineExtracted(ctx, t, e, script, timeoutMs, packages),
            onPreexistingVerification: (t, command) => ctx.appendAndFireOutput(
                t.id,
                `\n[qaap] ${command} fails the same way before this task: reported as pre-existing, not handed to the agent.\n`,
            ),
            listWorktreeChanges: t => ctx.listWorktreeChanges(t.cwd),
            listCommittedPathsSinceBaseline: t => ctx.listCommittedPathsSinceBaseline(t),
            changedSensitiveFiles: t => ctx.changedSensitiveFiles(t),
            revertWorktreeChanges: (t, changes) => revertOutOfScopeChangesExtracted(ctx, t, changes),
            onVerificationPhase: (t, phase) => setTaskVerificationPhaseExtracted(ctx, t.id, phase),
            waitForBackgroundJobs: t => waitForBackgroundJobsOf(ctx, t.id),
        });
}

export async function reviewSuccessfulAgentTaskExtracted(ctx: QaapAgentTaskRunnerContext, task: QaapAgentTask,
        verification: QaapAgentTaskVerification | undefined,): Promise<QaapAgentTaskReview | undefined> {
        return reviewSuccessfulAgentTaskHelper(task, verification, {
            isTaskStillRunning: id => ctx.isTaskStillRunning(id),
            resolveTaskAgentId: t => ctx.resolveTaskAgentId(t),
            buildChildEnv: t => ctx.buildChildEnv(t),
            hasEditedFilesForVerification: (t, e) => ctx.hasEditedFilesForVerification(t, e),
            runGenericCommand: (c, cwd, e, id, t, o) => ctx.runGenericCommand(c, cwd, e, id, t, o),
            applyOneShotToolGateEnv: (e, t) => ctx.applyOneShotToolGateEnv(e, t),
            changedSensitiveFiles: t => ctx.changedSensitiveFiles(t),
            resolveReviewerCandidates: t => ctx.resolveReviewerCandidates(t),
            buildAgentCommand: (p, a, ap, m, cwd, cp, im, pol) => ctx.buildAgentCommand(p, a, ap, m, cwd, cp, im, pol),
            appendAndFireOutput: (id, text) => ctx.appendAndFireOutput(id, text),
            agentHealth: ctx.agentHealth,
        });
}

export function resolveReviewerCandidatesExtracted(ctx: QaapAgentTaskRunnerContext, task: QaapAgentTask): string[] {
        const own = ctx.resolveTaskAgentId(task);
        if (!ctx.workflowRouting) {
            return [own];
        }
        const picked: string[] = [];
        const excluded = new Set<string>();
        for (let attempt = 0; attempt < 2; attempt++) {
            const routed = ctx.workflowRouting.resolve(
                'judge',
                'standard',
                ref => !excluded.has(ref)
                    && ctx.agentHealth?.isCoolingDown(ref) !== true
                    && ctx.listAgents(task.ownerLogin).some(agent => agent.id === ref && agent.available),
                undefined,
            );
            if (!routed.agentRef) {
                break;
            }
            excluded.add(routed.agentRef);
            picked.push(routed.agentRef);
        }
        if (!picked.includes(own)) {
            picked.push(own);
        }
        return picked.slice(0, 3);
}

export async function hasEditedFilesForVerificationExtracted(ctx: QaapAgentTaskRunnerContext, task: QaapAgentTask, env: NodeJS.ProcessEnv): Promise<boolean> {
        // Gitignored secrets files first: both git baselines below are blind to them, and a task
        // whose only "edit" is rewriting a .env must still enter verification and review.
        if (ctx.changedSensitiveFiles(task).length > 0) {
            return true;
        }
        // Prefer the content fingerprint when both snapshots exist — it sees untracked content edits
        // that porcelain cannot. Never fall back to "any dirty path" once a baseline was captured:
        // that re-attributes the user's pre-existing dirty files to the agent.
        if (task.worktreeBaselineFingerprint) {
            const currentFingerprint = await readWorktreeFingerprint(ctx, task.cwd, task.worktreeBaselineFingerprint);
            if (currentFingerprint) {
                return currentFingerprint !== task.worktreeBaselineFingerprint;
            }
        }
        if (task.worktreeBaselineStatus !== undefined) {
            const currentStatus = ctx.captureWorktreeStatus(task.cwd);
            if (currentStatus !== undefined) {
                return currentStatus !== task.worktreeBaselineStatus;
            }
            // Baseline existed but git status is unreadable now — do not guess via a bare dirty check.
            return false;
        }
        const result = await ctx.runGenericCommand(
            `git -C ${ctx.shellQuote(task.cwd)} status --porcelain`,
            task.cwd,
            env,
            task.id,
            10_000,
        );
        return result.exitCode === 0 && result.stdout.trim().length > 0;
}

/** Off the event loop when the context can; `baseline` selects the format to compare with. */
async function readWorktreeFingerprint(ctx: QaapAgentTaskRunnerContext, cwd: string, baseline?: string): Promise<string | undefined> {
        return ctx.captureWorktreeFingerprintAsync
            ? ctx.captureWorktreeFingerprintAsync(cwd, baseline)
            : ctx.captureWorktreeFingerprint(cwd, baseline);
}

export function captureWorktreeBaselineExtracted(ctx: Pick<QaapAgentTaskRunnerContext, 'captureWorktreeFingerprint' | 'captureWorktreeStatus'>, cwd: string, precomputed?: { readonly fingerprint: string | undefined },
): Pick<QaapAgentTask, 'worktreeBaselineFingerprint' | 'worktreeBaselineStatus' | 'sensitiveBaselineHashes'> {
        const worktreeBaselineFingerprint = precomputed ? precomputed.fingerprint : ctx.captureWorktreeFingerprint(cwd);
        const worktreeBaselineStatus = ctx.captureWorktreeStatus(cwd);
        // Secrets files are gitignored, so the two git baselines above are blind to them.
        const sensitiveBaselineHashes = hashSensitiveFiles(cwd);
        return {
            ...(worktreeBaselineFingerprint ? { worktreeBaselineFingerprint } : {}),
            ...(worktreeBaselineStatus !== undefined ? { worktreeBaselineStatus } : {}),
            ...(Object.keys(sensitiveBaselineHashes).length > 0 ? { sensitiveBaselineHashes } : {}),
        };
}

export function restoreBaselineSensitiveFilesExtracted(ctx: QaapAgentTaskRunnerContext, task: QaapAgentTask): string[] {
        if (!task.sensitiveSnapshotDir || !task.sensitiveBaselineHashes) {
            return [];
        }
        const toRestore = ctx.changedSensitiveFiles(task)
            .filter(name => task.sensitiveBaselineHashes![name] !== undefined);
        if (toRestore.length === 0) {
            return [];
        }
        const restored = restoreSensitiveFiles(task.sensitiveSnapshotDir, task.cwd, toRestore);
        if (restored.length > 0) {
            ctx.appendAndFireOutput(
                task.id,
                `\n[qaap] Restored sensitive file(s) from task snapshot: ${restored.join(', ')}\n`,
            );
        }
        return restored;
}

const slowVerificationScripts = new QaapSlowVerificationScripts();

/**
 * Runs the scripts in order and stops at the first failure. A script in `narrowed` has a variant that covers only what the
 * task touched: the whole script still runs while it is quick, and the variant takes over once a run proves too slow to
 * finish within the verification's time limit (in this run, or in an earlier one of the same repository).
 */
export async function runVerificationScriptsExtracted(ctx: QaapAgentTaskRunnerContext, task: QaapAgentTask,
        env: NodeJS.ProcessEnv,
        scripts: readonly string[],
        startedAt: number,
        narrowed: ReadonlyMap<string, QaapNarrowedVerificationScript> = new Map(),
        slowScripts: QaapSlowVerificationScripts = slowVerificationScripts,): Promise<{ command: string; result: QaapGenericCommandResult } | undefined> {
        for (const script of scripts) {
            const command = `npm run ${script}`;
            const variant = narrowed.get(script);
            let whole: QaapGenericCommandResult | undefined;
            let failure: { command: string; result: QaapGenericCommandResult } | undefined;
            for (const candidate of variant && slowScripts.isSlow(task.cwd, script) ? [variant] : [undefined, ...(variant ? [variant] : [])]) {
                if (!ctx.isTaskStillRunning(task.id)) {
                    return undefined;
                }
                const remaining = QAAP_AGENT_VERIFY_WALL_CLOCK_MS - (Date.now() - startedAt);
                if (remaining <= 0) {
                    return failure ?? {
                        command,
                        result: { exitCode: 1, stdout: '', stderr: 'Verification timed out.', timedOut: true },
                    };
                }
                const run = `${command}${candidate?.suffix ?? ''}`;
                const scope = candidate && (candidate.packages
                    ? ` (whole run too slow: only the ${candidate.packages.length} affected package(s))`
                    : ' (whole run too slow: only tests related to the changed files)');
                const runStartedAt = Date.now();
                if (candidate) {
                    candidate.used = true;
                }
                const result = await ctx.runGenericCommand(run, task.cwd, env, task.id, !candidate && variant ? Math.min(remaining, QAAP_VERIFY_SLOW_SCRIPT_MS) : remaining, {
                    header: `\n[qaap] Verifying: ${run}${scope ?? ''}\n`,
                    tailOutput: true,
                });
                if (!candidate) {
                    whole = result;
                    if (variant) {
                        slowScripts.record(task.cwd, script, result.timedOut ? QAAP_VERIFY_SLOW_SCRIPT_MS : Date.now() - runStartedAt);
                    }
                }
                failure = result.exitCode !== 0 || result.timedOut ? { command: run, result } : undefined;
                if (candidate && failure && !result.timedOut && isUnusableNarrowedRun(`${result.stdout}\n${result.stderr}`)) {
                    // It could not even start (an option or a package this repository does not know): no verdict about the task.
                    failure = {
                        command,
                        result: whole ?? { exitCode: 1, stdout: '', stderr: `Verification of ${command} is too slow to finish, and ${run} could not run.`, timedOut: true },
                    };
                }
                if (candidate || !result.timedOut) {
                    break;
                }
            }
            if (failure) {
                return failure;
            }
        }
        return undefined;
}

/** POSIX single-quote escaping for a path handed to the shell command runner. */
function shellQuote(value: string): string {
    const escaped = value.split('\'').join('\'\\\'\'');
    return `'${escaped}'`;
}

/**
 * Runs `npm run <script>` on the task's pre-turn commit, to tell a failure the turn introduced from one that was
 * already there. The checkout is a detached `git worktree` inside the repository's git directory (writable by the
 * tenant user, invisible to the task's `git status`), reusing the task's `node_modules` through a symlink, and is
 * always removed. Every command goes through `runGenericCommand`, so it runs as the tenant user like the scripts.
 */
export async function runVerificationScriptOnBaselineExtracted(ctx: QaapAgentTaskRunnerContext, task: QaapAgentTask,
        env: NodeJS.ProcessEnv,
        script: string,
        timeoutMs: number,
        packages = '',): Promise<QaapGenericCommandResult | undefined> {
        const base = task.worktreeBaselineHead;
        if (!base || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(base) || !/^[\w:.-]+$/.test(script)) {
            return undefined;
        }
        const setupTimeout = Math.min(60_000, timeoutMs);
        const commonDir = await ctx.runGenericCommand('git rev-parse --git-common-dir', task.cwd, env, task.id, setupTimeout);
        const gitDir = commonDir.exitCode === 0 ? commonDir.stdout.trim().split('\n').pop()?.trim() : undefined;
        if (!gitDir) {
            return undefined;
        }
        const checkout = path.join(path.resolve(task.cwd, gitDir), 'qaap-verify-baseline', task.id.replace(/[^\w.-]/g, '_'));
        const quoted = shellQuote(checkout);
        try {
            const added = await ctx.runGenericCommand(
                `git worktree add --force --detach ${quoted} ${base}`, task.cwd, env, task.id, setupTimeout,
            );
            if (added.exitCode !== 0 || added.timedOut) {
                return undefined;
            }
            if (fs.existsSync(path.join(task.cwd, 'node_modules')) && !fs.existsSync(path.join(checkout, 'node_modules'))) {
                await ctx.runGenericCommand(
                    `ln -s ${shellQuote(path.join(task.cwd, 'node_modules'))} ${shellQuote(path.join(checkout, 'node_modules'))}`,
                    task.cwd, env, task.id, setupTimeout,
                );
            }
            const result = await ctx.runGenericCommand(`npm run ${script}${packages}`, checkout, env, task.id, timeoutMs, {
                header: `\n[qaap] Checking whether this failure was already there before the task: npm run ${script}${packages} on ${base.slice(0, 8)}\n`,
                tailOutput: true,
            });
            return result.timedOut ? undefined : result;
        } catch {
            return undefined;
        } finally {
            await ctx.runGenericCommand(`git worktree remove --force ${quoted}`, task.cwd, env, task.id, 30_000).catch(() => undefined);
            await ctx.runGenericCommand('git worktree prune', task.cwd, env, task.id, 30_000).catch(() => undefined);
        }
}

export async function runAgentVerificationFixTurnExtracted(ctx: QaapAgentTaskRunnerContext, task: QaapAgentTask,
        env: NodeJS.ProcessEnv,
        failedCommand: string,
        failure: QaapGenericCommandResult,
        attempt: number,
        startedAt: number,
        scopePaths: readonly string[] = [],): Promise<QaapGenericCommandResult | undefined> {
        // Close the cancel race: if the task was cancelled between the failed verification and here,
        // do not spawn a full (token-costing) agent fix turn.
        if (!ctx.isTaskStillRunning(task.id)) {
            return { exitCode: 1, stdout: '', stderr: 'Task no longer running; skipped fix turn.', timedOut: false };
        }
        const remaining = QAAP_AGENT_VERIFY_WALL_CLOCK_MS - (Date.now() - startedAt);
        if (remaining <= 0) {
            return { exitCode: 1, stdout: '', stderr: 'Verification timed out before fix turn.', timedOut: true };
        }
        const agentId = ctx.resolveTaskAgentId(task);
        if (agentId === SHELL_AGENT_ID) {
            // A raw shell task (or one whose original agent could not be inferred) has no coding
            // agent to re-invoke — running the fix prompt as a literal shell command would be wrong.
            ctx.appendAndFireOutput(task.id, '\n[qaap] Skipping self-verification fix turn: no coding agent to invoke.\n');
            return undefined;
        }
        const prompt = ctx.buildAgentVerificationFixPrompt(failedCommand, failure, attempt, task, scopePaths);
        let command: string;
        let stdinPrompt: string | undefined;
        let stdinPromptMode: 'qaiq-stdio' | 'plain' | undefined;
        try {
            ({ command, stdinPrompt, stdinPromptMode } = ctx.buildAgentCommand(
                prompt,
                agentId,
                true,
                resolveTaskAgentModel(task),
                task.cwd,
                undefined,
                undefined,
                'full-access',
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                ctx.taskPullRequestFlowForTask?.(task.id),
            ));
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.appendAndFireOutput(task.id, `\n[qaap] Skipping self-verification fix turn: ${message}\n`);
            return undefined;
        }
        // The fix turn is the task's own harness, so it gets the task's gate token on a COPY of the env:
        // the verification scripts that share `env` (npm run, git) must never see it.
        const fixEnv: NodeJS.ProcessEnv = { ...env };
        ctx.applyToolGateEnv(fixEnv, task);
        return ctx.runGenericCommand(command, task.cwd, fixEnv, task.id, remaining, {
            header: `\n[qaap] Verification failed. Starting ${agentId} fix attempt ${attempt}/${QAAP_AGENT_VERIFY_MAX_ATTEMPTS}.\n`,
            streamOutput: true,
            ...(stdinPromptMode === 'plain' && stdinPrompt !== undefined ? { stdinPrompt } : {}),
        });
}

export function buildAgentVerificationFixPromptExtracted(ctx: QaapAgentTaskRunnerContext, failedCommand: string,
        failure: QaapGenericCommandResult,
        attempt: number,
        task?: QaapAgentTask,
        scopePaths: readonly string[] = [],): string {
        const output = ctx.truncateForPrompt(`${failure.stdout}\n${failure.stderr}`.trim(), QAAP_AGENT_FIX_PROMPT_OUTPUT_CHARS);
        const request = task?.userRequest?.trim();
        const closingRulesBlock = formatQaapProjectClosingRulesBlock(
            readProjectVerifyConfigSyncForCwd(task?.cwd)?.closingRules,
        );
        return [
            // Opting out of the default workflow block: its "open a PR" and "reproduce first"
            // guidance turned a scoped fix into an unrelated investigation of the whole repo.
            QAAP_AGENT_DEFAULT_WORKFLOW_MARKER,
            'The previous coding-agent turn completed and edited files, but backend self-verification failed.',
            `Fix the issue causing this command to fail: ${failedCommand}`,
            `This is fix attempt ${attempt} of ${QAAP_AGENT_VERIFY_MAX_ATTEMPTS}.`,
            '',
            ...(request ? [
                "The user's original request (its limits still apply — never do more than it allows):",
                request,
                '',
            ] : []),
            ...(closingRulesBlock ? [
                closingRulesBlock,
                '',
            ] : []),
            ...(task?.attachmentPromptLines?.length ? [
                'User attachments:',
                ...task.attachmentPromptLines,
                '',
            ] : []),
            'Scope rules:',
            ...(scopePaths.length > 0 ? [
                `- Only edit these files, which this task already changed: ${scopePaths.slice(0, 50).join(', ')}.`,
                '- Edits to any other file are reverted automatically.',
            ] : []),
            "- Only fix failures caused by this task's edits. If the failure is in code this task did not touch, make no changes and stop.",
            '- Never silence a check: no eslint-disable, @ts-ignore, @ts-expect-error or skipped tests.',
            '- Make the smallest safe change. Do not ask questions. Do not commit, push or open a pull request.',
            'After your edits, stop; the backend will rerun verification.',
            '',
            'Captured verification output:',
            output || '(no output captured)',
        ].join('\n');
}

/**
 * Undo edits a verification fix turn made outside the task's files. Every path given was clean
 * before the fix turn, so restoring it from HEAD (tracked) or removing it (new untracked file)
 * returns exactly the pre-fix state.
 */
export function revertOutOfScopeChangesExtracted(ctx: QaapAgentTaskRunnerContext, task: QaapAgentTask, changes: readonly QaapWorktreeChange[]): readonly string[] {
        const root = path.resolve(task.cwd);
        const inside = (change: QaapWorktreeChange): boolean => {
            const relative = path.relative(root, path.resolve(root, change.path));
            return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
        };
        const reverted: string[] = [];
        const tracked = changes.filter(change => !change.untracked && inside(change)).map(change => change.path);
        if (tracked.length > 0 && ctx.restoreWorktreePathsFromHead(task.cwd, tracked)) {
            reverted.push(...tracked);
        }
        for (const change of changes.filter(candidate => candidate.untracked && inside(candidate))) {
            try {
                fs.rmSync(path.resolve(root, change.path), { force: true });
                reverted.push(change.path);
            } catch {
                // Best effort: an undeletable file is still listed as out of scope in the log below.
            }
        }
        const skipped = changes.map(change => change.path).filter(changePath => !reverted.includes(changePath));
        ctx.appendAndFireOutput(
            task.id,
            `\n[qaap] Reverted edits outside this task's files: ${reverted.join(', ') || '(none)'}${skipped.length > 0 ? `; could not revert: ${skipped.join(', ')}` : ''}\n`,
        );
        return reverted;
}
