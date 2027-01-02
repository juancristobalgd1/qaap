import {
    HELPER_BIN_DIR, MAX_LOG_BYTES, AGENT_ENV_PREFS, QAAP_AGENT_VERIFY_OUTPUT_TAIL_CHARS, STORE_DIR_MODE, STORE_FILE_MODE,
    type QaapGenericCommandResult,
} from './qaap-agent-task-runner-constants';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import type { QaapAgentTaskPauseCause } from './qaap-agent-task-runner-streaming2';
import { nls } from '@theia/core/lib/common/nls';
import { localizeAgentTurnTimeoutMessage } from '@theia/qaap-shared-core/lib/common/qaap-agent-failure-message';
import { stripAnsiEscapes } from '@theia/qaap-shared-core/lib/common/qaap-transcript-content-display';
import { OLLAMA_DEFAULT_HOST } from '@theia/qaap-shared-core/lib/common/qaap-qaiq-byok-provider-registry';
// Extracted from qaap-agent-task-runner.ts

import { ChildProcess } from 'child_process';
import * as fsp from 'fs/promises';
import { flushTaskStoreDelta } from './qaap-agent-task-store';
import * as path from 'path';
import { findQaapRepositoryFile } from '@theia/qaap-shared-core/lib/node/qaap-package-file';
import {
    buildImproveComposerPromptRequest,
    ComposerPromptImproveTimeoutError,
    COMPOSER_PROMPT_IMPROVE_SERVER_TIMEOUT_MS,
} from '@theia/qaap-composer/lib/common/qaap-composer-prompt-improve';
import { QaapAgentCommandTimeoutError, resolveTaskHarnessId, stripSignInOnlyAgentApiKeyEnv } from './qaap-agent-task-runner-utils3';
import type { QaapTaskSandbox } from './qaap-task-sandbox';
import {
    isQaapAgentTaskFinished,
    QAAP_AGENT_TASK_API_PATH,
    type QaapCreateAgentTaskQaiqModel,
    type QaapAgentTask,
    type QaapAgentTaskKind,
    type QaapAgentTaskState,
} from '../common/qaap-agent-task';
import { buildAgentClosingReport, type QaapAgentClosingDiffSummary, type QaapAgentClosingReport } from '../common/qaap-agent-closing-report';
import { agentUsesSettingsModelCatalog } from '../common/qaap-agent-native-model-catalog';
import { agentModelFitsAgent } from '../common/qaap-agent-task-model-routing';
import { antigravityBinFor, listNativeAgentModels } from './qaap-agent-native-models';
import { QAAP_HARNESS_ADAPTER_REGISTRY } from './harness/qaap-harness-adapter-registry';
import { filterAgentProcessLogChunk } from '../common/qaap-agent-log-filter';
import {
    applyQaapQaiqCredentialEnv,
    applyQaapQaiqModelEnv,
    type QaapQaiqModelBinding,
} from '../common/qaap-qaiq-model-binding';
import {
    prependPathEntry as prependPathEntryHelper,
} from './qaap-agent-task-runner-utils';
import { buildPromptTransportCommand, type AgentPromptOwner } from './qaap-agent-task-runner-utils';
import { canExposeAgentCliBinToChild, prependAgentCliBinToPath } from './qaap-agent-cli-prefix';
import { rememberAgentProcessIdentity } from './qaap-agent-process-signal';
import { saveWorktreeProjectMemory } from './qaap-project-memory';

/** The agent uid a prompt file must be readable by, or undefined when the backend itself runs the agent. */
function promptOwnerFor(identity: { uid?: number; gid?: number }): AgentPromptOwner | undefined {
    return identity.uid === undefined ? undefined : { uid: identity.uid, gid: identity.gid };
}

export async function runGenericCommandExtracted(ctx: QaapAgentTaskRunnerContext, command: string,
        cwd: string,
        env: NodeJS.ProcessEnv,
        taskId: string,
        timeoutMs: number,
        options: {
            readonly header?: string;
            readonly streamOutput?: boolean;
            readonly tailOutput?: boolean;
            /** Bounds each captured stream in memory while retaining its most recent output. */
            readonly maxCaptureChars?: number;
            /** Plain-text prompt to deliver over stdin instead of embedding it in the command. */
            readonly stdinPrompt?: string;
            /** Owner for ephemeral commands that do not have a persisted QaapAgentTask entry. */
            readonly ownerLogin?: string;
        } = {},): Promise<QaapGenericCommandResult> {
        const persistedTask = ctx.tasks.get(taskId);
        const auditTask = {
            id: taskId,
            command,
            cwd,
            agentId: persistedTask?.agentId,
            ownerLogin: persistedTask?.ownerLogin ?? options.ownerLogin,
        };
        const executionKind = persistedTask ? 'verification' : 'shell';
        const auditStartedAt = Date.now();
        ctx.observability?.recordAgentCommandStarted(auditTask, executionKind);
        if (options.header) {
            ctx.appendAndFireOutput(taskId, options.header, options.ownerLogin);
        }
        try {
            ctx.enforceAgentIsolationPolicy();
            await (ctx.ensureAgentCwdOwnershipAsync
                ? ctx.ensureAgentCwdOwnershipAsync(cwd)
                : ctx.ensureAgentCwdOwnership(cwd));
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.observability?.recordAgentCommandFinished(
                auditTask,
                'failed',
                1,
                Date.now() - auditStartedAt,
                executionKind,
            );
            return { exitCode: 1, stdout: '', stderr: message, timedOut: false };
        }
        return new Promise(resolve => {
            let stdout = '';
            let stderr = '';
            let timedOut = false;
            let child: ChildProcess;
            const finish = (exitCode: number): void => {
                ctx.observability?.recordAgentCommandFinished(
                    auditTask,
                    exitCode === 0 ? 'completed' : 'failed',
                    exitCode,
                    Date.now() - auditStartedAt,
                    executionKind,
                );
                if (options.tailOutput) {
                    const combined = `${stdout}${stderr}`;
                    const tail = ctx.truncateHead(combined, QAAP_AGENT_VERIFY_OUTPUT_TAIL_CHARS);
                    if (tail.trim()) {
                        ctx.appendAndFireOutput(taskId, `${tail.endsWith('\n') ? tail : `${tail}\n`}`, options.ownerLogin);
                    }
                }
                resolve({ exitCode, stdout, stderr, timedOut });
            };
            try {
                child = ctx.spawnAgentCommand(command, {
                    cwd,
                    env,
                    stdio: options.stdinPrompt === undefined ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
                    detached: options.stdinPrompt === undefined || process.platform !== 'win32' ? undefined : false,
                });
            } catch (error) {
                stderr = error instanceof Error ? error.message : String(error);
                finish(1);
                return;
            }
            ctx.processes.set(taskId, child);
            if (options.stdinPrompt !== undefined) {
                child.stdin?.end(options.stdinPrompt);
            }
            let killTimer: NodeJS.Timeout | undefined;
            const timeout = setTimeout(() => {
                timedOut = true;
                killTimer = ctx.killAgentProcessTree(child);
            }, Math.max(1, timeoutMs));
            child.stdout?.on('data', (chunk: Buffer | string) => {
                const text = String(chunk);
                stdout = ctx.appendBoundedCommandOutput(stdout, text, options.maxCaptureChars);
                if (options.streamOutput) {
                    ctx.appendAndFireOutput(taskId, text, options.ownerLogin);
                }
            });
            child.stderr?.on('data', (chunk: Buffer | string) => {
                const text = String(chunk);
                stderr = ctx.appendBoundedCommandOutput(stderr, text, options.maxCaptureChars);
                if (options.streamOutput) {
                    ctx.appendAndFireOutput(taskId, text, options.ownerLogin);
                }
            });
            child.on('error', error => {
                stderr = ctx.appendBoundedCommandOutput(stderr, `${error.message}\n`, options.maxCaptureChars);
            });
            child.once('exit', () => {
                ctx.reapAgentProcessGroupAfterExit(child);
            });
            child.on('close', code => {
                clearTimeout(timeout);
                if (killTimer) {
                    clearTimeout(killTimer);
                }
                if (ctx.processes.get(taskId) === child) {
                    ctx.processes.delete(taskId);
                }
                finish(timedOut && code === 0 ? 1 : code ?? 1);
            });
        });
}

