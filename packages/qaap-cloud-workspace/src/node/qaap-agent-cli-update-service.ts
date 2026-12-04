// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { spawn, type ChildProcess } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import {
    isVersionOutdated,
    parseCliVersion,
    type QaapAgentCliUpdateInfo,
    type QaapAgentCliUpdateResult,
    type QaapAgentCliUpdatesResponse,
} from '@theia/qaap-agents-ui/lib/common/qaap-agent-cli-update';
import { isQaapHostedEnvironment } from '@theia/qaap-adapters/lib/common/qaap-hosted-runtime';
import { isQaapProductionRuntime } from './qaap-agent-spawn-identity';
import { stripBackendOnlyEnv } from './qaap-child-process-env';
import { withLowCpuPriority } from './qaap-exec-file-group';
import { resolveQaapWritableHome } from './qaap-writable-home';
import { QAAP_HARNESS_DEFINITIONS } from '@theia/qaap-shared-core/lib/common/qaap-builtin-agents';
import {
    canExposeAgentCliBinToChild,
    prependAgentCliBinToPath,
    resolveAgentCliPrefix,
    resolveAgentCliPrefixBinDirectory,
} from './qaap-agent-cli-prefix';
import {
    currentProcessUid,
    filterTrustedPath,
    findExecutableOnPath,
    readEnvPath,
    resolveTrustedExecutable,
    resolveTrustedSystemExecutable,
} from './qaap-trusted-executable';

/** Retained for compatibility with older configuration; this flag never bypasses the agent uid. */
export const QAAP_ALLOW_IN_PLACE_CLI_UPDATE = 'QAAP_ALLOW_IN_PLACE_CLI_UPDATE';

/**
 * Production supports installs only when lifecycle scripts can run under a configured non-root uid.
 * The legacy override is intentionally ignored.
 */
export function isInPlaceCliUpdateAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
    if (!isQaapProductionRuntime(env)) {
        return true;
    }
    const configuredUid = Number.parseInt(env.QAAP_AGENT_UID?.trim() ?? '', 10);
    // Production installs are only supported when npm lifecycle scripts can run as a non-root
    // tenant uid. The legacy allow-in-place flag never grants permission to run as root.
    return Number.isInteger(configuredUid) && configuredUid > 0;
}

/** npm registry GET timeout — boot toast must never block the backend event loop long. */
const NPM_FETCH_TIMEOUT_MS = 4_000;
/** Cache npm `latest` lookups for the process lifetime (and a short TTL for freshness). */
const NPM_CACHE_TTL_MS = 30 * 60_000;
/** Cap `npm install` so a hung registry cannot wedge the UI action; the process group is killed then. */
const NPM_INSTALL_TIMEOUT_MS = 120_000;
/** Cap `<cli> --version` probes. */
const CLI_VERSION_PROBE_TIMEOUT_MS = 5_000;
/** Cap the writable-prefix check run as the agent uid. */
const PREFIX_WRITABLE_PROBE_TIMEOUT_MS = 5_000;
/** Keep only the tail of child output (npm can be chatty); the UI shows at most 500 characters. */
const MAX_CHILD_OUTPUT_CHARS = 16_000;
/** Install attempts allowed per user within {@link INSTALL_RATE_WINDOW_MS}. */
const MAX_INSTALLS_PER_WINDOW = 5;
const INSTALL_RATE_WINDOW_MS = 10 * 60_000;

/**
 * Environment keys npm may inherit from the backend: locale, temp dirs, XDG cache/data dirs, proxy/CA
 * settings, registry and cache config, and the Windows system variables npm needs. Everything else
 * (provider API keys, GitHub tokens, backend secrets) is withheld from npm and its lifecycle scripts.
 *
 * The XDG dirs matter for the `<cli> --version` probes, which run with this env too: Copilot CLI
 * unpacks its ~70 MB package into `$XDG_CACHE_HOME`, else `$HOME/.cache`. In a tenant container HOME
 * is a 512 MB tmpfs, and the 5 s probe deadline kills the unpack half-way, so every boot of a nested
 * Qaap backend (a preview of the Qaap repo) left ~70 MB there until task starts failed with ENOSPC.
 */
const NPM_ENV_ALLOWLIST = new RegExp('^(?:'
    + 'LANG|LANGUAGE|LC_[A-Z_]+|TZ|TMPDIR|TEMP|TMP|XDG_CACHE_HOME|XDG_DATA_HOME'
    + '|HTTPS?_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR'
    + '|NPM_CONFIG_(?:CACHE|REGISTRY|PROXY|HTTPS_PROXY|NOPROXY|STRICT_SSL|CAFILE|PREFER_OFFLINE)'
    + '|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|APPDATA|LOCALAPPDATA|USERPROFILE|PROGRAMDATA'
    + ')$', 'i');
/** Credential-looking keys are dropped even from the server-built storage overlay. */
const NPM_ENV_SECRET_PATTERN = /(?:API_?KEY|TOKEN|SECRET|PASSWORD|PRIVATE_KEY|CREDENTIAL|_AUTH)/i;

/** Release-archive platform keys the in-app installer understands (Linux only). */
export type QaapReleaseArchivePlatform = 'linux-x64' | 'linux-arm64';

/** One downloadable, checksummed build of a pinned release archive. */
export interface QaapAgentCliReleaseAsset {
    /** HTTPS URL of the `.tar.gz`. */
    readonly url: string;
    /** Lowercase hex sha512 of the archive, verified before anything is extracted. */
    readonly sha512: string;
}

/** A harness shipped as a pinned release archive (one binary inside a tarball) instead of an npm package. */
export interface QaapAgentCliReleaseArchive {
    readonly version: string;
    /** The single tar member to extract; it is the CLI binary. */
    readonly member: string;
    readonly assets: Readonly<Partial<Record<QaapReleaseArchivePlatform, QaapAgentCliReleaseAsset>>>;
}

/**
 * Google's Antigravity CLI release. These pins must equal the `AGY_CLI_*` ARGs in the repo-root
 * `Dockerfile` (a spec parses the Dockerfile and fails when they drift).
 */
export const QAAP_ANTIGRAVITY_CLI_RELEASE: QaapAgentCliReleaseArchive = {
    version: '1.5.9',
    member: 'antigravity',
    assets: {
        'linux-x64': {
            url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.9-4515810895593472/linux-x64/cli_linux_x64.tar.gz',
            sha512: 'd01eb13ba7750eed18907f1ae8860864371e0ad9064415e8d033d22b4bd7b9b4e4c7f962058520b452d67db1c33163d9a889d55a7dffa159596ec6cd91a87b79',
        },
        'linux-arm64': {
            url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.9-4515810895593472/linux-arm/cli_linux_arm64.tar.gz',
            sha512: '16c632a09b81f598f7652bc11180861f9d2ee4408ffa161dadc83b2010de7a9cd055e97b4b46cd01903e35c0e8bf21d8262462ba7c5f168cc6dada9ac3d522c0',
        },
    },
};

