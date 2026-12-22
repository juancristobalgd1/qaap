#!/usr/bin/env node
// Qaap sealed secret CLI (`qaaq-secret`): runs one command with the values of secret refs the user typed into
// Qaap's private card (the `request_secret` tool), so a secret reaches the command but never the chat, the
// transcript, the logs or the model. Refs are one-use: `consume` on the backend deletes the values it returns.
//
// Dependency-free (Node >= 22 built-ins only) so it runs from `resources/` without workspace node_modules.
//
// Credentials come from QAAP_VAULT_URL + QAAP_VAULT_TOKEN_FILE (0600 file, read once; never a raw token in env).
// Exit codes: the command's own code (128 + signal number when it was killed by a signal), 2 for an error of this
// CLI (its message on stderr never contains a value), 127 when the command cannot be started. `request` and `wait`
// (the request flow of the agent's private secret card) exit 0 with the refs, 3 while the user has not answered yet.

import { spawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------------------------
// Protocol constants. DUPLICATED from src/common/qaap-agent-secret-protocol.ts (and the delegation
// header) because this file must stay dependency-free. src/node/qaaq-secret-cli.spec.ts fails if any drifts.
// ---------------------------------------------------------------------------------------------

/** HTTP base path of the agent secret API (QAAP_AGENT_SECRET_API_PATH). */
export const SECRET_API_PATH = '/qaap/api/agent-secret';
/** The CLI's route (QAAP_AGENT_SECRET_ROUTES.consume). */
export const SECRET_CONSUME_ROUTE = '/consume';
/** Header carrying the per-task CLI token (scope `secret-consume`). Same header name as delegation. */
export const SECRET_TOKEN_HEADER = 'x-qaap-delegation-token';
export const SECRET_URL_ENV = 'QAAP_VAULT_URL';
export const SECRET_TOKEN_FILE_ENV = 'QAAP_VAULT_TOKEN_FILE';
export const SECRET_FILE_DIR_ENV = 'QAAP_VAULT_FILE_DIR';
/** `qsr_` + 32 lowercase hex chars (QAAP_SECRET_REF_PATTERN). */
export const SECRET_REF_PATTERN = /^qsr_[0-9a-f]{32}$/;
/** The `request` route (QAAP_AGENT_SECRET_ROUTES.start): parks a request and answers at once with its id. */
export const SECRET_REQUEST_START_ROUTE = '/request-start';
/** The `wait` route (QAAP_AGENT_SECRET_ROUTES.wait): blocks up to waitSec for the user's answer. */
export const SECRET_REQUEST_WAIT_ROUTE = '/request-wait';
/** Longest single wait block (QAAP_SECRET_WAIT_MAX_SEC). */
export const SECRET_WAIT_MAX_SEC = 25;
/** How long `request` and `wait` keep waiting by default (QAAP_SECRET_CLI_DEFAULT_MAX_WAIT_SEC). */
export const SECRET_CLI_DEFAULT_MAX_WAIT_SEC = 40;
/** Exit code of `request` and `wait` while the user has not answered yet (QAAP_SECRET_CLI_EXIT_PENDING). */
export const SECRET_EXIT_PENDING = 3;
/** A request id from `request-start`: 32 lowercase hex characters (QAAP_SECRET_REQUEST_ID_PATTERN). */
export const SECRET_REQUEST_ID_PATTERN = /^[0-9a-f]{32}$/;
/** Field name of `--field` (QAAP_SECRET_FIELD_NAME_PATTERN). */
export const SECRET_FIELD_NAME_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
/** Most fields one request may list (QAAP_SECRET_MAX_FIELDS). */
export const SECRET_MAX_FIELDS = 8;
/** Largest seconds value of `--timeout` and `--max-wait` (the backend clamps the request timeout itself). */
export const SECRET_CLI_MAX_SECONDS = 600;

// ---------------------------------------------------------------------------------------------
// CLI-only settings (not part of the protocol)
// ---------------------------------------------------------------------------------------------

/** Environment variable names the CLI refuses to set for the command (they change how it runs). */
export const SECRET_ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Values shorter than this are not redacted from output (too many false positives). */
export const SECRET_REDACT_MIN_LENGTH = 4;
export const SECRET_REDACTION = '[secret]';
export const SECRET_EXIT_ERROR = 2;
export const SECRET_EXIT_NOT_STARTED = 127;

const USAGE = [
    'Usage: qaaq-secret request --label TEXT --reason TEXT [--placeholder TEXT] [--field name:Label[:plain]]... [--timeout SEC] [--max-wait SEC]',
    '       qaaq-secret wait REQUEST_ID [--max-wait SEC]',
    '       qaaq-secret exec [--stdin REF] [--env NAME=REF]... [--file NAME=REF]... -- <command> [args...]',
    '       qaaq-secret --help',
    '',
    'request asks the user, in Qaap, for one value per --field (a masked input; :plain for a non-secret such as an email)',
    'and prints the one-use refs as JSON. If the user has not answered within --max-wait seconds (default 40), it prints',
    '{"status":"pending","requestId":...,"next":"qaaq-secret wait <id>"} and exits 3: run that wait command until it prints the refs.',
    'wait REQUEST_ID keeps waiting for a request printed by request. Each answer is delivered once.',
    'Runs <command> with the values of secret refs the user entered in Qaap (request_secret). Each ref works once.',
    '  --stdin REF       the value goes to the command\'s stdin, followed by a newline (e.g. sudo -S -p \'\' <cmd>)',
    '  --env NAME=REF    the value is the environment variable NAME of the command',
    '  --file NAME=REF   the value goes to a 0400 file in a private temporary directory; NAME is its path, and',
    '                    the directory is deleted when the command exits',
    'At least one ref is required; at most one --stdin. Output is printed with every secret value replaced by [secret].',
    'Exit code of exec: the command\'s own code; 2 for an error of qaaq-secret; 127 when the command cannot start.',
    'Exit code of request and wait: 0 with the refs; 3 while the user has not answered; 2 for an error (cancelled, expired, unknown id).',
].join('\n');

const REQUEST_OPTIONS = new Set(['--label', '--reason', '--placeholder', '--field', '--timeout', '--max-wait']);

/** Whether the command may not receive a variable of this name (it would change how it is run). */
function isForbiddenEnvName(name) {
    return name === 'PATH' || name === 'HOME' || name === 'NODE_OPTIONS'
        || name.startsWith('LD_') || name.startsWith('DYLD_');
}

function requireRef(value, flag) {
    if (typeof value !== 'string' || !SECRET_REF_PATTERN.test(value)) {
        throw new Error(`${flag} needs a secret ref (qsr_ and 32 hex characters).`);
    }
    return value;
}

function parseBinding(value, flag) {
    if (typeof value !== 'string' || value.indexOf('=') < 0) {
        throw new Error(`${flag} expects NAME=REF.`);
    }
    const separator = value.indexOf('=');
    const name = value.slice(0, separator);
    if (!SECRET_ENV_NAME_PATTERN.test(name) || isForbiddenEnvName(name)) {
        throw new Error(`${flag} needs a variable name of letters, digits and _ that is not PATH, HOME, NODE_OPTIONS, LD_* or DYLD_*.`);
    }
    return { name, ref: requireRef(value.slice(separator + 1), flag) };
}

/** Whether a value is one line: the protocol refuses control characters in labels and reasons. */
function isSingleLine(value) {
    return typeof value === 'string' && value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value);
}

