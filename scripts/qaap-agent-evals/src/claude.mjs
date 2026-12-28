// Process handling for the real `claude` binary: clean env, auth check, timeout with process-group kill.
import { spawn, spawnSync } from 'node:child_process';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { pendingAgents } from './trace.mjs';

export const DEFAULT_CLAUDE = join(homedir(), '.local/bin/claude');

const live = new Set();

export function killAll() {
    for (const pid of live) {
        killGroup(pid);
    }
}

function killGroup(pid) {
    try {
        process.kill(-pid, 'SIGKILL');
    } catch {
        // group already gone
    }
}

/** The equivalent of `env -i`: nothing from the parent session leaks in. */
export function cleanEnv(binDir) {
    const user = process.env.USER ?? userInfo().username;
    const path = [dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
    return {
        HOME: homedir(),
        USER: user,
        LOGNAME: user,
        SHELL: '/bin/zsh',
        TERM: process.env.TERM ?? 'xterm-256color',
        LANG: process.env.LANG ?? 'en_US.UTF-8',
        TMPDIR: process.env.TMPDIR ?? '/tmp',
        PATH: (binDir ? [binDir, ...path] : path).join(':')
    };
}

/** Kills the child, its process group and every descendant (the agent's shells use groups of their own). */
function killTree(root) {
    const rows = (spawnSync('/bin/ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).stdout ?? '')
        .split('\n').map(line => line.trim().split(/\s+/).map(Number));
    const pids = [root];
    for (const parent of pids) {
        pids.push(...rows.filter(row => row[1] === parent).map(row => row[0]));
    }
    for (const pid of pids) {
        killGroup(pid);
        try {
            process.kill(pid, 'SIGKILL');
        } catch {
            // already gone
        }
    }
}

export function runClaude({ claudeBin, args, cwd, env, timeoutSeconds, outFile }) {
    return new Promise((resolve, reject) => {
        const child = spawn(claudeBin, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        const out = [];
        const err = [];
        const pending = pendingAgents();
        let buffer = '';
        let finished = false;
        let grace;
        let timedOut = false;
        live.add(child.pid);
        // Once the answer is in and no sub-agent is still working, give the process 5 s to leave.
        const watch = line => {
            let data;
            try {
                data = JSON.parse(line);
            } catch {
                return;
            }
            pending.see(data);
            finished ||= data.type === 'result';
            if (data.type === 'assistant') {
                finished = false;
            }
            if (!finished || pending.count) {
                clearTimeout(grace);
                grace = undefined;
            } else {
                grace ??= setTimeout(() => killTree(child.pid), 5000);
            }
        };
        child.stdout.on('data', chunk => {
            out.push(chunk);
            outFile?.write(chunk);
            const lines = (buffer + chunk).split('\n');
            buffer = lines.pop();
            lines.forEach(watch);
        });
        child.stderr.on('data', chunk => err.push(chunk));
        const timer = setTimeout(() => {
            timedOut = !finished || pending.count > 0;
            killTree(child.pid);
        }, timeoutSeconds * 1000);
        // A process left by the agent can keep the pipes open: kill the group, then drop them.
        child.on('exit', () => setTimeout(() => {
            killGroup(child.pid);
            child.stdout.destroy();
            child.stderr.destroy();
        }, 1000));
        child.on('error', error => {
            clearTimeout(timer);
            reject(error);
        });
        child.on('close', code => {
            clearTimeout(timer);
            clearTimeout(grace);
            live.delete(child.pid);
            resolve({ code, timedOut, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() });
        });
    });
}

export async function claudeVersion(claudeBin) {
    const run = await runClaude({ claudeBin, args: ['--version'], cwd: '/tmp', env: cleanEnv(), timeoutSeconds: 60 });
    return run.stdout.trim();
}

export async function checkAuth(claudeBin) {
    const run = await runClaude({ claudeBin, args: ['auth', 'status'], cwd: '/tmp', env: cleanEnv(), timeoutSeconds: 60 });
    let status;
    try {
        status = JSON.parse(run.stdout);
    } catch {
        throw new Error(`\`claude auth status\` gave no JSON: ${run.stdout.slice(0, 200)} ${run.stderr.slice(0, 200)}`);
    }
    if (status.authMethod !== 'claude.ai') {
        throw new Error(`refusing to run: authMethod is "${status.authMethod}", expected "claude.ai" (subscription login)`);
    }
}