/** Release downloads larger than this are rejected. */
const RELEASE_DOWNLOAD_MAX_BYTES = 300 * 1024 * 1024;
/** Whole-download deadline for a release archive. */
const RELEASE_DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
/** Redirects followed (each must stay on https). */
const RELEASE_DOWNLOAD_MAX_REDIRECTS = 5;
/** Cap the extract + place step run as the agent uid. */
const RELEASE_INSTALL_TIMEOUT_MS = 120_000;

/**
 * Runs as the agent uid (`$1` release folder parent, `$2` versioned folder, `$3` tar member, `$4` bin directory,
 * `$5` bin name); the verified archive arrives on stdin. Extracts only the named member into a staging folder,
 * renames it into place, then atomically swaps the bin symlink. An already-installed version only refreshes the link.
 */
const RELEASE_INSTALL_SCRIPT = [
    'set -eu',
    'umask 022',
    'parent="$1"; folder="$2"; member="$3"; bindir="$4"; binname="$5"',
    'dest="$parent/$folder"',
    'stage="$parent/.stage-$folder.$$"',
    'link="$bindir/.$binname.tmp.$$"',
    'trap \'rm -rf "$stage" "$link"\' EXIT',
    'mkdir -p "$parent" "$bindir"',
    'if [ -x "$dest/$member" ]; then',
    '  cat >/dev/null || true',
    'else',
    '  rm -rf "$stage"',
    '  mkdir "$stage"',
    '  cat > "$stage/archive.tgz"',
    '  tar -xzf "$stage/archive.tgz" -C "$stage" --no-same-owner "$member"',
    '  rm -f "$stage/archive.tgz"',
    '  chmod 0755 "$stage/$member"',
    '  rm -rf "$dest"',
    '  mv "$stage" "$dest"',
    'fi',
    'ln -s "$dest/$member" "$link"',
    'mv -f "$link" "$bindir/$binname"',
].join('\n');

interface TrackedAgentCli {
    readonly id: string;
    readonly label: string;
    readonly bins: readonly string[];
    readonly npmPackage?: string;
    /** Pinned release binary the in-app installer can fetch on Linux when there is no npm package. */
    readonly releaseArchive?: QaapAgentCliReleaseArchive;
    /**
     * The package only works after its own install script ran. npm runs with `--ignore-scripts`
     * for every other package. Scripts always run as the agent uid with the scrubbed env.
     */
    readonly requiresInstallScripts?: boolean;
    /** Optional env override for a minimum / expected version (skips npm when set and not `latest`). */
    readonly expectedVersionEnv?: string;
}

/**
 * CLIs we can version-check for the boot "Update Available" toast.
 * npm-backed agents support tenant-prefix updates; QAIQ/OpenClaude are shipped in the image.
 */
export const TRACKED_AGENT_CLIS: readonly TrackedAgentCli[] = [
    {
        id: 'codex',
        label: 'Codex',
        bins: ['codex'],
        npmPackage: '@openai/codex',
        expectedVersionEnv: 'CODEX_CLI_VERSION',
    },
    {
        id: 'claude',
        label: 'Claude Code',
        bins: ['claude'],
        npmPackage: '@anthropic-ai/claude-code',
        // postinstall (install.cjs) copies the platform binary over the `bin/claude.exe` placeholder.
        requiresInstallScripts: true,
        expectedVersionEnv: 'CLAUDE_CODE_VERSION',
    },
    {
        id: 'opencode',
        label: 'OpenCode',
        bins: ['opencode'],
        npmPackage: 'opencode-ai',
        // postinstall (postinstall.mjs) replaces the `bin/opencode.exe` placeholder with the platform binary.
        requiresInstallScripts: true,
        expectedVersionEnv: 'OPENCODE_CLI_VERSION',
    },
    {
        id: 'pi',
        label: 'Pi',
        bins: ['pi'],
        npmPackage: '@earendil-works/pi-coding-agent',
        expectedVersionEnv: 'PI_CLI_VERSION',
    },
    {
        id: 'copilot',
        label: 'Copilot CLI',
        bins: ['copilot'],
        npmPackage: '@github/copilot',
        expectedVersionEnv: 'COPILOT_CLI_VERSION',
    },
    {
        id: 'antigravity',
        label: 'Antigravity CLI',
        // The Antigravity harness runs on Google's Antigravity CLI (`agy`), a pinned release binary in the
        // image rather than an npm package, so it has no npm update path: the expected version is the image's
        // AGY_CLI_VERSION. Gemini CLI (the fallback) is no longer tracked; the community CLI needs a desktop app.
        bins: ['agy'],
        releaseArchive: QAAP_ANTIGRAVITY_CLI_RELEASE,
        expectedVersionEnv: 'AGY_CLI_VERSION',
    },
    {
        id: 'qaiq',
        label: 'QAIQ',
        bins: ['qaiq'],
        // No public npm package — Docker rebuild / QAIQ_REF bump is the real update path.
        expectedVersionEnv: 'QAAP_QAIQ_MIN_VERSION',
    },
    {
        id: 'openclaude',
        label: 'OpenClaude',
        bins: ['openclaude'],
        // The OpenClaude harness is shipped alongside QAIQ; rebuild the image to update it.
        expectedVersionEnv: 'QAAP_QAIQ_MIN_VERSION',
    },
];

interface NpmLatestCacheEntry {
    readonly version: string | undefined;
    readonly at: number;
}

interface NpmInstallResult {
    readonly status: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly error?: Error;
}

export interface QaapAgentCliInstallTarget {
    /** HOME of the npm process (the agent's HOME). */
    readonly home: string;
    /** npm `--prefix`; defaults to `<home>/.qaap/cli`. */
    readonly prefix?: string;
    /** Agent uid; when omitted the agent runs as the backend user. */
    readonly uid?: number;
    readonly gid?: number;
    readonly user?: string;
    /** Extra child env for the agent (e.g. relocated npm cache on a read-only rootfs). */
    readonly env?: Readonly<Record<string, string | undefined>>;
    /**
     * Set by the caller when this backend cannot install for the tenant at all (for example its
     * agents run in a tenant worker container that never sees this prefix). The service then refuses
     * with this message and never runs npm or probes the prefix.
     */
    readonly unavailableReason?: string;
}

export interface QaapNpmAgentTarget {
    readonly prefix: string;
    readonly uid: number;
    readonly gid: number;
}

interface ResolvedNpmInstallTarget extends QaapAgentCliInstallTarget {
    readonly home: string;
    readonly prefix: string;
    readonly binDirectory: string;
    readonly uid: number;
    readonly gid: number;
    readonly user?: string;
}

/** Message for a harness whose CLI has no package this server can install. */
export function packagelessHarnessInstallMessage(label: string): string {
    return `${label} has no installable package on this server yet. Ask your administrator to add it to the Qaap image.`;
}

/** Message for a release-archive harness on a server with no build for its platform, outside the hosted image. */
export function unsupportedReleasePlatformInstallMessage(label: string): string {
    return `${label} cannot be installed automatically on this platform (only Linux x64 and arm64 are supported). `
        + 'Install it yourself and make sure it is on your PATH, then refresh.';
}

