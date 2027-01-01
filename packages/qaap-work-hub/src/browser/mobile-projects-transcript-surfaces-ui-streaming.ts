import { attachTranscriptBrowserTabsExtracted, bindTranscriptBrowserPagesExtracted } from './mobile-projects-transcript-surfaces-ui-browser-tabs';
import type { MobileProjectsTranscriptSurfacesUiContext } from './mobile-projects-transcript-surfaces-ui-context';
import { stripQaapPreviewCacheBustParam } from '@theia/qaap-shared-core/lib/common/qaap-preview-feedback-transcript';
import { resolveTranscriptTypedPreviewUrlExtracted } from './mobile-projects-transcript-surfaces-ui-tool-pills';
// Extracted from mobile-projects-transcript-surfaces-ui.ts

import { nls } from '@theia/core/lib/common/nls';
import { invalidateVerifyWorkspaceSnapshots } from '@theia/qaap-diff-review/lib/common/qaap-verify-commit-readiness';
import { FileUri } from '@theia/core/lib/common/file-uri';
import {
    mountEmbeddedAgentPreviewChrome,
} from '@theia/qaap-adapters/lib/browser/qaap-agent-preview-chrome';
import { normalizePreviewUrlForSameOrigin } from '@theia/qaap-adapters/lib/browser/qaap-preview-url-utils';
import { isQaapPreviewUrlFromAnotherBackend } from '@theia/qaap-shared-core/lib/common/qaap-dev-preview';
import { resolveTranscriptPreviewOpenUrl } from '@theia/qaap-transcript/lib/browser/qaap-transcript-preview-effective-url';
import {
    isDirtyWorkspaceCancelled,
    type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { reconcileAgentApprovalPolicyId } from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-approval-policy';
import {
    buildQaapPreviewId,
    type QaapPreviewIdentity,
} from '@theia/qaap-shared-core/lib/common/qaap-preview-identity';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { createTranscriptReviewChrome } from '@theia/qaap-transcript/lib/browser/qaap-transcript-review-chrome';

export async function mountTranscriptReviewWidgetExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,): Promise<void> {
        const host = ctx.host.transcriptReviewHost;
        if (!host || !ctx.host.createDiffReviewWidget) {
            return;
        }
        const cwd = summary.cwd ?? ctx.host.projectsService.getProjectCwd(project);
        if (!cwd) {
            host.replaceChildren();
            const note = document.createElement('div');
            note.className = 'theia-mobile-transcript-review-note';
            note.textContent = nls.localize(
                'qaap/mobileProjects/reviewUnavailable',
                'Review is unavailable for this conversation (no workspace path).',
            );
            host.append(note);
            return;
        }
        const chrome = createTranscriptReviewChrome(
            host,
            ctx.host.transcriptHistoryPanelOpen,
            ctx.host.transcriptHistoryPanelHeightPx,
        );
        const { diffHost, historyToggleHost, historyResizeHandle, historyPanel } = chrome;
        ctx.host.transcriptReviewDiffHost = diffHost;
        ctx.host.transcriptHistoryRoot = cwd;
        ctx.transcriptHistoryUi.installTranscriptHistoryResize(historyResizeHandle, historyPanel, host);

        // A VPS task's summary.cwd is authoritative and can point at an isolated worktree.
        const rootUri = FileUri.create(cwd).toString();
        if (!ctx.host.diffReviewWidget) {
            ctx.host.diffReviewWidget = await ctx.host.createDiffReviewWidget();
        }
        if (ctx.host.transcriptReviewHost !== host || !diffHost.isConnected) {
            return;
        }
        ctx.host.diffReviewWidget.enableTranscriptEmbed({ externalChrome: true });
        ctx.host.diffReviewWidget.node.classList.add('theia-mobile-transcript-diff-embed');
        ctx.host.diffReviewWidget.setTranscriptAgentFeedbackHandler(async message => {
            await ctx.submitTranscriptReviewFeedback(project, summary, message);
        });
        ctx.host.diffReviewWidget.setTranscriptCloseHandler(() => {
            ctx.host.executionSurfaceTabsUi.selectTranscriptTab('messages', project, summary);
        });
        ctx.host.attachDiffReviewWidget(diffHost);
        ctx.host.diffReviewWidget.setRepositoryContext({
            rootUri,
            rootFsPath: cwd,
            isActiveWorkspace: ctx.host.projectsService.projectMatchesCurrentWorkspace(project),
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
        ctx.transcriptHistoryUi.renderTranscriptHistoryToggle(historyToggleHost, historyPanel, historyResizeHandle, cwd);
        ctx.transcriptHistoryUi.renderTranscriptHistoryPanel(historyPanel, cwd);
}

export async function submitTranscriptReviewFeedbackExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        message: string,): Promise<void> {
        const chatHost = ctx.host.transcriptChatHost;
        if (!chatHost) {
            return;
        }
        try {
            await ctx.host.submitTranscriptViaBackendConversation(project, summary, message, {
                selectedAgentId: ctx.host.transcriptComposerUi.resolveTranscriptComposerPinnedAgentId(project, summary),
                modeId: ctx.host.transcriptComposerModeId,
                approvalPolicyId: reconcileAgentApprovalPolicyId(
                    ctx.host.transcriptComposerApprovalPolicyId,
                    summary.cwd,
                ),
            });
            ctx.host.executionSurfaceTabsUi.selectTranscriptTab('messages', project, summary);
        } catch (error) {
            if (isDirtyWorkspaceCancelled(error)) {
                // Cancelled on the dirty-workspace dialog: nothing was sent, so there is nothing to report.
                return;
            }
            ctx.host.messageService?.error(error instanceof Error ? error.message : String(error));
        }
}

export function detachTranscriptReviewWidgetExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext): void {
        const diffHost = ctx.host.transcriptReviewDiffHost;
        if (ctx.host.diffReviewWidget?.isAttached && diffHost?.contains(ctx.host.diffReviewWidget.node)) {
            ctx.host.detachDiffReviewWidgetFromHost();
            ctx.host.diffReviewWidget.node.classList.remove('theia-mobile-transcript-diff-embed');
        }
        ctx.host.diffReviewWidget?.setTranscriptAgentFeedbackHandler(undefined);
        ctx.host.diffReviewWidget?.setTranscriptCloseHandler(undefined);
        ctx.host.diffReviewWidget?.setReviewStatsChangeHandler(undefined);
        ctx.host.transcriptReviewDiffHost = undefined;
        ctx.host.transcriptReviewChecksHost = undefined;
        ctx.host.transcriptHistoryRoot = undefined;
        ctx.host.transcriptHistoryLoading = false;
}

export function getOrCreateOffscreenPreviewHostExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext): HTMLElement {
        if (!ctx.offscreenPreviewHostElement) {
            const host = document.createElement('div');
            host.id = 'qaap-preview-offscreen-host';
            host.style.display = 'none';
            document.body.appendChild(host);
            ctx.offscreenPreviewHostElement = host;
        }
        return ctx.offscreenPreviewHostElement;
}

export function disposeTranscriptEmbeddedPreviewExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, conversationScopeId?: string): void {
        const targetScopeId = conversationScopeId ?? ctx.transcriptPreviewConversationScopeId;
        const disposesVisiblePreview = conversationScopeId === undefined
            || conversationScopeId === ctx.transcriptPreviewConversationScopeId;
        ctx.stopTranscriptPreviewIdentityWatch();
        if (targetScopeId) {
            const cached = ctx.embeddedPreviewByConversationScopeId.get(targetScopeId);
            if (cached) {
                cached.dispose();
                ctx.embeddedPreviewByConversationScopeId.delete(targetScopeId);
            }
            const visible = ctx.host.transcriptEmbeddedPreview;
            if (disposesVisiblePreview && visible && visible !== cached) {
                // Empty preview chrome is not stored in the per-conversation cache. Dispose it
                // explicitly when a stale scope id remains from the last real preview; otherwise
                // every superseded-preview retry leaves its inspector listeners attached.
                visible.dispose();
            }
            if (visible === cached || (disposesVisiblePreview && visible)) {
                ctx.host.transcriptEmbeddedPreview = undefined;
            }
            if (disposesVisiblePreview) {
                ctx.transcriptPreviewConversationScopeId = undefined;
            }
            ctx.setMountedPreviewUrl(targetScopeId, undefined);
        } else if (ctx.host.transcriptEmbeddedPreview) {
            ctx.host.transcriptEmbeddedPreview.dispose();
            ctx.host.transcriptEmbeddedPreview = undefined;
        }
}

