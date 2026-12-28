// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Shared HTTP + persistence helpers for background agent tasks.
 * Keep {@link QAAP_AGENT_TASK_API_PATH} in sync with `@theia/qaap-cloud-workspace`.
 */
import { queueQaapUserComposerPreferences } from './qaap-user-composer-preferences';
import type { QaapAgentEffortLevel } from './qaap-agent-effort';
import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import { isQaapWorkspaceContainerPath } from '@theia/qaap-adapters/lib/common/qaap-workspace-container-path';
import { fetchQaapGetWithTransientRetry } from '@theia/qaap-adapters/lib/common/qaap-transient-get';
import { takeQaapBootPrefetch } from './qaap-boot-prefetch';
import {
    QAAP_HARNESS_DEFINITIONS,
    isUiHiddenVpsAgent,
    resolveQaapBuiltinAgentMentionId,
} from './qaap-builtin-agents';
import { isQaapHarnessEnabled, readDisabledHarnessIds } from './qaap-harness-preferences';
import { isQaapHarnessInstanceId, resolveQaapHarnessBaseId } from './qaap-harness-launch-settings';
import { OPENCODE_FREE_MODEL_OPTIONS, OPENCODE_PAID_MODEL_OPTIONS } from './qaap-opencode-model-catalog';
import { resolveStoredAgentModelForSubmit } from './qaap-agent-model-selection';
import { getQaapDefaultAgentId } from './qaap-default-agent-id';
import { dedupeInFlight } from './qaap-in-flight-dedupe';
import { isQaapSessionAttestationAgent, QAAP_AGENT_SESSION_ATTEST_ROUTE } from './qaap-agent-session-attestation';
import { QAAP_HARNESS_SIGN_OUT_ROUTE, type QaapHarnessSignOutResult } from './qaap-harness-sign-out';

export {
    agentSupportsModelPicker,
    agentUsesNativeModelCatalog,
    agentUsesSettingsModelCatalog,
    ensureConnectedSubscriptionAgentModel,
    ensureStoredAgentModel,
    isSubscriptionDefaultAgent,
    isSameAgentModel,
    pickDefaultAgentModel,
    readStoredAgentModel,
    resolveAgentModelForSubmit,
    resolveStoredAgentModelForSubmit,
    writeStoredAgentModel,
} from './qaap-agent-model-selection';

export const QAAP_AGENT_TASK_API_PATH = '/qaap/api/agent-tasks';

export const SHELL_AGENT_ID = 'shell';
export const THEIA_CODER_AGENT_ID = 'Coder';
export const QAIQ_AGENT_ID = 'qaiq';
export const OPENCLAUDE_AGENT_ID = 'openclaude';
export const OPENCODE_AGENT_ID = 'opencode';
export const PI_AGENT_ID = 'pi';

/** @deprecated Kept for QAIQ-family protocol and transcript compatibility. */
export const LEGACY_OPENCLAUDE_AGENT_ID = OPENCLAUDE_AGENT_ID;

const QAAP_RETIRED_DEFAULT_AGENT_IDS = new Set([
    THEIA_CODER_AGENT_ID.toLowerCase(),
    'coder',
]);

/** Normalize a mention token (lowercase); does not validate availability. */
export function resolveQaapAgentMentionToken(token: string): string {
    return token.trim().toLowerCase();
}

/** Legacy global fallback for users that picked an agent before selections became cwd-scoped. */
export const SELECTED_AGENT_STORAGE_KEY = 'qaap.agentTasks.selectedAgent';
export const SELECTED_QAIQ_MODEL_STORAGE_KEY = 'qaap.agentTasks.selectedQaiqModel';

export type QaapAgentConnectionState = 'connected' | 'disconnected' | 'unknown' | 'not-required';

export interface QaapAgentTaskAgentOption {
    readonly id: string;
    readonly label: string;
    readonly available: boolean;
    /** Installation and authentication are separate: an installed CLI may still need Connect. */
    readonly connectionState?: QaapAgentConnectionState;
    /** How the owner can run the agent now (see the backend `resolveAgentAccess`); `none` offers a sign-in. */
    readonly accessState?: 'session' | 'none' | 'unknown';
    /** Sign-in state for the owner; `available` stays "can run now" (see the backend descriptor). */
    readonly session?: 'signed-in' | 'signed-out' | 'checking' | 'undetectable' | 'unknown';
    /** The Antigravity CLI the host resolved (`gemini`, `agy`, `antigravity`); only set for the Antigravity harness. */
    readonly cliBin?: string;
    /** The agent's plan is out of quota until this time (epoch ms), as its last failed turn said. */
    readonly limitResetAt?: number;
}

export interface QaapAgentTaskListSnapshot {
    readonly agents: QaapAgentTaskAgentOption[];
    readonly agentConfigured: boolean;
    readonly defaultAgent?: string;
    /** Backend startup preflight for the QAIQ executable. */
    readonly qaiqInstalled: boolean;
    readonly qaiqModels: QaapQaiqModelOption[];
}

export interface QaapQaiqModelOption {
    readonly provider: 'openai' | 'gemini' | 'ollama' | 'anthropic' | 'mistral';
    readonly vendor: string;
    readonly modelId: string;
    readonly label: string;
    /** Present for native catalogs when a model is visible but gated by the account plan. */
    readonly available?: boolean;
    /** Why a visible model cannot currently be selected, when it is unavailable. */
    readonly unavailableReason?: 'plan' | 'not-connected' | 'unknown' | 'checking';
    /** Free works without the harness session; Pro needs it. */
    readonly tier?: 'free' | 'pro';
}