const ensuredTaskLogDirs = new Set<string>();
const trackedTaskLogBytes = new Map<string, number>();
const TRACKED_TASK_LOG_BYTES_MAX = 512;

interface PendingTaskLogWrite {
    readonly ctx: QaapAgentTaskRunnerContext;
    readonly taskId: string;
    chunks: Buffer[];
    bufferedBytes: number;
    scheduled: boolean;
    discarded: boolean;
    activeFlush: Promise<void> | undefined;
}

const pendingTaskLogWrites = new Map<string, PendingTaskLogWrite>();

function rememberTaskLogBytes(logPath: string, bytes: number): void {
    trackedTaskLogBytes.delete(logPath);
    trackedTaskLogBytes.set(logPath, bytes);
    while (trackedTaskLogBytes.size > TRACKED_TASK_LOG_BYTES_MAX) {
        const oldest = trackedTaskLogBytes.keys().next().value;
        if (oldest === undefined) {
            break;
        }
        trackedTaskLogBytes.delete(oldest);
    }
}

function isTaskLogDiscarded(logPath: string, state: PendingTaskLogWrite): boolean {
    if (state.discarded || state.ctx.deletedTaskIds?.has(state.taskId)) {
        state.discarded = true;
        state.chunks = [];
        state.bufferedBytes = 0;
        trackedTaskLogBytes.delete(logPath);
        return true;
    }
    return false;
}

async function runTaskLogFlush(logPath: string, state: PendingTaskLogWrite): Promise<void> {
    while (state.chunks.length > 0) {
        const chunks = state.chunks;
        state.chunks = [];
        state.bufferedBytes = 0;
        if (isTaskLogDiscarded(logPath, state)) {
            return;
        }
        try {
            const dir = path.dirname(logPath);
            if (!ensuredTaskLogDirs.has(dir)) {
                await fsp.mkdir(dir, { recursive: true, mode: STORE_DIR_MODE });
                if (ensuredTaskLogDirs.size >= 256) {
                    ensuredTaskLogDirs.clear();
                }
                ensuredTaskLogDirs.add(dir);
            }
            if (isTaskLogDiscarded(logPath, state)) {
                return;
            }
            let currentBytes = trackedTaskLogBytes.get(logPath);
            let appendHandle: fsp.FileHandle | undefined;
            try {
                if (currentBytes === undefined) {
                    try {
                        currentBytes = (await fsp.stat(logPath)).size;
                    } catch {
                        if (isTaskLogDiscarded(logPath, state)) {
                            return;
                        }
                        // Open in append mode without truncating so transient stat failures
                        // (EIO/EACCES/EMFILE/spurious ENOENT) never wipe existing log content,
                        // while missing files are still created with STORE_FILE_MODE.
                        appendHandle = await fsp.open(logPath, 'a', STORE_FILE_MODE);
                        if (isTaskLogDiscarded(logPath, state)) {
                            return;
                        }
                        currentBytes = (await appendHandle.stat()).size;
                    }
                }
                const remainingBytes = Math.max(0, MAX_LOG_BYTES - currentBytes);
                if (remainingBytes > 0) {
                    if (isTaskLogDiscarded(logPath, state)) {
                        return;
                    }
                    const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
                    const toWrite = combined.length <= remainingBytes ? combined : combined.subarray(0, remainingBytes);
                    if (appendHandle) {
                        await appendHandle.writeFile(toWrite);
                    } else {
                        await fsp.appendFile(logPath, toWrite, { mode: STORE_FILE_MODE });
                    }
                    if (!isTaskLogDiscarded(logPath, state)) {
                        rememberTaskLogBytes(logPath, currentBytes + toWrite.length);
                    }
                } else if (!isTaskLogDiscarded(logPath, state)) {
                    rememberTaskLogBytes(logPath, currentBytes);
                }
            } finally {
                if (appendHandle) {
                    await appendHandle.close().catch(() => undefined);
                }
            }
        } catch {
            /* log append is best-effort */
        }
    }
}