export function disposePreviewForConversationExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, summary: Pick<QaapAgentConversationSummaryDTO, 'id'>): void {
        const scopeId = ctx.previewScopeId(summary);
        if (!scopeId) {
            return;
        }
        ctx.disposeTranscriptEmbeddedPreview(scopeId);
        ctx.clearPreviewRuntimeForConversation(scopeId);
        // The conversation's preview is gone for good: so are its extra browser tabs.
        ctx.browserTabs.dispose(scopeId);
}

export function disposeTranscriptTerminalSlidesForConversationExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,): void {
        const workspaceKey = ctx.resolveTranscriptWorkspaceKey(project, summary);
        if (workspaceKey) {
            ctx.disposeTranscriptTerminalSlides(workspaceKey);
        }
}

export function suspendTranscriptPreviewIframeExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext): void {
        ctx.stopTranscriptPreviewIdentityWatch();
        // Extra browser tabs are parked (kept alive) with the primary preview; the next Browser
        // render for the conversation attaches them again.
        ctx.browserTabs.detach();
        const chrome = ctx.host.transcriptEmbeddedPreview;
        if (!chrome) {
            return;
        }
        const conversationScopeId = ctx.transcriptPreviewConversationScopeId;
        const isEmptyPlaceholder = chrome.root.classList.contains('theia-mod-empty-preview');
        const stagedUrl = (conversationScopeId ? ctx.mountedPreviewUrl(conversationScopeId) : undefined)
            ?? ctx.getTranscriptEmbeddedPreviewUrl();

        if (conversationScopeId && !isEmptyPlaceholder) {
            const offscreen = ctx.getOrCreateOffscreenPreviewHost();
            pendingPreviewHosts.delete(chrome.root);
            movePreviewRootKeepingFrame(offscreen, chrome.root);
            if (stagedUrl) {
                ctx.setProbeReadyPreviewUrl(conversationScopeId, stagedUrl);
            }
        } else {
            chrome.dispose();
            if (conversationScopeId) {
                ctx.embeddedPreviewByConversationScopeId.delete(conversationScopeId);
                ctx.setMountedPreviewUrl(conversationScopeId, undefined);
            }
        }
        ctx.host.transcriptEmbeddedPreview = undefined;
        ctx.executionPreviewHost()?.replaceChildren();
}

export function clearTranscriptEmptyPreviewChromeExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext): void {
        const root = ctx.host.transcriptEmbeddedPreview?.root;
        if (!root?.classList.contains('theia-mod-empty-preview')) {
            return;
        }
        root.classList.remove('theia-mod-empty-preview');
        root.querySelector('.theia-mobile-transcript-preview-empty-overlay')?.remove();
}

export function getTranscriptEmbeddedPreviewUrlExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext): string | undefined {
        const chrome = ctx.host.transcriptEmbeddedPreview;
        if (!chrome) {
            return undefined;
        }
        // The loaded URL, never the URL field: while the user types, the field holds a partial URL
        // and comparing against it re-navigated (reloaded) the frame on every conversation update.
        const raw = chrome.getCurrentUrl().trim();
        return raw && raw !== 'about:blank' ? normalizePreviewUrlForSameOrigin(raw) : undefined;
}

/** Last settled conversation turn stamp loaded into each mounted preview chrome. */
const previewLoadedTurnStamp = new WeakMap<object, string>();