/**
 * Stable OpenCode rows for the composer picker. OpenCode can fail to list models when
 * its user-data directory is read-only, so the picker must still have a useful catalog
 * instead of exposing the CLI diagnostic or rendering an empty submenu.
 */
export const OPENCODE_FALLBACK_MODELS: readonly QaapQaiqModelOption[] = OPENCODE_FREE_MODEL_OPTIONS;

/**
 * Keep Codex's native rows visible if a hosted API responds before its runner catalog is warm.
 * The backend returns the same rows, including plan availability, once its catalog is ready.
 * Mirrors `listStaticNativeAgentModels('codex')` in qaap-cloud-workspace (qaap-agent-native-model-catalog.ts):
 * this package cannot import that catalog, so keep the two in sync by hand (`codex debug models`, 2026-11).
 */
export const CODEX_FALLBACK_MODELS: readonly QaapQaiqModelOption[] = [
    { provider: 'openai', vendor: 'codex', modelId: 'gpt-6-luna', label: 'GPT-6-Luna' },
    { provider: 'openai', vendor: 'codex', modelId: 'gpt-5.6-terra', label: 'GPT-5.6-Terra' },
    { provider: 'openai', vendor: 'codex', modelId: 'gpt-5.6-luna', label: 'GPT-5.6-Luna' },
];

export function normalizeOpenCodeModelOptions(models: readonly QaapQaiqModelOption[]): QaapQaiqModelOption[] {
    const knownModels = new Map(OPENCODE_FALLBACK_MODELS.map(model => [model.modelId, model]));
    const validModels = models
        .filter(model => /^opencode\/[a-z0-9][a-z0-9._-]*$/i.test(model.modelId))
        .map(model => {
            const known = knownModels.get(model.modelId.toLowerCase());
            if (!known) {
                return { ...model, vendor: OPENCODE_AGENT_ID };
            }
            if (model.available === undefined) {
                return known;
            }
            return {
                ...known,
                available: model.available,
                ...(model.unavailableReason ? { unavailableReason: model.unavailableReason } : {}),
            };
        });
    if (validModels.length > 0) {
        return validModels;
    }
    // No backend answer: free models stay usable, paid ones stay visible and locked until a session is known.
    return [
        ...OPENCODE_FALLBACK_MODELS,
        ...OPENCODE_PAID_MODEL_OPTIONS.map(model => ({ ...model, available: false, unavailableReason: 'not-connected' as const })),
    ];
}

export interface QaapCreateAgentTaskQaiqModel {
    readonly provider: 'openai' | 'gemini' | 'ollama' | 'anthropic' | 'mistral';
    readonly vendor: string;
    readonly modelId: string;
}

export interface QaapAgentTaskCreated {
    readonly id: string;
    readonly cwd: string;
    readonly state: string;
    readonly agentId?: string;
    readonly title?: string;
    readonly command?: string;
    readonly createdAt?: number;
    readonly startedAt?: number;
    readonly queuePosition?: number;
    /** Failed task this one re-runs on a fallback model. */
    readonly fallbackFromTaskId?: string;
}

/** A task plus its captured stdout/stderr log — returned by `GET /qaap/api/agent-tasks/:id`. */
export interface QaapAgentTaskDetailDTO {
    readonly id: string;
    readonly cwd: string;
    readonly title?: string;
    readonly agentId?: string;
    readonly command?: string;
    readonly state: string;
    readonly createdAt?: number;
    readonly startedAt?: number;
    readonly queuePosition?: number;
    readonly exitCode?: number;
    readonly finishedAt?: number;
    readonly parentId?: string;
    /** Failed task this one re-runs on a fallback model. */
    readonly fallbackFromTaskId?: string;
    /** Set once a model-fallback retry replaced this task: follow it to the attempt whose outcome counts. */
    readonly modelFallbackTaskId?: string;
    readonly log: string;
    readonly workspaceSnapshot?: 'current' | 'changed' | 'unknown';
    /** Set when Stop could not signal the agent: the task is not stopped and its process may still run. */
    readonly stopFailure?: string;
}

/** True once a task has stopped and will not change state again. */
export function isAgentTaskFinished(state: string): boolean {
    return ['completed', 'completed_with_warnings', 'failed', 'cancelled', 'interrupted', 'blocked'].includes(state);
}

export type QaapCreateAgentTaskBody =
    | { readonly command: string; readonly cwd: string; readonly clientRequestId?: string }
    | {
        readonly prompt: string;
        readonly agent: string;
        readonly cwd: string;
        /** Reused by a client retry so a slow POST cannot start the same task twice. */
        readonly clientRequestId?: string;
        readonly agentModel?: QaapCreateAgentTaskQaiqModel;
        /** Reasoning effort for this task; the backend drops it when the harness/model does not take it. */
        readonly effort?: QaapAgentEffortLevel;
        /** @deprecated Use {@link agentModel}. */
        readonly qaiqModel?: QaapCreateAgentTaskQaiqModel;
        /** Resolved cross-project context, prepended to the agent prompt by the backend runner. */
        readonly contextPreamble?: string;
    };

export function scopedAgentStorageKey(cwd: string): string {
    return `${SELECTED_AGENT_STORAGE_KEY}.${hashString(cwd)}`;
}

export function migrateLegacyBackendAgentId(agentId: string | undefined): string | undefined {
    if (!agentId) {
        return undefined;
    }
    return agentId;
}

