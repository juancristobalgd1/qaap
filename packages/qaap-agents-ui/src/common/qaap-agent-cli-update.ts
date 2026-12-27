// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Pure helpers for agent CLI update notifications (version parse/compare + dismiss policy).
 * Keep the HTTP path in sync with `@theia/qaap-cloud-workspace` agent-task endpoint.
 */

import {
    invalidateAgentModelsCache,
    invalidateAgentTaskListAllCache,
    QAAP_AGENT_TASK_API_PATH,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';

/** GET list / POST update under the agent-tasks API. */
export const QAAP_AGENT_CLI_UPDATES_PATH = `${QAAP_AGENT_TASK_API_PATH}/cli-updates`;

/** localStorage key for per-agent dismissals of a specific latest version (and the snooze timestamp). */
export const QAAP_AGENT_CLI_UPDATE_DISMISS_KEY = 'qaap.agentCliUpdate.dismissed';

/** After "Later", no CLI update toast is shown for this long, even when a newer version appears. */
export const QAAP_AGENT_CLI_UPDATE_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

/** Automatic boot notices appear at most once per day even when ignored without clicking "Later". */
export const QAAP_AGENT_CLI_UPDATE_DAILY_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * Display priority when several CLIs are outdated — show one toast at a time.
 * Product focus first (Codex / Claude / QAIQ), then other npm-backed CLIs.
 */
export const QAAP_AGENT_CLI_UPDATE_PRIORITY: readonly string[] = [
    'codex',
    'claude',
    'qaiq',
    'opencode',
    'copilot',
    'antigravity',
    'grok',
];

/** One outdated (or updatable) agent CLI reported by the backend. */
export interface QaapAgentCliUpdateInfo {
    readonly id: string;
    readonly label: string;
    /** Absolute or PATH binary name used for the probe. */
    readonly bin: string;
    /** Parsed installed semver when `--version` succeeded. */
    readonly installedVersion?: string;
    /** Target / latest semver the backend compared against. */
    readonly latestVersion: string;
    readonly updateAvailable: boolean;
    /** npm package name when in-place `npm install -g` is supported. */
    readonly npmPackage?: string;
    /** True when the backend can attempt an in-place update for this agent. */
    readonly updateSupported: boolean;
}

export interface QaapAgentCliUpdatesResponse {
    readonly updates: readonly QaapAgentCliUpdateInfo[];
}

/**
 * Why an install did not succeed: `refused` by server policy, `busy` (another install for the same
 * user is running), `rate-limited`, or npm itself `failed`.
 */
export type QaapAgentCliUpdateFailureReason = 'refused' | 'busy' | 'rate-limited' | 'failed';

export interface QaapAgentCliUpdateResult {
    readonly ok: boolean;
    readonly id: string;
    readonly installedVersion?: string;
    readonly message?: string;
    readonly reason?: QaapAgentCliUpdateFailureReason;
}

/** Map of agentId → dismissed latestVersion (persists across reloads; a newer version re-prompts). */
export type QaapAgentCliUpdateDismissMap = Readonly<Record<string, string>>;

/**
 * Persisted notice state. Stored as `{ dismissed, snoozedUntil?, lastShownAt? }`; the legacy shape (a flat
 * agentId → latestVersion map written before the snooze existed) is still read.
 */
export interface QaapAgentCliUpdateStoredState {
    readonly dismissed: QaapAgentCliUpdateDismissMap;
    /** Epoch milliseconds until which no CLI update toast is shown. */
    readonly snoozedUntil?: number;
    /** Epoch milliseconds when an automatic CLI update toast was last surfaced. */
    readonly lastShownAt?: number;
}

/**
 * Extract the first semver-like token from CLI `--version` output.
 * Handles forms like `codex-cli 0.145.0`, `0.2.1 (Claude Code)`, `qaiq 1.0.0-beta.1`.
 */
export function parseCliVersion(raw: string | undefined): string | undefined {
    if (!raw) {
        return undefined;
    }
    const match = raw.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
    return match?.[1];
}

function parseSemverParts(version: string): { readonly core: number[]; readonly pre: string } | undefined {
    const match = version.trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/);
    if (!match) {
        return undefined;
    }
    return {
        core: [Number(match[1]), Number(match[2]), Number(match[3])],
        pre: match[4] ?? '',
    };
}