function resolvePreviewConversationTurnStamp(
    conv: { readonly status?: string; readonly updatedAt?: number; readonly messages?: ReadonlyArray<{ readonly id?: string; readonly role?: string }> } | undefined,
): string | undefined {
    if (!conv || conv.status === 'streaming') {
        return undefined;
    }
    const lastAgent = conv.messages ? [...conv.messages].reverse().find(message => message.role === 'agent') : undefined;
    if (!lastAgent?.id) {
        return undefined;
    }
    return `${lastAgent.id}:${conv.updatedAt ?? 0}`;
}

export function mountTranscriptEmbeddedPreviewExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, host: HTMLElement,
        previewUrl: string,
        project: MobileProjectEntry,
        summary?: QaapAgentConversationSummaryDTO,): void {
        const normalized = resolveTranscriptPreviewOpenUrl({
            candidateUrl: previewUrl,
            project,
            bootstrap: ctx.host.projectBootstrap,
            appliesToProject: ctx.bootstrapAppliesToProject(project),
        });
        if (isQaapPreviewUrlFromAnotherBackend(normalized, window.location.origin)) {
            // Issued by another Qaap backend sharing ~/.qaap: its host refuses to be framed here.
            return;
        }
        const conversationScopeId = ctx.previewScopeId(summary);
        const turnStamp = resolvePreviewConversationTurnStamp(ctx.host.transcriptLastConv);

        if (ctx.transcriptPreviewConversationScopeId && ctx.transcriptPreviewConversationScopeId !== conversationScopeId) {
            ctx.suspendTranscriptPreviewIframe();
        }

        ctx.transcriptPreviewProjectId = project.id;
        ctx.transcriptPreviewConversationScopeId = conversationScopeId;
        ctx.scheduleTranscriptPreviewIdentityWatch(project);
        attachTranscriptBrowserTabsExtracted(ctx, project, summary, host);

        let chrome = ctx.embeddedPreviewByConversationScopeId.get(conversationScopeId);
        if (chrome) {
            ctx.host.transcriptEmbeddedPreview = chrome;
            bindTranscriptBrowserPagesExtracted(ctx, project, ctx.previewScopeId(summary), chrome);
            ctx.clearTranscriptEmptyPreviewChrome();
            const root = chrome.root;
            // Compare against the URL we last mounted, not the frame's current page: in-app
            // navigation (or a URL the user typed) must survive conversation re-renders.
            const current = ctx.mountedPreviewUrl(conversationScopeId) ?? ctx.getTranscriptEmbeddedPreviewUrl();
            const wasDetached = !host.contains(root);
            if (wasDetached) {
                for (const child of [...host.childNodes]) {
                    child.remove();
                }
                placePreviewRootWhenConnected(host, root);
            }
            const loadedStamp = previewLoadedTurnStamp.get(chrome);
            const hasNewerSettledTurn = Boolean(turnStamp && loadedStamp && turnStamp !== loadedStamp);
            if (current !== normalized && !ctx.isTranscriptPreviewFrameActive()) {
                chrome.setUrl(normalized);
                if (turnStamp) {
                    previewLoadedTurnStamp.set(chrome, turnStamp);
                }
            } else if (hasNewerSettledTurn && !ctx.isTranscriptPreviewFrameActive()) {
                // An agent turn settled while this preview stayed cached on the same URL: force a
                // cache-busted reload so the integrated browser shows the same fresh build as visual evidence.
                previewLoadedTurnStamp.set(chrome, turnStamp!);
                if (chrome.hardReload) {
                    chrome.hardReload();
                } else {
                    chrome.reload();
                }
            } else if (turnStamp && !loadedStamp) {
                previewLoadedTurnStamp.set(chrome, turnStamp);
            }
            ctx.wireTranscriptPreviewAnnotationScope(project, normalized);
            ctx.setMountedPreviewUrl(conversationScopeId, normalized);
            ctx.syncHeaderPreviewRunButton(project, summary);
            return;
        }

        // Never destroy or overwrite the empty chrome while the user is typing or holds an
        // uncommitted URL draft — even if focus momentarily leaves the input (history popover,
        // window switch). Mounting a fresh chrome on blur used to wipe their typed URL.
        const liveEmptyRoot = ctx.host.transcriptEmbeddedPreview?.root;
        if (liveEmptyRoot?.isConnected && host.contains(liveEmptyRoot) && ctx.isTranscriptPreviewUrlFieldActive()) {
            return;
        }

        chrome = mountEmbeddedAgentPreviewChrome(host, {
            url: normalized,
            historyScope: project.id,
            messageService: ctx.host.messageService,
            clipboard: ctx.host.previewClipboard,
            previewSurfaces: ctx.host.previewSurfaceRegistry,
            inspectorDeps: ctx.host.previewInspectorDeps,
            notify: (message, kind) => {
                MobileSnackbar.show(message, { kind: kind === 'warn' ? 'warning' : 'success' });
            },
            openExternal: target => {
                window.open(target, '_blank', 'noopener,noreferrer');
            },
            resolveTypedUrl: summary ? url => resolveTranscriptTypedPreviewUrlExtracted(ctx, summary, url) : undefined,
            getAnnotationScope: () => ctx.resolvePreviewAnnotationScope(project, normalized),
            composerSession: ctx.host.resolveAnnotationComposerSession(),
        });
        ctx.embeddedPreviewByConversationScopeId.set(conversationScopeId, chrome);
        ctx.host.transcriptEmbeddedPreview = chrome;
        bindTranscriptBrowserPagesExtracted(ctx, project, ctx.previewScopeId(summary), chrome);
        if (turnStamp) {
            previewLoadedTurnStamp.set(chrome, turnStamp);
        }
        ctx.wireTranscriptPreviewAnnotationScope(project, normalized);
        ctx.setMountedPreviewUrl(conversationScopeId, normalized);
        ctx.syncHeaderPreviewRunButton(project, summary);
}