function startTaskLogFlush(logPath: string, state: PendingTaskLogWrite): Promise<void> {
    if (state.activeFlush) {
        return state.activeFlush;
    }
    const promise = runTaskLogFlush(logPath, state).finally(() => {
        if (state.activeFlush === promise) {
            state.activeFlush = undefined;
        }
        if (state.chunks.length === 0 && !state.scheduled && pendingTaskLogWrites.get(logPath) === state) {
            pendingTaskLogWrites.delete(logPath);
        }
    });
    state.activeFlush = promise;
    return promise;
}

/**
 * Waits for any queued async log chunks for `logPath` to reach disk in order.
 */
export async function flushTaskLog(logPath: string): Promise<void> {
    const state = pendingTaskLogWrites.get(logPath);
    if (!state) {
        return;
    }
    state.scheduled = false;
    while (state.activeFlush || state.chunks.length > 0) {
        const current = state.activeFlush ?? startTaskLogFlush(logPath, state);
        await current;
    }
    if (state.chunks.length === 0 && !state.activeFlush && !state.scheduled && pendingTaskLogWrites.get(logPath) === state) {
        pendingTaskLogWrites.delete(logPath);
    }
}

/**
 * Discards queued log chunks for `logPath`, clears its cached byte size, and waits for any
 * in-flight flush to finish before callers remove the log file.
 */
export async function discardTaskLogWrites(logPath: string): Promise<void> {
    trackedTaskLogBytes.delete(logPath);
    const state = pendingTaskLogWrites.get(logPath);
    if (!state) {
        return;
    }
    state.discarded = true;
    state.scheduled = false;
    state.chunks = [];
    state.bufferedBytes = 0;
    if (state.activeFlush) {
        await state.activeFlush;
    }
    if (pendingTaskLogWrites.get(logPath) === state) {
        pendingTaskLogWrites.delete(logPath);
    }
    trackedTaskLogBytes.delete(logPath);
}

/** Number of log paths currently holding queued or in-flight async writes (test/diagnostic seam). */
export function pendingTaskLogWriteCount(): number {
    return pendingTaskLogWrites.size;
}

export function appendAndFireOutputExtracted(ctx: QaapAgentTaskRunnerContext, taskId: string, chunk: string, ownerLogin?: string): void {
        if (ctx.deletedTaskIds?.has(taskId)) {
            return;
        }
        try {
            const logPath = ctx.logPath(taskId, ownerLogin);
            const existingState = pendingTaskLogWrites.get(logPath);
            const trackedDiskBytes = trackedTaskLogBytes.get(logPath);
            const effectiveDiskBytes = trackedDiskBytes ?? 0;
            const remainingBytes = Math.max(0, MAX_LOG_BYTES - effectiveDiskBytes - (existingState?.bufferedBytes ?? 0));
            if (remainingBytes > 0) {
                let state = existingState;
                if (!state) {
                    state = { ctx, taskId, chunks: [], bufferedBytes: 0, scheduled: false, discarded: false, activeFlush: undefined };
                    pendingTaskLogWrites.set(logPath, state);
                }
                const encoded = Buffer.from(chunk, 'utf8');
                const toWrite = encoded.length <= remainingBytes ? encoded : encoded.subarray(0, remainingBytes);
                state.chunks.push(toWrite);
                state.bufferedBytes += toWrite.length;
                if (!state.scheduled && !state.activeFlush) {
                    state.scheduled = true;
                    const targetState = state;
                    setImmediate(() => {
                        targetState.scheduled = false;
                        if (!targetState.activeFlush && targetState.chunks.length > 0) {
                            void startTaskLogFlush(logPath, targetState);
                        } else if (targetState.chunks.length === 0 && !targetState.activeFlush && pendingTaskLogWrites.get(logPath) === targetState) {
                            pendingTaskLogWrites.delete(logPath);
                        }
                    });
                }
            } else if (trackedDiskBytes !== undefined) {
                rememberTaskLogBytes(logPath, trackedDiskBytes);
            }
        } catch {
            /* log append is best-effort */
        }
        ctx.fireOutput(taskId, chunk);
}

export function summarizeVerificationFailureExtracted(ctx: QaapAgentTaskRunnerContext, command: string, result: QaapGenericCommandResult): string {
        const timedOut = result.timedOut ? ' The command timed out.' : '';
        // The summary lands in the transcript's closing card: terminal colour codes would show as `\u001b[2m` garbage.
        const output = ctx.truncateHead(stripAnsiEscapes(`${result.stdout}\n${result.stderr}`).trim(), 1000);
        return `${command} exited with code ${result.exitCode}.${timedOut}${output ? `\n${output}` : ''}`;
}

export function fireOutputExtracted(ctx: QaapAgentTaskRunnerContext, taskId: string, chunk: unknown): void {
        const task = ctx.tasks.get(taskId);
        // Drop stdout after cancel/finish — otherwise a dying CLI can keep painting the
        // transcript for hundreds of ms and make Stop feel ignored.
        if (!task || task.state !== 'running') {
            return;
        }
        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        const filtered = filterAgentProcessLogChunk(text);
        if (!filtered) {
            return;
        }
        ctx.onDidChangeTaskEmitter.fire({ type: 'output', task, chunk: filtered });
}

export function spawnAgentCommandExtracted(ctx: QaapAgentTaskRunnerContext, command: string, options: {
        cwd: string;
        env: NodeJS.ProcessEnv;
        stdio: ('pipe' | 'ignore')[];
        detached?: boolean;
    }): ChildProcess {
        const child = ctx.tenantSpawn.spawn(command, options);
        rememberAgentProcessIdentity(child, agentIdentityForStop(ctx, options.cwd));
        return child;
}

/** The identity an agent spawned in `cwd` runs as, or undefined when it is not dropped (or cannot be resolved). */
function agentIdentityForStop(ctx: QaapAgentTaskRunnerContext, cwd: string): { uid?: number; gid?: number } | undefined {
        try {
            return ctx.resolveAgentSpawnIdentity(cwd);
        } catch {
            return undefined;
        }
}

