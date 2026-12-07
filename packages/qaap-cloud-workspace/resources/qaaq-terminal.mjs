#!/usr/bin/env node
// Qaap agent integrated-terminal CLI fallback (`qaaq-terminal`): used by harnesses without an MCP transport
// (hosted non-ACP Antigravity, custom CLIs, or when MCP config staging falls back). Dependency-free (Node >= 22
// built-ins only) so it runs from `resources/` or a task sandbox's shared directory without workspace node_modules.
//
// Credentials come from QAAP_TERMINAL_URL + QAAP_TERMINAL_TOKEN_FILE (0600 file; never a raw token in env).
// Exit codes: 0 ok, 2 error.

import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Protocol constants duplicated from qaap-shared-core/src/common/qaap-agent-terminal-protocol.ts
// and qaap-cloud-workspace/src/common/qaap-agent-delegation-protocol.ts (pinned by qaaq-terminal.spec.ts).
export const TERMINAL_API_PATH = '/qaap/api/agent-terminal';
export const TERMINAL_TOKEN_HEADER = 'x-qaap-delegation-token';
export const TERMINAL_URL_ENV = 'QAAP_TERMINAL_URL';
export const TERMINAL_TOKEN_FILE_ENV = 'QAAP_TERMINAL_TOKEN_FILE';
export const TERMINAL_EXIT_OK = 0;
export const TERMINAL_EXIT_FAILED = 2;
export const TERMINAL_ROUTES = Object.freeze({
    list: '/list',
    create: '/create',
    write: '/write',
    read: '/read',
    close: '/close',
});

const USAGE = [
    'Usage: qaaq-terminal <command> [options]',
    '',
    'Commands:',
    '  list                                          List integrated terminals visible in Qaap\'s Terminal tab',
    '  create [--cwd <dir>] [--title <name>] [--command <cmd>] [--wait-ms <n>]',
    '                                                Open a new integrated terminal in the workspace',
    '  write  --id <terminalId> [--input <text>] [--no-newline] [--signal ctrl_c|ctrl_d|ctrl_z] [--wait-ms <n>]',
    '                                                Send input or a signal to a live integrated terminal',
    '  read   --id <terminalId> [--lines <n>] [--raw] [--grep <text>]',
    '                                                Read recent output from an integrated terminal',
    '  close  --id <terminalId>                      Close an integrated terminal',
    '',
    'Exit codes: 0 ok, 2 error.',
].join('\n');

function parseNonNegativeInt(raw, flag) {
    const num = Number(raw);
    if (!Number.isInteger(num) || num < 0) {
        throw new Error(`${flag} expects a non-negative integer, got "${raw}".`);
    }
    return num;
}

/** Parses CLI argv (excluding node + script path) into `{ help, operation, body }`. */
export function parseTerminalCliArgs(argv) {
    const args = Array.isArray(argv) ? [...argv] : [];
    const cmd = args.shift();
    if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
        return { help: true };
    }
    if (!Object.prototype.hasOwnProperty.call(TERMINAL_ROUTES, cmd)) {
        throw new Error(`Unknown command "${cmd}". Expected list, create, write, read, or close.`);
    }
    const operation = cmd;
    const body = {};
    const takeValue = (index, flag) => {
        if (index + 1 >= args.length) {
            throw new Error(`Missing value for ${flag}.`);
        }
        return args[index + 1];
    };

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--help' || arg === '-h') {
            return { help: true };
        }
        if (operation === 'create' && arg === '--cwd') {
            body.cwd = takeValue(i++, arg);
        } else if (operation === 'create' && arg === '--title') {
            body.title = takeValue(i++, arg);
        } else if (operation === 'create' && arg === '--command') {
            body.command = takeValue(i++, arg);
        } else if ((operation === 'create' || operation === 'write') && arg === '--wait-ms') {
            body.waitMs = parseNonNegativeInt(takeValue(i++, arg), arg);
        } else if ((operation === 'write' || operation === 'read' || operation === 'close') && (arg === '--id' || arg === '--terminal-id')) {
            body.terminalId = parseNonNegativeInt(takeValue(i++, arg), arg);
        } else if (operation === 'write' && arg === '--input') {
            body.input = takeValue(i++, arg);
        } else if (operation === 'write' && arg === '--no-newline') {
            body.appendNewline = false;
        } else if (operation === 'write' && arg === '--signal') {
            body.signal = takeValue(i++, arg);
        } else if (operation === 'read' && arg === '--lines') {
            body.lines = parseNonNegativeInt(takeValue(i++, arg), arg);
        } else if (operation === 'read' && arg === '--raw') {
            body.raw = true;
        } else if (operation === 'read' && arg === '--grep') {
            body.grep = takeValue(i++, arg);
        } else {
            throw new Error(`Unknown option "${arg}" for "${cmd}".`);
        }
    }

    return { help: false, command: cmd, operation, body };
}

