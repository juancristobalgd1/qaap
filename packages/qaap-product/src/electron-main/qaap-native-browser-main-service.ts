// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { BrowserWindow, shell, webContents, WebContentsView, type Session, type WebContents } from 'electron';
import { setTimeout as delay } from 'timers/promises';
import { injectable } from '@theia/core/shared/inversify';
import type { ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import {
    isAllowedQaapNativeBrowserUrl,
    QAAP_NATIVE_BROWSER_MIN_VISIBLE_PX,
    describeQaapNativeBrowserViewportMismatch,
    sanitizeQaapNativeBrowserBounds,
    type QaapNativeBrowserBounds,
    type QaapNativeBrowserClient,
    type QaapNativeBrowserConsoleEntry,
    type QaapNativeBrowserConsoleRequest,
    type QaapNativeBrowserConsoleResult,
    type QaapNativeBrowserEnsureOptions,
    type QaapNativeBrowserEvaluateRequest,
    type QaapNativeBrowserEvaluateResult,
    type QaapNativeBrowserFlowRequest,
    type QaapNativeBrowserFlowResult,
    type QaapNativeBrowserFlowStepOutcome,
    type QaapNativeBrowserInteractRequest,
    type QaapNativeBrowserInteractiveElement,
    type QaapNativeBrowserNavigateRequest,
    type QaapNativeBrowserService,
    type QaapNativeBrowserSnapshotRequest,
    type QaapNativeBrowserSnapshotResult,
    type QaapNativeBrowserStateEvent,
} from '@theia/qaap-adapters/lib/common/qaap-native-browser-protocol';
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

const MAX_CONSOLE_ENTRIES = 200;
const DEFAULT_NAVIGATE_SETTLE_MS = 500;
const DEFAULT_INTERACT_SETTLE_MS = 320;
const DEFAULT_LOAD_WAIT_MS = 15_000;
const MAX_WAIT_MS = 5000;
const MAX_SCREENSHOT_BYTES = 1_000_000;

interface ManagedNativeBrowserView {
    readonly viewId: string;
    readonly webContentsId: number;
    readonly ownerWebContentsId: number;
    readonly window: BrowserWindow;
    readonly view: WebContentsView;
    readonly shellOrigin?: string;
    readonly consoleEntries: QaapNativeBrowserConsoleEntry[];
    url: string;
    title?: string;
    loading: boolean;
    focused: boolean;
    visible: boolean;
    bounds: QaapNativeBrowserBounds;
    destroyed: boolean;
}

/**
 * Manages Electron native `WebContentsView` instances backing Qaap's embedded Browser tabs.
 *
 * Each view lives outside the renderer DOM, so React/Theia re-renders, SSE updates, and background
 * preview probes never reload the page or wipe user form input. Views use Electron's default
 * session (so Qaap preview auth cookies and site logins persist) with strict sandboxing
 * (`contextIsolation: true, nodeIntegration: false, sandbox: true`).
 */
@injectable()
export class QaapNativeBrowserMainService implements QaapNativeBrowserService, ElectronMainApplicationContribution {

    protected client: QaapNativeBrowserClient | undefined;
    protected readonly views = new Map<string, ManagedNativeBrowserView>();
    protected readonly viewsByWebContentsId = new Map<number, ManagedNativeBrowserView>();
    protected readonly wiredWebRequestSessions = new WeakSet<Session>();
    protected readonly windowCleanupWired = new Set<number>();

    setClient(client: QaapNativeBrowserClient | undefined): void {
        this.client = client;
        if (!client) {
            // Renderer disconnected (e.g. window closed or F5 reload): tear down orphaned native views.
            void this.destroyAllForOwner();
        }
    }

    dispose(): void {
        void this.destroyAllForOwner();
    }

    onStop(): void {
        void this.destroyAllForOwner();
    }

    protected resolveOwnerWindow(ownerWebContentsId?: number): BrowserWindow | undefined {
        if (ownerWebContentsId !== undefined) {
            const wc = webContents.fromId(ownerWebContentsId);
            if (wc && !wc.isDestroyed()) {
                const win = BrowserWindow.fromWebContents(wc);
                if (win && !win.isDestroyed()) {
                    return win;
                }
            }
        }
        const focused = BrowserWindow.getFocusedWindow();
        if (focused && !focused.isDestroyed()) {
            return focused;
        }
        return BrowserWindow.getAllWindows().find(win => !win.isDestroyed());
    }

    protected emitState(entry: ManagedNativeBrowserView, error?: QaapNativeBrowserStateEvent['error']): QaapNativeBrowserStateEvent {
        const wc = entry.view.webContents;
        const alive = !entry.destroyed && !wc.isDestroyed();
        const history = alive ? wc.navigationHistory : undefined;
        const event: QaapNativeBrowserStateEvent = {
            viewId: entry.viewId,
            url: entry.url,
            ...(entry.title ? { title: entry.title } : {}),
            loading: entry.loading,
            canGoBack: history ? history.canGoBack() : false,
            canGoForward: history ? history.canGoForward() : false,
            focused: entry.focused,
            ...(error ? { error } : {}),
        };
        try {
            this.client?.onStateChanged(event);
        } catch {
            // Renderer may be mid-reload.
        }
        return event;
    }

    protected ensureWindowCleanup(win: BrowserWindow, ownerWebContentsId: number): void {
        if (this.windowCleanupWired.has(win.id)) {
            return;
        }
        this.windowCleanupWired.add(win.id);
        win.once('closed', () => {
            this.windowCleanupWired.delete(win.id);
            void this.destroyAllForOwner(ownerWebContentsId);
        });
    }

    async ensureView(options: QaapNativeBrowserEnsureOptions): Promise<QaapNativeBrowserStateEvent> {
        const existing = this.views.get(options.viewId);
        if (existing && !existing.destroyed && !existing.window.isDestroyed() && !existing.view.webContents.isDestroyed()) {
            if (options.url && isAllowedQaapNativeBrowserUrl(options.url, existing.shellOrigin) && options.url !== existing.url) {
                await this.navigate(options.viewId, options.url);
            }
            return this.emitState(existing);
        }
        if (existing) {
            this.destroyEntry(existing);
        }

        const win = this.resolveOwnerWindow(options.ownerWebContentsId);
        if (!win) {
            return {
                viewId: options.viewId,
                url: options.url ?? '',
                loading: false,
                canGoBack: false,
                canGoForward: false,
            };
        }

        const ownerWebContentsId = options.ownerWebContentsId ?? win.webContents.id;
        this.ensureWindowCleanup(win, ownerWebContentsId);

        const view = new WebContentsView({
            webPreferences: {
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
            },
        });
        view.setVisible(false);
        view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
        win.contentView.addChildView(view);

        const wc = view.webContents;
        const entry: ManagedNativeBrowserView = {
            viewId: options.viewId,
            webContentsId: wc.id,
            ownerWebContentsId,
            window: win,
            view,
            shellOrigin: options.shellOrigin,
            consoleEntries: [],
            url: '',
            loading: false,
            focused: false,
            visible: false,
            bounds: { x: 0, y: 0, width: 0, height: 0 },
            destroyed: false,
        };
        this.views.set(options.viewId, entry);
        this.viewsByWebContentsId.set(wc.id, entry);
        this.ensureSessionNetworkCapture(wc.session);

        this.applyNavigationPolicy(wc, entry);
        wc.setWindowOpenHandler(({ url }) => {
            if (isAllowedQaapNativeBrowserUrl(url, entry.shellOrigin)) {
                void shell.openExternal(url);
            }
            return { action: 'deny' };
        });

        wc.on('console-message', (details, legacyLevel, legacyMessage) => {
            if (entry.destroyed) {
                return;
            }
            const rawLevel = typeof details?.level === 'string'
                ? details.level
                : legacyLevel === 3 ? 'error' : legacyLevel === 2 ? 'warning' : 'info';
            const text = typeof details?.message === 'string' ? details.message : String(legacyMessage ?? '');
            const kind: QaapNativeBrowserConsoleEntry['kind'] = rawLevel === 'error'
                ? 'error'
                : rawLevel === 'warning'
                    ? 'warn'
                    : 'log';
            this.pushConsoleEntry(entry, {
                kind,
                text: text.slice(0, 600),
                timestamp: new Date().toISOString(),
            });
        });
        wc.on('render-process-gone', (_event, details) => {
            if (entry.destroyed) {
                return;
            }
            this.pushConsoleEntry(entry, {
                kind: 'error',
                text: `render-process-gone: ${details?.reason ?? 'crashed'}`,
                timestamp: new Date().toISOString(),
            });
        });

        wc.on('did-start-loading', () => {
            if (entry.destroyed) {
                return;
            }
            entry.loading = true;
            this.emitState(entry);
        });
        wc.on('did-stop-loading', () => {
            if (entry.destroyed) {
                return;
            }
            entry.loading = false;
            const current = wc.getURL();
            if (current && current !== 'about:blank') {
                entry.url = current;
            }
            this.emitState(entry);
        });
        wc.on('did-navigate', (_event, url) => {
            if (entry.destroyed) {
                return;
            }
            if (url && url !== 'about:blank') {
                entry.url = url;
            }
            this.emitState(entry);
        });
        wc.on('did-navigate-in-page', (_event, url) => {
            if (entry.destroyed) {
                return;
            }
            if (url && url !== 'about:blank') {
                entry.url = url;
            }
            this.emitState(entry);
        });
        wc.on('page-title-updated', (_event, title) => {
            if (entry.destroyed) {
                return;
            }
            entry.title = title;
            this.emitState(entry);
        });
        wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
            // ERR_ABORTED (-3) happens normally during rapid redirects/reloads; ignore it.
            if (entry.destroyed || !isMainFrame || errorCode === -3) {
                return;
            }
            entry.loading = false;
            this.pushConsoleEntry(entry, {
                kind: 'network',
                text: `load failed (${errorCode}): ${errorDescription}`,
                url: validatedURL.slice(0, 300),
                timestamp: new Date().toISOString(),
            });
            this.emitState(entry, { code: errorCode, description: errorDescription, url: validatedURL });
        });
        wc.on('focus', () => {
            if (entry.destroyed) {
                return;
            }
            entry.focused = true;
            this.emitState(entry);
        });
        wc.on('blur', () => {
            if (entry.destroyed) {
                return;
            }
            entry.focused = false;
            this.emitState(entry);
        });

        if (options.url && isAllowedQaapNativeBrowserUrl(options.url, entry.shellOrigin)) {
            await this.navigate(options.viewId, options.url);
        }

        return this.emitState(entry);
    }

    /**
     * Theia's `onWebContentsCreated` adds a `will-navigate` guard to EVERY WebContents that cancels all
     * renderer-initiated navigation (it protects the shell window). The Browser view hosts the user's app,
     * which must follow its own redirects, links, form posts and reloads: an app whose `/` redirects to
     * `app.html` stayed on a blank page, and reload was cancelled (ERR_ABORTED). Replace that guard here
     * with the Browser's own URL policy (http/https, never the Qaap shell itself).
     */
    protected applyNavigationPolicy(wc: WebContents, entry: Pick<ManagedNativeBrowserView, 'shellOrigin'>): void {
        wc.removeAllListeners('will-navigate');
        wc.on('will-navigate', event => {
            if (!isAllowedQaapNativeBrowserUrl(event.url, entry.shellOrigin)) {
                event.preventDefault();
            }
        });
    }

    async navigate(viewId: string, url: string, options?: { readonly hard?: boolean }): Promise<void> {
        const entry = this.views.get(viewId);
        if (!entry || entry.destroyed || entry.view.webContents.isDestroyed()) {
            return;
        }
        if (!isAllowedQaapNativeBrowserUrl(url, entry.shellOrigin)) {
            return;
        }
        entry.url = url;
        entry.loading = true;
        this.emitState(entry);
        const target = options?.hard
            ? (url.includes('?') ? `${url}&_qaap_cache_bust=${Date.now()}` : `${url}?_qaap_cache_bust=${Date.now()}`)
            : url;
        try {
            await entry.view.webContents.loadURL(target);
        } catch {
            // `did-fail-load` already reports real errors; aborted navigations throw harmlessly.
        }
    }

    async setBounds(viewId: string, bounds: QaapNativeBrowserBounds, visible: boolean): Promise<void> {
        const entry = this.views.get(viewId);
        if (!entry || entry.destroyed || entry.window.isDestroyed() || entry.view.webContents.isDestroyed()) {
            return;
        }
        const safe = sanitizeQaapNativeBrowserBounds(bounds);
        const shouldShow = visible
            && safe.width >= QAAP_NATIVE_BROWSER_MIN_VISIBLE_PX
            && safe.height >= QAAP_NATIVE_BROWSER_MIN_VISIBLE_PX;
        entry.bounds = safe;
        entry.visible = shouldShow;
        if (!shouldShow) {
            entry.view.setVisible(false);
            return;
        }
        entry.view.setBounds(safe);
        entry.view.setVisible(true);
    }

    async capturePlaceholder(viewId: string): Promise<string | undefined> {
        const entry = this.views.get(viewId);
        if (!entry || entry.destroyed || !entry.visible || entry.view.webContents.isDestroyed()) {
            return undefined;
        }
        try {
            const image = await entry.view.webContents.capturePage();
            if (image.isEmpty()) {
                return undefined;
            }
            return `data:image/jpeg;base64,${image.toJPEG(80).toString('base64')}`;
        } catch {
            return undefined;
        }
    }

    async goBack(viewId: string): Promise<void> {
        const entry = this.views.get(viewId);
        if (!entry || entry.destroyed || entry.view.webContents.isDestroyed()) {
            return;
        }
        if (entry.view.webContents.navigationHistory.canGoBack()) {
            entry.view.webContents.navigationHistory.goBack();
        }
    }

    async goForward(viewId: string): Promise<void> {
        const entry = this.views.get(viewId);
        if (!entry || entry.destroyed || entry.view.webContents.isDestroyed()) {
            return;
        }
        if (entry.view.webContents.navigationHistory.canGoForward()) {
            entry.view.webContents.navigationHistory.goForward();
        }
    }

    async reload(viewId: string, hard?: boolean): Promise<void> {
        const entry = this.views.get(viewId);
        if (!entry || entry.destroyed || entry.view.webContents.isDestroyed()) {
            return;
        }
        if (hard) {
            entry.view.webContents.reloadIgnoringCache();
        } else {
            entry.view.webContents.reload();
        }
    }

    async focus(viewId: string): Promise<void> {
        const entry = this.views.get(viewId);
        if (!entry || entry.destroyed || !entry.visible || entry.view.webContents.isDestroyed()) {
            return;
        }
        entry.view.webContents.focus();
    }

    async openDevTools(viewId: string): Promise<void> {
        const entry = this.views.get(viewId);
        if (!entry || entry.destroyed || entry.view.webContents.isDestroyed()) {
            return;
        }
        entry.view.webContents.openDevTools({ mode: 'detach' });
    }

    async destroyView(viewId: string): Promise<void> {
        const entry = this.views.get(viewId);
        if (entry) {
            this.destroyEntry(entry);
        }
    }

    async destroyAllForOwner(ownerWebContentsId?: number): Promise<void> {
        for (const entry of [...this.views.values()]) {
            if (ownerWebContentsId === undefined || entry.ownerWebContentsId === ownerWebContentsId) {
                this.destroyEntry(entry);
            }
        }
    }

    protected destroyEntry(entry: ManagedNativeBrowserView): void {
        if (entry.destroyed) {
            return;
        }
        entry.destroyed = true;
        this.views.delete(entry.viewId);
        this.viewsByWebContentsId.delete(entry.webContentsId);
        try {
            if (!entry.window.isDestroyed()) {
                entry.window.contentView.removeChildView(entry.view);
            }
        } catch {
            // Window may already be tearing down.
        }
        try {
            if (!entry.view.webContents.isDestroyed()) {
                entry.view.webContents.close();
            }
        } catch {
            // Ignore close errors during shutdown.
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Live agent browser automation (drives the exact visible WebContentsView in real time)
    // ---------------------------------------------------------------------------------------------

    protected pushConsoleEntry(entry: ManagedNativeBrowserView, item: QaapNativeBrowserConsoleEntry): void {
        entry.consoleEntries.push(item);
        if (entry.consoleEntries.length > MAX_CONSOLE_ENTRIES) {
            entry.consoleEntries.splice(0, entry.consoleEntries.length - MAX_CONSOLE_ENTRIES);
        }
    }

    protected ensureSessionNetworkCapture(sess: Session | undefined): void {
        if (!sess || this.wiredWebRequestSessions.has(sess)) {
            return;
        }
        this.wiredWebRequestSessions.add(sess);
        try {
            sess.webRequest.onCompleted(details => {
                if (details.webContentsId === undefined || details.statusCode < 400) {
                    return;
                }
                const entry = this.viewsByWebContentsId.get(details.webContentsId);
                if (!entry || entry.destroyed) {
                    return;
                }
                this.pushConsoleEntry(entry, {
                    kind: 'network',
                    status: details.statusCode,
                    url: details.url.slice(0, 300),
                    text: `HTTP ${details.statusCode} ${details.url.slice(0, 260)}`,
                    timestamp: new Date().toISOString(),
                });
            });
            sess.webRequest.onErrorOccurred(details => {
                if (details.webContentsId === undefined || details.error === 'net::ERR_ABORTED') {
                    return;
                }
                const entry = this.viewsByWebContentsId.get(details.webContentsId);
                if (!entry || entry.destroyed) {
                    return;
                }
                this.pushConsoleEntry(entry, {
                    kind: 'network',
                    url: details.url.slice(0, 300),
                    text: `request failed: ${details.error}`,
                    timestamp: new Date().toISOString(),
                });
            });
        } catch {
            // Best-effort: tests with stubbed sessions may omit webRequest.
        }
    }

    protected requireLiveView(viewId: string): ManagedNativeBrowserView {
        const entry = this.views.get(viewId);
        if (!entry || entry.destroyed || entry.view.webContents.isDestroyed()) {
            throw new Error(`Native browser view "${viewId}" is not active.`);
        }
        return entry;
    }

    protected waitForViewReady(entry: ManagedNativeBrowserView, timeoutMs: number = DEFAULT_LOAD_WAIT_MS): Promise<void> {
        const wc = entry.view.webContents;
        if (!wc.isLoadingMainFrame()) {
            return Promise.resolve();
        }
        return new Promise(resolve => {
            let settled = false;
            const finish = (): void => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                wc.removeListener('did-finish-load', finish);
                wc.removeListener('did-stop-loading', finish);
                wc.removeListener('did-fail-load', finish);
                resolve();
            };
            const timer = setTimeout(finish, timeoutMs);
            wc.once('did-finish-load', finish);
            wc.once('did-stop-loading', finish);
            wc.once('did-fail-load', finish);
        });
    }

    protected async readViewSnapshot(
        entry: ManagedNativeBrowserView,
        options: {
            readonly httpStatus?: number;
            readonly screenshot?: boolean;
            readonly issueStartIndex?: number;
            readonly requestedSize?: { readonly width?: number; readonly height?: number };
        },
    ): Promise<QaapNativeBrowserSnapshotResult> {
        const wc = entry.view.webContents;
        const pageData = await wc.executeJavaScript(buildQaapBrowserPageReadScript(), true)
            .catch(() => ({ title: entry.title ?? '', text: '', elements: [], url: wc.getURL() || entry.url })) as QaapBrowserPageReadPayload;
        const currentUrl = pageData?.url || wc.getURL() || entry.url;
        const sinceIndex = options.issueStartIndex ?? 0;
        const recentErrors = entry.consoleEntries
            .slice(sinceIndex)
            .filter(item => item.kind === 'error' || item.kind === 'network')
            .slice(-15)
            .map(item => item.text);

        let image: QaapNativeBrowserSnapshotResult['image'];
        if (options.screenshot) {
            try {
                const nativeImage = await wc.capturePage();
                let png = nativeImage.toPNG();
                if (png.length > MAX_SCREENSHOT_BYTES) {
                    const size = nativeImage.getSize();
                    const scale = Math.sqrt(MAX_SCREENSHOT_BYTES / Math.max(png.length, 1));
                    const resized = nativeImage.resize({
                        width: Math.max(320, Math.round(size.width * scale)),
                        quality: 'good',
                    });
                    png = resized.toPNG();
                }
                if (png.length > 0) {
                    image = { data: png.toString('base64'), mimeType: 'image/png' };
                }
            } catch {
                // Capture can fail transiently while a view is hidden; return DOM snapshot cleanly.
            }
        }

        const readiness: QaapNativeBrowserSnapshotResult['readiness'] = recentErrors.length > 0 ? 'failed' : 'render_ready';
        const summary = recentErrors.length > 0
            ? `Page loaded at ${currentUrl} with ${recentErrors.length} runtime/network error(s).`
            : `Page rendered at ${currentUrl}.`;
        const sizeMismatch = options.requestedSize
            ? describeQaapNativeBrowserViewportMismatch(options.requestedSize, entry.bounds)
            : undefined;

        return {
            url: currentUrl,
            ...(options.httpStatus !== undefined ? { httpStatus: options.httpStatus } : {}),
            ...(pageData?.title ? { title: pageData.title } : {}),
            readiness,
            summary: sizeMismatch ? `${summary} ${sizeMismatch}` : summary,
            issues: recentErrors,
            text: boundQaapBrowserSnapshotText(pageData?.text ?? ''),
            ...(Array.isArray(pageData?.elements) && pageData.elements.length > 0 ? { elements: pageData.elements } : {}),
            note: QAAP_BROWSER_AGENT_UNTRUSTED_NOTE,
            ...(image ? { image } : {}),
        };
    }

    protected async ensureViewLoaded(entry: ManagedNativeBrowserView, baseUrl?: string): Promise<void> {
        const wc = entry.view.webContents;
        const current = wc.getURL() || entry.url;
        if ((!current || current === 'about:blank') && baseUrl && isAllowedQaapNativeBrowserUrl(baseUrl, entry.shellOrigin)) {
            await this.navigate(entry.viewId, baseUrl);
        }
        await this.waitForViewReady(entry);
    }

    protected setViewAgentAura(wc: WebContents, active: boolean, holdMs?: number): void {
        if (wc.isDestroyed()) {
            return;
        }
        void wc.executeJavaScript(buildQaapBrowserAgentAuraScript(active, holdMs), true).catch(() => undefined);
    }

    protected readonly agentCommands = new Map<string, { viewId: string; controller: AbortController }>();

    async cancelAgentCommand(viewId: string, requestId: string): Promise<void> {
        const command = this.agentCommands.get(requestId);
        if (command?.viewId === viewId) {
            command.controller.abort();
        }
    }

    protected async withAgentCommand<T>(viewId: string, requestId: string | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
        const controller = new AbortController();
        if (!requestId) {
            return run(controller.signal);
        }
        const wc = this.requireLiveView(viewId).view.webContents;
        const cancel = (): void => {
            if (!wc.isDestroyed()) {
                wc.executeJavaScript(QAAP_CANCEL_BROWSER_ACTION_SCRIPT, true).catch(() => undefined);
            }
        };
        this.agentCommands.set(requestId, { viewId, controller });
        controller.signal.addEventListener('abort', cancel, { once: true });
        try {
            return await run(controller.signal);
        } finally {
            controller.signal.removeEventListener('abort', cancel);
            this.agentCommands.delete(requestId);
        }
    }

    async agentSnapshot(viewId: string, request: QaapNativeBrowserSnapshotRequest): Promise<QaapNativeBrowserSnapshotResult> {
        return this.withAgentCommand(viewId, request.requestId, signal => this.doAgentSnapshot(viewId, request, signal));
    }

    protected async doAgentSnapshot(viewId: string, request: QaapNativeBrowserSnapshotRequest, signal: AbortSignal): Promise<QaapNativeBrowserSnapshotResult> {
        const entry = this.requireLiveView(viewId);
        const startIdx = entry.consoleEntries.length;
        await this.ensureViewLoaded(entry, request.baseUrl);
        signal.throwIfAborted();
        const base = request.baseUrl || entry.view.webContents.getURL() || entry.url;
        if (request.path && base) {
            const targetUrl = resolveQaapPreviewRouteUrl(base, request.path);
            if (isAllowedQaapNativeBrowserUrl(targetUrl, entry.shellOrigin) && targetUrl !== entry.view.webContents.getURL()) {
                await this.navigate(viewId, targetUrl);
                await this.waitForViewReady(entry);
            }
        }
        this.setViewAgentAura(entry.view.webContents, true);
        const waitMs = Math.min(Math.max(0, request.waitMs ?? 200), MAX_WAIT_MS);
        if (waitMs > 0) {
            await delay(waitMs, undefined, { signal });
        }
        return this.readViewSnapshot(entry, {
            httpStatus: request.httpStatus,
            screenshot: request.screenshot,
            issueStartIndex: startIdx,
            requestedSize: request,
        });
    }

    async agentNavigate(viewId: string, request: QaapNativeBrowserNavigateRequest): Promise<QaapNativeBrowserSnapshotResult> {
        return this.withAgentCommand(viewId, request.requestId, signal => this.doAgentNavigate(viewId, request, signal));
    }

    protected async doAgentNavigate(viewId: string, request: QaapNativeBrowserNavigateRequest, signal: AbortSignal): Promise<QaapNativeBrowserSnapshotResult> {
        const entry = this.requireLiveView(viewId);
        const wc = entry.view.webContents;
        const startIdx = entry.consoleEntries.length;
        const base = request.baseUrl || wc.getURL() || entry.url;
        this.setViewAgentAura(wc, true);
        if (request.back) {
            if (wc.navigationHistory.canGoBack()) {
                wc.navigationHistory.goBack();
                await this.waitForViewReady(entry);
            }
        } else if (request.forward) {
            if (wc.navigationHistory.canGoForward()) {
                wc.navigationHistory.goForward();
                await this.waitForViewReady(entry);
            }
        } else if (request.reload) {
            wc.reloadIgnoringCache();
            await this.waitForViewReady(entry);
        } else if (base) {
            const targetUrl = resolveQaapPreviewRouteUrl(base, request.path);
            if (!isAllowedQaapNativeBrowserUrl(targetUrl, entry.shellOrigin)) {
                throw new Error(`Navigation target "${targetUrl}" is not allowed.`);
            }
            if (targetUrl !== wc.getURL()) {
                await this.navigate(viewId, targetUrl);
            }
            await this.waitForViewReady(entry);
        }
        signal.throwIfAborted();
        this.setViewAgentAura(wc, true);
        const waitMs = Math.min(Math.max(0, request.waitMs ?? DEFAULT_NAVIGATE_SETTLE_MS), MAX_WAIT_MS);
        if (waitMs > 0) {
            await delay(waitMs, undefined, { signal });
        }
        return this.readViewSnapshot(entry, {
            httpStatus: request.httpStatus,
            screenshot: request.screenshot,
            issueStartIndex: startIdx,
            requestedSize: request,
        });
    }

    /**
     * Executes an interaction script with Playwright-like auto-wait (up to ~2.4s) so SPA hydration
     * or animations right after `preview_start` / route changes don't flake with "element not found".
     */
    protected async runInteractScriptWithAutoWait(
        signal: AbortSignal,
        wc: WebContents,
        script: string,
        maxWaitMs: number = 2400,
        pollIntervalMs: number = 150,
    ): Promise<QaapBrowserPreparedTarget> {
        const deadline = Date.now() + maxWaitMs;
        let last: QaapBrowserPreparedTarget = { ok: false, error: 'Target element not found.' };
        while (true) {
            signal.throwIfAborted();
            last = await wc.executeJavaScript(script, true) as QaapBrowserPreparedTarget;
            signal.throwIfAborted();
            if (last?.ok || Date.now() >= deadline) {
                return last;
            }
            await delay(pollIntervalMs, undefined, { signal });
        }
    }

    async agentInteract(viewId: string, request: QaapNativeBrowserInteractRequest): Promise<QaapNativeBrowserSnapshotResult> {
        return this.withAgentCommand(viewId, request.requestId, signal => this.doAgentInteract(viewId, request, signal));
    }

    protected async doAgentInteract(viewId: string, request: QaapNativeBrowserInteractRequest, signal: AbortSignal): Promise<QaapNativeBrowserSnapshotResult> {
        const entry = this.requireLiveView(viewId);
        const wc = entry.view.webContents;
        await this.ensureViewLoaded(entry, request.baseUrl);
        signal.throwIfAborted();
        const startIdx = entry.consoleEntries.length;

        if (request.action === 'wait') {
            this.setViewAgentAura(wc, true);
            const ms = Math.min(Math.max(0, request.waitMs ?? 500), MAX_WAIT_MS);
            await delay(ms, undefined, { signal });
            return this.readViewSnapshot(entry, {
                httpStatus: request.httpStatus,
                screenshot: request.screenshot,
                issueStartIndex: startIdx,
                requestedSize: request,
            });
        }

        if (request.action === 'press') {
            if (request.selector || request.target || request.text) {
                const prepared = await this.runInteractScriptWithAutoWait(
                    signal,
                    wc,
                    buildQaapBrowserInteractScript({
                        action: 'click',
                        target: request.target,
                        selector: request.selector,
                        text: request.text,
                        performClickInDom: true,
                    }),
                );
                if (!prepared?.ok) {
                    throw new Error(prepared?.error ?? 'Target element not found for press.');
                }
            }
            this.dispatchNativeKeyPress(wc, request.key ?? 'Enter');
        } else {
            const prepared = await this.runInteractScriptWithAutoWait(
                signal,
                wc,
                buildQaapBrowserInteractScript({
                    action: request.action,
                    target: request.target,
                    selector: request.selector,
                    text: request.text,
                    value: request.value,
                    x: request.x,
                    y: request.y,
                    deltaY: request.deltaY,
                    performClickInDom: false,
                }),
            );
            if (!prepared?.ok) {
                throw new Error(prepared?.error ?? `Could not perform ${request.action}.`);
            }
            if (!prepared.performedInDom) {
                if (request.action === 'click' && prepared.cx !== undefined && prepared.cy !== undefined) {
                    const x = Math.round(prepared.cx);
                    const y = Math.round(prepared.cy);
                    wc.sendInputEvent({ type: 'mouseMove', x, y });
                    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
                    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
                } else if (request.action === 'hover' && prepared.cx !== undefined && prepared.cy !== undefined) {
                    wc.sendInputEvent({ type: 'mouseMove', x: Math.round(prepared.cx), y: Math.round(prepared.cy) });
                } else if (request.action === 'type') {
                    await wc.insertText(request.value ?? request.text ?? '');
                }
            }
        }

        const waitMs = Math.min(Math.max(0, request.waitMs ?? DEFAULT_INTERACT_SETTLE_MS), MAX_WAIT_MS);
        await this.waitForViewReady(entry, 4000);
        if (waitMs > 0) {
            await delay(waitMs, undefined, { signal });
        }
        return this.readViewSnapshot(entry, {
            httpStatus: request.httpStatus,
            screenshot: request.screenshot,
            issueStartIndex: startIdx,
            requestedSize: request,
        });
    }

    async agentFlow(viewId: string, request: QaapNativeBrowserFlowRequest): Promise<QaapNativeBrowserFlowResult> {
        return this.withAgentCommand(viewId, request.requestId, signal => this.doAgentFlow(viewId, request, signal));
    }

    protected async doAgentFlow(viewId: string, request: QaapNativeBrowserFlowRequest, signal: AbortSignal): Promise<QaapNativeBrowserFlowResult> {
        const entry = this.requireLiveView(viewId);
        const wc = entry.view.webContents;
        await this.ensureViewLoaded(entry, request.baseUrl);
        signal.throwIfAborted();
        const startIdx = entry.consoleEntries.length;
        const flowStartedAt = Date.now();
        const fast = request.fast !== false;
        const steps: QaapNativeBrowserFlowStepOutcome[] = [];
        let ok = true;

        for (let i = 0; i < request.steps.length; i++) {
            signal.throwIfAborted();
            const step = request.steps[i];
            const stepStartedAt = Date.now();
            try {
                if (step.op === 'goto') {
                    const base = request.baseUrl || wc.getURL() || entry.url;
                    const targetUrl = resolveQaapPreviewRouteUrl(base, step.path ?? '/');
                    if (!isAllowedQaapNativeBrowserUrl(targetUrl, entry.shellOrigin)) {
                        throw new Error(`Navigation target "${targetUrl}" is not allowed.`);
                    }
                    this.setViewAgentAura(wc, true);
                    if (targetUrl !== wc.getURL()) {
                        await this.navigate(viewId, targetUrl);
                    }
                    await this.waitForViewReady(entry, step.timeoutMs ?? 8000);
                    signal.throwIfAborted();
                    this.setViewAgentAura(wc, true);
                    steps.push({
                        index: i,
                        op: step.op,
                        ok: true,
                        ms: Date.now() - stepStartedAt,
                        matched: targetUrl,
                    });
                } else if (step.op === 'wait') {
                    this.setViewAgentAura(wc, true);
                    if (step.target || step.selector || step.text || step.urlIncludes) {
                        const probe = await this.runInteractScriptWithAutoWait(
                            signal,
                            wc,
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
                        const ms = Math.min(Math.max(0, step.waitMs ?? 300), MAX_WAIT_MS);
                        await delay(ms, undefined, { signal });
                        steps.push({
                            index: i,
                            op: step.op,
                            ok: true,
                            ms: Date.now() - stepStartedAt,
                        });
                    }
                } else if (step.op === 'assert') {
                    const probe = await this.runInteractScriptWithAutoWait(
                        signal,
                        wc,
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
                    let matchedLabel: string | undefined;
                    if (step.target || step.selector || step.text) {
                        const prepared = await this.runInteractScriptWithAutoWait(
                            signal,
                            wc,
                            buildQaapBrowserInteractScript({
                                action: 'click',
                                target: step.target,
                                selector: step.selector,
                                text: step.text,
                                performClickInDom: true,
                                fast,
                            }),
                            step.timeoutMs ?? 2000,
                            50,
                        );
                        if (!prepared?.ok) {
                            throw new Error(prepared?.error ?? 'Target element not found for press.');
                        }
                        matchedLabel = prepared.label;
                    }
                    this.dispatchNativeKeyPress(wc, step.key ?? 'Enter');
                    await delay(fast ? 30 : 80, undefined, { signal });
                    steps.push({
                        index: i,
                        op: step.op,
                        ok: true,
                        ms: Date.now() - stepStartedAt,
                        matched: matchedLabel || (step.key ?? 'Enter'),
                    });
                } else {
                    const prepared = await this.runInteractScriptWithAutoWait(
                        signal,
                        wc,
                        buildQaapBrowserInteractScript({
                            action: step.op,
                            target: step.target,
                            selector: step.selector,
                            text: step.text,
                            value: step.value,
                            x: step.x,
                            y: step.y,
                            deltaY: step.deltaY,
                            performClickInDom: false,
                            fast,
                        }),
                        step.timeoutMs ?? 2000,
                        50,
                    );
                    if (!prepared?.ok) {
                        throw new Error(prepared?.error ?? `Could not perform ${step.op}.`);
                    }
                    if (!prepared.performedInDom) {
                        if (step.op === 'click' && prepared.cx !== undefined && prepared.cy !== undefined) {
                            const x = Math.round(prepared.cx);
                            const y = Math.round(prepared.cy);
                            wc.sendInputEvent({ type: 'mouseMove', x, y });
                            wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
                            wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
                        } else if (step.op === 'hover' && prepared.cx !== undefined && prepared.cy !== undefined) {
                            wc.sendInputEvent({ type: 'mouseMove', x: Math.round(prepared.cx), y: Math.round(prepared.cy) });
                        } else if (step.op === 'type') {
                            await wc.insertText(step.value ?? step.text ?? '');
                        }
                    }
                    if (step.op === 'click') {
                        await this.waitForViewReady(entry, 2500);
                    }
                    if (step.waitMs && step.waitMs > 0) {
                        await delay(Math.min(step.waitMs, MAX_WAIT_MS), undefined, { signal });
                    } else if (fast) {
                        await delay(24, undefined, { signal });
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

        signal.throwIfAborted();
        const durationMs = Date.now() - flowStartedAt;
        const recentErrors = entry.consoleEntries
            .slice(startIdx)
            .filter(item => item.kind === 'error' || item.kind === 'network')
            .slice(-15)
            .map(item => item.text);
        const needSnapshot = !ok || request.includeSnapshot === true || request.screenshot === true;
        let snapshot: QaapNativeBrowserSnapshotResult | undefined;
        let elements: QaapNativeBrowserInteractiveElement[] | undefined;
        let currentUrl = wc.getURL() || entry.url;
        let title = entry.title;
        if (needSnapshot) {
            snapshot = await this.readViewSnapshot(entry, {
                httpStatus: request.httpStatus,
                screenshot: request.screenshot,
                issueStartIndex: startIdx,
                requestedSize: request,
            });
            currentUrl = snapshot.url;
            title = snapshot.title ?? title;
        } else {
            // Refresh the agent's view of the page (new rows, their checkboxes) without a full snapshot.
            const collected = await wc.executeJavaScript(QAAP_COLLECT_INTERACTIVE_ELEMENTS_SCRIPT, true).catch(() => undefined);
            elements = Array.isArray(collected) ? collected as QaapNativeBrowserInteractiveElement[] : undefined;
            const pageMeta = await wc.executeJavaScript('({ url: window.location.href, title: document.title || "" })', true)
                .catch(() => undefined) as { readonly url?: string; readonly title?: string } | undefined;
            if (pageMeta?.url) {
                currentUrl = pageMeta.url;
            }
            if (pageMeta?.title) {
                title = pageMeta.title;
            }
        }

        const completedSteps = steps.filter(item => item.ok).length;
        const readiness: QaapNativeBrowserFlowResult['readiness'] = (!ok || recentErrors.length > 0) ? 'failed' : 'render_ready';

        return {
            ok,
            completedSteps,
            totalSteps: request.steps.length,
            durationMs,
            url: currentUrl,
            ...(title ? { title } : {}),
            readiness,
            steps,
            issues: recentErrors,
            ...(snapshot ? { snapshot } : {}),
            ...(snapshot?.image ? { image: snapshot.image } : {}),
            ...(elements?.length ? { elements } : {}),
            note: QAAP_BROWSER_AGENT_UNTRUSTED_NOTE,
        };
    }

    protected dispatchNativeKeyPress(wc: WebContents, rawKey: string): void {
        const parts = rawKey.split('+').map(part => part.trim()).filter(Boolean);
        const keyPart = parts.pop() || 'Enter';
        const modifiers: Array<'shift' | 'control' | 'alt' | 'meta'> = [];
        for (const mod of parts) {
            const lower = mod.toLowerCase();
            if (lower === 'shift') {
                modifiers.push('shift');
            } else if (lower === 'control' || lower === 'ctrl') {
                modifiers.push('control');
            } else if (lower === 'alt' || lower === 'option') {
                modifiers.push('alt');
            } else if (lower === 'meta' || lower === 'cmd' || lower === 'command') {
                modifiers.push('meta');
            }
        }
        const keyMap: Readonly<Record<string, string>> = {
            Enter: 'Return',
            ArrowUp: 'Up',
            ArrowDown: 'Down',
            ArrowLeft: 'Left',
            ArrowRight: 'Right',
            ' ': 'Space',
        };
        const keyCode = keyMap[keyPart] ?? keyPart;
        wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
        if (keyPart.length === 1 && !modifiers.some(m => m === 'control' || m === 'meta' || m === 'alt')) {
            wc.sendInputEvent({ type: 'char', keyCode: keyPart, modifiers });
        }
        wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    }

    async agentEvaluate(viewId: string, request: QaapNativeBrowserEvaluateRequest): Promise<QaapNativeBrowserEvaluateResult> {
        return this.withAgentCommand(viewId, request.requestId, signal => this.doAgentEvaluate(viewId, request, signal));
    }

    protected async doAgentEvaluate(viewId: string, request: QaapNativeBrowserEvaluateRequest, signal: AbortSignal): Promise<QaapNativeBrowserEvaluateResult> {
        const entry = this.requireLiveView(viewId);
        const wc = entry.view.webContents;
        await this.ensureViewLoaded(entry, request.baseUrl);
        signal.throwIfAborted();
        this.setViewAgentAura(wc, true);
        const startIdx = entry.consoleEntries.length;
        const timeoutMs = Math.min(Math.max(500, request.timeoutMs ?? 5000), 15_000);
        const evalPromise = wc.executeJavaScript(
            buildQaapBrowserEvaluateScript(request.expression, request.awaitPromise !== false),
            true,
        ) as Promise<{ readonly ok: boolean; readonly value?: unknown; readonly truncated?: boolean; readonly error?: string }>;
        // Pending arbitrary JS has no cooperative cancellation point. Discard its document.
        const cancel = (): void => {
            if (!wc.isDestroyed()) {
                wc.reload();
            }
        };
        signal.addEventListener('abort', cancel, { once: true });
        const outcome = await Promise.race([
            evalPromise,
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`JavaScript evaluation timed out after ${timeoutMs}ms.`)), timeoutMs)),
        ]).finally(() => signal.removeEventListener('abort', cancel));
        signal.throwIfAborted();
        if (!outcome?.ok) {
            throw new Error(outcome?.error ?? 'JavaScript evaluation failed.');
        }
        const recentErrors = entry.consoleEntries
            .slice(startIdx)
            .filter(item => item.kind === 'error' || item.kind === 'network')
            .slice(-10)
            .map(item => item.text);
        return {
            url: wc.getURL() || entry.url,
            value: outcome.value ?? null,
            ...(outcome.truncated ? { truncated: true } : {}),
            errors: recentErrors,
            note: QAAP_BROWSER_AGENT_UNTRUSTED_NOTE,
        };
    }

    async agentConsole(viewId: string, request: QaapNativeBrowserConsoleRequest): Promise<QaapNativeBrowserConsoleResult> {
        const entry = this.requireLiveView(viewId);
        const level = request.level ?? 'all';
        const limit = request.limit ?? 100;
        const filtered = level === 'all'
            ? entry.consoleEntries
            : entry.consoleEntries.filter(item => item.kind === level);
        const sliced = filtered.slice(-limit);
        const totalBuffered = entry.consoleEntries.length;
        if (request.clear) {
            entry.consoleEntries.length = 0;
        }
        return {
            url: entry.view.webContents.getURL() || entry.url,
            entries: sliced,
            totalBuffered,
            note: QAAP_BROWSER_AGENT_UNTRUSTED_NOTE,
        };
    }
}
