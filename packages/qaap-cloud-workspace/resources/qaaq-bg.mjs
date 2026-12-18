#!/usr/bin/env node
// Qaap sealed agent background-job CLI (`qaaq-bg`): runs a long command (dependency install, build,
// test suite) as a background job owned by the Qaap backend. Processes an agent backgrounds itself
// (`&`, nohup, setsid) are killed when its turn ends; a qaaq-bg job keeps running, shows in the
// conversation, and Qaap resumes the agent with its exit code and log tail when it finishes.
//
// Dependency-free (Node >= 22 built-ins only) so it runs from `resources/` without workspace node_modules.
//
// Credentials come from QAAP_BG_URL + QAAP_BG_TOKEN_FILE (0600 file; never a raw token in env).
// Exit codes: 0 ok, 2 error.

import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const BG_API_PATH = '/qaap/api/agent-bg';
export const BG_TOKEN_HEADER = 'x-qaap-bg-token';
export const BG_URL_ENV = 'QAAP_BG_URL';
export const BG_TOKEN_FILE_ENV = 'QAAP_BG_TOKEN_FILE';
export const BG_EXIT_OK = 0;
export const BG_EXIT_ERROR = 2;
export const BG_ROUTES = Object.freeze({
    run: '/run',
    status: '/status',
    logs: '/logs',
    stop: '/stop',
});

const USAGE = [
    'Usage: qaaq-bg <command> [options]',
    '',
    'Commands:',
    '  run -- <command...>      Start <command> as a background job (runs via /bin/sh -c in the task directory)',
    '  run "<command>"          Same, with the command as one shell string',
    '  watch -- <command...>    Wait for an external event (a CI run, a deploy, a URL) as a watcher; same syntax as run',
    '  watch "<command>"        Same, with the command as one shell string',
    '  status [<id>]            Show this conversation\'s background jobs and watchers (JSON)',
    '  logs <id> [--tail <n>]   Print the last <n> lines of a job\'s log (default 100)',
    '  stop <id>                Stop a running job or watcher (its whole process group)',
    '',
    'End your turn right after `run` or `watch`: Qaap resumes you automatically with the exit code and log tail',
    'when it finishes. Do not poll (no sleep loops, no qaaq_task_wait) and do not guess how long it',
    'takes. Jobs are limited to 3 running per conversation and 120 minutes each; watchers to 3 running per',
    'conversation and 6 hours each, and they do not use job slots.',
].join('\n');

const JOB_ID = /^bg-[1-9][0-9]{0,8}$/;
const SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** POSIX-quotes one argv word for `/bin/sh -c` (safe words pass through unchanged). */
export function quoteShellWord(word) {
    if (word === '') {
        return '\'\'';
    }
    return SAFE_WORD.test(word) ? word : `'${word.replace(/'/g, '\'\\\'\'')}'`;
}

function requireJobId(value, cmd) {
    if (!value) {
        throw new Error(`qaaq-bg ${cmd} requires a job id (e.g. bg-1).`);
    }
    if (!JOB_ID.test(value)) {
        throw new Error(`Invalid job id "${value}". Job ids look like bg-1.`);
    }
    return value;
}

/** Parses CLI argv (excluding node + script path) into `{ operation, body }` or `{ help: true }`. */
export function parseBgCliArgs(argv) {
    const args = Array.isArray(argv) ? [...argv] : [];
    const cmd = args.shift();
    if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
        return { help: true };
    }
    if (cmd === 'run' || cmd === 'watch') {
        let words;
        if (args[0] === '--') {
            words = args.slice(1);
        } else if (args[0] === '--help' || args[0] === '-h') {
            return { help: true };
        } else {
            words = args;
        }
        if (words.length === 0) {
            throw new Error(`qaaq-bg ${cmd} requires a command: qaaq-bg ${cmd} -- <command...>.`);
        }
        // One word is a shell string as typed (`run "npm install && npm test"`); several words are argv
        // and are quoted so `/bin/sh -c` sees exactly them.
        const command = words.length === 1 ? words[0] : words.map(quoteShellWord).join(' ');
        if (!command.trim()) {
            throw new Error(`qaaq-bg ${cmd} requires a non-empty command.`);
        }
        // A watcher goes through the run route with its kind; a plain run sends no kind (the backend default).
        return { operation: 'run', body: cmd === 'watch' ? { command, kind: 'watch' } : { command } };
    }
    if (cmd === 'status') {
        if (args.length > 1) {
            throw new Error('qaaq-bg status takes at most one job id.');
        }
        return { operation: 'status', body: args[0] ? { id: requireJobId(args[0], 'status') } : {} };
    }
    if (cmd === 'logs') {
        let id;
        let tail;
        for (let i = 0; i < args.length; i++) {
            const arg = args[i];
            if (arg === '--tail' || arg === '-n') {
                const value = args[++i];
                const parsed = Number.parseInt(value ?? '', 10);
                if (!Number.isInteger(parsed) || parsed <= 0 || String(parsed) !== String(value).trim()) {
                    throw new Error(`Invalid value for ${arg}: expected a positive integer.`);
                }
                tail = parsed;
            } else if (!id) {
                id = arg;
            } else {
                throw new Error(`Unexpected argument "${arg}" for qaaq-bg logs.`);
            }
        }
        return { operation: 'logs', body: { id: requireJobId(id, 'logs'), ...(tail ? { tail } : {}) } };
    }
    if (cmd === 'stop') {
        if (args.length !== 1) {
            throw new Error('qaaq-bg stop takes exactly one job id.');
        }
        return { operation: 'stop', body: { id: requireJobId(args[0], 'stop') } };
    }
    throw new Error(`Unknown command "${cmd}". Expected run, watch, status, logs or stop.`);
}