function loadConfig(env) {
    const baseUrl = (env[TERMINAL_URL_ENV] || '').trim().replace(/\/+$/, '');
    const tokenFile = (env[TERMINAL_TOKEN_FILE_ENV] || '').trim();
    if (!baseUrl || !tokenFile) {
        throw new Error(`Missing ${TERMINAL_URL_ENV} or ${TERMINAL_TOKEN_FILE_ENV}; qaaq-terminal must be run inside a Qaap agent turn.`);
    }
    const token = readFileSync(tokenFile, 'utf8').trim();
    if (!token) {
        throw new Error('Terminal token file is empty.');
    }
    return { baseUrl, token };
}

/** Runs one CLI invocation and returns `{ exitCode, stdout, stderr }`. Testable without spawning. */
export async function runTerminalCli(argv, options = {}) {
    const env = options.env ?? process.env;
    const fetchImpl = options.fetch ?? globalThis.fetch;
    let parsed;
    try {
        parsed = parseTerminalCliArgs(argv);
    } catch (error) {
        return {
            exitCode: TERMINAL_EXIT_FAILED,
            stdout: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }, null, 2),
            stderr: '',
        };
    }
    if (parsed.help) {
        return { exitCode: TERMINAL_EXIT_OK, stdout: USAGE, stderr: '' };
    }
    let config;
    try {
        config = loadConfig(env);
    } catch (error) {
        return {
            exitCode: TERMINAL_EXIT_FAILED,
            stdout: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }, null, 2),
            stderr: '',
        };
    }
    const route = TERMINAL_ROUTES[parsed.operation];
    const url = `${config.baseUrl}${TERMINAL_API_PATH}${route}`;
    const controller = new AbortController();
    const timeoutMs = 45_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetchImpl(url, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'accept': 'application/json',
                [TERMINAL_TOKEN_HEADER]: config.token,
            },
            body: JSON.stringify(parsed.body),
            signal: controller.signal,
        });
        const text = await response.text();
        let payload;
        try {
            payload = text ? JSON.parse(text) : {};
        } catch {
            payload = { error: text || `HTTP ${response.status}` };
        }
        if (!response.ok) {
            return {
                exitCode: TERMINAL_EXIT_FAILED,
                stdout: JSON.stringify({
                    error: typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`,
                    ...(typeof payload?.code === 'string' ? { code: payload.code } : {}),
                    httpStatus: response.status,
                }, null, 2),
                stderr: '',
            };
        }
        return {
            exitCode: TERMINAL_EXIT_OK,
            stdout: JSON.stringify(payload, null, 2),
            stderr: '',
        };
    } catch (error) {
        const message = controller.signal.aborted
            ? `qaaq-terminal ${parsed.command} timed out waiting for the Qaap backend.`
            : `qaaq-terminal ${parsed.command} could not reach the Qaap backend: ${error instanceof Error ? error.message : 'unknown error'}`;
        return {
            exitCode: TERMINAL_EXIT_FAILED,
            stdout: JSON.stringify({ error: message }, null, 2),
            stderr: '',
        };
    } finally {
        clearTimeout(timer);
    }
}

function isEntrypoint() {
    if (!process.argv[1]) {
        return false;
    }
    try {
        return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return false;
    }
}

if (isEntrypoint()) {
    runTerminalCli(process.argv.slice(2)).then(result => {
        if (result.stdout) {
            process.stdout.write(`${result.stdout}\n`);
        }
        if (result.stderr) {
            process.stderr.write(`${result.stderr}\n`);
        }
        process.exit(result.exitCode);
    }).catch(error => {
        process.stdout.write(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error) }, null, 2)}\n`);
        process.exit(TERMINAL_EXIT_FAILED);
    });
}
