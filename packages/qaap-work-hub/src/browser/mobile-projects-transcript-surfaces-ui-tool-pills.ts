import type { MobileProjectsTranscriptSurfacesUiContext } from './mobile-projects-transcript-surfaces-ui-context';
// Extracted from mobile-projects-transcript-surfaces-ui.ts

import { nls } from '@theia/core/lib/common/nls';
import type { QaapBootstrapStateChange } from '@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-service';
import { invalidateVerifyWorkspaceSnapshots } from '@theia/qaap-diff-review/lib/common/qaap-verify-commit-readiness';
import { FileUri } from '@theia/core/lib/common/file-uri';
import {
    mountEmbeddedAgentPreviewChrome,
} from '@theia/qaap-adapters/lib/browser/qaap-agent-preview-chrome';
import {
    type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { isAgentsHubIdleConversationSummary } from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import { resolveThreadPreviewRoot, resolveThreadPreviewWorktree } from '@theia/qaap-shared-core/lib/common/qaap-thread-preview-root';
import { resolveTranscriptWorkspaceCwd, isTranscriptWorkspaceFilesystemPath } from '@theia/qaap-transcript/lib/common/qaap-transcript-workspace-cwd';
import { isQaapWorkspaceContainerPath } from '@theia/qaap-adapters/lib/common/qaap-workspace-container-path';
import { probeQaapDevPreviewPort, probeQaapIdentityPreview, waitForQaapDevPreviewPort } from '@theia/qaap-shared-core/lib/browser/qaap-dev-preview-client';
import { ensureTranscriptDevPreview, extractDevPreviewPortFromUrl } from '@theia/qaap-shared-core/lib/browser/qaap-transcript-preview-bootstrap';
import { ensureTranscriptSurfaceCss } from './ensure-transcript-surface-css';
import { attachTranscriptBrowserTabsExtracted, transcriptBrowserTabForOpenUrlExtracted } from './mobile-projects-transcript-surfaces-ui-browser-tabs';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import {
    getSameOriginPreviewProxyPort,
    normalizePreviewUrlForSameOrigin,
    parsePreviewIdentityUrl,
    rebasePreviewUrlToIdentityClaim,
} from '@theia/qaap-adapters/lib/browser/qaap-preview-url-utils';
import {
    forgetQaapPreviewDisplayPortByPort,
    lookupQaapPreviewDisplayPort,
    rememberQaapPreviewDisplayPort,
} from '@theia/qaap-adapters/lib/browser/qaap-preview-display-port-registry';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import {
    mountTranscriptFilesView,
    readPendingTranscriptFilesViewMode,
    clearPendingTranscriptFilesViewMode,
    writePendingTranscriptFilesViewMode,
    type TranscriptFilesViewMode,
    type TranscriptFilesViewServices,
} from '@theia/qaap-transcript/lib/browser/qaap-transcript-files-view';
import {
    type TranscriptWorkspaceSurfaceKey,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-workspace-surfaces-cache';
import { createTranscriptReviewChrome } from '@theia/qaap-transcript/lib/browser/qaap-transcript-review-chrome';
import {
    resolveProjectScopedWorkspaceKey as resolveProjectScopedWorkspaceKeyHelper,
} from '@theia/qaap-transcript/lib/browser/mobile-projects-transcript-surfaces-helpers';
import { lastDevOutputLines } from '@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-dev-errors';

/** Marks the empty Browser card that offers to run the project's runnable app. */
const PREVIEW_RUN_HINT_CLASS = 'theia-mobile-transcript-preview-run-hint';
/** Lines of the dev-server log kept in the "Preview could not start" overlay. */
const PREVIEW_LAUNCH_FAILURE_LOG_LINES = 12;
/** Characters of the dev-server log kept in the "Preview could not start" overlay. */
const PREVIEW_LAUNCH_FAILURE_LOG_CHARS = 1200;

/**
 * Trims a raw bootstrap error for the failure overlay: escaped line breaks become real ones, ANSI
 * escapes go, and only the last lines (and at most {@link PREVIEW_LAUNCH_FAILURE_LOG_CHARS} characters)
 * remain, prefixed with an ellipsis when cut. Returns undefined when nothing printable is left.
 */
export function formatPreviewLaunchFailureDetail(error: string | undefined): string | undefined {
    const trimmed = lastDevOutputLines(error ?? '', PREVIEW_LAUNCH_FAILURE_LOG_LINES).trim();
    if (!trimmed) {
        return undefined;
    }
    if (trimmed.length <= PREVIEW_LAUNCH_FAILURE_LOG_CHARS) {
        return trimmed;
    }
    return `…${trimmed.slice(-PREVIEW_LAUNCH_FAILURE_LOG_CHARS).trimStart()}`;
}

export function cancelPreviewAgentTurnExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): void {
    const openProject = ctx.host.transcriptOpenProject ?? project;
    const openSummary = ctx.host.transcriptOpenSummary ?? summary;
    const hasRealConversation = !!openSummary && !isAgentsHubIdleConversationSummary(openSummary);
    if (hasRealConversation && ctx.host.onCancelConversation) {
        ctx.host.onCancelConversation(openProject, openSummary);
    } else {
        ctx.host.cancelOpenTranscriptStream?.();
    }
    ctx.host.transcriptComposerSendRefresh?.();
}

export function recoverTranscriptPreviewUrlExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): void {
    if (ctx.host.transcriptPreviewRecoveryRequests.has(summary.id)) {
        return;
    }
    ctx.host.transcriptPreviewRecoveryRequests.add(summary.id);
    void ctx.refreshTranscriptPreviewProject(project, summary).then(latestProject => {
        const conv = ctx.host.transcriptLastConv;
        const previewUrl = latestProject.previewUrl ?? ctx.resolveTranscriptPreviewUrl(latestProject, conv);
        if (previewUrl) {
            void ctx.ensureTranscriptPreviewServing(latestProject, summary, previewUrl);
        }
        if (!previewUrl || !ctx.matchesActivePreviewSummary(summary) || ctx.host.executionSurfaceTabsUi.activeExecutionTab(project) !== 'preview') {
            return;
        }
        ctx.host.projects = ctx.host.projects.map(candidate => candidate.id === latestProject.id
            ? { ...latestProject, previewUrl }
            : candidate);
        ctx.renderPreviewTab(latestProject, summary);
    }).finally(() => {
        ctx.host.transcriptPreviewRecoveryRequests.delete(summary.id);
    });
}

export function ensureTranscriptPreviewServingExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    previewUrl: string,
    options: { readonly allowBootstrap?: boolean } = {},): void {
    const bootstrap = ctx.host.projectBootstrap;
    if (!bootstrap) {
        return;
    }
    const allowBootstrap = options.allowBootstrap === true;
    const requestKey = `${summary.id}:${previewUrl}:${allowBootstrap ? 'bootstrap' : 'wait'}`;
    if (ctx.transcriptPreviewEnsureRequests.has(requestKey)) {
        return;
    }
    const port = extractDevPreviewPortFromUrl(previewUrl);
    ctx.transcriptPreviewEnsureRequests.add(requestKey);
    void (async () => {
        if (port !== undefined) {
            const probe = await probeQaapDevPreviewPort(port);
            if (probe.ready) {
                return;
            }
            if (!allowBootstrap) {
                await waitForQaapDevPreviewPort(port, {
                    maxAttempts: 60,
                    intervalMs: 500,
                });
                return;
            }
        }
        if (!allowBootstrap) {
            return;
        }
        const worktreeRoot = resolveThreadPreviewWorktree(summary);
        const workspaceRoot = resolveThreadPreviewRoot(summary, ctx.host.projectsService.getProjectCwd(project) ?? summary.cwd);
        const readyUrl = await ensureTranscriptDevPreview(bootstrap, {
            previewUrlHint: previewUrl,
            portHint: port,
            conversation: ctx.host.transcriptLastConv?.id === summary.id
                ? ctx.host.transcriptLastConv
                : undefined,
            conversationId: summary.id,
            projectId: worktreeRoot ?? project.id,
            workspaceRoot,
        });
        if (!readyUrl || !ctx.matchesActivePreviewSummary(summary)) {
            return;
        }
        if (ctx.host.executionSurfaceTabsUi.activeExecutionTab(project) !== 'preview') {
            return;
        }
        const latestProject = ctx.host.projects.find(candidate => candidate.id === project.id) ?? project;
        if (worktreeRoot) {
            ctx.setProbeReadyPreviewUrl(ctx.previewScopeId(summary), readyUrl);
            ctx.host.transcriptPreviewRequestPending = false;
            ctx.host.transcriptPreviewRequestRunning = false;
            ctx.renderPreviewTab(latestProject, summary);
            return;
        }
        ctx.host.projects = ctx.host.projects.map(candidate => candidate.id === latestProject.id
            ? { ...candidate, previewUrl: readyUrl }
            : candidate);
        void ctx.host.projectsService.recordProjectPreviewUrl({ ...latestProject, previewUrl: readyUrl }, readyUrl);
        ctx.host.transcriptPreviewRequestPending = false;
        ctx.host.transcriptPreviewRequestRunning = false;
        ctx.renderPreviewTab({ ...latestProject, previewUrl: readyUrl }, summary);
    })().finally(() => {
        ctx.transcriptPreviewEnsureRequests.delete(requestKey);
    });
}

/**
 * Falls the Preview tab back to the empty URL chrome. Probe ticks (~900 ms), conversation updates
 * and identity reconciles all land here; tearing the chrome down while the user types in its URL
 * field, or after they navigated it by hand, blanked the field on every tick. Returns false when
 * the live chrome was kept; the next probe tick / render re-evaluates.
 */
export function resetTranscriptPreviewToEmptyExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, host: HTMLElement,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO): boolean {
    const live = ctx.host.transcriptEmbeddedPreview?.root;
    const liveInHost = !!live?.isConnected && host.contains(live);
    if (liveInHost && (
        ctx.isTranscriptPreviewUrlFieldActive()
        || ctx.isTranscriptPreviewFrameActive()
        || live.classList.contains(USER_NAVIGATED_PREVIEW_CLASS)
    )) {
        return false;
    }
    // Never destroy and recreate an already-mounted empty-preview toolbar on background probe
    // ticks: update its status overlay and run affordances in place so the URL input stays stable.
    if (liveInHost && live.classList.contains('theia-mod-empty-preview')) {
        ctx.syncHeaderPreviewRunButton(project, summary);
        if (ctx.host.projectsService) {
            ctx.annotateEmptyPreviewWhenNotRunnable(project, summary);
            renderEmptyPreviewRunHintExtracted(ctx, project, summary);
        }
        ctx.updateTranscriptPreviewLaunchStatus();
        return true;
    }
    ctx.disposeTranscriptEmbeddedPreview();
    host.replaceChildren();
    ctx.mountTranscriptEmptyPreview(host, project, summary);
    return true;
}

/**
 * Claims a typed same-origin `/qaap-dev/:port` URL for this conversation so the proxy lets it through.
 * When a typed `localhost:<port>` was mapped onto a remembered isolated identity origin, verifies that
 * claim is still alive first; if it is `gone`, forgets the stale mapping and falls back to claiming
 * `localhost:<port>` for whatever server listens there now.
 */
