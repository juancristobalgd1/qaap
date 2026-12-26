// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { execFile, spawn, spawnSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveQaapHarnessCapabilities } from '@theia/qaap-shared-core/lib/common/qaap-harness-capabilities';
import { quoteShellArg } from './qaap-agent-task-runner-utils';
import { withSelfEnforcedDeadline } from './qaap-exec-file-group';
import { QAAP_AGENT_DELEGATION_ENV_PREFIX, QAAP_AGENT_DELEGATION_TOKEN_ENV, QAAP_AGENT_DELEGATION_URL_ENV } from '../common/qaap-agent-delegation-protocol';
import { QAAP_AGENT_MCP_TOOLSETS_ENV } from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import { QAAP_AGENT_MCP_HOT_TOOLSETS_ENV } from '@theia/qaap-shared-core/lib/common/qaap-agent-mcp-catalog-protocol';
import { resolveQaapCloudWorkspaceResource } from './qaap-cloud-workspace-resource';
import { nls } from '@theia/core/lib/common/nls';
import { qaapNodeChildEnv } from '@theia/qaap-shared-core/lib/node/qaap-node-child-env';

/** File name of the standalone Codex PreToolUse hook shipped in this package's `resources/`. */
export const QAAP_TOOL_GATE_CODEX_HOOK_FILE = 'qaap-tool-gate-codex-hook.mjs';

/** Margin between the hook timeout and the gate ask window: the gate must always answer first. */
const HOOK_TIMEOUT_MARGIN_SEC = 60;
const STALE_OVERLAY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const HOOK_KEY_SUFFIX = 'pre_tool_use:0:0';
const BASE_PREFIX = 'qaap-codex-gate-';
const MAX_SECRET_FILE_BYTES = 1024 * 1024;
// O_NOFOLLOW does not exist on Windows (where tenant privilege drops do not apply either).
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
/**
 * Base mode with a drop: sticky, writable and traversable by others, NOT readable. The agent can create its own
 * task dir but cannot list or delete entries that are not its own.
 */
const AGENT_BASE_MODE = 0o1733;

interface SafeRead {
    readonly text: string;
    readonly uid: number;
    readonly gid: number;
}

/** Absolute path of the Codex gate hook, resolved from the compiled module location at spawn time. */
export function resolveQaapToolGateCodexHookPath(): string {
    return resolveQaapCloudWorkspaceResource(QAAP_TOOL_GATE_CODEX_HOOK_FILE);
}

export interface QaapCodexGateOverlayOptions {
    readonly taskId: string;
    /** The workspace Codex runs in. */
    readonly cwd: string;
    /** Per-project folder trust decision: only a trusted folder may load its own `.codex` config and hooks. */
    readonly folderTrusted: boolean;
    /** The Codex home the owner signed in to (`auth.json`, `config.toml`). Read only. */
    readonly sourceCodexHome: string;
    /**
     * The Codex executable the trust check runs (`codex --version`, `codex app-server`). A harness instance passes
     * its own binary; undefined keeps `codex` from the PATH.
     */
    readonly codexBin?: string;
    readonly askTtlSec: number;
    /**
     * The OS identity Codex runs as (`setpriv` drop in tenant mode). When it differs from this process,
     * the overlay is created owned by it and the trust probe runs as it: a 0700 root-owned home would be
     * unreadable to Codex and every task would fail.
     */
    readonly agentIdentity?: { readonly uid?: number; readonly gid?: number };
    /** Where overlays live. Defaults to a private directory under the OS temp dir. */
    readonly overlayRoot?: string;
    readonly nodeBin?: string;
    readonly hookPath?: string;
    /** The task runs in the per-task sandbox container: Codex's own bubblewrap sandbox cannot start there and is off. */
    readonly ownSandboxOff?: boolean;
    /** Agent delegation: the `qaaq` MCP server and the parent's guidance (see {@link QaapCodexDelegationMcp}). */
    readonly delegationMcp?: QaapCodexDelegationMcp;
}

/**
 * The delegation MCP server for a Codex parent turn. Rendered as `[mcp_servers.qaaq]` with `env_vars`, so Codex
 * forwards `QAAP_DELEGATION_URL` / `QAAP_DELEGATION_TOKEN` from its own environment to the shim: the token is
 * never written to the overlay. `instructions` becomes `developer_instructions`.
 */
export interface QaapCodexDelegationMcp {
    /** Per-task server name (`qaaq_<nonce>`), which the gate auto-allow compares tool names against. */
    readonly serverName: string;
    readonly nodeBin: string;
    readonly shimPath: string;
    readonly electronRunAsNode: boolean;
    readonly instructions: string;
    /** Toolsets the shim lists (`QAAP_AGENT_MCP_TOOLSETS`, not a secret, so it is written to the overlay); absent: delegate. */
    readonly toolsets?: readonly string[];
    /** On-demand tools: the toolsets the shim lists in full (`QAAP_AGENT_MCP_HOT_TOOLSETS`, not a secret); absent: all of them. */
    readonly hotToolsets?: readonly string[];
    /** Additional stdio MCP servers supplied by enabled Qaap plugins. */
    readonly externalMcpServers?: readonly { readonly name: string; readonly command: string; readonly args: readonly string[] }[];
}

/** Owner `[mcp_servers.qaaq*]` tables are dropped when delegation is injected: none may pose as Qaap's server. */
const QAAP_CODEX_DELEGATION_SERVER_PREFIX = 'qaaq';
/**
 * Since Codex 0.180 an MCP tool that is not declared read-only asks for approval, and with `approval_policy = "never"` it is refused
 * without asking. The hook of this overlay already sends each call to the Qaap gate, which asks the user when the policy says so.
 */
export const QAAP_CODEX_MCP_TOOLS_DECIDED_BY_GATE = 'default_tools_approval_mode = "approve"';
/** Codex's MCP tool-call timeout for the shim: outlasts the 15-minute `ask_user_question` TTL plus slack. */
export const QAAP_CODEX_DELEGATION_TOOL_TIMEOUT_SEC = 960;

export interface QaapCodexGateOverlay {
    /** Value of `CODEX_HOME` for the Codex process. */
    readonly codexHome: string;
    /** Writes a refreshed `auth.json` back to the owner's home, then deletes the overlay. Idempotent. */
    dispose(): void;
    /** Delegation was requested but left out: the owner's shell policy cannot be merged safely. The caller must withdraw the token. */
    readonly delegationSkipped?: boolean;
}

/** Checks that Codex really considers the generated hook trusted. Injectable so tests need no Codex binary. */
export type QaapCodexHookTrustProbe = (codexHome: string, cwd: string, env: NodeJS.ProcessEnv, identity?: { uid: number; gid?: number }, codexBin?: string) => Promise<'trusted' | 'untrusted' | 'missing'>;

/**
 * Builds the per-task `CODEX_HOME` that routes every Codex tool call through the Qaap gate.
 *
 * Contract (verified on codex-cli 0.165, see doc/qaap-codex-tool-gate.md):
 * - A hook is only run once its content hash is trusted in `config.toml` (`hooks.state`), and an
 *   untrusted hook is skipped silently, so a wrong hash would let tools run UNGATED. The hash is
 *   therefore computed locally and confirmed against Codex itself (`hooks/list`) once per Codex
 *   version; a mismatch fails the spawn.
 * - `codex exec` trusts its own cwd by writing a `[projects]` entry. An explicit `untrusted` entry is
 *   honoured and keeps project hooks and project config out; this is why untrusted folders get one.
 * - A hook that crashes or times out lets the tool run, so the command ends in `|| exit 2`.
 */
export class QaapCodexGateOverlayBuilder {

    protected readonly verifiedVersions = new Set<string>();
    /** Deduplicates concurrent `verifyOnce` hook-trust probes so parallel Codex turns share one `codex app-server`. */
    protected readonly pendingVerifications = new Map<string, Promise<void>>();
    /** Stat-keyed `codex --version` cache: avoids re-spawning `codex --version` when the binary on disk is unchanged. */
    protected static readonly codexVersionCache = new Map<string, string>();

