#!/usr/bin/env node
// Starts a packaged Qaap desktop app in isolation and checks that its backend came up and its main window loads.
//
// Usage: node scripts/qaap-desktop-start-smoke.mjs --executable <path> [--timeout-ms 90000] [--no-sandbox]
//
// Passes only when, within the timeout: (1) the app's output never says "Failed to start the backend", (2) the main
// window is a page of http://localhost:<port>/ (read from the DevTools endpoint the app opens on a free port), and
// (3) that URL answers HTTP 200. Fails on an early exit, on the failure message or on the timeout. Always kills the
// whole process tree and deletes its temporary folder, which holds the HOME, APPDATA and user-data directories.
//
// The app's own window is opened on this machine: run it where a window may appear (CI runners, the release Mac).
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';

export const STARTUP_FAILURE = 'Failed to start the backend';
export const DEFAULT_TIMEOUT_MS = 90_000;
const POLL_INTERVAL_MS = 500;
const OUTPUT_LIMIT = 200_000;

const LOCAL_PAGE = /^http:\/\/localhost:(\d+)\/(?:[?#][^\s]*)?$/;

/**
 * The main window's URL among the DevTools targets: a page on the backend origin. Returns `undefined` while the window
 * still shows its first page or the app has no window yet.
 */
export function findMainWindowUrl(targets) {
    if (!Array.isArray(targets)) {
        return undefined;
    }
    return targets.find(target => target?.type === 'page' && typeof target.url === 'string' && LOCAL_PAGE.test(target.url))?.url;
}

/** The backend port of a page URL from {@link findMainWindowUrl}, or `undefined` for any other URL. */
export function backendPortOf(url) {
    const match = typeof url === 'string' ? LOCAL_PAGE.exec(url) : null;
    return match ? Number(match[1]) : undefined;
}

/** Whether the app's output reports that its backend did not start. */
export function reportsStartupFailure(output) {
    return output.includes(STARTUP_FAILURE);
}

/** The last `count` lines of the app's output, for the failure report. */
export function lastLines(text, count = 40) {
    return text.split(/\r?\n/).filter(line => line.length > 0).slice(-count).join('\n');
}

/**
 * The processes to kill on POSIX, read from `ps -axww -o pid=,ppid=,command=`: the app's root process, everything below
 * it, and every process whose command line names the run's user-data folder. The backend of the app runs in a process
 * group of its own and is re-parented when the main process dies, so neither the group nor the parent link finds it
 * alone; the folder name is unique to this run.
 */
export function appProcessIds(psOutput, rootPid, marker, ownPid = process.pid) {
    const rows = [];
    for (const line of psOutput.split(/\r?\n/)) {
        const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (match) {
            rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] });
        }
    }
    const ids = new Set(rows.filter(row => row.command.includes(marker)).map(row => row.pid));
    // No root when the app never started (its pid is then undefined).
    if (isProcessId(rootPid)) {
        ids.add(rootPid);
    }
    ids.delete(ownPid);
    // Everything below any of them, including the children of a re-parented backend.
    const queue = [...ids];
    while (queue.length > 0) {
        const parent = queue.shift();
        for (const row of rows) {
            if (row.ppid === parent && row.pid !== ownPid && !ids.has(row.pid)) {
                ids.add(row.pid);
                queue.push(row.pid);
            }
        }
    }
    return [...ids];
}

/** Whether a value is a usable process id (an app that never started has none). */
function isProcessId(pid) {
    return Number.isInteger(pid) && pid > 0;
}

/**
 * The commands that kill the app on Windows: the root's tree with `taskkill /T` (only when the app started), then every
 * process whose command line names the run's user-data folder (a backend re-parented by then is not in the tree any
 * more). The PowerShell query's own command line names the folder too, so the query excludes its own process (`$PID`)
 * and the smoke's process (`ownPid`) explicitly.
 */
export function windowsKillCommands(rootPid, marker, ownPid = process.pid) {
    const quoted = marker.replace(/'/g, "''");
    const commands = [];
    if (isProcessId(rootPid)) {
        commands.push({ command: 'taskkill', args: ['/pid', String(rootPid), '/T', '/F'] });
    }
    const excluded = isProcessId(ownPid) ? ` -and $_.ProcessId -ne ${ownPid}` : '';
    commands.push({
        command: 'powershell',
        args: ['-NoProfile', '-Command', `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID${excluded} -and $_.CommandLine -like ('*' + [WildcardPattern]::Escape('${quoted}') + '*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`]
    });
    return commands;
}

/** The arguments of the app: a DevTools port on the loopback interface and a user-data folder of its own. */
export function appArguments({ cdpPort, userDataDir, noSandbox }) {
    const args = [`--remote-debugging-port=${cdpPort}`, `--user-data-dir=${userDataDir}`];
    if (noSandbox) {
        args.push('--no-sandbox');
    }
    return args;
}

/**
 * The environment of the app: every home and data folder points into the temporary folder, so the app neither reads
 * nor writes the user's own settings. Variables that would turn the app into a plain Node process are removed.
 */
export function isolatedEnvironment(base, home) {
    const env = { ...base };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    return {
        ...env,
        HOME: home,
        USERPROFILE: home,
        APPDATA: join(home, 'AppData', 'Roaming'),
        LOCALAPPDATA: join(home, 'AppData', 'Local'),
        XDG_CONFIG_HOME: join(home, '.config'),
        XDG_CACHE_HOME: join(home, '.cache'),
        XDG_DATA_HOME: join(home, '.local', 'share'),
    };
}

/** Parses the command line. Throws on a missing executable or a bad number, so the caller can print the usage. */
export function parseArguments(argv) {
    const options = { executable: undefined, timeoutMs: DEFAULT_TIMEOUT_MS, noSandbox: false };
    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        if (arg === '--executable') {
            options.executable = argv[++index];
        } else if (arg === '--timeout-ms') {
            options.timeoutMs = Number(argv[++index]);
        } else if (arg === '--no-sandbox') {
            options.noSandbox = true;
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    if (!options.executable) {
        throw new Error('--executable <path> is required.');
    }
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
        throw new Error('--timeout-ms must be a positive number.');
    }
    return options;
}

function log(message) {
    console.log(`[qaap-desktop-start-smoke] ${message}`);
}

async function freePort() {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.unref();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

async function fetchJson(url) {
    const response = await fetch(url, { signal: AbortSignal.timeout(3_000) });
    return response.json();
}

async function fetchStatus(url) {
    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(5_000), redirect: 'manual' });
        await response.body?.cancel();
        return response.status;
    } catch {
        return 0;
    }
}

