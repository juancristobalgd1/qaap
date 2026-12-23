// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { isAgentOutOfQuota } from '@theia/qaap-shared-core/lib/common/qaap-agent-limit-reset';
import { selectFallbackHarnessForFailedTurn, type QaapFallbackHarnessChoice } from '@theia/qaap-shared-core/lib/common/qaap-harness-handoff-fallback';
import { awaitQaapComposerPreferencesHydration, hydrateQaapComposerPreferencesOnce } from '@theia/qaap-shared-core/lib/browser/qaap-composer-preferences-hydration';
import { nls } from '@theia/core/lib/common/nls';
import { Disposable } from '@theia/core/lib/common/disposable';
import { ChatAgent } from '@theia/ai-chat';
import { ChatAgentService } from '@theia/ai-chat/lib/common/chat-agent-service';
import {
    agentSupportsModelPicker,
    ensureConnectedSubscriptionAgentModel,
    ensureStoredAgentModel,
    fetchAgentModelsForAgent,
    filterQaapComposerAgents,
    isSameAgentModel,
    isSubscriptionDefaultAgent,
    isTheiaCoderAgent,
    pickDefaultAgentModel,
    readStoredAgent,
    readStoredAgentModel,
    reconcileStickyComposerAgent,
    isListedUnavailableAgent,
    type QaapReconcileAgentOptions,
    listQaapComposerPickerAgents,
    SHELL_AGENT_ID,
    THEIA_CODER_AGENT_ID,
    writeStoredAgent,
    type QaapAgentTaskAgentOption,
    type QaapAgentTaskListSnapshot,
    type QaapCreateAgentTaskQaiqModel,
    type QaapQaiqModelOption,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import { QAAP_DISABLED_HARNESSES_PREF, readDisabledHarnessIds } from '@theia/qaap-shared-core/lib/common/qaap-harness-preferences';
import { localizeHostedInstallCodingAgentLabel, readQaapHostedRuntime } from '@theia/qaap-shared-core/lib/common/qaap-hosted-agent-auth-policy';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { MobileProjectsService } from '@theia/qaap-shared-core/lib/browser/mobile-projects-service';
import type { MobileProjectsActiveTasks } from '@theia/qaap-shared-core/lib/browser/mobile-projects-active-tasks';
import type { ComposerAgentPickerChrome } from './mobile-projects-sticky-composer-sheets-ui';
import { renderAgentPickerLoadError, renderAgentPickerSkeleton } from '@theia/qaap-agents-ui/lib/browser/qaap-agent-picker-loading';
import { prewarmSendCatalog } from './qaap-paid-model-send-confirm';
import { readComposerAgentCatalogSession, writeComposerAgentCatalogSession } from './composer-agent-catalog-session-cache';

/** Minimum gap between agent catalog reloads for the same cwd when a catalog is already loaded. */
const MODEL_LABELS_STORAGE_KEY = 'qaap.composer.modelLabels';
/** Dispatched on window when a catalog label first arrives, so mounted pills repaint. */
export const QAAP_MODEL_LABELS_CHANGED_EVENT = 'qaap-model-labels-changed';
const LABEL_WARM_MIN_INTERVAL_MS = 10_000;

export const STICKY_CATALOG_REFRESH_MIN_INTERVAL_MS = 10_000;

export interface MobileProjectsStickyComposerAgentsHost {
    stickyComposerPinnedAgentId: string | undefined;
    stickyComposerAgentModel?: QaapCreateAgentTaskQaiqModel;
    stickyComposerBackendAgents: QaapAgentTaskAgentOption[];
    /** Transcript / Agents Hub shell composer catalog (populated when the home sticky composer is inactive). */
    transcriptComposerBackendAgents?: QaapAgentTaskAgentOption[];
    stickyComposerQaiqModels: QaapQaiqModelOption[];
    preparedCwdByProjectId: Map<string, string>;
    projectsService: MobileProjectsService;
    chatAgentService?: ChatAgentService;
    activeTasks?: MobileProjectsActiveTasks;
    readPreference?: (key: string) => unknown;
    stickyComposerRenderUi: import('./mobile-projects-sticky-composer-render-ui').MobileProjectsStickyComposerRenderUi;
    loadBackendAgentSnapshot(options?: { readonly forceRefresh?: boolean; readonly refreshAgent?: string }): Promise<QaapAgentTaskListSnapshot>;
    resolveConversationAgentLabel(agentId: string | undefined): string;
    projectRowsUi: import('@theia/qaap-transcript/lib/browser/qaap-transcript-host-contracts').TranscriptProjectLabelsApi;
}

export class MobileProjectsStickyComposerAgentsUi {
    /** Whether the first agent catalog refresh answered (successfully or not). */
    protected stickyComposerAgentCatalogSettled = false;

    /** Catalog labels (`Big Pickle`, `GPT-5.1`…) of every native/BYOK model list seen so far, by model id. */
    protected readonly modelLabelsById = new Map<string, string>();

    constructor(protected readonly host: MobileProjectsStickyComposerAgentsHost) {
        // Start early: by the time the first catalog answers, a fresh browser has the account's last pick.
        void hydrateQaapComposerPreferencesOnce();
    }

    /** Labels saved by an earlier session, so a reloaded pill shows the catalog name before any picker opens. */
    protected restoreModelLabels(): void {
        try {
            const raw = window.localStorage.getItem(MODEL_LABELS_STORAGE_KEY);
            const parsed: unknown = raw ? JSON.parse(raw) : undefined;
            if (parsed && typeof parsed === 'object') {
                for (const [modelId, label] of Object.entries(parsed)) {
                    if (typeof label === 'string' && label.trim()) {
                        this.modelLabelsById.set(modelId, label.trim());
                    }
                }
            }
        } catch {
            /* unreadable or blocked: the slug stays the fallback */
        }
    }

    /** Remember the labels of a freshly resolved model catalog so the toolbar chip can show them. */
    rememberModelLabels(models: readonly QaapQaiqModelOption[]): void {
        let changed = false;
        for (const model of models) {
            const label = model.label?.trim();
            if (label && this.modelLabelsById.get(model.modelId) !== label) {
                this.modelLabelsById.set(model.modelId, label);
                changed = true;
            }
        }
        if (changed) {
            try {
                window.localStorage.setItem(MODEL_LABELS_STORAGE_KEY, JSON.stringify(Object.fromEntries(this.modelLabelsById)));
            } catch {
                /* session-only */
            }
            try {
                window.dispatchEvent(new Event(QAAP_MODEL_LABELS_CHANGED_EVENT));
            } catch {
                /* no DOM event target here: mounted pills repaint on their next build */
            }
        }
    }

    protected readonly labelWarmAt = new Map<string, number>();

    /**
     * Loads the model catalog of a harness in the background, at most once per interval, so the pill
     * learns the catalog names even before the picker has been opened in this browser.
     */
    warmModelLabels(agentId: string): void {
        const now = Date.now();
        const last = this.labelWarmAt.get(agentId);
        if (last !== undefined && now - last < LABEL_WARM_MIN_INTERVAL_MS) {
            return;
        }
        this.labelWarmAt.set(agentId, now);
        void fetchAgentModelsForAgent(agentId).then(models => {
            this.rememberModelLabels(models);
        }, () => {
            this.labelWarmAt.delete(agentId);
        });
    }

    /** Live-catalog label for a model id, or undefined until a catalog containing it has loaded. */
    resolveModelLabel(modelId: string): string | undefined {
        if (this.modelLabelsById.size === 0) {
            this.restoreModelLabels();
        }
        return this.modelLabelsById.get(modelId)
            ?? this.host.stickyComposerQaiqModels.find(model => model.modelId === modelId)?.label?.trim();
    }

    /**
     * The local Theia Coder agent runs in the browser tab and stops when the mobile app is closed,
     * so it is not agentic. It is no longer offered or defaulted to in the mobile agent pickers —
     * only VPS-backed agents (QAIQ, Codex, …) are selectable.
     */
    getOfferableCoderAgent(): ChatAgent | undefined {
        return undefined;
    }

    resolveStickyComposerPinnedAgentId(project: MobileProjectEntry): string {
        const cwd = this.host.projectsService.getProjectCwd(project) ?? this.host.preparedCwdByProjectId.get(project.id);
        const stored = readStoredAgent(cwd);
        const current = this.host.stickyComposerPinnedAgentId ?? stored;
        // An empty selection is rendered as @shell while the hosted catalog warms. Keep that
        // fallback stable for submit as well; otherwise a catalog that arrives between render
        // and click can silently turn the visible Shell action into an unauthenticated cloud CLI.
        if (!current) {
            return SHELL_AGENT_ID;
        }
        // `@shell` is a real local harness, not merely a loading placeholder. Preserve an
        // explicit shell choice even after the VPS catalog arrives; otherwise the toolbar can
        // continue displaying @shell while submit silently falls through to the first detected
        // coding agent (usually Copilot), which makes an unconfigured provider look like a dead
        // submit button on a fresh mobile session.
        if (current?.trim().replace(/^@/, '').toLowerCase() === SHELL_AGENT_ID) {
            return SHELL_AGENT_ID;
        }
        // The catalog is passed whole: an explicit pick of a listed-but-unavailable harness is kept (Connect is offered).
        const resolved = this.reconcileStickyComposerPinnedAgent(
            current,
            this.host.stickyComposerBackendAgents,
            undefined,
            cwd,
            { keepUnavailableCurrent: true },
        );
        // The hosted composer advertises @shell while the tenant agent catalog is warming.
        // Keep that fallback actionable: an empty id makes submit wait for the catalog and
        // roll back after 20s even though the shell runner is already available.
        return resolved ?? SHELL_AGENT_ID;
    }
    /**
     * The agent the composer chip names, and therefore the agent a submit sends. The user's choice
     * (pinned in memory or stored for the project) wins as is: reconciling it against a catalog that
     * is still warming or lists it under another state made the chip say one agent while the submit
     * routed another. Without a usable choice it is the reconciled pinned agent.
     */
    resolveStickyComposerDisplayedAgentId(project: MobileProjectEntry): string {
        const cwd = this.host.projectsService.getProjectCwd(project) ?? this.host.preparedCwdByProjectId.get(project.id);
        const chosen = (this.host.stickyComposerPinnedAgentId ?? readStoredAgent(cwd))?.trim();
        if (chosen && chosen !== 'task' && !isTheiaCoderAgent(chosen)) {
            return chosen;
        }
        return this.resolveStickyComposerPinnedAgentId(project);
    }
    resolveStickyComposerAgentLabel(project?: MobileProjectEntry): string {
        const cwd = project
            ? this.host.projectsService.getProjectCwd(project) ?? this.host.preparedCwdByProjectId.get(project.id)
            : undefined;
        const chosen = this.host.stickyComposerPinnedAgentId ?? readStoredAgent(cwd);
        // Without a choice, submit falls back to @shell while the catalog warms, but painting that
        // fallback flashed "@shell" in the composer until the real default agent arrived.
        if (!chosen && project && !this.stickyComposerAgentCatalogSettled) {
            return nls.localize('qaap/mobileProjects/stickyComposerAgentPending', 'Agent');
        }
        const pinned = project ? this.resolveStickyComposerDisplayedAgentId(project) : chosen;
        if (isTheiaCoderAgent(pinned)) {
            return this.host.chatAgentService?.getAgent(THEIA_CODER_AGENT_ID)?.name ?? 'Coder';
        }
        const fromList = this.host.stickyComposerBackendAgents.find(
            a => a.id.toLowerCase() === pinned?.toLowerCase(),
        )?.label;
        if (fromList) {
            return fromList;
        }
        if (pinned) {
            return pinned.startsWith('@') ? pinned : `@${pinned}`;
        }
        if (this.filterSelectableComposerAgents(this.host.stickyComposerBackendAgents).length === 0) {
            return readQaapHostedRuntime()
                ? localizeHostedInstallCodingAgentLabel()
                : nls.localize('qaap/mobileProjects/installCodingAgent', 'Install a coding CLI');
        }
        return this.host.projectRowsUi.resolveConversationAgentLabel(undefined);
    }
    resolveStickyComposerAgentModel(
        agentId: string,
        project?: MobileProjectEntry,
        composerCwd?: string,
    ): QaapCreateAgentTaskQaiqModel | undefined {
        if (!agentSupportsModelPicker(agentId)) {
            return undefined;
        }
        const cwd = composerCwd ?? (project
            ? (this.host.projectsService.getProjectCwd(project) ?? this.host.preparedCwdByProjectId.get(project.id))
            : undefined);
        const stored = readStoredAgentModel(cwd, agentId);
        if (stored) {
            return stored;
        }
        return this.host.stickyComposerPinnedAgentId?.toLowerCase() === agentId.toLowerCase()
            ? this.host.stickyComposerAgentModel
            : undefined;
    }

    /**
     * Model-capable agents must always have a concrete model so the toolbar
     * never falls back to logo-only (user cannot tell which model will run).
     */
    async ensureStickyComposerAgentModel(
        agentId: string,
        cwd: string | undefined,
        preferredModels?: readonly QaapQaiqModelOption[],
        options?: { readonly connectedSubscription?: boolean },
    ): Promise<QaapCreateAgentTaskQaiqModel | undefined> {
        if (!agentSupportsModelPicker(agentId)) {
            return undefined;
        }
        // Warm the send catalog on mount and agent change, so the first send rarely waits on it.
        void prewarmSendCatalog(agentId);
        const existing = readStoredAgentModel(cwd, agentId);
        // A stored selection is kept only when the catalog lists it. Without a preferred catalog the live one
        // is fetched below, so a model the account can no longer run (e.g. Codex `gpt-5.6-sol` on a Free plan)
        // is replaced by ensureStoredAgentModel instead of being sent again.
        if (existing && (preferredModels ?? []).some(model => isSameAgentModel(existing, model))) {
            return existing;
        }
        let catalog = preferredModels ?? [];
        if (catalog.length === 0) {
            try {
                catalog = await fetchAgentModelsForAgent(agentId);
            } catch {
                catalog = [];
            }
        }
        if (catalog.length > 0) {
            this.rememberModelLabels(catalog);
        }
        const picked = cwd ? ensureStoredAgentModel(cwd, agentId, catalog) : pickDefaultAgentModel(catalog);
        if (picked) {
            return { provider: picked.provider, vendor: picked.vendor, modelId: picked.modelId };
        }
        // No free model: a signed-in subscription CLI (Codex, Claude Code) still defaults to its own model
        // instead of handing the composer to another harness.
        return options?.connectedSubscription
            ? ensureConnectedSubscriptionAgentModel(cwd, agentId, catalog)
            : undefined;
    }

    /**
     * The model of an agent the person just chose by name ("Use Codex", its row in the picker). A signed-in subscription
     * without a model picked yet runs its own default; asking for a model at the next send would undo the one tap.
     */
    ensureChosenAgentModel(agentId: string, cwd: string | undefined): Promise<QaapCreateAgentTaskQaiqModel | undefined> {
        return this.ensureStickyComposerAgentModel(agentId, cwd, undefined, { connectedSubscription: this.isAgentConnected(agentId) });
    }

    /**
     * Resolve the composer to an agent that has a concrete model. Keep the current agent when
     * possible, then fall back to the first model-capable harness in picker order. This prevents
     * the composer from showing a logo-only agent button when a different detected harness already
     * exposes a usable model catalog.
     */
    async ensureStickyComposerAgentSelection(
        currentAgentId: string | undefined,
        agents: readonly QaapAgentTaskAgentOption[],
        cwd: string | undefined,
        qaiqModels: readonly QaapQaiqModelOption[] = [],
    ): Promise<{ readonly agentId: string; readonly model: QaapCreateAgentTaskQaiqModel } | undefined> {
        const candidateIds = [
            currentAgentId,
            ...this.filterSelectableComposerAgents(agents).map(agent => agent.id),
        ];
        const seen = new Set<string>();
        const candidates: string[] = [];
        for (const candidate of candidateIds) {
            const agentId = candidate?.trim();
            if (!agentId) {
                continue;
            }
            const key = agentId.toLowerCase();
            if (seen.has(key) || !agentSupportsModelPicker(agentId)) {
                seen.add(key);
                continue;
            }
            seen.add(key);
            candidates.push(agentId);
        }
        // Candidates are asked one at a time, in picker order: the current harness first, and the next one only when
        // the one before has no usable model. Prefetching every catalog at once made each open fire one fetch per
        // harness, several of them slow on a cold tenant.
        const resolvedKey = currentAgentId?.trim().toLowerCase();
        for (const agentId of candidates) {
            const key = agentId.toLowerCase();
            // Only the resolved (current/default) harness may default to a subscription model; a fallback
            // candidate never pulls the composer onto another paid harness.
            const connectedSubscription = key === resolvedKey
                && isSubscriptionDefaultAgent(agentId)
                && agents.some(agent => agent.id.toLowerCase() === key && agent.connectionState === 'connected');
            const model = await this.ensureStickyComposerAgentModel(
                agentId,
                cwd,
                key === 'qaiq' ? qaiqModels : undefined,
                connectedSubscription ? { connectedSubscription } : undefined,
            );
            if (model) {
                return { agentId, model };
            }
        }
        return undefined;
    }

    reconcileStickyComposerPinnedAgent(
        current: string | undefined,
        agents: readonly QaapAgentTaskAgentOption[],
        defaultAgent: string | undefined,
        cwd: string | undefined,
        options?: QaapReconcileAgentOptions,
    ): string | undefined {
        return reconcileStickyComposerAgent(
            current,
            agents,
            defaultAgent,
            cwd,
            !!this.getOfferableCoderAgent(),
            options,
        );
    }
    filterSelectableComposerAgents(
        agents: readonly QaapAgentTaskAgentOption[],
    ): QaapAgentTaskAgentOption[] {
        return filterQaapComposerAgents(agents);
    }
    getComposerAgentPickerAgents(
        agents: readonly QaapAgentTaskAgentOption[],
    ): QaapAgentTaskAgentOption[] {
        return listQaapComposerPickerAgents(agents, this.getDisabledHarnessIds());
    }
    /** Harnesses switched off in Settings → Harness: kept out of every composer picker. */
    getDisabledHarnessIds(): string[] {
        return readDisabledHarnessIds(this.host.readPreference?.(QAAP_DISABLED_HARNESSES_PREF));
    }
    /** Last catalog request per cwd: re-renders inside the window reuse the loaded catalog. */
    protected lastStickyCatalogRefresh: { readonly cwd: string; readonly at: number } | undefined;

    async refreshStickyComposerAgents(
        project: MobileProjectEntry,
        options?: { readonly forceRefresh?: boolean; readonly refreshAgent?: string; readonly revalidate?: boolean },
    ): Promise<boolean> {
        this.host.activeTasks?.start();
        const cwd = this.host.projectsService.getProjectCwd(project) ?? this.host.preparedCwdByProjectId.get(project.id);
        // The composer re-renders on every transcript tick; without this each render hit
        // GET /agent-tasks/all. Skip only when the catalog is already loaded for this cwd.
        const cwdKey = cwd ?? '';
        const now = Date.now();
        if (!options?.forceRefresh && !options?.revalidate && this.host.stickyComposerBackendAgents.length > 0
            && this.lastStickyCatalogRefresh?.cwd === cwdKey
            && now - this.lastStickyCatalogRefresh.at < STICKY_CATALOG_REFRESH_MIN_INTERVAL_MS) {
            return true;
        }
        this.lastStickyCatalogRefresh = { cwd: cwdKey, at: now };
        try {
            const snapshot = await this.host.loadBackendAgentSnapshot(
                options ? { forceRefresh: options.forceRefresh, refreshAgent: options.refreshAgent } : undefined,
            );
            let pickerAgents = this.getComposerAgentPickerAgents(snapshot.agents);
            let filteredAgents = this.filterSelectableComposerAgents(pickerAgents);
            // The backend answer is authoritative once the live task stream has reported agents; the
            // 3 s wait only covers a page whose stream has not spoken yet.
            const streamHasAgents = (this.host.activeTasks?.getAgents() ?? []).length > 0;
            if (filteredAgents.length === 0 && !streamHasAgents) {
                await this.waitForSelectableActiveTaskAgents(3000);
                const liveAgents = this.filterSelectableComposerAgents(this.host.activeTasks?.getAgents() ?? []);
                if (liveAgents.length > 0) {
                    filteredAgents = liveAgents;
                    pickerAgents = this.getComposerAgentPickerAgents([...pickerAgents, ...liveAgents]);
                }
            }
            this.host.stickyComposerBackendAgents = pickerAgents;
            writeComposerAgentCatalogSession(pickerAgents);
            this.host.stickyComposerQaiqModels = snapshot.qaiqModels;
            // A browser with no stored pick reads the account's (bounded wait; a slow backend never blocks).
            await awaitQaapComposerPreferencesHydration();
            const resolved = this.reconcileStickyComposerPinnedAgent(
                this.host.stickyComposerPinnedAgentId ?? readStoredAgent(cwd),
                pickerAgents,
                snapshot.defaultAgent,
                cwd,
                { keepUnavailableCurrent: true },
            );
            // A kept unavailable pick is never traded for a harness with a model: it stays until Connect completes.
            const keptUnavailable = isListedUnavailableAgent(resolved, pickerAgents);
            const agentChanged = this.host.stickyComposerPinnedAgentId !== resolved;
            this.host.stickyComposerPinnedAgentId = resolved;
            const hadModel = resolved
                ? !!readStoredAgentModel(cwd, resolved)
                    || (this.host.stickyComposerPinnedAgentId === resolved && !!this.host.stickyComposerAgentModel)
                : false;
            const selection = keptUnavailable
                ? undefined
                : await this.ensureStickyComposerAgentSelection(
                    resolved,
                    filteredAgents,
                    cwd,
                    snapshot.qaiqModels,
                );
            // The model always belongs to the harness the chip shows.
            this.host.stickyComposerAgentModel = keptUnavailable && resolved
                ? readStoredAgentModel(cwd, resolved)
                : selection?.model;
            let modelAgentChanged = false;
            if (selection && selection.agentId !== resolved) {
                writeStoredAgent(cwd, selection.agentId);
                this.host.stickyComposerPinnedAgentId = selection.agentId;
                modelAgentChanged = true;
            }
            const effectiveAgentId = this.host.stickyComposerPinnedAgentId;
            const seededModel = !!effectiveAgentId && !hadModel && !!this.host.stickyComposerAgentModel;
            const firstSettle = this.settleStickyComposerAgentCatalog();
            if (agentChanged || modelAgentChanged || seededModel || firstSettle) {
                this.host.stickyComposerRenderUi.renderStickyComposer();
            }
            return true;
        } catch {
            await this.waitForSelectableActiveTaskAgents(1500);
            this.host.stickyComposerBackendAgents = this.getComposerAgentPickerAgents(this.host.activeTasks?.getAgents() ?? []);
            this.host.stickyComposerQaiqModels = [];
            if (this.settleStickyComposerAgentCatalog()) {
                this.host.stickyComposerRenderUi.renderStickyComposer();
            }
            return this.host.stickyComposerBackendAgents.length > 0;
        }
    }

    /** Marks the catalog as answered; true only the first time, so the pending label repaints once. */
    protected settleStickyComposerAgentCatalog(): boolean {
        if (this.stickyComposerAgentCatalogSettled) {
            return false;
        }
        this.stickyComposerAgentCatalogSettled = true;
        return true;
    }

    /**
     * Catalog that holds the backend's latest agent report. The home sticky composer writes to
     * `stickyComposerBackendAgents`, whereas the Agents Hub / transcript composer writes to
     * `transcriptComposerBackendAgents`. Checking both keeps readiness checks accurate on every surface.
     */
    protected resolveAgentStatusCatalog(): readonly QaapAgentTaskAgentOption[] {
        const hasBackendAnswer = (list: readonly QaapAgentTaskAgentOption[] | undefined): boolean =>
            !!list?.some(candidate =>
                candidate.available !== false
                || candidate.connectionState !== undefined
                || candidate.session !== undefined
            );
        if (hasBackendAnswer(this.host.stickyComposerBackendAgents)) {
            return this.host.stickyComposerBackendAgents;
        }
        if (hasBackendAnswer(this.host.transcriptComposerBackendAgents)) {
            return this.host.transcriptComposerBackendAgents!;
        }
        return this.host.stickyComposerBackendAgents.length > 0
            ? this.host.stickyComposerBackendAgents
            : (this.host.transcriptComposerBackendAgents ?? []);
    }

    /**
     * Returns whether the backend catalog confirmed one harness as signed in. The login dialog
     * polls this to finish, so only an affirmative auth probe counts: `unknown` (probe still
     * running or timed out) once closed the dialog and killed the CLI before the user could
     * paste the authorization code, leaving the harness disconnected.
     */
    isAgentConnected(agentId: string | undefined): boolean {
        const normalizedAgentId = agentId?.trim().toLowerCase();
        if (!normalizedAgentId) {
            return false;
        }
        const agent = this.resolveAgentStatusCatalog().find(
            candidate => candidate.id.trim().toLowerCase() === normalizedAgentId,
        );
        return agent?.available === true && agent.connectionState === 'connected';
    }

    /**
     * True when the catalog proves the backend answered and `agentId` is only a listed placeholder
     * (CLI not installed on this backend: `available: false`, no `session` and no `connectionState`).
     */
    isAgentNotInstalled(agentId: string | undefined): boolean {
        return isQaapAgentNotInstalledInCatalog(agentId, this.resolveAgentStatusCatalog());
    }

    /**
     * True only when the catalog says the harness is signed out and not runnable otherwise. `unknown` (probe pending) is not
     * flagged, so the chip never shows a false "Connect" while the auth probe is still running.
     */
    isAgentDisconnected(agentId: string | undefined): boolean {
        const normalizedAgentId = agentId?.trim().toLowerCase();
        if (!normalizedAgentId) {
            return false;
        }
        const catalog = this.resolveAgentStatusCatalog();
        const agent = catalog.find(
            candidate => candidate.id.trim().toLowerCase() === normalizedAgentId,
        );
        // `available: true` while signed out means the plan runs it hosted (Codex on Pro/Team): no cue.
        if (!agent) {
            return false;
        }
        const undetected = isQaapAgentNotInstalledInCatalog(agentId, catalog);
        return undetected || (agent.session === 'signed-out' && agent.available !== true);
    }

    /**
     * Whether a harness may still be signed in: everything except a catalog that reads it as signed out. Unlike
     * {@link isAgentConnected}, a probe that is still `unknown` (a fresh backend restart) counts as not signed out.
     */
    isAgentNotSignedOut(agentId: string | undefined): boolean {
        return !this.isAgentDisconnected(agentId);
    }

    showComposerAgentPickerLoading(chrome: ComposerAgentPickerChrome): void {
        renderAgentPickerSkeleton(chrome.list);
    }

    showComposerAgentPickerError(chrome: ComposerAgentPickerChrome, onRetry: () => void): void {
        renderAgentPickerLoadError(chrome.list, onRetry);
    }

    /**
     * The agent's plan is out of quota: until when, and a ready agent to use instead. `undefined` while it works.
     * Each composer refreshes only its own catalog, so a conversation reads its own: the other can predate the last turn.
     */
    resolveAgentQuotaPause(agentId: string | undefined, inConversation = false): { readonly until: number; readonly alternative?: QaapFallbackHarnessChoice } | undefined {
        const normalizedAgentId = agentId?.trim().toLowerCase();
        const conversationCatalog = inConversation ? this.host.transcriptComposerBackendAgents : undefined;
        const catalog = conversationCatalog?.length ? conversationCatalog : this.resolveAgentStatusCatalog();
        const agent = normalizedAgentId ? catalog.find(candidate => candidate.id.trim().toLowerCase() === normalizedAgentId) : undefined;
        if (!agent || agent.limitResetAt === undefined || !isAgentOutOfQuota(agent)) {
            return undefined;
        }
        const alternative = selectFallbackHarnessForFailedTurn({
            failedAgentId: agent.id, agents: catalog, disabledHarnessIds: new Set(this.getDisabledHarnessIds()),
        });
        return { until: agent.limitResetAt, ...(alternative ? { alternative } : {}) };
    }

    /** Catalog from the last successful sticky-composer refresh (empty until one completed). */
    getLoadedStickyComposerAgents(): readonly QaapAgentTaskAgentOption[] {
        return this.host.stickyComposerBackendAgents;
    }

    /**
     * Fill an agent picker. A previously loaded catalog is painted immediately and refreshed in the
     * background (only repainted when it changed and the user is still on the agent list); without
     * one the skeleton stays until the backend answers. Status probes on the backend can take
     * seconds, so the first paint must never wait for them when a catalog is already known.
     */
    loadComposerAgentPickerCatalog(
        chrome: ComposerAgentPickerChrome,
        options: {
            /** Last catalog this composer loaded; empty means nothing is known yet. */
            readonly cached: readonly QaapAgentTaskAgentOption[];
            readonly load: () => Promise<readonly QaapAgentTaskAgentOption[]>;
            readonly isCurrent: () => boolean;
            readonly render: (agents: readonly QaapAgentTaskAgentOption[]) => void;
            readonly onError: () => void;
        },
    ): void {
        // After a reload the in-memory catalogs are empty: the tab's last answer paints the picker while
        // the refresh runs. It is only a paint source; the load below still refreshes it.
        const remembered = options.cached.length > 0 ? options.cached : readComposerAgentCatalogSession();
        const cached = remembered.length > 0
            ? this.getComposerAgentPickerAgents(remembered)
            : undefined;
        if (cached) {
            options.render(cached);
        } else {
            this.showComposerAgentPickerLoading(chrome);
        }
        void options.load().then(agents => {
            if (!options.isCurrent()) {
                return;
            }
            if (cached && (chrome.header.classList.contains('theia-mod-drilldown')
                || composerAgentCatalogSignature(agents) === composerAgentCatalogSignature(cached))) {
                return;
            }
            options.render(agents);
        }).catch(() => {
            // A stale-but-painted catalog stays usable; only an empty picker needs the retry state.
            if (options.isCurrent() && !cached) {
                options.onError();
            }
        });
    }

    async ensureStickyComposerAgentsLoaded(
        project: MobileProjectEntry,
        options?: { force?: boolean },
    ): Promise<readonly QaapAgentTaskAgentOption[]> {
        if (options?.force || this.host.stickyComposerBackendAgents.length === 0) {
            // Opening the picker asks for the list again, but never with `refresh=1`: that re-detected every CLI and
            // re-probed all seven harnesses (a fork each from a large backend, ~0.45 s apiece on a 1-CPU tenant),
            // an 8 s event-loop stall per open on staging (CPU profile, 24 Nov 2026). Stale sign-in states are
            // re-probed by the backend on its own; the Connect dialog still forces the one harness it signed in.
            const loaded = await this.refreshStickyComposerAgents(project, { revalidate: !!options?.force });
            if (!loaded) {
                throw new Error('Agent catalog unavailable');
            }
        }
        return this.getComposerAgentPickerAgents(this.host.stickyComposerBackendAgents);
    }

    async waitForSelectableActiveTaskAgents(timeoutMs: number): Promise<void> {
        const activeTasks = this.host.activeTasks;
        if (!activeTasks) {
            return;
        }
        const hasSelectable = (): boolean =>
            this.filterSelectableComposerAgents(activeTasks.getAgents()).length > 0;
        if (hasSelectable()) {
            return;
        }
        await new Promise<void>(resolve => {
            let disposable: Disposable | undefined;
            const timer = window.setTimeout(() => {
                disposable?.dispose();
                resolve();
            }, timeoutMs);
            disposable = activeTasks.onDidChange(() => {
                if (hasSelectable()) {
                    window.clearTimeout(timer);
                    disposable?.dispose();
                    resolve();
                }
            });
        });
    }
}

/**
 * True when `agents` contains at least one backend-reported harness (so the catalog has answered, not
 * just client placeholders) and `agentId` is a listed placeholder whose CLI was not detected
 * (`available: false`, `session: undefined`, `connectionState: undefined`).
 */
export function isQaapAgentNotInstalledInCatalog(
    agentId: string | undefined,
    agents: readonly QaapAgentTaskAgentOption[] | undefined,
): boolean {
    const normalizedAgentId = agentId?.trim().toLowerCase();
    if (!normalizedAgentId || !agents?.length) {
        return false;
    }
    const agent = agents.find(candidate => candidate.id.trim().toLowerCase() === normalizedAgentId);
    if (!agent || agent.available !== false || agent.session !== undefined || agent.connectionState !== undefined) {
        return false;
    }
    return agents.some(candidate =>
        candidate.available !== false
        || candidate.connectionState !== undefined
        || candidate.session !== undefined
    );
}

/** Stable identity of what an agent picker row shows, used to skip no-op background repaints. */
/** What a picker shows of a catalog: a sign-in (or sign-out) changes it, so painted views must refresh. */
export function composerAgentCatalogSignature(agents: readonly QaapAgentTaskAgentOption[]): string {
    return JSON.stringify(agents.map(agent => [agent.id, agent.label, agent.available, agent.connectionState, agent.session, agent.accessState, agent.cliBin, agent.limitResetAt]));
}