/** Harness installs are refused on a backend that runs agents in tenant worker containers. */
export const QAAP_AGENT_CLI_CONTAINER_ISOLATION_REFUSAL = 'Harness updates are not available on this server: agents run in an isolated '
    + 'tenant container that this backend cannot install into. Ask your administrator to enable per-tenant backends '
    + '(QAAP_BACKEND_PER_TENANT=1) or to update the Qaap image; nothing was changed.';

/** Outcome of creating and checking the npm prefix as the agent uid before npm runs. */
export type QaapCliPrefixWritability = 'writable' | 'read-only' | 'not-writable';

/** One actionable sentence for a prefix the agent uid cannot write; nothing was installed. */
export function describeQaapCliPrefixUnwritable(label: string, writability: Exclude<QaapCliPrefixWritability, 'writable'>): string {
    return writability === 'read-only'
        ? `${label} was not installed: the harness folder for your account is on a read-only filesystem on this server. `
            + 'Ask your administrator to enable persistent per-tenant agent storage; nothing was changed.'
        : `${label} was not installed: the harness folder for your account is not writable by your agent user. `
            + 'Ask your administrator to fix its ownership; nothing was changed.';
}

/** Private npm work area inside the prefix: npm's HOME, cache, logs and temporary files. */
export const QAAP_NPM_WORK_DIRNAME = '.qaap-npm';

export interface QaapNpmWorkDirectories {
    readonly home: string;
    readonly cache: string;
    readonly logs: string;
    readonly tmp: string;
}

export function resolveQaapNpmWorkDirectories(prefix: string): QaapNpmWorkDirectories {
    const root = path.join(prefix, QAAP_NPM_WORK_DIRNAME);
    return {
        home: path.join(root, 'home'),
        cache: path.join(root, 'cache'),
        logs: path.join(root, 'logs'),
        tmp: path.join(root, 'tmp'),
    };
}

/**
 * One short, actionable sentence for a failed install. npm's own output (`npm error code …`, stack
 * paths) is never shown to the user; the caller logs it on the server.
 */
export function describeQaapNpmInstallFailure(
    label: string,
    install: { readonly status: number | null; readonly signal: NodeJS.Signals | null; readonly stdout: string; readonly stderr: string; readonly error?: Error },
): string {
    const output = [install.stderr, install.stdout, install.error?.message ?? ''].join('\n');
    const code = /\b(E[A-Z0-9]{2,})\b/.exec(/npm (?:error|ERR!) code (\S+)/.exec(output)?.[1] ?? output)?.[1];
    const suffix = code ? ` (${code})` : '';
    if (install.error && /timed out/i.test(install.error.message)) {
        return `${label} update took too long and was stopped. Try again.`;
    }
    if (install.signal) {
        return `${label} update was interrupted. Try again.`;
    }
    if (/spawn\S* (?:npm|npm\.cmd|setpriv)\b.*ENOENT|\bENOENT\b.*spawn/i.test(output)) {
        return `${label} could not be updated: npm is not available on this server.`;
    }
    // The process never started (for example the backend cannot enter the harness folder): not a write error.
    if (install.error && /^spawn\S*\s/.test(install.error.message) && /\b(?:EACCES|EPERM)\b/.test(install.error.message)) {
        return `${label} update could not start npm on this server: permission denied (EACCES). Try again; if it keeps failing, contact support.`;
    }
    if (/\b(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ESOCKETTIMEDOUT)\b/.test(output)) {
        return `${label} update could not reach the npm registry. Check the connection and try again${suffix}.`;
    }
    if (/\b(?:ENOSPC|EDQUOT)\b/.test(output)) {
        return `${label} update ran out of disk space. Free some space and try again${suffix}.`;
    }
    if (/\b(?:E404|ETARGET)\b/.test(output)) {
        return `${label} update is not available on npm right now. Try again later${suffix}.`;
    }
    if (/\b(?:EACCES|EPERM|ENOENT|ENOTDIR|EROFS|EEXIST|ENOTEMPTY|EISDIR)\b/.test(output)) {
        return `${label} update could not write its install folder. Try again; if it keeps failing, contact support${suffix}.`;
    }
    return `${label} update failed. Try again in a moment${suffix}.`;
}

export interface QaapNpmInstallInvocation {
    readonly file: string;
    readonly args: readonly string[];
    readonly shell: boolean;
}

export interface QaapNpmInstallInvocationOptions {
    readonly backendUid?: number;
    readonly platform?: NodeJS.Platform;
    /** Absolute, root-owned `setpriv`; required when a root backend drops to the agent uid. */
    readonly setprivPath?: string;
    /** Run the package's own install scripts (only packages that need them, see `requiresInstallScripts`). */
    readonly runInstallScripts?: boolean;
}

/** `setpriv` options that drop to the agent uid without supplementary groups, capabilities or setuid gains. */
export function buildQaapSetprivDropArgs(uid: number, gid: number): string[] {
    return [
        '--reuid', String(uid),
        '--regid', String(gid),
        '--clear-groups',
        '--no-new-privs',
        '--inh-caps=-all',
        '--bounding-set=-all',
    ];
}

/** Build an argv-only npm command; lifecycle scripts run only for packages that cannot work without them. */
export function buildQaapNpmInstallInvocation(
    npmPackage: string,
    target: QaapNpmAgentTarget,
    options: QaapNpmInstallInvocationOptions = {},
): QaapNpmInstallInvocation {
    const platform = options.platform ?? process.platform;
    const npmExecutable = platform === 'win32' ? 'npm.cmd' : 'npm';
    const npmArgs = [
        'install',
        '-g',
        '--prefix',
        target.prefix,
        options.runInstallScripts ? '--ignore-scripts=false' : '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        `${npmPackage}@latest`,
    ];
    if (options.backendUid === 0 && target.uid !== 0) {
        if (!options.setprivPath) {
            throw new Error('setpriv was not found in a root-owned system directory; refusing to run npm as root.');
        }
        const gid = target.gid || target.uid;
        return {
            file: options.setprivPath,
            args: [...buildQaapSetprivDropArgs(target.uid, gid), '--', npmExecutable, ...npmArgs],
            shell: false,
        };
    }
    return {
        file: npmExecutable,
        args: npmArgs,
        shell: platform === 'win32',
    };
}

/**
 * Probes installed agent CLIs, compares against npm `latest` (or env pins), and can attempt
 * a tenant-scoped `npm install -g --prefix` for whitelisted packages.
 *
 * Nothing here executes a CLI from the tenant prefix with the backend's privileges: detection is an
 * in-process PATH lookup, and `--version` probes and npm run as the agent uid when the backend is root.
 * Installs are asynchronous, serialized per prefix and rate limited per user.
 *
 * Disable entirely with `QAAP_AGENT_CLI_UPDATE_CHECK=0` (air-gapped / CI).
 */
@injectable()
export class QaapAgentCliUpdateService {

