// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { isAgentsHubIdleConversationSummary } from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import {
    QAAP_USER_PREVIEW_API_PATH,
    QAAP_USER_PREVIEW_LIVE_RESULT_ROUTE,
    QAAP_USER_PREVIEW_LIVE_STREAM_ROUTE,
    type QaapAgentPreviewEvaluateResult,
    type QaapAgentPreviewFlowResult,
    type QaapAgentPreviewLiveCommandEvent,
    type QaapAgentPreviewLiveEnsureOpenEvent,
    type QaapAgentPreviewLiveEvent,
    type QaapAgentPreviewLiveResultPayload,
    type QaapAgentPreviewLiveTerminalOpenEvent,
    type QaapAgentPreviewSnapshotResult,
    type QaapPreviewConsoleRequest,
    type QaapPreviewEvaluateRequest,
    type QaapPreviewFlowRequest,
    type QaapPreviewFlowStepOutcome,
    type QaapPreviewInteractRequest,
    type QaapPreviewNavigateRequest,
    type QaapPreviewSnapshotRequest,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import { QAAP_DEFAULT_PREVIEW_CONVERSATION_ID } from '@theia/qaap-shared-core/lib/common/qaap-preview-identity';
import {
    QAAP_BROWSER_AGENT_UNTRUSTED_NOTE,
    QAAP_COLLECT_INTERACTIVE_ELEMENTS_SCRIPT,
    boundQaapBrowserSnapshotText,
    QAAP_CANCEL_BROWSER_ACTION_SCRIPT,
    buildQaapBrowserAgentAuraScript,
    buildQaapBrowserEvaluateScript,
    buildQaapBrowserInteractScript,
    buildQaapBrowserPageReadScript,
    buildQaapBrowserProbeScript,
    resolveQaapPreviewRouteUrl,
    type QaapBrowserPageReadPayload,
    type QaapBrowserPreparedTarget,
} from '@theia/qaap-adapters/lib/common/qaap-browser-agent-scripts';
import { getQaapNativeBrowserBridge, type QaapNativeBrowserBridge } from '@theia/qaap-adapters/lib/browser/qaap-native-browser-bridge';
import type { EmbeddedAgentPreviewChrome } from '@theia/qaap-adapters/lib/browser/qaap-agent-preview-chrome';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { QaapAgentOfficeLiveCommandEvent, QaapOfficeAppId } from '@theia/qaap-shared-core/lib/common/qaap-agent-office-protocol';
import { isQaapWorkHubAuxPanelLayout } from './qaap-work-hub-aux-panel';
import { QaapWorkHubOfficeAgentBridge } from './qaap-work-hub-office-agent-bridge';

export interface QaapWorkHubPreviewLiveTarget {
    readonly project: MobileProjectEntry;
    readonly summary: QaapAgentConversationSummaryDTO;
}

export interface QaapWorkHubPreviewLiveHost {
    /** True when this Work Hub instance is visible on screen (not a hidden twin in classic IDE). */
    isVisible(): boolean;
    /** Active project + conversation currently shown in the Work Hub transcript. */
    getActiveTarget(): QaapWorkHubPreviewLiveTarget | undefined;
    /** Folder of the project the screen names, also before its chat starts. */
    getProjectFolder?(): string | undefined;
    /** Active execution tab for `project` (e.g. `'preview'`, `'messages'`). */
    getActiveTab(project: MobileProjectEntry): string;
    /** Opens the right-side Browser panel (or updates the visible Browser tab) and mounts `url`. */
    openAndMountPreview(target: QaapWorkHubPreviewLiveTarget, url: string, options?: { readonly hardReload?: boolean }): void;
    /** Stages a ready preview URL without hijacking mobile full-screen Chat. */
    stagePreviewReady(target: QaapWorkHubPreviewLiveTarget, url: string): void;
    /** Returns the currently mounted embedded preview chrome, if any. */
    getMountedPreviewChrome(): EmbeddedAgentPreviewChrome | undefined;
    /** Opens (or focuses) the Office viewer tab of `app` for the agent; resolves true when the tab was opened. */
    openOfficeApp?(app: QaapOfficeAppId): Promise<boolean>;
    /** Opens the right-side Terminal tab and attaches/focuses an existing backend PTY by id. */
    openAndAttachTerminal?(
        target: QaapWorkHubPreviewLiveTarget,
        terminalId: number,
        options?: { readonly title?: string; readonly cwd?: string },
    ): void | Promise<void>;
}

export interface QaapWorkHubPreviewLiveClientDeps {
    readonly eventSourceFactory?: (url: string) => EventSource | undefined;
    readonly fetchImpl?: typeof fetch;
    readonly getNativeBridge?: () => QaapNativeBrowserBridge | undefined;
    readonly isAuxPanelLayout?: () => boolean;
}

const STREAM_URL = `${QAAP_USER_PREVIEW_API_PATH}${QAAP_USER_PREVIEW_LIVE_STREAM_ROUTE}`;
const RESULT_URL = `${QAAP_USER_PREVIEW_API_PATH}${QAAP_USER_PREVIEW_LIVE_RESULT_ROUTE}`;
const ACTIVITY_CLEAR_DELAY_MS = 2600;
const MOUNT_WAIT_MAX_MS = 1600;
const MOUNT_WAIT_POLL_MS = 40;
const RECONNECT_MIN_MS = 1200;
const RECONNECT_MAX_MS = 15_000;

/**
 * Connects the Work Hub UI to `/qaap/api/preview/live-stream` so:
 * 1. Whenever an agent starts or interacts with a preview, the right-side Browser panel opens
 *    automatically on desktop Work Hub and loads the live app.
 * 2. Interactive browser commands (`navigate`, `interact`, `evaluate`, `snapshot`, `console`)
 *    execute directly inside the user's visible integrated Browser (`WebContentsView` on Electron
 *    Desktop, or same-origin `<iframe>` on Web) with live visual feedback.
 * 3. When this window does not own the conversation (or cannot execute natively, e.g. cross-origin
 *    screenshot on Web), it declines immediately (`handled: false`) so the backend falls back cleanly
 *    to headless Playwright without delay.
 */
export class QaapWorkHubPreviewLiveClient implements Disposable {

