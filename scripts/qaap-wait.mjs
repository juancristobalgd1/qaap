#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Waits until something is true and returns at once, instead of `sleep 60; check`.
 *
 * Usage:
 *   node scripts/qaap-wait.mjs --file /tmp/build.log --match "Finished with" [--fail "ERROR|failing"]
 *   node scripts/qaap-wait.mjs --url http://127.0.0.1:3000/
 *   node scripts/qaap-wait.mjs --exit <pid>
 *   Any of them: [--timeout <seconds>, default 110]
 *
 * Exit codes: 0 condition met, 1 the --fail pattern appeared, 2 wrong usage, 3 timed out.
 * With --fail, a failed build ends the wait too instead of using up the whole timeout.
 */
'use strict';

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Default below the 120 s limit of agent shells, so a timeout is reported here and not as a killed command. */
const DEFAULT_TIMEOUT_SECONDS = 110;

export function parseArgs(argv) {
    const values = {};
    for (let i = 0; i < argv.length; i += 2) {
        const name = argv[i].replace(/^--/, '');
        if (!argv[i].startsWith('--') || !['file', 'match', 'fail', 'url', 'exit', 'timeout'].includes(name)) {
            throw new Error(`Unknown option: ${argv[i]}`);
        }
        if (argv[i + 1] === undefined) {
            throw new Error(`${argv[i]} needs a value`);
        }
        values[name] = argv[i + 1];
    }
    if (['file', 'url', 'exit'].filter(name => values[name] !== undefined).length !== 1) {
        throw new Error('Pass exactly one of --file, --url or --exit');
    }
    if ((values.file === undefined) !== (values.match === undefined) || (values.fail !== undefined && values.file === undefined)) {
        throw new Error('--file needs --match, and --match and --fail need --file');
    }
    const timeoutMs = Number(values.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
    if (!(timeoutMs > 0)) {
        throw new Error('--timeout must be a positive number of seconds');
    }
    const pid = Number(values.exit);
    if (values.exit !== undefined && !(Number.isInteger(pid) && pid > 0)) {
        throw new Error('--exit must be a process id');
    }
    return {
        file: values.file, url: values.url, pid: values.exit === undefined ? undefined : pid, timeoutMs,
        match: values.match === undefined ? undefined : new RegExp(values.match, 'm'),
        fail: values.fail === undefined ? undefined : new RegExp(values.fail, 'm'),
    };
}

function isRunning(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error.code === 'EPERM';
    }
}

/** One check: 'met', 'failed' or undefined (keep waiting). */
async function check(options, remainingMs) {
    if (options.pid !== undefined) {
        return isRunning(options.pid) ? undefined : 'met';
    }
    if (options.url !== undefined) {
        try {
            const response = await fetch(options.url, { redirect: 'manual', signal: AbortSignal.timeout(Math.max(1, Math.min(5000, remainingMs))) });
            await response.body?.cancel();
            return response.status < 400 ? 'met' : undefined;
        } catch {
            return undefined;
        }
    }
    let text;
    try {
        text = fs.readFileSync(options.file, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') {
            return undefined; // the background command may not have created it yet
        }
        throw error;
    }
    return options.fail?.test(text) ? 'failed' : options.match.test(text) ? 'met' : undefined;
}

/** Resolves to 'met', 'failed' or 'timeout'. */
export async function waitFor(options, intervalMs = 250) {
    const deadline = Date.now() + options.timeoutMs;
    for (;;) {
        const result = await check(options, deadline - Date.now());
        if (result) {
            return result;
        }
        if (Date.now() >= deadline) {
            return 'timeout';
        }
        await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, Math.max(1, deadline - Date.now()))));
    }
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const startedAt = Date.now();
    const result = await waitFor(options);
    console.log(`[qaap-wait] ${result} after ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
    if (options.file && fs.existsSync(options.file)) {
        console.log(fs.readFileSync(options.file, 'utf8').trimEnd().split('\n').slice(-15).join('\n'));
    }
    process.exitCode = { met: 0, failed: 1, timeout: 3 }[result];
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
    main().catch(error => {
        console.error(`[qaap-wait] ${error.message}`);
        process.exit(2);
    });
}