/** Map retired defaults (Coder, …) to `undefined` so the configured or first available harness applies. */
export function migrateQaapProductAgentId(agentId: string | undefined): string | undefined {
    const migrated = migrateLegacyBackendAgentId(agentId);
    if (!migrated) {
        return undefined;
    }
    if (isTheiaCoderAgent(migrated) || QAAP_RETIRED_DEFAULT_AGENT_IDS.has(migrated.trim().toLowerCase())) {
        return undefined;
    }
    return migrated;
}

export function readStoredAgent(cwd: string | undefined): string | undefined {
    try {
        const raw = cwd
            ? window.localStorage.getItem(scopedAgentStorageKey(cwd)) ?? window.localStorage.getItem(SELECTED_AGENT_STORAGE_KEY) ?? undefined
            : window.localStorage.getItem(SELECTED_AGENT_STORAGE_KEY) ?? undefined;
        return migrateQaapProductAgentId(raw ?? undefined);
    } catch {
        return undefined;
    }
}

export function writeStoredAgent(cwd: string | undefined, agentId: string): void {
    try {
        if (cwd) {
            window.localStorage.setItem(scopedAgentStorageKey(cwd), agentId);
        }
        window.localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, agentId);
    } catch {
        /* localStorage unavailable — selection is session-only */
    }
    // The account copy seeds a browser with no choice of its own (fresh profile, another device).
    queueQaapUserComposerPreferences({ agentId });
}

export function toQaapCreateAgentTaskQaiqModel(model: {
    readonly provider: QaapCreateAgentTaskQaiqModel['provider'];
    readonly vendor: string;
    readonly modelId: string;
}): QaapCreateAgentTaskQaiqModel {
    return {
        provider: model.provider,
        vendor: model.vendor,
        modelId: model.modelId,
    };
}

/** Options of {@link reconcileStickyComposerAgent}. */
export interface QaapReconcileAgentOptions {
    /**
     * Keep `current` when the catalog lists it as unavailable. Pass the picker catalog (placeholders of undetected
     * harnesses included), not the availability-filtered one, or the pick can never be found.
     */
    readonly keepUnavailableCurrent?: boolean;
}

/** True when the catalog lists `agentId` (UI-selectable) with `available: false`: not installed or not connected. */
export function isListedUnavailableAgent(
    agentId: string | undefined,
    agents: readonly QaapAgentTaskAgentOption[],
): boolean {
    const key = agentId?.trim().toLowerCase();
    if (!key) {
        return false;
    }
    return filterUiSelectableVpsAgents(agents).some(agent => agent.id.trim().toLowerCase() === key && agent.available === false);
}

/**
 * Pick a valid coding-agent id: honor the current choice, then per-cwd storage, then the configured
 * default, then the first available harness. Retired ids (`qaiq`, Coder) are never returned.
 * Returns undefined when no VPS coding CLI is installed — never invents Shell.
 */
export function reconcileSelectedAgent(
    current: string | undefined,
    agents: readonly QaapAgentTaskAgentOption[],
    defaultAgent: string | undefined,
    cwd: string | undefined,
): string | undefined {
    const selectable = filterUiSelectableVpsAgents(agents);
    const ids = new Set(selectable.map(agent => agent.id));
    const normalizedCurrent = migrateQaapProductAgentId(current);
    if (normalizedCurrent && ids.has(normalizedCurrent)) {
        return normalizedCurrent;
    }
    const stored = readStoredAgent(cwd);
    if (stored && ids.has(stored)) {
        return stored;
    }
    const configuredDefault = getQaapDefaultAgentId();
    if (!normalizedCurrent && !stored && configuredDefault && ids.has(configuredDefault)) {
        return configuredDefault;
    }
    const normalizedDefault = migrateQaapProductAgentId(defaultAgent);
    if (normalizedDefault && ids.has(normalizedDefault)) {
        return normalizedDefault;
    }
    if (configuredDefault && ids.has(configuredDefault)) {
        return configuredDefault;
    }
    const firstAvailable = [...selectable].sort(compareComposerAgentPickerOrder).find(agent => agent.available !== false);
    return firstAvailable?.id;
}

/**
 * Composer pickers list only the VPS-backed agents the server detected as installed
 * (CLI found on PATH or env-configured); undetected built-ins are not padded in.
 */
export function mergeComposerAgentPickerOptions(
    agents: readonly QaapAgentTaskAgentOption[],
): QaapAgentTaskAgentOption[] {
    const merged = new Map<string, QaapAgentTaskAgentOption>();
    for (const agent of filterUiSelectableVpsAgents(agents)) {
        if (agent.available === false) {
            continue;
        }
        merged.set(agent.id.toLowerCase(), agent);
    }
    return Array.from(merged.values()).sort(compareComposerAgentPickerOrder);
}

function compareComposerAgentPickerOrder(
    left: QaapAgentTaskAgentOption,
    right: QaapAgentTaskAgentOption,
): number {
    return left.label.localeCompare(right.label);
}