export function buildChildEnvExtracted(ctx: QaapAgentTaskRunnerContext, task: QaapAgentTask): NodeJS.ProcessEnv {
        const env: NodeJS.ProcessEnv = { ...process.env };
        // Gate credentials are seeded only in the harness spawn (see spawnProcessExtracted); a child that
        // runs repo code (verification scripts, git) must never inherit one, even from the backend env.
        for (const key of Object.keys(env)) {
            if (key.startsWith('QAAP_GATE_') || key.startsWith('QAAP_DELEGATION_')) {
                delete env[key];
            }
        }
        env.PWD = task.cwd;
        // When an agent is dropped to a non-root uid, its inherited HOME may point at root's
        // /root, which it cannot write. In Docker mode the overlay deliberately points inside the
        // worker; never copy the host's per-tenant HOME into a container that does not mount it.
        if (ctx.tenantHomeEnvOverlay) {
            Object.assign(env, ctx.tenantHomeEnvOverlay(task.cwd));
        } else if (ctx.resolveAgentSpawnIdentity(task.cwd).uid !== undefined) {
            env.HOME = ctx.resolveAgentHome(task.cwd);
        }
        // The tenant prefix reaches the agent's PATH only when the agent runs as the tenant (or the
        // prefix is root-trusted): a root-level wrapper must never resolve a tenant-planted binary.
        const agentCliPrefix = ctx.resolveAgentCliPrefix(task.cwd);
        if (canExposeAgentCliBinToChild(agentCliPrefix, () => ctx.isTenantPrivilegeDropActive(task.cwd))) {
            prependAgentCliBinToPath(env, agentCliPrefix);
        }
        // Strip shared provider API keys from process.env so per-user settings
        // are the sole source. Without this, User B's agent would inherit User
        // A's keys (or operator-level keys) from the shared backend process.
        ctx.stripSharedProviderEnv(env, task.ownerLogin);
        // QAIQ and OpenClaude share the hosted protocol, but OpenClaude must not inherit QAIQ's
        // Settings → AI Features credentials/base URL as an implicit model selection. Explicit
        // OpenClaude picks still receive their own binding below.
        const usesQaiqSettingsCatalog = agentUsesSettingsModelCatalog(task.agentId)
            || (!task.agentId && /\bqaiq\b/.test(task.command) && !/\bopenclaude\b/.test(task.command));
        if (usesQaiqSettingsCatalog) {
            ctx.applyProviderPreferenceEnv(env, task.ownerLogin);
        }
        const binding = ctx.resolveAgentBindingForTask(task);
        if (binding) {
            applyQaapQaiqModelEnv(env, binding);
            // Product rule: only QAIQ runs on a Settings API key. A Codex pick such as
            // `{ vendor: 'openai', modelId: 'gpt-…' }` must not receive the user's OpenAI key.
            if (usesQaiqSettingsCatalog) {
                applyQaapQaiqCredentialEnv(env, binding, ctx.preferenceReaderForOwner(task.ownerLogin));
            }
        }
        if (usesQaiqSettingsCatalog) {
            ctx.applyQaiqProviderEnv(env, task.command, binding);
        }
        if (ctx.isQaiqRunner(undefined, task.command)) {
            env.QAAP_HOSTED_AGENT = '1';
            // QAIQ's full-access mode bypasses its permission callbacks. Force every hosted
            // QAIQ shell through the versioned Qaap boundary so destructive commands remain
            // denied even in headless/bypass runs. The boundary loads the compiled guard and
            // fails closed when the package has not been compiled yet.
            env.CLAUDE_CODE_SHELL = findQaapRepositoryFile('scripts/qaap-guarded-bash.mjs', {
                directCandidate: path.resolve(__dirname, '../../../../scripts/qaap-guarded-bash.mjs'),
            }) ?? path.resolve(__dirname, '../../../../scripts/qaap-guarded-bash.mjs');
            // The hosted backend runs as root inside its container, where qaiq refuses
            // `--dangerously-skip-permissions` unless it detects a sandbox. The container IS the
            // sandbox, so opt in explicitly (qaiq honours IS_SANDBOX=1 as the root-bypass escape
            // hatch). Scoped to the qaiq child rather than set globally so it never leaks into
            // unrelated processes. Respect an operator override if one is already present.
            if (env.IS_SANDBOX === undefined) {
                env.IS_SANDBOX = '1';
            }
            // QAIQ retries a 429 up to 10 times with backoff by default. A daily free-tier cap (OpenRouter
            // `free-models-per-day`) is not transient: those 10 retries stalled a turn for 3–6 minutes before
            // it failed. Three retries still ride out a real burst. An operator override wins.
            if (env.OPENCLAUDE_MAX_RETRIES === undefined) {
                env.OPENCLAUDE_MAX_RETRIES = '3';
            }
        }
        // Harness-specific env (Claude Code's telemetry opt-out) and the permission env of a harness whose own default
        // allows every tool (OpenCode): both live in the harness adapters. The permission env follows the approval
        // protocol the command speaks, so a custom id running the OpenCode CLI is gated like OpenCode.
        QAAP_HARNESS_ADAPTER_REGISTRY.get(task.agentId).applyChildEnv(env, task);
        QAAP_HARNESS_ADAPTER_REGISTRY.forApprovalProtocol(task.command, task.agentId).applyPermissionEnv(env, task);
        ctx.applyHelperEnv(env, task.ownerLogin, task.id, task.autoApprove, task.cwd);
        // Last: no inherited (operator / tenant) key may bypass a harness's own sign-in.
        stripSignInOnlyAgentApiKeyEnv(env, resolveTaskHarnessId(task.agentId, task.command));
        return env;
}

export function applyOpenAiVendorCompatEnvExtracted(ctx: QaapAgentTaskRunnerContext, env: NodeJS.ProcessEnv, binding: QaapQaiqModelBinding): void {
        switch (binding.vendor) {
            case 'huggingface':
                ctx.applyHuggingfaceOpenAiCompatEnv(env);
                break;
            case 'openrouter':
                ctx.applyOpenRouterOpenAiCompatEnv(env);
                break;
            case 'nvidia':
                ctx.applyNvidiaOpenAiCompatEnv(env);
                break;
            default:
                break;
        }
}

