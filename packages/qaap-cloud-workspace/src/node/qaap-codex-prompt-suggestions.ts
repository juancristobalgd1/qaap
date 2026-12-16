// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { ChildProcess } from 'child_process';
import { offerableQaapPromptSuggestion } from '@theia/qaap-shared-core/lib/common/qaap-prompt-suggestion';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import { quoteShellArg } from './qaap-agent-task-runner-utils';
import type { QaapCodexAppServerPool } from './qaap-codex-app-server-pool';

/** `0`/`false`/`off` disables Codex prompt suggestions; `1`/`true`/`on` also bypasses the unsupported-CLI cache. */
export const QAAP_CODEX_PROMPT_SUGGESTIONS_ENV = 'QAAP_CODEX_PROMPT_SUGGESTIONS';

/** Hard bound on the background `codex app-server` `thread/resume` + `thread/sample` round-trip. */
export const QAAP_CODEX_PROMPT_SUGGESTION_TIMEOUT_MS = 15_000;

/** Side-channel prompt sent to Codex `thread/sample` (read-only, MCP disabled, never mutates the thread). */
export const QAAP_CODEX_PROMPT_SUGGESTION_PROMPT =
    'Predict one short follow-up prompt the user is most likely to type next '
    + '(under 12 words, plain text, no quotes, no preamble, same language as the user). '
    + 'If nothing natural follows, reply with an empty string.';

/** JSON-RPC standard error code for an unknown method (older `codex` CLIs without `thread/sample`). */
const JSON_RPC_METHOD_NOT_FOUND = -32601;

const PRIVILEGED_EXACT_ENV_KEYS: ReadonlySet<string> = new Set([
    'QAAP_TASK_TOKEN',
    'QAAP_TASK_API_URL',
    'QAAP_TASK_PARENT_ID',
    'QAAP_TASK_AUTO_APPROVE',
]);

const PRIVILEGED_ENV_PREFIXES: readonly string[] = [
    'QAAP_GATE_',
    'QAAP_AGENT_DELEGATION_',
    'QAAP_PREVIEW_',
    'QAAP_TERMINAL_',
    'QAAP_GIT_',
    'QAAP_BG_',
];

/** Extracts the `thread_id` of a `codex exec --json` `thread.started` event line, if it is one. */
export function parseQaapCodexThreadStartedLine(line: string): string | undefined {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') || !trimmed.includes('"thread.started"')) {
        return undefined;
    }
    try {
        const record = JSON.parse(trimmed) as { type?: unknown; thread_id?: unknown; threadId?: unknown };
        if (record.type !== 'thread.started') {
            return undefined;
        }
        const raw = typeof record.thread_id === 'string' ? record.thread_id : typeof record.threadId === 'string' ? record.threadId : undefined;
        const id = raw?.trim();
        return id || undefined;
    } catch {
        return undefined;
    }
}

/** Collects the `thread.started` thread id of a Codex `--json` stdout stream, chunk by chunk. */
export class QaapCodexThreadIdWatcher {

    protected buffer = '';
    protected found: string | undefined;

    push(chunk: string): string | undefined {
        if (this.found !== undefined) {
            return undefined;
        }
        this.buffer += chunk;
        let newline = this.buffer.indexOf('\n');
        while (newline >= 0) {
            const line = this.buffer.slice(0, newline);
            this.buffer = this.buffer.slice(newline + 1);
            const id = parseQaapCodexThreadStartedLine(line);
            if (id !== undefined) {
                this.found = id;
                this.buffer = '';
                return id;
            }
            newline = this.buffer.indexOf('\n');
        }
        if (this.buffer.length > 1_000_000) {
            this.buffer = '';
        }
        return undefined;
    }

    get threadId(): string | undefined {
        return this.found;
    }
}

/** Whether Codex prompt suggestions are enabled by environment configuration. */
export function isCodexPromptSuggestionsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    const setting = env[QAAP_CODEX_PROMPT_SUGGESTIONS_ENV]?.trim().toLowerCase();
    return setting !== '0' && setting !== 'false' && setting !== 'off';
}

