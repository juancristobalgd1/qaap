import type { MobileProjectsTranscriptSurfacesUiContext } from './mobile-projects-transcript-surfaces-ui-context';
import { adoptVisualEvidencePreviewIfLiveExtracted } from './mobile-projects-transcript-surfaces-ui-visual-evidence';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { normalizePreviewUrlForSameOrigin } from '@theia/qaap-adapters/lib/browser/qaap-preview-url-utils';
import { resolveSavedPreviewUrlForMount, resolveTranscriptPreviewOpenUrl } from '@theia/qaap-transcript/lib/browser/qaap-transcript-preview-effective-url';
import {
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    conversationShouldWatchDevPreview,
    findTranscriptPreviewUrlFromConversation,
    previewPageTitleMatchesProjectName,
    transcriptPreviewProbeBelongsToScope,
    type TranscriptPreviewProbeScope,
} from '@theia/qaap-shared-core/lib/common/qaap-transcript-preview-offer';
import { probeQaapDevPreviewPort, probeQaapIdentityPreview } from '@theia/qaap-shared-core/lib/browser/qaap-dev-preview-client';
import {
    dropQaapPreviewUrlFromAnotherBackend,
    findQaapIdentityPreviewUrl,
    isLocalQaapPreviewOrigin,
    parseQaapDevPreviewRequestPath,
    parseQaapPreviewUrlIdentity,
    resolveDevPreviewPublicOrigin,
} from '@theia/qaap-shared-core/lib/common/qaap-dev-preview';
import {
    claimedPreviewCoordinatesMatchProject,
} from '@theia/qaap-shared-core/lib/common/qaap-preview-identity';
import { resolveThreadPreviewRoot, resolveThreadPreviewWorktree } from '@theia/qaap-shared-core/lib/common/qaap-thread-preview-root';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import {
    markTranscriptTerminalRestorable,
} from '@theia/qaap-transcript/lib/browser/qaap-transcript-terminal-view';
import {
    type TranscriptWorkspaceSurfaceKey,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-workspace-surfaces-cache';

export function disposeTranscriptTerminalSlidesExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, workspaceKey?: TranscriptWorkspaceSurfaceKey): void {
        if (workspaceKey) {
            const state = ctx.host.transcriptTerminalSlidesByWorkspace.get(workspaceKey);
            if (state) {
                for (const surface of [...state.surfaces]) {
                    surface.dispose.dispose();
                }
            }
            ctx.host.transcriptTerminalSlidesByWorkspace.delete(workspaceKey);
            return;
        }
        for (const state of ctx.host.transcriptTerminalSlidesByWorkspace.values()) {
            for (const surface of [...state.surfaces]) {
                surface.dispose.dispose();
            }
        }
        ctx.host.transcriptTerminalSlidesByWorkspace.clear();
}

export function prepareTranscriptTerminalsForPageUnloadExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext): void {
        for (const [workspaceKey, state] of ctx.host.transcriptTerminalSlidesByWorkspace) {
            for (const surface of state.surfaces) {
                if (!surface.terminal.isDisposed) {
                    markTranscriptTerminalRestorable(surface.terminal);
                }
            }
            void ctx.persistTranscriptTerminalWorkspace(workspaceKey);
        }
}

export async function syncTranscriptPreviewFromConversationExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        conv: QaapAgentConversationDTO,): Promise<void> {
        if (ctx.host.transcriptPreviewSuppressedByUser) {
            return;
        }
        // Visual verification just loaded the app: adopt its live preview before any slower
        // project refresh, detection or launch (no "Starting preview…" over the evidence).
        if ((ctx.host.transcriptPreviewRequestPending
            || ctx.host.transcriptPreviewRequestRunning
            || !ctx.resolveTranscriptPreviewUrl(project, conv))
            && await adoptVisualEvidencePreviewIfLiveExtracted(ctx, project, summary, conv)) {
            return;
        }
        const awaitingPreview = conversationShouldWatchDevPreview(conv, window.location.origin)
            || ctx.host.transcriptPreviewRequestPending;
        if (ctx.host.executionSurfaceTabsUi.activeExecutionTab(project) !== 'preview'
            && !ctx.host.transcriptPreviewRequestPending
            && !ctx.host.transcriptPreviewRequestRunning
            && !awaitingPreview) {
            return;
        }
        const latestProject = await ctx.refreshTranscriptPreviewProject(project, summary);
        // Only a resolved preview URL releases the request flags here. Clearing on `conv.status !== 'streaming'`
        // wiped `transcriptPreviewRequestPending` before turn-settle relaunch could start the server (for
        // example after the agent wrote `.qaap/preview.json`) and cleared `Running` under an active launch.
        if (ctx.resolveTranscriptPreviewUrl(latestProject, conv)) {
            const releasedRequestFlags = ctx.host.transcriptPreviewRequestPending || ctx.host.transcriptPreviewRequestRunning;
            ctx.host.transcriptPreviewRequestPending = false;
            ctx.host.transcriptPreviewRequestRunning = false;
            if (releasedRequestFlags) {
                ctx.host.transcriptStickyComposerUi?.refreshComposerActivityStack?.();
            }
        }
        if (ctx.host.executionSurfaceTabsUi.activeExecutionTab(project) === 'preview'
            && (ctx.matchesActivePreviewSummary(summary) || ctx.host.projectDetailSurfaceTargets)) {
            const conversationScopeId = ctx.previewScopeId(summary);
            const candidateUrl = ctx.resolveTranscriptPreviewUrl(latestProject, conv);
            if (candidateUrl === ctx.lastSyncedPreviewUrl(conversationScopeId)
                && ctx.mountedPreviewUrl(conversationScopeId) === candidateUrl
                && conv.status === 'streaming') {
                ctx.scheduleTranscriptPreviewTabProbe(latestProject, summary, conv);
                return;
            }
            ctx.setLastSyncedPreviewUrl(conversationScopeId, candidateUrl);
            ctx.renderPreviewTab(latestProject, summary);
        } else if (awaitingPreview) {
            ctx.scheduleTranscriptPreviewTabProbe(latestProject, summary, conv);
        }
}

export async function refreshTranscriptPreviewProjectExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry, summary?: QaapAgentConversationSummaryDTO): Promise<MobileProjectEntry> {
        try {
            const previousPreviewUrl = project.previewUrl
                ?? ctx.host.projects.find(candidate => candidate.id === project.id)?.previewUrl;
            ctx.host.projects = await ctx.host.projectsService.loadProjects();
            const loadedProject = ctx.host.projects.find(candidate => candidate.id === project.id) ?? project;
            const latestProject = previousPreviewUrl && !loadedProject.previewUrl
                ? { ...loadedProject, previewUrl: previousPreviewUrl }
                : loadedProject;
            const isWorktree = !!resolveThreadPreviewWorktree(summary ?? openProjectThreadSummary(ctx, latestProject));
            if (latestProject.previewUrl) {
                if (await ctx.previewUrlMatchesProject(latestProject.previewUrl, latestProject)) {
                    if (isWorktree) {
                        ctx.setProbeReadyPreviewUrl(ctx.previewScopeId(summary), latestProject.previewUrl);
                    }
                    return latestProject;
                }
            }
            const previewUrl = await ctx.host.projectsService.resolveProjectPreviewUrl(latestProject, summary?.cwd);
            if (previewUrl && await ctx.previewUrlMatchesProject(previewUrl, latestProject)) {
                if (isWorktree) {
                    ctx.setProbeReadyPreviewUrl(ctx.previewScopeId(summary), previewUrl);
                    return latestProject;
                }
                return { ...latestProject, previewUrl };
            }
            const discoveredPreviewUrl = await ctx.discoverProjectDevPreviewUrl(latestProject);
            return discoveredPreviewUrl && !isWorktree ? { ...latestProject, previewUrl: discoveredPreviewUrl } : latestProject;
        } catch {
            const previewUrl = await ctx.host.projectsService.resolveProjectPreviewUrl(project, summary?.cwd).catch(() => undefined);
            if (previewUrl && await ctx.previewUrlMatchesProject(previewUrl, project).catch(() => false)) {
                return { ...project, previewUrl };
            }
            const discoveredPreviewUrl = await ctx.discoverProjectDevPreviewUrl(project).catch(() => undefined);
            if (discoveredPreviewUrl) {
                return { ...project, previewUrl: discoveredPreviewUrl };
            }
            return project;
        }
}

