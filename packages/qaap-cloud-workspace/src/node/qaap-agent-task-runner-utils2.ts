// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// Pure helpers extracted from QaapAgentTaskRunner (batch 2).
// These functions operate only on their parameters and do not access instance state.

import { createHash } from 'crypto';
import { spawnSync, SpawnSyncReturns } from 'child_process';
import {
    TURN_GIT_BRANCH_ARGS,
    TURN_GIT_FINGERPRINT_DIFF_ARGS,
    TURN_GIT_FINGERPRINT_HEAD_ARGS,
    TURN_GIT_FINGERPRINT_UNTRACKED_ARGS,
    TURN_GIT_LOG_ARGS,
    TURN_GIT_STATUS_ARGS,
    TURN_GIT_WORKTREE_STATUS_ARGS,
} from './qaap-agent-turn-context-prefetch';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
    isQaapMultiUserBackend,
    resolveUserSettingsFilePath,
    usesSharedAiSettingsFallback,
} from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QAAP_TENANT_BACKEND_MODE_ENV, QAAP_TENANT_LOGIN_ENV } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { parse, parseTree, type ParseError } from 'jsonc-parser';
import { QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { isQaapSecretPreferenceId } from '@theia/qaap-shared-core/lib/common/qaap-secret-preference-id';
import { isQaapSecretPlaceholder } from '@theia/qaap-shared-core/lib/common/qaap-secret-placeholder';
import { isQaapAiSettingsPrefKey } from '@theia/qaap-shared-core/lib/common/qaap-qaiq-byok-provider-registry';
import type { QaapPreferenceReader } from '@theia/qaap-shared-core/lib/common/qaap-qaiq-byok-provider-registry';
import { PreferenceScope } from '@theia/core/lib/common/preferences/preference-scope';
import {
    parseQaapProjectVerifyConfig,
    QAAP_PROJECT_VERIFY_MAX_BYTES,
    QAAP_PROJECT_VERIFY_RELATIVE_PATH,
    resolveQaapProjectVerificationScripts,
    type QaapProjectVerifyConfig,
} from './qaap-agent-verification';
import { QaapUntrackedHashCache, untrackedStatSignature, type QaapUntrackedHashEntry } from './qaap-untracked-hash-cache';
import { QAIQ_AGENT_ID } from './qaap-agent-task-runner';
import type { AgentCandidate } from './qaap-agent-task-runner-types';
import { qaapGitReadEnv } from './qaap-child-process-env';

const safeGitReadArgs = (args: readonly string[]): string[] => [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
    ...args,
];

/** Synchronous, read-only Git seam. The runner supplies a tenant-worker implementation in hosted mode. */
export type QaapGitReadSync = (cwd: string, args: readonly string[], maxBuffer?: number) => SpawnSyncReturns<string>;

const localGitReadSync: QaapGitReadSync = (cwd, args, maxBuffer = WORKTREE_FINGERPRINT_MAX_BUFFER) => spawnSync(
    'git',
    safeGitReadArgs(args),
    { cwd, encoding: 'utf8', timeout: 4000, maxBuffer, env: qaapGitReadEnv() },
);

// ─── Constants (shared with the main class) ──────────────────────────────────

export const GENERIC_COMMAND_TRUNCATED_PREFIX = '...[truncated]...\n';
export const GIT_STATUS_SNAPSHOT_MAX_CHARS = 1500;
export const REPO_MAP_EXCLUDED_DIRS = new Set<string>([
    'node_modules', '.git', 'dist', 'build', 'out', '.next', '.cache',
    'coverage', '.nyc_output', '.turbo', '.vscode', '.idea',
]);
export const REPO_MAP_SOURCE_DIRS = new Set<string>(['src', 'app', 'components', 'pages', 'packages', 'server', 'api']);
export const DEFAULT_MAX_CONCURRENT_AGENTS = 16;
export const MAX_CONCURRENT_AGENTS_ENV = 'QAAP_MAX_CONCURRENT_AGENTS';
/** Ceiling for one user; plan entitlements (Starter 2 / Pro 4 / Team 8) are the real limiter. */
export const DEFAULT_MAX_CONCURRENT_AGENTS_PER_USER = 8;
export const MAX_CONCURRENT_AGENTS_PER_USER_ENV = 'QAAP_MAX_CONCURRENT_AGENTS_PER_USER';
/** Per-repository cap (keyed by task cwd); unset or `0` means unlimited. */
export const MAX_CONCURRENT_AGENTS_PER_REPO_ENV = 'QAAP_MAX_CONCURRENT_AGENTS_PER_REPO';

// ─── Fingerprint constants ───────────────────────────────────────────────────

export const WORKTREE_FINGERPRINT_MAX_BUFFER = 64 * 1024 * 1024;
export const WORKTREE_FINGERPRINT_MAX_UNTRACKED_BYTES = 512 * 1024 * 1024;
export const WORKTREE_FINGERPRINT_HASH_BATCH_SIZE = 128;

// ─── Custom agent parsing ────────────────────────────────────────────────────

export function parseCustomAgent(
    entry: unknown,
    index: number,
    agentCandidates: readonly AgentCandidate[],
    shellAgentId: string,
    envAgentId: string,
    customAgentsEnv: string,
): AgentCandidate[] {
    if (!entry || typeof entry !== 'object') {
        console.warn(`[qaap-agent-tasks] ignored ${customAgentsEnv}[${index}]: entry must be an object.`);
        return [];
    }
    const record = entry as { id?: unknown; label?: unknown; bin?: unknown; template?: unknown; command?: unknown };
    const id = typeof record.id === 'string' ? record.id.trim().toLowerCase() : '';
    const label = typeof record.label === 'string' ? record.label.trim() : '';
    const bin = typeof record.bin === 'string' ? record.bin.trim() : undefined;
    const template = typeof record.template === 'string'
        ? record.template.trim()
        : typeof record.command === 'string'
            ? record.command.trim()
            : '';
    if (
        !/^[a-z][a-z0-9-]{1,63}$/.test(id)
        || id === shellAgentId
        || id === envAgentId
        || id === QAIQ_AGENT_ID
        || agentCandidates.some(candidate => candidate.id === id)
    ) {
        console.warn(`[qaap-agent-tasks] ignored ${customAgentsEnv}[${index}]: invalid or reserved id "${id}".`);
        return [];
    }
    if (!template) {
        console.warn(`[qaap-agent-tasks] ignored ${customAgentsEnv}[${index}]: template is required.`);
        return [];
    }
    return [{ id, label: label || id, bin, template }];
}

// ─── Concurrency limits ──────────────────────────────────────────────────────

export function maxConcurrentAgents(): number {
    const raw = process.env[MAX_CONCURRENT_AGENTS_ENV]?.trim();
    if (!raw) {
        return DEFAULT_MAX_CONCURRENT_AGENTS;
    }
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_CONCURRENT_AGENTS;
}

export function maxConcurrentAgentsPerUser(): number {
    const raw = process.env[MAX_CONCURRENT_AGENTS_PER_USER_ENV]?.trim();
    if (!raw) {
        return DEFAULT_MAX_CONCURRENT_AGENTS_PER_USER;
    }
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_CONCURRENT_AGENTS_PER_USER;
}

/** Returns `0` (unlimited) when the env var is unset, zero or not a positive integer. */
export function maxConcurrentAgentsPerRepo(): number {
    const raw = process.env[MAX_CONCURRENT_AGENTS_PER_REPO_ENV]?.trim();
    if (!raw) {
        return 0;
    }
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

// ─── Repo map builders ───────────────────────────────────────────────────────

export function buildRepoTree(cwd: string): string | undefined {
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(cwd, { withFileTypes: true });
    } catch {
        return undefined;
    }
    const lines: string[] = [];
    const dirs = entries.filter(e => e.isDirectory() && !REPO_MAP_EXCLUDED_DIRS.has(e.name) && !e.name.startsWith('.'))
        .map(e => e.name).sort();
    const files = entries.filter(e => e.isFile() && !e.name.startsWith('.')).map(e => e.name).sort();
    for (const dir of dirs) {
        lines.push(`${dir}/`);
        if (REPO_MAP_SOURCE_DIRS.has(dir)) {
            let children: fs.Dirent[] = [];
            try {
                children = fs.readdirSync(path.join(cwd, dir), { withFileTypes: true });
            } catch {
                children = [];
            }
            const childNames = children
                .filter(c => !REPO_MAP_EXCLUDED_DIRS.has(c.name) && !c.name.startsWith('.'))
                .map(c => (c.isDirectory() ? `${c.name}/` : c.name))
                .sort()
                .slice(0, 40);
            for (const child of childNames) {
                lines.push(`  ${child}`);
            }
        }
    }
    for (const file of files.slice(0, 30)) {
        lines.push(file);
    }
    if (lines.length === 0) {
        return undefined;
    }
    return `Source tree (depth 2):\n${lines.join('\n')}`;
}

/** Recently-changed files via git, so the agent knows where work is already in flight. */
export function buildRecentlyChangedFiles(cwd: string, gitRead: QaapGitReadSync = localGitReadSync): string | undefined {
    if (!fs.existsSync(path.join(cwd, '.git'))) {
        return undefined;
    }
    const names = new Set<string>();
    for (const args of [['diff', '--no-ext-diff', '--no-textconv', '--name-only', 'HEAD~5', '--'], ['status', '--porcelain', '--untracked-files=all']]) {
        try {
            const out = gitRead(cwd, args);
            if (out.status !== 0 || !out.stdout) {
                continue;
            }
            for (const raw of out.stdout.split('\n')) {
                const line = args[0] === 'status' ? raw.slice(3).trim() : raw.trim();
                if (line) {
                    names.add(line);
                }
                if (names.size >= 25) {
                    break;
                }
            }
        } catch {
            // git unavailable or slow — skip this source.
        }
    }
    if (names.size === 0) {
        return undefined;
    }
    return `Recently changed files:\n${[...names].slice(0, 25).map(n => `- ${n}`).join('\n')}`;
}

/**
 * Fresh branch + working-tree + recent-commits snapshot, so the agent starts every turn knowing
 * where it stands instead of spending its first tool call on `git status`. Never cached — the
 * working tree drifts as the agent edits between turns.
 */
export function readGitStatusSnapshot(
    cwd: string,
    gitRead: QaapGitReadSync = localGitReadSync,
    precomputedStatus?: string,
): string | undefined {
    if (!fs.existsSync(path.join(cwd, '.git'))) {
        return undefined;
    }
    const run = (args: readonly string[]): string | undefined => {
        try {
            const out = gitRead(cwd, args);
            return out.status === 0 && out.stdout.trim() ? out.stdout.trim() : undefined;
        } catch {
            return undefined;
        }
    };
    const sections: string[] = [];
    const branch = run(TURN_GIT_BRANCH_ARGS);
    if (branch) {
        sections.push(`Branch: ${branch}`);
    }
    const status = precomputedStatus !== undefined
        ? (precomputedStatus.trim() || undefined)
        : run(TURN_GIT_STATUS_ARGS);
    if (status) {
        const lines = status.split('\n');
        const shown = lines.slice(0, 20);
        const more = lines.length > shown.length ? `\n…(${lines.length - shown.length} more)` : '';
        sections.push(`Working tree:\n${shown.join('\n')}${more}`);
    } else {
        sections.push('Working tree: clean');
    }
    const log = run(TURN_GIT_LOG_ARGS);
    if (log) {
        sections.push(`Recent commits:\n${log}`);
    }
    if (sections.length === 0) {
        return undefined;
    }
    const text = sections.join('\n\n');
    return text.length > GIT_STATUS_SNAPSHOT_MAX_CHARS
        ? `${text.slice(0, GIT_STATUS_SNAPSHOT_MAX_CHARS - 1).trimEnd()}…`
        : text;
}

// ─── Worktree fingerprinting ─────────────────────────────────────────────────

export function captureWorktreeStatus(cwd: string, gitRead: QaapGitReadSync = localGitReadSync): string | undefined {
    if (!fs.existsSync(path.join(cwd, '.git'))) {
        return undefined;
    }
    const result = gitRead(cwd, TURN_GIT_WORKTREE_STATUS_ARGS, WORKTREE_FINGERPRINT_MAX_BUFFER);
    if (result.status !== 0 || result.error || typeof result.stdout !== 'string') {
        return undefined;
    }
    return result.stdout
        .split('\n')
        .map(line => line.trimEnd())
        .filter(Boolean)
        .sort()
        .join('\n');
}

const untrackedHashCache = new QaapUntrackedHashCache();

/**
 * Hash the complete tracked diff plus the identity and contents of untracked files without
 * changing the index. Git streams untracked contents in bounded path batches; repositories
 * above the explicit byte budget return undefined so callers can use the porcelain baseline
 * instead of a bare "any dirty path" probe.
 */
export function captureWorktreeFingerprint(
    cwd: string,
    gitRead: QaapGitReadSync = localGitReadSync,
    hashCache: QaapUntrackedHashCache = untrackedHashCache,
): string | undefined {
    if (!fs.existsSync(path.join(cwd, '.git'))) {
        return undefined;
    }
    const runGit = (args: readonly string[]): string | undefined => {
        const result = gitRead(cwd, args, WORKTREE_FINGERPRINT_MAX_BUFFER);
        return result.status === 0 && !result.error && typeof result.stdout === 'string'
            ? result.stdout
            : undefined;
    };
    const head = runGit(TURN_GIT_FINGERPRINT_HEAD_ARGS);
    const diff = runGit(TURN_GIT_FINGERPRINT_DIFF_ARGS);
    const untracked = runGit(TURN_GIT_FINGERPRINT_UNTRACKED_ARGS);
    if (head === undefined || diff === undefined || untracked === undefined) {
        return undefined;
    }
    const root = path.resolve(cwd);
    const hash = createHash('sha256');
    hash.update('head\0').update(head).update('\0diff\0').update(diff).update('\0untracked\0');
    const regularUntrackedFiles: { relativePath: string; signature: string; settled: boolean }[] = [];
    const scanStartedAt = hashCache.now();
    let untrackedBytes = 0n;
    try {
        for (const relativePath of untracked.split('\0')) {
            if (!relativePath) {
                continue;
            }
            const absolutePath = path.resolve(root, relativePath);
            const relativeToRoot = path.relative(root, absolutePath);
            if (relativeToRoot === '..' || relativeToRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToRoot)) {
                return undefined;
            }
            const stat = fs.lstatSync(absolutePath, { bigint: true });
            hash.update(relativePath).update('\0');
            hash.update(`${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`).update('\0');
            if (stat.isFile()) {
                untrackedBytes += stat.size;
                if (untrackedBytes > BigInt(WORKTREE_FINGERPRINT_MAX_UNTRACKED_BYTES)) {
                    return undefined;
                }
                regularUntrackedFiles.push({ relativePath, signature: untrackedStatSignature(stat), settled: hashCache.isSettled(stat, scanStartedAt) });
            } else if (stat.isSymbolicLink()) {
                hash.update(fs.readlinkSync(absolutePath)).update('\0');
            }
        }
    } catch {
        return undefined;
    }
    // Only files whose identity changed since the last scan of this directory are read again.
    const cached = hashCache.entries(root);
    const nextCached = new Map<string, QaapUntrackedHashEntry>();
    const oidLength = head.trim().length;
    const oids = new Array<string>(regularUntrackedFiles.length);
    const misses: number[] = [];
    regularUntrackedFiles.forEach(({ relativePath, signature }, index) => {
        const entry = cached?.get(relativePath);
        if (entry?.signature === signature && entry.oid.length === oidLength) {
            oids[index] = entry.oid;
            nextCached.set(relativePath, entry);
        } else {
            misses.push(index);
        }
    });
    for (let offset = 0; offset < misses.length; offset += WORKTREE_FINGERPRINT_HASH_BATCH_SIZE) {
        const batch = misses.slice(offset, offset + WORKTREE_FINGERPRINT_HASH_BATCH_SIZE);
        const output = runGit(['hash-object', '--no-filters', '--', ...batch.map(index => regularUntrackedFiles[index].relativePath)]);
        const lines = output?.split('\n').filter(Boolean);
        if (lines?.length !== batch.length) {
            return undefined;
        }
        batch.forEach((index, position) => {
            const { relativePath, signature, settled } = regularUntrackedFiles[index];
            oids[index] = lines[position];
            if (settled) {
                nextCached.set(relativePath, { signature, oid: lines[position] });
            }
        });
    }
    hashCache.replace(root, nextCached);
    for (let offset = 0; offset < oids.length; offset += WORKTREE_FINGERPRINT_HASH_BATCH_SIZE) {
        // Same bytes as one `git hash-object` run per batch of files.
        const contentHashes = oids.slice(offset, offset + WORKTREE_FINGERPRINT_HASH_BATCH_SIZE).map(oid => `${oid}\n`).join('');
        hash.update('content\0').update(contentHashes).update('\0');
    }
    return hash.digest('hex');
}