export async function resolveTranscriptTypedPreviewUrlExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext,
    summary: QaapAgentConversationSummaryDTO,
    url: string,
    probeIdentity: (previewId: string, knownUrl?: string) => Promise<{ readonly state?: string }> = (id, known) => probeQaapIdentityPreview(id, undefined, known),
): Promise<string | undefined> {
    let candidate = url;
    const rememberedPort = lookupQaapPreviewDisplayPort(candidate);
    const identity = rememberedPort !== undefined ? parsePreviewIdentityUrl(candidate) : undefined;
    if (rememberedPort !== undefined && identity?.isolatedOrigin) {
        const probe = await probeIdentity(identity.previewId, candidate).catch(() => undefined);
        if (probe?.state === 'gone') {
            forgetQaapPreviewDisplayPortByPort(rememberedPort);
            try {
                const parsed = new URL(candidate);
                const suffix = `${parsed.pathname}${parsed.search}${parsed.hash}` || '/';
                candidate = normalizePreviewUrlForSameOrigin(`http://localhost:${rememberedPort}${suffix}`);
            } catch {
                candidate = normalizePreviewUrlForSameOrigin(`http://localhost:${rememberedPort}/`);
            }
        }
    }
    const port = getSameOriginPreviewProxyPort(candidate);
    const bootstrap = ctx.host.projectBootstrap;
    if (port === undefined || !bootstrap) {
        return candidate;
    }
    const claim = await bootstrap.claimPreviewExecution(port, summary.id);
    if (claim.kind === 'conflict') {
        MobileSnackbar.show(nls.localize(
            'qaap/preview/portClaimConflict',
            'Port :{0} is used by another workspace. Stop its dev server or choose another port.',
            String(port),
        ), { kind: 'warning' });
    }
    if (claim.kind === 'claimed' && claim.previewUrl) {
        rememberQaapPreviewDisplayPort(claim.previewUrl, port);
        return rebasePreviewUrlToIdentityClaim(candidate, claim.previewUrl);
    }
    return candidate;
}

/** Marks an empty-state preview chrome the user pointed at a URL themselves. */
export const USER_NAVIGATED_PREVIEW_CLASS = 'theia-mod-user-navigated-preview';

export function mountTranscriptEmptyPreviewExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, host: HTMLElement,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): void {
    // Probe churn (identity mismatch, run restarts) can decide to fall back to the empty state
    // while the user is typing a URL into the live chrome — never tear the field out from
    // under their cursor; the next probe tick re-evaluates after blur.
    if (ctx.isTranscriptPreviewUrlFieldActive()) {
        return;
    }
    const removeEmptyState = (url: string, meta?: { readonly source: 'user' | 'programmatic' }): void => {
        const root = ctx.host.transcriptEmbeddedPreview?.root;
        if (!root || !url || url === 'about:blank') {
            return;
        }
        root.classList.remove('theia-mod-empty-preview');
        if (meta?.source !== 'programmatic') {
            root.classList.add(USER_NAVIGATED_PREVIEW_CLASS);
        }
        root.querySelector('.theia-mobile-transcript-preview-empty-overlay')?.remove();
    };
    ctx.host.transcriptEmbeddedPreview = mountEmbeddedAgentPreviewChrome(host, {
        url: 'about:blank',
        historyScope: project.id,
        messageService: ctx.host.messageService,
        clipboard: ctx.host.previewClipboard,
        previewSurfaces: ctx.host.previewSurfaceRegistry,
        inspectorDeps: ctx.host.previewInspectorDeps,
        onNavigate: removeEmptyState,
        resolveTypedUrl: url => resolveTranscriptTypedPreviewUrlExtracted(ctx, summary, url),
        notify: (message, kind) => {
            MobileSnackbar.show(message, { kind: kind === 'warn' ? 'warning' : 'success' });
        },
        openExternal: target => {
            window.open(target, '_blank', 'noopener,noreferrer');
        },
        getAnnotationScope: () => ctx.resolvePreviewAnnotationScope(project, 'about:blank'),
        composerSession: ctx.host.resolveAnnotationComposerSession(),
    });
    ctx.wireTranscriptPreviewAnnotationScope(project, 'about:blank');
    attachTranscriptBrowserTabsExtracted(ctx, project, summary, host);
    ctx.host.transcriptEmbeddedPreview.root.classList.add('theia-mod-empty-preview');
    const input = ctx.host.transcriptEmbeddedPreview.root.querySelector<HTMLInputElement>('.theia-mini-browser-url-field input');
    if (input) {
        input.value = '';
        input.placeholder = nls.localize('qaap/mobileProjects/previewUrlPlaceholder', 'Enter a URL');
    }
    // Play control lives in the Work Hub header (left of Change view). Keep the empty frame
    // chrome clear so the iframe URL field stays the only content affordance here.
    ctx.host.transcriptEmbeddedPreview.root.querySelector('.theia-mobile-transcript-preview-empty-overlay')?.remove();
    ctx.syncHeaderPreviewRunButton(project, summary);
    ctx.annotateEmptyPreviewWhenNotRunnable(project, summary);
    renderEmptyPreviewRunHintExtracted(ctx, project, summary);
    ctx.updateTranscriptPreviewLaunchStatus();
}

export function updateTranscriptPreviewLaunchStatusExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext): void {
    const root = ctx.host.transcriptEmbeddedPreview?.root;
    const frameSlot = root?.querySelector<HTMLElement>('.qaap-preview-frame-slot');
    const bootstrapState = ctx.host.projectBootstrap?.getStateSnapshot();
    const requestActive = ctx.host.transcriptPreviewRequestRunning || ctx.host.transcriptPreviewRequestPending;
    const failed = bootstrapState?.phase === 'install-failed' || bootstrapState?.phase === 'run-failed';
    let overlay = frameSlot?.querySelector<HTMLElement>('.theia-mobile-transcript-preview-launch-overlay');
    // The bootstrap state is shared by every project, so an overlay drawn for the previous project
    // must not survive a project switch (it would show that project's "Preview could not start").
    const projectId = ctx.transcriptPreviewProjectId ?? '';
    if (overlay && overlay.dataset.projectId !== projectId) {
        overlay.remove();
        overlay = undefined;
    }
    // The app picker was dismissed without a choice: say so instead of leaving the frame blank.
    const awaitingAppChoice = !requestActive && !failed && projectId !== ''
        && ctx.transcriptPreviewAppPickerCancelledProjectId === projectId;
    if (!frameSlot || root?.classList.contains(USER_NAVIGATED_PREVIEW_CLASS)
        || (!requestActive && !(failed && overlay) && !awaitingAppChoice)) {
        overlay?.remove();
        return;
    }
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.className = 'theia-mobile-transcript-preview-launch-overlay';
        overlay.dataset.projectId = projectId;
        frameSlot.append(overlay);
    }

    const showFailure = !requestActive && failed;
    const showAppChoice = awaitingAppChoice;
    const status = document.createElement('div');
    status.className = 'theia-mobile-transcript-preview-launch-card';
    status.setAttribute('role', showFailure ? 'alert' : 'status');
    status.setAttribute('aria-live', showFailure ? 'assertive' : 'polite');
    if (!showFailure && !showAppChoice) {
        status.setAttribute('aria-busy', 'true');
        const spinner = document.createElement('span');
        spinner.className = 'codicon codicon-loading theia-mobile-transcript-preview-launch-spinner';
        spinner.setAttribute('aria-hidden', 'true');
        status.append(spinner);
    }
    const title = document.createElement('div');
    title.className = 'theia-mobile-transcript-preview-launch-title';
    const detail = document.createElement('p');
    detail.className = 'theia-mobile-transcript-preview-launch-detail';
    if (showFailure) {
        title.textContent = nls.localize('qaap/mobileProjects/previewLaunchFailedTitle', 'Preview could not start');
        // The hint stays when the error carries no printable log, so the overlay never shows an empty detail.
        detail.textContent = formatPreviewLaunchFailureDetail(bootstrapState?.error)
            ?? nls.localize(
                'qaap/mobileProjects/previewLaunchFailedHint',
                'The app stopped before it was ready. Check the Dev terminal, then try again.',
            );
        status.append(title, detail);
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'theia-mobile-transcript-preview-launch-retry';
        if (ctx.host.projectBootstrap?.canBuildAndStartPreview()) {
            // A missing build is never built implicitly (it can take minutes and the workspace's
            // memory): retrying would fail the same way, so the action is the explicit build.
            retry.textContent = nls.localize('qaap/mobileProjects/previewLaunchBuildAndStart', 'Build and start');
            retry.addEventListener('click', () => {
                void ctx.host.projectBootstrap?.buildAndStartPreview();
            });
        } else {
            retry.textContent = nls.localize('qaap/mobileProjects/previewLaunchRetry', 'Try again');
            retry.addEventListener('click', () => {
                const project = ctx.host.transcriptOpenProject;
                const summary = ctx.host.transcriptOpenSummary;
                if (project && summary) {
                    void ctx.requestTranscriptPreview(project, summary, {
                        revealPreviewTab: true,
                        allowAgentFallback: false,
                    });
                }
            });
        }
        status.append(retry);
    } else if (showAppChoice) {
        title.textContent = nls.localize('qaap/projectBootstrap/appPickerCancelledTitle', 'Choose an app to preview');
        detail.textContent = nls.localize(
            'qaap/projectBootstrap/appPickerCancelledHint',
            'This repository has several apps. Pick the one Qaap should run.',
        );
        status.append(title, detail);
        const choose = document.createElement('button');
        choose.type = 'button';
        choose.className = 'theia-mobile-transcript-preview-launch-retry';
        choose.textContent = nls.localize('qaap/projectBootstrap/appPickerChoose', 'Choose app');
        choose.addEventListener('click', () => {
            const project = ctx.host.transcriptOpenProject;
            const summary = ctx.host.transcriptOpenSummary;
            if (project && summary) {
                void ctx.requestTranscriptPreview(project, summary, {
                    revealPreviewTab: true,
                    allowAgentFallback: false,
                });
            }
        });
        status.append(choose);
    } else {
        const phase = bootstrapState?.phase;
        if (phase === 'installing') {
            title.textContent = nls.localize(
                'qaap/mobileProjects/previewLaunchInstalling',
                'Installing dependencies…',
            );
            detail.textContent = nls.localize(
                'qaap/mobileProjects/previewLaunchInstallHint',
                'The first launch can take a little longer. The preview will open automatically when installation finishes.',
            );
        } else if (phase === 'starting' && (bootstrapState?.previewReadiness === 'waiting-for-server' || bootstrapState?.previewReadiness === 'compiling')) {
            title.textContent = nls.localize(
                'qaap/mobileProjects/previewLaunchBuilding',
                'Building your preview…',
            );
            detail.textContent = bootstrapState.previewReadiness === 'compiling'
                ? nls.localize(
                    'qaap/projectBootstrap/previewCompiling',
                    'The app is compiling its first page. Large apps can take a minute or two.',
                )
                : nls.localize(
                    'qaap/mobileProjects/previewLaunchBuildHint',
                    'Waiting for the app to respond. This view will update automatically.',
                );
        } else if (phase === 'running') {
            title.textContent = nls.localize(
                'qaap/mobileProjects/previewLaunchOpening',
                'Opening your app…',
            );
            detail.textContent = nls.localize(
                'qaap/mobileProjects/previewLaunchOpenHint',
                'The server is responding. Loading the preview now.',
            );
        } else {
            title.textContent = nls.localize(
                'qaap/mobileProjects/previewLaunchPreparing',
                'Preparing your preview…',
            );
            detail.textContent = nls.localize(
                'qaap/mobileProjects/previewLaunchPrepareHint',
                'Detecting the app and starting it. The preview will appear here automatically.',
            );
        }
        status.append(title, detail);
    }
    overlay.replaceChildren(status);
    const openProject = ctx.host.transcriptOpenProject;
    const openSummary = ctx.host.transcriptOpenSummary;
    if (openProject && openSummary) {
        renderEmptyPreviewRunHintExtracted(ctx, openProject, openSummary);
    }
}

/** Bootstrap facts the empty Browser state needs; structural so the gate stays a pure function. */
export interface EmptyPreviewRunSnapshot {
    readonly phase?: string;
    readonly previewUrl?: string;
    readonly descriptor?: {
        readonly name: string;
        readonly devCommand?: string;
        readonly rootUri: { toString(): string };
        readonly previewRootUri?: { toString(): string };
    };
}