function openProjectThreadSummary(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry): QaapAgentConversationSummaryDTO | undefined {
        return ctx.host.transcriptOpenProject?.id === project.id ? ctx.host.transcriptOpenSummary : undefined;
}

/**
 * File URI of the open thread's own git worktree when that thread belongs to `project`. Its preview
 * claims are registered under the worktree root, which is not one of the project's coordinates.
 */
export function openThreadWorktreeUriExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry): string | undefined {
        const worktree = resolveThreadPreviewWorktree(openProjectThreadSummary(ctx, project));
        try {
            return worktree ? FileUri.create(worktree).toString() : undefined;
        } catch {
            return undefined;
        }
}

export async function previewUrlMatchesProjectExtracted(
    ctx: MobileProjectsTranscriptSurfacesUiContext,
    previewUrl: string,
    project: MobileProjectEntry,
    prefetchedProbe?: import('@theia/qaap-shared-core/lib/common/qaap-dev-preview').QaapDevPreviewProbeResponse,
): Promise<boolean> {
        try {
            const normalized = normalizePreviewUrlForSameOrigin(previewUrl);
            const parsed = new URL(normalized, window.location.href);
            const cwd = ctx.host.projectsService.getProjectCwd(project)
                ?? ctx.host.preparedCwdByProjectId.get(project.id);
            let cwdUri: string | undefined;
            try {
                cwdUri = cwd ? FileUri.create(cwd).toString() : undefined;
            } catch {
                cwdUri = undefined;
            }
            const claimMatches = (probeProjectId: string | undefined): boolean => claimedPreviewCoordinatesMatchProject({
                probeProjectId,
                projectId: project.id,
                projectUri: project.uri?.toString(),
                cwdUri,
                threadRootUri: openThreadWorktreeUriExtracted(ctx, project),
                projectName: project.name,
            });
            // Same-origin identity path or isolated-origin host label (a backend-accepted alias).
            const identityPath = parseQaapPreviewUrlIdentity(parsed.toString(), window.location.origin);
            if (identityPath) {
                const probe = prefetchedProbe ?? await probeQaapIdentityPreview(identityPath.previewId);
                if (!probe.ready) {
                    return false;
                }
                const openConvId = ctx.host.transcriptOpenSummary?.id?.trim()
                    || ctx.host.transcriptOpenSummaryId?.trim()
                    || ctx.host.transcriptLastConv?.id?.trim();
                if (probe.conversationId
                    && probe.conversationId !== 'default'
                    && openConvId
                    && probe.conversationId === openConvId) {
                    return true;
                }
                if (probe.projectId) {
                    return claimMatches(probe.projectId);
                }
                // Legacy identity links predate project coordinates in the probe response. Keep
                // title matching only for that migration path, never as the primary identity.
            }
            const portPath = parseQaapDevPreviewRequestPath(parsed.pathname);
            if (portPath) {
                const probe = await probeQaapDevPreviewPort(portPath.port);
                if (probe.ready && probe.projectId) {
                    return claimMatches(probe.projectId);
                }
            }
            // Hosted multi-tenant origins must never accept a preview by HTML title — two Vite apps
            // both titled "Vite App" would cross-mount across projects of the same user.
            if (!isLocalQaapPreviewOrigin(resolveDevPreviewPublicOrigin())) {
                return false;
            }
            const response = await fetch(normalized, { cache: 'no-store' });
            if (!response.ok) {
                return false;
            }
            const html = await response.text();
            const title = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1];
            return previewPageTitleMatchesProjectName(title, project.name);
        } catch {
            return false;
        }
}

/** Parallel probes during the localhost dev-port scan; enough to stay fast without a request burst. */
export const DEV_PREVIEW_PORT_SCAN_CONCURRENCY = 4;

/**
 * Runs `probe` over `items` with at most `concurrency` in flight and resolves with the result of the
 * earliest item (in list order) that produced one — the same answer as probing everything and taking
 * the first hit — without starting items once a higher-priority hit is settled. An aborted `signal`
 * starts nothing further and resolves `undefined` right away (in-flight probes are left to finish).
 */