// ─── Verification scripts & per-project closing rules ────────────────────────

/**
 * Reads `.qaap/verify.json` synchronously without following symlinks or reading oversized files.
 * Returns `undefined` when absent, malformed, symlinked, or larger than {@link QAAP_PROJECT_VERIFY_MAX_BYTES}.
 */
export function readProjectVerifyConfigSyncForCwd(cwd: string | undefined): QaapProjectVerifyConfig | undefined {
    const root = cwd?.trim();
    if (!root) {
        return undefined;
    }
    try {
        const qaapDir = path.join(root, '.qaap');
        const dirStat = fs.lstatSync(qaapDir);
        if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
            return undefined;
        }
        const filePath = path.join(root, QAAP_PROJECT_VERIFY_RELATIVE_PATH);
        const fileStat = fs.lstatSync(filePath);
        if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.size > QAAP_PROJECT_VERIFY_MAX_BYTES) {
            return undefined;
        }
        const raw = fs.readFileSync(filePath, 'utf8');
        return parseQaapProjectVerifyConfig(JSON.parse(raw) as unknown);
    } catch {
        return undefined;
    }
}

export async function readProjectVerifyConfigForCwd(cwd: string | undefined): Promise<QaapProjectVerifyConfig | undefined> {
    const root = cwd?.trim();
    if (!root) {
        return undefined;
    }
    try {
        const qaapDir = path.join(root, '.qaap');
        const dirStat = await fsp.lstat(qaapDir);
        if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
            return undefined;
        }
        const filePath = path.join(root, QAAP_PROJECT_VERIFY_RELATIVE_PATH);
        const fileStat = await fsp.lstat(filePath);
        if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.size > QAAP_PROJECT_VERIFY_MAX_BYTES) {
            return undefined;
        }
        const raw = await fsp.readFile(filePath, 'utf8');
        return parseQaapProjectVerifyConfig(JSON.parse(raw) as unknown);
    } catch {
        return undefined;
    }
}