export function wireTranscriptPreviewAnnotationScopeExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry, previewUrl: string): void {
        const frame = ctx.host.transcriptEmbeddedPreview?.frame;
        const surface = ctx.host.previewSurfaceRegistry?.getSurfaceForFrame(frame);
        surface?.picker.setAnnotationScopeProvider(() => ctx.resolvePreviewAnnotationScope(project, previewUrl));
        surface?.picker.setComposerSession(ctx.host.resolveAnnotationComposerSession());
}

/**
 * The annotation scope of a preview page. Without `frame` it describes the project preview (its live URL wins over
 * `previewUrl`); with `frame` (an extra browser tab) it describes that tab's own page: `previewUrl` and the frame.
 */
export function resolvePreviewAnnotationScopeExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry, previewUrl: string,
    frame?: HTMLIFrameElement): {
        previewId: string;
        workspaceId: string;
        threadId: string;
        previewUrl: string;
        route: string;
        viewportMode: 'desktop' | 'mobile';
        viewportWidth: number;
        viewportHeight: number;
    } {
        const live = frame ? previewUrl : ctx.getTranscriptEmbeddedPreviewUrl() || previewUrl;
        let stablePreviewUrl = previewUrl;
        let route = '/';
        try {
            const parsed = new URL(live, window.location.href);
            stablePreviewUrl = parsed.origin;
            // Hard reload appends `_qaap_cache_bust`: keep it out of the scope key (markers and
            // clear-after-send must survive a reload) and out of what the user and agent read.
            route = stripQaapPreviewCacheBustParam(`${parsed.pathname || '/'}${parsed.search || ''}${parsed.hash || ''}`);
        } catch {
            route = '/';
        }
        const narrow = typeof matchMedia === 'function'
            && matchMedia('(max-width: 767px), (pointer: coarse)').matches;
        const sizeFrame = frame ?? ctx.host.transcriptEmbeddedPreview?.frame;
        const identity = ctx.resolveTranscriptPreviewIdentity(project, ctx.host.transcriptOpenSummary);
        return {
            previewId: buildQaapPreviewId(identity),
            workspaceId: project.id,
            threadId: ctx.host.transcriptOpenSummaryId
                ?? ctx.host.transcriptLastConv?.id
                ?? 'default',
            previewUrl: stablePreviewUrl,
            route,
            viewportMode: narrow ? 'mobile' : 'desktop',
            viewportWidth: sizeFrame?.clientWidth || window.innerWidth,
            viewportHeight: sizeFrame?.clientHeight || window.innerHeight,
        };
}

export function resolveTranscriptPreviewIdentityExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO | undefined,): QaapPreviewIdentity {
        const conversationId = summary?.id
            ?? ctx.host.transcriptOpenSummaryId
            ?? ctx.host.transcriptLastConv?.id
            ?? 'default';
        const conversation = ctx.host.transcriptLastConv?.id === conversationId
            ? ctx.host.transcriptLastConv
            : undefined;
        const runId = ctx.bootstrapAppliesToProject(project)
            ? ctx.host.projectBootstrap?.getStateSnapshot().previewRunId
            : undefined;
        const fallbackRunId = [...(conversation?.messages ?? [])].reverse()
            .find(message => message.role === 'user' && !!message.taskId)?.taskId
            ?? `turn-${summary?.turnStartedAt ?? summary?.updatedAt ?? conversation?.updatedAt ?? 0}`;
        return { projectId: project.id, conversationId, runId: runId ?? fallbackRunId };
}

export async function claimTranscriptPreviewExecutionExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, _project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        port: number,
        fallbackUrl: string,): Promise<string | undefined> {
        const bootstrap = ctx.host.projectBootstrap;
        if (!bootstrap) {
            return undefined;
        }
        // claimPreviewExecution allocates a per-conversation processId; do not require the
        // previous section's global process UUID or section B would never reserve its own preview.
        const claim = await bootstrap.claimPreviewExecution(port, summary.id);
        return claim.kind === 'claimed' ? claim.previewUrl ?? fallbackUrl : undefined;
}

/**
 * Moves the preview chrome without reloading its iframe. A plain DOM move (`append`) detaches the
 * frame and reloads the app, so switching Browser -> Changes -> Browser reloaded the preview each
 * time (a visible flash). `moveBefore` keeps the frame's state when both ends are in the document;
 * otherwise this falls back to a normal append.
 */
function movePreviewRootKeepingFrame(parent: HTMLElement, root: HTMLElement): void {
    const atomicMove = (parent as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void }).moveBefore;
    if (typeof atomicMove === 'function' && parent.isConnected && root.isConnected) {
        try {
            atomicMove.call(parent, root, null);
            return;
        } catch {
            // A move the browser refuses (for example across documents) falls back to append.
        }
    }
    parent.appendChild(root);
}

/** Frames to wait for a freshly built surface host to be docked before moving the preview into it. */
const PREVIEW_HOST_CONNECT_MAX_FRAMES = 120;

/** The host each preview chrome was last asked to move into; an older pending placement gives way. */
const pendingPreviewHosts = new WeakMap<HTMLElement, HTMLElement>();

/**
 * The Browser surface host is rebuilt and docked right after this mount runs, so it is usually not in
 * the document yet. The preview chrome waits (still alive in the offscreen host) until it is, then
 * moves without a reload. A placement superseded by a newer one, or whose host never shows up, leaves
 * the chrome where it is instead of moving it into a detached host.
 */
function placePreviewRootWhenConnected(host: HTMLElement, root: HTMLElement): void {
    pendingPreviewHosts.set(root, host);
    const attempt = (frame: number): void => {
        if (pendingPreviewHosts.get(root) !== host || host.contains(root)) {
            return;
        }
        if (host.isConnected || !root.isConnected) {
            pendingPreviewHosts.delete(root);
            movePreviewRootKeepingFrame(host, root);
            return;
        }
        if (frame < PREVIEW_HOST_CONNECT_MAX_FRAMES) {
            window.requestAnimationFrame(() => attempt(frame + 1));
        }
    };
    attempt(0);
}