export function applyQaiqProviderEnvExtracted(ctx: QaapAgentTaskRunnerContext, env: NodeJS.ProcessEnv, command: string, binding?: QaapQaiqModelBinding): void {
        if (!ctx.isQaiqRunner(undefined, command)) {
            return;
        }
        const usesThirdPartyProvider = (binding !== undefined && binding.provider !== 'anthropic')
            || command.includes('--provider openai')
            || command.includes('--provider gemini')
            || command.includes('--provider ollama')
            || command.includes('--provider mistral');
        if (usesThirdPartyProvider) {
            delete env.ANTHROPIC_API_KEY;
        }
        if (binding?.vendor === 'openrouter' || (!binding && command.includes('--provider openai') && env.OPENROUTER_API_KEY?.trim())) {
            ctx.applyOpenRouterOpenAiCompatEnv(env);
            env.CLAUDE_CODE_USE_OPENAI = '1';
        } else if (binding?.vendor === 'nvidia' || (!binding && command.includes('--provider openai') && env.NVIDIA_API_KEY?.trim() && !env.OPENROUTER_API_KEY?.trim())) {
            ctx.applyNvidiaOpenAiCompatEnv(env);
            env.CLAUDE_CODE_USE_OPENAI = '1';
        } else if (binding?.vendor === 'huggingface') {
            ctx.applyHuggingfaceOpenAiCompatEnv(env);
            env.CLAUDE_CODE_USE_OPENAI = '1';
        } else if (!binding && command.includes('--provider openai') && env.OPENAI_API_KEY?.trim()) {
            env.CLAUDE_CODE_USE_OPENAI = '1';
        } else if (binding?.provider === 'openai') {
            ctx.applyOpenAiVendorCompatEnv(env, binding);
            env.CLAUDE_CODE_USE_OPENAI = '1';
        } else {
            // Gemini, Ollama, Anthropic, Mistral — profile files must not force OpenAI mode.
            env.CLAUDE_CODE_USE_OPENAI = '0';
        }
}

export function applyProviderPreferenceEnvExtracted(ctx: QaapAgentTaskRunnerContext, env: NodeJS.ProcessEnv, ownerLogin?: string): void {
        const readPref = ctx.preferenceReaderForOwner(ownerLogin);
        // Settings win over inherited env: local runs keep the operator's env keys (see stripSharedProviderEnv)
        // only as a fallback for providers the user has not configured.
        for (const mapping of AGENT_ENV_PREFS) {
            const value = readPref(mapping.pref);
            // The Ollama host schema default is not a user choice (see providerHasByokCredential).
            if (typeof value === 'string' && value.trim() && !(mapping.env === 'OLLAMA_HOST' && value.trim() === OLLAMA_DEFAULT_HOST)) {
                env[mapping.env] = value.trim();
            }
        }
        ctx.applyOpenRouterOpenAiCompatEnv(env);
}

/**
 * The origin (`scheme://host:port`) an agent process uses to reach this backend's tool gate and helper
 * API. Loopback when the process runs on the backend itself. In a task sandbox loopback is the sandbox,
 * so the backend's address on the sandbox's network is used instead (the broker resolves it). Undefined
 * when that address is unknown: the caller then sends no URL and the gate fails closed.
 */
export function agentReachableOriginFor(helperApiUrl: string, sandbox: QaapTaskSandbox | undefined): string | undefined {
    const helper = new URL(helperApiUrl);
    if (!sandbox) {
        return helper.origin;
    }
    if (!sandbox.backendHost) {
        return undefined;
    }
    const host = sandbox.backendHost.includes(':') ? `[${sandbox.backendHost}]` : sandbox.backendHost;
    return `http://${host}:${helper.port}`;
}

/**
 * Adds the host of a non-loopback origin to NO_PROXY/no_proxy of an agent child env. Per-spawn env is
 * what the sandbox exec server applies on top of its own, so the value is fresh for every spawn. The
 * base list matches the sandbox's egress default, so the proxy's own exclusions survive.
 */
export function addAgentReachableNoProxy(env: NodeJS.ProcessEnv, origin: string): void {
    const host = new URL(origin).hostname.replace(/^\[|\]$/g, '');
    if (host === '127.0.0.1') {
        return;
    }
    const base = env.NO_PROXY ?? env.no_proxy ?? 'localhost,127.0.0.1,::1';
    const entries = base.split(',').map(entry => entry.trim()).filter(Boolean);
    if (!entries.includes(host)) {
        entries.push(host);
    }
    env.NO_PROXY = entries.join(',');
    env.no_proxy = env.NO_PROXY;
}

export function applyHelperEnvExtracted(ctx: QaapAgentTaskRunnerContext, env: NodeJS.ProcessEnv, ownerLogin?: string, parentTaskId?: string, autoApprove?: boolean, cwd?: string): boolean {
        if (!ctx.helperApiUrl) {
            return false;
        }
        const origin = ctx.resolveAgentReachableOrigin(cwd);
        if (!origin) {
            // Sandboxed without a reachable backend address: no helper URL, so no helper token either.
            return false;
        }
        // Seed the token bound to this task's owner so a spawned agent can only fan out
        // sub-tasks as its own user (the endpoint resolves the owner from the token).
        env.QAAP_TASK_TOKEN = ctx.helperTokenForOwner(ownerLogin);
        env.QAAP_TASK_API_URL = `${origin}${QAAP_AGENT_TASK_API_PATH}`;
        addAgentReachableNoProxy(env, origin);
        if (parentTaskId) {
            env.QAAP_TASK_PARENT_ID = parentTaskId;
        }
        if (autoApprove !== false) {
            env.QAAP_TASK_AUTO_APPROVE = '1';
        }
        prependPathEntryHelper(env, HELPER_BIN_DIR);
        return true;
}

export function markTaskBlockedExtracted(ctx: QaapAgentTaskRunnerContext, id: string, need?: string): QaapAgentTask | undefined {
        const task = ctx.tasks.get(id);
        if (!task || (task.state !== 'completed' && task.state !== 'completed_with_warnings')) {
            return undefined;
        }
        const blocked: QaapAgentTask = {
            ...task,
            state: 'blocked',
            closingReport: rebuildClosingReport(task, 'blocked', { blockedNeed: need }),
        };
        ctx.tasks.set(id, blocked);
        void ctx.persist();
        return blocked;
}