    /** Clears the stat-keyed `codex --version` cache (primarily for tests). */
    static resetCodexVersionCache(): void {
        QaapCodexGateOverlayBuilder.codexVersionCache.clear();
    }

    constructor(protected readonly probe: QaapCodexHookTrustProbe = QaapCodexGateOverlayBuilder.probeWithAppServer) { }

    async create(options: QaapCodexGateOverlayOptions, env: NodeJS.ProcessEnv = process.env): Promise<QaapCodexGateOverlay> {
        const drop = this.resolveDrop(options.agentIdentity);
        // Codex keys hook trust by the CANONICAL hooks.json path (macOS /var -> /private/var): a symlinked
        // path would leave the hook untrusted, and an untrusted hook is skipped silently.
        const base = QaapCodexGateOverlayBuilder.canonical(this.resolveBase(options.overlayRoot, drop));
        this.sweepStale(base);
        // With a drop the agent creates its own task dir (root has no CAP_CHOWN to hand one over), so the
        // name is unpredictable and the directory does not exist yet. Without a drop it is mkdtemp'd as before.
        const taskDir = drop
            ? path.join(base, this.agentTaskDirName(options.taskId))
            : fs.mkdtempSync(path.join(base, `${QaapCodexGateOverlayBuilder.safeSegment(options.taskId)}-`));
        const codexHome = path.join(taskDir, 'codex-home');
        if (!drop) {
            // Root-owned 0700 until everything is written, so nothing can be planted while root builds.
            fs.mkdirSync(codexHome, { mode: 0o700 });
        }
        const overlayAuth = path.join(codexHome, 'auth.json');
        const sourceAuth = path.join(options.sourceCodexHome, 'auth.json');
        const sourceConfigPath = path.join(options.sourceCodexHome, 'config.toml');
        // Codex writes its session rollouts (the usage panel's Codex source) below CODEX_HOME; the overlay is
        // deleted after the task, so they are moved to the owner's own Codex home first.
        const sourceSessions = path.join(options.sourceCodexHome, 'sessions');
        const expectedUid = drop ? drop.uid : QaapCodexGateOverlayBuilder.currentUid();
        let initialAuth: SafeRead | undefined;
        let delegationSkipped = false;
        let disposed = false;
        const dispose = (): void => {
            if (disposed) {
                return;
            }
            disposed = true;
            if (drop) {
                // The overlay and the owner's home belong to the agent uid: root never walks them by path.
                this.finishAsAgent(drop, taskDir, overlayAuth, sourceAuth, initialAuth?.text, { codexHome, sourceSessions });
            } else {
                this.writeBackRefreshedAuth(taskDir, codexHome, overlayAuth, sourceAuth, initialAuth, expectedUid);
                QaapCodexGateOverlayBuilder.harvestSessions(codexHome, sourceSessions);
                this.removeTaskTree(taskDir);
            }
        };
        try {
            let sourceConfig: string | undefined;
            if (drop) {
                // Root cannot read the owner's 0600 files without CAP_DAC_OVERRIDE: they are read as the agent.
                const [authText, configText] = await this.readAsAgentAsync(drop, [sourceAuth, sourceConfigPath]);
                initialAuth = authText === undefined ? undefined : { text: authText, uid: drop.uid, gid: drop.gid ?? drop.uid };
                sourceConfig = configText;
            } else {
                // The owner's files are read as the owner would: a link to a root-only file is refused.
                initialAuth = QaapCodexGateOverlayBuilder.readRegularFile(sourceAuth, true, undefined);
                sourceConfig = QaapCodexGateOverlayBuilder.readRegularFile(sourceConfigPath, true, undefined)?.text;
            }
            const blockedReason = options.delegationMcp ? QaapCodexGateOverlayBuilder.delegationBlockedReason(sourceConfig) : undefined;
            delegationSkipped = blockedReason !== undefined;
            if (blockedReason) {
                console.info(`[qaap-codex-gate] delegation not injected for this turn: the owner's Codex config has ${blockedReason}`);
            }
            const hooksPath = path.join(codexHome, 'hooks.json');
            const hookCommand = this.hookCommand(options);
            const timeoutSec = Math.max(1, Math.round(options.askTtlSec)) + HOOK_TIMEOUT_MARGIN_SEC;
            const trustedHash = QaapCodexGateOverlayBuilder.hookHash(hookCommand, timeoutSec);
            const files: Array<{ path: string; text: string }> = [];
            if (initialAuth) {
                files.push({ path: overlayAuth, text: initialAuth.text });
            }
            files.push({ path: hooksPath, text: QaapCodexGateOverlayBuilder.renderHooksJson(hookCommand, timeoutSec) });
            files.push({
                path: path.join(codexHome, 'config.toml'),
                text: QaapCodexGateOverlayBuilder.renderConfigToml({
                    cwd: QaapCodexGateOverlayBuilder.canonical(options.cwd),
                    folderTrusted: options.folderTrusted,
                    hookStateKey: `${hooksPath}:${HOOK_KEY_SUFFIX}`,
                    trustedHash,
                    sourceConfig,
                    ownSandboxOff: options.ownSandboxOff,
                    ...(options.delegationMcp && !delegationSkipped ? { delegationMcp: options.delegationMcp } : {}),
                }),
            });
            if (drop) {
                // The agent creates the task dir, codex-home and the files itself; root only checks the result.
                if (!(await this.buildAsAgentAsync(drop, { taskDir, codexHome, files }))) {
                    // This is also the real reachability test: tenant access is granted by ACLs (runc) or a shared group
                    // (gVisor), which mode bits do not show, so only acting as the agent proves the base is reachable.
                    throw new Error(`Could not create the Codex overlay as the agent user (uid ${drop.uid}) in ${path.dirname(taskDir)}: `
                        + 'the agent must be able to reach and write that directory (set QAAP_CODEX_GATE_DIR to one it can reach).');
                }
                this.verifyAgentTaskDir(taskDir, drop);
            } else {
                for (const file of files) {
                    this.writeOwnedFile(file.path, file.text);
                }
            }
            await this.verifyOnce(codexHome, options.cwd, env, drop, options.codexBin);
        } catch (error) {
            dispose();
            throw error;
        }
        return { codexHome, dispose, ...(delegationSkipped ? { delegationSkipped: true } : {}) };
    }

    protected hookCommand(options: QaapCodexGateOverlayOptions): string {
        const node = quoteShellArg(options.nodeBin ?? process.execPath);
        const hook = quoteShellArg(options.hookPath ?? resolveQaapToolGateCodexHookPath());
        // `|| exit 2`: any crash (exit 1, missing node) would otherwise let the tool run.
        return `${node} ${hook} --dialect codex || exit 2`;
    }

    /** The identity to drop to, only when it really differs from this process (root backend, agent uid). */
    protected resolveDrop(identity: QaapCodexGateOverlayOptions['agentIdentity']): { uid: number; gid?: number } | undefined {
        const current = typeof process.getuid === 'function' ? process.getuid() : undefined;
        if (identity?.uid === undefined || identity.uid === current) {
            return undefined;
        }
        return { uid: identity.uid, gid: identity.gid };
    }

    /** Creates a file root owns exclusively (O_EXCL|O_NOFOLLOW). Only used without a drop: with a drop the agent writes it. */
    protected writeOwnedFile(file: string, text: string): void {
        const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
        try {
            fs.writeSync(fd, text);
        } finally {
            fs.closeSync(fd);
        }
    }

    /**
     * Name of the task dir the agent creates under a drop. Generated by root, so it is unpredictable: the agent
     * cannot list the base (0733 sticky) to find or pre-plant it. Overridable for tests.
     */
    protected agentTaskDirName(taskId: string): string {
        return `${QaapCodexGateOverlayBuilder.safeSegment(taskId)}-${crypto.randomBytes(8).toString('hex')}`;
    }

