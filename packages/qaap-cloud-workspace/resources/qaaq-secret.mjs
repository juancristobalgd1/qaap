#!/usr/bin/env node
// Qaap sealed secret CLI (`qaaq-secret`): runs one command with the values of secret refs the user typed into
// Qaap's private card (the `request_secret` tool), so a secret reaches the command but never the chat, the
// transcript, the logs or the model. Refs are one-use: `consume` on the backend deletes the values it returns.
//
// Dependency-free (Node >= 22 built-ins only) so it runs from `resources/` without workspace node_modules.
//
// Credentials come from QAAP_VAULT_URL + QAAP_VAULT_TOKEN_FILE (0600 file, read once; never a raw token in env).
// Exit codes: the command's own code (128 + signal number when it was killed by a signal), 2 for an error of this
// CLI (its message on stderr never contains a value), 127 when the command cannot be started.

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
    'Usage: qaaq-secret exec [--stdin REF] [--env NAME=REF]... [--file NAME=REF]... -- <command> [args...]',
    '       qaaq-secret --help',
    '',
    'Runs <command> with the values of secret refs the user entered in Qaap (request_secret). Each ref works once.',
    '  --stdin REF       the value goes to the command\'s stdin, followed by a newline (e.g. sudo -S -p \'\' <cmd>)',
    '  --env NAME=REF    the value is the environment variable NAME of the command',
    '  --file NAME=REF   the value goes to a 0400 file in a private temporary directory; NAME is its path, and',
    '                    the directory is deleted when the command exits',
    'At least one ref is required; at most one --stdin. Output is printed with every secret value replaced by [secret].',
    'Exit code: the command\'s own code; 2 for an error of qaaq-secret; 127 when the command cannot start.',
].join('\n');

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

/**
 * Parses CLI argv (excluding node + script path) into `{ help: true }` or
 * `{ stdin, env, files, refs, command, args }`. Throws an Error with a value-free message on bad arguments.
 */
export function parseSecretCliArgs(argv) {
    const args = Array.isArray(argv) ? [...argv] : [];
    const cmd = args[0];
    if (cmd === undefined || cmd === '--help' || cmd === '-h' || cmd === 'help') {
        return { help: true };
    }
    if (cmd !== 'exec') {
        // Never echo the argument: a value pasted by mistake must not land in the transcript.
        throw new Error('Unknown command. Expected exec.');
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

/** POST /consume: the values of the refs, which the backend deletes. Throws the backend's fixed message on refusal. */
async function consumeRefs(creds, refs, fetchImpl) {
    let response;
    let text = '';
    try {
        response = await fetchImpl(`${creds.baseUrl}${SECRET_API_PATH}${SECRET_CONSUME_ROUTE}`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'accept': 'application/json',
                [SECRET_TOKEN_HEADER]: creds.token,
            },
            body: JSON.stringify({ refs }),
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
        throw new Error(message);
    }
    const values = payload?.values;
    if (!values || typeof values !== 'object' || Array.isArray(values) || refs.some(ref => typeof values[ref] !== 'string')) {
        throw new Error('unexpected answer from the Qaap backend.');
    }
    return values;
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