/**
 * Name of the runnable app the empty Browser state should offer to run, or `undefined` when the
 * state must stay untouched: a URL is loaded or a preview is starting, the bootstrap is not
 * `ready-to-run` with a dev command, or the bootstrap descriptor belongs to another root (the
 * bootstrap is scoped to the active workspace, not to this project).
 */
export function resolveEmptyPreviewRunAppName(snapshot: EmptyPreviewRunSnapshot | undefined, expectedRootUri: string | undefined,
    requestActive: boolean): string | undefined {
    const descriptor = snapshot?.descriptor;
    if (requestActive || snapshot?.previewUrl || snapshot?.phase !== 'ready-to-run'
        || !descriptor?.devCommand || !expectedRootUri) {
        return undefined;
    }
    const ownsRoot = descriptor.rootUri.toString() === expectedRootUri
        || descriptor.previewRootUri?.toString() === expectedRootUri;
    const name = descriptor.name.trim();
    return ownsRoot && name ? name : undefined;
}

/**
 * The Browser view renders from its own probes, so a bootstrap transition for the project on screen
 * (starting, running on a URL, failed) never reached it: a project switch left the Run card or the
 * previous project's frame up. Re-render the active project's preview, then re-evaluate the Run card,
 * which only reads a `ready-to-run` bootstrap.
 */
export function refreshPreviewForBootstrapChangeExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, state: QaapBootstrapStateChange): void {
    const projectId = ctx.transcriptPreviewProjectId;
    const project = projectId ? ctx.host.projects.find(candidate => candidate.id === projectId) : undefined;
    const summary = ctx.host.transcriptOpenSummary;
    if (!project || !summary || ctx.host.transcriptOpenProject?.id !== project.id
        || ctx.host.executionSurfaceTabsUi.activeExecutionTab(project) !== 'preview') {
        return;
    }
    // Bootstrap emits often (dev-server output, readiness). React only when the phase, readiness or URL moved.
    const key = [project.id, state.phase, state.previewReadiness ?? '', state.previewUrl ?? ''].join('|');
    if (key === ctx.lastBootstrapPreviewKey) {
        return;
    }
    ctx.lastBootstrapPreviewKey = key;
    // The frame already shows this project's running URL: never reassign its src or remount it.
    if (state.phase === 'running' && state.previewUrl && ctx.getTranscriptEmbeddedPreviewUrl() === state.previewUrl) {
        return;
    }
    ctx.renderPreviewTab(project, summary);
    renderEmptyPreviewRunHintExtracted(ctx, project, summary);
    ctx.updateTranscriptPreviewLaunchStatus();
}

/**
 * Empty Browser state for a runnable project: names the app and offers the same «Run app» action
 * as the composer quick action. Replaces only its own card, never the "no runnable app" overlay.
 */
export function renderEmptyPreviewRunHintExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): void {
    const root = ctx.host.transcriptEmbeddedPreview?.root;
    const frameSlot = root?.querySelector<HTMLElement>('.qaap-preview-frame-slot')
        ?? root?.querySelector<HTMLElement>('.qaap-preview-content-area');
    if (!root || !frameSlot || !root.classList.contains('theia-mod-empty-preview')) {
        return;
    }
    frameSlot.querySelector(`.${PREVIEW_RUN_HINT_CLASS}`)?.remove();
    if (ctx.host.transcriptOpenProject && ctx.host.transcriptOpenProject.id !== project.id) {
        return;
    }
    const rootPath = ctx.resolveRunnableTranscriptProjectRoot(project, summary);
    const requestActive = ctx.host.transcriptPreviewRequestRunning || ctx.host.transcriptPreviewRequestPending;
    const appName = resolveEmptyPreviewRunAppName(
        ctx.host.projectBootstrap?.getStateSnapshot(),
        rootPath ? FileUri.create(rootPath).toString() : undefined,
        requestActive,
    );
    if (!appName) {
        return;
    }
    const overlay = document.createElement('div');
    overlay.className = `theia-mobile-transcript-preview-empty-overlay theia-mod-status ${PREVIEW_RUN_HINT_CLASS}`;
    const wrap = document.createElement('div');
    wrap.className = 'theia-mobile-transcript-preview-empty';
    const note = document.createElement('div');
    note.className = 'theia-mobile-transcript-preview-ready';
    const hint = document.createElement('p');
    hint.className = 'theia-mobile-transcript-preview-ready-hint';
    hint.textContent = nls.localize('qaap/projectBootstrap/browserEmptyRunHint', 'Run {0} to preview it here.', appName);
    const run = document.createElement('button');
    run.type = 'button';
    run.className = 'theia-mobile-transcript-preview-launch-retry';
    run.textContent = nls.localize('qaap/projectBootstrap/runPreview', 'Run & Preview');
    run.addEventListener('click', () => {
        void ctx.host.transcriptStickyComposerUi?.launchComposerDevPreview(project, summary);
    });
    note.append(hint, run);
    wrap.append(note);
    overlay.append(wrap);
    frameSlot.append(overlay);
}