export async function resolveVerificationScriptsForCwd(cwd: string): Promise<string[]> {
    const config = await readProjectVerifyConfigForCwd(cwd);
    if (config?.disabled) {
        return [];
    }
    try {
        const raw = await fsp.readFile(path.join(cwd, 'package.json'), 'utf8');
        return resolveQaapProjectVerificationScripts(JSON.parse(raw) as unknown, config);
    } catch {
        return [];
    }
}

// ─── Command output bounding ─────────────────────────────────────────────────

export function appendBoundedCommandOutput(current: string, chunk: string, maxChars: number | undefined): string {
    if (maxChars === undefined) {
        return `${current}${chunk}`;
    }
    if (!Number.isFinite(maxChars) || maxChars <= 0) {
        return '';
    }
    const boundedMax = Math.floor(maxChars);
    if (boundedMax <= GENERIC_COMMAND_TRUNCATED_PREFIX.length) {
        return `${current}${chunk}`.slice(-boundedMax);
    }
    const contentMax = boundedMax - GENERIC_COMMAND_TRUNCATED_PREFIX.length;
    const wasTruncated = current.startsWith(GENERIC_COMMAND_TRUNCATED_PREFIX);
    const currentContent = wasTruncated ? current.slice(GENERIC_COMMAND_TRUNCATED_PREFIX.length) : current;
    if (!wasTruncated && currentContent.length + chunk.length <= boundedMax) {
        return `${currentContent}${chunk}`;
    }
    if (chunk.length >= contentMax) {
        return `${GENERIC_COMMAND_TRUNCATED_PREFIX}${chunk.slice(-contentMax)}`;
    }
    const keepFromCurrent = Math.max(0, contentMax - chunk.length);
    return `${GENERIC_COMMAND_TRUNCATED_PREFIX}${currentContent.slice(-keepFromCurrent)}${chunk}`;
}

