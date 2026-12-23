import { renderStickyComposerModelPicker } from './mobile-projects-sticky-composer-model-picker-ui';
import { matchesMobileNarrowViewport } from '@theia/core/lib/browser/shell/mobile-layout-state';
// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { resolveLiveStickyComposerAnchor } from '@theia/qaap-transcript/lib/browser/qaap-sticky-composer-popover';
import { ChatAgentService } from '@theia/ai-chat/lib/common/chat-agent-service';
import type {
    QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    isTheiaCoderAgent,
    agentUsesSettingsModelCatalog,
    migrateLegacyBackendAgentId,
    readStoredAgent,
    isListedUnavailableAgent,
    reconcileSelectedAgent,
    readStoredAgentModel,
    agentSupportsModelPicker,
    THEIA_CODER_AGENT_ID,
    writeStoredAgent,
    writeStoredAgentModel,
    type QaapAgentTaskAgentOption,
    type QaapCreateAgentTaskQaiqModel,
    type QaapQaiqModelOption,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import {
    reconcileComposerModeId,
    resolveStickyComposerModes,
    writeStoredComposerMode,
} from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-mode';
import {
    reconcileAgentApprovalPolicyId,
    writeStoredAgentApprovalPolicy,
    type QaapAgentApprovalPolicyId,
} from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-approval-policy';
import {
    reconcileAgentToolApprovalRules,
    writeStoredAgentToolApprovalRules,
    type QaapAgentToolApprovalRules,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-tool-approval-rules';
import { isAgentsHubIdleConversationSummary } from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { MobileProjectsActiveTasks } from '@theia/qaap-shared-core/lib/browser/mobile-projects-active-tasks';
import type { MobileProjectsService } from '@theia/qaap-shared-core/lib/browser/mobile-projects-service';
import type { MobileProjectsTranscriptStickyComposerUi } from './mobile-projects-transcript-sticky-composer-ui';
import type { MobileProjectsStickyComposerSheetsUi } from './mobile-projects-sticky-composer-sheets-ui';
import { writeComposerAgentCatalogSession } from './composer-agent-catalog-session-cache';
import { composerAgentCatalogSignature, STICKY_CATALOG_REFRESH_MIN_INTERVAL_MS } from './mobile-projects-sticky-composer-agents-ui';

export interface ComposerAgentPickerChrome {
    readonly sheet: HTMLElement;
    readonly header: HTMLElement;
    readonly title: HTMLElement;
    readonly backBtn: HTMLButtonElement;
    readonly list: HTMLElement;
}

/** Panel surface for transcript overlay composer sheets and agent resolution. */
export interface MobileProjectsTranscriptComposerHost {
    transcriptComposerAgentSheet: HTMLElement | undefined;
    transcriptComposerQaiqModelSheet: HTMLElement | undefined;
    transcriptComposerModeSheet: HTMLElement | undefined;
    transcriptComposerApprovalSheet: HTMLElement | undefined;
    stickyComposerWorkspaceSheet: HTMLElement | undefined;
    transcriptComposerPinnedAgentId: string | undefined;
    transcriptComposerAgentModel: QaapCreateAgentTaskQaiqModel | undefined;
    transcriptComposerModeId: string | undefined;
    transcriptComposerPrefsConvId: string | undefined;
    transcriptComposerApprovalPolicyId: QaapAgentApprovalPolicyId | undefined;
    transcriptComposerToolApprovalRules: QaapAgentToolApprovalRules | undefined;
    transcriptComposerBackendAgents: QaapAgentTaskAgentOption[];
    transcriptComposerQaiqModels: QaapQaiqModelOption[];
    transcriptComposerSummary: QaapAgentConversationSummaryDTO | undefined;
    transcriptOpenProject: MobileProjectEntry | undefined;
    transcriptComposerSendRefresh: (() => void) | undefined;
    preparedCwdByProjectId: ReadonlyMap<string, string>;
    projectsService: MobileProjectsService;
    chatAgentService?: ChatAgentService;
    activeTasks?: MobileProjectsActiveTasks;
    openAgentSignInTerminal?(agentId?: string, project?: MobileProjectEntry): void | Promise<void>;
    openPreferencesSheet?(query?: string): Promise<void>;
    transcriptStickyComposerUi: MobileProjectsTranscriptStickyComposerUi;
    stickyComposerSheetsUi: MobileProjectsStickyComposerSheetsUi;
    stickyComposerAgentsUi: import('./mobile-projects-sticky-composer-agents-ui').MobileProjectsStickyComposerAgentsUi;
    stickyComposerWorkspaceUi: import('./mobile-projects-sticky-composer-workspace-ui').MobileProjectsStickyComposerWorkspaceUi;

    loadBackendAgentSnapshot(options?: { readonly forceRefresh?: boolean; readonly refreshAgent?: string }): Promise<{
        agents: QaapAgentTaskAgentOption[];
        qaiqModels: QaapQaiqModelOption[];
        defaultAgent?: string;
    }>;
    resolveConversationAgentLabel(summary: QaapAgentConversationSummaryDTO | undefined): string;
    projectRowsUi: import('@theia/qaap-transcript/lib/browser/qaap-transcript-host-contracts').TranscriptProjectLabelsApi;
}

/**
 * Delays before each retry of an empty or failed composer agent catalog load. Three retries follow the first
 * attempt; once they are used up, the next composer mount starts a new series.
 */
export const COMPOSER_CATALOG_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000];

/** Per-cwd catalog load bookkeeping for {@link MobileProjectsTranscriptComposerUi.ensureComposerAgentCatalog}. */
interface ComposerCatalogLoadState {
    /** When the last load succeeded with a non-empty catalog; undefined after an empty or failed load. */
    okAt?: number;
    /** Retries already scheduled in the current series. */
    attempts: number;
    inFlight?: Promise<boolean>;
    timer?: ReturnType<typeof setTimeout>;
}

/** Transcript sticky-composer agent/mode/approval sheets and backend agent list refresh. */
export class MobileProjectsTranscriptComposerUi {
    /** Load bookkeeping per cwd (empty key when no cwd is known). */
    protected readonly composerCatalogLoads = new Map<string, ComposerCatalogLoadState>();

    /** Overridable by specs so the retry series does not wait for real seconds. */
    protected composerCatalogRetryDelaysMs: readonly number[] = COMPOSER_CATALOG_RETRY_DELAYS_MS;

    constructor(protected readonly host: MobileProjectsTranscriptComposerHost) { }

    /**
     * Idempotent catalog load for a composer mount. A non-empty catalog that loaded successfully is not
     * repeated inside {@link STICKY_CATALOG_REFRESH_MIN_INTERVAL_MS}. An empty or failed load is retried
     * with backoff (1 s, 2 s, 4 s), and while a retry is scheduled or in flight no second request starts.
     * Resolves true only when the catalog is non-empty.
     */
    async ensureComposerAgentCatalog(project: MobileProjectEntry): Promise<boolean> {
        const state = this.getComposerCatalogLoadState(this.resolveCatalogCwd(project) ?? '');
        const hasCatalog = this.host.transcriptComposerBackendAgents.length > 0;
        if (hasCatalog && state.okAt !== undefined && Date.now() - state.okAt < STICKY_CATALOG_REFRESH_MIN_INTERVAL_MS) {
            return true;
        }
        if (state.inFlight) {
            return state.inFlight;
        }
        if (state.timer !== undefined) {
            return hasCatalog;
        }
        return this.loadComposerAgentCatalog(project, state);
    }

    protected getComposerCatalogLoadState(key: string): ComposerCatalogLoadState {
        let state = this.composerCatalogLoads.get(key);
        if (!state) {
            state = { attempts: 0 };
            this.composerCatalogLoads.set(key, state);
        }
        return state;
    }

    protected loadComposerAgentCatalog(project: MobileProjectEntry, state: ComposerCatalogLoadState): Promise<boolean> {
        const load = this.refreshTranscriptComposerAgents(project)
            .then(loaded => loaded && this.host.transcriptComposerBackendAgents.length > 0, () => false)
            .then(ok => {
                state.inFlight = undefined;
                if (ok) {
                    state.okAt = Date.now();
                    state.attempts = 0;
                    return true;
                }
                state.okAt = undefined;
                this.scheduleComposerAgentCatalogRetry(project, state);
                return false;
            });
        state.inFlight = load;
        return load;
    }

    protected scheduleComposerAgentCatalogRetry(project: MobileProjectEntry, state: ComposerCatalogLoadState): void {
        const delay = this.composerCatalogRetryDelaysMs[state.attempts];
        if (delay === undefined) {
            // Retries used up: the next mount starts a new series.
            state.attempts = 0;
            return;
        }
        state.attempts++;
        state.timer = setTimeout(() => {
            state.timer = undefined;
            void this.loadComposerAgentCatalog(project, state);
        }, delay);
    }

    protected resolveCatalogCwd(project: MobileProjectEntry): string | undefined {
        return this.host.projectsService.getProjectCwd(project)
            ?? this.host.transcriptComposerSummary?.cwd
            ?? this.host.preparedCwdByProjectId.get(project.id);
    }

    async ensureTranscriptComposerAgentsLoaded(
        project: MobileProjectEntry,
        options?: { force?: boolean },
    ): Promise<readonly QaapAgentTaskAgentOption[]> {
        if (options?.force || this.host.transcriptComposerBackendAgents.length === 0) {
            // Same rule as the sticky composer: opening the picker never forces `refresh=1` (a re-probe of every harness).
            const loaded = await this.refreshTranscriptComposerAgents(project, { forceRefresh: false });
            if (!loaded) {
                throw new Error('Agent catalog unavailable');
            }
        }
        return this.host.stickyComposerAgentsUi.getComposerAgentPickerAgents(this.host.transcriptComposerBackendAgents);
    }

    resolveTranscriptComposerPinnedAgentId(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
    ): string {
        const cwd = this.host.projectsService.getProjectCwd(project) ?? summary.cwd;
        if (summary.source === 'theia-chat') {
            return this.resolveDefaultTranscriptComposerAgentId(cwd);
        }
        if (this.host.transcriptComposerPinnedAgentId) {
            const explicit = this.host.transcriptComposerPinnedAgentId;
            if (explicit !== 'task' && !isTheiaCoderAgent(explicit)) {
                return agentUsesSettingsModelCatalog(explicit) ? this.resolveDefaultTranscriptComposerAgentId(cwd) : explicit;
            }
        }
        const summaryAgent = isAgentsHubIdleConversationSummary(summary)
            ? undefined
            : migrateLegacyBackendAgentId(summary.agentId);
        const pinned = this.host.transcriptComposerPinnedAgentId
            ?? summaryAgent
            ?? readStoredAgent(cwd);
        if (pinned && pinned !== 'task' && !isTheiaCoderAgent(pinned)) {
            return agentUsesSettingsModelCatalog(pinned) ? this.resolveDefaultTranscriptComposerAgentId(cwd) : pinned;
        }
        return this.host.stickyComposerAgentsUi.filterSelectableComposerAgents(
            this.host.transcriptComposerBackendAgents,
        )[0]?.id ?? '';
    }

    /** The configured default harness, else the first available one (never a retired runner). */
    protected resolveDefaultTranscriptComposerAgentId(cwd: string | undefined): string {
        return reconcileSelectedAgent(undefined, this.host.transcriptComposerBackendAgents, undefined, cwd) ?? '';
    }

    /**
     * Label for the composer agent chip. `agentId` is the id the chip and submit resolved
     * (`resolveTranscriptComposerPinnedAgentId`), so the label never names another agent.
     */
    resolveTranscriptComposerAgentLabel(agentId: string): string {
        const pinned = this.host.transcriptComposerPinnedAgentId;
        if (isTheiaCoderAgent(pinned)) {
            return this.host.chatAgentService?.getAgent(THEIA_CODER_AGENT_ID)?.name ?? 'Coder';
        }
        const fromList = this.host.transcriptComposerBackendAgents.find(a => a.id === pinned)?.label;
        if (fromList) {
            return fromList;
        }
        const summary = this.host.transcriptComposerSummary;
        if (summary && !isAgentsHubIdleConversationSummary(summary)) {
            return this.host.projectRowsUi.resolveConversationAgentLabel(summary);
        }
        // The idle Work Hub summary has no agent: the conversation label fell back to @shell on
        // first load (aria-label "Agent: @shell" next to another agent's model) until the
        // default agent arrived. Name the resolved agent, or nothing while none is resolved.
        const resolved = agentId.trim();
        if (!resolved) {
            return nls.localize('qaap/mobileProjects/stickyComposerAgentPending', 'Agent');
        }
        return this.host.transcriptComposerBackendAgents.find(a => a.id === resolved)?.label
            ?? this.host.activeTasks?.getAgents().find(a => a.id === resolved)?.label
            ?? (resolved.startsWith('@') ? resolved : `@${resolved}`);
    }

    resolveTranscriptComposerAgentModel(
        agentId: string,
        cwd: string | undefined,
    ): QaapCreateAgentTaskQaiqModel | undefined {
        if (!agentSupportsModelPicker(agentId)) {
            return undefined;
        }
        const summary = this.host.transcriptComposerSummary;
        const summaryId = summary?.id;
        if (summaryId && this.host.transcriptComposerPrefsConvId === summaryId) {
            const fromMemory = this.host.transcriptComposerAgentModel;
            if (fromMemory?.modelId) {
                return fromMemory;
            }
        }
        if (summary && !isAgentsHubIdleConversationSummary(summary) && summary.source !== 'theia-chat') {
            const summaryAgent = migrateLegacyBackendAgentId(summary.agentId) ?? summary.agentId;
            const summaryModel = summary.agentModel ?? summary.qaiqModel;
            if (summaryAgent?.toLowerCase() === agentId.toLowerCase() && summaryModel?.modelId) {
                return summaryModel;
            }
        }
        return readStoredAgentModel(cwd, agentId);
    }

    async refreshTranscriptComposerAgents(project: MobileProjectEntry, options?: { readonly forceRefresh?: boolean; readonly refreshAgent?: string }): Promise<boolean> {
        this.host.activeTasks?.start();
        const cwd = this.resolveCatalogCwd(project);
        const openConvIdAtStart = this.host.transcriptComposerSummary?.id;
        try {
            const snapshot = await this.host.loadBackendAgentSnapshot(options);
            let pickerAgents = this.host.stickyComposerAgentsUi.getComposerAgentPickerAgents(snapshot.agents);
            let filteredAgents = this.host.stickyComposerAgentsUi.filterSelectableComposerAgents(pickerAgents);
            // Same rule as the sticky composer: the 3 s wait only covers a page whose live stream has not reported agents yet.
            const streamHasAgents = (this.host.activeTasks?.getAgents() ?? []).length > 0;
            if (filteredAgents.length === 0 && !streamHasAgents) {
                await this.host.stickyComposerAgentsUi.waitForSelectableActiveTaskAgents(3000);
                const liveAgents = this.host.stickyComposerAgentsUi.filterSelectableComposerAgents(
                    this.host.activeTasks?.getAgents() ?? [],
                );
                if (liveAgents.length > 0) {
                    filteredAgents = liveAgents;
                    pickerAgents = this.host.stickyComposerAgentsUi.getComposerAgentPickerAgents([
                        ...pickerAgents,
                        ...liveAgents,
                    ]);
                }
            }
            // The chip's sign-in cue is built with the column: a sign-in alone must remount it too.
            const catalogChanged = composerAgentCatalogSignature(this.host.transcriptComposerBackendAgents)
                !== composerAgentCatalogSignature(pickerAgents);
            this.host.transcriptComposerBackendAgents = pickerAgents;
            writeComposerAgentCatalogSession(pickerAgents);
            this.host.transcriptComposerQaiqModels = snapshot.qaiqModels;
            // If the user switched to another conversation while the catalog was loading, never
            // apply pre-switch agent/model defaults onto the new conversation.
            const currentSummary = this.host.transcriptComposerSummary;
            if (currentSummary?.id !== openConvIdAtStart) {
                if (catalogChanged) {
                    this.host.transcriptStickyComposerUi.remountTranscriptStickyComposer();
                }
                return true;
            }
            const isRealConversation = !!currentSummary
                && !isAgentsHubIdleConversationSummary(currentSummary)
                && currentSummary.source !== 'theia-chat';
            const summaryAgentId = isRealConversation
                ? (migrateLegacyBackendAgentId(currentSummary.agentId) ?? currentSummary.agentId)
                : undefined;
            const preferredCurrent = isRealConversation
                ? (this.host.transcriptComposerPrefsConvId === currentSummary.id
                    ? (this.host.transcriptComposerPinnedAgentId ?? summaryAgentId)
                    : (summaryAgentId ?? this.host.transcriptComposerPinnedAgentId))
                : (this.host.transcriptComposerPinnedAgentId ?? readStoredAgent(cwd));
            const resolved = this.host.stickyComposerAgentsUi.reconcileStickyComposerPinnedAgent(
                preferredCurrent,
                pickerAgents,
                snapshot.defaultAgent,
                cwd,
                { keepUnavailableCurrent: true },
            );
            const modelBefore = resolved ? this.resolveTranscriptComposerAgentModel(resolved, cwd) : undefined;
            let selection: { readonly agentId: string; readonly model?: QaapCreateAgentTaskQaiqModel } | undefined;
            if (isRealConversation) {
                // On an existing conversation, keep its harness and model; never silently hand it
                // off to another harness (e.g. OpenCode) while a model catalog warms or fails.
                if (modelBefore?.modelId) {
                    selection = resolved ? { agentId: resolved, model: modelBefore } : undefined;
                } else if (resolved && !isListedUnavailableAgent(resolved, pickerAgents)) {
                    const model = await this.host.stickyComposerAgentsUi.ensureStickyComposerAgentModel?.(
                        resolved,
                        cwd,
                        resolved.toLowerCase() === 'qaiq' ? snapshot.qaiqModels : undefined,
                    );
                    selection = { agentId: resolved, ...(model ? { model } : {}) };
                }
            } else if (!isListedUnavailableAgent(resolved, pickerAgents)) {
                // An explicit pick of a listed-but-unavailable harness stays (Connect is offered); no other harness replaces it.
                selection = await this.host.stickyComposerAgentsUi.ensureStickyComposerAgentSelection(
                    resolved,
                    filteredAgents,
                    cwd,
                    snapshot.qaiqModels,
                );
            }
            // Re-check after async model resolution: a conversation switch or explicit prefs
            // hydration that completed while we awaited must not be clobbered by stale results.
            if (this.host.transcriptComposerSummary?.id !== currentSummary?.id) {
                if (catalogChanged) {
                    this.host.transcriptStickyComposerUi.remountTranscriptStickyComposer();
                }
                return true;
            }
            if (isRealConversation
                && this.host.transcriptComposerPrefsConvId === currentSummary.id
                && this.host.transcriptComposerPinnedAgentId
                && this.host.transcriptComposerPinnedAgentId !== (selection?.agentId ?? resolved)) {
                if (catalogChanged) {
                    this.host.transcriptStickyComposerUi.remountTranscriptStickyComposer();
                }
                return true;
            }
            const effectiveResolved = selection?.agentId ?? resolved;
            const agentChanged = this.host.transcriptComposerPinnedAgentId !== effectiveResolved;
            const modelAfter = selection?.model
                ?? (effectiveResolved ? this.resolveTranscriptComposerAgentModel(effectiveResolved, cwd) : undefined);
            if (!isRealConversation && selection && selection.agentId !== resolved && cwd) {
                writeStoredAgent(cwd, selection.agentId);
            }
            if (agentChanged || catalogChanged || modelBefore?.modelId !== modelAfter?.modelId) {
                this.host.transcriptComposerPinnedAgentId = effectiveResolved;
                this.host.transcriptComposerAgentModel = modelAfter;
                this.host.transcriptStickyComposerUi.remountTranscriptStickyComposer();
            }
            return true;
        } catch {
            await this.host.stickyComposerAgentsUi.waitForSelectableActiveTaskAgents(1500);
            this.host.transcriptComposerBackendAgents = this.host.stickyComposerAgentsUi.getComposerAgentPickerAgents(
                this.host.activeTasks?.getAgents() ?? [],
            );
            this.host.transcriptComposerQaiqModels = [];
            return this.host.transcriptComposerBackendAgents.length > 0;
        }
    }

    openTranscriptComposerApprovalPolicySheet(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        agentId: string,
        agentLabel: string,
        anchor?: HTMLElement,
    ): void {
        const cwd = this.host.projectsService.getProjectCwd(project) ?? summary.cwd;
        this.host.stickyComposerSheetsUi.openApprovalPolicySheet({
            agentId,
            agentLabel,
            cwd,
            anchor,
            transcriptOverlay: true,
            selectedId: reconcileAgentApprovalPolicyId(this.host.transcriptComposerApprovalPolicyId, cwd),
            isOpen: () => this.host.transcriptComposerApprovalSheet !== undefined,
            onSelect: policyId => {
                this.host.transcriptComposerApprovalPolicyId = policyId;
                this.host.transcriptComposerToolApprovalRules = reconcileAgentToolApprovalRules(
                    policyId,
                    cwd,
                    this.host.transcriptComposerToolApprovalRules,
                );
                if (cwd) {
                    writeStoredAgentApprovalPolicy(cwd, policyId);
                    writeStoredAgentToolApprovalRules(cwd, this.host.transcriptComposerToolApprovalRules);
                }
                this.host.transcriptStickyComposerUi.schedulePersistTranscriptComposerPrefs(project, summary);
                this.closeAllComposerSheets();
                this.host.transcriptStickyComposerUi.remountTranscriptStickyComposer();
            },
            onClose: () => this.closeAllComposerSheets(),
            assignSheet: sheet => { this.host.transcriptComposerApprovalSheet = sheet; },
        });
    }

    /** Makes `agentId` the agent of the conversation composer, as a tap on its row in the picker does. */
    async chooseTranscriptComposerAgent(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        agentId: string,
        model?: QaapQaiqModelOption,
    ): Promise<void> {
        const cwd = this.host.projectsService.getProjectCwd(project) ?? summary.cwd;
        this.host.transcriptComposerPinnedAgentId = agentId;
        this.host.transcriptComposerPrefsConvId = summary.id;
        // Close before any model probe: a row tap must not leave the sheet open while the catalog loads.
        this.closeAllComposerSheets();
        let resolvedModel: QaapCreateAgentTaskQaiqModel | undefined = model
            ? { provider: model.provider, vendor: model.vendor, modelId: model.modelId }
            : undefined;
        writeStoredAgent(cwd, agentId);
        if (cwd) {
            if (model) {
                writeStoredAgentModel(cwd, agentId, model);
            } else {
                resolvedModel = await this.host.stickyComposerAgentsUi.ensureStickyComposerAgentModel(agentId, cwd);
            }
        }
        this.host.transcriptComposerAgentModel = resolvedModel;
        const modes = resolveStickyComposerModes(agentId, this.host.chatAgentService);
        this.host.transcriptComposerModeId = reconcileComposerModeId(undefined, modes, cwd);
        if (cwd && this.host.transcriptComposerModeId) {
            writeStoredComposerMode(cwd, this.host.transcriptComposerModeId);
        }
        this.host.transcriptStickyComposerUi.schedulePersistTranscriptComposerPrefs(project, summary);
        this.host.transcriptStickyComposerUi.remountTranscriptStickyComposer();
    }

    openTranscriptComposerAgentSheet(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        openerAnchor?: HTMLElement,
        options?: { readonly onSelectionApplied?: () => void },
    ): void {
        if (summary.source === 'theia-chat') {
            return;
        }
        // Openers without a pill at hand still open the popover over the visible composer, never a bottom sheet.
        const anchor = resolveLiveStickyComposerAnchor(openerAnchor) ?? openerAnchor;
        const usePopover = this.host.stickyComposerSheetsUi.shouldUseAgentPickerPopover(anchor);
        if (usePopover
            && this.host.stickyComposerSheetsUi.isAgentPickerPopoverAnchoredTo(anchor)
            && this.host.transcriptComposerAgentSheet) {
            this.closeAllComposerSheets();
            return;
        }
        this.closeAllComposerSheets();
        const cwd = this.host.projectsService.getProjectCwd(project) ?? summary.cwd;
        const onClose = (): void => { this.closeAllComposerSheets(); };
        const chrome = this.host.stickyComposerSheetsUi.createComposerAgentPickerChrome({
            closeTitle: nls.localize('qaap/mobileProjects/closeTranscript', 'Close'),
            onClose,
            anchor,
            transcriptOverlay: true,
        });
        document.body.append(chrome.sheet);
        this.host.transcriptComposerAgentSheet = chrome.sheet;
        if (this.host.stickyComposerSheetsUi.shouldUseAgentPickerPopover(anchor)) {
            this.host.stickyComposerSheetsUi.assignAgentPickerPopover(anchor, chrome.popoverCleanup);
            this.host.stickyComposerSheetsUi.syncAgentPickerPopoverPosition(chrome.sheet);
        }
        const selectAgent = (agentId: string, model?: QaapQaiqModelOption): void => {
            void this.chooseTranscriptComposerAgent(project, summary, agentId, model).then(() => options?.onSelectionApplied?.());
        };
        const loadAgentCatalog = (): void => {
            this.host.stickyComposerSheetsUi.syncAgentPickerPopoverPosition(chrome.sheet);
            this.host.stickyComposerAgentsUi.loadComposerAgentPickerCatalog(chrome, {
                cached: this.host.transcriptComposerBackendAgents,
                load: () => this.ensureTranscriptComposerAgentsLoaded(project, { force: true }),
                isCurrent: () => this.host.transcriptComposerAgentSheet === chrome.sheet,
                onError: () => this.host.stickyComposerAgentsUi.showComposerAgentPickerError(chrome, loadAgentCatalog),
                render: agents => void renderStickyComposerModelPicker(this.host.stickyComposerSheetsUi, chrome, {
                    cwd,
                    agents,
                    disabledHarnessIds: this.host.stickyComposerAgentsUi.getDisabledHarnessIds(),
                    selectedAgentId: this.resolveTranscriptComposerPinnedAgentId(project, summary),
                    project,
                    isMobile: matchesMobileNarrowViewport(),
                    anchor,
                    rememberModelLabels: models => { this.host.stickyComposerAgentsUi.rememberModelLabels(models); },
                    onSelectAgent: selectAgent,
                    approval: reconcileAgentApprovalPolicyId(this.host.transcriptComposerApprovalPolicyId, cwd),
                    onSelectApproval: policyId => { this.host.transcriptComposerApprovalPolicyId = policyId; },
                    onRefresh: () => { this.host.transcriptStickyComposerUi.remountTranscriptStickyComposer(); },
                    onProactiveLogin: this.host.openAgentSignInTerminal
                        ? agentId => {
                            this.closeAllComposerSheets();
                            void this.host.openAgentSignInTerminal?.(agentId, project);
                        }
                        : undefined,
                    isAgentNotSignedOut: agentId => this.host.stickyComposerAgentsUi.isAgentNotSignedOut(agentId),
                }),
            });
        };
        loadAgentCatalog();
    }

    closeTranscriptComposerSheets(): void {
        this.host.stickyComposerSheetsUi.teardownAgentPickerPopover();
        this.host.stickyComposerSheetsUi.teardownApprovalPolicySheetPopover();
        if (this.host.transcriptComposerAgentSheet) {
            this.host.transcriptComposerAgentSheet.remove();
            this.host.transcriptComposerAgentSheet = undefined;
        }
        if (this.host.transcriptComposerQaiqModelSheet) {
            this.host.transcriptComposerQaiqModelSheet.remove();
            this.host.transcriptComposerQaiqModelSheet = undefined;
        }
        if (this.host.transcriptComposerModeSheet) {
            this.host.transcriptComposerModeSheet.remove();
            this.host.transcriptComposerModeSheet = undefined;
        }
        if (this.host.transcriptComposerApprovalSheet) {
            this.host.transcriptComposerApprovalSheet.remove();
            this.host.transcriptComposerApprovalSheet = undefined;
        }
        if (this.host.stickyComposerWorkspaceSheet) {
            this.host.stickyComposerWorkspaceUi.closeComposerWorkspaceSheet();
        }
        this.host.stickyComposerSheetsUi.notifyComposerSheetsClosed?.();
    }

    closeAllComposerSheets(): void {
        this.host.stickyComposerSheetsUi.closeStickyComposerSheets();
        this.closeTranscriptComposerSheets();
    }
}
