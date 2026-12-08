// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ChildProcess, spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { signalAgentProcess } from './qaap-agent-process-signal';
import { qaapNodeChildEnv } from '@theia/qaap-shared-core/lib/node/qaap-node-child-env';

/** Result of checking that an OpenCode binary loads the Qaap gate plugin and fires `tool.execute.before`. */
export interface QaapOpencodeGateProbeVerdict {
    readonly ok: boolean;
    readonly reason: string;
    /** Binary + version + plugin build the verdict is about. */
    readonly key: string;
}

const PROBE_TIMEOUT_MS = 60_000;
/** `opencode --version` takes ~2 s on an idle tenant; at turn start the box is busy, and 5 s was not enough. */
const VERSION_TIMEOUT_MS = 30_000;
/** The guarded read of the probe file is one `node -e` start-up. */
const AGENT_READ_TIMEOUT_MS = 30_000;
const FAILED_VERDICT_TTL_MS = 60_000;
const VERSION_CACHE_TTL_MS = 5 * 60_000;
const MAX_PROBE_FILE_BYTES = 64 * 1024;
/** Sandbox base with a drop: sticky, traversable and writable by others, not listable by others (see verifyAgentBase). */
const AGENT_PROBE_BASE_MODE = 0o1733;
/**
 * Read of the agent-owned probe file, run as the agent: no links, a regular single-link file, capped in size
 * (argv: file, cap). Exit 0 with the content on stdout, anything else means "nothing usable".
 */
const AGENT_READ_PROBE_FILE_SCRIPT = [
    'const fs=require("fs");let fd;try{',
    'fd=fs.openSync(process.argv[1],fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|(fs.constants.O_NOFOLLOW||0));',
    'const s=fs.fstatSync(fd);if(!s.isFile()||s.nlink!==1||s.size>Number(process.argv[2])){process.exit(3)}',
    'process.stdout.write(fs.readFileSync(fd))}catch{process.exit(2)}',
].join('');

/** OS identity OpenCode runs as in the task (`resolveAgentSpawnIdentity`). */
export interface ProbeIdentity {
    readonly uid?: number;
    readonly gid?: number;
}

/**
 * Proves, once per OpenCode version and plugin build, that the gate plugin really is in the loop: a
 * throw-away `opencode run` against a local fake OpenAI-compatible provider must report both the plugin
 * `config` hook and a `tool.execute.before` call (the plugin's probe mode writes them to a file and blocks
 * the tool). Without that proof the runner does not wire the plugin and keeps OpenCode's own `ask` rules,
 * which refuse gated tools. The last verdict is readable synchronously for the spawn code.
 */
export class QaapOpencodeGateProbe {

    protected readonly verdicts = new Map<string, { verdict: QaapOpencodeGateProbeVerdict; at: number }>();
    protected readonly inflight = new Map<string, Promise<QaapOpencodeGateProbeVerdict>>();
    protected readonly versions = new Map<string, { version: string; at: number }>();
    protected latest: QaapOpencodeGateProbeVerdict | undefined;

    /** Clock for the version cache; overridable in tests. */
    protected now(): number {
        return Date.now();
    }

    /**
     * The `--version` output per command and identity, reused for {@link VERSION_CACHE_TTL_MS}, so a spawn does not
     * start a sandbox and two children each time. Failures throw and are never cached.
     */
    protected async cachedVersion(command: string, env: NodeJS.ProcessEnv, drop?: { uid: number; gid: number }): Promise<string> {
        const cacheKey = `${command}|${drop?.uid ?? ''}`;
        const cached = this.versions.get(cacheKey);
        if (cached && this.now() - cached.at < VERSION_CACHE_TTL_MS) {
            return cached.version;
        }
        const version = await this.readVersion(command, env, drop);
        this.versions.set(cacheKey, { version, at: this.now() });
        return version;
    }