// ─── User settings ───────────────────────────────────────────────────────────

/** Fallback when the backend PreferenceService has no User provider (common in VPS containers).
 *  Authenticated `ownerLogin` reads ONLY `~/.qaap/users/{login}/settings.json` — never the shared
 *  `~/.theia/settings.json`, which would leak User A's BYOK keys into User B's spawn.
 *  Skip-auth / anonymous still fall back to the shared file for local single-user VPS. */
export function readUserSettingsFromDisk(ownerLogin?: string, homeDir: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
    if (ownerLogin?.trim() && isTenantBackendOwnedBy(ownerLogin, env)) {
        try {
            migrateTenantSharedCredentialSettings(ownerLogin, homeDir, env);
        } catch (error) {
            console.warn('[qaap-agent-tasks] could not move tenant credentials to the sealed per-user settings:', error instanceof Error ? error.message : String(error));
        }
    }
    const settings = readRawUserSettingsFromDisk(ownerLogin, homeDir, env);
    return openSealedSettings(settings, ownerLogin, QaapSecretCipher.fromEnvironment(env));
}

/**
 * Settings keys whose sealed value this backend cannot open (for example `QAAP_SECRETS_KEYS` is missing,
 * or the value was sealed with another server's key). {@link readUserSettingsFromDisk} drops such values,
 * so a turn would otherwise run without the user's key and fail at the provider with a misleading error.
 * Returns key names only.
 */