/**
 * Attach the turn's diff stats (measured by the conversation store at settle) to the closing
 * report of a settled task. No-op for a task without a report, i.e. not in a closing state.
 */
export function recordTaskClosingDiffExtracted(ctx: QaapAgentTaskRunnerContext, id: string, diff: QaapAgentClosingDiffSummary): QaapAgentTask | undefined {
        const task = ctx.tasks.get(id);
        if (!task?.closingReport) {
            return undefined;
        }
        const updated: QaapAgentTask = { ...task, closingReport: rebuildClosingReport(task, task.state, { diff }) };
        ctx.tasks.set(id, updated);
        void ctx.persist();
        return updated;
}

/** Re-fold the report from the task's own fields; amendments override what the old report carried. */
function rebuildClosingReport(task: QaapAgentTask, state: QaapAgentTaskState,
        amend: { readonly blockedNeed?: string; readonly diff?: QaapAgentClosingDiffSummary }): QaapAgentClosingReport | undefined {
        return buildAgentClosingReport({
            state,
            exitCode: task.exitCode,
            verification: task.verification,
            review: task.review,
            blockedNeed: amend.blockedNeed ?? task.closingReport?.blockedNeed,
            diff: amend.diff ?? task.closingReport?.diff,
        });
}

export function finishTaskExtracted(ctx: QaapAgentTaskRunnerContext, id: string, state: QaapAgentTaskState, exitCode: number | undefined): QaapAgentTask | undefined {
        const task = ctx.tasks.get(id);
        if (!task) {
            return undefined;
        }
        const worktreeFinishedFingerprint = task.worktreeBaselineFingerprint && task.agentId === 'shell'
            ? ctx.captureWorktreeFingerprint(task.cwd, task.worktreeBaselineFingerprint) : undefined;
        if (task.startedAt !== undefined && ctx.ownerMemorySettings?.(task.ownerLogin).learn !== false) {
            const saved = saveWorktreeProjectMemory(task.cwd, checkout =>
                ctx.isTrackedByGit(checkout, '.qaap/memory.md'));
            if (saved > 0) {
                ctx.appendAndFireOutput(id, `\n[qaap] Saved ${saved} project note(s) for later tasks in .qaap/memory.md.\n`);
            }
        }
        // The live verification phase only means something while the task runs; drop it on settle
        // (including a cancel mid-verification) so a finished task never reads as "verifying".
        const finished: QaapAgentTask = {
            ...task, state, exitCode, finishedAt: Date.now(), worktreeFinishedFingerprint, verificationPhase: undefined,
            closingReport: buildAgentClosingReport({ state, exitCode, verification: task.verification, review: task.review }),
        };
        ctx.tasks.set(id, finished);
        if (typeof ctx.logPath === 'function') {
            try {
                void flushTaskLog(ctx.logPath(id, task.ownerLogin));
            } catch {
                /* synthetic or invalid task ids have no log file */
            }
        }
        void ctx.persist();
        ctx.observability?.recordAgentCommandFinished(
            finished,
            state,
            exitCode,
            finished.startedAt === undefined ? undefined : finished.finishedAt! - finished.startedAt,
        );
        // 'completed'/'failed'/'interrupted' map to 'completed' for subscribers; 'cancelled' stays distinct.
        ctx.onDidChangeTaskEmitter.fire({
            type: state === 'cancelled' ? 'cancelled' : 'completed',
            task: finished,
        });
        if (isQaapAgentTaskFinished(state) && state !== 'cancelled') {
            void ctx.notifyCompletion(finished);
        }
        // A cancelled running process retains its concurrency slot through the graceful-stop
        // window; cancel() drains after that window. Queued cancellations drain immediately there.
        if (state !== 'cancelled') {
            ctx.drainQueuedTasks();
        }
        return finished;
}

export async function notifyCompletionExtracted(ctx: QaapAgentTaskRunnerContext, task: QaapAgentTask): Promise<void> {
        // Read before any await: the pause cause is only set while the `interrupted` settle runs.
        const pauseCause = task.state === 'interrupted' ? ctx.taskPauseCauses?.get(task.id) : undefined;
        // Deep-link target: the Work Hub session that spawned this task (when known),
        // so tapping the notification lands on the agent conversation, not a generic surface.
        const conversationId = ctx.conversationIdForTask?.(task.id);
        if (conversationId && ctx.suppressCompletionPushForConversation?.(conversationId)) {
            return;
        }
        // A model-fallback retry replaced this attempt: only the chain's final task notifies. Awaited
        // only while a decision is pending, so every other push still goes out without a tick of delay.
        const suppressed = ctx.suppressCompletionPushForTask?.(task);
        if (suppressed === true || (suppressed instanceof Promise && await suppressed)) {
            return;
        }
        const kind = ctx.automationTaskIds?.delete(task.id) ? 'automation' as const : 'finished' as const;
        const link = { route: 'conversation' as const, conversationId, cwd: task.cwd, userLogin: task.ownerLogin, kind };
        const asks = task.state === 'completed' || task.state === 'completed_with_warnings' ? ctx.taskAsksUser?.(task.id) : undefined;
        if (asks && await asks) {
            try {
                await ctx.webPush.notify({
                    title: nls.localize('theia/qaap/attentionPush/questionTitle', 'An agent has a question for you'),
                    // Not the question: a locked screen would show it.
                    body: nls.localize('theia/qaap/attentionPush/body', '{0} is waiting for you.', task.title.length > 80 ? `${task.title.slice(0, 77)}…` : task.title),
                    tag: `qaap-agent-task-${task.id}`,
                    ...link,
                    kind: 'attention',
                });
            } catch {
                /* push failure must not crash the runner */
            }
            return;
        }
        if (task.state === 'completed_with_warnings') {
            try {
                await ctx.webPush.notify({
                    title: 'Task finished — checks failing',
                    body: `${task.title} completed, but verification checks are still failing.`,
                    tag: `qaap-agent-task-${task.id}`,
                    ...link,
                });
            } catch {
                /* push failure must not crash the runner */
            }
            return;
        }
        const ok = task.state === 'completed';
        // The runner's no-output timer and the turn watchdog (idle, task cap, approval-wait cap) settle
        // `interrupted` here (restart recovery does not notify); name the cause only when it is known.
        const paused = task.state === 'interrupted';
        try {
            await ctx.webPush.notify({
                title: ok ? 'Task finished' : paused ? 'Task paused' : 'Task failed',
                body: ok ? `${task.title} completed.`
                    : paused ? describePausedTaskForPush(task.title, pauseCause)
                        : `${task.title} exited with code ${task.exitCode ?? 'unknown'}.`,
                tag: `qaap-agent-task-${task.id}`,
                ...link,
            });
        } catch {
            /* push failure must not crash the runner */
        }
}