/**
 * Whether a Codex turn is eligible for a post-turn `thread/sample` prompt suggestion:
 * only attended person-started composer turns (not routines, delegated children, read-only,
 * or trivial conversational greetings).
 */
export function shouldWatchCodexPromptSuggestion(
    task: Pick<QaapAgentTask, 'startedByPerson' | 'interactiveQuestions' | 'delegationRole' | 'readOnlyWorkspace' | 'conversationalTurn'>,
    harnessId: string | undefined,
    env: NodeJS.ProcessEnv = process.env,
): boolean {
    return harnessId === 'codex'
        && (task.startedByPerson === true || task.interactiveQuestions === true)
        && task.delegationRole !== 'child'
        && task.readOnlyWorkspace !== true
        && task.conversationalTurn !== true
        && isCodexPromptSuggestionsEnabled(env);
}

/**
 * Remembers Codex binaries whose `codex app-server` rejected `thread/sample` as unknown (`-32601`),
 * so older CLIs (e.g. `0.144.5`) do not spawn an app-server after every turn. Setting
 * `QAAP_CODEX_PROMPT_SUGGESTIONS=1` bypasses the cache.
 */
export class QaapCodexPromptSuggestionSupport {

    static readonly shared = new QaapCodexPromptSuggestionSupport();

    protected readonly unsupportedBinaries = new Set<string>();

    isAllowed(binaryKey: string, env: NodeJS.ProcessEnv = process.env): boolean {
        if (!isCodexPromptSuggestionsEnabled(env)) {
            return false;
        }
        const setting = env[QAAP_CODEX_PROMPT_SUGGESTIONS_ENV]?.trim().toLowerCase();
        if (setting === '1' || setting === 'true' || setting === 'on') {
            return true;
        }
        return !this.unsupportedBinaries.has(binaryKey);
    }

    markUnsupported(binaryKey: string): void {
        this.unsupportedBinaries.add(binaryKey);
    }

    reset(): void {
        this.unsupportedBinaries.clear();
    }
}

/**
 * Sanitizes the turn's child env for the post-turn read-only `codex app-server` sample:
 * restores the owner's persistent `CODEX_HOME` (the temporary gate overlay has already been
 * disposed after harvesting `sessions/`) and strips all privileged Qaap gate/delegation/helper tokens.
 */
export function buildCodexPromptSuggestionEnv(
    childEnv: NodeJS.ProcessEnv,
    sourceCodexHome?: string,
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(childEnv)) {
        if (value === undefined) {
            continue;
        }
        if (PRIVILEGED_EXACT_ENV_KEYS.has(key) || PRIVILEGED_ENV_PREFIXES.some(prefix => key.startsWith(prefix))) {
            continue;
        }
        env[key] = value;
    }
    if (sourceCodexHome) {
        env.CODEX_HOME = sourceCodexHome;
    } else {
        delete env.CODEX_HOME;
    }
    return env;
}

export interface QaapCodexPromptSuggestionSampleOptions {
    readonly cwd: string;
    readonly threadId: string;
    readonly env: NodeJS.ProcessEnv;
    readonly codexBin?: string;
    readonly spawnAppServer: (command: string, options: {
        cwd: string;
        env: NodeJS.ProcessEnv;
        stdio: ('pipe' | 'ignore')[];
        detached?: boolean;
    }) => ChildProcess;
    readonly killProcessTree: (child: ChildProcess) => unknown;
    readonly timeoutMs?: number;
    readonly support?: QaapCodexPromptSuggestionSupport;
    /** Optional warm `codex app-server` pool; when provided, reuses an already-initialized worker. */
    readonly pool?: QaapCodexAppServerPool;
    /** Tenant / scope discriminator forwarded to {@link pool}. */
    readonly poolKey?: string;
}

interface JsonRpcErrorLike {
    readonly code?: number;
    readonly message?: string;
}

function isMethodNotFoundError(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
        return false;
    }
    const rpc = error as JsonRpcErrorLike;
    if (rpc.code === JSON_RPC_METHOD_NOT_FOUND) {
        return true;
    }
    return typeof rpc.message === 'string' && /method not found|unknown method|unsupported method/i.test(rpc.message);
}