/** Merge HTTP `/all` and WebSocket snapshot agent lists (WebSocket may arrive after the first fetch). */
export function mergeAgentTaskAgentOptions(
    ...lists: readonly (readonly QaapAgentTaskAgentOption[])[]
): QaapAgentTaskAgentOption[] {
    const merged = new Map<string, QaapAgentTaskAgentOption>();
    for (const list of lists) {
        for (const agent of list) {
            if (!agent.id?.trim()) {
                continue;
            }
            const key = agent.id.toLowerCase();
            const existing = merged.get(key);
            if (!existing) {
                merged.set(key, agent);
            } else if (agent.available && !existing.available) {
                // The more available entry wins, but a definite sign-in state from the other list (the
                // backend snapshot) must survive a live-stream entry that only knows `unknown`.
                merged.set(key, {
                    ...agent,
                    connectionState: isDefiniteAgentConnectionState(agent.connectionState)
                        ? agent.connectionState
                        : existing.connectionState ?? agent.connectionState,
                    accessState: agent.accessState && agent.accessState !== 'unknown'
                        ? agent.accessState
                        : existing.accessState ?? agent.accessState,
                    // The session answer is what tells a signed-out harness (listed, models visible) from one
                    // that is not detected at all (placeholder without a session).
                    session: agent.session ?? existing.session,
                });
            }
        }
    }
    return Array.from(merged.values()).sort((left, right) => left.label.localeCompare(right.label));
}

function isDefiniteAgentConnectionState(state: QaapAgentConnectionState | undefined): boolean {
    return state !== undefined && state !== 'unknown';
}

/** Composer pickers expose VPS-backed agents (QAIQ, Codex, …) but hide shell and UI-hidden runners. */
export function filterQaapComposerAgents(
    agents: readonly QaapAgentTaskAgentOption[],
): QaapAgentTaskAgentOption[] {
    return mergeComposerAgentPickerOptions(agents);
}

/**
 * Sticky/transcript composer agent picker — honors the current/stored choice, then defaults to
 * {@link getQaapDefaultAgentId} when available. Returns undefined when no coding CLI is installed
 * (never invents Shell).
 */
export function reconcileStickyComposerAgent(
    current: string | undefined,
    agents: readonly QaapAgentTaskAgentOption[],
    defaultAgent: string | undefined,
    cwd: string | undefined,
    coderAgentAvailable = false,
    options?: QaapReconcileAgentOptions,
): string | undefined {
    const composerAgents = filterQaapComposerAgents(agents);
    const normalizedCurrent = migrateQaapProductAgentId(current);
    if (isTheiaCoderAgent(normalizedCurrent)) {
        return coderAgentAvailable
            ? THEIA_CODER_AGENT_ID
            : reconcileSelectedAgent(undefined, composerAgents, defaultAgent, cwd);
    }
    // `composerAgents` drops unavailable harnesses, so an explicit pick of a listed-but-unavailable one (CLI not
    // installed on this backend) would be replaced silently. With the option it stays: the composer offers Connect.
    if (options?.keepUnavailableCurrent && isListedUnavailableAgent(normalizedCurrent, agents)) {
        return normalizedCurrent;
    }
    return reconcileSelectedAgent(normalizedCurrent, composerAgents, defaultAgent, cwd);
}

export function isStickyComposerAgentSelected(
    agentId: string,
    selectedAgentId: string | undefined,
    cwd: string | undefined,
): boolean {
    const effective = migrateLegacyBackendAgentId(selectedAgentId)
        ?? migrateLegacyBackendAgentId(readStoredAgent(cwd));
    if (!effective) {
        return false;
    }
    if (isTheiaCoderAgent(agentId)) {
        return isTheiaCoderAgent(effective);
    }
    return effective === agentId;
}

export function buildCreateAgentTaskBody(draft: string, agent: string, cwd: string, contextPreamble?: string): QaapCreateAgentTaskBody {
    if (agent === SHELL_AGENT_ID) {
        return { command: draft, cwd };
    }
    const base = { prompt: draft, agent, cwd, ...(contextPreamble ? { contextPreamble } : {}) };
    const agentModel = resolveStoredAgentModelForSubmit(agent, cwd);
    return agentModel ? { ...base, agentModel, qaiqModel: agentModel } : base;
}

/** Agents offered in mobile/desktop pickers (excludes shell and UI-hidden VPS agents). */
export function filterUiSelectableVpsAgents(
    agents: readonly QaapAgentTaskAgentOption[],
): QaapAgentTaskAgentOption[] {
    return agents.filter(agent => agent.id !== SHELL_AGENT_ID && !isUiHiddenVpsAgent(agent.id));
}

/** Map UI / mention tokens to a built-in backend runner agent id, when recognized. */
export function normalizeBackendAgentId(agentId: string | undefined): string | undefined {
    const normalized = agentId?.trim().toLowerCase();
    if (!normalized) {
        return undefined;
    }
    const id = resolveQaapAgentMentionToken(normalized);
    const builtin = resolveQaapBuiltinAgentMentionId(id);
    if (builtin) {
        return builtin;
    }
    // A harness instance from Settings → Harness (`codex#2`) is a runner id of its own.
    if (isQaapHarnessInstanceId(id) && resolveQaapBuiltinAgentMentionId(resolveQaapHarnessBaseId(id))) {
        return id;
    }
    return id === SHELL_AGENT_ID ? SHELL_AGENT_ID : undefined;
}

export function isTheiaCoderAgent(agentId: string | undefined): boolean {
    return agentId?.trim().toLowerCase() === THEIA_CODER_AGENT_ID.toLowerCase();
}

export function isTheiaCoderMention(content: string): boolean {
    return /^@coder\b/i.test(content.trim());
}