    protected readonly npmLatestCache = new Map<string, NpmLatestCacheEntry>();
    protected readonly listInFlightByPrefix = new Map<string, Promise<QaapAgentCliUpdatesResponse>>();
    protected readonly installsInFlightByPrefix = new Map<string, Promise<QaapAgentCliUpdateResult>>();
    protected readonly installStartsByUser = new Map<string, number[]>();
    protected setprivExecutable: string | undefined;

    isUpdateCheckEnabled(): boolean {
        const raw = process.env.QAAP_AGENT_CLI_UPDATE_CHECK?.trim().toLowerCase();
        return !(raw === '0' || raw === 'false' || raw === 'off' || raw === 'no');
    }

    isInPlaceCliUpdateAllowed(): boolean {
        return isInPlaceCliUpdateAllowed();
    }

    isInstallSupported(): boolean {
        return this.isInstallSupportedForTarget();
    }

    /** Whether this target can install whitelisted packages without running npm as a foreign or root uid. */
    isInstallSupportedForTarget(target?: QaapAgentCliInstallTarget): boolean {
        if (!this.isUpdateCheckEnabled() || (!target && !this.isInPlaceCliUpdateAllowed()) || target?.unavailableReason) {
            return false;
        }
        const resolved = this.resolveNpmInstallTarget(target);
        if (!resolved) {
            return false;
        }
        const backendUid = this.backendUid();
        if (backendUid === 0 && resolved.uid !== 0) {
            return this.isSetprivAvailable();
        }
        return backendUid === undefined || backendUid === resolved.uid;
    }

    /** Whether this harness has a whitelisted npm package at all (independent of server policy). */
    hasInstallablePackage(agentId: string): boolean {
        const tracked = TRACKED_AGENT_CLIS.find(entry => entry.id === agentId.trim().toLowerCase());
        return !!tracked && this.hasInstallSource(tracked);
    }

    /** Whether this harness has a whitelisted npm package and the current server permits installs. */
    isAgentInstallSupported(agentId: string, target?: QaapAgentCliInstallTarget): boolean {
        const tracked = TRACKED_AGENT_CLIS.find(entry => entry.id === agentId.trim().toLowerCase());
        return !!tracked && this.hasInstallSource(tracked) && this.isInstallSupportedForTarget(target);
    }

    /** Outdated CLIs only — empty when check disabled or everything is current. */
    async listOutdated(requestedTarget?: QaapAgentCliInstallTarget): Promise<QaapAgentCliUpdatesResponse> {
        if (!this.isUpdateCheckEnabled()) {
            return { updates: [] };
        }
        const target = this.resolveNpmInstallTarget(requestedTarget);
        const cacheKey = target?.prefix ?? '';
        let inFlight = this.listInFlightByPrefix.get(cacheKey);
        if (!inFlight) {
            inFlight = this.collectOutdated(target).finally(() => {
                this.listInFlightByPrefix.delete(cacheKey);
            });
            this.listInFlightByPrefix.set(cacheKey, inFlight);
        }
        return inFlight;
    }

    /**
     * Best-effort tenant-prefix install/update for a whitelisted npm package.
     * QAIQ and unknown agents return a clear non-ok message (no shell injection — id is mapped).
     * Only one install runs per prefix (`reason: 'busy'` otherwise) and each user (`userKey`, else the
     * prefix) gets {@link MAX_INSTALLS_PER_WINDOW} attempts per window (`reason: 'rate-limited'`).
     */
    async installUpdate(
        agentId: string,
        requestedTarget?: QaapAgentCliInstallTarget,
        options: { readonly userKey?: string } = {},
    ): Promise<QaapAgentCliUpdateResult> {
        const id = agentId.trim().toLowerCase();
        if (!this.isUpdateCheckEnabled()) {
            return {
                ok: false,
                id,
                reason: 'refused',
                message: 'Agent CLI update checks are disabled (QAAP_AGENT_CLI_UPDATE_CHECK=0).',
            };
        }
        const tracked = TRACKED_AGENT_CLIS.find(entry => entry.id === id);
        if (!tracked) {
            const harness = QAAP_HARNESS_DEFINITIONS.find(definition => definition.id === id);
            return harness
                ? { ok: false, id, reason: 'refused', message: packagelessHarnessInstallMessage(harness.label) }
                : { ok: false, id, message: `Unknown agent CLI: ${agentId}` };
        }
        if (!tracked.npmPackage && tracked.releaseArchive && !this.resolveReleaseAsset(tracked)) {
            return {
                ok: false,
                id: tracked.id,
                reason: 'refused',
                message: isQaapHostedEnvironment()
                    ? packagelessHarnessInstallMessage(tracked.label)
                    : unsupportedReleasePlatformInstallMessage(tracked.label),
            };
        }
        if (!tracked.npmPackage && !tracked.releaseArchive) {
            return {
                ok: false,
                id: tracked.id,
                reason: 'refused',
                message: `${tracked.label} is not updated in-place. Rebuild the Qaap image (or bump QAIQ_REF) to pick up a newer CLI.`,
            };
        }
        if (requestedTarget?.unavailableReason) {
            return { ok: false, id: tracked.id, reason: 'refused', message: requestedTarget.unavailableReason };
        }
        if (!this.isInstallSupportedForTarget(requestedTarget)) {
            return {
                ok: false,
                id,
                reason: 'refused',
                message: 'Installation is not available with the configured tenant user on this server.',
            };
        }
        const target = this.resolveNpmInstallTarget(requestedTarget);
        if (!target) {
            return {
                ok: false,
                id: tracked.id,
                reason: 'refused',
                message: 'Installation requires a writable tenant home and a non-root agent uid.',
            };
        }
        if (this.installsInFlightByPrefix.has(target.prefix)) {
            return {
                ok: false,
                id: tracked.id,
                reason: 'busy',
                message: 'Another harness installation is already running for this user. Try again when it finishes.',
            };
        }
        if (!this.tryStartInstallForUser(options.userKey ?? target.prefix)) {
            return {
                ok: false,
                id: tracked.id,
                reason: 'rate-limited',
                message: 'Too many harness installations. Wait a few minutes and try again.',
            };
        }
        // The lock is taken synchronously, before the first await, so concurrent requests see it.
        const install = (tracked.npmPackage
            ? this.installLocked(tracked, tracked.npmPackage, target)
            : this.installReleaseLocked(tracked, target)
        ).finally(() => {
            this.installsInFlightByPrefix.delete(target.prefix);
        });
        this.installsInFlightByPrefix.set(target.prefix, install);
        return install;
    }