    /** Verdict of the latest {@link ensure}; `undefined` before any probe ran (treated as not proven). */
    verdict(): QaapOpencodeGateProbeVerdict | undefined {
        return this.latest;
    }

    /** Records a verdict without probing (tests, or a caller that proved it another way). */
    record(verdict: QaapOpencodeGateProbeVerdict | undefined): void {
        this.latest = verdict;
    }

    /**
     * `identity` is the OS identity OpenCode runs as in the task (`resolveAgentSpawnIdentity`): the probe
     * runs as it too, so a root backend never executes OpenCode (or anything the agent can influence).
     */
    async ensure(pluginPath: string, env: NodeJS.ProcessEnv = process.env, command: string = 'opencode', identity?: ProbeIdentity): Promise<QaapOpencodeGateProbeVerdict> {
        const drop = this.resolveDrop(identity);
        let key: string;
        try {
            key = `${command}|${await this.cachedVersion(command, env, drop)}|${fs.statSync(pluginPath).mtimeMs}`;
        } catch (error) {
            console.warn(`[qaap-tool-gate] opencode --version probe failed: ${error instanceof Error ? error.message : String(error)}`);
            return this.latest = { ok: false, key: `${command}|unknown`, reason: `OpenCode could not be started to probe the gate plugin (${error instanceof Error ? error.message : String(error)}).` };
        }
        const cached = this.verdicts.get(key);
        if (cached && (cached.verdict.ok || Date.now() - cached.at < FAILED_VERDICT_TTL_MS)) {
            return this.latest = cached.verdict;
        }
        let running = this.inflight.get(key);
        if (!running) {
            running = this.runProbe(key, pluginPath, env, command, drop)
                .catch(error => ({ ok: false, key, reason: `The gate probe failed (${error instanceof Error ? error.message : String(error)}).` }))
                .then(verdict => {
                    // One line per fresh probe in the backend log, so a deploy can be checked without a task log.
                    const line = `[qaap-tool-gate] OpenCode gate probe ${verdict.ok ? 'ok' : 'failed'} (${key.split('|').slice(0, 2).join(' ')}): ${verdict.reason}`;
                    if (verdict.ok) {
                        console.info(line);
                    } else {
                        console.warn(line);
                    }
                    this.verdicts.set(key, { verdict, at: Date.now() });
                    this.inflight.delete(key);
                    return verdict;
                });
            this.inflight.set(key, running);
        }
        return this.latest = await running;
    }

    /** The identity to drop to, only when it really differs from this process (root backend, agent uid). */
    protected resolveDrop(identity: ProbeIdentity | undefined): { uid: number; gid: number } | undefined {
        const current = typeof process.getuid === 'function' ? process.getuid() : undefined;
        if (identity?.uid === undefined || identity.uid === current) {
            return undefined;
        }
        return { uid: identity.uid, gid: identity.gid ?? identity.uid };
    }

    /**
     * Runs as the agent identity inside a private probe sandbox (same helpers as the probe run). Without a private
     * HOME, OpenCode resolves HOME from passwd, which is read-only in the tenant container (EROFS). PATH is the only
     * inherited variable.
     */
    protected async readVersion(command: string, env: NodeJS.ProcessEnv, drop?: { uid: number; gid: number }): Promise<string> {
        const sandbox = this.createSandbox(drop);
        try {
            const result = await this.runBounded(command, ['--version'], {
                env: this.buildVersionEnv(env, sandbox.agentDir),
                cwd: path.parse(os.tmpdir()).root,
                timeoutMs: VERSION_TIMEOUT_MS,
                maxStdoutBytes: 4096,
            }, drop);
            if (result.failure || result.code !== 0) {
                throw new Error(result.failure ?? `exited with ${result.code ?? 'a signal'}`);
            }
            return result.stdout.trim();
        } finally {
            await this.removeSandbox(sandbox, drop);
        }
    }