/** Chat composer always routes to Coder — strip a leading VPS @mention from the draft. */
export function stripNonCoderAgentMention(content: string): string {
    const trimmed = content.trim();
    const mentioned = extractBackendAgentMention(trimmed);
    if (!mentioned || isTheiaCoderAgent(mentioned)) {
        return trimmed;
    }
    const escaped = mentioned.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return trimmed.replace(new RegExp(`^@${escaped}\\b\\s*`, 'i'), '').trim();
}

export function isQaiqAgent(agentId: string | undefined): boolean {
    const normalized = agentId?.trim().toLowerCase();
    return normalized === QAIQ_AGENT_ID || normalized === OPENCLAUDE_AGENT_ID;
}

/** OpenCode conversations use {@code --format json} NDJSON parsed into transcript segments. */
export function isOpencodeAgent(agentId: string | undefined): boolean {
    return agentId?.trim().toLowerCase() === 'opencode';
}

export function isClaudeCodeAgent(agentId: string | undefined): boolean {
    return agentId?.trim().toLowerCase() === 'claude';
}

export function isCodexAgent(agentId: string | undefined): boolean {
    return agentId?.trim().toLowerCase() === 'codex';
}

export function isPiAgent(agentId: string | undefined): boolean {
    return agentId?.trim().toLowerCase() === 'pi';
}

export function isAntigravityAgent(agentId: string | undefined): boolean {
    const normalized = agentId?.trim().toLowerCase();
    return normalized === 'antigravity' || normalized === 'gemini';
}

export function isCopilotAgent(agentId: string | undefined): boolean {
    return agentId?.trim().toLowerCase() === 'copilot';
}

export function isGrokAgent(agentId: string | undefined): boolean {
    return agentId?.trim().toLowerCase() === 'grok';
}

/** VPS agents whose stdout is parsed into thinking / tool / text transcript segments. */
export function usesStructuredAgentTranscript(agentId: string | undefined): boolean {
    return isQaiqAgent(agentId)
        || isOpencodeAgent(agentId)
        || isClaudeCodeAgent(agentId)
        || isCodexAgent(agentId)
        || isPiAgent(agentId)
        || isAntigravityAgent(agentId)
        || isCopilotAgent(agentId)
        || isGrokAgent(agentId);
}

/** CLI agents whose live stdout is mapped to native AG-UI events (structured NDJSON). */
export function usesAgUiCliTranscriptStream(agentId: string | undefined): boolean {
    return isQaiqAgent(agentId)
        || isClaudeCodeAgent(agentId)
        || isCodexAgent(agentId)
        || isOpencodeAgent(agentId)
        || isAntigravityAgent(agentId);
}

/**
 * Agent for a mobile/background submit: `@mention` in the draft wins, then the pinned chat agent.
 */
export function resolveExplicitAgentForSubmit(
    draft: string,
    options: { readonly pinnedChatAgentId?: string },
): string | undefined {
    const mentioned = extractBackendAgentMention(draft);
    if (mentioned) {
        return mentioned;
    }
    const pinned = options.pinnedChatAgentId?.trim();
    if (!pinned) {
        return undefined;
    }
    return migrateLegacyBackendAgentId(pinned) ?? pinned;
}

/**
 * Last recognized `@agent` mention in `text` (e.g. `@Codex` near the end of a message wins over
 * an older `@Claude` in the same string).
 */
export function extractBackendAgentMention(text: string): string | undefined {
    const regex = /@([a-z][\w-]*)/gi;
    let last: string | undefined;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
        const resolved = normalizeBackendAgentId(match[1]);
        if (resolved) {
            last = resolved;
        }
    }
    return last;
}

/**
 * Pick the agent for a new turn: `@mention` in this message beats the picker, then stored/default.
 * Returns undefined when no coding CLI is installed — never invents Shell. `@shell` / explicit
 * `agent: 'shell'` still resolve to Shell.
 */
export function resolveBackendAgentForTurn(
    userContent: string,
    agents: readonly QaapAgentTaskAgentOption[],
    options: {
        readonly explicitAgentId?: string;
        readonly storedAgentId?: string;
        readonly defaultAgentId?: string;
        readonly conversationAgentId?: string;
    },
): string | undefined {
    const ids = new Set(filterUiSelectableVpsAgents(agents).map(agent => agent.id));
    const mentioned = extractBackendAgentMention(userContent);
    if (mentioned) {
        return mentioned;
    }
    const explicit = resolveAgentOptionId(options.explicitAgentId, agents);
    if (explicit && (ids.has(explicit) || normalizeBackendAgentId(explicit))) {
        return explicit;
    }
    const fromConversation = resolveAgentOptionId(options.conversationAgentId, agents);
    if (fromConversation && (ids.has(fromConversation) || normalizeBackendAgentId(fromConversation))) {
        return fromConversation;
    }
    return reconcileSelectedAgent(
        migrateQaapProductAgentId(options.storedAgentId),
        agents,
        options.defaultAgentId,
        undefined,
    );
}

/** Accept built-ins by alias and custom server agents by exact id. */
export function resolveAgentOptionId(agentId: string | undefined, agents: readonly QaapAgentTaskAgentOption[]): string | undefined {
    const trimmed = agentId?.trim();
    if (!trimmed) {
        return undefined;
    }
    const exact = agents.find(agent => agent.id.toLowerCase() === trimmed.toLowerCase());
    if (exact) {
        return exact.id;
    }
    return normalizeBackendAgentId(trimmed) ?? migrateLegacyBackendAgentId(trimmed);
}