/**
 * Asks `codex app-server` (`initialize` → `thread/resume` → `thread/sample`) for a predicted
 * follow-up prompt after a settled Codex turn. Runs strictly read-only with MCP disabled,
 * through the caller's tenant-isolated `spawnAppServer`, and never throws.
 */
export async function sampleCodexPromptSuggestion(options: QaapCodexPromptSuggestionSampleOptions): Promise<string | undefined> {
    const support = options.support ?? QaapCodexPromptSuggestionSupport.shared;
    const codexBin = options.codexBin?.trim() || 'codex';
    const binaryKey = codexBin;
    if (!support.isAllowed(binaryKey, options.env)) {
        return undefined;
    }
    const timeoutMs = Math.max(50, options.timeoutMs ?? QAAP_CODEX_PROMPT_SUGGESTION_TIMEOUT_MS);
    if (options.pool) {
        return sampleViaPooledAppServer(options, options.pool, support, binaryKey, codexBin, timeoutMs);
    }
    const command = codexBin === 'codex'
        ? 'codex app-server'
        : `${quoteShellArg(codexBin)} app-server`;
    let child: ChildProcess;
    try {
        child = options.spawnAppServer(command, {
            cwd: options.cwd,
            env: options.env,
            stdio: ['pipe', 'pipe', 'ignore'],
            detached: globalThis.process.platform === 'win32' ? undefined : true,
        });
    } catch {
        return undefined;
    }

    const pending = new Map<number, { resolve: (value: unknown) => void; reject: (reason: unknown) => void }>();
    let nextId = 1;
    let closed = false;

    const failAll = (reason: unknown): void => {
        if (closed) {
            return;
        }
        closed = true;
        for (const entry of pending.values()) {
            entry.reject(reason);
        }
        pending.clear();
    };

    const call = (method: string, params: Record<string, unknown>): Promise<unknown> => {
        if (closed || !child.stdin) {
            return Promise.reject(new Error('app-server closed'));
        }
        const id = nextId++;
        return new Promise((resolve, reject) => {
            pending.set(id, { resolve, reject });
            try {
                child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
            } catch (error) {
                pending.delete(id);
                reject(error);
            }
        });
    };

    let buffer = '';
    child.stdout?.on('data', chunk => {
        buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (line.startsWith('{')) {
                try {
                    const msg = JSON.parse(line) as { id?: unknown; result?: unknown; error?: unknown };
                    if (typeof msg.id === 'number' && pending.has(msg.id)) {
                        const entry = pending.get(msg.id)!;
                        pending.delete(msg.id);
                        if (msg.error !== undefined) {
                            entry.reject(msg.error);
                        } else {
                            entry.resolve(msg.result);
                        }
                    }
                } catch {
                    // Ignore malformed or non-JSON lines.
                }
            }
            newline = buffer.indexOf('\n');
        }
        if (buffer.length > 1_000_000) {
            buffer = '';
        }
    });
    child.on('error', error => failAll(error));
    child.on('close', () => failAll(new Error('app-server exited')));

    const timer = setTimeout(() => {
        failAll(new Error('codex prompt suggestion timed out'));
        if (child.exitCode === null && child.signalCode === null) {
            options.killProcessTree(child);
        }
    }, timeoutMs);
    timer.unref?.();

    try {
        await call('initialize', {
            clientInfo: { name: 'qaap', version: '0.1.0' },
            capabilities: { experimentalApi: true },
        });
        try {
            child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized' })}\n`);
        } catch {
            return undefined;
        }
        const resumed = await call('thread/resume', {
            threadId: options.threadId,
            cwd: options.cwd,
            sandbox: 'read-only',
            approvalPolicy: 'never',
            persistExtendedHistory: false,
        }) as { thread?: { turns?: Array<{ id?: unknown }> } } | undefined;
        const turns = resumed?.thread?.turns;
        const lastTurnId = Array.isArray(turns) && turns.length > 0 ? turns[turns.length - 1]?.id : undefined;
        if (typeof lastTurnId !== 'string' || !lastTurnId.trim()) {
            return undefined;
        }
        let sampled: { text?: unknown } | undefined;
        try {
            sampled = await call('thread/sample', {
                threadId: options.threadId,
                expectedTurnId: lastTurnId,
                disableMcp: true,
                stream: false,
                prompt: QAAP_CODEX_PROMPT_SUGGESTION_PROMPT,
            }) as { text?: unknown } | undefined;
        } catch (error) {
            if (isMethodNotFoundError(error)) {
                support.markUnsupported(binaryKey);
            }
            return undefined;
        }
        return offerableQaapPromptSuggestion(sampled?.text);
    } catch (error) {
        if (isMethodNotFoundError(error)) {
            support.markUnsupported(binaryKey);
        }
        return undefined;
    } finally {
        clearTimeout(timer);
        failAll(new Error('done'));
        try {
            child.stdin?.end();
        } catch {
            // Already closed.
        }
        if (child.exitCode === null && child.signalCode === null) {
            options.killProcessTree(child);
        }
    }
}

