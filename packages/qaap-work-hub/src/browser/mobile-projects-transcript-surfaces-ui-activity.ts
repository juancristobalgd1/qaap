import type { MobileProjectsTranscriptSurfacesUiContext } from './mobile-projects-transcript-surfaces-ui-context';
// Extracted from mobile-projects-transcript-surfaces-ui.ts

import { nls } from '@theia/core/lib/common/nls';
import { normalizePreviewUrlForSameOrigin } from '@theia/qaap-adapters/lib/browser/qaap-preview-url-utils';
import { isQaapWorkHubAuxPanelLayout } from './qaap-work-hub-aux-panel';
import {
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    conversationShouldWatchDevPreview,
    resolveReadyTranscriptPreviewUrlFromProbe,
} from '@theia/qaap-shared-core/lib/common/qaap-transcript-preview-offer';
import { probeQaapDevPreviewPort, probeQaapIdentityPreview } from '@theia/qaap-shared-core/lib/browser/qaap-dev-preview-client';
import { ensureTranscriptDevPreview, extractDevPreviewPortFromUrl } from '@theia/qaap-shared-core/lib/browser/qaap-transcript-preview-bootstrap';
import { parseQaapIdentityPreviewRequestPath } from '@theia/qaap-shared-core/lib/common/qaap-dev-preview';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { transcriptPreviewTabProbeModeExtracted } from './mobile-projects-transcript-surfaces-ui-timeline';
import { clearQaapPreviewDismissedByUser, qaapProjectPreviewDirectory } from '@theia/qaap-shared-core/lib/browser/qaap-preview-user-dismissal';

export function stopTranscriptPreviewTabProbeExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext): void {
    if (ctx.transcriptPreviewProbeTimer !== undefined) {
        window.clearTimeout(ctx.transcriptPreviewProbeTimer);
        ctx.transcriptPreviewProbeTimer = undefined;
    }
    ctx.transcriptPreviewRestoreClaimGeneration = (ctx.transcriptPreviewRestoreClaimGeneration ?? 0) + 1;
    if (ctx.transcriptPreviewRestoreClaimTimer !== undefined) {
        window.clearTimeout(ctx.transcriptPreviewRestoreClaimTimer);
        ctx.transcriptPreviewRestoreClaimTimer = undefined;
    }
}

/** Probe cadence while a turn / preview request is actively bringing the dev server up. */
export const TRANSCRIPT_PREVIEW_TAB_PROBE_MS = 900;
/** Backoff ceiling once the agent finished but a dev server is still expected on the visible Preview tab. */
export const TRANSCRIPT_PREVIEW_TAB_PROBE_MAX_MS = 10_000;

export function transcriptPreviewTabProbeDelayMs(idleTicks: number): number {
    return Math.min(TRANSCRIPT_PREVIEW_TAB_PROBE_MS * 2 ** idleTicks, TRANSCRIPT_PREVIEW_TAB_PROBE_MAX_MS);
}

export function scheduleTranscriptPreviewTabProbeExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    conv: QaapAgentConversationDTO | undefined,): void {
    ctx.stopTranscriptPreviewTabProbe();
    const mode = conv ? transcriptPreviewTabProbeModeExtracted(ctx, project, summary, conv) : undefined;
    const scopeKey = `${project.id}\u0000${ctx.previewScopeId(summary)}`;
    if (mode !== 'idle' || ctx.transcriptPreviewProbeScopeKey !== scopeKey) {
        // Fresh backoff for a new project / conversation, an active turn, or after the probe stopped.
        ctx.transcriptPreviewProbeIdleTicks = 0;
    }
    ctx.transcriptPreviewProbeScopeKey = mode ? scopeKey : undefined;
    if (!mode) {
        return;
    }
    ctx.transcriptPreviewProbeTimer = window.setTimeout(() => {
        ctx.transcriptPreviewProbeTimer = undefined;
        if (mode === 'idle') {
            ctx.transcriptPreviewProbeIdleTicks += 1;
        }
        if (document.hidden) {
            // Background window: no network for either mode; keep (backing off) until the user returns.
            ctx.scheduleTranscriptPreviewTabProbe(project, summary);
            return;
        }
        void ctx.refreshTranscriptPreviewTabProbe(project, summary);
    }, mode === 'idle' ? transcriptPreviewTabProbeDelayMs(ctx.transcriptPreviewProbeIdleTicks) : TRANSCRIPT_PREVIEW_TAB_PROBE_MS);
}

export async function refreshTranscriptPreviewTabProbeExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): Promise<void> {
    const conv = ctx.host.transcriptLastConv;
    if (!conv || !ctx.matchesActivePreviewSummary(summary)) {
        return;
    }
    try {
        const conversationScopeId = ctx.previewScopeId(summary);
        const readyUrl = await resolveReadyTranscriptPreviewUrlFromProbe(
            conv,
            port => probeQaapDevPreviewPort(port),
            window.location.origin,
        );
        const normalized = readyUrl ? normalizePreviewUrlForSameOrigin(readyUrl) : undefined;
        if (normalized && await ctx.previewUrlMatchesProject(normalized, project)) {
            ctx.setProbeReadyPreviewUrl(conversationScopeId, normalized);
            const latestProject = ctx.host.projects.find(candidate => candidate.id === project.id) ?? project;
            const updatedProject = { ...latestProject, previewUrl: normalized };
            ctx.host.projects = ctx.host.projects.map(candidate => candidate.id === updatedProject.id
                ? updatedProject
                : candidate);
            ctx.host.transcriptOpenProject = ctx.host.transcriptOpenProject?.id === updatedProject.id
                ? updatedProject
                : ctx.host.transcriptOpenProject;
            void ctx.host.projectsService.recordProjectPreviewUrl(updatedProject, normalized).catch(() => undefined);
            // Never auto-switch to Preview. If the user is already on that tab, mount the
            // iframe in place; otherwise only stage the Open-preview pill / ready offer.
            if (ctx.host.executionSurfaceTabsUi.activeExecutionTab(project) === 'preview') {
                const host = ctx.executionPreviewHost();
                if (host) {
                    void ctx.tryMountProjectScopedPreview(host, project, summary, updatedProject, normalized);
                }
            } else {
                ctx.stageTranscriptPreviewReadyUrl(conversationScopeId, normalized);
            }
        } else if (ctx.host.executionSurfaceTabsUi.activeExecutionTab(project) === 'preview') {
            // Nothing answers (any more): take down an "Open preview" offer an earlier answer put up.
            clearTranscriptPreviewReadyOverlayExtracted(ctx);
            ctx.updateTranscriptPreviewRunButtonState(conv);
            void ctx.discoverAndMountTranscriptPreviewIfReady(project, summary);
        }
    } catch {
        /* best-effort */
    } finally {
        // The probe awaited network: judge (and reschedule) against the conversation as it is now.
        const latestConv = ctx.host.transcriptLastConv;
        if (latestConv && ctx.shouldKeepTranscriptPreviewTabProbe(project, summary, latestConv)) {
            ctx.scheduleTranscriptPreviewTabProbe(project, summary, latestConv);
        }
    }
}

/**
 * Whether `previewUrl` answers right now (identity preview or dev-server port), asked fresh from the backend.
 * The cached "probe-ready" URL can come from an agent's execution event or an earlier probe, so on its own it
 * says nothing about the server now. Unknown URL shapes count as not ready.
 */
export async function isTranscriptPreviewUrlReadyNow(previewUrl: string): Promise<boolean> {
    try {
        const parsed = new URL(previewUrl, window.location.origin);
        const identity = parseQaapIdentityPreviewRequestPath(parsed.pathname);
        if (identity) {
            return (await probeQaapIdentityPreview(identity.previewId, undefined, previewUrl)).ready === true;
        }
        const port = extractDevPreviewPortFromUrl(previewUrl);
        return port !== undefined && (await probeQaapDevPreviewPort(port)).ready === true;
    } catch {
        return false;
    }
}

/** Removes the "Dev server reachable / Open preview" offer from the empty Browser panel. */
export function clearTranscriptPreviewReadyOverlayExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext): void {
    ctx.host.transcriptEmbeddedPreview?.root
        ?.querySelector('.theia-mobile-transcript-preview-empty-overlay > .theia-mobile-transcript-preview-ready')
        ?.remove();
}

/**
 * Offers "Open preview" on the empty Browser panel only after a fresh probe says the preview answers now,
 * and takes a stale offer down otherwise. Showing it from the cached URL alone put a dead "Open preview"
 * on screen while the server was still compiling, had crashed, or never started.
 */