/** Parses a seconds option: whole seconds from 1 to SECRET_CLI_MAX_SECONDS. Never echoes the value. */
function parseWholeSeconds(value, flag) {
    const seconds = typeof value === 'string' && /^\d{1,6}$/.test(value) ? Number(value) : 0;
    if (seconds < 1 || seconds > SECRET_CLI_MAX_SECONDS) {
        throw new Error(`${flag} needs whole seconds from 1 to ${SECRET_CLI_MAX_SECONDS}.`);
    }
    return seconds;
}

/** Parses `--field name:Label` or `--field name:Label:plain` (a non-secret value, shown as plain text). */
function parseFieldSpec(value) {
    const text = typeof value === 'string' ? value : '';
    const separator = text.indexOf(':');
    const name = separator < 0 ? '' : text.slice(0, separator);
    let label = separator < 0 ? '' : text.slice(separator + 1);
    let secret = true;
    if (label.endsWith(':plain')) {
        secret = false;
        label = label.slice(0, -':plain'.length);
    }
    if (!SECRET_FIELD_NAME_PATTERN.test(name) || !isSingleLine(label)) {
        // Never echo the value: it may be a secret pasted by mistake.
        throw new Error('--field needs name:Label (name: lowercase letters, digits and _, starting with a letter; add :plain for a value that is not secret).');
    }
    return { name, label: label.trim(), secret };
}