function readCredentials(env) {
    const baseUrl = (env[BG_URL_ENV] || '').trim().replace(/\/+$/, '');
    const tokenFile = (env[BG_TOKEN_FILE_ENV] || '').trim();
    if (!baseUrl || !tokenFile) {
        throw new Error(`Missing ${BG_URL_ENV} or ${BG_TOKEN_FILE_ENV}. Run qaaq-bg inside a Qaap agent turn.`);
    }
    const token = readFileSync(tokenFile, 'utf8').trim();
    if (!token) {
        throw new Error(`Empty token file at ${tokenFile}.`);
    }
    return { baseUrl, token };
}

function formatSuccess(operation, payload) {
    if (operation === 'logs' && typeof payload?.log === 'string') {
        return payload.log.endsWith('\n') || payload.log === '' ? payload.log : `${payload.log}\n`;
    }
    if (operation === 'run' && payload?.job) {
        const job = payload.job;
        const started = job.kind === 'watch' ? `Started watcher ${job.id}` : `Started background job ${job.id}`;
        return [
            `${started}: ${job.command}`,
            `Read its output with: qaaq-bg logs ${job.id}   (status: qaaq-bg status ${job.id})`,
            'End your turn now. Qaap resumes you automatically with the exit code and log tail when it finishes:',
            'do not wait, sleep or poll for it, and do not estimate how long it will take.',
            '',
        ].join('\n');
    }
    return `${JSON.stringify(payload, null, 2)}\n`;
}

/** Executes one CLI invocation and returns `{ exitCode, stdout, stderr }` (injectable for tests). */
export async function runBgCli(argv, deps = {}) {
    const env = deps.env ?? process.env;
    const fetchImpl = deps.fetch ?? globalThis.fetch;
    const fail = message => ({ exitCode: BG_EXIT_ERROR, stdout: '', stderr: `qaaq-bg: ${message}\n` });
    let parsed;
    try {
        parsed = parseBgCliArgs(argv);
    } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
    }
    if (parsed.help) {
        return { exitCode: BG_EXIT_OK, stdout: `${USAGE}\n`, stderr: '' };
    }
    let creds;
    try {
        creds = readCredentials(env);
    } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
    }
    const url = `${creds.baseUrl}${BG_API_PATH}${BG_ROUTES[parsed.operation]}`;
    let response;
    let text = '';
    try {
        response = await fetchImpl(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                [BG_TOKEN_HEADER]: creds.token,
            },
            body: JSON.stringify(parsed.body),
        });
        text = await response.text();
    } catch (error) {
        return fail(`request failed (${error instanceof Error ? error.message : String(error)})`);
    }
    let payload;
    try {
        payload = text ? JSON.parse(text) : {};
    } catch {
        payload = { error: text || `HTTP ${response.status}` };
    }
    if (!response.ok) {
        const message = typeof payload?.error === 'string' && payload.error.trim()
            ? payload.error.trim()
            : `HTTP ${response.status}`;
        return fail(message);
    }
    return { exitCode: BG_EXIT_OK, stdout: formatSuccess(parsed.operation, payload), stderr: '' };
}

function isDirectEntry() {
    if (!process.argv[1]) {
        return false;
    }
    try {
        return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
    } catch {
        return false;
    }
}

if (isDirectEntry()) {
    const result = await runBgCli(process.argv.slice(2));
    if (result.stdout) {
        process.stdout.write(result.stdout);
    }
    if (result.stderr) {
        process.stderr.write(result.stderr);
    }
    process.exit(result.exitCode);
}