    protected source: EventSource | undefined;
    protected disposed = false;
    protected reconnectTimer: number | undefined;
    protected reconnectDelayMs = RECONNECT_MIN_MS;
    protected activityClearTimer: number | undefined;
    protected activeActivityChrome: EmbeddedAgentPreviewChrome | undefined;
    protected commandChain: Promise<void> = Promise.resolve();
    /** Preview IDs whose state has already been mutated in a Web same-origin iframe session. */
    protected readonly mutatedIframePreviewIds = new Set<string>();
    /** Register before enqueueing, so Stop also reaches commands waiting behind another surface. */
    protected readonly commandControllers = new Map<string, AbortController>();
    /** The serial command chain has exactly one active operation. */
    protected activeSignal?: AbortSignal;
    protected readonly office: QaapWorkHubOfficeAgentBridge;

    constructor(
        protected readonly host: QaapWorkHubPreviewLiveHost,
        protected readonly deps: QaapWorkHubPreviewLiveClientDeps = {},
    ) {
        this.office = new QaapWorkHubOfficeAgentBridge({
            conversation: () => {
                const summary = this.host.isVisible() ? this.host.getActiveTarget()?.summary : undefined;
                // A chat that has not started has a stand-in the server does not know.
                return summary && !isAgentsHubIdleConversationSummary(summary) ? summary.id : undefined;
            },
            projectFolder: () => this.host.isVisible() ? this.host.getProjectFolder?.() : undefined,
            openApp: app => this.host.openOfficeApp?.(app) ?? Promise.resolve(false),
        }, deps.fetchImpl);
    }

    start(): void {
        if (this.disposed || this.source) {
            return;
        }
        this.connect();
    }

    stop(): void {
        if (this.reconnectTimer !== undefined) {
            window.clearTimeout(this.reconnectTimer);
            this.reconnectTimer = undefined;
        }
        if (this.activityClearTimer !== undefined) {
            window.clearTimeout(this.activityClearTimer);
            this.activityClearTimer = undefined;
        }
        this.activeActivityChrome?.setAgentActivity?.(undefined);
        this.setIframeAgentAura(this.activeActivityChrome?.frame, false);
        this.activeActivityChrome = undefined;
        this.closeSource();
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.stop();
        this.office.dispose();
    }

    protected connect(): void {
        if (this.disposed || this.source) {
            return;
        }
        const factory = this.deps.eventSourceFactory
            ?? (url => (typeof EventSource === 'undefined' ? undefined : new EventSource(url, { withCredentials: true })));
        let source: EventSource | undefined;
        try {
            source = factory(STREAM_URL);
        } catch {
            this.scheduleReconnect();
            return;
        }
        if (!source) {
            return;
        }
        this.source = source;
        source.addEventListener('ready', () => {
            this.reconnectDelayMs = RECONNECT_MIN_MS;
        });
        source.addEventListener('preview-live', event => {
            this.reconnectDelayMs = RECONNECT_MIN_MS;
            const raw = (event as MessageEvent).data;
            if (typeof raw !== 'string') {
                return;
            }
            let parsed: QaapAgentPreviewLiveEvent;
            try {
                parsed = JSON.parse(raw) as QaapAgentPreviewLiveEvent;
            } catch {
                return;
            }
            this.handleEvent(parsed);
        });
        source.onerror = () => {
            this.closeSource();
            this.scheduleReconnect();
        };
    }

    protected closeSource(): void {
        // A disconnected tab can no longer receive a Stop event.
        for (const controller of this.commandControllers.values()) {
            controller.abort();
        }
        if (!this.source) {
            return;
        }
        try {
            this.source.close();
        } catch {
            // Ignore close errors.
        }
        this.source = undefined;
    }