/** Parses the options of `request` into `{ kind: 'request', body, maxWaitSec }` (body: a QaapSecretRequestInput). */
function parseRequestArgs(rest) {
    const seen = new Set();
    const fields = [];
    const options = {};
    let maxWaitSec = SECRET_CLI_DEFAULT_MAX_WAIT_SEC;
    for (let index = 0; index < rest.length; index++) {
        const flag = rest[index];
        if (flag === '--help' || flag === '-h') {
            return { help: true };
        }
        // Never echo an unknown argument: a value pasted by mistake must not land in the transcript.
        if (!REQUEST_OPTIONS.has(flag)) {
            throw new Error('Unknown option for qaaq-secret request.');
        }
        if (flag !== '--field' && seen.has(flag)) {
            throw new Error(`${flag} is given twice.`);
        }
        seen.add(flag);
        const value = rest[++index];
        if (value === undefined) {
            throw new Error(`${flag} needs a value.`);
        }
        if (flag === '--field') {
            fields.push(parseFieldSpec(value));
        } else if (flag === '--max-wait') {
            maxWaitSec = parseWholeSeconds(value, flag);
        } else if (flag === '--timeout') {
            options.timeoutSec = parseWholeSeconds(value, flag);
        } else if (flag === '--label') {
            options.label = value;
        } else if (flag === '--reason') {
            options.reason = value;
        } else {
            options.placeholder = value;
        }
    }
    if (!isSingleLine(options.label) || !isSingleLine(options.reason)) {
        throw new Error('request needs --label and --reason, one line each.');
    }
    if (options.placeholder !== undefined && !isSingleLine(options.placeholder)) {
        throw new Error('--placeholder must be one line.');
    }
    if (fields.length > SECRET_MAX_FIELDS) {
        throw new Error(`request takes at most ${SECRET_MAX_FIELDS} --field options.`);
    }
    if (new Set(fields.map(field => field.name)).size !== fields.length) {
        throw new Error('Each --field needs a unique name.');
    }
    const body = {
        label: options.label,
        reason: options.reason,
        ...(options.placeholder !== undefined ? { placeholder: options.placeholder } : {}),
        ...(fields.length > 0 ? { fields } : {}),
        ...(options.timeoutSec !== undefined ? { timeoutSec: options.timeoutSec } : {}),
    };
    return { kind: 'request', body, maxWaitSec };
}

/** Parses `wait REQUEST_ID [--max-wait SEC]` into `{ kind: 'wait', requestId, maxWaitSec }`. */
function parseWaitArgs(rest) {
    const [requestId, ...options] = rest;
    if (requestId === '--help' || requestId === '-h') {
        return { help: true };
    }
    // Never echo the id: a value pasted by mistake must not land in the transcript.
    if (typeof requestId !== 'string' || !SECRET_REQUEST_ID_PATTERN.test(requestId)) {
        throw new Error('wait needs the request id that request printed (32 lowercase hex characters).');
    }
    let maxWaitSec = SECRET_CLI_DEFAULT_MAX_WAIT_SEC;
    let seen = false;
    for (let index = 0; index < options.length; index++) {
        const flag = options[index];
        if (flag === '--help' || flag === '-h') {
            return { help: true };
        }
        if (flag !== '--max-wait' || seen) {
            throw new Error('Unknown or repeated option for qaaq-secret wait.');
        }
        seen = true;
        maxWaitSec = parseWholeSeconds(options[++index], flag);
    }
    return { kind: 'wait', requestId, maxWaitSec };
}