/**
 * Compare two semver strings (core + optional prerelease).
 * @returns negative when `a < b`, 0 when equal, positive when `a > b`.
 * Non-parseable inputs sort as equal (0) so callers can treat them as "unknown / not outdated".
 */
export function compareSemver(a: string, b: string): number {
    const left = parseSemverParts(a);
    const right = parseSemverParts(b);
    if (!left || !right) {
        return 0;
    }
    for (let i = 0; i < 3; i++) {
        const diff = left.core[i]! - right.core[i]!;
        if (diff !== 0) {
            return diff;
        }
    }
    if (left.pre === right.pre) {
        return 0;
    }
    // A release without prerelease is newer than one with (1.0.0 > 1.0.0-beta).
    if (!left.pre) {
        return 1;
    }
    if (!right.pre) {
        return -1;
    }
    return left.pre < right.pre ? -1 : left.pre > right.pre ? 1 : 0;
}

/** True when installed is strictly older than latest (both must parse as semver). */
export function isVersionOutdated(installed: string | undefined, latest: string | undefined): boolean {
    if (!installed || !latest) {
        return false;
    }
    return compareSemver(installed, latest) < 0;
}

/**
 * Whether the boot toast should surface this update given session dismissals.
 * Dismiss is scoped to a specific `latestVersion` so a newer release re-prompts.
 */
export function shouldShowAgentUpdateNotification(
    info: Pick<QaapAgentCliUpdateInfo, 'id' | 'latestVersion' | 'updateAvailable'>,
    dismissed: QaapAgentCliUpdateDismissMap | undefined,
): boolean {
    if (!info.updateAvailable || !info.latestVersion) {
        return false;
    }
    const dismissedVersion = dismissed?.[info.id];
    return dismissedVersion !== info.latestVersion;
}

/** Pick the highest-priority update that still passes {@link shouldShowAgentUpdateNotification}. */
export function pickNextAgentUpdateToShow(
    updates: readonly QaapAgentCliUpdateInfo[],
    dismissed: QaapAgentCliUpdateDismissMap | undefined,
): QaapAgentCliUpdateInfo | undefined {
    const eligible = updates.filter(info => shouldShowAgentUpdateNotification(info, dismissed));
    if (eligible.length === 0) {
        return undefined;
    }
    const priorityIndex = (id: string): number => {
        const idx = QAAP_AGENT_CLI_UPDATE_PRIORITY.indexOf(id);
        return idx >= 0 ? idx : QAAP_AGENT_CLI_UPDATE_PRIORITY.length + 1;
    };
    return [...eligible].sort((a, b) => {
        const byPriority = priorityIndex(a.id) - priorityIndex(b.id);
        if (byPriority !== 0) {
            return byPriority;
        }
        return a.id.localeCompare(b.id);
    })[0];
}

/** How many updates are still waiting to be shown (not dismissed for their latest version). */
export function countAgentUpdatesToShow(
    updates: readonly QaapAgentCliUpdateInfo[],
    dismissed: QaapAgentCliUpdateDismissMap | undefined,
): number {
    return updates.filter(info => shouldShowAgentUpdateNotification(info, dismissed)).length;
}

function defaultAgentCliUpdateStorage(): Storage | undefined {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
}

function collectDismissedVersions(source: Record<string, unknown>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(source)) {
        if (typeof value === 'string' && value.trim()) {
            out[key] = value.trim();
        }
    }
    return out;
}

/** Read the dismiss map and snooze timestamp; tolerates the legacy flat map and corrupt JSON. */
export function readAgentCliUpdateState(
    storage: Pick<Storage, 'getItem'> | undefined = defaultAgentCliUpdateStorage(),
): QaapAgentCliUpdateStoredState {
    if (!storage) {
        return { dismissed: {} };
    }
    try {
        const raw = storage.getItem(QAAP_AGENT_CLI_UPDATE_DISMISS_KEY);
        if (!raw) {
            return { dismissed: {} };
        }
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { dismissed: {} };
        }
        const record = parsed as Record<string, unknown>;
        const nested = record.dismissed;
        if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
            const snoozedUntil = typeof record.snoozedUntil === 'number' && Number.isFinite(record.snoozedUntil)
                ? record.snoozedUntil
                : undefined;
            const lastShownAt = typeof record.lastShownAt === 'number' && Number.isFinite(record.lastShownAt)
                ? record.lastShownAt
                : undefined;
            return {
                dismissed: collectDismissedVersions(nested as Record<string, unknown>),
                ...(snoozedUntil !== undefined ? { snoozedUntil } : {}),
                ...(lastShownAt !== undefined ? { lastShownAt } : {}),
            };
        }
        return { dismissed: collectDismissedVersions(record) };
    } catch {
        return { dismissed: {} };
    }
}