export function annotateEmptyPreviewWhenNotRunnableExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): void {
    const rootPath = ctx.resolveRunnableTranscriptProjectRoot(project, summary);
    const bootstrap = ctx.host.projectBootstrap;
    const frameSlot = ctx.host.transcriptEmbeddedPreview?.root.querySelector<HTMLElement>('.qaap-preview-frame-slot')
        ?? ctx.host.transcriptEmbeddedPreview?.root.querySelector<HTMLElement>('.qaap-preview-content-area');
    if (!frameSlot || !rootPath || typeof bootstrap?.describeRunnableApp !== 'function') {
        return;
    }
    void bootstrap.describeRunnableApp(FileUri.create(rootPath)).then(result => {
        if (result.runnable || !frameSlot.isConnected
            || ctx.host.transcriptPreviewRequestRunning || ctx.host.transcriptPreviewRequestPending) {
            return;
        }
        if (ctx.host.transcriptOpenProject && ctx.host.transcriptOpenProject.id !== project.id) {
            return;
        }
        frameSlot.querySelector('.theia-mobile-transcript-preview-empty-overlay')?.remove();
        const overlay = document.createElement('div');
        overlay.className = 'theia-mobile-transcript-preview-empty-overlay theia-mod-status';
        const wrap = document.createElement('div');
        wrap.className = 'theia-mobile-transcript-preview-empty';
        const note = document.createElement('div');
        note.className = 'theia-mobile-transcript-preview-ready';
        const title = document.createElement('div');
        title.className = 'theia-mobile-transcript-preview-ready-title';
        title.textContent = nls.localize('qaap/mobileProjects/previewNoApp', 'This repository does not have a runnable app yet');
        const detail = document.createElement('p');
        detail.className = 'theia-mobile-transcript-preview-ready-hint';
        detail.textContent = result.hint
            ?? nls.localize(
                'qaap/mobileProjects/previewNoAppHint',
                'No package.json or index.html was found. Ask the agent to generate the app, or upload the project code to this repository.',
            );
        note.append(title, detail);
        wrap.append(note);
        overlay.append(wrap);
        frameSlot.append(overlay);
        ctx.syncHeaderPreviewRunButton(project, summary);
    }).catch(() => undefined);
}

export function resolveRunnableTranscriptProjectRootExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): string | undefined {
    const projectCwd = ctx.host.projectsService.getProjectCwd(project);
    if (projectCwd && !isQaapWorkspaceContainerPath(projectCwd)) {
        return resolveThreadPreviewRoot(summary, projectCwd);
    }
    const sessionCwd = summary.cwd;
    if (sessionCwd
        && isTranscriptWorkspaceFilesystemPath(sessionCwd)
        && !isQaapWorkspaceContainerPath(sessionCwd)) {
        return sessionCwd;
    }
    return undefined;
}

export function resolveTranscriptProjectCwdExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): string | undefined {
    const resolved = resolveTranscriptWorkspaceCwd({
        summary,
        projectCwd: ctx.host.projectsService.getProjectCwd(project),
        preparedCwd: ctx.host.preparedCwdByProjectId.get(project.id),
    });
    if (resolved) {
        return resolved;
    }
    const workspaceCwd = ctx.host.projectsService.getCurrentWorkspaceCwd();
    if (
        workspaceCwd
        && !isQaapWorkspaceContainerPath(workspaceCwd)
        && ctx.host.projectsService.projectMatchesCurrentWorkspace(project)
    ) {
        return workspaceCwd;
    }
    const fromOpenSummary = ctx.host.transcriptOpenSummary?.cwd;
    if (
        fromOpenSummary
        && isTranscriptWorkspaceFilesystemPath(fromOpenSummary)
        && !isQaapWorkspaceContainerPath(fromOpenSummary)
    ) {
        return fromOpenSummary;
    }
    return undefined;
}

export function resolveTranscriptWorkspaceKeyExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): TranscriptWorkspaceSurfaceKey | undefined {
    const cwd = ctx.resolveTranscriptProjectCwd(project, summary);
    if (!cwd) {
        return undefined;
    }
    const terminalServices = ctx.host.createTranscriptTerminalViewServices?.();
    const resolved = terminalServices ? terminalServices.resolveCwd(cwd) : cwd;
    return ctx.resolveProjectScopedWorkspaceKey(project, resolved, summary.id);
}

export function resolveProjectScopedWorkspaceKeyExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
    resolvedPath: string,
    conversationId?: string,): TranscriptWorkspaceSurfaceKey {
    return resolveProjectScopedWorkspaceKeyHelper(project, resolvedPath, conversationId);
}

function renderTranscriptFilesUnavailableNote(ctx: MobileProjectsTranscriptSurfacesUiContext, host: HTMLElement): void {
    ctx.detachTranscriptFilesFromHost();
    host.replaceChildren();
    const note = document.createElement('div');
    note.className = 'theia-mobile-transcript-files-note';
    note.textContent = nls.localize(
        'qaap/mobileProjects/filesUnavailable',
        'Open or clone this project to browse its files.',
    );
    host.append(note);
}