    protected async installLocked(
        tracked: TrackedAgentCli,
        npmPackage: string,
        target: ResolvedNpmInstallTarget,
    ): Promise<QaapAgentCliUpdateResult> {
        const writability = await this.prepareInstallDirectoriesAsTarget(target);
        if (writability !== 'writable') {
            // Checked before npm runs, so the user never gets npm's raw `ENOENT`/`EROFS … mkdir`.
            console.warn(`[qaap-cli-update] ${npmPackage} not installed: prefix ${target.prefix} is ${writability} for uid ${target.uid}.`);
            return {
                ok: false,
                id: tracked.id,
                reason: 'refused',
                message: describeQaapCliPrefixUnwritable(tracked.label, writability),
            };
        }
        const install = await this.runNpmInstall(npmPackage, target, !!tracked.requiresInstallScripts);
        if (install.error || install.status !== 0) {
            // The raw npm output stays in the server log; the user gets one actionable sentence.
            console.warn(`[qaap-cli-update] ${npmPackage} install into ${target.prefix} failed (status ${install.status}, signal ${install.signal}): `
                + `${[install.error?.message, install.stderr.trim(), install.stdout.trim()].filter(value => !!value).join('\n').slice(-4000)}`);
            return {
                ok: false,
                id: tracked.id,
                reason: 'failed',
                message: describeQaapNpmInstallFailure(tracked.label, install),
            };
        }
        // Invalidate cached latest so the next list re-probes.
        this.npmLatestCache.delete(npmPackage);
        const probed = await this.probeInstalled(tracked, target);
        return {
            ok: true,
            id: tracked.id,
            installedVersion: probed.version,
            message: probed.version
                ? `${tracked.label} updated to v${probed.version}`
                : `${tracked.label} update finished`,
        };
    }

    /** Whether the harness can be installed by this service on this platform (npm package or release asset). */
    protected hasInstallSource(tracked: TrackedAgentCli): boolean {
        return !!tracked.npmPackage || !!this.resolveReleaseAsset(tracked);
    }

    /** Platform key of this server for release archives; `undefined` outside Linux x64/arm64. Overridable in tests. */
    protected currentReleasePlatform(): QaapReleaseArchivePlatform | undefined {
        if (process.platform !== 'linux') {
            return undefined;
        }
        return process.arch === 'x64' ? 'linux-x64' : process.arch === 'arm64' ? 'linux-arm64' : undefined;
    }

    /** Release description of a harness. Overridable in tests. */
    protected releaseArchiveOf(tracked: TrackedAgentCli): QaapAgentCliReleaseArchive | undefined {
        return tracked.releaseArchive;
    }

    /** The release asset for this server, if the harness ships one for it. */
    protected resolveReleaseAsset(tracked: TrackedAgentCli): QaapAgentCliReleaseAsset | undefined {
        const platform = this.currentReleasePlatform();
        return platform ? this.releaseArchiveOf(tracked)?.assets[platform] : undefined;
    }

    /** Only HTTPS release URLs are fetched. Overridable in tests (never in production). */
    protected isAllowedReleaseUrl(url: string): boolean {
        try {
            return new URL(url).protocol === 'https:';
        } catch {
            return false;
        }
    }

    /**
     * Download a release archive over HTTPS with a size cap and a whole-request timeout. Redirects are followed
     * manually and every hop must be https. Overridable in tests.
     */
    protected async fetchReleaseArchive(url: string): Promise<Buffer> {
        const signal = AbortSignal.timeout(RELEASE_DOWNLOAD_TIMEOUT_MS);
        let current = url;
        for (let hop = 0; hop <= RELEASE_DOWNLOAD_MAX_REDIRECTS; hop++) {
            if (!this.isAllowedReleaseUrl(current)) {
                throw new Error('release download refused: not an https URL');
            }
            const response = await fetch(current, { redirect: 'manual', signal });
            if (response.status >= 300 && response.status < 400) {
                const location = response.headers.get('location');
                await response.body?.cancel();
                if (!location) {
                    throw new Error(`release download redirect without location (HTTP ${response.status})`);
                }
                current = new URL(location, current).toString();
                continue;
            }
            if (!response.ok || !response.body) {
                await response.body?.cancel();
                throw new Error(`release download failed (HTTP ${response.status})`);
            }
            const declared = Number.parseInt(response.headers.get('content-length') ?? '', 10);
            if (Number.isFinite(declared) && declared > RELEASE_DOWNLOAD_MAX_BYTES) {
                await response.body.cancel();
                throw new Error('release download too large');
            }
            const chunks: Buffer[] = [];
            let total = 0;
            const reader = response.body.getReader();
            for (;;) {
                const { done, value } = await reader.read();
                if (done) {
                    break;
                }
                total += value.byteLength;
                if (total > RELEASE_DOWNLOAD_MAX_BYTES) {
                    await reader.cancel();
                    throw new Error('release download too large');
                }
                chunks.push(Buffer.from(value));
            }
            return Buffer.concat(chunks);
        }
        throw new Error('release download: too many redirects');
    }

    /**
     * Install a pinned release archive into the user's CLI prefix: download, verify sha512, then extract the one
     * named member and swap the `<prefix>/bin/<bin>` symlink as the agent uid (see {@link RELEASE_INSTALL_SCRIPT}).
     */
    protected async installReleaseLocked(
        tracked: TrackedAgentCli,
        target: ResolvedNpmInstallTarget,
    ): Promise<QaapAgentCliUpdateResult> {
        const release = this.releaseArchiveOf(tracked);
        const asset = this.resolveReleaseAsset(tracked);
        const binName = tracked.bins[0];
        if (!release || !asset || !binName) {
            return { ok: false, id: tracked.id, reason: 'refused', message: unsupportedReleasePlatformInstallMessage(tracked.label) };
        }
        const writability = await this.prepareInstallDirectoriesAsTarget(target);
        if (writability !== 'writable') {
            console.warn(`[qaap-cli-update] ${tracked.id} not installed: prefix ${target.prefix} is ${writability} for uid ${target.uid}.`);
            return { ok: false, id: tracked.id, reason: 'refused', message: describeQaapCliPrefixUnwritable(tracked.label, writability) };
        }
        let archive: Buffer;
        try {
            archive = await this.fetchReleaseArchive(asset.url);
        } catch (error) {
            console.warn(`[qaap-cli-update] ${tracked.id} download failed: ${error instanceof Error ? error.message : String(error)}`);
            return {
                ok: false,
                id: tracked.id,
                reason: 'failed',
                message: `${tracked.label} could not be downloaded. Check the connection and try again.`,
            };
        }
        if (createHash('sha512').update(archive).digest('hex') !== asset.sha512.toLowerCase()) {
            console.warn(`[qaap-cli-update] ${tracked.id} download failed its sha512 check; nothing was installed.`);
            return {
                ok: false,
                id: tracked.id,
                reason: 'failed',
                message: `${tracked.label} download failed its integrity check and was not installed.`,
            };
        }
        const folder = `${tracked.id}-cli-${release.version}`;
        const scriptArgs = [
            '/bin/sh', '-c', RELEASE_INSTALL_SCRIPT, 'qaap-agent-cli-release-install',
            path.join(target.prefix, 'lib', 'qaap-release'), folder, release.member, target.binDirectory, binName,
        ];
        const dropArgs = this.dropsToTargetUid(target)
            ? [...buildQaapSetprivDropArgs(target.uid, target.gid), '--']
            : [];
        const setpriv = this.dropsToTargetUid(target) ? this.resolveSetprivExecutable() : undefined;
        if (this.dropsToTargetUid(target) && !setpriv) {
            return { ok: false, id: tracked.id, reason: 'refused', message: 'Installation is not available with the configured tenant user on this server.' };
        }
        const result = await this.runBoundedProcess(
            setpriv ?? scriptArgs[0],
            setpriv ? [...dropArgs, ...scriptArgs] : scriptArgs.slice(1),
            {
                cwd: '/',
                env: { PATH: '/usr/bin:/bin', HOME: target.home, TMPDIR: resolveQaapNpmWorkDirectories(target.prefix).tmp },
                timeoutMs: RELEASE_INSTALL_TIMEOUT_MS,
                input: archive,
            },
        );
        if (result.error || result.status !== 0) {
            console.warn(`[qaap-cli-update] ${tracked.id} extract into ${target.prefix} failed (status ${result.status}, signal ${result.signal}): `
                + `${[result.error?.message, result.stderr.trim()].filter(value => !!value).join('\n').slice(-2000)}`);
            return {
                ok: false,
                id: tracked.id,
                reason: 'failed',
                message: describeQaapNpmInstallFailure(tracked.label, result),
            };
        }
        const probed = await this.probeInstalled(tracked, target);
        const version = probed.version ?? release.version;
        return { ok: true, id: tracked.id, installedVersion: version, message: `${tracked.label} updated to v${version}` };
    }

