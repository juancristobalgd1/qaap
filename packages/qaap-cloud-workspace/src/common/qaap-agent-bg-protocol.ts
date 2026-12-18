// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Protocol shared between the `qaaq-bg` agent CLI (`resources/qaaq-bg.mjs`) and the backend
 * `QaapAgentBgEndpoint`. An agent presents a per-task `bg`-scoped token (0600 file) to have the Qaap
 * backend run a long command (dependency install, build, test suite) as a background job. The backend
 * owns the process, so the turn-end reap of the agent's process group never kills it, and resumes the
 * agent with the exit code and log tail when it finishes.
 */

export const QAAP_AGENT_BG_API_PATH = '/qaap/api/agent-bg';
export const QAAP_AGENT_BG_TOKEN_HEADER = 'x-qaap-bg-token';
export const QAAP_AGENT_BG_URL_ENV = 'QAAP_BG_URL';
export const QAAP_AGENT_BG_TOKEN_FILE_ENV = 'QAAP_BG_TOKEN_FILE';

export const QAAP_AGENT_BG_ROUTES = {
    run: '/run',
    status: '/status',
    logs: '/logs',
    stop: '/stop',
} as const;

export type QaapAgentBgOperation = keyof typeof QAAP_AGENT_BG_ROUTES;

/** Longest command accepted by `qaaq-bg run`. */
export const QAAP_AGENT_BG_MAX_COMMAND_CHARS = 4000;
/** Running jobs one conversation may have at once. */
export const QAAP_AGENT_BG_MAX_RUNNING_PER_CONVERSATION = 3;
/** Running jobs one backend may have at once. */
export const QAAP_AGENT_BG_MAX_RUNNING_PER_BACKEND = 10;
/** A job is terminated after this long. */
export const QAAP_AGENT_BG_MAX_LIFETIME_MS = 120 * 60 * 1000;
/** Grace between SIGTERM and SIGKILL when a job is stopped or times out. */
export const QAAP_AGENT_BG_KILL_GRACE_MS = 3000;
/** Bytes written to a job's log before further output is discarded. */
export const QAAP_AGENT_BG_MAX_LOG_BYTES = 10 * 1024 * 1024;
/** Default and maximum lines returned by `qaaq-bg logs`. */
export const QAAP_AGENT_BG_DEFAULT_LOG_LINES = 100;
export const QAAP_AGENT_BG_MAX_LOG_LINES = 2000;

/** Opt out with `QAAP_AGENT_BG_CLI=0|false|off|no`. Default on. */
export function isQaapAgentBgCliEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return !/^(0|false|off|no)$/i.test(env.QAAP_AGENT_BG_CLI?.trim() ?? '');
}

export type QaapAgentBgParseResult<T> =
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly message: string };

/** Validates the body of `POST /run`: `{ command: string }`. */
export function parseQaapAgentBgRunRequest(raw: unknown): QaapAgentBgParseResult<{ readonly command: string }> {
    if (!raw || typeof raw !== 'object') {
        return { ok: false, message: 'Request body must be a JSON object.' };
    }
    const command = (raw as Record<string, unknown>).command;
    if (typeof command !== 'string' || !command.trim()) {
        return { ok: false, message: 'A command is required: qaaq-bg run -- <command>.' };
    }
    if (command.length > QAAP_AGENT_BG_MAX_COMMAND_CHARS) {
        return { ok: false, message: `The command must be at most ${QAAP_AGENT_BG_MAX_COMMAND_CHARS} characters.` };
    }
    if (command.includes('\0')) {
        return { ok: false, message: 'The command must not contain NUL characters.' };
    }
    return { ok: true, value: { command: command.trim() } };
}

/** Validates a job id (`bg-<n>`). */
export function isQaapAgentBgJobId(value: unknown): value is string {
    return typeof value === 'string' && /^bg-[1-9][0-9]{0,8}$/.test(value);
}
