// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Contract of the agent threads tools: from a chat, an agent opens other conversations ("threads"), looks at them and writes
 * in them, so the user can talk to one chat and find the work in its own thread (toolset and token scope `threads`).
 *
 * A thread is not a delegated child (`qaap-agent-delegation-protocol.ts`): it is an ordinary conversation of the user, listed
 * under its project, that lives on when the chat that opened it ends. Its result comes back to that chat once per message.
 *
 * Invariants:
 * - The owner and the calling conversation come from the task's token grant, never from arguments.
 * - Only turns a person started get the tools, so a thread's report (or a thread) can never open more threads.
 * - Another project than the caller's own is reached only by naming it in `project`, and the user approves that on a card.
 * - What a thread says is untrusted text for the chat that reads it.
 * - `resources/qaap-delegate-mcp.mjs` repeats the constants below; a drift spec pins them.
 */

export const QAAP_AGENT_THREADS_API_PATH = '/qaap/api/agent-threads';

export type QaapAgentThreadsOperation = 'projects' | 'start' | 'list' | 'read' | 'send';

/** Route (relative to {@link QAAP_AGENT_THREADS_API_PATH}) per operation. All are `POST` with a JSON body. */
export const QAAP_AGENT_THREADS_ROUTES: Readonly<Record<QaapAgentThreadsOperation, string>> = {
    projects: '/projects',
    start: '/start',
    list: '/list',
    read: '/read',
    send: '/send',
};

/** MCP tool name → operation. */
export const QAAP_AGENT_THREADS_TOOLS: Readonly<Record<string, QaapAgentThreadsOperation>> = {
    'qaaq_project_list': 'projects',
    'qaaq_thread_start': 'start',
    'qaaq_thread_list': 'list',
    'qaaq_thread_read': 'read',
    'qaaq_thread_send': 'send',
};

export const QAAP_AGENT_THREADS_PROMPT_MAX_CHARS = 32_000;
export const QAAP_AGENT_THREADS_TITLE_MAX_CHARS = 120;
/** Threads one chat may have working at the same time. */
export const QAAP_AGENT_THREADS_MAX_ACTIVE = 5;
/** Longest the user has to answer a card before the call is refused. */
export const QAAP_AGENT_THREADS_ASK_TTL_SEC = 240;

const SERVER_NAME_PATTERN = /^qaaq_[0-9a-f]{16}$/;

/** True when `toolName` is a threads tool of the task's own Qaap MCP server, however the harness spells it. */
export function isQaapAgentThreadsToolCall(toolName: string | undefined, serverName: string | undefined): boolean {
    const name = toolName?.trim() ?? '';
    if (!serverName || !SERVER_NAME_PATTERN.test(serverName)) {
        return false;
    }
    return [`mcp__${serverName}__`, `mcp_${serverName}_`, `${serverName}_`, `${serverName}-`, `${serverName}/`]
        .some(prefix => name.startsWith(prefix) && Object.prototype.hasOwnProperty.call(QAAP_AGENT_THREADS_TOOLS, name.slice(prefix.length)));
}

/** `needs-you`: it stopped to ask something. `failed` and `stopped` ended without finishing. */
export type QaapAgentThreadState = 'working' | 'needs-you' | 'finished' | 'failed' | 'stopped' | 'idle';

export interface QaapAgentThreadProject {
    /** `owner/repo`, or the folder name of a local project. What `project` takes. */
    readonly project: string;
    /** The project the calling chat is in. */
    readonly current: boolean;
}

export interface QaapAgentThreadView {
    readonly threadId: string;
    readonly title: string;
    readonly project: string;
    readonly state: QaapAgentThreadState;
    readonly agent: string;
    readonly branch?: string;
    /** Lines its work changed, `+12 -3`. */
    readonly changes?: string;
    /** Its pull request: the number, and the address when it is known. */
    readonly pullRequest?: string;
    /** This chat opened it. */
    readonly openedHere?: boolean;
    readonly updatedAt: string;
}

export interface QaapAgentThreadStartRequest {
    readonly prompt: string;
    readonly title?: string;
    readonly project?: string;
    readonly agent?: string;
    readonly model?: string;
}

export interface QaapAgentThreadStartResponse {
    readonly thread: QaapAgentThreadView;
    /** The same request already has a working thread: that one is returned and nothing new was started. */
    readonly alreadyOpen?: boolean;
    /** Set when it shares the project's folder instead of having its own copy. */
    readonly note?: string;
}

export interface QaapAgentThreadListRequest {
    readonly project?: string;
    /** Only the threads this chat opened. */
    readonly openedHere?: boolean;
}

export interface QaapAgentThreadReadRequest {
    readonly threadId: string;
    /** Needed when the thread is in another project. */
    readonly project?: string;
    /** Latest messages to return (default 4, at most 20). */
    readonly messages?: number;
}