/**
 * Parses CLI argv (excluding node + script path) into `{ help: true }`, `{ kind: 'request', ... }`,
 * `{ kind: 'wait', ... }` or `{ stdin, env, files, refs, command, args }` (exec). Throws an Error with a value-free
 * message on bad arguments.
 */
export function parseSecretCliArgs(argv) {
    const args = Array.isArray(argv) ? [...argv] : [];
    const cmd = args[0];
    if (cmd === undefined || cmd === '--help' || cmd === '-h' || cmd === 'help') {
        return { help: true };
    }
    if (cmd === 'request') {
        return parseRequestArgs(args.slice(1));
    }
    if (cmd === 'wait') {
        return parseWaitArgs(args.slice(1));
    }
    if (cmd !== 'exec') {
        // Never echo the argument: a value pasted by mistake must not land in the transcript.
        throw new Error('Unknown command. Expected exec, request or wait.');
    }
    let stdin;
    const env = [];
    const files = [];
    const names = new Set();
    let index = 1;
    for (; index < args.length; index++) {
        const arg = args[index];
        if (arg === '--') {
            break;
        }
        if (arg === '--help' || arg === '-h') {
            return { help: true };
        }
        if (arg === '--stdin') {
            if (stdin !== undefined) {
                throw new Error('qaaq-secret exec accepts at most one --stdin.');
            }
            stdin = requireRef(args[++index], '--stdin');
        } else if (arg === '--env' || arg === '--file') {
            const binding = parseBinding(args[++index], arg);
            if (names.has(binding.name)) {
                throw new Error(`The variable name ${binding.name} is used twice.`);
            }
            names.add(binding.name);
            (arg === '--env' ? env : files).push(binding);
        } else {
            // Never echo the argument: a value pasted by mistake must not land in the transcript.
            throw new Error('Unknown option for qaaq-secret exec.');
        }
    }
    if (index >= args.length) {
        throw new Error('qaaq-secret exec needs a command after --: qaaq-secret exec [options] -- <command> [args...].');
    }
    const command = args[index + 1];
    if (typeof command !== 'string' || !command.trim()) {
        throw new Error('qaaq-secret exec needs a command after --.');
    }
    const refs = [...new Set([stdin, ...env.map(binding => binding.ref), ...files.map(binding => binding.ref)].filter(ref => ref !== undefined))];
    if (refs.length === 0) {
        throw new Error('qaaq-secret exec needs at least one secret ref (--stdin, --env or --file).');
    }
    return { stdin, env, files, refs, command, args: args.slice(index + 2) };
}

/**
 * Replaces every occurrence of the given values (at least SECRET_REDACT_MIN_LENGTH bytes) with `[secret]` in a
 * byte stream. Values may be split across chunks: `push` keeps the last (longest value - 1) bytes back until the
 * next chunk decides, and `end` flushes them. Works on bytes, so a multibyte value matches whatever the chunk cuts.
 */