    /** Env of the `--version` call: PATH plus a private HOME and XDG/TMPDIR directories inside the probe sandbox. */
    protected buildVersionEnv(env: NodeJS.ProcessEnv, agentDir: string): NodeJS.ProcessEnv {
        return { PATH: env.PATH ?? '', ...this.privateHomeEnv(agentDir) };
    }

    protected async runProbe(key: string, pluginPath: string, env: NodeJS.ProcessEnv, command: string, drop?: { uid: number; gid: number }): Promise<QaapOpencodeGateProbeVerdict> {
        const sandbox = this.createSandbox(drop);
        const probeFile = path.join(sandbox.agentDir, 'probe.log');
        const llm = await this.startFakeProvider();
        try {
            const failure = await this.runChild(command, sandbox.agentDir, this.buildProbeEnv(env, sandbox.agentDir, pluginPath, probeFile, llm.port), drop);
            const seen = await this.readProbeFile(probeFile, drop);
            if (!seen.includes('config')) {
                return { ok: false, key, reason: `This OpenCode did not load the Qaap gate plugin${failure ? ` (${failure})` : ''}.` };
            }
            if (!seen.some(line => line.startsWith('before:'))) {
                return { ok: false, key, reason: 'This OpenCode loaded the Qaap gate plugin but never called tool.execute.before.' };
            }
            return { ok: true, key, reason: 'The gate plugin loads and sees tool calls.' };
        } finally {
            llm.close();
            await this.removeSandbox(sandbox, drop);
        }
    }

    /**
     * Everything the probe touches lives in a random directory this process creates (mkdtemp), never at a
     * predictable path the agent could pre-plant. `base` stays owned by this process (0700; with a drop 1733, sticky,
     * so the agent can create its own subdirectory but not list or remove others). With a drop the agent creates
     * `agentDir` itself (no chown exists). This process never operates by path inside `agentDir` except for the
     * guarded read below.
     */
    protected createSandbox(drop: { uid: number; gid: number } | undefined): { base: string; agentDir: string } {
        const base = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-oc-probe-'));
        const agentDir = path.join(base, 'agent');
        try {
            this.verifyDirectory(base, process.getuid?.(), drop ? 0o022 : 0o077);
            if (!drop) {
                fs.mkdirSync(agentDir, { mode: 0o700 });
                return { base, agentDir };
            }
            fs.chmodSync(base, AGENT_PROBE_BASE_MODE);
            this.verifyAgentBase(base);
            if (!this.createAgentDirectory(agentDir, drop)) {
                throw new Error(`Could not create the gate probe directory as the agent user (uid ${drop.uid}).`);
            }
            const stat = fs.lstatSync(agentDir);
            if (!stat.isDirectory() || this.directoryOwnerUid(stat) !== drop.uid) {
                throw new Error(`Refusing to use ${agentDir} for the gate probe: the agent user did not create it.`);
            }
            return { base, agentDir };
        } catch (error) {
            // Never recurse as root into an agent-writable base: remove it only when empty; the OS temp dir takes the rest.
            if (drop) {
                try {
                    fs.rmdirSync(base);
                } catch {
                    // the agent left entries behind: harmless, nothing secret lives in the probe sandbox
                }
            } else {
                fs.rmSync(base, { recursive: true, force: true });
            }
            throw error;
        }
    }

    /** lstat checks: a real directory (not a link), owned as expected, no forbidden mode bits. */
    protected verifyDirectory(dir: string, expectedUid: number | undefined, forbiddenMode: number): void {
        const stat = fs.lstatSync(dir);
        if (!stat.isDirectory() || (expectedUid !== undefined && stat.uid !== expectedUid) || (stat.mode & forbiddenMode) !== 0) {
            throw new Error(`Refusing to use ${dir} for the gate probe: it is not a private directory owned by the backend.`);
        }
    }