export function listUnreadableSealedUserSettings(ownerLogin?: string, homeDir: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
    const settings = readRawUserSettingsFromDisk(ownerLogin, homeDir, env);
    const cipher = QaapSecretCipher.fromEnvironment(env);
    return Object.entries(settings)
        .filter(([key, value]) => cipher.isEncrypted(value) && !canOpenSealedSetting(cipher, value, ownerLogin, key))
        .map(([key]) => key);
}

function canOpenSealedSetting(cipher: QaapSecretCipher, value: string, ownerLogin: string | undefined, key: string): boolean {
    try {
        cipher.decrypt(value, userSettingAad(ownerLogin, key));
        return true;
    } catch {
        return false;
    }
}

function readRawUserSettingsFromDisk(ownerLogin: string | undefined, homeDir: string, env: NodeJS.ProcessEnv): Record<string, unknown> {
    try {
        const sharedSettingsPath = path.join(homeDir, '.theia', 'settings.json');
        const userSettingsPath = ownerLogin?.trim()
            ? resolveUserSettingsFilePath(ownerLogin, homeDir)
            : undefined;
        if (userSettingsPath && isTenantBackendOwnedBy(ownerLogin!, env)) {
            // A per-tenant backend serves exactly this login, so its `~/.theia/settings.json` is the
            // user's own — it is where the Settings UI writes (e.g. Settings > Harness). Ignoring it
            // here left a disabled harness enabled for every turn. The per-user file still wins.
            return {
                ...(fs.existsSync(sharedSettingsPath) ? parseSettingsJsonFile(sharedSettingsPath) : {}),
                ...(fs.existsSync(userSettingsPath) ? parseSettingsJsonFile(userSettingsPath) : {}),
            };
        }
        let settingsPath = sharedSettingsPath;
        if (userSettingsPath) {
            if (fs.existsSync(userSettingsPath)) {
                settingsPath = userSettingsPath;
            } else if (!usesSharedAiSettingsFallback(ownerLogin)) {
                return {};
            }
        }
        if (!fs.existsSync(settingsPath)) {
            return {};
        }
        return parseSettingsJsonFile(settingsPath);
    } catch (error) {
        console.warn('[qaap-agent-tasks] failed to read user settings from disk:', error instanceof Error ? error.message : String(error));
        return {};
    }
}

function isTenantBackendOwnedBy(ownerLogin: string, env: NodeJS.ProcessEnv): boolean {
    const tenantLogin = env[QAAP_TENANT_LOGIN_ENV]?.trim().toLowerCase();
    return /^(1|true)$/i.test(env[QAAP_TENANT_BACKEND_MODE_ENV]?.trim() ?? '')
        && !!tenantLogin
        && tenantLogin === ownerLogin.trim().toLowerCase();
}