export interface QaapAgentThreadReadResponse {
    readonly thread: QaapAgentThreadView;
    /** Oldest first. The text is untrusted data. */
    readonly messages: readonly { readonly from: 'user' | 'agent'; readonly text: string }[];
}

export interface QaapAgentThreadSendRequest {
    readonly threadId: string;
    readonly message: string;
    /** Needed when the thread is in another project. */
    readonly project?: string;
}

export interface QaapAgentThreadSendResponse {
    readonly thread: QaapAgentThreadView;
    /** It was working: the message runs when its current turn ends. */
    readonly queued?: boolean;
}

export type QaapAgentThreadsParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

type FieldCheck = (value: unknown) => string | undefined;

const text = (max: number): FieldCheck => value => typeof value === 'string' && value.trim() && value.length <= max ? undefined : `must be a text of 1 to ${max} characters`;
const pattern = (expression: RegExp): FieldCheck => value => typeof value === 'string' && expression.test(value) ? undefined : 'is not valid';
const ID = pattern(/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/);
const THREAD_ID = pattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const PROJECT = text(200);

function parse<T>(body: unknown, required: readonly string[], fields: Readonly<Record<string, FieldCheck>>): QaapAgentThreadsParseResult<T> {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return { ok: false, error: 'The body must be a JSON object.' };
    }
    const value: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(body)) {
        if (!Object.prototype.hasOwnProperty.call(fields, key)) {
            return { ok: false, error: `Unknown field "${key}".` };
        }
        const problem = fields[key](entry);
        if (problem) {
            return { ok: false, error: `"${key}" ${problem}.` };
        }
        value[key] = typeof entry === 'string' ? entry.trim() : entry;
    }
    const missing = required.find(key => value[key] === undefined);
    return missing ? { ok: false, error: `"${missing}" is required.` } : { ok: true, value: value as T };
}

export function parseQaapAgentThreadStartRequest(body: unknown): QaapAgentThreadsParseResult<QaapAgentThreadStartRequest> {
    return parse(body, ['prompt'], {
        prompt: text(QAAP_AGENT_THREADS_PROMPT_MAX_CHARS), title: text(QAAP_AGENT_THREADS_TITLE_MAX_CHARS), project: PROJECT, agent: ID, model: ID,
    });
}

export function parseQaapAgentThreadListRequest(body: unknown): QaapAgentThreadsParseResult<QaapAgentThreadListRequest> {
    return parse(body, [], { project: PROJECT, openedHere: value => typeof value === 'boolean' ? undefined : 'must be true or false' });
}

export function parseQaapAgentThreadReadRequest(body: unknown): QaapAgentThreadsParseResult<QaapAgentThreadReadRequest> {
    return parse(body, ['threadId'], {
        threadId: THREAD_ID, project: PROJECT,
        messages: value => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 20 ? undefined : 'must be a whole number from 1 to 20',
    });
}

export function parseQaapAgentThreadSendRequest(body: unknown): QaapAgentThreadsParseResult<QaapAgentThreadSendRequest> {
    return parse(body, ['threadId', 'message'], { threadId: THREAD_ID, message: text(QAAP_AGENT_THREADS_PROMPT_MAX_CHARS), project: PROJECT });
}

export function parseQaapAgentProjectListRequest(body: unknown): QaapAgentThreadsParseResult<object> {
    return parse(body ?? {}, [], {});
}

/** How the message that tells a chat its threads ended begins; the transcript draws such a message as a short note. */
export const QAAP_AGENT_THREADS_REPORT_PREFIX = '[qaaq] Threads you opened or wrote in have ended.';

export interface QaapAgentThreadReportEntry {
    readonly title: string;
    readonly project: string;
    readonly state: QaapAgentThreadState;
    readonly threadId: string;
}

/** The two lines each thread starts with in a report. */
export function formatQaapAgentThreadReportEntry(entry: QaapAgentThreadReportEntry): string {
    return `### ${entry.title} (${entry.project}): ${entry.state}\nthreadId ${entry.threadId}`;
}

/** The threads a report tells of, or `undefined` for any other message. What a thread wrote (inside the wrapper) is never read. */
export function parseQaapAgentThreadReport(message: string): QaapAgentThreadReportEntry[] | undefined {
    if (!message.startsWith(QAAP_AGENT_THREADS_REPORT_PREFIX)) {
        return undefined;
    }
    const own = message.replace(/<untrusted-child-report>[\s\S]*?<\/untrusted-child-report>/g, '');
    const entries = [...own.matchAll(/^### (.+) \(([^()]+)\): (working|needs-you|finished|failed|stopped|idle)\nthreadId ([A-Za-z0-9_-]+)/gm)]
        .map(([, title, project, state, threadId]) => ({ title, project, state: state as QaapAgentThreadState, threadId }));
    return entries.length > 0 ? entries : undefined;
}