function writeAgentCliUpdateState(
    state: QaapAgentCliUpdateStoredState,
    storage: Pick<Storage, 'setItem'>,
): void {
    try {
        storage.setItem(QAAP_AGENT_CLI_UPDATE_DISMISS_KEY, JSON.stringify(state));
    } catch {
        /* localStorage may be unavailable (private mode / quota) — ignore */
    }
}

export function readAgentCliUpdateDismissMap(
    storage: Pick<Storage, 'getItem'> | undefined = defaultAgentCliUpdateStorage(),
): QaapAgentCliUpdateDismissMap {
    return readAgentCliUpdateState(storage).dismissed;
}

export function rememberAgentCliUpdateDismiss(
    agentId: string,
    latestVersion: string,
    storage: Pick<Storage, 'getItem' | 'setItem'> | undefined = defaultAgentCliUpdateStorage(),
): void {
    if (!storage || !agentId || !latestVersion) {
        return;
    }
    const current = readAgentCliUpdateState(storage);
    writeAgentCliUpdateState({
        dismissed: { ...current.dismissed, [agentId]: latestVersion },
        ...(current.snoozedUntil !== undefined ? { snoozedUntil: current.snoozedUntil } : {}),
        ...(current.lastShownAt !== undefined ? { lastShownAt: current.lastShownAt } : {}),
    }, storage);
}

/**
 * "Later": dismiss every pending update (its current latest version) and snooze the notice for
 * {@link QAAP_AGENT_CLI_UPDATE_SNOOZE_MS} from `now`.
 */
export function snoozeAgentCliUpdates(
    pending: readonly Pick<QaapAgentCliUpdateInfo, 'id' | 'latestVersion' | 'updateAvailable'>[],
    now: number,
    storage: Pick<Storage, 'getItem' | 'setItem'> | undefined = defaultAgentCliUpdateStorage(),
): void {
    if (!storage) {
        return;
    }
    const current = readAgentCliUpdateState(storage);
    const dismissed: Record<string, string> = { ...current.dismissed };
    for (const info of pending) {
        if (info.updateAvailable && info.id && info.latestVersion) {
            dismissed[info.id] = info.latestVersion;
        }
    }
    writeAgentCliUpdateState({
        dismissed,
        snoozedUntil: now + QAAP_AGENT_CLI_UPDATE_SNOOZE_MS,
        ...(current.lastShownAt !== undefined ? { lastShownAt: current.lastShownAt } : {}),
    }, storage);
}

/** Record that an automatic CLI update notice was shown at `now` (enforces the once-per-day cap). */
export function rememberAgentCliUpdateShown(
    now: number,
    storage: Pick<Storage, 'getItem' | 'setItem'> | undefined = defaultAgentCliUpdateStorage(),
): void {
    if (!storage || !Number.isFinite(now)) {
        return;
    }
    const current = readAgentCliUpdateState(storage);
    writeAgentCliUpdateState({
        dismissed: current.dismissed,
        ...(current.snoozedUntil !== undefined ? { snoozedUntil: current.snoozedUntil } : {}),
        lastShownAt: now,
    }, storage);
}

/**
 * True when no CLI update state has been stored yet: a clean profile's first launch. The notice waits
 * for a later launch so the first run's setup and install flow is never covered by it.
 */
export function isAgentCliUpdateFirstLaunch(
    storage: Pick<Storage, 'getItem'> | undefined = defaultAgentCliUpdateStorage(),
): boolean {
    if (!storage) {
        return false;
    }
    try {
        return storage.getItem(QAAP_AGENT_CLI_UPDATE_DISMISS_KEY) === null;
    } catch {
        return false;
    }
}

/**
 * Mark the first launch as seen by writing an empty state. Unlike {@link rememberAgentCliUpdateShown} it
 * does not start the 24-hour cooldown, so the next launch may show the notice.
 */