    /**
     * The only chown left: by file descriptor, and only for a refreshed login written by root without a drop
     * (uid 0 with the owner's uid). Never used with a drop: CAP_CHOWN is not granted to the backend.
     */
    protected handOver(fd: number, _target: string, owner: { uid: number; gid?: number }): void {
        fs.fchownSync(fd, owner.uid, owner.gid ?? owner.uid);
    }

    protected async verifyOnce(codexHome: string, cwd: string, env: NodeJS.ProcessEnv, identity?: { uid: number; gid?: number }, codexBin?: string): Promise<void> {
        const version = await QaapCodexGateOverlayBuilder.codexVersion(env, codexBin, identity);
        if (this.verifiedVersions.has(version)) {
            return;
        }
        const inFlightKey = `${version}\0${codexBin ?? 'codex'}\0${identity ? `${identity.uid}:${identity.gid ?? identity.uid}` : 'self'}`;
        const existing = version !== 'unknown' ? this.pendingVerifications.get(inFlightKey) : undefined;
        if (existing) {
            return existing;
        }
        const run = (async (): Promise<void> => {
            const status = await this.probe(codexHome, cwd, env, identity, codexBin);
            if (status !== 'trusted') {
                throw new Error(`Codex does not trust the Qaap safety hook (${status}, codex ${version}); refusing to run Codex without the gate.`);
            }
            // An unknown version (the probe failed) must not stand for every future codex: verify again next time.
            if (version !== 'unknown') {
                this.verifiedVersions.add(version);
            }
        })();
        if (version !== 'unknown') {
            this.pendingVerifications.set(inFlightKey, run);
        }
        try {
            await run;
        } finally {
            if (this.pendingVerifications.get(inFlightKey) === run) {
                this.pendingVerifications.delete(inFlightKey);
            }
        }
    }

    /**
     * Rewrites an `auth.json` Codex refreshed during the task back to the owner's home (refresh tokens
     * rotate). Compare-and-swap: only while the owner's file is still what we copied. The overlay is
     * agent-controlled, so root reads it only as a regular, single-link file owned by the agent
     * (O_NOFOLLOW); a link to a root-only file is therefore never read, let alone copied.
     */
    protected writeBackRefreshedAuth(taskDir: string, codexHome: string, overlayAuth: string, sourceAuth: string,
        initial: SafeRead | undefined, expectedUid: number | undefined): void {
        try {
            if (!initial) {
                return;
            }
            for (const dir of [taskDir, codexHome]) {
                if (!fs.lstatSync(dir).isDirectory()) {
                    console.warn('[qaap-codex-gate] overlay layout was tampered with; not writing the Codex login back');
                    return;
                }
            }
            const refreshed = QaapCodexGateOverlayBuilder.readRegularFile(overlayAuth, false, expectedUid);
            if (!refreshed || refreshed.text === initial.text) {
                return;
            }
            JSON.parse(refreshed.text);
            const target = fs.realpathSync(sourceAuth);
            if (QaapCodexGateOverlayBuilder.readRegularFile(target, false, undefined)?.text !== initial.text) {
                console.warn('[qaap-codex-gate] the Codex login changed during the task; not overwriting it with the refreshed copy');
                return;
            }
            const temp = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
            const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
            try {
                fs.writeSync(fd, refreshed.text);
                // Only chown when the new file is not already the owner's: a no-op chown is never requested.
                if (QaapCodexGateOverlayBuilder.currentUid() === 0) {
                    const current = fs.fstatSync(fd);
                    if (current.uid !== initial.uid || current.gid !== initial.gid) {
                        this.handOver(fd, temp, { uid: initial.uid, gid: initial.gid });
                    }
                }
            } finally {
                fs.closeSync(fd);
            }
            fs.renameSync(temp, target);
        } catch (error) {
            console.warn('[qaap-codex-gate] could not write the refreshed Codex login back', error instanceof Error ? error.message : String(error));
        }
    }

    /** `hooks.json` in Codex's schema. The field is `timeout` (seconds); `timeoutSec` is silently ignored. */
    static renderHooksJson(command: string, timeoutSec: number): string {
        return `${JSON.stringify({
            hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command, timeout: timeoutSec }] }] },
        }, undefined, 2)}\n`;
    }