    protected scheduleReconnect(): void {
        if (this.disposed || this.reconnectTimer !== undefined || typeof window === 'undefined') {
            return;
        }
        const delay = this.reconnectDelayMs;
        this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, RECONNECT_MAX_MS);
        this.reconnectTimer = window.setTimeout(() => {
            this.reconnectTimer = undefined;
            this.connect();
        }, delay);
    }

    /** Public seam for deterministic unit testing without needing a real EventSource. */
    handleEvent(event: QaapAgentPreviewLiveEvent): void {
        if (this.disposed) {
            return;
        }
        if (event.kind === 'ensure-open') {
            this.handleEnsureOpen(event);
            return;
        }
        if (event.kind === 'terminal-open') {
            this.handleTerminalOpen(event);
            return;
        }
        if (event.kind === 'cancel') {
            this.commandControllers.get(event.requestId)?.abort();
            return;
        }
        const controller = new AbortController();
        this.commandControllers.set(event.requestId, controller);
        this.commandChain = this.commandChain.then(async () => {
            if (controller.signal.aborted) {
                return;
            }
            this.activeSignal = controller.signal;
            if (event.kind === 'command') {
                await this.handleCommand(event);
            } else {
                await this.handleOfficeCommand(event, controller.signal);
            }
        }).catch(() => undefined).finally(() => {
            this.activeSignal = undefined;
            this.commandControllers.delete(event.requestId);
        });
    }

    protected async handleOfficeCommand(event: QaapAgentOfficeLiveCommandEvent, signal: AbortSignal): Promise<void> {
        if (!this.matchesTarget(event.conversationId)) {
            await this.postResult({ requestId: event.requestId, handled: false });
            return;
        }
        try {
            const outcome = await this.office.run(event, signal);
            if (outcome && !signal.aborted) {
                await this.postResult({ requestId: event.requestId, ...outcome });
            }
        } catch (error) {
            if (signal.aborted) {
                return;
            }
            await this.postResult({
                requestId: event.requestId,
                handled: true,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    protected matchesTarget(conversationId: string): QaapWorkHubPreviewLiveTarget | undefined {
        if (!this.host.isVisible()) {
            return undefined;
        }
        const target = this.host.getActiveTarget();
        if (!target) {
            return undefined;
        }
        if (target.summary.id === conversationId || conversationId === QAAP_DEFAULT_PREVIEW_CONVERSATION_ID) {
            return target;
        }
        return undefined;
    }

    protected resolvePreviewBaseUrl(previewPath: string, fallbackUrl?: string): string {
        if (typeof window !== 'undefined' && previewPath.startsWith('/')) {
            return new URL(previewPath, window.location.origin).toString();
        }
        return fallbackUrl || previewPath;
    }

    protected isAuxLayout(): boolean {
        return this.deps.isAuxPanelLayout ? this.deps.isAuxPanelLayout() : isQaapWorkHubAuxPanelLayout();
    }

    protected handleEnsureOpen(event: QaapAgentPreviewLiveEnsureOpenEvent): void {
        const target = this.matchesTarget(event.conversationId);
        if (!target) {
            return;
        }
        const baseUrl = this.resolvePreviewBaseUrl(event.previewPath, event.url);
        const fullUrl = event.path ? resolveQaapPreviewRouteUrl(baseUrl, event.path) : baseUrl;
        const auxLayout = this.isAuxLayout();
        const onPreviewTab = this.host.getActiveTab(target.project) === 'preview';

        if (auxLayout || onPreviewTab) {
            this.host.openAndMountPreview(target, fullUrl, { hardReload: event.operation === 'restart' });
            const chrome = this.host.getMountedPreviewChrome();
            if (chrome) {
                this.showActivity(chrome, this.localizeActionLabel(event.actionLabel));
            }
        } else {
            this.host.stagePreviewReady(target, fullUrl);
        }
    }

    protected handleTerminalOpen(event: QaapAgentPreviewLiveTerminalOpenEvent): void {
        if (!this.host.openAndAttachTerminal) {
            return;
        }
        const target = this.matchesTarget(event.conversationId);
        if (!target) {
            return;
        }
        const auxLayout = this.isAuxLayout();
        const onTerminalTab = this.host.getActiveTab(target.project) === 'terminal';
        if (!auxLayout && !onTerminalTab) {
            return;
        }
        void Promise.resolve(
            this.host.openAndAttachTerminal(target, event.terminalId, {
                title: event.title,
                cwd: event.cwd,
            }),
        ).catch(() => undefined);
    }

    protected async handleCommand(event: QaapAgentPreviewLiveCommandEvent): Promise<void> {
        const target = this.matchesTarget(event.conversationId);
        if (!target) {
            await this.postResult({ requestId: event.requestId, handled: false });
            return;
        }

        const baseUrl = this.resolvePreviewBaseUrl(event.previewPath, event.url);
        const initialPath = event.operation === 'navigate'
            ? (event.request as QaapPreviewNavigateRequest).path
            : event.operation === 'snapshot'
                ? (event.request as QaapPreviewSnapshotRequest).path
                : event.operation === 'flow' && (event.request as QaapPreviewFlowRequest).steps[0]?.op === 'goto'
                    ? (event.request as QaapPreviewFlowRequest).steps[0]?.path
                    : undefined;
        const targetUrl = initialPath ? resolveQaapPreviewRouteUrl(baseUrl, initialPath) : baseUrl;
        const auxLayout = this.isAuxLayout();
        const onPreviewTab = this.host.getActiveTab(target.project) === 'preview';

        // On mobile narrow viewports, don't tear the user out of Chat unless Browser is already open.
        if (!auxLayout && !onPreviewTab) {
            this.host.stagePreviewReady(target, targetUrl);
            await this.postResult({ requestId: event.requestId, handled: false });
            return;
        }

        const signal = this.activeSignal;
        const chrome = await this.ensureMountedChrome(target, targetUrl, baseUrl);
        signal?.throwIfAborted();
        if (!chrome) {
            await this.postResult({ requestId: event.requestId, handled: false });
            return;
        }

        this.showActivity(chrome, this.localizeActionLabel(event.actionLabel), false);
        try {
            const nativeBridge = this.deps.getNativeBridge ? this.deps.getNativeBridge() : getQaapNativeBrowserBridge();
            if (nativeBridge && chrome.ensureNativeViewReady) {
                const viewId = await chrome.ensureNativeViewReady(targetUrl);
                signal?.throwIfAborted();
                if (viewId) {
                    const cancel = (): void => {
                        nativeBridge.cancelAgentCommand?.(viewId, event.requestId).catch(() => undefined);
                    };
                    signal?.addEventListener('abort', cancel, { once: true });
                    const outcome = await this.runOnNativeBrowser(nativeBridge, viewId, baseUrl, event)
                        .finally(() => signal?.removeEventListener('abort', cancel));
                    signal?.throwIfAborted();
                    if (outcome) {
                        await this.postResult({ requestId: event.requestId, ...outcome });
                        return;
                    }
                }
            }

            const iframeOutcome = await this.runOnSameOriginIframe(chrome, baseUrl, event);
            signal?.throwIfAborted();
            if (iframeOutcome) {
                await this.postResult({ requestId: event.requestId, ...iframeOutcome });
                return;
            }

            // Cross-origin iframe or screenshot requested on web: keep iframe URL synced, let Playwright execute.
            if (event.operation === 'navigate') {
                const navReq = event.request as QaapPreviewNavigateRequest;
                if (navReq.reload) {
                    if (chrome.hardReload) {
                        chrome.hardReload();
                    } else {
                        chrome.reload();
                    }
                } else if (navReq.path) {
                    chrome.setUrl(resolveQaapPreviewRouteUrl(baseUrl, navReq.path));
                }
            }
            await this.postResult({ requestId: event.requestId, handled: false });
        } catch (error) {
            if (signal?.aborted) {
                return;
            }
            await this.postResult({
                requestId: event.requestId,
                handled: true,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            });
        } finally {
            if (signal?.aborted) {
                chrome.setAgentActivity?.(undefined);
                this.setIframeAgentAura(chrome.frame, false);
            } else {
                this.scheduleClearActivity(chrome);
            }
        }
    }

    protected matchesPreviewBase(currentUrl: string, expectedBaseUrl: string): boolean {
        try {
            const cur = new URL(currentUrl);
            const exp = new URL(expectedBaseUrl);
            if (cur.origin !== exp.origin) {
                return false;
            }
            const expPrefix = exp.pathname.match(/^\/(?:qaap-preview|qaap-dev)\/[^/]+/)?.[0];
            if (expPrefix) {
                return cur.pathname === expPrefix || cur.pathname.startsWith(`${expPrefix}/`);
            }
            return true;
        } catch {
            return false;
        }
    }

    protected async ensureMountedChrome(
        target: QaapWorkHubPreviewLiveTarget,
        url: string,
        expectedBaseUrl: string,
    ): Promise<EmbeddedAgentPreviewChrome | undefined> {
        const current = this.host.getMountedPreviewChrome();
        const currentUrl = current?.getCurrentUrl() ?? '';
        const needsMount = !current
            || !current.root.isConnected
            || current.root.classList.contains('theia-mod-empty-preview')
            || !currentUrl
            || currentUrl === 'about:blank'
            || !this.matchesPreviewBase(currentUrl, expectedBaseUrl)
            || this.host.getActiveTab(target.project) !== 'preview';

        if (needsMount) {
            this.host.openAndMountPreview(target, url);
        }

        const deadline = Date.now() + MOUNT_WAIT_MAX_MS;
        while (!this.disposed && Date.now() <= deadline) {
            const candidate = this.host.getMountedPreviewChrome();
            if (candidate && candidate.root.isConnected && !candidate.root.classList.contains('theia-mod-empty-preview')) {
                return candidate;
            }
            await this.sleep(MOUNT_WAIT_POLL_MS);
        }
        const finalChrome = this.host.getMountedPreviewChrome();
        return finalChrome && finalChrome.root.isConnected ? finalChrome : undefined;
    }

    protected async runOnNativeBrowser(
        bridge: QaapNativeBrowserBridge,
        viewId: string,
        baseUrl: string,
        event: QaapAgentPreviewLiveCommandEvent,
    ): Promise<Omit<QaapAgentPreviewLiveResultPayload, 'requestId'> | undefined> {
        try {
            switch (event.operation) {
                case 'snapshot': {
                    if (!bridge.agentSnapshot) {
                        return undefined;
                    }
                    const req = event.request as QaapPreviewSnapshotRequest;
                    const result = await bridge.agentSnapshot(viewId, {
                        ...req,
                        requestId: event.requestId,
                        baseUrl,
                        ...(event.httpStatus !== undefined ? { httpStatus: event.httpStatus } : {}),
                    });
                    return { handled: true, ok: true, result };
                }
                case 'navigate': {
                    if (!bridge.agentNavigate) {
                        return undefined;
                    }
                    const req = event.request as QaapPreviewNavigateRequest;
                    const result = await bridge.agentNavigate(viewId, {
                        ...req,
                        requestId: event.requestId,
                        baseUrl,
                        ...(event.httpStatus !== undefined ? { httpStatus: event.httpStatus } : {}),
                    });
                    return { handled: true, ok: true, result };
                }
                case 'interact': {
                    if (!bridge.agentInteract) {
                        return undefined;
                    }
                    const req = event.request as QaapPreviewInteractRequest;
                    const result = await bridge.agentInteract(viewId, {
                        ...req,
                        requestId: event.requestId,
                        baseUrl,
                        ...(event.httpStatus !== undefined ? { httpStatus: event.httpStatus } : {}),
                    });
                    return { handled: true, ok: true, result };
                }
                case 'evaluate': {
                    if (!bridge.agentEvaluate) {
                        return undefined;
                    }
                    const req = event.request as QaapPreviewEvaluateRequest;
                    const result = await bridge.agentEvaluate(viewId, {
                        ...req,
                        requestId: event.requestId,
                        baseUrl,
                    });
                    return { handled: true, ok: true, result };
                }
                case 'console': {
                    if (!bridge.agentConsole) {
                        return undefined;
                    }
                    const req = event.request as QaapPreviewConsoleRequest;
                    const result = await bridge.agentConsole(viewId, req);
                    return { handled: true, ok: true, result };
                }
                case 'flow': {
                    if (!bridge.agentFlow) {
                        return undefined;
                    }
                    const req = event.request as QaapPreviewFlowRequest;
                    const result = await bridge.agentFlow(viewId, {
                        ...req,
                        requestId: event.requestId,
                        baseUrl,
                        ...(event.httpStatus !== undefined ? { httpStatus: event.httpStatus } : {}),
                    });
                    return { handled: true, ok: true, result };
                }
                default:
                    return undefined;
            }
        } catch (error) {
            return {
                handled: true,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            };
        }
    }

    protected async runOnSameOriginIframe(
        chrome: EmbeddedAgentPreviewChrome,
        baseUrl: string,
        event: QaapAgentPreviewLiveCommandEvent,
    ): Promise<Omit<QaapAgentPreviewLiveResultPayload, 'requestId'> | undefined> {
        // Mounting the path-based preview over an isolated host is asynchronous. Reading
        // contentWindow.document immediately can still hit the old cross-origin document.
        // Never replay this visible flow in a second browser just because the mount is pending.
        if (event.operation === 'flow' && new URL(baseUrl).origin === window.location.origin) {
            // The transcript cache deliberately preserves user navigation on re-render.
            // A flow needs the requested preview, just like an explicit preview_navigate.
            if (!this.matchesPreviewBase(chrome.getCurrentUrl(), baseUrl) && !chrome.hasUnsavedUrlDraft()) {
                chrome.setUrl(baseUrl);
            }
            const mounted = await this.waitForFlowFrame(baseUrl, event.conversationId);
            this.activeSignal?.throwIfAborted();
            if (!mounted) {
                return { handled: true, ok: false, error: 'The active preview did not become ready for the browser flow.' };
            }
            chrome = mounted;
        }
        const frame = chrome.frame;
        if (!frame || frame.style.display === 'none') {
            return undefined;
        }
        // Console history on Web iframes is handled by Playwright.
        if (event.operation === 'console') {
            return undefined;
        }
        const wantsScreenshot = Boolean((event.request as { screenshot?: boolean }).screenshot);
        const alreadyOwnsIframeSession = this.mutatedIframePreviewIds.has(event.previewId);
        // Before any iframe state has diverged from a fresh page load, decline screenshot requests
        // so Playwright can capture a real PNG cleanly. Once the Web iframe already owns mutated
        // session state, keep subsequent commands in the SAME iframe session so a screenshot request
        // never silently reads or acts on a disconnected unmutated Playwright browser.
        if (wantsScreenshot && !alreadyOwnsIframeSession && event.operation !== 'flow') {
            return undefined;
        }
        let win: (Window & { eval(code: string): unknown }) | undefined;
        try {
            const candidate = frame.contentWindow as (Window & { eval(code: string): unknown }) | null;
            if (!candidate || !candidate.document) {
                return undefined;
            }
            win = candidate;
        } catch {
            // Cross-origin isolated preview host.
            return undefined;
        }

        try {
            if (event.operation === 'navigate') {
                const req = event.request as QaapPreviewNavigateRequest;
                this.setIframeAgentAura(frame, true);
                if (req.back) {
                    win.history.back();
                } else if (req.forward) {
                    win.history.forward();
                } else if (req.reload) {
                    if (chrome.hardReload) {
                        chrome.hardReload();
                    } else {
                        chrome.reload();
                    }
                    await this.waitForIframeLoad(frame, 8000);
                } else {
                    const nextUrl = resolveQaapPreviewRouteUrl(baseUrl, req.path);
                    if (win.location.href !== nextUrl) {
                        chrome.setUrl(nextUrl);
                        await this.waitForIframeLoad(frame, 8000);
                    }
                }
                this.setIframeAgentAura(frame, true);
                await this.sleep(Math.min(Math.max(0, req.waitMs ?? 350), 5000));
                return {
                    handled: true,
                    ok: true,
                    result: this.readSameOriginIframeSnapshot(frame, event.httpStatus, wantsScreenshot),
                };
            }

            // Wait for a freshly-mounted iframe to finish loading its real preview document
            // before running snapshot, interact, or evaluate.
            if (event.operation !== 'flow') {
                await this.ensureIframeLoaded(frame, baseUrl);
                this.activeSignal?.throwIfAborted();
            }
            win = frame.contentWindow as (Window & { eval(code: string): unknown }) | undefined;
            if (!win || !win.document) {
                return undefined;
            }

            if (event.operation === 'snapshot') {
                const req = event.request as QaapPreviewSnapshotRequest;
                if (req.path) {
                    const nextUrl = resolveQaapPreviewRouteUrl(baseUrl, req.path);
                    if (win.location.href !== nextUrl) {
                        chrome.setUrl(nextUrl);
                        await this.waitForIframeLoad(frame, 8000);
                    }
                }
                this.setIframeAgentAura(frame, true);
                await this.sleep(Math.min(Math.max(0, req.waitMs ?? 150), 5000));
                return {
                    handled: true,
                    ok: true,
                    result: this.readSameOriginIframeSnapshot(frame, event.httpStatus, wantsScreenshot),
                };
            }

            if (event.operation === 'interact') {
                const req = event.request as QaapPreviewInteractRequest;
                if (req.action === 'wait') {
                    this.setIframeAgentAura(frame, true);
                    await this.sleep(Math.min(Math.max(0, req.waitMs ?? 500), 5000));
                    return {
                        handled: true,
                        ok: true,
                        result: this.readSameOriginIframeSnapshot(frame, event.httpStatus, wantsScreenshot),
                    };
                }
                if (req.action === 'press') {
                    const key = (req.key ?? 'Enter').trim();
                    const supportsDomPress = key === 'Enter' || key === 'Escape' || key === ' ' || key === 'Space';
                    if (!supportsDomPress) {
                        // Browser-managed keys (Tab, shortcuts, etc.) cannot execute default actions via synthetic JS events.
                        return alreadyOwnsIframeSession
                            ? { handled: true, ok: false, error: `Key press "${key}" requires native browser input (Desktop app or headless session).` }
                            : undefined;
                    }
                    if (req.selector || req.text) {
                        const focusScript = buildQaapBrowserInteractScript({
                            action: 'click',
                            selector: req.selector,
                            text: req.text,
                            performClickInDom: true,
                        });
                        const prepared = await this.runIframeInteractWithAutoWait(frame, focusScript);
                        if (!prepared?.ok) {
                            return { handled: true, ok: false, error: prepared?.error ?? 'Target element not found for press.' };
                        }
                    }
                    const active = (win.document.activeElement ?? win.document.body) as HTMLElement | null;
                    const normalizedKey = key === 'Space' ? ' ' : key;
                    const downEvent = new KeyboardEvent('keydown', { key: normalizedKey, bubbles: true, cancelable: true });
                    const notPrevented = active ? active.dispatchEvent(downEvent) : true;
                    if (notPrevented && active && normalizedKey === 'Enter') {
                        if (active instanceof HTMLButtonElement || active instanceof HTMLAnchorElement) {
                            active.click();
                        } else if (active instanceof HTMLInputElement && active.form) {
                            if (typeof active.form.requestSubmit === 'function') {
                                active.form.requestSubmit();
                            } else {
                                active.form.submit();
                            }
                        }
                    }
                    active?.dispatchEvent(new KeyboardEvent('keyup', { key: normalizedKey, bubbles: true }));
                    this.mutatedIframePreviewIds.add(event.previewId);
                } else {
                    const script = buildQaapBrowserInteractScript({
                        action: req.action,
                        selector: req.selector,
                        text: req.text,
                        value: req.value,
                        x: req.x,
                        y: req.y,
                        deltaY: req.deltaY,
                        performClickInDom: true,
                    });
                    const prepared = await this.runIframeInteractWithAutoWait(frame, script);
                    if (!prepared?.ok) {
                        return { handled: true, ok: false, error: prepared?.error ?? `Could not perform ${req.action}.` };
                    }
                    this.mutatedIframePreviewIds.add(event.previewId);
                }
                await this.sleep(Math.min(Math.max(0, req.waitMs ?? 300), 5000));
                return {
                    handled: true,
                    ok: true,
                    result: this.readSameOriginIframeSnapshot(frame, event.httpStatus, wantsScreenshot),
                };
            }

            if (event.operation === 'evaluate') {
                const req = event.request as QaapPreviewEvaluateRequest;
                this.setIframeAgentAura(frame, true);
                const timeoutMs = Math.min(Math.max(500, req.timeoutMs ?? 5000), 15_000);
                // Discard the executing document only while arbitrary page JS is still pending.
                const signal = this.activeSignal;
                const doc = win.document;
                const cancel = (): void => {
                    if (frame.contentDocument === doc) {
                        doc.location.reload();
                    }
                };
                signal?.addEventListener('abort', cancel, { once: true });
                const outcome = await Promise.race([
                    Promise.resolve(win.eval(buildQaapBrowserEvaluateScript(req.expression, req.awaitPromise !== false))) as Promise<{
                        readonly ok: boolean;
                        readonly value?: unknown;
                        readonly error?: string;
                    }>,
                    new Promise<never>((_, reject) => window.setTimeout(() => reject(new Error(`JavaScript evaluation timed out after ${timeoutMs}ms.`)), timeoutMs)),
                ]).finally(() => signal?.removeEventListener('abort', cancel));
                signal?.throwIfAborted();
                if (!outcome?.ok) {
                    return { handled: true, ok: false, error: outcome?.error ?? 'JavaScript evaluation failed.' };
                }
                this.mutatedIframePreviewIds.add(event.previewId);
                const result: QaapAgentPreviewEvaluateResult = {
                    url: win.location.href,
                    value: outcome.value ?? undefined,
                    errors: [],
                    note: QAAP_BROWSER_AGENT_UNTRUSTED_NOTE,
                };
                return { handled: true, ok: true, result };
            }

            if (event.operation === 'flow') {
                const req = event.request as QaapPreviewFlowRequest;
                const fast = req.fast !== false;
                const flowStartedAt = Date.now();
                const steps: QaapPreviewFlowStepOutcome[] = [];
                let ok = true;

                for (let i = 0; i < req.steps.length; i++) {
                    this.activeSignal?.throwIfAborted();
                    const step = req.steps[i];
                    const stepStartedAt = Date.now();
                    try {
                        win = frame.contentWindow as (Window & { eval(code: string): unknown }) | undefined;
                        if (!win || !win.document || !frame.isConnected || !this.matchesTarget(event.conversationId)
                            || !this.matchesPreviewBase(win.location.href, baseUrl)) {
                            throw new Error('Preview iframe is no longer available.');
                        }
                        if (step.op === 'goto') {
                            const nextUrl = resolveQaapPreviewRouteUrl(baseUrl, step.path ?? '/');
                            this.setIframeAgentAura(frame, true);
                            if (win.location.href !== nextUrl) {
                                chrome.setUrl(nextUrl);
                                await this.waitForIframeLoad(frame, step.timeoutMs ?? 8000);
                            }
                            this.setIframeAgentAura(frame, true);
                            steps.push({
                                index: i,
                                op: step.op,
                                ok: true,
                                ms: Date.now() - stepStartedAt,
                                matched: nextUrl,
                            });
                        } else if (step.op === 'wait') {
                            this.setIframeAgentAura(frame, true);
                            if (step.target || step.selector || step.text || step.urlIncludes) {
                                const probe = await this.runIframeInteractWithAutoWait(
                                    frame,
                                    buildQaapBrowserProbeScript({
                                        target: step.target,
                                        selector: step.selector,
                                        text: step.text,
                                        urlIncludes: step.urlIncludes,
                                        absent: step.absent,
                                        highlight: false,
                                    }),
                                    step.timeoutMs ?? 2500,
                                    50,
                                );
                                if (!probe?.ok) {
                                    throw new Error(probe?.error ?? 'Wait condition timed out.');
                                }
                                steps.push({
                                    index: i,
                                    op: step.op,
                                    ok: true,
                                    ms: Date.now() - stepStartedAt,
                                    ...(probe.label ? { matched: probe.label } : {}),
                                });
                            } else {
                                await this.sleep(Math.min(Math.max(0, step.waitMs ?? 300), 5000));
                                steps.push({
                                    index: i,
                                    op: step.op,
                                    ok: true,
                                    ms: Date.now() - stepStartedAt,
                                });
                            }
                        } else if (step.op === 'assert') {
                            const probe = await this.runIframeInteractWithAutoWait(
                                frame,
                                buildQaapBrowserProbeScript({
                                    target: step.target,
                                    selector: step.selector,
                                    text: step.text,
                                    urlIncludes: step.urlIncludes,
                                    absent: step.absent,
                                    highlight: true,
                                }),
                                step.timeoutMs ?? 1500,
                                50,
                            );
                            if (!probe?.ok) {
                                throw new Error(probe?.error ?? 'Assertion failed.');
                            }
                            steps.push({
                                index: i,
                                op: step.op,
                                ok: true,
                                ms: Date.now() - stepStartedAt,
                                ...(probe.label ? { matched: probe.label } : {}),
                            });
                        } else if (step.op === 'press') {
                            const key = (step.key ?? 'Enter').trim();
                            const supportsDomPress = key === 'Enter' || key === 'Escape' || key === ' ' || key === 'Space';
                            if (!supportsDomPress) {
                                throw new Error(`Key press "${key}" requires native browser input (Desktop app or headless session).`);
                            }
                            let matchedLabel: string | undefined;
                            if (step.target || step.selector || step.text) {
                                const focusScript = buildQaapBrowserInteractScript({
                                    action: 'click',
                                    target: step.target,
                                    selector: step.selector,
                                    text: step.text,
                                    performClickInDom: true,
                                    fast,
                                });
                                const prepared = await this.runIframeInteractWithAutoWait(frame, focusScript, step.timeoutMs ?? 2000, 50);
                                if (!prepared?.ok) {
                                    throw new Error(prepared?.error ?? 'Target element not found for press.');
                                }
                                matchedLabel = prepared.label;
                            }
                            const active = (win.document.activeElement ?? win.document.body) as HTMLElement | null;
                            const normalizedKey = key === 'Space' ? ' ' : key;
                            const downEvent = new KeyboardEvent('keydown', { key: normalizedKey, bubbles: true, cancelable: true });
                            const notPrevented = active ? active.dispatchEvent(downEvent) : true;
                            if (notPrevented && active && normalizedKey === 'Enter') {
                                if (active instanceof HTMLButtonElement || active instanceof HTMLAnchorElement) {
                                    active.click();
                                } else if (active instanceof HTMLInputElement && active.form) {
                                    if (typeof active.form.requestSubmit === 'function') {
                                        active.form.requestSubmit();
                                    } else {
                                        active.form.submit();
                                    }
                                }
                            }
                            active?.dispatchEvent(new KeyboardEvent('keyup', { key: normalizedKey, bubbles: true }));
                            this.mutatedIframePreviewIds.add(event.previewId);
                            await this.sleep(fast ? 24 : 70);
                            steps.push({
                                index: i,
                                op: step.op,
                                ok: true,
                                ms: Date.now() - stepStartedAt,
                                matched: matchedLabel || key,
                            });
                        } else {
                            const script = buildQaapBrowserInteractScript({
                                action: step.op,
                                target: step.target,
                                selector: step.selector,
                                text: step.text,
                                value: step.value,
                                x: step.x,
                                y: step.y,
                                deltaY: step.deltaY,
                                performClickInDom: true,
                                fast,
                            });
                            const prepared = await this.runIframeInteractWithAutoWait(frame, script, step.timeoutMs ?? 2000, 50);
                            if (!prepared?.ok) {
                                throw new Error(prepared?.error ?? `Could not perform ${step.op}.`);
                            }
                            this.mutatedIframePreviewIds.add(event.previewId);
                            if (step.waitMs && step.waitMs > 0) {
                                await this.sleep(Math.min(step.waitMs, 5000));
                            } else if (fast) {
                                await this.sleep(20);
                            }
                            steps.push({
                                index: i,
                                op: step.op,
                                ok: true,
                                ms: Date.now() - stepStartedAt,
                                ...(prepared.label ? { matched: prepared.unchanged ? `${prepared.label} (already ${prepared.checked ? 'checked' : 'unchecked'})` : prepared.label } : {}),
                                ...(prepared.checked !== undefined ? { checked: prepared.checked } : {}),
                                ...(prepared.hint ? { hint: prepared.hint } : {}),
                            });
                        }
                    } catch (error) {
                        ok = false;
                        steps.push({
                            index: i,
                            op: step.op,
                            ok: false,
                            ms: Date.now() - stepStartedAt,
                            error: error instanceof Error ? error.message : String(error),
                        });
                        break;
                    }
                }

                this.activeSignal?.throwIfAborted();
                const durationMs = Date.now() - flowStartedAt;
                const needSnapshot = !ok || req.includeSnapshot === true || wantsScreenshot;
                const finalSnapshot = needSnapshot
                    ? this.readSameOriginIframeSnapshot(frame, event.httpStatus, wantsScreenshot)
                    : undefined;
                const currentWin = frame.contentWindow;
                const currentUrl = finalSnapshot?.url || currentWin?.location?.href || baseUrl;
                const title = finalSnapshot?.title || currentWin?.document?.title || undefined;
                const completedSteps = steps.filter(item => item.ok).length;
                // Refresh the agent's view of the page (new rows, their checkboxes) without a full snapshot.
                let elements: QaapAgentPreviewFlowResult['elements'];
                if (!finalSnapshot) {
                    try {
                        const collected = (currentWin as (Window & { eval(code: string): unknown }) | null)?.eval(QAAP_COLLECT_INTERACTIVE_ELEMENTS_SCRIPT);
                        elements = Array.isArray(collected) ? collected as QaapAgentPreviewFlowResult['elements'] : undefined;
                    } catch {
                        elements = undefined;
                    }
                }

                const result: QaapAgentPreviewFlowResult = {
                    ok,
                    completedSteps,
                    totalSteps: req.steps.length,
                    durationMs,
                    url: currentUrl,
                    ...(title ? { title } : {}),
                    readiness: ok ? 'render_ready' : 'failed',
                    steps,
                    issues: [],
                    ...(finalSnapshot ? { snapshot: finalSnapshot } : {}),
                    ...(elements?.length ? { elements } : {}),
                    note: QAAP_BROWSER_AGENT_UNTRUSTED_NOTE,
                };
                return { handled: true, ok: true, result };
            }
            return undefined;
        } catch (error) {
            return {
                handled: true,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            };
        }
    }

    protected readSameOriginIframeSnapshot(
        frame: HTMLIFrameElement,
        httpStatus?: number,
        screenshotRequested?: boolean,
    ): QaapAgentPreviewSnapshotResult {
        const win = frame.contentWindow as (Window & { eval(code: string): unknown }) | null;
        if (!win) {
            throw new Error('Preview iframe is no longer available.');
        }
        const pageData = win.eval(buildQaapBrowserPageReadScript()) as QaapBrowserPageReadPayload;
        const currentUrl = pageData?.url || win.location.href;
        return {
            url: currentUrl,
            ...(httpStatus !== undefined ? { httpStatus } : {}),
            ...(pageData?.title ? { title: pageData.title } : {}),
            readiness: 'render_ready',
            summary: screenshotRequested
                ? `Page rendered at ${currentUrl} (live web iframe DOM state; pixel screenshot requires Desktop app).`
                : `Page rendered at ${currentUrl}.`,
            issues: [],
            text: boundQaapBrowserSnapshotText(pageData?.text ?? ''),
            ...(Array.isArray(pageData?.elements) && pageData.elements.length > 0 ? { elements: pageData.elements } : {}),
            note: QAAP_BROWSER_AGENT_UNTRUSTED_NOTE,
        };
    }

    protected async waitForFlowFrame(baseUrl: string, conversationId: string): Promise<EmbeddedAgentPreviewChrome | undefined> {
        const deadline = Date.now() + 8000;
        while (!this.disposed && Date.now() < deadline && this.matchesTarget(conversationId)) {
            const chrome = this.host.getMountedPreviewChrome();
            const frame = chrome?.frame;
            if (frame?.isConnected && frame.style.display !== 'none') {
                try {
                    const win = frame.contentWindow;
                    if (win && this.matchesPreviewBase(win.location.href, baseUrl) && win.document.readyState !== 'loading') {
                        return chrome;
                    }
                } catch {
                    // The previous isolated document is still being replaced.
                }
            }
            await this.sleep(60);
        }
        return undefined;
    }

    protected async ensureIframeLoaded(frame: HTMLIFrameElement, expectedBaseUrl: string): Promise<void> {
        const deadline = Date.now() + 8000;
        while (!this.disposed && frame.isConnected && Date.now() < deadline) {
            try {
                const win = frame.contentWindow;
                const href = win?.location?.href ?? '';
                const readyState = win?.document?.readyState ?? '';
                if (href && href !== 'about:blank' && this.matchesPreviewBase(href, expectedBaseUrl) && readyState !== 'loading') {
                    return;
                }
            } catch {
                return;
            }
            await this.sleep(60);
        }
    }

    protected async runIframeInteractWithAutoWait(
        frame: HTMLIFrameElement,
        script: string,
        maxWaitMs: number = 2400,
        pollIntervalMs: number = 120,
    ): Promise<QaapBrowserPreparedTarget> {
        const deadline = Date.now() + maxWaitMs;
        let last: QaapBrowserPreparedTarget = { ok: false, error: 'Target element not found.' };
        while (!this.disposed) {
            this.activeSignal?.throwIfAborted();
            const win = frame.contentWindow as (Window & { eval(code: string): unknown }) | null;
            if (!win) {
                return { ok: false, error: 'Preview iframe is no longer available.' };
            }
            // A navigation can discard the iframe's timers in the middle of a cursor
            // animation, leaving its promise pending forever. Use the parent clock and
            // stop without replaying an action that may already have taken effect.
            let timer: number | undefined;
            const signal = this.activeSignal;
            const cancel = (): void => {
                try {
                    win.eval(QAAP_CANCEL_BROWSER_ACTION_SCRIPT);
                } catch {
                    // The document may already have navigated.
                }
            };
            signal?.addEventListener('abort', cancel, { once: true });
            try {
                last = await Promise.race([
                    Promise.resolve(win.eval(script)) as Promise<QaapBrowserPreparedTarget>,
                    new Promise<never>((_, reject) => {
                        timer = window.setTimeout(() => reject(new Error('Preview action interrupted. Check the page before retrying.')),
                            Math.max(0, deadline - Date.now()) + 1000);
                    }),
                ]);
            } finally {
                signal?.removeEventListener('abort', cancel);
                window.clearTimeout(timer);
            }
            signal?.throwIfAborted();
            if (last?.ok || Date.now() >= deadline) {
                return last;
            }
            await this.sleep(pollIntervalMs);
        }
        return last;
    }

    protected setIframeAgentAura(frame: HTMLIFrameElement | undefined, active: boolean): void {
        if (!frame || frame.style.display === 'none') {
            return;
        }
        try {
            const win = frame.contentWindow as (Window & { eval(code: string): unknown }) | null;
            if (!win || !win.document) {
                return;
            }
            win.eval(buildQaapBrowserAgentAuraScript(active));
        } catch {
            // Cross-origin iframe or disconnected document — outer chrome border still glows cleanly.
        }
    }

    protected waitForIframeLoad(frame: HTMLIFrameElement, timeoutMs: number): Promise<void> {
        const signal = this.activeSignal;
        signal?.throwIfAborted();
        return new Promise<void>(resolve => {
            let settled = false;
            const done = (): void => {
                if (settled) {
                    return;
                }
                settled = true;
                window.clearTimeout(timer);
                signal?.removeEventListener('abort', done);
                frame.removeEventListener('load', done);
                resolve();
            };
            const timer = window.setTimeout(done, timeoutMs);
            frame.addEventListener('load', done, { once: true });
            signal?.addEventListener('abort', done, { once: true });
        }).then(() => signal?.throwIfAborted());
    }

    protected sleep(ms: number): Promise<void> {
        const signal = this.activeSignal;
        signal?.throwIfAborted();
        return new Promise<void>((resolve, reject) => {
            const abort = (): void => {
                window.clearTimeout(timer);
                reject(signal?.reason);
            };
            const timer = window.setTimeout(() => {
                signal?.removeEventListener('abort', abort);
                resolve();
            }, ms);
            signal?.addEventListener('abort', abort, { once: true });
        });
    }

    protected localizeActionLabel(rawLabel?: string): string {
        if (!rawLabel) {
            return nls.localize('qaap/preview/agentControlling', 'Agent controlling browser');
        }
        return nls.localizeByDefault('Agent: {0}', rawLabel);
    }

    protected showActivity(chrome: EmbeddedAgentPreviewChrome, label: string, autoClear: boolean = true): void {
        if (this.activityClearTimer !== undefined) {
            window.clearTimeout(this.activityClearTimer);
            this.activityClearTimer = undefined;
        }
        if (this.activeActivityChrome && this.activeActivityChrome !== chrome) {
            this.activeActivityChrome.setAgentActivity?.(undefined);
            this.setIframeAgentAura(this.activeActivityChrome.frame, false);
        }
        this.activeActivityChrome = chrome;
        chrome.setAgentActivity?.(label);
        if (autoClear) {
            this.scheduleClearActivity(chrome);
        }
    }

    protected scheduleClearActivity(chrome: EmbeddedAgentPreviewChrome): void {
        if (this.activityClearTimer !== undefined) {
            window.clearTimeout(this.activityClearTimer);
        }
        this.activityClearTimer = window.setTimeout(() => {
            this.activityClearTimer = undefined;
            if (this.activeActivityChrome === chrome) {
                chrome.setAgentActivity?.(undefined);
                this.setIframeAgentAura(chrome.frame, false);
                this.activeActivityChrome = undefined;
            }
        }, ACTIVITY_CLEAR_DELAY_MS);
    }

    protected async postResult(payload: QaapAgentPreviewLiveResultPayload): Promise<void> {
        const fetchFn = this.deps.fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(window) : undefined);
        if (!fetchFn) {
            return;
        }
        let response: Response;
        try {
            response = await fetchFn(RESULT_URL, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
        } catch {
            // Network drop — backend command timeout will recover cleanly.
            return;
        }
        if (response.ok || payload.handled !== true || payload.ok === false) {
            return;
        }
        // The endpoint refused a handled result (for example over its body limit). Say so, so the agent gets a failure
        // now instead of a timeout. The failure itself is not a handled result, so this does not loop.
        const error = response.status === 413
            ? 'The result is too large to send to the agent; ask for a smaller range.'
            : `The result could not be delivered to the agent (HTTP ${response.status}).`;
        console.warn(`[qaap] live result for ${payload.requestId} refused: HTTP ${response.status}`);
        await this.postResult({ requestId: payload.requestId, handled: true, ok: false, error });
    }
}