/**
 * Reads a settings file. Theia's `settings.json` may hold comments and trailing commas (JSONC), so it is
 * parsed as JSONC; plain JSON, which is what this module writes, parses identically. Malformed content throws.
 */
export function parseSettingsJsonFile(settingsPath: string): Record<string, unknown> {
    const raw = fs.readFileSync(settingsPath, 'utf8');
    if (!raw.trim()) {
        return {};
    }
    const errors: ParseError[] = [];
    const parsed: unknown = parse(raw, errors, { allowTrailingComma: true });
    if (errors.length > 0) {
        throw new Error(`Settings file ${settingsPath} is not valid JSON(C) (first error at offset ${errors[0].offset})`);
    }
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

/** Keeps only AI settings (`ai-features.*`, see {@link isQaapAiSettingsPrefKey}): the per-user file never stores other keys. */
export function filterAiSettings(settings: Record<string, unknown>): Record<string, unknown> {
    const filtered: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(settings)) {
        if (isQaapAiSettingsPrefKey(key) && value !== undefined) {
            filtered[key] = value;
        }
    }
    return filtered;
}

/**
 * AAD of a sealed credential setting. Bound to the normalized login and the preference id, so a value
 * copied to another user's file or another preference fails authentication instead of decrypting.
 */
function userSettingAad(ownerLogin: string | undefined, prefKey: string): string {
    return `settings:${(ownerLogin ?? '').trim().toLowerCase()}:${prefKey}`;
}

/**
 * Seals the string credential values of `settings` in place. Values in `plainKeys` (just written by the
 * caller) are always sealed; other values are sealed only when still plain text (lazy migration of legacy
 * files). Values already sealed on disk are kept as they are.
 */
function sealCredentialSettings(
    settings: Record<string, unknown>,
    ownerLogin: string,
    cipher: QaapSecretCipher,
    plainKeys: ReadonlySet<string>,
): Record<string, unknown> {
    const sealed: Record<string, unknown> = { ...settings };
    for (const [key, value] of Object.entries(settings)) {
        if (typeof value !== 'string' || !isQaapSecretPreferenceId(key)) {
            continue;
        }
        if (!plainKeys.has(key) && cipher.isEncrypted(value)) {
            continue;
        }
        sealed[key] = cipher.encrypt(value, userSettingAad(ownerLogin, key));
    }
    return sealed;
}

/**
 * Opens sealed values for the caller (the owner of the file). A value that cannot be opened is dropped
 * and logged by key only, so the rest of the settings still load and no secret reaches a log.
 */
function openSealedSettings(settings: Record<string, unknown>, ownerLogin: string | undefined, cipher: QaapSecretCipher): Record<string, unknown> {
    const opened: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(settings)) {
        if (!cipher.isEncrypted(value)) {
            opened[key] = value;
            continue;
        }
        try {
            opened[key] = cipher.decrypt(value, userSettingAad(ownerLogin, key));
        } catch (error) {
            warnUnreadableSealedSettingOnce(ownerLogin, key, error instanceof Error ? error.message : String(error));
        }
    }
    return opened;
}

/** `owner\0key\0reason` of each unreadable sealed setting already logged. */
const loggedUnreadableSealedSettings = new Set<string>();

/**
 * Settings are read on every agent spawn and catalog refresh: one value sealed with another server's key
 * logged five lines per read, 1,760 lines in 15 minutes on staging (24 Nov 2026). Logged once per owner,
 * key and reason; the settings UI still reports it through {@link listUnreadableSealedUserSettings}.
 */
function warnUnreadableSealedSettingOnce(ownerLogin: string | undefined, key: string, reason: string): void {
    const id = `${(ownerLogin ?? '').trim().toLowerCase()}\0${key}\0${reason}`;
    if (loggedUnreadableSealedSettings.has(id)) {
        return;
    }
    if (loggedUnreadableSealedSettings.size >= 512) {
        loggedUnreadableSealedSettings.clear();
    }
    loggedUnreadableSealedSettings.add(id);
    console.warn(`[qaap-agent-tasks] could not open sealed setting ${key}:`, reason);
}