/** How long a fetched `GET /agent-tasks/all` snapshot is reused before the next call refetches it. */
export const AGENT_TASK_LIST_ALL_TTL_MS = 15_000;

let agentTaskListAllCache: { readonly at: number; readonly snapshot: QaapAgentTaskListSnapshot } | undefined;
/** Bumped by every invalidation so a request started before it never repopulates the cache. */
let agentTaskListAllGeneration = 0;
const agentTaskListAllInFlight = new Map<string, Promise<QaapAgentTaskListSnapshot>>();

/**
 * Drop the cached agent task list (and any request still in flight) so the next call refetches.
 * Call after a harness connects, signs in, or its settings change.
 */
export function invalidateAgentTaskListAllCache(): void {
    agentTaskListAllCache = undefined;
    agentTaskListAllGeneration++;
    agentTaskListAllInFlight.clear();
}

/**
 * Load the agent task list. Within {@link AGENT_TASK_LIST_ALL_TTL_MS} the cached snapshot is returned,
 * concurrent calls share one request, and `forceRefresh` bypasses the cache with a `refresh=1` request.
 * Failed requests are never cached.
 */
export async function fetchAgentTaskListAll(options?: {
    readonly forceRefresh?: boolean;
    /**
     * With `forceRefresh`: re-probe only this harness (the Connect dialog confirming its sign-in). Without it
     * the backend re-detects every CLI and re-runs every probe, which a 2.5 s poll turned into a probe storm.
     */
    readonly refreshAgent?: string;
}): Promise<QaapAgentTaskListSnapshot> {
    const forceRefresh = options?.forceRefresh === true;
    if (!forceRefresh && agentTaskListAllCache && Date.now() - agentTaskListAllCache.at < AGENT_TASK_LIST_ALL_TTL_MS) {
        return agentTaskListAllCache.snapshot;
    }
    const refreshAgent = forceRefresh ? options?.refreshAgent?.trim().toLowerCase() || undefined : undefined;
    const key = forceRefresh ? (refreshAgent ? `refresh:${refreshAgent}` : 'refresh') : 'cached';
    return dedupeInFlight(agentTaskListAllInFlight, key, () => requestAgentTaskListAll(forceRefresh, refreshAgent));
}

async function requestAgentTaskListAll(forceRefresh: boolean, refreshAgent?: string): Promise<QaapAgentTaskListSnapshot> {
    const generation = agentTaskListAllGeneration;
    const endpoint = forceRefresh
        ? `${QAAP_AGENT_TASK_API_PATH}/all?refresh=1${refreshAgent ? `&agent=${encodeURIComponent(refreshAgent)}` : ''}`
        : `${QAAP_AGENT_TASK_API_PATH}/all`;
    const response = (!forceRefresh ? await takeQaapBootPrefetch(endpoint, 20_000) : undefined)
        ?? await fetchQaapGetWithTransientRetry(endpoint, { credentials: 'include', cache: 'no-store' });
    if (!response.ok) {
        throw new Error(response.statusText);
    }
    const snapshot = parseAgentTaskListBody(await response.json());
    // An empty agent list is never cached: it is usually a backend still starting, and the next call must ask again.
    if (generation === agentTaskListAllGeneration && snapshot.agents.length > 0) {
        agentTaskListAllCache = { at: Date.now(), snapshot };
    }
    return snapshot;
}

export interface QaapAgentWarmResult {
    readonly cwd: string;
    readonly agentsReady: boolean;
    readonly projectInfoCached: boolean;
    readonly projectNameCached: boolean;
    readonly qaiqProbed: boolean;
}

export async function warmAgentRunner(cwd: string): Promise<QaapAgentWarmResult | undefined> {
    const trimmed = cwd.trim();
    // The container root (`/workspace`, `.../repos/users/{login}`, …) is "no project selected",
    // never a warmable cwd — warming it just spams the backend's ownership_denied security log
    // (the hosted IDE workspace IS the container, so this fired on every workspace open).
    if (!trimmed || isQaapWorkspaceContainerPath(trimmed)) {
        return undefined;
    }
    try {
        const response = await fetch(`${QAAP_AGENT_TASK_API_PATH}/warm`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cwd: trimmed }),
        });
        if (!response.ok) {
            return undefined;
        }
        return await response.json() as QaapAgentWarmResult;
    } catch {
        return undefined;
    }
}

/**
 * Tell the backend the sign-in dialog saw the CLI's success line for a harness without an auth probe
 * (Copilot, Grok), so its Pro models unlock for this session's owner. Resolves false for any other
 * harness (nothing is sent) or when the backend refused; never throws.
 */
export async function attestAgentSessionSignIn(agentId: string): Promise<boolean> {
    if (!isQaapSessionAttestationAgent(agentId)) {
        return false;
    }
    try {
        const response = await fetch(`${QAAP_AGENT_TASK_API_PATH}/${QAAP_AGENT_SESSION_ATTEST_ROUTE}`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ agentId: agentId.trim().toLowerCase() }),
        });
        return response.ok;
    } catch {
        return false;
    }
}

/**
 * Ask the backend to sign the current owner out of one built-in harness (running its CLI logout
 * or removing its allowlisted credential file/keys). Never deletes Settings API keys.
 */