    /** Sliding-window limit on install attempts per user. */
    protected tryStartInstallForUser(userKey: string, now: number = Date.now()): boolean {
        const recent = (this.installStartsByUser.get(userKey) ?? []).filter(at => now - at < INSTALL_RATE_WINDOW_MS);
        if (recent.length >= MAX_INSTALLS_PER_WINDOW) {
            this.installStartsByUser.set(userKey, recent);
            return false;
        }
        recent.push(now);
        this.installStartsByUser.set(userKey, recent);
        return true;
    }

    protected async runNpmInstall(
        npmPackage: string,
        target: ResolvedNpmInstallTarget,
        runInstallScripts: boolean,
    ): Promise<NpmInstallResult> {
        let invocation: QaapNpmInstallInvocation;
        try {
            const backendUid = this.backendUid();
            invocation = buildQaapNpmInstallInvocation(npmPackage, target, {
                backendUid,
                setprivPath: backendUid === 0 && target.uid !== 0 ? this.resolveSetprivExecutable() : undefined,
                runInstallScripts,
            });
        } catch (error) {
            return { status: null, signal: null, stdout: '', stderr: '', error: error as Error };
        }
        return this.runBoundedProcess(invocation.file, invocation.args, {
            // A root backend without CAP_DAC_OVERRIDE cannot enter the agent-owned prefix (mode 770, agent
            // uid), so chdir fails and spawn reports EACCES. npm gets an absolute --prefix and drops to the
            // agent uid itself, so the process only needs a directory the backend can enter.
            cwd: this.dropsToTargetUid(target) ? '/' : target.prefix,
            env: this.npmInstallEnvironment(target),
            shell: invocation.shell,
            timeoutMs: NPM_INSTALL_TIMEOUT_MS,
        });
    }