function listProcesses() {
    try {
        return execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' });
    } catch {
        return '';
    }
}

/** Kills the app and every process it started, then waits until none of them names the run's folder any more. */
async function killAppProcesses({ child, marker, platform, spawnSyncFn }) {
    if (platform === 'win32') {
        for (const { command, args } of windowsKillCommands(child.pid, marker)) {
            spawnSyncFn(command, args, { stdio: 'ignore', windowsHide: true });
        }
    } else {
        for (const pid of appProcessIds(listProcesses(), child.pid, marker)) {
            try {
                process.kill(pid, 'SIGKILL');
            } catch {
                // Already gone.
            }
        }
    }
    for (let attempt = 0; attempt < 20; attempt++) {
        if (!listProcesses().includes(marker)) {
            return true;
        }
        await new Promise(resolve => setTimeout(resolve, 250));
    }
    return false;
}

async function removeFolder(folder) {
    for (let attempt = 1; attempt <= 5; attempt++) {
        try {
            await rm(folder, { recursive: true, force: true });
            return true;
        } catch {
            await new Promise(resolve => setTimeout(resolve, 1_000 * attempt));
        }
    }
    return false;
}

/**
 * Runs the smoke check. Resolves to `{ passed, reason, url, output, tempDir }`. Nothing is left running or on disk afterwards.
 * A relative `executable` is resolved against the caller's working directory, not the app's temporary folder.
 */
export async function runSmoke({ executable, timeoutMs = DEFAULT_TIMEOUT_MS, noSandbox = false, platform = process.platform, spawnFn = spawn, spawnSyncFn = spawnSync } = {}) {
    const appPath = resolvePath(executable);
    const tempDir = await mkdtemp(join(tmpdir(), 'qaap-start-smoke-'));
    const home = join(tempDir, 'home');
    const userDataDir = join(tempDir, 'user-data');
    await mkdir(home, { recursive: true });
    await mkdir(userDataDir, { recursive: true });
    const cdpPort = await freePort();
    let output = '';
    let exit;
    let spawnError;
    const child = spawnFn(appPath, appArguments({ cdpPort, userDataDir, noSandbox }), {
        cwd: tempDir,
        env: isolatedEnvironment(process.env, home),
        detached: platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    });
    const collect = chunk => {
        output = (output + chunk.toString()).slice(-OUTPUT_LIMIT);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('exit', (code, signal) => {
        exit = { code, signal };
    });
    // A failed spawn (missing file, no permission) is reported as a failure; without a listener it would throw.
    child.on('error', error => {
        spawnError = error;
    });
    log(`started ${appPath} (DevTools port ${cdpPort}, temporary folder ${tempDir})`);
    const deadline = Date.now() + timeoutMs;
    let result;
    try {
        for (;;) {
            if (spawnError) {
                result = { passed: false, reason: `the app could not be started: ${spawnError.message}` };
                break;
            }
            if (reportsStartupFailure(output)) {
                result = { passed: false, reason: `the app reports "${STARTUP_FAILURE}"` };
                break;
            }
            if (exit) {
                result = { passed: false, reason: `the app exited early (code ${exit.code}, signal ${exit.signal})` };
                break;
            }
            let targets = [];
            try {
                targets = await fetchJson(`http://127.0.0.1:${cdpPort}/json/list`);
            } catch {
                // The DevTools endpoint is not up yet.
            }
            const url = findMainWindowUrl(targets);
            if (url) {
                const status = await fetchStatus(url);
                if (status === 200) {
                    result = { passed: !reportsStartupFailure(output), reason: 'the main window loads from its backend', url };
                    break;
                }
            }
            if (Date.now() >= deadline) {
                result = { passed: false, reason: `timed out after ${timeoutMs} ms (main window: ${url ?? 'none'})` };
                break;
            }
            await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
        }
    } finally {
        const killed = await killAppProcesses({ child, marker: userDataDir, platform, spawnSyncFn });
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (!killed) {
            log(`some processes of the app are still running (folder ${userDataDir})`);
        }
        const removed = await removeFolder(tempDir);
        if (!removed) {
            log(`could not delete ${tempDir}`);
        }
    }
    return { ...result, output, tempDir };
}

async function main() {
    let options;
    try {
        options = parseArguments(process.argv.slice(2));
    } catch (error) {
        console.error(`${error.message}\nusage: node scripts/qaap-desktop-start-smoke.mjs --executable <path> [--timeout-ms N] [--no-sandbox]`);
        return 2;
    }
    const result = await runSmoke(options);
    if (result.passed) {
        log(`PASS: ${result.reason} (${result.url}; HTTP 200)`);
        return 0;
    }
    log(`FAIL: ${result.reason}`);
    console.error('--- last lines of the app output ---');
    console.error(lastLines(result.output) || '(no output)');
    return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    process.exitCode = await main();
}
