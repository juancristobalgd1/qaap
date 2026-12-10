// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// Work Hub glue for the extra browser tabs of the Browser surface (see qaap-transcript-browser-tabs.ts).
// The project preview tab keeps using `host.transcriptEmbeddedPreview` and its own lifecycle; this
// module only binds the tab manager to the open conversation and builds the extra tabs' chromes.

import { nls } from '@theia/core/lib/common/nls';
import { mountEmbeddedAgentPreviewChrome, type EmbeddedAgentPreviewChrome } from '@theia/qaap-adapters/lib/browser/qaap-agent-preview-chrome';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import type { QaapAgentPreviewChromePagesProvider } from '@theia/qaap-adapters/lib/browser/qaap-agent-preview-chrome-pages';
import type { MobileProjectsTranscriptSurfacesUiContext } from './mobile-projects-transcript-surfaces-ui-context';
import { resolveTranscriptTypedPreviewUrlExtracted } from './mobile-projects-transcript-surfaces-ui-tool-pills';
import {
    QAAP_PRIMARY_BROWSER_TAB_ID,
    QaapTranscriptBrowserTabLabel,
    QaapTranscriptBrowserTabs,
    type QaapTranscriptBrowserTab,
    type QaapTranscriptBrowserTabChromeRequest,
} from './qaap-transcript-browser-tabs';

/**
 * Shows the conversation's browser tabs in the Browser surface that holds `primaryHost` (default:
 * the current preview host). Returns the conversation's tab scope id, or `undefined` when the host
 * is not a Browser surface slot (e.g. a test or legacy host without the tab layout).
 */
export function attachTranscriptBrowserTabsExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO | undefined,
    primaryHost: HTMLElement | undefined = ctx.executionPreviewHost(),): string | undefined {
    const surfaceHost = primaryHost && QaapTranscriptBrowserTabs.surfaceHostOf(primaryHost);
    if (!surfaceHost) {
        return undefined;
    }
    const scopeId = ctx.previewScopeId(summary);
    ctx.browserTabs.attach(scopeId, surfaceHost, {
        primaryLabel: resolvePrimaryBrowserTabLabel(ctx, project),
        createChrome: (host, request) => createTranscriptBrowserTabChromeExtracted(ctx, host, project, summary, request),
        onDidActivateTab: chrome => {
            // Picker / inspector commands follow the most recently activated preview surface.
            const frame = (chrome ?? ctx.host.transcriptEmbeddedPreview)?.frame;
            ctx.host.previewSurfaceRegistry?.getSurfaceForFrame(frame)?.activate();
        },
    });
    bindTranscriptBrowserPagesExtracted(ctx, project, scopeId, ctx.host.transcriptEmbeddedPreview);
    return scopeId;
}

/**
 * Gives a preview chrome of the conversation's Browser surface the open pages (project preview first,
 * then the extra tabs) for its URL field menu. Pages are read on every menu render, so titles and URLs
 * stay current.
 */
export function transcriptBrowserPagesProviderExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext,
    project: MobileProjectEntry,
    scopeId: string,): QaapAgentPreviewChromePagesProvider {
    return ctx.browserTabs.pagesProvider(scopeId, {
        label: () => resolvePrimaryBrowserTabLabel(ctx, project),
        url: () => ctx.host.transcriptEmbeddedPreview?.getCurrentUrl(),
    });
}

/** Binds the pages provider of `scopeId` to one preview chrome (a no-op without a chrome). */
export function bindTranscriptBrowserPagesExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext,
    project: MobileProjectEntry,
    scopeId: string,
    chrome: { setPagesProvider?(provider: QaapAgentPreviewChromePagesProvider | undefined): void } | undefined,): void {
    chrome?.setPagesProvider?.(transcriptBrowserPagesProviderExtracted(ctx, project, scopeId));
}

/** Brings the project preview tab to the front (the user or an agent asked for the preview). */
export function showPrimaryBrowserTabExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext,
    summary?: Pick<QaapAgentConversationSummaryDTO, 'id'>,): void {
    ctx.browserTabs.activate(ctx.previewScopeId(summary), QAAP_PRIMARY_BROWSER_TAB_ID);
}

/**
 * The extra tab a link from the conversation opens in (see {@link QaapTranscriptBrowserTabs.tabForOpenUrl}):
 * never the project preview, so the dev preview is not hijacked.
 */
export function transcriptBrowserTabForOpenUrlExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    primaryHost: HTMLElement,): { readonly scopeId: string; readonly tab: QaapTranscriptBrowserTab } | undefined {
    const scopeId = attachTranscriptBrowserTabsExtracted(ctx, project, summary, primaryHost);
    const tab = scopeId !== undefined ? ctx.browserTabs.tabForOpenUrl(scopeId) : undefined;
    return scopeId !== undefined && tab ? { scopeId, tab } : undefined;
}

/** An empty (about:blank, "Enter a URL") preview chrome for an extra browser tab. */
export function createTranscriptBrowserTabChromeExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext,
    host: HTMLElement,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO | undefined,
    request: QaapTranscriptBrowserTabChromeRequest,): EmbeddedAgentPreviewChrome {
    const chrome: EmbeddedAgentPreviewChrome = mountEmbeddedAgentPreviewChrome(host, {
        url: 'about:blank',
        // Arbitrary pages opened in extra tabs stay out of the project preview's address-bar history.
        historyScope: `${project.id}:browser-tabs`,
        messageService: ctx.host.messageService,
        clipboard: ctx.host.previewClipboard,
        previewSurfaces: ctx.host.previewSurfaceRegistry,
        inspectorDeps: ctx.host.previewInspectorDeps,
        onNavigate: () => request.onPageChange(),
        onPageChange: () => request.onPageChange(),
        resolveTypedUrl: summary ? url => resolveTranscriptTypedPreviewUrlExtracted(ctx, summary, url) : undefined,
        notify: (message, kind) => {
            MobileSnackbar.show(message, { kind: kind === 'warn' ? 'warning' : 'success' });
        },
        openExternal: target => {
            window.open(target, '_blank', 'noopener,noreferrer');
        },
        // This tab's own page and frame, not the project preview's (markers are filtered by URL and route).
        getAnnotationScope: () => ctx.resolvePreviewAnnotationScope(project, chrome.getCurrentUrl() || 'about:blank', chrome.frame),
        composerSession: ctx.host.resolveAnnotationComposerSession(),
    });
    bindTranscriptBrowserPagesExtracted(ctx, project, request.scopeId, chrome);
    const input = chrome.root.querySelector<HTMLInputElement>('.theia-mini-browser-url-field input');
    if (input) {
        input.value = '';
        input.placeholder = nls.localize('qaap/mobileProjects/previewUrlPlaceholder', 'Enter a URL');
    }
    return chrome;
}

function resolvePrimaryBrowserTabLabel(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry): string {
    const name = project.name?.trim();
    if (name) {
        return name;
    }
    return QaapTranscriptBrowserTabLabel.urlHost(ctx.host.transcriptEmbeddedPreview?.getCurrentUrl())
        ?? QaapTranscriptBrowserTabLabel.previewLabel();
}