export function createSecretRedactor(values) {
    const secrets = [...new Set(values.filter(value => typeof value === 'string').map(value => Buffer.from(value, 'utf8')))]
        .filter(secret => secret.length >= SECRET_REDACT_MIN_LENGTH)
        .sort((a, b) => b.length - a.length);
    const longest = secrets.length > 0 ? secrets[0].length : 0;
    const replacement = Buffer.from(SECRET_REDACTION, 'utf8');
    let tail = Buffer.alloc(0);

    /** Redacts data[0..cut) and returns the output plus the unprocessed rest (a match may still reach past cut). */
    const scan = (data, cut) => {
        const pieces = [];
        let copied = 0;
        let index = 0;
        while (index < cut) {
            const hit = secrets.find(secret => data[index] === secret[0]
                && index + secret.length <= data.length
                && data.subarray(index, index + secret.length).equals(secret));
            if (hit) {
                pieces.push(data.subarray(copied, index), replacement);
                index += hit.length;
                copied = index;
            } else {
                index++;
            }
        }
        pieces.push(data.subarray(copied, index));
        return { out: Buffer.concat(pieces), rest: data.subarray(index) };
    };

    return {
        push(chunk) {
            if (longest === 0) {
                return chunk;
            }
            const data = Buffer.concat([tail, chunk]);
            const result = scan(data, Math.max(0, data.length - (longest - 1)));
            tail = Buffer.from(result.rest);
            return result.out;
        },
        end() {
            if (longest === 0) {
                return Buffer.alloc(0);
            }
            const result = scan(tail, tail.length);
            tail = Buffer.alloc(0);
            return result.out;
        },
    };
}

function readCredentials(env) {
    const baseUrl = (env[SECRET_URL_ENV] || '').trim().replace(/\/+$/, '');
    const tokenFile = (env[SECRET_TOKEN_FILE_ENV] || '').trim();
    if (!baseUrl || !tokenFile) {
        throw new Error(`Missing ${SECRET_URL_ENV} or ${SECRET_TOKEN_FILE_ENV}. Run qaaq-secret inside a Qaap agent turn.`);
    }
    const token = readFileSync(tokenFile, 'utf8').trim();
    if (!token) {
        throw new Error('Empty token file.');
    }
    return { baseUrl, token };
}

/**
 * POSTs a JSON body to an agent secret route with the CLI token and returns the parsed answer. Throws the backend's
 * fixed message on refusal, with the backend's error code on `code` (never a value).
 */
async function postSecretApi(creds, fetchImpl, route, body) {
    let response;
    let text = '';
    try {
        response = await fetchImpl(`${creds.baseUrl}${SECRET_API_PATH}${route}`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'accept': 'application/json',
                [SECRET_TOKEN_HEADER]: creds.token,
            },
            body: JSON.stringify(body),
        });
        text = await response.text();
    } catch (error) {
        throw new Error(`request failed (${error instanceof Error ? error.message : String(error)})`);
    }
    let payload;
    try {
        payload = text ? JSON.parse(text) : {};
    } catch {
        payload = undefined;
    }
    if (!response.ok) {
        const message = typeof payload?.error === 'string' && payload.error.trim() ? payload.error.trim() : `HTTP ${response.status}`;
        const failure = new Error(message);
        failure.code = typeof payload?.code === 'string' ? payload.code : undefined;
        throw failure;
    }
    return payload;
}

/** POST /consume: the values of the refs, which the backend deletes. Throws the backend's fixed message on refusal. */
async function consumeRefs(creds, refs, fetchImpl) {
    const payload = await postSecretApi(creds, fetchImpl, SECRET_CONSUME_ROUTE, { refs });
    const values = payload?.values;
    if (!values || typeof values !== 'object' || Array.isArray(values) || refs.some(ref => typeof values[ref] !== 'string')) {
        throw new Error('unexpected answer from the Qaap backend.');
    }
    return values;
}

/** The request id of a `request-start` answer: pending, with an id of the protocol's shape. */
function startedRequestId(payload) {
    const requestId = payload?.requestId;
    if (payload?.status !== 'pending' || typeof requestId !== 'string' || !SECRET_REQUEST_ID_PATTERN.test(requestId)) {
        throw new Error('unexpected answer from the Qaap backend.');
    }
    return requestId;
}