export async function firstInPriorityOrder<T, R>(
    items: readonly T[],
    concurrency: number,
    probe: (item: T) => Promise<R | undefined>,
    signal?: AbortSignal,
): Promise<R | undefined> {
    if (signal?.aborted) {
        return undefined;
    }
    const results: Array<Promise<R | undefined>> = [];
    let settled = false;
    const launch = (): void => {
        const index = results.length;
        results.push(probe(items[index]).catch(() => undefined).then(result => {
            // Each finished probe frees a slot for the next item until the answer is known.
            if (!settled && !signal?.aborted && results.length < items.length) {
                launch();
            }
            return result;
        }));
    };
    for (let i = 0; i < Math.min(concurrency, items.length); i++) {
        launch();
    }
    const aborted = signal && new Promise<undefined>(resolve => {
        signal.addEventListener('abort', () => resolve(undefined), { once: true });
    });
    try {
        for (let index = 0; index < items.length; index++) {
            const result = await (aborted ? Promise.race([results[index], aborted]) : results[index]);
            if (signal?.aborted) {
                return undefined;
            }
            if (result !== undefined) {
                return result;
            }
        }
        return undefined;
    } finally {
        settled = true;
    }
}

export async function discoverProjectDevPreviewUrlExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
        signal?: AbortSignal): Promise<string | undefined> {
        // The preview registry knows the project's live claim even on hosted origins, where the
        // legacy localhost port-scan below is unavailable. This is what recovers a surface whose
        // stored URL was cleared after its claim was superseded by a newer run.
        const currentClaimUrl = await ctx.fetchCurrentProjectClaimUrl(project);
        if (signal?.aborted) {
            return undefined;
        }
        const isWorktree = !!openThreadWorktreeUriExtracted(ctx, project);
        if (currentClaimUrl && await ctx.previewUrlMatchesProject(currentClaimUrl, project)) {
            if (isWorktree) {
                ctx.setProbeReadyPreviewUrl(ctx.previewScopeId(), currentClaimUrl);
            } else {
                void ctx.host.projectsService.recordProjectPreviewUrl(project, currentClaimUrl);
            }
            return currentClaimUrl;
        }
        if (!isLocalQaapPreviewOrigin(resolveDevPreviewPublicOrigin())) {
            return undefined;
        }
        const ports = [8080, 3333, 3001, 4173, ...Array.from({ length: 18 }, (_, index) => 5173 + index)];
        // A sibling thread's server of this same project is not this thread's preview.
        const thread = openProjectThreadSummary(ctx, project);
        const threadScope: TranscriptPreviewProbeScope = thread
            ? { conversationId: thread.id, root: resolveThreadPreviewRoot(thread, ctx.host.projectsService.getProjectCwd(project)) }
            : {};
        // Once the answer is known (or the caller aborts), cancel the probes still in flight.
        const scan = new AbortController();
        const onAbort = (): void => scan.abort();
        signal?.addEventListener('abort', onAbort, { once: true });
        let previewUrl: string | undefined;
        try {
            previewUrl = await firstInPriorityOrder(ports, DEV_PREVIEW_PORT_SCAN_CONCURRENCY, async port => {
                const probe = await probeQaapDevPreviewPort(port, scan.signal);
                if (!probe.ready || !transcriptPreviewProbeBelongsToScope(probe, threadScope)
                    || !await ctx.previewUrlMatchesProject(probe.previewUrl, project)) {
                    return undefined;
                }
                return normalizePreviewUrlForSameOrigin(probe.previewUrl);
            }, scan.signal);
        } finally {
            signal?.removeEventListener('abort', onAbort);
            scan.abort();
        }
        if (previewUrl) {
            if (isWorktree) {
                ctx.setProbeReadyPreviewUrl(ctx.previewScopeId(), previewUrl);
            } else {
                void ctx.host.projectsService.recordProjectPreviewUrl(project, previewUrl);
            }
        }
        return previewUrl;
}

export function beginTranscriptDevPreviewRequestExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): void {
        ctx.clearPreviewRuntimeForConversation(ctx.previewScopeId(summary));
        ctx.stopTranscriptPreviewTabProbe();
        ctx.host.transcriptPreviewSuppressedByUser = false;
        ctx.host.transcriptPreviewRequestPending = true;
        ctx.host.transcriptPreviewRequestRunning = true;
        const cleared = { ...project, previewUrl: undefined };
        ctx.host.projects = ctx.host.projects.map(candidate => candidate.id === cleared.id
            ? cleared
            : candidate);
        if (ctx.host.transcriptOpenProject?.id === cleared.id) {
            ctx.host.transcriptOpenProject = cleared;
        }
        ctx.syncHeaderPreviewRunButton(cleared, summary);
        ctx.host.transcriptStickyComposerUi?.refreshComposerActivityStack?.();
}

export function resolveTranscriptPreviewUrlExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
        conv: QaapAgentConversationDTO | undefined,): string | undefined {
        const conversationScopeId = ctx.previewScopeId(conv ? { id: conv.id } : undefined);
        const isWorktree = !!resolveThreadPreviewWorktree(conv ?? openProjectThreadSummary(ctx, project));
        // An isolated worktree thread (e.g. a moved-to-cloud handoff worktree) must never inherit
        // `project.previewUrl`, which is stored per project and points at the main repository's
        // preview. Only use URLs verified for this worktree conversation or a bootstrap rooted in it,
        // and never restore a URL another Qaap backend issued (shared ~/.qaap).
        const rawStoredUrl = isWorktree
            ? ctx.probeReadyPreviewUrl(conversationScopeId)
            : project.previewUrl;
        const ownStoredUrl = dropQaapPreviewUrlFromAnotherBackend(rawStoredUrl, window.location.origin);
        const storedUrl = ownStoredUrl ? normalizePreviewUrlForSameOrigin(ownStoredUrl) : undefined;
        const bootstrapUrl = ctx.bootstrapRunningPreviewUrl(project);
        // On the hosted multi-project runtime, an identity-scoped URL is authoritative. Agent
        // prose can still mention the package's hard-coded localhost/default port (for example
        // 8080) even though the allocator launched the process on 3000. Letting that hint win
        // discards a valid registry URL and can probe or display another unregistered process.
        // Keep conversation ports only as the legacy/local fallback when no stable identity is
        // available yet.
        const identityUrl = findQaapIdentityPreviewUrl(
            [storedUrl, bootstrapUrl],
            window.location.href,
        );
        if (identityUrl) {
            return resolveTranscriptPreviewOpenUrl({
                candidateUrl: identityUrl,
                project,
                bootstrap: ctx.host.projectBootstrap,
                appliesToProject: ctx.bootstrapAppliesToProject(project),
            });
        }
        if (conv) {
            const fromConversation = findTranscriptPreviewUrlFromConversation(conv, window.location.origin);
            if (fromConversation) {
                return normalizePreviewUrlForSameOrigin(fromConversation);
            }
            if (ctx.host.transcriptPreviewRequestPending && conv.status === 'streaming') {
                return ctx.probeReadyPreviewUrl(conversationScopeId) ?? ctx.bootstrapRunningPreviewUrl(project);
            }
            if (conv.status === 'streaming' && conversationShouldWatchDevPreview(conv, window.location.origin)) {
                return ctx.bootstrapRunningPreviewUrl(project)
                    ?? ctx.probeReadyPreviewUrl(conversationScopeId)
                    ?? ctx.mountedPreviewUrl(conversationScopeId)
                    ?? undefined;
            }
        }
        if (ctx.host.transcriptPreviewRequestPending && conv?.status === 'streaming') {
            return undefined;
        }
        // The saved URL is from an earlier run: it is not mounted while a start for this project is pending.
        const savedUrl = resolveSavedPreviewUrlForMount({
            savedUrl: storedUrl,
            startPending: ctx.host.transcriptPreviewRequestPending && ctx.host.transcriptOpenProject?.id === project.id,
        });
        if (savedUrl) {
            return resolveTranscriptPreviewOpenUrl({
                candidateUrl: savedUrl,
                project,
                bootstrap: ctx.host.projectBootstrap,
                appliesToProject: ctx.bootstrapAppliesToProject(project),
            });
        }
        if (bootstrapUrl) {
            return resolveTranscriptPreviewOpenUrl({
                candidateUrl: bootstrapUrl,
                project,
                bootstrap: ctx.host.projectBootstrap,
                appliesToProject: ctx.bootstrapAppliesToProject(project),
            });
        }
        return undefined;
}