    /**
     * With a drop the base must be a real directory owned by this process, sticky, traversable and writable by
     * others, and not readable by others: the agent can create `agentDir` but cannot list the base.
     */
    protected verifyAgentBase(base: string): void {
        const stat = fs.lstatSync(base);
        const uid = process.getuid?.();
        const modeOk = (stat.mode & 0o1000) !== 0 && (stat.mode & 0o044) === 0 && (stat.mode & 0o003) === 0o003;
        if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid) || !modeOk) {
            throw new Error(`Refusing to use ${base} for the gate probe: it is not a sticky, agent-traversable directory owned by the backend.`);
        }
    }

    /** Creates `agentDir` as the agent uid (a child process; root cannot chown it). Overridable for tests. */
    protected createAgentDirectory(agentDir: string, drop: { uid: number; gid: number }): boolean {
        const result = spawnSync(process.execPath, ['-e', "require('fs').mkdirSync(process.argv[1],{mode:0o700})", agentDir], {
            uid: drop.uid, gid: drop.gid, cwd: '/', timeout: 30000,
            env: qaapNodeChildEnv({ PATH: process.env.PATH ?? '/usr/bin:/bin' }), stdio: 'ignore',
        });
        return result.status === 0;
    }

    /** Owner uid of an entry, overridable for tests that cannot change uid. */
    protected directoryOwnerUid(stat: fs.Stats): number {
        return stat.uid;
    }

    /** A complete env of our own: HOME, XDG, TMPDIR and the inline config all point into the sandbox. */
    protected buildProbeEnv(env: NodeJS.ProcessEnv, agentDir: string, pluginPath: string, probeFile: string, port: number): NodeJS.ProcessEnv {
        return {
            PATH: env.PATH ?? '',
            ...this.privateHomeEnv(agentDir),
            OPENCODE_DISABLE_PROJECT_CONFIG: '1',
            OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
            OPENCODE_DISABLE_CLAUDE_CODE: '1',
            OPENCODE_DISABLE_AUTOUPDATE: '1',
            OPENCODE_DISABLE_MODELS_FETCH: '1',
            // OpenCode installs `@opencode-ai/plugin` into every writable config dir and loads plugins only after that
            // install settles. Behind the tenant egress proxy it hangs or fails after ~70 s (past PROBE_TIMEOUT_MS) in
            // the throw-away config dir; offline it fails at once. The probe does not need it: the gate plugin is
            // standalone and the fake provider's SDK ships inside OpenCode.
            npm_config_offline: 'true',
            QAAP_GATE_PROBE_FILE: probeFile,
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
                plugin: [pathToFileURL(pluginPath).toString()],
                model: 'qaapprobe/probe',
                provider: {
                    qaapprobe: {
                        npm: '@ai-sdk/openai-compatible',
                        name: 'qaapprobe',
                        options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'probe' },
                        models: { probe: { name: 'probe', tool_call: true, limit: { context: 100000, output: 4000 } } },
                    },
                },
            }),
        };
    }

    /**
     * The spawn of the probe run. With a drop OpenCode starts in `/` and a shell running as the agent enters `cwd`:
     * the child chdirs before it drops to the agent uid (libuv order), and a tenant root without CAP_DAC_OVERRIDE
     * cannot enter the agent's 0700 directory, which made every probe die with EACCES before OpenCode ran.
     */
    protected buildProbeSpawn(command: string, cwd: string, drop?: { uid: number; gid: number }): { file: string; args: string[]; cwd: string } {
        const args = ['run', '--format', 'json', '-m', 'qaapprobe/probe', 'probe'];
        if (!drop) {
            return { file: command, args, cwd };
        }
        return { file: '/bin/sh', args: ['-c', 'cd -- "$1" && shift && exec "$@"', 'qaap-oc-probe', cwd, command, ...args], cwd: path.parse(cwd).root };
    }

    /** Runs the probe child to completion; returns why it did not run cleanly (spawn error, timeout), if it did not. */
    protected async runChild(command: string, cwd: string, env: NodeJS.ProcessEnv, drop?: { uid: number; gid: number }): Promise<string | undefined> {
        const spec = this.buildProbeSpawn(command, cwd, drop);
        return (await this.runBounded(spec.file, spec.args, { env, cwd: spec.cwd, timeoutMs: PROBE_TIMEOUT_MS }, drop)).failure;
    }

    /**
     * Every child of the probe goes through here. It resolves only once the child exited (or never started), so the
     * sandbox is never removed under a running OpenCode. A timeout kills it as the agent when this process may not:
     * a tenant root has no CAP_KILL, and Node's own `timeout` option then fails with `kill EPERM` and leaves it running.
     */
    protected runBounded(file: string, args: string[], options: {
        readonly env: NodeJS.ProcessEnv;
        readonly cwd: string;
        readonly timeoutMs: number;
        readonly maxStdoutBytes?: number;
    }, drop?: { uid: number; gid: number }): Promise<{ code?: number; stdout: string; failure?: string }> {
        return new Promise(resolve => {
            let failure: string | undefined;
            let stdout = '';
            let child: ChildProcess;
            try {
                child = spawn(file, args, {
                    cwd: options.cwd, env: options.env, stdio: ['ignore', options.maxStdoutBytes ? 'pipe' : 'ignore', 'ignore'],
                    ...(drop ? { uid: drop.uid, gid: drop.gid } : {}),
                });
            } catch (error) {
                resolve({ stdout, failure: `could not start: ${error instanceof Error ? error.message : String(error)}` });
                return;
            }
            child.stdout?.setEncoding('utf8');
            child.stdout?.on('data', (chunk: string) => {
                if (stdout.length + chunk.length > (options.maxStdoutBytes ?? 0)) {
                    failure ??= 'printed too much';
                    this.killChild(child, drop);
                    return;
                }
                stdout += chunk;
            });
            const timer = setTimeout(() => {
                failure ??= `timed out after ${options.timeoutMs / 1000} s`;
                this.killChild(child, drop);
            }, options.timeoutMs);
            let settled = false;
            const finish = (exitCode: number | null): void => { // eslint-disable-line no-null/no-null
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    child.stdout?.destroy();
                    resolve({ code: exitCode ?? undefined, stdout, failure });
                }
            };
            child.once('close', code => finish(code));
            // A grandchild holding stdout open must not keep the probe waiting once the child itself is gone.
            child.once('exit', code => setTimeout(() => finish(code), 1_000).unref?.());
            child.once('error', error => {
                // A failed kill also lands here; only a failed spawn ends the run (the child never started).
                if (child.pid === undefined) {
                    clearTimeout(timer);
                    resolve({ stdout, failure: `could not start: ${error.message}` });
                }
            });
        });
    }

    /** SIGKILL for a probe child; on EPERM (a tenant root has no CAP_KILL) the signal is relayed as the agent uid. */
    protected killChild(child: ChildProcess, drop?: { uid: number; gid: number }): void {
        if (child.pid === undefined || typeof child.exitCode === 'number' || typeof child.signalCode === 'string') {
            return;
        }
        if (!drop) {
            child.kill('SIGKILL');
            return;
        }
        if (signalAgentProcess(child.pid, 'SIGKILL', drop) === 'failed') {
            console.warn(`[qaap-tool-gate] could not kill the OpenCode probe child pid=${child.pid}`);
        }
    }

    /**
     * The agent owns the file, so it is read like Codex reads agent-owned files: without following links,
     * only if it is a regular single-link file, capped in size. With a drop a child running as the agent reads it:
     * a tenant root without CAP_DAC_OVERRIDE cannot enter the agent's 0700 directory.
     */
    protected async readProbeFile(file: string, drop?: { uid: number; gid: number }): Promise<string[]> {
        if (drop) {
            return this.readProbeFileAsAgent(file, drop);
        }
        let fd: number | undefined;
        try {
            fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
            const stat = fs.fstatSync(fd);
            if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_PROBE_FILE_BYTES) {
                return [];
            }
            return fs.readFileSync(fd, 'utf8').split('\n');
        } catch {
            return [];
        } finally {
            if (fd !== undefined) {
                fs.closeSync(fd);
            }
        }
    }

    /** Same guarded read as {@link readProbeFile}, in a child running as the agent; overridable for tests. */
    protected async readProbeFileAsAgent(file: string, drop: { uid: number; gid: number }): Promise<string[]> {
        const result = await this.runBounded(process.execPath, ['-e', AGENT_READ_PROBE_FILE_SCRIPT, file, String(MAX_PROBE_FILE_BYTES)], {
            env: qaapNodeChildEnv({ PATH: process.env.PATH ?? '/usr/bin:/bin' }),
            cwd: path.parse(os.tmpdir()).root,
            timeoutMs: AGENT_READ_TIMEOUT_MS,
            maxStdoutBytes: MAX_PROBE_FILE_BYTES,
        }, drop);
        return result.code === 0 && !result.failure ? result.stdout.split('\n') : [];
    }

    /**
     * With a drop the agent owns everything in `agentDir`, so it is deleted by a child running as the agent
     * (`rm -rf` cannot be redirected into root-only files); this process then only removes the empty `base`.
     */
    protected async removeSandbox(sandbox: { base: string; agentDir: string }, drop: { uid: number; gid: number } | undefined): Promise<void> {
        try {
            if (drop) {
                await new Promise<void>(resolve => {
                    const child = spawn('rm', ['-rf', '--', sandbox.agentDir], { stdio: 'ignore', uid: drop.uid, gid: drop.gid, cwd: path.parse(os.tmpdir()).root });
                    child.once('exit', () => resolve());
                    child.once('error', () => resolve());
                });
                fs.rmdirSync(sandbox.base);
            } else {
                fs.rmSync(sandbox.base, { recursive: true, force: true });
            }
        } catch {
            // A leftover empty or agent-owned directory under the OS temp dir is harmless; never recurse as root.
        }
    }

    /** HOME, TMPDIR and the XDG dirs, all inside `agentDir`: nothing OpenCode writes reaches the passwd home. */
    protected privateHomeEnv(agentDir: string): NodeJS.ProcessEnv {
        return {
            HOME: agentDir,
            TMPDIR: agentDir,
            XDG_CONFIG_HOME: path.join(agentDir, 'xdg-config'),
            XDG_DATA_HOME: path.join(agentDir, 'xdg-data'),
            XDG_STATE_HOME: path.join(agentDir, 'xdg-state'),
            XDG_CACHE_HOME: path.join(agentDir, 'xdg-cache'),
        };
    }

    /** Minimal OpenAI-compatible streaming endpoint whose only answer is one `bash` tool call. */
    protected startFakeProvider(): Promise<{ port: number; close: () => void }> {
        return new Promise(resolve => {
            const server = http.createServer((req, res) => {
                const chunks: Buffer[] = [];
                req.on('data', chunk => chunks.push(chunk));
                req.on('end', () => {
                    const answered = Buffer.concat(chunks).toString('utf8').includes('"role":"tool"');
                    res.writeHead(200, { 'content-type': 'text/event-stream' });
                    const base = { id: 'probe', object: 'chat.completion.chunk', created: 1, model: 'probe' };
                    const send = (value: unknown): void => { res.write(`data: ${JSON.stringify(value)}\n\n`); };
                    if (answered) {
                        send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'done' } }] });
                        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
                        res.write('data: [DONE]\n\n');
                        res.end();
                        return;
                    }
                    send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_probe', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'true', description: 'probe' }) } }] } }] });
                    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
                    res.write('data: [DONE]\n\n');
                    res.end();
                });
            });
            server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as AddressInfo).port, close: () => server.close() }));
        });
    }
}

/** Process-wide probe: the spawn path awaits `ensure`, the synchronous env wiring reads `verdict`. */
export const QAAP_OPENCODE_GATE_PROBE = new QaapOpencodeGateProbe();