export function ensureTranscriptFilesTabExtracted(
    ctx: MobileProjectsTranscriptSurfacesUiContext,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    requestedMode?: TranscriptFilesViewMode,
): void {
    void ensureTranscriptSurfaceCss();
    const host = ctx.executionFilesHost();
    if (!host) {
        return;
    }
    const workspaceKey = ctx.resolveTranscriptWorkspaceKey(project, summary);
    if (!workspaceKey) {
        const workspaceCwd = ctx.host.projectsService.getCurrentWorkspaceCwd();
        if (
            workspaceCwd
            && !isQaapWorkspaceContainerPath(workspaceCwd)
            && ctx.host.projectsService.projectMatchesCurrentWorkspace(project)
        ) {
            ctx.host.preparedCwdByProjectId.set(project.id, workspaceCwd);
            ctx.ensureTranscriptFilesTab(project, summary, requestedMode);
            return;
        }
    }
    if (!workspaceKey && project.github && ctx.host.projectsService) {
        void ctx.host.projectsService.prepareProjectCwd(project).then(prepared => {
            const activeTab = ctx.host.executionSurfaceTabsUi.activeExecutionTab(project);
            if (!prepared || !ctx.executionFilesHost()?.isConnected || (activeTab !== 'files' && activeTab !== 'review')) {
                return;
            }
            ctx.host.preparedCwdByProjectId.set(project.id, prepared);
            ctx.ensureTranscriptFilesTab(project, summary, requestedMode);
        });
    }
    if (!workspaceKey) {
        renderTranscriptFilesUnavailableNote(ctx, host);
        return;
    }
    if (ctx.host.transcriptFilesAttachedKey === workspaceKey && host.querySelector('.theia-mobile-transcript-files')) {
        const attached = ctx.host.transcriptWorkspaceSurfaces.peekFiles(workspaceKey);
        if (attached) {
            // Keep the visible mount most-recently-used so LRU eviction never disposes it.
            ctx.host.transcriptWorkspaceSurfaces.setFiles(workspaceKey, attached);
            attached.refreshIfEmpty?.();
        }
        const pendingMode = readPendingTranscriptFilesViewMode();
        if (requestedMode) {
            clearPendingTranscriptFilesViewMode();
            attached?.setViewMode?.(requestedMode);
        } else if (pendingMode) {
            clearPendingTranscriptFilesViewMode();
            attached?.setViewMode?.(pendingMode);
        }
        ctx.syncHeaderFilesMoreButton(project, summary);
        ctx.syncHeaderViewModeSwitch(project, summary);
        return;
    }
    ctx.detachTranscriptFilesFromHost();
    const cwd = ctx.resolveTranscriptProjectCwd(project, summary);
    const services = ctx.host.createTranscriptFilesViewServices?.();
    if (!cwd || !services) {
        renderTranscriptFilesUnavailableNote(ctx, host);
        return;
    }
    const wrappedServices: TranscriptFilesViewServices = {
        ...services,
        renderMarkdownPreview: services.renderMarkdownPreview
            ? (resourcePath, markdown) => services.renderMarkdownPreview!(
                resourcePath,
                ctx.host.transcriptMessagesUi.cleanTranscriptDisplayText(markdown),
            )
            : undefined,
        canShowChanges: Boolean(ctx.host.createDiffReviewWidget),
        mountChangesView: ctx.host.createDiffReviewWidget
            ? async (changesHost: HTMLElement): Promise<void> => {
                if (!changesHost.isConnected || changesHost.hidden) {
                    return;
                }
                // A restored Changes view can invoke this callback while the files mount
                // is still being assigned. Yield once so the header relocation has a
                // concrete mount to target.
                await Promise.resolve();
                // The Changes view has no History toggle or panel: its header row stays for the diff
                // toolbar alone (the scope picker covers what the history panel was used for).
                const chrome = createTranscriptReviewChrome(changesHost, false);
                const { diffHost } = chrome;
                chrome.historyToggleHost.remove();
                chrome.historyResizeHandle.remove();
                chrome.historyPanel.remove();
                ctx.host.transcriptReviewDiffHost = diffHost;
                const rootUri = FileUri.create(cwd).toString();
                if (!ctx.host.diffReviewWidget) {
                    ctx.host.diffReviewWidget = await ctx.host.createDiffReviewWidget!();
                }
                if (!changesHost.isConnected || changesHost.hidden || ctx.host.transcriptReviewDiffHost !== diffHost) {
                    return;
                }
                ctx.host.diffReviewWidget.enableTranscriptEmbed({ externalChrome: true });
                ctx.host.diffReviewWidget.node.classList.add('theia-mobile-transcript-diff-embed');
                ctx.host.diffReviewWidget.setTranscriptAgentFeedbackHandler(async () => {
                    /* project-level — use composer */
                });
                ctx.host.diffReviewWidget.setTranscriptCloseHandler(() => {
                    mount?.setViewMode?.('files');
                });
                ctx.host.attachDiffReviewWidget(diffHost);
                ctx.host.diffReviewWidget.setRepositoryContext({
                    rootUri,
                    rootFsPath: cwd,
                    isActiveWorkspace: ctx.host.projectsService.projectMatchesCurrentWorkspace(project),
                    // This Changes tab belongs to one conversation: measure it against that task's baseline.
                    baselineCommit: summary.baselineCommit,
                    conversationId: summary.id,
                });
                ctx.host.diffReviewWidget.setPublishProvider(
                    readiness => ctx.host.transcriptStickyComposerUi.resolvePublishCommittedWork(project, summary, readiness),
                    readiness => ctx.host.transcriptStickyComposerUi.onPublishReadinessRead(project, summary, readiness),
                );
                ctx.host.diffReviewWidget.setCommitReadinessProvider(
                    () => ({
                        checksLoading: ctx.host.verifyChecksLoading,
                        running: ctx.host.verifyRunning,
                        results: ctx.host.verifyResults ?? [],
                    }),
                    () => {
                        invalidateVerifyWorkspaceSnapshots(ctx.host.verifyResults ?? []);
                    },
                );
            }
            : undefined,
        unmountChangesView: ctx.host.createDiffReviewWidget
            ? (): void => {
                ctx.detachTranscriptReviewWidget();
            }
            : undefined,
    };
    let mount = ctx.host.transcriptWorkspaceSurfaces.peekFiles(workspaceKey);
    if (!mount) {
        // Seed the one-shot mount mode before a fresh cached view resolves its
        // initial state, so a stale sessionStorage value cannot win.
        if (requestedMode) {
            writePendingTranscriptFilesViewMode(requestedMode);
        }
        const stash = document.createElement('div');
        stash.className = 'theia-mobile-transcript-files-staging';
        stash.hidden = true;
        stash.setAttribute('aria-hidden', 'true');
        document.body.append(stash);
        mount = mountTranscriptFilesView(stash, cwd, wrappedServices);
        ctx.host.transcriptWorkspaceSurfaces.setFiles(workspaceKey, mount);
    } else {
        // Cached mount — consume any pending view-mode flag set by a
        // 'review' → 'files' redirect so the switch updates on re-attach.
        ctx.host.transcriptWorkspaceSurfaces.setFiles(workspaceKey, mount);
        mount.refreshIfEmpty?.();
        const pendingMode = readPendingTranscriptFilesViewMode();
        if (requestedMode) {
            clearPendingTranscriptFilesViewMode();
            mount.setViewMode?.(requestedMode);
        } else if (pendingMode) {
            clearPendingTranscriptFilesViewMode();
            mount.setViewMode?.(pendingMode);
        }
    }
    host.replaceChildren();
    host.append(mount.root);
    ctx.host.transcriptFilesAttachedKey = workspaceKey;
    ctx.syncHeaderFilesMoreButton(project, summary);
    ctx.syncHeaderViewModeSwitch(project, summary);
    mount.root.querySelector<HTMLElement>('.theia-mobile-transcript-files-preview-body')
        ?.dispatchEvent(new Event('resize'));
    window.dispatchEvent(new Event('resize'));
}