/** The provided answer as the CLI prints it: the refs and the usage note only (the protocol's QaapSecretRequestResult). */
function providedResult(payload) {
    const isRef = ref => typeof ref === 'string' && SECRET_REF_PATTERN.test(ref);
    if (payload?.status !== 'provided' || typeof payload.usage !== 'string') {
        throw new Error('unexpected answer from the Qaap backend.');
    }
    if (isRef(payload.secretRef)) {
        return { status: 'provided', secretRef: payload.secretRef, usage: payload.usage };
    }
    const refs = payload.secretRefs;
    const entries = refs && typeof refs === 'object' && !Array.isArray(refs) ? Object.values(refs) : [];
    if (entries.length === 0 || !entries.every(isRef)) {
        throw new Error('unexpected answer from the Qaap backend.');
    }
    return { status: 'provided', secretRefs: { ...refs }, usage: payload.usage };
}

/**
 * Waits on `wait` in blocks of at most SECRET_WAIT_MAX_SEC until the user answers or `maxWaitSec` elapses. Resolves
 * with the provided answer, or undefined while the request is still pending. The backend delivers an outcome once,
 * to the first waiter; an unknown, delivered or expired id fails with a fixed message that tells the agent to request again.
 */
async function awaitSecretRequest(creds, fetchImpl, requestId, maxWaitSec) {
    const deadline = Date.now() + maxWaitSec * 1000;
    for (;;) {
        const startedAt = Date.now();
        const waitSec = Math.min(SECRET_WAIT_MAX_SEC, Math.max(1, Math.ceil((deadline - startedAt) / 1000)));
        let payload;
        try {
            payload = await postSecretApi(creds, fetchImpl, SECRET_REQUEST_WAIT_ROUTE, { requestId, waitSec });
        } catch (error) {
            if (error?.code === 'used-or-expired') {
                throw new Error('The secret request is unknown, was already delivered, or expired. Run qaaq-secret request again.');
            }
            throw error;
        }
        if (payload?.status !== 'pending') {
            return providedResult(payload);
        }
        if (Date.now() >= deadline) {
            return undefined;
        }
        // A backend that answers "pending" at once must not turn this loop into a busy one.
        const elapsed = Date.now() - startedAt;
        if (elapsed < 1000) {
            const untilDeadline = deadline - Date.now();
            await new Promise(resolve => setTimeout(resolve, Math.min(1000 - elapsed, untilDeadline)));
            // Decided before the pause: a timer may fire a millisecond early, and the clock would then allow one more wait.
            if (untilDeadline <= 1000 - elapsed) {
                return undefined;
            }
        }
    }
}

/**
 * `request` (start, then wait) and `wait`: prints the provided refs as JSON with exit 0, or the pending answer with
 * the next command and exit 3. Errors go through `fail` (exit 2) with the backend's fixed message.
 */
async function runRequestOrWait(spec, env, fetchImpl, fail) {
    let creds;
    try {
        creds = readCredentials(env);
    } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
    }
    let requestId = spec.requestId;
    let answer;
    try {
        if (spec.kind === 'request') {
            requestId = startedRequestId(await postSecretApi(creds, fetchImpl, SECRET_REQUEST_START_ROUTE, spec.body));
        }
        answer = await awaitSecretRequest(creds, fetchImpl, requestId, spec.maxWaitSec);
    } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
    }
    if (answer === undefined) {
        process.stdout.write(`${JSON.stringify({ status: 'pending', requestId, next: `qaaq-secret wait ${requestId}` })}\n`);
        return SECRET_EXIT_PENDING;
    }
    process.stdout.write(`${JSON.stringify(answer)}\n`);
    return 0;
}