export function rememberAgentCliUpdateBaseline(
    storage: Pick<Storage, 'getItem' | 'setItem'> | undefined = defaultAgentCliUpdateStorage(),
): void {
    if (!storage) {
        return;
    }
    const current = readAgentCliUpdateState(storage);
    writeAgentCliUpdateState({
        dismissed: current.dismissed,
        ...(current.snoozedUntil !== undefined ? { snoozedUntil: current.snoozedUntil } : {}),
        ...(current.lastShownAt !== undefined ? { lastShownAt: current.lastShownAt } : {}),
    }, storage);
}

/** True while a "Later" snooze is in effect at `now`. */
export function isAgentCliUpdateSnoozed(
    now: number,
    storage: Pick<Storage, 'getItem'> | undefined = defaultAgentCliUpdateStorage(),
): boolean {
    const { snoozedUntil } = readAgentCliUpdateState(storage);
    return snoozedUntil !== undefined && now < snoozedUntil;
}

/** True when an automatic CLI update notice was already shown within the last 24 hours. */
export function isAgentCliUpdateInDailyCooldown(
    now: number,
    storage: Pick<Storage, 'getItem'> | undefined = defaultAgentCliUpdateStorage(),
): boolean {
    const { lastShownAt } = readAgentCliUpdateState(storage);
    return lastShownAt !== undefined && now >= lastShownAt && now - lastShownAt < QAAP_AGENT_CLI_UPDATE_DAILY_COOLDOWN_MS;
}

/** Fetch outdated agent CLIs from the backend (auth cookie required). */
export async function fetchAgentCliUpdates(
    fetchImpl: typeof fetch = fetch,
): Promise<QaapAgentCliUpdatesResponse> {
    const response = await fetchImpl(QAAP_AGENT_CLI_UPDATES_PATH, { credentials: 'include' });
    if (!response.ok) {
        throw new Error(`Agent CLI updates request failed (${response.status})`);
    }
    const body = await response.json() as Partial<QaapAgentCliUpdatesResponse>;
    const updates = Array.isArray(body.updates) ? body.updates.filter(isAgentCliUpdateInfo) : [];
    return { updates };
}

/** Ask the backend to install the latest package for one agent (best-effort). */
export async function requestAgentCliUpdate(
    agentId: string,
    fetchImpl: typeof fetch = fetch,
): Promise<QaapAgentCliUpdateResult> {
    const response = await fetchImpl(
        `${QAAP_AGENT_CLI_UPDATES_PATH}/${encodeURIComponent(agentId)}`,
        { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    );
    const body = await response.json().catch(() => ({})) as Partial<QaapAgentCliUpdateResult> & { error?: string };
    if (!response.ok) {
        return {
            ok: false,
            id: agentId,
            message: typeof body.error === 'string' ? body.error
                : typeof body.message === 'string' ? body.message
                    : `Update failed (${response.status})`,
        };
    }
    const result: QaapAgentCliUpdateResult = {
        ok: !!body.ok,
        id: typeof body.id === 'string' ? body.id : agentId,
        installedVersion: typeof body.installedVersion === 'string' ? body.installedVersion : undefined,
        message: typeof body.message === 'string' ? body.message : undefined,
    };
    if (result.ok) {
        // Drop cached browser model and harness catalogs so the picker queries the updated CLI immediately.
        invalidateAgentModelsCache(result.id);
        invalidateAgentTaskListAllCache();
    }
    return result;
}

function isAgentCliUpdateInfo(value: unknown): value is QaapAgentCliUpdateInfo {
    if (!value || typeof value !== 'object') {
        return false;
    }
    const row = value as Record<string, unknown>;
    return typeof row.id === 'string'
        && typeof row.label === 'string'
        && typeof row.bin === 'string'
        && typeof row.latestVersion === 'string'
        && typeof row.updateAvailable === 'boolean'
        && typeof row.updateSupported === 'boolean';
}

/**
 * The server's one-sentence failure reason, or `undefined` when the text looks like raw tool output
 * (an older server, a proxy error page, a thrown stack): the status chip then shows its generic text.
 */
export function presentableAgentCliUpdateFailure(message: string | undefined): string | undefined {
    const detail = message?.trim();
    if (!detail || detail.length > 240 || /[\r\n]|npm (?:error|ERR!|warn)|<\/?[a-z]|\bat \S+ \(/i.test(detail)) {
        return undefined;
    }
    return detail;
}