/** Push body for a paused (`interrupted`) task: cause-specific when known, neutral otherwise. */
export function describePausedTaskForPush(title: string, pauseCause: QaapAgentTaskPauseCause | undefined): string {
    if (!pauseCause) {
        return nls.localize('qaap/agentTask/pausedPush', '{0} was paused. Continue picks it up again.', title);
    }
    return nls.localize(
        'qaap/agentTask/pausedPushWithReason',
        '{0} was paused. {1}',
        title,
        localizeAgentTurnTimeoutMessage(pauseCause.cause, pauseCause.limitMinutes),
    );
}

export async function readLogExtracted(ctx: QaapAgentTaskRunnerContext, id: string): Promise<string> {
        try {
            const logPath = ctx.logPath(id);
            await flushTaskLog(logPath);
            const stat = await fsp.stat(logPath);
            const handle = await fsp.open(logPath, 'r');
            try {
                const start = Math.max(0, stat.size - MAX_LOG_BYTES);
                const { buffer, bytesRead } = await handle.read({
                    buffer: Buffer.alloc(Math.min(stat.size, MAX_LOG_BYTES)),
                    position: start,
                });
                const text = buffer.subarray(0, bytesRead).toString('utf8');
                const raw = start > 0 ? `…(truncated)\n${text}` : text;
                return filterAgentProcessLogChunk(raw);
            } finally {
                await handle.close();
            }
        } catch {
            return '';
        }
}

/**
 * The one flush queued behind the running write, per runner. It has not built its index yet, so it
 * writes whatever state exists when it starts: every persist() that joins it is covered by that write.
 */
const queuedPersistFlushes = new WeakMap<QaapAgentTaskRunnerContext, Promise<void>>();

/**
 * Persists only dirty/deleted task rows (and `meta` when changed) to SQLite. Every call is chained
 * on `ctx.persistChain`, so flushes never overlap. While a flush is still queued, later calls join
 * it instead of queueing another, so a burst costs at most two flushes: the one already running and
 * one queued flush. A queued flush computes its delta when it starts, so the promise a caller gets
 * always resolves after a write that includes the state at the time of the call.
 */
export function persistExtracted(ctx: QaapAgentTaskRunnerContext): Promise<void> {
    if (ctx.recoveryState === 'loading' || ctx.recoveryState === 'failed') {
        return Promise.resolve();
    }
    const queuedFlush = queuedPersistFlushes.get(ctx);
    if (queuedFlush) {
        return queuedFlush;
    }
    const previous = ctx.persistChain ?? Promise.resolve();
    const flush: Promise<void> = previous
        .catch(() => undefined)
        .then(async () => {
            queuedPersistFlushes.delete(ctx);
            await runPersistedIndexFlush(ctx);
        });
    queuedPersistFlushes.set(ctx, flush);
    ctx.persistChain = flush;
    return flush;
}

async function runPersistedIndexFlush(ctx: QaapAgentTaskRunnerContext): Promise<void> {
    try {
        if (ctx.recoveryState === 'loading' || ctx.recoveryState === 'failed') {
            return;
        }
        flushTaskStoreDelta(ctx);
        const wasFailed = ctx.storageWriteFailed;
        ctx.storageWriteFailed = false;
        if (wasFailed) {
            ctx.drainQueuedTasks();
        }
    } catch (error: unknown) {
        ctx.storageWriteFailed = true;
        console.warn(`[qaap-agent-tasks] task storage write failed; new tasks and queue promotion are blocked: ${(error as Error)?.message ?? String(error)}`);
        scheduleStorageWriteRetry(ctx);
    }
}

/** Delay before a failed index write is retried on its own. */
const STORAGE_WRITE_RETRY_DELAY_MS = 5_000;
const pendingStorageWriteRetries = new WeakSet<QaapAgentTaskRunnerContext>();

/**
 * A failed write blocks create() for every caller (conversation turns included), and nothing else
 * persists while no task can start. Retry in the background so a transient failure clears itself.
 */
function scheduleStorageWriteRetry(ctx: QaapAgentTaskRunnerContext): void {
    if (pendingStorageWriteRetries.has(ctx)) {
        return;
    }
    pendingStorageWriteRetries.add(ctx);
    const timer = setTimeout(() => {
        pendingStorageWriteRetries.delete(ctx);
        if (ctx.storageWriteFailed) {
            void persistExtracted(ctx);
        }
    }, STORAGE_WRITE_RETRY_DELAY_MS);
    timer.unref?.();
}