/** Starts the command with the delivered values, redacts its output and resolves with its exit code. */
function runCommand(spec, values, env, fail) {
    const childEnv = { ...env };
    // The command gets no route or token of this CLI: a secret is for the command, not for further consumption.
    delete childEnv[SECRET_URL_ENV];
    delete childEnv[SECRET_TOKEN_FILE_ENV];
    delete childEnv[SECRET_FILE_DIR_ENV];
    for (const { name, ref } of spec.env) {
        childEnv[name] = values[ref];
    }
    let fileDir;
    const cleanup = () => {
        if (fileDir !== undefined) {
            rmSync(fileDir, { recursive: true, force: true });
            fileDir = undefined;
        }
    };
    try {
        if (spec.files.length > 0) {
            // runSecretCli checked the directory before the refs were consumed; there is no fallback to the OS temp dir.
            fileDir = mkdtempSync(join(env[SECRET_FILE_DIR_ENV].trim(), 'qaaq-secret-'));
            for (const { name, ref } of spec.files) {
                const file = join(fileDir, name);
                writeFileSync(file, values[ref], { flag: 'wx', mode: 0o400 });
                childEnv[name] = file;
            }
        }
    } catch (error) {
        cleanup();
        return Promise.resolve(fail(`could not write the secret files (${error?.code ?? 'error'}).`));
    }

    return new Promise(resolve => {
        const secrets = Object.values(values);
        const redactOut = createSecretRedactor(secrets);
        const redactErr = createSecretRedactor(secrets);
        let child;
        try {
            child = spawn(spec.command, spec.args, {
                stdio: [spec.stdin !== undefined ? 'pipe' : 'inherit', 'pipe', 'pipe'],
                env: childEnv,
            });
        } catch {
            cleanup();
            resolve(fail(`could not start ${spec.command}.`, SECRET_EXIT_NOT_STARTED));
            return;
        }
        const forwarded = ['SIGINT', 'SIGTERM', 'SIGHUP'];
        const handlers = forwarded.map(signal => {
            const handler = () => {
                child.kill(signal);
                cleanup();
            };
            process.on(signal, handler);
            return [signal, handler];
        });
        let settled = false;
        const finish = code => {
            if (settled) {
                return;
            }
            settled = true;
            for (const [signal, handler] of handlers) {
                process.off(signal, handler);
            }
            process.stdout.write(redactOut.end());
            process.stderr.write(redactErr.end());
            cleanup();
            resolve(code);
        };
        child.stdout.on('data', chunk => process.stdout.write(redactOut.push(chunk)));
        child.stderr.on('data', chunk => process.stderr.write(redactErr.push(chunk)));
        child.on('error', () => {
            process.stderr.write(`qaaq-secret: could not start ${spec.command}.\n`);
            finish(SECRET_EXIT_NOT_STARTED);
        });
        child.on('close', (code, signal) => {
            finish(code !== null ? code : 128 + (osConstants.signals[signal] ?? 0));
        });
        if (spec.stdin !== undefined) {
            child.stdin.on('error', () => {
                // The command may exit without reading its stdin; that is its choice, not an error of ours.
            });
            child.stdin.end(`${values[spec.stdin]}\n`);
        }
    });
}

/**
 * Executes one CLI invocation and resolves with its exit code (injectable for tests: env, fetch).
 * Output goes to the process's stdout and stderr.
 */
export async function runSecretCli(argv, deps = {}) {
    const env = deps.env ?? process.env;
    const fetchImpl = deps.fetch ?? globalThis.fetch;
    const fail = (message, code = SECRET_EXIT_ERROR) => {
        process.stderr.write(`qaaq-secret: ${message}\n`);
        return code;
    };
    let spec;
    try {
        spec = parseSecretCliArgs(argv);
    } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
    }
    if (spec.help) {
        process.stdout.write(`${USAGE}\n`);
        return 0;
    }
    if (spec.kind === 'request' || spec.kind === 'wait') {
        return runRequestOrWait(spec, env, fetchImpl, fail);
    }
    // Checked before any ref is consumed, so a refused --file does not burn the values.
    if (spec.files.length > 0 && !(env[SECRET_FILE_DIR_ENV] ?? '').trim()) {
        return fail('--file needs QAAP_VAULT_FILE_DIR (run it inside a Qaap agent turn).');
    }
    let creds;
    try {
        creds = readCredentials(env);
    } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
    }
    let values;
    try {
        values = await consumeRefs(creds, spec.refs, fetchImpl);
    } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
    }
    return runCommand(spec, values, env, fail);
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
    process.exitCode = await runSecretCli(process.argv.slice(2));
}