export async function verifyTranscriptPreviewReadyOverlayExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, previewUrl: string): Promise<void> {
    const root = ctx.host.transcriptEmbeddedPreview?.root;
    const ready = await isTranscriptPreviewUrlReadyNow(previewUrl);
    // The panel may have changed while the probe ran (another conversation, a mounted preview).
    if (!root || ctx.host.transcriptEmbeddedPreview?.root !== root || !root.isConnected) {
        return;
    }
    if (ready) {
        updateTranscriptPreviewReadyOverlayExtracted(ctx, previewUrl);
    } else {
        clearTranscriptPreviewReadyOverlayExtracted(ctx);
    }
}

export function updateTranscriptPreviewReadyOverlayExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, previewUrl: string): void {
    const host = ctx.host.transcriptEmbeddedPreview?.root;
    const overlay = host?.querySelector('.theia-mobile-transcript-preview-empty-overlay');
    if (!overlay || !host?.classList.contains('theia-mod-empty-preview')) {
        return;
    }
    let ready = overlay.querySelector('.theia-mobile-transcript-preview-ready') as HTMLElement | null;
    overlay.classList.add('theia-mod-status');
    if (!ready) {
        ready = document.createElement('div');
        ready.className = 'theia-mobile-transcript-preview-ready';
        const title = document.createElement('div');
        title.className = 'theia-mobile-transcript-preview-ready-title';
        title.textContent = nls.localize('qaap/projectBootstrap/previewTransportReady', 'Dev server reachable');
        const hint = document.createElement('p');
        hint.className = 'theia-mobile-transcript-preview-ready-hint';
        hint.textContent = nls.localize(
            'qaap/mobileProjects/previewReadyHint',
            'The HTTP transport is responding. Open the preview to render and verify the app.',
        );
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'theia-mobile-transcript-preview-ready-open';
        open.textContent = nls.localize('qaap/mobileProjects/openPreview', 'Open preview');
        open.addEventListener('click', () => {
            void ctx.host.transcriptMessagesUi.openTranscriptPreviewUrlFromLink(previewUrl);
        });
        ready.append(title, hint, open);
        overlay.append(ready);
    }
    const openButton = ready.querySelector('.theia-mobile-transcript-preview-ready-open');
    if (openButton instanceof HTMLButtonElement) {
        openButton.onclick = () => {
            void ctx.host.transcriptMessagesUi.openTranscriptPreviewUrlFromLink(previewUrl);
        };
    }
}

export function isTranscriptPreviewWaitingExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, conv: QaapAgentConversationDTO | undefined,
    project: MobileProjectEntry | undefined,): boolean {
    if (ctx.host.transcriptPreviewSuppressedByUser) {
        return false;
    }
    if (ctx.host.transcriptPreviewRequestRunning || ctx.host.transcriptPreviewRequestPending) {
        return true;
    }
    // A bootstrap install/dev run outlives the agent turn; keep waiting (and probing) until
    // its preview is actually mounted instead of falling back to the idle play button.
    // Only this project's own run: a dev server running for ANOTHER project kept this one "waiting"
    // forever, sweeping every candidate port each 900 ms (~22 probes/s at rest).
    if (ctx.isProjectBootstrapPreviewActive()
        && project
        && ctx.bootstrapAppliesToProject(project)
        && !ctx.mountedPreviewUrl(ctx.previewScopeId())) {
        return true;
    }
    return conv?.status === 'streaming'
        && conversationShouldWatchDevPreview(conv, window.location.origin);
}

export function syncHeaderPreviewRunButtonExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry | undefined,
    summary: QaapAgentConversationSummaryDTO | undefined,
    conv: QaapAgentConversationDTO | undefined,): void {
    const host = ctx.host.headerPreviewRunHost;
    const openProject = project ?? ctx.host.transcriptOpenProject;
    const openSummary = summary ?? ctx.host.transcriptOpenSummary;
    if (!openProject || !openSummary) {
        return;
    }
    const onPreviewTab = ctx.host.executionSurfaceTabsUi.executionSurfaceTabForProject(openProject) === 'preview';
    // Never auto-switch to Preview because a prompt matched "run the app" / pending bootstrap.
    // Staging + the composer Open preview pill stay on Chat; the header play control only
    // belongs on the Preview tab after an explicit user navigation (pill / link / tab).
    if (!onPreviewTab) {
        return;
    }
    if (isQaapWorkHubAuxPanelLayout()) {
        // Desktop Work Hub: the Browser view sits in the right panel with its own
        // toolbar, so the chat-header play button would only duplicate it.
        host.hidden = true;
        return;
    }
    let button = host.querySelector<HTMLButtonElement>('.theia-mobile-transcript-preview-run');
    if (!button) {
        button = ctx.createTranscriptPreviewRunButton(openProject, openSummary);
        host.replaceChildren(button);
    }
    host.hidden = false;
    ctx.applyTranscriptPreviewRunButtonState(button, openProject, openSummary, conv);
    ctx.syncHeaderPreviewAppSwitchButton(host, openProject, openSummary);
}

export function syncHeaderFilesMoreButtonExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry | undefined,
    summary: QaapAgentConversationSummaryDTO | undefined,): void {
    const host = ctx.host.headerFilesMoreHost;
    const openProject = project ?? ctx.host.transcriptOpenProject;
    const openSummary = summary ?? ctx.host.transcriptOpenSummary;
    if (!openProject || !openSummary) {
        ctx.hideHeaderFilesMoreButton();
        return;
    }
    const onFilesTab = isFilesSurfaceTab(ctx.host.executionSurfaceTabsUi.executionSurfaceTabForProject(openProject));
    const workspaceKey = ctx.resolveTranscriptWorkspaceKey(openProject, openSummary);
    const mount = workspaceKey
        ? ctx.host.transcriptWorkspaceSurfaces.peekFiles(workspaceKey)
        : undefined;
    if (!onFilesTab || !mount?.attachMoreActionsHost) {
        mount?.attachMoreActionsHost?.(undefined);
        host.hidden = true;
        return;
    }
    // Keep the ⋮ button inside the file view preview header (next to the tree
    // toggle) instead of relocating it to the Work Hub header.
    mount.attachMoreActionsHost(undefined);
    host.hidden = true;
}

export function hideHeaderFilesMoreButtonExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext): void {
    const openProject = ctx.host.transcriptOpenProject;
    const openSummary = ctx.host.transcriptOpenSummary;
    if (openProject && openSummary) {
        const workspaceKey = ctx.resolveTranscriptWorkspaceKey(openProject, openSummary);
        const mount = workspaceKey
            ? ctx.host.transcriptWorkspaceSurfaces.peekFiles(workspaceKey)
            : undefined;
        mount?.attachMoreActionsHost?.(undefined);
    }
    ctx.host.headerFilesMoreHost.hidden = true;
}

export function syncHeaderViewModeSwitchExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry | undefined,
    summary: QaapAgentConversationSummaryDTO | undefined,): void {
    const host = ctx.host.headerViewModeSwitchHost;
    const openProject = project ?? ctx.host.transcriptOpenProject;
    const openSummary = summary ?? ctx.host.transcriptOpenSummary;
    if (!openProject || !openSummary) {
        ctx.hideHeaderViewModeSwitch();
        return;
    }
    const onFilesTab = isFilesSurfaceTab(ctx.host.executionSurfaceTabsUi.executionSurfaceTabForProject(openProject));
    const useHubHeader = !ctx.host.transcriptSheet
        && (ctx.host.agentsHubShellActive || Boolean(ctx.host.projectDetailSurfaceTargets));
    const workspaceKey = ctx.resolveTranscriptWorkspaceKey(openProject, openSummary);
    const mount = workspaceKey
        ? ctx.host.transcriptWorkspaceSurfaces.peekFiles(workspaceKey)
        : undefined;
    if (!onFilesTab || !useHubHeader || !mount?.attachViewModeSwitchHost) {
        mount?.attachViewModeSwitchHost?.(undefined);
        host.hidden = true;
        return;
    }
    mount.attachViewModeSwitchHost(host);
    host.hidden = false;
}

export function hideHeaderViewModeSwitchExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext): void {
    const openProject = ctx.host.transcriptOpenProject;
    const openSummary = ctx.host.transcriptOpenSummary;
    if (openProject && openSummary) {
        const workspaceKey = ctx.resolveTranscriptWorkspaceKey(openProject, openSummary);
        const mount = workspaceKey
            ? ctx.host.transcriptWorkspaceSurfaces.peekFiles(workspaceKey)
            : undefined;
        mount?.attachViewModeSwitchHost?.(undefined);
    }
    ctx.host.headerViewModeSwitchHost.hidden = true;
}

export function createTranscriptPreviewRunButtonExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'theia-mobile-transcript-preview-run theia-mobile-transcript-preview-run--header';
    const ring = document.createElement('span');
    ring.className = 'theia-mobile-transcript-preview-run-ring';
    ring.setAttribute('aria-hidden', 'true');
    const icon = document.createElement('i');
    icon.className = 'codicon codicon-play';
    icon.setAttribute('aria-hidden', 'true');
    btn.append(ring, icon);
    const label = nls.localize('qaap/mobileProjects/previewButton', 'Browser');
    btn.title = label;
    btn.setAttribute('aria-label', label);
    return btn;
}

export function syncHeaderPreviewAppSwitchButtonExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, host: HTMLElement,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): void {
    const bootstrap = ctx.host.projectBootstrap;
    const snapshot = bootstrap?.getStateSnapshot();
    const apps = snapshot?.descriptor?.apps ?? [];
    const selectedApp = snapshot?.selectedApp;
    let button = host.querySelector<HTMLButtonElement>('.theia-mobile-transcript-preview-app-switch');
    if (!bootstrap || apps.length <= 1 || !selectedApp) {
        button?.remove();
        return;
    }
    if (!button) {
        button = document.createElement('button');
        button.type = 'button';
        button.className = 'theia-mobile-transcript-preview-app-switch';
        const icon = document.createElement('i');
        icon.className = 'codicon codicon-list-selection';
        icon.setAttribute('aria-hidden', 'true');
        const name = document.createElement('span');
        name.className = 'theia-mobile-transcript-preview-app-switch-name';
        const chevron = document.createElement('i');
        chevron.className = 'codicon codicon-chevron-down';
        chevron.setAttribute('aria-hidden', 'true');
        button.append(icon, name, chevron);
        host.prepend(button);
    }
    const label = nls.localize(
        'qaap/mobileProjects/switchPreviewApp',
        'Switch preview app (current: {0})',
        selectedApp.name,
    );
    button.title = label;
    button.setAttribute('aria-label', label);
    const name = button.querySelector<HTMLElement>('.theia-mobile-transcript-preview-app-switch-name');
    if (name) {
        name.textContent = selectedApp.name;
    }
    button.disabled = ctx.host.transcriptPreviewRequestRunning || ctx.host.transcriptPreviewRequestPending;
    button.onclick = () => {
        void ctx.switchTranscriptPreviewApp(project, summary);
    };
}

export async function switchTranscriptPreviewAppExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): Promise<void> {
    const bootstrap = ctx.host.projectBootstrap;
    const snapshot = bootstrap?.getStateSnapshot();
    const apps = snapshot?.descriptor?.apps ?? [];
    const currentApp = snapshot?.selectedApp;
    if (!bootstrap || apps.length <= 1 || !currentApp) {
        return;
    }
    const selectedApp = await ctx.pickTranscriptPreviewApp(apps);
    if (!selectedApp || selectedApp.relativePath === currentApp.relativePath) {
        return;
    }

    const launchGeneration = ++ctx.previewLaunchGeneration;
    ctx.host.transcriptPreviewSuppressedByUser = false;
    clearQaapPreviewDismissedByUser(qaapProjectPreviewDirectory(ctx.host.projectsService, project, ctx.host.preparedCwdByProjectId, summary.cwd));
    ctx.host.transcriptPreviewRequestRunning = true;
    ctx.host.transcriptPreviewRequestPending = true;
    ctx.syncHeaderPreviewRunButton(project, summary);
    MobileSnackbar.show(
        nls.localize('qaap/mobileProjects/switchingPreviewApp', 'Switching preview to {0}…', selectedApp.name),
        { duration: 2200 },
    );
    try {
        await bootstrap.selectMonorepoApp(selectedApp, { conversationId: summary.id });
        const readyUrl = await ensureTranscriptDevPreview(bootstrap, {
            conversationId: summary.id,
            projectId: project.id,
            skipConversationPortProbe: true,
            userInitiated: true,
        });
        if (launchGeneration !== ctx.previewLaunchGeneration || ctx.host.transcriptPreviewSuppressedByUser) {
            return;
        }
        if (readyUrl) {
            ctx.adoptReadyTranscriptPreview(project, summary, readyUrl);
            return;
        }
        const failure = bootstrap.getBootstrapFailureDetail()?.terminalFailure
            ?? nls.localize('qaap/mobileProjects/previewSwitchFailed', 'The selected app did not become ready.');
        MobileSnackbar.show(failure, { kind: 'warning' });
    } finally {
        if (launchGeneration === ctx.previewLaunchGeneration) {
            ctx.host.transcriptPreviewRequestRunning = false;
            ctx.host.transcriptPreviewRequestPending = false;
            const latestProject = ctx.host.projects.find(candidate => candidate.id === project.id) ?? project;
            ctx.syncHeaderPreviewRunButton(latestProject, summary);
        }
    }
}

export function isTranscriptPreviewStoppableExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, conv: QaapAgentConversationDTO | undefined,
    project: MobileProjectEntry | undefined,): boolean {
    if (ctx.host.transcriptPreviewSuppressedByUser) {
        return false;
    }
    if (ctx.isTranscriptPreviewWaiting(conv, project)) {
        return true;
    }
    const root = ctx.host.transcriptEmbeddedPreview?.root;
    if (root?.isConnected && !root.classList.contains('theia-mod-empty-preview')) {
        return true;
    }
    return !!ctx.mountedPreviewUrl(ctx.previewScopeId());
}

export function applyTranscriptPreviewRunButtonStateExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, button: HTMLButtonElement,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    conv: QaapAgentConversationDTO | undefined,): void {
    const stoppable = ctx.isTranscriptPreviewStoppable(conv, project);
    const waiting = ctx.isTranscriptPreviewWaiting(conv, project);
    button.disabled = false;
    button.classList.toggle('theia-mod-loading', waiting);
    button.classList.toggle('theia-mod-stop', stoppable);
    const icon = button.querySelector<HTMLElement>('.codicon');
    if (icon) {
        icon.classList.toggle('codicon-play', !stoppable);
        icon.classList.toggle('codicon-debug-stop', stoppable);
    }
    const label = stoppable
        ? nls.localize('qaap/mobileProjects/previewStop', 'Stop preview')
        : nls.localize('qaap/mobileProjects/previewButton', 'Browser');
    button.title = label;
    button.setAttribute('aria-label', label);
    if (waiting) {
        button.setAttribute('aria-busy', 'true');
    } else {
        button.removeAttribute('aria-busy');
    }
    button.onclick = () => {
        if (ctx.isTranscriptPreviewStoppable(ctx.host.transcriptLastConv, project)) {
            ctx.stopTranscriptPreview(project, summary);
            return;
        }
        void ctx.requestTranscriptPreview(project, summary);
    };
}

export function stopTranscriptPreviewExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): void {
    // Invalidate every in-flight ensure/probe/submit callback first.
    ctx.previewLaunchGeneration += 1;
    ctx.host.transcriptPreviewSuppressedByUser = true;
    ctx.host.transcriptPreviewRequestRunning = false;
    ctx.host.transcriptPreviewRequestPending = false;
    ctx.closeTranscriptPreviewAppPicker();
    ctx.transcriptPreviewAppPickerCancelledProjectId = undefined;
    ctx.transcriptPreviewEnsureRequests.clear();
    ctx.stopTranscriptPreviewTabProbe();
    ctx.stopTranscriptPreviewIdentityWatch();
    ctx.clearPreviewRuntimeForConversation(ctx.previewScopeId(summary));
    ctx.host.projectBootstrap?.cancelActivePreviewLaunch();
    const cleared = { ...project, previewUrl: undefined };
    ctx.host.projects = ctx.host.projects.map(candidate => candidate.id === cleared.id ? cleared : candidate);
    if (ctx.host.transcriptOpenProject?.id === cleared.id) {
        ctx.host.transcriptOpenProject = cleared;
    }
    ctx.disposeTranscriptEmbeddedPreview(ctx.previewScopeId(summary));
    // Paint Play immediately — sync before remount so the icon never waits on empty chrome.
    ctx.syncHeaderPreviewRunButton(cleared, summary);
    const host = ctx.executionPreviewHost();
    if (host && ctx.host.executionSurfaceTabsUi.executionSurfaceTabForProject(project) === 'preview') {
        ctx.mountTranscriptEmptyPreview(host, cleared, summary);
        ctx.syncHeaderPreviewRunButton(cleared, summary);
    }
    // Also stop the agent turn that was asked to prepare the preview (composer Stop).
    ctx.cancelPreviewAgentTurn(project, summary);
    MobileSnackbar.dismiss();
    MobileSnackbar.show(
        nls.localize('qaap/mobileProjects/previewStopped', 'Preview stopped'),
        { duration: 1400 },
    );
}

/** Changes ('review') and Files are both views of the files surface. */
function isFilesSurfaceTab(tab: string | undefined): boolean {
    return tab === 'files' || tab === 'review';
}