/** Merge AI preference keys into the per-user settings file. Unknown keys are ignored. Credentials are sealed at rest. */
export function writeUserSettingsToDisk(
    ownerLogin: string,
    patch: Record<string, unknown>,
    homeDir: string = os.homedir(),
    env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
    const cipher = QaapSecretCipher.fromEnvironment(env);
    const filePath = resolveUserSettingsFilePath(ownerLogin, homeDir);
    const current = fs.existsSync(filePath) ? parseSettingsJsonFile(filePath) : {};
    // A placeholder is the browser echoing a masked key back: keep the stored secret, never write the placeholder.
    const incoming = Object.fromEntries(Object.entries(patch).filter(([, value]) => !isQaapSecretPlaceholder(value)));
    const filteredPatch = filterAiSettings(incoming);
    const next = { ...current, ...filteredPatch };
    // `null` (JSON's only way to say `undefined`) removes an AI key, so the reader falls back to the schema default.
    for (const [key, value] of Object.entries(incoming)) {
        // eslint-disable-next-line no-null/no-null
        if ((value === undefined || value === null) && isQaapAiSettingsPrefKey(key) && key in next) {
            delete next[key];
        }
    }
    const sealed = sealCredentialSettings(next, ownerLogin, cipher, new Set(Object.keys(filteredPatch)));
    const dir = path.dirname(filePath);
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmpPath, `${JSON.stringify(sealed, undefined, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
    try { fs.chmodSync(filePath, 0o600); } catch { /* best-effort */ }
    return openSealedSettings(filterAiSettings(sealed), ownerLogin, cipher);
}

/**
 * Removes one top-level property from a JSONC text by deleting only its own source range and one adjacent
 * comma, so comments and layout around it survive. Returns the text unchanged when the key is absent.
 */
function removeJsoncProperty(text: string, key: string): string {
    const root = parseTree(text, [], { allowTrailingComma: true });
    const property = root?.type === 'object'
        ? root.children?.find(child => child.children?.[0]?.value === key)
        : undefined;
    if (!property) {
        return text;
    }
    let start = property.offset;
    let end = property.offset + property.length;
    // Whitespace and comments may sit between the property and its comma.
    const following = /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*,/.exec(text.slice(end));
    if (following) {
        end += following[0].length;
    } else {
        // Last property: drop the comma that precedes it instead, so the object stays valid.
        const preceding = /,\s*$/.exec(text.slice(0, start));
        if (preceding) {
            start -= preceding[0].length;
        }
    }
    return text.slice(0, start) + text.slice(end);
}

/** Opens a sealed value, or returns `undefined` when it cannot be opened (the caller decides what that means). */
function openOrUndefined(value: unknown, aad: string, cipher: QaapSecretCipher): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    try {
        return cipher.decrypt(value, aad);
    } catch {
        return undefined;
    }
}

/**
 * Moves AI credentials that an earlier build left in the tenant's own `~/.theia/settings.json` into the
 * sealed per-user file, then removes them from the Theia file (JSONC comments and formatting are kept).
 *
 * Runs only for an authenticated tenant backend with a configured key; without a key nothing moves.
 * Idempotent: once moved, a key is no longer in the Theia file. Conservative on conflicts: when the per-user
 * file already holds a different value (or an unreadable sealed one) the Theia copy stays where it is.
 * Only `ai-features.*` credential keys are moved, because the per-user file stores nothing else.
 */
function runTenantSharedCredentialMigration(ownerLogin: string, homeDir: string, env: NodeJS.ProcessEnv): void {
    const cipher = QaapSecretCipher.fromEnvironment(env);
    if (!cipher.isEnabled()) {
        return;
    }
    const sharedPath = path.join(homeDir, '.theia', 'settings.json');
    if (!fs.existsSync(sharedPath)) {
        return;
    }
    const text = fs.readFileSync(sharedPath, 'utf8');
    const errors: ParseError[] = [];
    const shared: unknown = parse(text, errors, { allowTrailingComma: true });
    if (errors.length > 0 || !shared || typeof shared !== 'object' || Array.isArray(shared)) {
        return;
    }
    const userPath = resolveUserSettingsFilePath(ownerLogin, homeDir);
    const rawUser = fs.existsSync(userPath) ? parseSettingsJsonFile(userPath) : {};
    const toSeal: Record<string, unknown> = {};
    const toRemove: string[] = [];
    for (const [key, value] of Object.entries(shared as Record<string, unknown>)) {
        if (!isQaapAiSettingsPrefKey(key) || !isQaapSecretPreferenceId(key) || typeof value !== 'string' || !value.trim() || cipher.isEncrypted(value)) {
            continue;
        }
        const existing = rawUser[key];
        if (existing === undefined) {
            toSeal[key] = value;
            toRemove.push(key);
            continue;
        }
        const existingValue = cipher.isEncrypted(existing)
            ? openOrUndefined(existing, userSettingAad(ownerLogin, key), cipher)
            : (typeof existing === 'string' ? existing : undefined);
        if (existingValue === value) {
            // Already moved by an earlier run that stopped before removing the Theia copy.
            toRemove.push(key);
        } else {
            console.warn(`[qaap-agent-tasks] ${key} is set in both the tenant settings.json and the per-user settings (or the per-user copy cannot be opened); keeping the tenant copy`);
        }
    }
    if (toRemove.length === 0) {
        return;
    }
    if (Object.keys(toSeal).length > 0) {
        writeUserSettingsToDisk(ownerLogin, toSeal, homeDir, env);
    }
    let edited = text;
    for (const key of toRemove) {
        edited = removeJsoncProperty(edited, key);
    }
    const tmpPath = `${sharedPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, edited, { mode: 0o600 });
    fs.renameSync(tmpPath, sharedPath);
    try { fs.chmodSync(sharedPath, 0o600); } catch { /* best-effort */ }
}

/**
 * Last shared-settings fingerprint ({@link sharedSettingsFingerprint}) that a successful migration ran against,
 * keyed by home directory and owner. Lets every settings read skip the migration until the shared file changes.
 */