export async function revealTranscriptFileExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    filePath: string,): Promise<void> {
    const trimmed = filePath.trim();
    if (!trimmed) {
        return;
    }
    ctx.host.executionSurfaceTabsUi.selectTranscriptTab('files', project, summary);
    ctx.ensureTranscriptFilesTab(project, summary, 'files');
    const workspaceKey = ctx.resolveTranscriptWorkspaceKey(project, summary);
    if (!workspaceKey) {
        return;
    }
    const mount = ctx.host.transcriptWorkspaceSurfaces.peekFiles(workspaceKey);
    if (!mount?.revealFilePath) {
        return;
    }
    try {
        await mount.revealFilePath(trimmed);
    } catch (error) {
        console.warn('[qaap-mobile-shell] Failed to reveal transcript file in Files preview:', error);
        ctx.host.messageService?.error(
            nls.localize('qaap/mobileProjects/transcriptOpenFileFailed', 'Could not open {0}', trimmed),
        );
    }
}

export async function revealTranscriptReviewFileExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    filePath: string,): Promise<void> {
    const trimmed = filePath.trim();
    if (!trimmed) {
        return;
    }
    ctx.host.executionSurfaceTabsUi.selectTranscriptTab('review', project, summary);
    // Changes is the files surface in Changes mode, which mounts the review widget itself. Mounting it
    // here again moved it into the hidden legacy review host and left the panel empty, so only wait for
    // the widget to be on screen, then focus the file (it queues the focus while the list loads).
    const widget = await waitForVisibleTranscriptReviewWidget(ctx);
    if (!widget?.focusTranscriptReviewFile(trimmed)) {
        console.warn('[qaap-mobile-shell] Review file not found in diff list:', trimmed);
    }
}

const REVIEW_WIDGET_VISIBLE_WAIT_MS = 1500;

async function waitForVisibleTranscriptReviewWidget(
    ctx: MobileProjectsTranscriptSurfacesUiContext,
): Promise<MobileProjectsTranscriptSurfacesUiContext['host']['diffReviewWidget']> {
    const deadline = Date.now() + REVIEW_WIDGET_VISIBLE_WAIT_MS;
    for (;;) {
        const widget = ctx.host.diffReviewWidget;
        if (widget?.node.isConnected && widget.node.getClientRects().length > 0) {
            return widget;
        }
        if (Date.now() >= deadline) {
            return widget;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
    }
}

/** How long to wait for the Browser surface (drawer / right panel) to show before opening the link. */
const OPEN_URL_PREVIEW_MOUNT_WAIT_MS = 2500;

/**
 * Opens any http(s) URL (e.g. a link in the chat) in the transcript's own Browser surface: reveals
 * it and loads the URL in a browser tab. While the project preview tab is active the link opens in a
 * new tab (the last extra tab once at the cap), so the dev preview is never hijacked; while an extra
 * tab is active, that tab navigates. Pages that refuse framing get the blocked-frame card with
 * "Open in new tab". The URL never becomes the project's preview URL. Returns false when there is
 * no Browser surface to open it in.
 */
export async function openUrlInTranscriptBrowserExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    url: string,): Promise<boolean> {
    ctx.host.transcriptPreviewSuppressedByUser = false;
    ctx.host.executionSurfaceTabsUi.setExecutionSurfaceTab(project, 'preview');
    ctx.host.executionSurfaceTabsUi.showOnlyExecutionSurfaceTab?.('preview');
    ctx.host.executionSurfaceTabsUi.selectTranscriptTab?.('preview', project, summary);
    // Narrow layouts show Browser in the full-screen execution drawer (what "Change view → Browser"
    // opens); wide layouts show it inline and ignore this.
    ctx.host.executionSurfaceTabsUi.openExecutionSurfaceSidebarWhenReady?.('preview', project, summary, 'transcript');
    // The drawer / Browser surface mounts a moment after the switch: wait for a connected, visible
    // surface first so the tab is created where the user will see it.
    const deadline = Date.now() + OPEN_URL_PREVIEW_MOUNT_WAIT_MS;
    const visibleHost = (): HTMLElement | undefined => {
        const host = ctx.executionPreviewHost();
        const surface = host?.parentElement ?? host;
        return host?.isConnected && surface && surface.getClientRects().length > 0 ? host : undefined;
    };
    let host = visibleHost();
    while (!host && Date.now() < deadline) {
        await new Promise<void>(resolve => window.setTimeout(resolve, 100));
        host = visibleHost();
    }
    host ??= ctx.executionPreviewHost();
    if (!host) {
        return false;
    }
    const routed = transcriptBrowserTabForOpenUrlExtracted(ctx, project, summary, host);
    const target = await resolveTranscriptTypedPreviewUrlExtracted(ctx, summary, url) ?? url;
    if (routed) {
        await ctx.browserTabs.navigateTab(routed.scopeId, routed.tab.id, target);
        return true;
    }
    // A host without the tab layout: fall back to the single embedded chrome.
    let chrome = ctx.host.transcriptEmbeddedPreview;
    if (!chrome?.root.isConnected || !host.contains(chrome.root)) {
        mountTranscriptEmptyPreviewExtracted(ctx, host, project, summary);
        chrome = ctx.host.transcriptEmbeddedPreview;
    }
    if (!chrome) {
        return false;
    }
    chrome.root.classList.remove('theia-mod-empty-preview');
    chrome.root.classList.add(USER_NAVIGATED_PREVIEW_CLASS);
    chrome.root.querySelector('.theia-mobile-transcript-preview-empty-overlay')?.remove();
    await chrome.navigate(target);
    return true;
}