export async function improveComposerPromptExtracted(ctx: QaapAgentTaskRunnerContext, options: {
        readonly prompt: string;
        readonly agentId: string;
        readonly agentModel?: QaapCreateAgentTaskQaiqModel;
        readonly cwd?: string;
        /** Requesting user: their own AI settings/keys drive the one-shot run, like a regular task. */
        readonly ownerLogin?: string;
    }): Promise<string> {
        if (ctx.preferenceService) {
            await ctx.preferenceService.ready;
        }
        const trimmed = options.prompt.trim();
        if (!trimmed) {
            throw new Error('Composer prompt is empty.');
        }
        const improveText = buildImproveComposerPromptRequest(trimmed);
        const agentId = ctx.resolveAgentId(improveText, options.agentId, options.ownerLogin);
        // The composer may still hold another agent's pick; the agent's own default beats a foreign model.
        const agentModel = options.agentModel && agentModelFitsAgent(agentId, options.agentModel, () => listNativeAgentModels(agentId, options.ownerLogin, antigravityBinFor(ctx, agentId)))
            ? options.agentModel
            : undefined;
        ctx.assertQaiqConfigured(agentId, options.ownerLogin, agentModel);
        // Same wait as a task start: a pending sign-in probe gets its budget before the guard decides.
        await ctx.awaitAgentSessionSettled(agentId, options.ownerLogin);
        ctx.assertAgentModelAccess(agentId, options.ownerLogin, agentModel);
        const detected = ctx.detectedAgents.get(agentId);
        if (!detected) {
            throw new Error(`Agent "${agentId}" is not available for prompt improvement.`);
        }
        const vars = ctx.buildTemplateVars(agentId, agentModel, {
            autoApprove: true,
            approvalPolicyId: 'approve-for-me',
        }, options.ownerLogin, options.cwd?.trim() || undefined);
        const template = detected.template
            .replace(/--output-format\s+\S+/g, '')
            .replace(/--include-partial-messages/g, '')
            .replace(/--verbose/g, '');
        const cwd = options.cwd?.trim() || process.cwd();
        const transported = buildPromptTransportCommand(
            template,
            improveText,
            agentId,
            detected,
            vars,
            promptOwnerFor(ctx.resolveAgentSpawnIdentity(cwd)),
        );
        const command = QAAP_HARNESS_ADAPTER_REGISTRY.get(agentId).applyApprovalPolicy(
            transported.command,
            {
                agentId,
                approvalPolicyId: 'approve-for-me',
                autoApprove: true,
                codexSupportsApproveForMe: detected.codexSupportsApproveForMe,
            },
        );
        const createdAt = Date.now();
        const task: QaapAgentTask = {
            id: 'composer-improve-prompt',
            title: 'Improve prompt',
            command,
            cwd,
            agentId,
            state: 'running',
            createdAt,
            startedAt: createdAt,
            autoApprove: true,
            ...(options.ownerLogin ? { ownerLogin: options.ownerLogin } : {}),
            ...(agentModel ? { agentModel, qaiqModel: agentModel } : {}),
        };
        const improveEnv = ctx.buildChildEnv(task);
        // Never a grant without a real folder: the backend's own cwd is not the user's workspace. Without
        // gate env Pi blocks its tools, which improving a prompt does not use.
        const releaseGate = options.cwd?.trim() ? ctx.applyOneShotToolGateEnv(improveEnv, task) : () => undefined;
        try {
            return await ctx.runOneShotCommand(
                command,
                cwd,
                improveEnv,
                agentId,
                COMPOSER_PROMPT_IMPROVE_SERVER_TIMEOUT_MS,
                transported.stdinPrompt,
                transported.promptTempDir,
            );
        } catch (error) {
            if (error instanceof QaapAgentCommandTimeoutError) {
                throw new ComposerPromptImproveTimeoutError();
            }
            throw error;
        } finally {
            releaseGate();
        }
}

/**
 * One-shot agent CLI call in a read-only workspace (write tools and shell denied where the
 * backend supports it, QAIQ in plan mode). Used by the goal loop evaluator. The model comes from
 * the owner's own settings via {@code resolveAgentModelForRequest} with the given task kind.
 */
export async function runReadOnlyOneShotPromptExtracted(ctx: QaapAgentTaskRunnerContext, options: {
        readonly prompt: string;
        readonly agentId: string;
        readonly cwd: string;
        readonly agentModel?: QaapCreateAgentTaskQaiqModel;
        readonly ownerLogin?: string;
        readonly taskKind?: QaapAgentTaskKind;
        readonly timeoutMs: number;
    }): Promise<string> {
        if (ctx.preferenceService) {
            await ctx.preferenceService.ready;
        }
        const prompt = options.prompt.trim();
        if (!prompt) {
            throw new Error('Prompt is empty.');
        }
        const agentId = ctx.resolveAgentId(prompt, options.agentId, options.ownerLogin);
        const detected = ctx.detectedAgents.get(agentId);
        if (!detected) {
            throw new Error(`Agent "${agentId}" is not available.`);
        }
        const agentModel = ctx.resolveAgentModelForRequest({
            prompt,
            cwd: options.cwd,
            agent: agentId,
            ...(options.agentModel ? { agentModel: options.agentModel } : {}),
            ...(options.taskKind ? { taskKind: options.taskKind } : {}),
        }, prompt, options.ownerLogin);
        ctx.assertQaiqConfigured(agentId, options.ownerLogin, agentModel);
        await ctx.awaitAgentSessionSettled(agentId, options.ownerLogin);
        ctx.assertAgentModelAccess(agentId, options.ownerLogin, agentModel);
        const vars = ctx.buildTemplateVars(agentId, agentModel, {
            autoApprove: true,
            approvalPolicyId: 'approve-for-me',
            interactionModeId: 'plan',
        }, options.ownerLogin, options.cwd);
        const template = detected.template
            .replace(/--output-format\s+\S+/g, '')
            .replace(/--include-partial-messages/g, '')
            .replace(/--verbose/g, '');
        const transported = buildPromptTransportCommand(template, prompt, agentId, detected, vars, promptOwnerFor(ctx.resolveAgentSpawnIdentity(options.cwd?.trim() || process.cwd())));
        const command = QAAP_HARNESS_ADAPTER_REGISTRY.get(agentId).applyApprovalPolicy(transported.command, {
            agentId,
            autoApprove: true,
            approvalPolicyId: 'approve-for-me',
            readOnlyWorkspace: true,
            codexSupportsApproveForMe: detected.codexSupportsApproveForMe,
        });
        const createdAt = Date.now();
        const task: QaapAgentTask = {
            id: 'goal-loop-evaluator',
            title: 'Goal loop evaluation',
            command,
            cwd: options.cwd,
            agentId,
            state: 'running',
            createdAt,
            startedAt: createdAt,
            autoApprove: true,
            ...(options.ownerLogin ? { ownerLogin: options.ownerLogin } : {}),
            ...(agentModel ? { agentModel, qaiqModel: agentModel } : {}),
        };
        const evaluatorEnv = ctx.buildChildEnv(task);
        const releaseGate = ctx.applyOneShotToolGateEnv(evaluatorEnv, task);
        try {
            return await ctx.runOneShotCommand(
                command,
                options.cwd,
                evaluatorEnv,
                agentId,
                options.timeoutMs,
                transported.stdinPrompt,
                transported.promptTempDir,
            );
        } finally {
            releaseGate();
        }
}