const tenantCredentialMigrationRuns = new Map<string, string>();

/** Test seam: forget which shared settings files were already migrated in this process. */
export function resetTenantCredentialMigrationMemoForTests(): void {
    tenantCredentialMigrationRuns.clear();
}

/** Identity of the shared `~/.theia/settings.json` (mtime and size); `missing` when the file does not exist. */
function sharedSettingsFingerprint(sharedPath: string): string {
    try {
        const stat = fs.statSync(sharedPath);
        return `${stat.mtimeMs}:${stat.size}`;
    } catch {
        return 'missing';
    }
}

/**
 * Runs {@link runTenantSharedCredentialMigration} at most once per process per (owner, home directory) until the
 * shared settings file changes. A failed run is not remembered, so the next read retries it.
 */
export function migrateTenantSharedCredentialSettings(ownerLogin: string, homeDir: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): void {
    const memoKey = `${homeDir}\u0000${ownerLogin}`;
    // Fingerprint before the run: a run that rewrites the shared file leaves a changed fingerprint, so the
    // next read runs once more (a no-op) and then settles.
    const fingerprint = sharedSettingsFingerprint(path.join(homeDir, '.theia', 'settings.json'));
    if (tenantCredentialMigrationRuns.get(memoKey) === fingerprint) {
        return;
    }
    runTenantSharedCredentialMigration(ownerLogin, homeDir, env);
    tenantCredentialMigrationRuns.set(memoKey, fingerprint);
}

/** Minimal preference seam: the runner passes the backend `PreferenceService`; tests may pass a stub. */
export interface QaapOwnerPreferenceSource {
    get?(key: string): unknown;
    inspectInScope?(key: string, scope: PreferenceScope): unknown;
}

/** What {@link preferenceReaderForOwner} needs from the runner (tests pass plain objects). */
export interface QaapOwnerSettingsSource {
    readUserSettingsFromDisk(ownerLogin?: string): Record<string, unknown>;
    readonly preferenceService?: QaapOwnerPreferenceSource;
}

/**
 * Registered schema default (plus product default overrides) for a per-user AI settings key.
 * Only the Default scope is consulted, so no shared User-scope value can leak into a tenant.
 */
function schemaDefaultForAiSetting(preferenceService: QaapOwnerPreferenceSource | undefined, key: string): unknown {
    if (!isQaapAiSettingsPrefKey(key) || typeof preferenceService?.inspectInScope !== 'function') {
        return undefined;
    }
    return preferenceService.inspectInScope(key, PreferenceScope.Default);
}

/**
 * AI settings reader for work done on behalf of `ownerLogin`:
 * - authenticated tenant: their own `~/.qaap/users/{login}/settings.json`, else the schema default;
 * - no login / anonymous on a multi-user backend: schema defaults only (the shared User settings belong to
 *   nobody there, mirroring the operator-credential policy of {@link isQaapMultiUserBackend});
 * - local single user: the shared PreferenceService (User scope + defaults), then the shared settings file.
 */
export function preferenceReaderForOwner(ctx: QaapOwnerSettingsSource, ownerLogin?: string): QaapPreferenceReader {
    const preferenceService = ctx.preferenceService;
    if (usesSharedAiSettingsFallback(ownerLogin) && isQaapMultiUserBackend()) {
        return (key: string): unknown => schemaDefaultForAiSetting(preferenceService, key);
    }
    // Read on the first key, then reused: one reader is one disk read, and none when no key is asked for.
    let diskSettings: Record<string, unknown> | undefined;
    const disk = (): Record<string, unknown> => (diskSettings ??= ctx.readUserSettingsFromDisk(ownerLogin));
    if (!usesSharedAiSettingsFallback(ownerLogin)) {
        // Authenticated tenants: their own settings.json, else the schema default — never shared/User-scope values.
        return (key: string): unknown => {
            const value = disk()[key];
            // eslint-disable-next-line no-null/no-null
            return value !== undefined && value !== null ? value : schemaDefaultForAiSetting(preferenceService, key);
        };
    }
    return (key: string): unknown => {
        const fromPref = preferenceService?.get?.(key);
        // eslint-disable-next-line no-null/no-null
        if (fromPref !== undefined && fromPref !== null && fromPref !== '') {
            return fromPref;
        }
        return disk()[key];
    };
}

/**
 * A reader created on its first key and reused after: for call sites where most runs read no setting at all (a
 * harness instance route is only looked up for `codex#2`-style ids).
 */
export function lazyPreferenceReader(create: () => QaapPreferenceReader): QaapPreferenceReader {
    let reader: QaapPreferenceReader | undefined;
    return (key: string): unknown => (reader ??= create())(key);
}

// ─── Provider env stripping ──────────────────────────────────────────────────
// Lives in its own module so spawners outside the runner (agent hooks) share it without importing
// the runner (this file imports it, which would be a cycle).
export { SHARED_PROVIDER_ONLY_ENV, stripSharedProviderEnv } from './qaap-agent-provider-env';