export async function requestHarnessSignOut(harnessId: string): Promise<QaapHarnessSignOutResult> {
    const normalized = harnessId.trim().toLowerCase();
    const response = await fetch(`${QAAP_AGENT_TASK_API_PATH}/${QAAP_HARNESS_SIGN_OUT_ROUTE}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ harnessId: normalized }),
    });
    let body: Partial<QaapHarnessSignOutResult> & { error?: unknown } = {};
    try {
        body = await response.json() as Partial<QaapHarnessSignOutResult> & { error?: unknown };
    } catch {
        body = {};
    }
    if (!response.ok || body.ok !== true) {
        const message = typeof body.message === 'string' && body.message.trim()
            ? body.message.trim()
            : typeof body.error === 'string' && body.error.trim()
                ? body.error.trim()
                : `Sign out failed (${response.status})`;
        return {
            ok: false,
            harnessId: typeof body.harnessId === 'string' ? body.harnessId : normalized,
            connectionState: body.connectionState ?? 'unknown',
            reason: body.reason ?? 'failed',
            message,
        };
    }
    return {
        ok: true,
        harnessId: typeof body.harnessId === 'string' ? body.harnessId : normalized,
        connectionState: body.connectionState ?? 'disconnected',
    };
}

/** Upper bound for one agent model catalog request, so a hung probe rejects instead of leaving the picker loading. */
export const AGENT_MODELS_REQUEST_TIMEOUT_MS = 15000;

/** A `fresh` catalog request waits on the CLI listing server-side (up to 25 s): allow for it. */
export const AGENT_MODELS_FRESH_REQUEST_TIMEOUT_MS = 30000;

/** How long a successful model catalog per agent is reused before the next call refetches it. */
export const AGENT_MODELS_CACHE_TTL_MS = 60_000;

const agentModelsCache = new Map<string, { readonly at: number; readonly models: QaapQaiqModelOption[] }>();
const agentModelsInFlight = new Map<string, Promise<QaapQaiqModelOption[]>>();
/** Bumped by every invalidation so a request started before it never repopulates the cache. */
let agentModelsGeneration = 0;

/** Current invalidation generation of the agent model catalog cache, for downstream caches to stay coherent. */
export function getAgentModelsCacheGeneration(): number {
    return agentModelsGeneration;
}

/**
 * Drop the cached model catalog for one agent, or for every agent when no id is given.
 * Call after credentials, providers or harness settings change.
 */
export function invalidateAgentModelsCache(agentId?: string): void {
    agentModelsGeneration++;
    if (agentId === undefined) {
        agentModelsCache.clear();
        agentModelsInFlight.clear();
        return;
    }
    agentModelsCache.delete(agentId);
    agentModelsInFlight.delete(agentId);
}

/**
 * Load the model catalog of one agent. Successful results are reused for {@link AGENT_MODELS_CACHE_TTL_MS},
 * concurrent calls for the same agent share one request, and errors are never cached.
 */
export async function fetchAgentModelsForAgent(
    agentId: string,
    options?: {
        /**
         * Skip the cache and let the backend wait for the CLI's own listing (right after a sign-in or a newly
         * connected provider), so the new models are what gets cached.
         */
        readonly fresh?: boolean;
    },
): Promise<QaapQaiqModelOption[]> {
    // No harness chosen yet (an empty or blank id): there is no catalog to ask for, and the endpoint answers 400.
    if (!agentId?.trim()) {
        return [];
    }
    const fresh = options?.fresh === true;
    const cached = agentModelsCache.get(agentId);
    if (!fresh && cached && Date.now() - cached.at < AGENT_MODELS_CACHE_TTL_MS) {
        return cached.models;
    }
    return dedupeInFlight(agentModelsInFlight, fresh ? `${agentId}#fresh` : agentId, async () => {
        const generation = agentModelsGeneration;
        const { models, live } = await requestAgentModelsForAgent(agentId, fresh);
        // Empty catalogs and static fallbacks returned while a cold CLI probe is still running
        // (`live === false`) are not cached: the next call should pick up the live CLI models right away.
        if (generation === agentModelsGeneration && models.length > 0 && live) {
            agentModelsCache.set(agentId, { at: Date.now(), models });
        }
        return models;
    });
}

async function requestAgentModelsForAgent(agentId: string, fresh = false): Promise<{ readonly models: QaapQaiqModelOption[]; readonly live: boolean }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), fresh ? AGENT_MODELS_FRESH_REQUEST_TIMEOUT_MS : AGENT_MODELS_REQUEST_TIMEOUT_MS);
    let body: { models?: QaapQaiqModelOption[]; live?: boolean };
    try {
        const response = await fetch(
            `${QAAP_AGENT_TASK_API_PATH}/agent-models?agent=${encodeURIComponent(agentId)}${fresh ? '&fresh=1' : ''}`,
            { credentials: 'include', cache: 'no-store', signal: controller.signal },
        );
        if (!response.ok) {
            throw new Error(response.statusText);
        }
        body = await response.json() as { models?: QaapQaiqModelOption[]; live?: boolean };
    } finally {
        clearTimeout(timer);
    }
    const models = body.models ?? [];
    const live = body.live !== false;
    // Do not let a CLI diagnostic become a selectable model if an older backend or a
    // proxy still returns OpenCode stderr as line-oriented catalog data.
    if (agentId.trim().toLowerCase() === 'opencode') {
        return { models: normalizeOpenCodeModelOptions(models), live };
    }
    if (agentId.trim().toLowerCase() === 'codex' && models.length === 0) {
        return { models: [...CODEX_FALLBACK_MODELS], live: false };
    }
    return { models, live };
}