    /**
     * Asynchronous spawn with a hard timeout: the whole process group is killed when it expires, and
     * only the tail of the output is kept. Never blocks the backend event loop.
     */
    protected runBoundedProcess(
        file: string,
        args: readonly string[],
        options: {
            readonly cwd?: string;
            readonly env?: NodeJS.ProcessEnv;
            readonly shell?: boolean;
            readonly timeoutMs: number;
            /** A background check (not an install the user asked for): run under `nice` (see withLowCpuPriority). */
            readonly lowPriority?: boolean;
            /** Bytes written to the child's stdin (otherwise stdin is closed). */
            readonly input?: Buffer;
        },
    ): Promise<NpmInstallResult> {
        return new Promise<NpmInstallResult>(resolve => {
            let child: ChildProcess;
            try {
                const command = options.lowPriority && !options.shell ? withLowCpuPriority(file, args) : { file, args: [...args] };
                child = spawn(command.file, command.args, {
                    cwd: options.cwd,
                    env: options.env,
                    shell: options.shell ?? false,
                    stdio: [options.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
                    windowsHide: true,
                    detached: process.platform !== 'win32',
                });
            } catch (error) {
                resolve({ status: null, signal: null, stdout: '', stderr: '', error: error as Error });
                return;
            }
            if (options.input) {
                // The child may exit before reading everything (it already has the version): ignore EPIPE.
                child.stdin?.on('error', () => undefined);
                child.stdin?.end(options.input);
            }
            let stdout = '';
            let stderr = '';
            let timedOut = false;
            let settled = false;
            const appendTail = (current: string, chunk: Buffer): string => (current + chunk.toString('utf8')).slice(-MAX_CHILD_OUTPUT_CHARS);
            child.stdout?.on('data', (chunk: Buffer) => {
                stdout = appendTail(stdout, chunk);
            });
            child.stderr?.on('data', (chunk: Buffer) => {
                stderr = appendTail(stderr, chunk);
            });
            const timer = setTimeout(() => {
                timedOut = true;
                this.killProcessTree(child);
            }, options.timeoutMs);
            const finish = (result: NpmInstallResult): void => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    resolve(result);
                }
            };
            child.on('error', error => finish({ status: null, signal: null, stdout, stderr, error }));
            child.on('close', (status, signal) => finish({
                status: timedOut ? null : status,
                signal,
                stdout,
                stderr,
                error: timedOut ? new Error(`${path.basename(file)} timed out after ${Math.round(options.timeoutMs / 1000)} s.`) : undefined,
            }));
        });
    }

    protected killProcessTree(child: ChildProcess): void {
        try {
            if (child.pid !== undefined && process.platform !== 'win32') {
                process.kill(-child.pid, 'SIGKILL');
                return;
            }
        } catch {
            // Fall through to killing the direct child.
        }
        child.kill('SIGKILL');
    }

    /**
     * Allowlisted environment for npm and its lifecycle scripts (see {@link NPM_ENV_ALLOWLIST}): no
     * provider keys, tokens or backend secrets. PATH keeps only directories the backend uid trusts,
     * plus the CLI prefix when the process runs as the agent uid or the prefix is root-trusted.
     */
    protected npmEnvironment(target: ResolvedNpmInstallTarget): NodeJS.ProcessEnv {
        const env: NodeJS.ProcessEnv = {};
        for (const [key, value] of Object.entries(process.env)) {
            if (value !== undefined && NPM_ENV_ALLOWLIST.test(key)) {
                env[key] = value;
            }
        }
        for (const [key, value] of Object.entries(target.env ?? {})) {
            if (value !== undefined && !NPM_ENV_SECRET_PATTERN.test(key)) {
                env[key] = value;
            }
        }
        stripBackendOnlyEnv(env);
        for (const key of Object.keys(env)) {
            if (key.toLowerCase() === 'path') {
                delete env[key];
            }
        }
        env.PATH = filterTrustedPath(readEnvPath(process.env), this.backendUid());
        env.HOME = target.home;
        env.USER = target.user || String(target.uid);
        env.LOGNAME = target.user || String(target.uid);
        if (canExposeAgentCliBinToChild(target.prefix, () => target.uid !== 0, this.backendUid())) {
            prependAgentCliBinToPath(env, target.prefix);
        }
        return env;
    }

    /**
     * {@link npmEnvironment} with every directory npm writes (HOME, cache, logs, temp files) inside the
     * prefix's private work area, which {@link prepareInstallDirectoriesAsTarget} created as the agent
     * uid. npm never depends on the agent's HOME or on cache/temp directories prepared by another uid.
     */
    protected npmInstallEnvironment(target: ResolvedNpmInstallTarget): NodeJS.ProcessEnv {
        const env = this.npmEnvironment(target);
        const work = resolveQaapNpmWorkDirectories(target.prefix);
        for (const key of Object.keys(env)) {
            if (/^(?:npm_config_(?:cache|logs_dir|userconfig)|TMPDIR|TMP|TEMP)$/i.test(key)) {
                delete env[key];
            }
        }
        env.HOME = work.home;
        env.npm_config_cache = work.cache;
        env.npm_config_logs_dir = work.logs;
        env.TMPDIR = work.tmp;
        env.TMP = work.tmp;
        env.TEMP = work.tmp;
        return env;
    }

    /** Whether a root backend runs the process as the target's agent uid through `setpriv`. */
    protected dropsToTargetUid(target: ResolvedNpmInstallTarget): boolean {
        return this.backendUid() === 0 && target.uid !== 0;
    }

    /** Uid of the backend process; `undefined` where POSIX uids do not exist. Overridable in tests. */
    protected backendUid(): number | undefined {
        return currentProcessUid();
    }

    /**
     * A local (non-production) backend running as root without an agent identity installs as itself
     * into its own home — devcontainers and Codespaces usually run as root. Production never does.
     */
    protected isLocalRootInstallAllowed(target?: QaapAgentCliInstallTarget): boolean {
        return !isQaapProductionRuntime(process.env) && this.backendUid() === 0 && target?.uid === undefined;
    }

    protected resolveInstallUid(target?: QaapAgentCliInstallTarget): number | undefined {
        const configuredUid = Number.parseInt(process.env.QAAP_AGENT_UID?.trim() ?? '', 10);
        const currentUid = this.backendUid();
        // A target without a uid means the agent runs as the backend user (no privilege drop).
        const uid = target
            ? target.uid ?? currentUid
            : Number.isInteger(configuredUid) ? configuredUid : currentUid;
        if (typeof uid !== 'number' || !Number.isInteger(uid)) {
            return undefined;
        }
        if (uid > 0) {
            return uid;
        }
        return uid === 0 && this.isLocalRootInstallAllowed(target) ? 0 : undefined;
    }

    protected resolveNpmInstallTarget(target?: QaapAgentCliInstallTarget): ResolvedNpmInstallTarget | undefined {
        if (target?.unavailableReason) {
            return undefined;
        }
        const uid = this.resolveInstallUid(target);
        if (uid === undefined) {
            return undefined;
        }
        const rawHome = target?.home?.trim() || process.env.QAAP_AGENT_HOME?.trim() || os.homedir();
        if (!path.isAbsolute(rawHome)) {
            return undefined;
        }
        const home = path.resolve(rawHome);
        const rawPrefix = target?.prefix?.trim() || resolveAgentCliPrefix(home);
        if (!path.isAbsolute(rawPrefix)) {
            return undefined;
        }
        const prefix = path.resolve(rawPrefix);
        const ownHomeAllowed = uid === 0;
        if (!this.isAllowedInstallPath(home, ownHomeAllowed) || !this.isAllowedInstallPath(prefix, ownHomeAllowed) || prefix === home) {
            return undefined;
        }
        // HOME may sit on a private tmpfs, but the installed CLIs must survive a restart.
        if (isQaapProductionRuntime(process.env) && (prefix === '/tmp' || prefix.startsWith(`/tmp${path.sep}`))) {
            return undefined;
        }
        const currentUid = this.backendUid();
        if (currentUid !== undefined && currentUid !== 0 && currentUid !== uid) {
            return undefined;
        }
        const configuredGid = Number.parseInt(process.env.QAAP_AGENT_GID?.trim() ?? '', 10);
        const requestedGid = target?.gid;
        const gid = uid === 0
            ? 0
            : requestedGid !== undefined && Number.isInteger(requestedGid) && requestedGid > 0
                ? requestedGid
                : Number.isInteger(configuredGid) && configuredGid > 0 ? configuredGid : uid;
        return {
            // npm writes its cache and logs under HOME: on a read-only HOME (rootless production
            // `/home/theia`) that fails with `ENOENT … mkdir`, so use a home next to the prefix.
            home: resolveQaapWritableHome(home, path.dirname(prefix)),
            prefix,
            binDirectory: resolveAgentCliPrefixBinDirectory(prefix),
            uid,
            gid,
            user: target?.user,
            env: target?.env,
        };
    }

    /**
     * Never install into the filesystem root, root's home or system directories. A local root install
     * ({@link isLocalRootInstallAllowed}) may use the backend user's own home, which is `/root` there.
     */
    protected isAllowedInstallPath(candidate: string, ownHomeAllowed: boolean = false): boolean {
        if (candidate === path.parse(candidate).root) {
            return false;
        }
        const ownHome = path.resolve(os.homedir());
        if (ownHomeAllowed && (candidate === ownHome || candidate.startsWith(`${ownHome}${path.sep}`))) {
            return true;
        }
        const blockedRoots = ['/root', '/usr', '/opt', '/etc', '/bin', '/sbin', '/lib'];
        return !blockedRoots.some(blocked => candidate === blocked || candidate.startsWith(`${blocked}${path.sep}`));
    }

    /**
     * Create the npm prefix and its private work area ({@link resolveQaapNpmWorkDirectories}) as the agent
     * uid, then check that the prefix is writable. A root tenant backend runs without CAP_CHOWN and
     * CAP_DAC_OVERRIDE, so it can neither hand a directory it created to the agent uid nor see what that
     * uid can reach: the directories are created by the agent uid itself (`setpriv … mkdir -p`).
     */
    protected async prepareInstallDirectoriesAsTarget(target: ResolvedNpmInstallTarget): Promise<QaapCliPrefixWritability> {
        const work = resolveQaapNpmWorkDirectories(target.prefix);
        const directories = [target.prefix, work.home, work.cache, work.logs, work.tmp];
        const currentUid = this.backendUid();
        if (currentUid !== 0 || target.uid === 0) {
            if (currentUid !== undefined && currentUid !== target.uid) {
                return 'not-writable';
            }
            try {
                for (const directory of directories) {
                    await fs.promises.mkdir(directory, { recursive: true });
                }
                await fs.promises.access(target.prefix, fs.constants.W_OK);
                return 'writable';
            } catch (error) {
                return (error as NodeJS.ErrnoException)?.code === 'EROFS' || await this.isOnReadOnlyFilesystem(target.prefix)
                    ? 'read-only'
                    : 'not-writable';
            }
        }
        const setpriv = this.resolveSetprivExecutable();
        if (!setpriv) {
            return 'not-writable';
        }
        const result = await this.runBoundedProcess(setpriv, [
            ...buildQaapSetprivDropArgs(target.uid, target.gid),
            '--',
            '/bin/sh', '-c', 'umask 022 && mkdir -p -- "$@" && test -w "$1"',
            'qaap-agent-cli-prefix-prepare', ...directories,
        ], { cwd: '/', env: { PATH: '/usr/bin:/bin' }, timeoutMs: PREFIX_WRITABLE_PROBE_TIMEOUT_MS });
        if (!result.error && result.status === 0) {
            return 'writable';
        }
        return /\bEROFS\b|read-only file system/i.test(result.stderr) || await this.isOnReadOnlyFilesystem(target.prefix)
            ? 'read-only'
            : 'not-writable';
    }

    /**
     * Whether the nearest existing ancestor of `directory` sits on a read-only mount. `access(W_OK)`
     * reports `EROFS` for every uid, including a root backend without CAP_DAC_OVERRIDE.
     */
    protected async isOnReadOnlyFilesystem(directory: string): Promise<boolean> {
        let current = path.resolve(directory);
        for (;;) {
            try {
                await fs.promises.access(current, fs.constants.W_OK);
                return false;
            } catch (error) {
                const code = (error as NodeJS.ErrnoException)?.code;
                if (code === 'EROFS') {
                    return true;
                }
                const parent = path.dirname(current);
                if (code !== 'ENOENT' || parent === current) {
                    return false;
                }
                current = parent;
            }
        }
    }

    /** Absolute, root-owned `setpriv` from a system directory — never resolved through PATH. */
    protected resolveSetprivExecutable(): string | undefined {
        if (!this.setprivExecutable) {
            this.setprivExecutable = resolveTrustedSystemExecutable('setpriv');
        }
        return this.setprivExecutable;
    }

    protected isSetprivAvailable(): boolean {
        return this.resolveSetprivExecutable() !== undefined;
    }

    protected async collectOutdated(target?: ResolvedNpmInstallTarget): Promise<QaapAgentCliUpdatesResponse> {
        const updates: QaapAgentCliUpdateInfo[] = [];
        for (const tracked of TRACKED_AGENT_CLIS) {
            const probed = await this.probeInstalled(tracked, target);
            if (!probed.bin) {
                continue;
            }
            const latestVersion = await this.resolveLatestVersion(tracked);
            if (!latestVersion) {
                continue;
            }
            const installedVersion = probed.version;
            const updateAvailable = isVersionOutdated(installedVersion, latestVersion);
            if (!updateAvailable) {
                continue;
            }
            updates.push({
                id: tracked.id,
                label: tracked.label,
                bin: probed.bin,
                installedVersion,
                latestVersion,
                updateAvailable: true,
                npmPackage: tracked.npmPackage,
                updateSupported: this.isAgentInstallSupported(tracked.id, target),
            });
        }
        return { updates };
    }

    /**
     * Find a tracked CLI (in-process lookup) and read its version. A root backend runs a tenant
     * target's `--version` as the agent uid through `setpriv`; otherwise only a binary the backend uid
     * trusts is executed.
     */
    protected async probeInstalled(
        tracked: TrackedAgentCli,
        target?: ResolvedNpmInstallTarget,
    ): Promise<{ bin?: string; version?: string }> {
        const env = target ? this.npmEnvironment(target) : { ...process.env };
        const backendUid = this.backendUid();
        const dropsToTarget = !!target && backendUid === 0 && target.uid !== 0;
        for (const bin of tracked.bins) {
            const found = findExecutableOnPath(bin, readEnvPath(env));
            if (!found) {
                continue;
            }
            if (!target && backendUid === 0) {
                // A root backend with no agent identity to drop to (e.g. a tenant backend whose target did not
                // resolve) must not run a named agent CLI as itself: the release gate blocks it. Installed, version unknown.
                return { bin };
            }
            let file: string | undefined;
            let args: string[];
            if (dropsToTarget && target) {
                file = this.resolveSetprivExecutable();
                args = [...buildQaapSetprivDropArgs(target.uid, target.gid), '--', found, '--version'];
            } else {
                file = resolveTrustedExecutable(bin, env, backendUid);
                args = ['--version'];
            }
            if (!file) {
                return { bin };
            }
            const probe = await this.runBoundedProcess(file, args, {
                // Same chdir constraint as the install: a root backend drops to the agent uid, so it runs from '/'.
                cwd: dropsToTarget ? '/' : target?.home,
                env,
                timeoutMs: CLI_VERSION_PROBE_TIMEOUT_MS,
                lowPriority: true,
            });
            const raw = `${probe.stdout}\n${probe.stderr}`.trim();
            return { bin, version: parseCliVersion(raw) };
        }
        return {};
    }

    protected async resolveLatestVersion(tracked: TrackedAgentCli): Promise<string | undefined> {
        if (tracked.npmPackage) {
            const fromNpm = await this.fetchNpmLatest(tracked.npmPackage);
            if (fromNpm) {
                return fromNpm;
            }
        }
        // Fallback when registry is unreachable (air-gapped) or the agent has no npm package (QAIQ).
        return this.readExpectedVersionFromEnv(tracked.expectedVersionEnv);
    }

    /**
     * Use a concrete env pin (e.g. `CODEX_CLI_VERSION=0.145.0`) as the comparison target.
     * Values of `latest` / empty are ignored so we fall through to the npm registry.
     */
    protected readExpectedVersionFromEnv(envName: string | undefined): string | undefined {
        if (!envName) {
            return undefined;
        }
        const raw = process.env[envName]?.trim();
        if (!raw || raw.toLowerCase() === 'latest') {
            return undefined;
        }
        return parseCliVersion(raw) ?? (/^\d+\.\d+\.\d+/.test(raw) ? raw : undefined);
    }

    protected async fetchNpmLatest(npmPackage: string): Promise<string | undefined> {
        const cached = this.npmLatestCache.get(npmPackage);
        if (cached && Date.now() - cached.at < NPM_CACHE_TTL_MS) {
            return cached.version;
        }
        const version = await this.requestNpmLatest(npmPackage);
        this.npmLatestCache.set(npmPackage, { version, at: Date.now() });
        return version;
    }

    protected requestNpmLatest(npmPackage: string): Promise<string | undefined> {
        const encoded = npmPackage.split('/').map(encodeURIComponent).join('/');
        const url = `https://registry.npmjs.org/${encoded}/latest`;
        return new Promise(resolve => {
            const req = https.get(url, { timeout: NPM_FETCH_TIMEOUT_MS, headers: { Accept: 'application/json' } }, res => {
                if (res.statusCode && res.statusCode >= 400) {
                    res.resume();
                    resolve(undefined);
                    return;
                }
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => {
                    try {
                        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { version?: unknown };
                        resolve(typeof body.version === 'string' ? parseCliVersion(body.version) ?? body.version : undefined);
                    } catch {
                        resolve(undefined);
                    }
                });
            });
            req.on('timeout', () => {
                req.destroy();
                resolve(undefined);
            });
            req.on('error', () => resolve(undefined));
        });
    }
}