    /** Codex's trust hash for one command hook: sha256 of the key-sorted normalized identity. */
    static hookHash(command: string, timeoutSec: number): string {
        const identity = { event_name: 'pre_tool_use', hooks: [{ async: false, command, timeout: timeoutSec, type: 'command' }], matcher: '*' };
        return `sha256:${crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;
    }

    static renderConfigToml(input: {
        cwd: string;
        folderTrusted: boolean;
        hookStateKey: string;
        trustedHash: string;
        sourceConfig: string | undefined;
        ownSandboxOff?: boolean;
        delegationMcp?: QaapCodexDelegationMcp;
    }): string {
        // An owner policy that cannot be merged safely gets no delegation at all (see delegationBlockedReason).
        const delegationMcp = input.delegationMcp && !QaapCodexGateOverlayBuilder.delegationBlockedReason(input.sourceConfig) ? input.delegationMcp : undefined;
        const lines = [
            '# Generated by Qaap for one task. Never edit: deleted when the task ends.',
            // The hook is the approval authority; Codex must not also prompt (no tty in `exec`).
            'approval_policy = "never"',
            // In the per-task container the container isolates (bubblewrap needs user namespaces it cannot get).
            `sandbox_mode = "${input.ownSandboxOff ? 'danger-full-access' : 'workspace-write'}"`,
        ];
        let source = input.sourceConfig ? QaapCodexGateOverlayBuilder.filterSourceConfig(input.sourceConfig, !!delegationMcp) : '';
        if (delegationMcp) {
            // The delegation token sits in Codex's env (for `env_vars`): its shell tool must never inherit it.
            const excluded = QaapCodexGateOverlayBuilder.excludeDelegationFromShellEnvironment(source);
            source = 'source' in excluded ? excluded.source : source;
            // One top-level `developer_instructions` only (a second one is a TOML error): the owner's single-line
            // value is kept in front of the delegation guidance; a multi-line one keeps the guidance out.
            const owned = QaapCodexGateOverlayBuilder.takeDeveloperInstructions(source);
            source = owned.rest;
            if (owned.value !== false) {
                const merged = owned.value ? `${owned.value}\n\n${delegationMcp.instructions}` : delegationMcp.instructions;
                lines.push(`developer_instructions = ${JSON.stringify(merged)}`);
            }
        }
        lines.push('');
        if (source) {
            lines.push(source, '');
        }
        if (!input.folderTrusted) {
            // Without an entry `codex exec` trusts its cwd itself and would load project hooks and config.
            lines.push(`[projects.${JSON.stringify(input.cwd)}]`, 'trust_level = "untrusted"', '');
        }
        lines.push(`[hooks.state.${JSON.stringify(input.hookStateKey)}]`, `trusted_hash = ${JSON.stringify(input.trustedHash)}`, '');
        if (delegationMcp) {
            const mcp = delegationMcp;
            lines.push(
                `[mcp_servers.${mcp.serverName}]`,
                `command = ${JSON.stringify(mcp.nodeBin)}`,
                `args = [${JSON.stringify(mcp.shimPath)}]`,
                // Forwarded from Codex's own env by name: the secret never lands in this file.
                `env_vars = [${JSON.stringify(QAAP_AGENT_DELEGATION_URL_ENV)}, ${JSON.stringify(QAAP_AGENT_DELEGATION_TOKEN_ENV)}]`,
                ...QaapCodexGateOverlayBuilder.shimEnvTable(mcp),
                'startup_timeout_sec = 20',
                `tool_timeout_sec = ${QAAP_CODEX_DELEGATION_TOOL_TIMEOUT_SEC}`,
                QAAP_CODEX_MCP_TOOLS_DECIDED_BY_GATE,
                '',
            );
            for (const ext of mcp.externalMcpServers ?? []) {
                if (QaapCodexGateOverlayBuilder.hasTomlMcpServerSection(source, ext.name)) {
                    continue;
                }
                lines.push(
                    `[mcp_servers.${ext.name}]`,
                    `command = ${JSON.stringify(ext.command)}`,
                    `args = [${ext.args.map(arg => JSON.stringify(arg)).join(', ')}]`,
                    'startup_timeout_sec = 20',
                    QAAP_CODEX_MCP_TOOLS_DECIDED_BY_GATE,
                    '',
                );
            }
        }
        return lines.join('\n');
    }

    /** True when the owner's TOML already defines `[mcp_servers.<name>]` (or a sub-table of it). */
    static hasTomlMcpServerSection(toml: string, name: string): boolean {
        const needle = name.toLowerCase();
        for (const line of toml.split(/\r?\n/)) {
            const header = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
            if (!header) {
                continue;
            }
            const section = header[1].trim().toLowerCase();
            const match = /^mcp_servers\.(?:"([^"]+)"|'([^']+)'|([^.\s]+))/.exec(section);
            const serverKey = match?.[1] ?? match?.[2] ?? match?.[3];
            if (serverKey === needle) {
                return true;
            }
        }
        return false;
    }

    /** The `env` table of the Qaap MCP server: toolsets and node mode, both non-secret (the token comes via `env_vars`). */
    static shimEnvTable(mcp: Pick<QaapCodexDelegationMcp, 'electronRunAsNode' | 'toolsets' | 'hotToolsets'>): string[] {
        const entries = [
            ...(mcp.toolsets ? [`${QAAP_AGENT_MCP_TOOLSETS_ENV} = ${JSON.stringify(mcp.toolsets.join(','))}`] : []),
            ...(mcp.toolsets && mcp.hotToolsets ? [`${QAAP_AGENT_MCP_HOT_TOOLSETS_ENV} = ${JSON.stringify(mcp.hotToolsets.join(','))}`] : []),
            ...(mcp.electronRunAsNode ? ['ELECTRON_RUN_AS_NODE = "1"'] : []),
        ];
        return entries.length ? [`env = { ${entries.join(', ')} }`] : [];
    }

    /**
     * Adds `QAAP_DELEGATION_*` to the `exclude` list of Codex's `shell_environment_policy`, so the shell tool never
     * inherits the delegation token that sits in Codex's own env (for `env_vars`). The owner's policy is MERGED,
     * never replaced: `ignore_default_excludes` and every other key stay as the owner wrote them, and the owner's
     * `exclude` patterns (single- or multi-line array of strings) are kept in front of ours. As far as Codex's
     * documented policy order goes (inherit, default excludes unless ignored, then the custom `exclude`, then
     * `set`, then `include_only`), `exclude` applies even with `ignore_default_excludes = true`; the repo holds no
     * Codex source or test to confirm it, so this is documentation-based. The MCP server is unaffected: `env_vars`
     * reads Codex's own environment.
     *
     * Owner forms that cannot be merged safely (inline table or dotted keys for the policy, a policy inside a
     * `[profiles.*]` table, an `exclude` this parser does not fully understand) yield `unmergeable` with a static
     * reason and NO source: the caller must not inject delegation into that turn, rather than drop the owner's policy.
     */
    static excludeDelegationFromShellEnvironment(source: string): { readonly source: string } | { readonly unmergeable: string } {
        const pattern = `${QAAP_AGENT_DELEGATION_ENV_PREFIX}*`;
        const lines = source.split('\n');
        const out: string[] = [];
        let inPolicy = false;
        let ownerPatterns: string[] = [];
        let policyHeaderIndex = -1;
        const policyKeyLine = /^\s*["']?shell_environment_policy["']?\s*[.=]/;
        const skipValue = (start: number): number => {
            // Index of the last line of the (possibly multi-line array) value that starts on `start`.
            let depth = 0;
            let quote: string | undefined;
            for (let i = start; i < lines.length; i++) {
                const text = i === start ? lines[i].slice(lines[i].indexOf('=') + 1) : lines[i];
                for (const ch of text) {
                    if (quote) {
                        if (ch === quote) {
                            quote = undefined;
                        }
                    } else if (ch === '"' || ch === '\'') {
                        quote = ch;
                    } else if (ch === '[' || ch === '{') {
                        depth++;
                    } else if (ch === ']' || ch === '}') {
                        depth--;
                    } else if (ch === '#') {
                        break;
                    }
                }
                quote = undefined;
                if (depth <= 0) {
                    return i;
                }
            }
            return lines.length - 1;
        };
        let seenExclude = false;
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line);
            if (header) {
                const name = header[1].replace(/["']/g, '').trim();
                if (/(^|\.)shell_environment_policy(\.|$)/.test(name) && name !== 'shell_environment_policy' && !name.startsWith('shell_environment_policy.')) {
                    return { unmergeable: 'a shell_environment_policy table under another table (e.g. a profile)' };
                }
                inPolicy = name === 'shell_environment_policy';
                if (inPolicy) {
                    policyHeaderIndex = out.length;
                }
                out.push(line);
                continue;
            }
            if (policyKeyLine.test(line)) {
                // Top-level inline table / dotted keys, or the same inside another table (e.g. `[profiles.x]`).
                return { unmergeable: 'an inline-table or dotted-key shell_environment_policy' };
            }
            if (inPolicy && /^\s*exclude\s*=/.test(line)) {
                const last = skipValue(i);
                const valueText = [lines[i].slice(lines[i].indexOf('=') + 1), ...lines.slice(i + 1, last + 1)].join('\n');
                const parsed = seenExclude ? undefined : QaapCodexGateOverlayBuilder.parseTomlStringArray(valueText);
                if (!parsed) {
                    return { unmergeable: 'a shell_environment_policy.exclude this parser cannot read safely' };
                }
                seenExclude = true;
                ownerPatterns = parsed;
                i = last;
                continue;
            }
            out.push(line);
        }
        const exclude = `exclude = ${JSON.stringify([...new Set([...ownerPatterns, pattern])])}`;
        if (policyHeaderIndex >= 0) {
            out.splice(policyHeaderIndex + 1, 0, exclude);
        } else {
            out.push('', '[shell_environment_policy]', exclude);
        }
        return { source: out.join('\n').trim() };
    }

    /** Parses a TOML array of plain strings (one or many lines, comments allowed). Anything else returns undefined. */
    protected static parseTomlStringArray(text: string): string[] | undefined {
        const value = text.trim();
        if (!value.startsWith('[')) {
            return undefined;
        }
        const items: string[] = [];
        let i = 1;
        while (i < value.length) {
            const ch = value[i];
            if (ch === ']') {
                const rest = value.slice(i + 1).trim();
                return rest === '' || rest.startsWith('#') ? items : undefined;
            }
            if (/[\s,]/.test(ch)) {
                i++;
                continue;
            }
            if (ch === '#') {
                const newline = value.indexOf('\n', i);
                if (newline < 0) {
                    return undefined;
                }
                i = newline + 1;
                continue;
            }
            if (value.startsWith('"""', i) || value.startsWith('\'\'\'', i)) {
                return undefined;
            }
            if (ch === '"') {
                let end = i + 1;
                while (end < value.length && value[end] !== '"') {
                    end += value[end] === '\\' ? 2 : 1;
                }
                if (end >= value.length) {
                    return undefined;
                }
                try {
                    const item = JSON.parse(value.slice(i, end + 1)) as unknown;
                    if (typeof item !== 'string') {
                        return undefined;
                    }
                    items.push(item);
                } catch {
                    return undefined;
                }
                i = end + 1;
                continue;
            }
            if (ch === '\'') {
                const end = value.indexOf('\'', i + 1);
                if (end < 0 || value.slice(i, end).includes('\n')) {
                    return undefined;
                }
                items.push(value.slice(i + 1, end));
                i = end + 1;
                continue;
            }
            return undefined;
        }
        return undefined;
    }

    /**
     * Why delegation cannot be injected for this owner config (a static, secret-free reason), or undefined when the
     * policy merges safely. The caller then leaves delegation out of the turn instead of replacing the owner's policy.
     */
    static delegationBlockedReason(sourceConfig: string | undefined): string | undefined {
        if (!sourceConfig) {
            return undefined;
        }
        const filtered = QaapCodexGateOverlayBuilder.filterSourceConfig(sourceConfig, true);
        const merged = QaapCodexGateOverlayBuilder.excludeDelegationFromShellEnvironment(filtered);
        return 'unmergeable' in merged ? merged.unmergeable : undefined;
    }

    /**
     * Splits a top-level single-line `developer_instructions = "..."` out of a filtered config. `value` is the
     * owner's string ('' when there is none) or `false` when it is multi-line (left in place, untouched).
     */
    static takeDeveloperInstructions(source: string): { readonly value: string | false; readonly rest: string } {
        const lines = source.split('\n');
        const index = lines.findIndex((line, i) => /^\s*developer_instructions\s*=/.test(line)
            && !lines.slice(0, i).some(previous => /^\s*\[/.test(previous)));
        if (index < 0) {
            return { value: '', rest: source };
        }
        const match = /^\s*developer_instructions\s*=\s*("(?:[^"\\]|\\.)*")\s*(#.*)?$/.exec(lines[index]);
        if (!match) {
            return { value: false, rest: source };
        }
        try {
            const value = JSON.parse(match[1]) as string;
            return { value, rest: [...lines.slice(0, index), ...lines.slice(index + 1)].join('\n').trim() };
        } catch {
            return { value: false, rest: source };
        }
    }

    /**
     * Keeps the owner's provider, model and MCP settings but drops what the overlay owns: the approval
     * and sandbox keys, every `[projects]` and `[hooks]` table (their trust/hook state is regenerated).
     */
    static filterSourceConfig(source: string, dropDelegationServers: boolean = false): string {
        const kept: string[] = [];
        let skipping = false;
        let inTable = false;
        for (const line of source.split(/\r?\n/)) {
            const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line);
            if (header) {
                inTable = true;
                const name = header[1].replace(/["']/g, '');
                skipping = /^(projects|hooks)(\.|$)/.test(name)
                    || (dropDelegationServers && name.toLowerCase().startsWith(`mcp_servers.${QAAP_CODEX_DELEGATION_SERVER_PREFIX}`));
            }
            if (skipping) {
                continue;
            }
            if (!inTable && /^\s*(approval_policy|sandbox_mode|hooks|projects)\s*=/.test(line)) {
                continue;
            }
            kept.push(line);
        }
        return kept.join('\n').trim();
    }

    protected processBase: string | undefined;
    protected sweptBases = false;

    /**
     * Where overlays live. An explicit root (option or `QAAP_CODEX_GATE_DIR`) gets the usual checks. Otherwise
     * the base is an UNPREDICTABLE directory this process creates in the OS temp dir (the only place a
     * read-only tenant backend can write that the agent can also traverse): mkdtemp makes the name random,
     * so the agent cannot pre-plant a link there. It is re-verified (lstat) on every use and recreated if
     * it was tampered with.
     */
    protected resolveBase(explicit: string | undefined, drop: { uid: number } | undefined): string {
        const configured = explicit ?? (process.env.QAAP_CODEX_GATE_DIR?.trim() || undefined);
        if (configured) {
            return this.ensureBase(configured, drop);
        }
        if (!this.sweptBases) {
            this.sweptBases = true;
            this.sweepOldBases(os.tmpdir());
        }
        if (this.processBase) {
            try {
                this.verifyBase(this.processBase, drop);
                return this.processBase;
            } catch (error) {
                console.warn('[qaap-codex-gate] the overlay base failed verification; creating a new one');
                this.removeBase(this.processBase);
                this.processBase = undefined;
            }
        }
        const base = fs.mkdtempSync(path.join(os.tmpdir(), BASE_PREFIX));
        fs.chmodSync(base, drop ? AGENT_BASE_MODE : 0o700);
        this.verifyBase(base, drop);
        this.processBase = base;
        process.once('exit', () => this.removeBase(base));
        return base;
    }

    /** Old bases of crashed backends: real directories owned by us, idle for a day, never links. */
    protected sweepOldBases(tmpRoot: string): void {
        try {
            const uid = QaapCodexGateOverlayBuilder.currentUid();
            for (const entry of fs.readdirSync(tmpRoot)) {
                if (!entry.startsWith(BASE_PREFIX)) {
                    continue;
                }
                const dir = path.join(tmpRoot, entry);
                const stat = fs.lstatSync(dir);
                if (stat.isDirectory() && (uid === undefined || stat.uid === uid) && dir !== this.processBase
                    && Date.now() - stat.mtimeMs > STALE_OVERLAY_MAX_AGE_MS) {
                    this.removeBase(dir);
                }
            }
        } catch {
            // nothing to sweep
        }
    }

    protected static currentUid(): number | undefined {
        return typeof process.getuid === 'function' ? process.getuid() : undefined;
    }

    /**
     * The base directory is created and owned by this process (root when dropping) and is never chowned.
     * With a drop it is 1733 (sticky, see {@link AGENT_BASE_MODE}): the agent can create its own task directory
     * but cannot list or remove anything in it. A pre-existing link, foreign owner or readable base is refused.
     */
    protected ensureBase(base: string, drop: { uid: number } | undefined): string {
        fs.mkdirSync(base, { recursive: true, mode: drop ? AGENT_BASE_MODE : 0o700 });
        if (drop) {
            // mkdir applies the umask (0022 turns 1733 into 0711): migrate a fresh or legacy 0711 base only.
            // Anything else is left as it is, so verifyBase refuses it. lstat first: never chmod through a link.
            const stat = fs.lstatSync(base);
            if (stat.isDirectory() && (stat.mode & 0o777) === 0o711) {
                fs.chmodSync(base, AGENT_BASE_MODE);
            }
        }
        return this.verifyBase(base, drop);
    }

    /**
     * lstat checks: a real directory owned by this process. Without a drop: not accessible to others. With a drop:
     * sticky, traversable and writable by others (so the agent can create its task dir), not listable by others.
     */
    protected verifyBase(base: string, drop: { uid: number } | undefined): string {
        const stat = fs.lstatSync(base);
        const uid = QaapCodexGateOverlayBuilder.currentUid();
        if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) {
            throw new Error(`Refusing to use ${base} for Codex overlays: it is not a real directory owned by the backend.`);
        }
        const modeOk = drop
            ? (stat.mode & 0o1000) !== 0 && (stat.mode & 0o044) === 0 && (stat.mode & 0o003) === 0o003
            : (stat.mode & 0o077) === 0;
        if (!modeOk) {
            throw new Error(`Refusing to use ${base} for Codex overlays: its mode is ${(stat.mode & 0o777).toString(8)}.`);
        }
        if (drop) {
            this.assertParentNotAgentWritable(base, drop);
        }
        return base;
    }

    /**
     * With a drop the agent must not be able to rename or replace the base (it would then see and alter the task
     * dirs root verified): its parent is not the agent's and is either sticky (like `/tmp`) or not group/other-writable.
     */
    protected assertParentNotAgentWritable(base: string, drop: { uid: number }): void {
        const parent = path.dirname(fs.realpathSync(base));
        const stat = fs.statSync(parent);
        const sticky = (stat.mode & 0o1000) !== 0;
        if (stat.uid === drop.uid || (!sticky && (stat.mode & 0o022) !== 0)) {
            throw new Error(`Refusing to use ${base} for Codex overlays: its parent ${parent} is writable by the agent user.`);
        }
    }

    /** Reads a regular, single-link file without following a final link (or after resolving it, for the owner's files). */
    static readRegularFile(file: string, resolveLink: boolean, requiredUid: number | undefined): SafeRead | undefined {
        let target = file;
        if (resolveLink) {
            try {
                target = fs.realpathSync(file);
            } catch {
                return undefined;
            }
        }
        let fd: number;
        try {
            fd = fs.openSync(target, fs.constants.O_RDONLY | NOFOLLOW);
        } catch {
            return undefined;
        }
        try {
            const stat = fs.fstatSync(fd);
            if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_SECRET_FILE_BYTES || (requiredUid !== undefined && stat.uid !== requiredUid)) {
                console.warn('[qaap-codex-gate] refusing to read an unexpected file (link, hardlink or foreign owner)');
                return undefined;
            }
            return { text: fs.readFileSync(fd, 'utf8'), uid: stat.uid, gid: stat.gid };
        } finally {
            fs.closeSync(fd);
        }
    }

    /**
     * Script run AS THE AGENT'S UID (never as root) to finish a task: write a refreshed login back
     * (compare-and-swap) and empty the task directory. Whatever links the agent planted can then only
     * reach what the agent could already reach, because root never walks agent-owned trees by path.
     */
    protected static readonly AGENT_FINISH_SCRIPT = [
        "const fs=require('fs'),path=require('path');",
        "const i=JSON.parse(fs.readFileSync(0,'utf8'));",
        'try{if(typeof i.codexHome==="string"&&typeof i.sourceSessions==="string"){const src=path.join(i.codexHome,"sessions");',
        'const walk=d=>{let es;try{es=fs.readdirSync(d,{withFileTypes:true});}catch(e){return;}for(const e of es){const f=path.join(d,e.name);',
        'if(e.isDirectory()){walk(f);}else if(e.isFile()&&/^rollout-.*\\.jsonl(\\.zst)?$/.test(e.name)){const t=path.join(i.sourceSessions,path.relative(src,f));',
        'fs.mkdirSync(path.dirname(t),{recursive:true,mode:0o700});const tmp=t+"."+process.pid+".tmp";fs.copyFileSync(f,tmp);fs.renameSync(tmp,t);}}};walk(src);}}',
        'catch(e){process.stderr.write("session harvest skipped\\n");}',
        'try{if(typeof i.initial==="string"){const cur=fs.readFileSync(i.overlayAuth,"utf8");if(cur!==i.initial){JSON.parse(cur);',
        'const target=fs.realpathSync(i.sourceAuth);if(fs.readFileSync(target,"utf8")===i.initial){',
        'const tmp=target+"."+process.pid+".tmp";const fd=fs.openSync(tmp,"wx",0o600);fs.writeSync(fd,cur);fs.closeSync(fd);fs.renameSync(tmp,target);}}}}',
        'catch(e){process.stderr.write("login write-back skipped\\n");}',
        'let failed=false;',
        'for(const e of fs.readdirSync(i.taskDir)){try{fs.rmSync(path.join(i.taskDir,e),{recursive:true,force:true});}catch(e2){failed=true;}}',
        'process.exit(failed?1:0);',
    ].join('');

    /** Runs {@link AGENT_FINISH_SCRIPT} as `owner`. Returns false on any failure. Overridable for tests. */
    protected runAsOwner(owner: { uid: number; gid: number }, input: object): boolean {
        const result = spawnSync(process.execPath, ['-e', QaapCodexGateOverlayBuilder.AGENT_FINISH_SCRIPT], {
            uid: owner.uid, gid: owner.gid, cwd: '/', input: JSON.stringify(input), timeout: 30000,
            env: qaapNodeChildEnv({ PATH: process.env.PATH ?? '/usr/bin:/bin' }), stdio: ['pipe', 'ignore', 'ignore'],
        });
        return result.status === 0;
    }

    /**
     * Script run AS THE AGENT'S UID to create the task dir, `codex-home` and the overlay files, so they are owned
     * by the agent from the start (no chown exists). `taskDir` and `codexHome` must not exist yet: a pre-planted
     * entry makes the script fail.
     */
    protected static readonly AGENT_BUILD_SCRIPT = [
        "const fs=require('fs');",
        "const i=JSON.parse(fs.readFileSync(0,'utf8'));",
        'try{',
        'fs.mkdirSync(i.taskDir,{mode:0o700});',
        'fs.mkdirSync(i.codexHome,{mode:0o700});',
        'for(const f of i.files){const fd=fs.openSync(f.path,"wx",0o600);try{const b=Buffer.from(f.text,"utf8");let o=0;while(o<b.length){o+=fs.writeSync(fd,b,o,b.length-o);}}finally{fs.closeSync(fd);}}',
        '}catch(e){process.stderr.write(String(e&&e.message));process.exit(1);}',
    ].join('');

    /**
     * Script run AS THE AGENT'S UID to read the owner's files the way the agent could: each path is resolved, opened
     * without following a final link, and must be a regular single-link file under the size cap. Anything else is null.
     */
    protected static readonly AGENT_READ_SCRIPT = [
        "const fs=require('fs');",
        "const i=JSON.parse(fs.readFileSync(0,'utf8'));",
        'const read=p=>{try{const fd=fs.openSync(fs.realpathSync(p),fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));try{const st=fs.fstatSync(fd);if(!st.isFile()||st.nlink!==1||st.size>i.maxBytes){return null;}return fs.readFileSync(fd,"utf8");}finally{fs.closeSync(fd);}}catch(e){return null;}};',
        'process.stdout.write(JSON.stringify(i.files.map(p=>read(p))));',
    ].join('');

    /** Runs an agent script (optionally as `owner`) with a minimal env. Returns its stdout, or undefined on failure. */
    protected spawnAgentScript(owner: { uid: number; gid?: number } | undefined, script: string, input: object): string | undefined {
        const result = spawnSync(process.execPath, ['-e', script], {
            ...(owner ? { uid: owner.uid, gid: owner.gid ?? owner.uid } : {}),
            cwd: '/', input: JSON.stringify(input), timeout: 30000, maxBuffer: 16 * 1024 * 1024,
            env: qaapNodeChildEnv({ PATH: process.env.PATH ?? '/usr/bin:/bin' }), stdio: ['pipe', 'pipe', 'ignore'],
        });
        return result.status === 0 ? String(result.stdout) : undefined;
    }

    /** Runs an agent script asynchronously so overlay staging never freezes the Node event loop. */
    protected spawnAgentScriptAsync(owner: { uid: number; gid?: number } | undefined, script: string, input: object): Promise<string | undefined> {
        return new Promise(resolve => {
            let child: ReturnType<typeof spawn>;
            try {
                child = spawn(process.execPath, ['-e', script], {
                    ...(owner ? { uid: owner.uid, gid: owner.gid ?? owner.uid } : {}),
                    cwd: '/',
                    env: qaapNodeChildEnv({ PATH: process.env.PATH ?? '/usr/bin:/bin' }),
                    stdio: ['pipe', 'pipe', 'ignore'],
                });
            } catch {
                resolve(undefined);
                return;
            }
            let settled = false;
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            const maxBytes = 16 * 1024 * 1024;
            const finish = (value: string | undefined): void => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(value);
            };
            const timer = setTimeout(() => {
                try {
                    child.kill();
                } catch {
                    // ignore
                }
                finish(undefined);
            }, 30000);
            timer.unref?.();
            child.stdout?.on('data', (chunk: Buffer | string) => {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                totalBytes += buf.length;
                if (totalBytes > maxBytes) {
                    try {
                        child.kill();
                    } catch {
                        // ignore
                    }
                    finish(undefined);
                    return;
                }
                chunks.push(buf);
            });
            child.on('error', () => finish(undefined));
            child.on('close', code => {
                finish(code === 0 ? Buffer.concat(chunks).toString('utf8') : undefined);
            });
            try {
                child.stdin?.end(JSON.stringify(input));
            } catch {
                finish(undefined);
            }
        });
    }

    protected async buildAsAgentAsync(
        owner: { uid: number; gid?: number },
        input: { taskDir: string; codexHome: string; files: Array<{ path: string; text: string }> },
    ): Promise<boolean> {
        if (this.buildAsAgent !== QaapCodexGateOverlayBuilder.prototype.buildAsAgent) {
            return this.buildAsAgent(owner, input);
        }
        return (await this.spawnAgentScriptAsync(owner, QaapCodexGateOverlayBuilder.AGENT_BUILD_SCRIPT, input)) !== undefined;
    }

    protected async readAsAgentAsync(owner: { uid: number; gid?: number }, files: string[]): Promise<(string | undefined)[]> {
        if (this.readAsAgent !== QaapCodexGateOverlayBuilder.prototype.readAsAgent) {
            return this.readAsAgent(owner, files);
        }
        const output = await this.spawnAgentScriptAsync(owner, QaapCodexGateOverlayBuilder.AGENT_READ_SCRIPT, { files, maxBytes: MAX_SECRET_FILE_BYTES });
        try {
            const parsed: unknown = output === undefined ? undefined : JSON.parse(output);
            if (Array.isArray(parsed) && parsed.length === files.length) {
                return parsed.map(entry => typeof entry === 'string' ? entry : undefined);
            }
        } catch {
            // handled below
        }
        console.warn('[qaap-codex-gate] could not read the Codex login as the agent user; continuing without it');
        return files.map(() => undefined);
    }

    /** Creates the task dir, `codex-home` and the files as `owner`. Returns false on any failure. Overridable for tests. */
    protected buildAsAgent(owner: { uid: number; gid?: number }, input: { taskDir: string; codexHome: string; files: Array<{ path: string; text: string }> }): boolean {
        return this.spawnAgentScript(owner, QaapCodexGateOverlayBuilder.AGENT_BUILD_SCRIPT, input) !== undefined;
    }

    /**
     * Reads the owner's files as `owner`; entries that are missing or not a plain file are undefined. If the agent
     * child fails, every entry is undefined. Overridable for tests.
     */
    protected readAsAgent(owner: { uid: number; gid?: number }, files: string[]): (string | undefined)[] {
        const output = this.spawnAgentScript(owner, QaapCodexGateOverlayBuilder.AGENT_READ_SCRIPT, { files, maxBytes: MAX_SECRET_FILE_BYTES });
        try {
            const parsed: unknown = output === undefined ? undefined : JSON.parse(output);
            if (Array.isArray(parsed) && parsed.length === files.length) {
                return parsed.map(entry => typeof entry === 'string' ? entry : undefined);
            }
        } catch {
            // handled below
        }
        console.warn('[qaap-codex-gate] could not read the Codex login as the agent user; continuing without it');
        return files.map(() => undefined);
    }

    /** After the agent built the overlay: the task dir must be a real directory that the agent owns. Lstat only. */
    protected verifyAgentTaskDir(taskDir: string, drop: { uid: number; gid?: number }): void {
        const stat = fs.lstatSync(taskDir);
        if (!stat.isDirectory() || this.treeOwner(stat).uid !== drop.uid) {
            throw new Error(`Refusing to use ${taskDir} for the Codex overlay: the agent user did not create it.`);
        }
    }

    protected finishAsAgent(owner: { uid: number; gid?: number }, taskDir: string, overlayAuth: string, sourceAuth: string, initial: string | undefined,
        sessions?: { codexHome: string; sourceSessions: string }): void {
        try {
            if (this.treeOwner(fs.lstatSync(taskDir)).uid === QaapCodexGateOverlayBuilder.currentUid()) {
                // Never handed over (the build failed before the agent could touch it): root's own tree.
                this.removeTaskTree(taskDir);
                return;
            }
        } catch {
            return;
        }
        const ok = this.runAsOwner({ uid: owner.uid, gid: owner.gid ?? owner.uid }, { taskDir, overlayAuth, sourceAuth, initial: initial ?? null, ...(sessions ?? {}) });
        if (!ok) {
            console.warn('[qaap-codex-gate] could not finish the Codex overlay as the agent; it is left for the sweep and no login was written by root');
            return;
        }
        // Empty and owned by the agent but inside our private base: rmdir is the only call root makes.
        try {
            fs.rmdirSync(taskDir);
        } catch {
            // not empty (a background agent process): the sweep retries
        }
    }

    /**
     * Copies the session rollouts Codex wrote into the overlay (`<codexHome>/sessions/YYYY/MM/DD/rollout-*.jsonl`)
     * to the same relative path below the owner's `sessions`, so the usage panel still finds them once the overlay
     * is gone. Only used without a uid drop (this process is the agent); links are never followed. Best effort.
     */
    static harvestSessions(codexHome: string, sourceSessions: string): void {
        const source = path.join(codexHome, 'sessions');
        const visit = (directory: string): void => {
            let entries: fs.Dirent[];
            try {
                entries = fs.readdirSync(directory, { withFileTypes: true });
            } catch {
                return;
            }
            for (const entry of entries) {
                const file = path.join(directory, entry.name);
                if (entry.isDirectory()) {
                    visit(file);
                } else if (entry.isFile() && /^rollout-.*\.jsonl(\.zst)?$/.test(entry.name)) {
                    try {
                        const target = path.join(sourceSessions, path.relative(source, file));
                        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
                        const temp = `${target}.${process.pid}.tmp`;
                        fs.copyFileSync(file, temp);
                        fs.renameSync(temp, target);
                    } catch (error) {
                        console.warn('[qaap-codex-gate] could not keep a Codex session log', error instanceof Error ? error.message : String(error));
                    }
                }
            }
        };
        visit(source);
    }

    /** Owner of an entry, overridable for tests that cannot chown. */
    protected treeOwner(stat: fs.Stats): { uid: number; gid: number } {
        return { uid: stat.uid, gid: stat.gid };
    }

    /**
     * Removes one task directory without root ever recursing into a tree another uid controls: a tree owned
     * by another uid is emptied by a child running as that uid, then rmdir'd. Trees owned by this process
     * (dev, or root's own half-built overlays that no agent ever touched) are removed directly.
     */
    protected removeTaskTree(dir: string): void {
        try {
            const stat = fs.lstatSync(dir);
            if (!stat.isDirectory()) {
                fs.unlinkSync(dir);
                return;
            }
            const owner = this.treeOwner(stat);
            if (owner.uid === QaapCodexGateOverlayBuilder.currentUid()) {
                fs.rmSync(dir, { recursive: true, force: true });
                return;
            }
            if (this.runAsOwner(owner, { taskDir: dir, initial: null })) {
                fs.rmdirSync(dir);
            }
        } catch {
            // already gone, or left for the next sweep
        }
    }

    /** Removes a base: a link is only unlinked; each task directory goes through {@link removeTaskTree}. */
    protected removeBase(base: string): void {
        try {
            const stat = fs.lstatSync(base);
            if (!stat.isDirectory()) {
                fs.unlinkSync(base);
                return;
            }
            for (const entry of fs.readdirSync(base)) {
                this.removeTaskTree(path.join(base, entry));
            }
            fs.rmdirSync(base);
        } catch {
            // already gone, or non-empty: the next sweep retries
        }
    }

    protected static canonical(target: string): string {
        try {
            return fs.realpathSync(target);
        } catch {
            return target;
        }
    }

    protected static safeSegment(value: string): string {
        return value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'task';
    }

    /** Crash leftovers: overlays hold a copy of the login, so they must not linger. */
    protected sweepStale(root: string): void {
        try {
            for (const entry of fs.readdirSync(root)) {
                const dir = path.join(root, entry);
                const stat = fs.lstatSync(dir);
                if (stat.isDirectory() && Date.now() - stat.mtimeMs > STALE_OVERLAY_MAX_AGE_MS) {
                    this.removeTaskTree(dir);
                }
            }
        } catch {
            // The root does not exist yet.
        }
    }

    /**
     * `codex --version`, as the agent uid when the task drops privileges: the release gate blocks any named agent
     * CLI under the backend uid. That uid cannot be signalled by the backend, so `timeout` (as the agent) enforces
     * the deadline. Specs assert the uid/gid through {@link codexVersionInvocation}, since they cannot switch uid.
     */
    protected static resolveCodexBinaryCacheKey(env: NodeJS.ProcessEnv, codexBin: string, identity?: { uid: number; gid?: number }): string | undefined {
        const uidKey = identity ? `${identity.uid}:${identity.gid ?? identity.uid}` : 'self';
        let resolved: string | undefined;
        if (path.isAbsolute(codexBin) || codexBin.includes(path.sep)) {
            resolved = codexBin;
        } else {
            const rawPath = env.PATH ?? process.env.PATH ?? '';
            for (const dir of rawPath.split(path.delimiter)) {
                if (!dir) {
                    continue;
                }
                const candidate = path.join(dir, codexBin);
                try {
                    const st = fs.statSync(candidate);
                    if (st.isFile()) {
                        resolved = candidate;
                        break;
                    }
                } catch {
                    // keep scanning PATH
                }
            }
        }
        if (!resolved) {
            return undefined;
        }
        try {
            const real = fs.realpathSync(resolved);
            const stat = fs.statSync(real);
            return `${real}\0${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.size}\0${uidKey}`;
        } catch {
            return undefined;
        }
    }

    protected static codexVersion(env: NodeJS.ProcessEnv, codexBin: string = 'codex', identity?: { uid: number; gid?: number }): Promise<string> {
        const cacheKey = QaapCodexGateOverlayBuilder.resolveCodexBinaryCacheKey(env, codexBin, identity);
        if (cacheKey) {
            const cached = QaapCodexGateOverlayBuilder.codexVersionCache.get(cacheKey);
            if (cached) {
                return Promise.resolve(cached);
            }
        }
        const invocation = QaapCodexGateOverlayBuilder.codexVersionInvocation(codexBin, identity);
        return new Promise(resolve => {
            const fail = (error: Error): void => {
                console.warn(`[qaap-codex-gate] codex --version probe failed: ${error.message}`);
                resolve('unknown');
            };
            try {
                execFile(invocation.file, invocation.args, { env, ...invocation.options }, (error, stdout) => {
                    if (error) {
                        fail(error);
                        return;
                    }
                    const version = stdout.trim();
                    if (cacheKey && version && version !== 'unknown') {
                        QaapCodexGateOverlayBuilder.codexVersionCache.set(cacheKey, version);
                    }
                    resolve(version);
                });
            } catch (error) {
                // A uid/gid the process may not switch to throws synchronously (EPERM): unknown, never a rejection.
                fail(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }

    /** argv and options of {@link codexVersion}: unchanged without a drop, else run as the agent uid/gid from `/`. */
    static codexVersionInvocation(codexBin: string, identity?: { uid: number; gid?: number }): {
        file: string; args: string[]; options: { timeout: number; cwd?: string; uid?: number; gid?: number };
    } {
        const current = typeof process.getuid === 'function' ? process.getuid() : undefined;
        if (!identity || identity.uid === current || process.platform === 'win32') {
            return { file: codexBin, args: ['--version'], options: { timeout: 5000 } };
        }
        const deadline = withSelfEnforcedDeadline(codexBin, ['--version'], 5000);
        return { file: deadline.file, args: deadline.args, options: { timeout: 8000, cwd: '/', uid: identity.uid, gid: identity.gid ?? identity.uid } };
    }

    /** Asks a real `codex app-server` (`hooks/list`) whether it trusts the hook in this overlay. */
    static probeWithAppServer(codexHome: string, cwd: string, env: NodeJS.ProcessEnv, identity?: { uid: number; gid?: number }, codexBin: string = 'codex'): Promise<'trusted' | 'untrusted' | 'missing'> {
        return new Promise((resolve, reject) => {
            const child = spawn(codexBin, ['app-server'], { cwd, env: { ...env, CODEX_HOME: codexHome }, stdio: ['pipe', 'pipe', 'ignore'],
                ...(identity ? { uid: identity.uid, gid: identity.gid ?? identity.uid } : {}) });
            let buffer = '';
            let done = false;
            const finish = (error: Error | undefined, status?: 'trusted' | 'untrusted' | 'missing'): void => {
                if (done) {
                    return;
                }
                done = true;
                clearTimeout(timer);
                child.kill();
                if (error) {
                    reject(error);
                } else {
                    resolve(status ?? 'missing');
                }
            };
            const timer = setTimeout(() => finish(new Error('Timed out asking Codex whether it trusts the Qaap safety hook.')), 20000);
            child.on('error', error => finish(error));
            child.stdout.on('data', chunk => {
                buffer += chunk;
                let index: number;
                while ((index = buffer.indexOf('\n')) >= 0) {
                    const line = buffer.slice(0, index);
                    buffer = buffer.slice(index + 1);
                    try {
                        const message = JSON.parse(line);
                        if (message.id === 2) {
                            const hooks: Array<{ sourcePath?: string; trustStatus?: string }> = message.result?.data?.[0]?.hooks ?? [];
                            const ours = hooks.find(hook => hook.sourcePath === path.join(codexHome, 'hooks.json'));
                            finish(undefined, !ours ? 'missing' : ours.trustStatus === 'trusted' ? 'trusted' : 'untrusted');
                        }
                    } catch {
                        // not a JSON-RPC line
                    }
                }
            });
            const send = (message: object): void => {
                child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
            };
            send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'qaap-gate-probe', version: '1' } } });
            send({ method: 'initialized' });
            send({ id: 2, method: 'hooks/list', params: { cwds: [cwd] } });
        });
    }
}

/** Directory of the Codex overlay base inside a task sandbox's shared root (see {@link resolveCodexGateOverlayRoot}). */
export const QAAP_CODEX_GATE_SANDBOX_DIRNAME = '.qaap-codex-gate';

/**
 * Where the Codex overlay of a task lives. Outside a task sandbox: undefined, so the builder keeps its default
 * (an unpredictable base in the OS temp dir, or `QAAP_CODEX_GATE_DIR`). Inside one, Codex does not see the
 * backend's temp dir (the sandbox has its own `/tmp`), so the base goes under the sandbox's shared root, which
 * the sandbox binds at the IDENTICAL path: the `CODEX_HOME` the backend builds and verifies is then the same
 * path for Codex, and so is the hook-trust key (Codex keys it by the canonical `hooks.json` path). A sandbox
 * without a shared root fails closed: Codex must never start with a `CODEX_HOME` that holds no gate hook.
 */
export function resolveCodexGateOverlayRoot(sandbox: { readonly name: string; readonly sharedRoot?: string } | undefined): string | undefined {
    if (!sandbox) {
        return undefined;
    }
    if (!sandbox.sharedRoot) {
        throw new Error(`The task sandbox ${sandbox.name} shares no directory with the backend, so Codex cannot get its tool-gate overlay. Codex was not started without the gate.`);
    }
    return path.join(sandbox.sharedRoot, QAAP_CODEX_GATE_SANDBOX_DIRNAME);
}

/** True when Codex tool calls reach the gate through a PreToolUse hook (the overlay applies). */
export function usesCodexToolGateHook(agentId: string | undefined): boolean {
    return agentId?.trim().toLowerCase() === 'codex' && resolveQaapHarnessCapabilities(agentId).gate === 'hook';
}

/**
 * Fail-closed guard for a Codex spawn: while the tool gate is wired on this backend, Codex must not start
 * without the overlay, and the overlay needs a gate token. Without one the tool calls would run ungated.
 */
export function assertCodexGateTokenIssued(input: { readonly agentId: string | undefined; readonly gateWired: boolean; readonly gateToken: string | undefined }): void {
    if (input.gateWired && !input.gateToken && usesCodexToolGateHook(input.agentId)) {
        throw new Error(nls.localize('theia/qaap-cloud-workspace/codexGateNoToken',
            'The Codex tool gate is active but no gate token could be issued for this task. Codex was not started without the gate.'));
    }
}

/** Shared builder: it remembers which Codex versions already passed the trust probe. */
export const DEFAULT_QAAP_CODEX_GATE_OVERLAY_BUILDER = new QaapCodexGateOverlayBuilder();