function parseAgentTaskListBody(body: {
    agents?: QaapAgentTaskAgentOption[];
    agentConfigured?: boolean;
    defaultAgent?: string;
    qaiqInstalled?: boolean;
    qaiqModels?: QaapQaiqModelOption[];
}): QaapAgentTaskListSnapshot {
    const agents = [...(body.agents ?? [])];
    return {
        agents,
        agentConfigured: body.agentConfigured === true,
        defaultAgent: body.defaultAgent,
        qaiqInstalled: body.qaiqInstalled === true,
        qaiqModels: body.qaiqModels ?? [],
    };
}

export async function createAgentTask(body: QaapCreateAgentTaskBody): Promise<QaapAgentTaskCreated> {
    const clientRequestId = body.clientRequestId?.trim() || createAgentTaskRequestId();
    const response = await fetch(QAAP_AGENT_TASK_API_PATH, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, clientRequestId }),
    });
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentTaskCreated>;
}

export async function fetchAgentTaskDetail(id: string, verifySnapshot = false): Promise<QaapAgentTaskDetailDTO> {
    const response = await fetch(`${QAAP_AGENT_TASK_API_PATH}/${encodeURIComponent(id)}${verifySnapshot ? '?verifySnapshot=1' : ''}`, { credentials: 'include' });
    if (!response.ok) {
        throw new Error(response.statusText);
    }
    return response.json() as Promise<QaapAgentTaskDetailDTO>;
}

export async function cancelAgentTask(id: string): Promise<void> {
    const response = await fetch(`${QAAP_AGENT_TASK_API_PATH}/${encodeURIComponent(id)}/cancel`, {
        method: 'POST',
        credentials: 'include',
    });
    if (!response.ok) {
        throw new Error(response.statusText);
    }
}

/**
 * Catalog for the Work Hub picker. Keep enabled harnesses that are not detected as well so the
 * composer can offer a connection action instead of silently hiding the runtime.
 */
export function listQaapComposerPickerAgents(
    agents: readonly QaapAgentTaskAgentOption[],
    disabledIds: readonly string[] = [],
): QaapAgentTaskAgentOption[] {
    const disabled = readDisabledHarnessIds(disabledIds);
    const merged = new Map<string, QaapAgentTaskAgentOption>();
    for (const agent of filterUiSelectableVpsAgents(agents)) {
        const id = agent.id.trim();
        if (!id || !isQaapHarnessEnabled(id, disabled)) {
            continue;
        }
        const key = id.toLowerCase();
        const existing = merged.get(key);
        if (!existing || agent.available && !existing.available) {
            merged.set(key, { ...agent, id });
        }
    }
    for (const definition of QAAP_HARNESS_DEFINITIONS) {
        // Hosted-restricted harnesses (Cursor on a cloud workspace) stay listed as unavailable:
        // their connect action explains the restriction instead of hiding the runtime silently.
        if (!isQaapHarnessEnabled(definition.id, disabled)) {
            continue;
        }
        if (!merged.has(definition.id)) {
            merged.set(definition.id, {
                id: definition.id,
                label: definition.label,
                available: false,
            });
        }
    }
    return Array.from(merged.values()).sort(compareComposerAgentPickerOrder);
}

/** Move a queued task up or down in its owner's durable queue. */
export async function reorderAgentTask(id: string, direction: 'up' | 'down'): Promise<QaapAgentTaskCreated> {
    const response = await fetch(`${QAAP_AGENT_TASK_API_PATH}/${encodeURIComponent(id)}/reorder`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ direction }),
    });
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentTaskCreated>;
}

/** Recreate a failed/interrupted standalone task from the server's durable request data. */
export async function retryAgentTask(id: string): Promise<QaapAgentTaskCreated> {
    const response = await fetch(`${QAAP_AGENT_TASK_API_PATH}/${encodeURIComponent(id)}/retry`, {
        method: 'POST',
        credentials: 'include',
    });
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentTaskCreated>;
}

/** Continue an interrupted task from the server's durable original request. */
export async function resumeAgentTask(id: string): Promise<QaapAgentTaskCreated> {
    const response = await fetch(`${QAAP_AGENT_TASK_API_PATH}/${encodeURIComponent(id)}/resume`, {
        method: 'POST',
        credentials: 'include',
    });
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentTaskCreated>;
}

function createAgentTaskRequestId(): string {
    const crypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (typeof crypto?.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return `qaap-task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function deleteAgentTasksForCwd(cwd: string): Promise<number> {
    const trimmed = cwd.trim();
    if (!trimmed || isQaapWorkspaceContainerPath(trimmed)) {
        return 0;
    }
    const response = await fetch(`${QAAP_AGENT_TASK_API_PATH}/project?cwd=${encodeURIComponent(trimmed)}`, {
        method: 'DELETE',
        credentials: 'include',
    });
    if (!response.ok) {
        throw new Error(response.statusText);
    }
    const body = await response.json() as { removed?: number };
    return typeof body.removed === 'number' ? body.removed : 0;
}

/** Deletes one of the caller's tasks; a running task is cancelled first by the server. */
export async function deleteAgentTask(id: string): Promise<void> {
    const response = await fetch(`${QAAP_AGENT_TASK_API_PATH}/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        credentials: 'include',
    });
    if (!response.ok) {
        throw new Error(response.statusText);
    }
}

export function hashString(value: string): string {
    let hash = 0;
    for (let i = 0; i < value.length; i++) {
        hash = ((hash << 5) - hash) + value.charCodeAt(i);
        hash |= 0;
    }
    return Math.abs(hash).toString(36);
}