async function sampleViaPooledAppServer(
    options: QaapCodexPromptSuggestionSampleOptions,
    pool: QaapCodexAppServerPool,
    support: QaapCodexPromptSuggestionSupport,
    binaryKey: string,
    codexBin: string,
    timeoutMs: number,
): Promise<string | undefined> {
    const deadlineAt = Date.now() + timeoutMs;
    const remainingMs = (): number => Math.max(50, deadlineAt - Date.now());
    let lease: Awaited<ReturnType<QaapCodexAppServerPool['lease']>>;
    try {
        lease = await pool.lease({
            cwd: options.cwd,
            env: options.env,
            codexBin,
            poolKey: options.poolKey,
            spawnAppServer: options.spawnAppServer,
            killProcessTree: options.killProcessTree,
            initTimeoutMs: remainingMs(),
        });
    } catch {
        return undefined;
    }
    let keepWorker = false;
    let threadLoaded = false;
    try {
        const resumed = await lease.worker.call('thread/resume', {
            threadId: options.threadId,
            cwd: options.cwd,
            sandbox: 'read-only',
            approvalPolicy: 'never',
            persistExtendedHistory: false,
        }, remainingMs()) as { thread?: { turns?: Array<{ id?: unknown }> } } | undefined;
        threadLoaded = true;
        const turns = resumed?.thread?.turns;
        const lastTurnId = Array.isArray(turns) && turns.length > 0 ? turns[turns.length - 1]?.id : undefined;
        if (typeof lastTurnId !== 'string' || !lastTurnId.trim()) {
            keepWorker = true;
            return undefined;
        }
        let sampled: { text?: unknown } | undefined;
        try {
            sampled = await lease.worker.call('thread/sample', {
                threadId: options.threadId,
                expectedTurnId: lastTurnId,
                disableMcp: true,
                stream: false,
                prompt: QAAP_CODEX_PROMPT_SUGGESTION_PROMPT,
            }, remainingMs()) as { text?: unknown } | undefined;
            keepWorker = true;
        } catch (error) {
            if (isMethodNotFoundError(error)) {
                support.markUnsupported(binaryKey);
                keepWorker = true;
            }
            return undefined;
        }
        return offerableQaapPromptSuggestion(sampled?.text);
    } catch (error) {
        if (isMethodNotFoundError(error)) {
            support.markUnsupported(binaryKey);
        }
        return undefined;
    } finally {
        if (keepWorker && threadLoaded && lease.worker.isAlive()) {
            try {
                await lease.worker.call('thread/unsubscribe', {
                    threadId: options.threadId,
                }, Math.min(2_000, remainingMs()));
            } catch {
                // Unloading failed: discard the worker so loaded thread histories never accumulate.
                keepWorker = false;
            }
        }
        if (keepWorker && lease.worker.isAlive()) {
            lease.release();
        } else {
            lease.discard();
        }
    }
}
