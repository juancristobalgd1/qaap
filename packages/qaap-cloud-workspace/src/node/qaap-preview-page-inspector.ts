// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import {
    QAAP_AGENT_PREVIEW_UNTRUSTED_NOTE,
    type QaapAgentPreviewConsoleResult,
    type QaapAgentPreviewEvaluateResult,
    type QaapAgentPreviewFlowResult,
    type QaapAgentPreviewSnapshotResult,
    type QaapPreviewConsoleEntry,
    type QaapPreviewConsoleRequest,
    type QaapPreviewEvaluateRequest,
    type QaapPreviewFlowRequest,
    type QaapPreviewFlowStepOutcome,
    type QaapPreviewInteractRequest,
    type QaapPreviewInteractiveElement,
    type QaapPreviewNavigateRequest,
    type QaapPreviewSnapshotRequest,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import {
    QAAP_COLLECT_INTERACTIVE_ELEMENTS_SCRIPT,
    buildQaapBrowserInteractScript,
    buildQaapBrowserProbeScript,
    resolveQaapPreviewRouteUrl,
    type QaapBrowserPreparedTarget,
} from '@theia/qaap-adapters/lib/common/qaap-browser-agent-scripts';
import {
    inspectQaapHeadlessPage,
    loadPlaywrightCore,
    prepareHeadlessChromiumLaunchEnv,
    resolveHeadlessChromiumExecutable,
} from './qaap-headless-visual-capture';

/** Visible text returned by a snapshot/interaction, at most. */
export const QAAP_PREVIEW_SNAPSHOT_TEXT_MAX_CHARS = 4000;
/** A full-page screenshot above this size falls back to the viewport only. */
export const QAAP_PREVIEW_SNAPSHOT_IMAGE_MAX_BYTES = 1_000_000;
/** Cap on serialized `preview_evaluate` return values. */
export const QAAP_PREVIEW_EVALUATE_MAX_CHARS = 32_000;
/** Cap on buffered console/network entries per live browser session. */
const MAX_CONSOLE_ENTRIES = 200;
/** Cap on concurrent persistent browser sessions per backend. */
const MAX_LIVE_SESSIONS = 4;
/** Idle session lifetime before Chromium is closed automatically. */
const LIVE_SESSION_IDLE_MS = 5 * 60_000;
const DESKTOP_VIEWPORT = { width: 1280, height: 900 } as const;
const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;
const DEFAULT_SETTLE_MS = 700;
const INTERACT_SETTLE_MS = 350;

/** Viewport a preview browser call resolves to: the preset mode plus the exact size in CSS pixels. */
export interface QaapPreviewResolvedViewport {
    readonly mode: 'desktop' | 'mobile';
    readonly width: number;
    readonly height: number;
}

/**
 * Resolves the viewport of a preview browser call. An exact `width` + `height` wins over the preset size (the preset
 * still picks mobile emulation); a preset alone keeps its fixed size; nothing requested returns `undefined`.
 */
export function resolveQaapPreviewViewport(
    request: { readonly viewport?: 'desktop' | 'mobile'; readonly width?: number; readonly height?: number },
): QaapPreviewResolvedViewport | undefined {
    const mode = request.viewport ?? 'desktop';
    if (request.width !== undefined && request.height !== undefined) {
        return { mode, width: request.width, height: request.height };
    }
    if (!request.viewport) {
        return undefined;
    }
    const preset = mode === 'mobile' ? MOBILE_VIEWPORT : DESKTOP_VIEWPORT;
    return { mode, width: preset.width, height: preset.height };
}

/** Collapses whitespace runs and truncates visible page text for a tool result. */
export function boundQaapSnapshotText(text: string, max: number = QAAP_PREVIEW_SNAPSHOT_TEXT_MAX_CHARS): string {
    const collapsed = text.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
    return collapsed.length > max ? `${collapsed.slice(0, max)}…(truncated)` : collapsed;
}

interface LivePreviewBrowserSession {
    readonly key: string;
    readonly origin: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    readonly browser: any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    readonly context: any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    readonly page: any;
    readonly cleanupEnv: () => Promise<void>;
    viewport: QaapPreviewResolvedViewport;
    readonly consoleEntries: QaapPreviewConsoleEntry[];
    lastUsedAt: number;
    idleTimer: ReturnType<typeof setTimeout>;
}

/** Same element collection as the live and native browsers (toggles named by their row, password values never read). */
const COLLECT_INTERACTIVE_ELEMENTS_SCRIPT = QAAP_COLLECT_INTERACTIVE_ELEMENTS_SCRIPT;

/**
 * Drives headless Chromium for agent preview tools:
 * - `preview_snapshot`: read-only inspection (or current live session view when a session is active)
 * - `preview_navigate`, `preview_interact`, `preview_evaluate`, `preview_console`: persistent,
 *   origin-locked per-conversation browser sessions that let harnesses test clicks, forms, routes,
 *   DOM/JS state, console errors, and network failures end-to-end.
 */
@injectable()
export class QaapPreviewPageInspector {

    protected queue: Promise<unknown> = Promise.resolve();
    protected readonly sessions = new Map<string, LivePreviewBrowserSession>();

    snapshot(url: string, request: QaapPreviewSnapshotRequest, httpStatus?: number, signal?: AbortSignal): Promise<QaapAgentPreviewSnapshotResult> {
        return this.enqueue(() => this.doSnapshot(url, request, httpStatus, signal));
    }

    navigate(
        sessionKey: string,
        baseUrl: string,
        request: QaapPreviewNavigateRequest,
        httpStatus?: number,
        signal?: AbortSignal,
    ): Promise<QaapAgentPreviewSnapshotResult> {
        return this.enqueueBrowserCommand(sessionKey, signal, () => this.doNavigate(sessionKey, baseUrl, request, httpStatus, signal));
    }

    interact(
        sessionKey: string,
        baseUrl: string,
        request: QaapPreviewInteractRequest,
        httpStatus?: number,
        signal?: AbortSignal,
    ): Promise<QaapAgentPreviewSnapshotResult> {
        return this.enqueueBrowserCommand(sessionKey, signal, () => this.doInteract(sessionKey, baseUrl, request, httpStatus, signal));
    }

    evaluate(
        sessionKey: string,
        baseUrl: string,
        request: QaapPreviewEvaluateRequest,
        signal?: AbortSignal,
    ): Promise<QaapAgentPreviewEvaluateResult> {
        return this.enqueueBrowserCommand(sessionKey, signal, () => this.doEvaluate(sessionKey, baseUrl, request, signal));
    }

    flow(
        sessionKey: string,
        baseUrl: string,
        request: QaapPreviewFlowRequest,
        httpStatus?: number,
        signal?: AbortSignal,
    ): Promise<QaapAgentPreviewFlowResult> {
        return this.enqueueBrowserCommand(sessionKey, signal, () => this.doFlow(sessionKey, baseUrl, request, httpStatus, signal));
    }

    console(sessionKey: string, request: QaapPreviewConsoleRequest): Promise<QaapAgentPreviewConsoleResult> {
        return this.enqueue(async () => {
            const session = this.sessions.get(sessionKey);
            if (!session) {
                return {
                    entries: [],
                    totalBuffered: 0,
                    note: QAAP_AGENT_PREVIEW_UNTRUSTED_NOTE,
                };
            }
            this.touchSession(session);
            const level = request.level ?? 'all';
            const limit = request.limit ?? 100;
            const filtered = level === 'all'
                ? session.consoleEntries
                : session.consoleEntries.filter(entry => entry.kind === level);
            const sliced = filtered.slice(-limit);
            const totalBuffered = session.consoleEntries.length;
            if (request.clear) {
                session.consoleEntries.length = 0;
            }
            return {
                url: String(session.page.url?.() ?? ''),
                entries: sliced,
                totalBuffered,
                note: QAAP_AGENT_PREVIEW_UNTRUSTED_NOTE,
            };
        });
    }

    async closeSession(sessionKey: string): Promise<void> {
        const session = this.sessions.get(sessionKey);
        if (!session) {
            return;
        }
        this.sessions.delete(sessionKey);
        clearTimeout(session.idleTimer);
        await session.browser?.close().catch(() => undefined);
        await session.cleanupEnv().catch(() => undefined);
    }

    async dispose(): Promise<void> {
        const keys = [...this.sessions.keys()];
        await Promise.all(keys.map(key => this.closeSession(key)));
    }

    /** Only the command holding the serial queue can close the private Playwright session. */
    protected enqueueBrowserCommand<T>(key: string, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
        return this.enqueue(async () => {
            signal?.throwIfAborted();
            const abort = (): void => { this.closeSession(key).catch(() => undefined); };
            signal?.addEventListener('abort', abort, { once: true });
            try {
                const result = await work();
                signal?.throwIfAborted();
                return result;
            } finally {
                signal?.removeEventListener('abort', abort);
            }
        });
    }

    protected enqueue<T>(work: () => Promise<T>): Promise<T> {
        const run = this.queue.then(work, work);
        this.queue = run.catch(() => undefined);
        return run;
    }

    protected touchSession(session: LivePreviewBrowserSession): void {
        session.lastUsedAt = Date.now();
        clearTimeout(session.idleTimer);
        session.idleTimer = setTimeout(() => {
            void this.closeSession(session.key);
        }, LIVE_SESSION_IDLE_MS);
        session.idleTimer.unref?.();
    }

    protected async ensureLiveSession(
        sessionKey: string,
        baseUrl: string,
        requestedViewport?: QaapPreviewResolvedViewport,
        signal?: AbortSignal,
    ): Promise<LivePreviewBrowserSession> {
        const origin = new URL(baseUrl).origin;
        const existing = this.sessions.get(sessionKey);
        if (existing && existing.origin === origin && !existing.page.isClosed?.()) {
            this.touchSession(existing);
            if (requestedViewport && (requestedViewport.mode !== existing.viewport.mode
                || requestedViewport.width !== existing.viewport.width
                || requestedViewport.height !== existing.viewport.height)) {
                await existing.page.setViewportSize({ width: requestedViewport.width, height: requestedViewport.height });
                existing.viewport = requestedViewport;
            }
            return existing;
        }
        if (existing) {
            await this.closeSession(sessionKey);
        }
        // Evict oldest session if backend is at capacity.
        while (this.sessions.size >= MAX_LIVE_SESSIONS) {
            const oldest = [...this.sessions.values()].sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
            if (!oldest) {
                break;
            }
            await this.closeSession(oldest.key);
        }

        const { chromium } = loadPlaywrightCore();
        const launchEnv = await prepareHeadlessChromiumLaunchEnv();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let browser: any;
        try {
            browser = await chromium.launch({
                executablePath: resolveHeadlessChromiumExecutable(),
                headless: true,
                args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
                env: launchEnv.env,
            });
            const viewport = requestedViewport ?? { mode: 'desktop', ...DESKTOP_VIEWPORT };
            const mobile = viewport.mode === 'mobile';
            const context = await browser.newContext({
                viewport: { width: viewport.width, height: viewport.height },
                ...(mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
            });
            const page = await context.newPage();
            const consoleEntries: QaapPreviewConsoleEntry[] = [];
            const pushEntry = (entry: QaapPreviewConsoleEntry): void => {
                consoleEntries.push(entry);
                if (consoleEntries.length > MAX_CONSOLE_ENTRIES) {
                    consoleEntries.splice(0, consoleEntries.length - MAX_CONSOLE_ENTRIES);
                }
            };

            // Lock top-level document navigations strictly to this preview's own loopback origin.
            await page.route('**/*', (route: { request(): { isNavigationRequest(): boolean; url(): string }; abort(): Promise<void>; continue(): Promise<void> }) => {
                const req = route.request();
                if (req.isNavigationRequest()) {
                    try {
                        const targetOrigin = new URL(req.url()).origin;
                        if (targetOrigin !== origin) {
                            return route.abort();
                        }
                    } catch {
                        return route.abort();
                    }
                }
                return route.continue();
            });

            page.on('console', (msg: { type(): string; text(): string }) => {
                const type = msg.type();
                const kind: QaapPreviewConsoleEntry['kind'] = type === 'error' ? 'error' : type === 'warning' ? 'warn' : 'log';
                pushEntry({
                    kind,
                    text: msg.text().slice(0, 600),
                    timestamp: new Date().toISOString(),
                });
            });
            page.on('pageerror', (err: Error) => {
                pushEntry({
                    kind: 'error',
                    text: `pageerror: ${(err?.message || String(err)).slice(0, 600)}`,
                    timestamp: new Date().toISOString(),
                });
            });
            page.on('requestfailed', (req: { url(): string; failure(): { errorText?: string } | null }) => {
                pushEntry({
                    kind: 'network',
                    text: `request failed: ${req.failure()?.errorText ?? 'network error'}`,
                    url: req.url().slice(0, 300),
                    timestamp: new Date().toISOString(),
                });
            });
            page.on('response', (res: { status(): number; url(): string }) => {
                const status = res.status();
                if (status >= 400) {
                    pushEntry({
                        kind: 'network',
                        status,
                        url: res.url().slice(0, 300),
                        text: `HTTP ${status} ${res.url().slice(0, 260)}`,
                        timestamp: new Date().toISOString(),
                    });
                }
            });

            signal?.throwIfAborted();
            const idleTimer = setTimeout(() => {
                void this.closeSession(sessionKey);
            }, LIVE_SESSION_IDLE_MS);
            idleTimer.unref?.();

            const session: LivePreviewBrowserSession = {
                key: sessionKey,
                origin,
                browser,
                context,
                page,
                cleanupEnv: () => launchEnv.cleanup(),
                viewport,
                consoleEntries,
                lastUsedAt: Date.now(),
                idleTimer,
            };
            this.sessions.set(sessionKey, session);
            await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
            await page.waitForTimeout(DEFAULT_SETTLE_MS);
            return session;
        } catch (error) {
            await browser?.close().catch(() => undefined);
            await launchEnv.cleanup().catch(() => undefined);
            throw error;
        }
    }

    protected async readSessionSnapshot(
        session: LivePreviewBrowserSession,
        options: { readonly httpStatus?: number; readonly screenshot?: boolean; readonly fullPage?: boolean; readonly issueStartIndex?: number },
    ): Promise<QaapAgentPreviewSnapshotResult> {
        const { page } = session;
        const currentUrl = String(page.url?.() ?? session.origin);
        const title = String(await page.title().catch(() => '') ?? '');
        const text = String(await page.evaluate('(document.body && (document.body.innerText || document.body.textContent)) || ""').catch(() => '') ?? '');
        const elements = await page.evaluate(COLLECT_INTERACTIVE_ELEMENTS_SCRIPT).catch(() => []) as QaapPreviewInteractiveElement[];
        const sinceIndex = options.issueStartIndex ?? 0;
        const recentErrors = session.consoleEntries
            .slice(sinceIndex)
            .filter(entry => entry.kind === 'error' || entry.kind === 'network')
            .slice(-15)
            .map(entry => entry.text);
        let image: QaapAgentPreviewSnapshotResult['image'];
        if (options.screenshot) {
            let png: Buffer = await page.screenshot({ fullPage: options.fullPage === true, type: 'png' });
            if (png.length > QAAP_PREVIEW_SNAPSHOT_IMAGE_MAX_BYTES && options.fullPage) {
                png = await page.screenshot({ fullPage: false, type: 'png' });
            }
            image = { data: png.toString('base64'), mimeType: 'image/png' };
        }
        const readiness: QaapAgentPreviewSnapshotResult['readiness'] = recentErrors.length > 0 ? 'failed' : 'render_ready';
        const summary = recentErrors.length > 0
            ? `Page loaded at ${currentUrl} with ${recentErrors.length} runtime/network error(s).`
            : `Page rendered at ${currentUrl}.`;
        return {
            url: currentUrl,
            ...(options.httpStatus !== undefined ? { httpStatus: options.httpStatus } : {}),
            ...(title ? { title } : {}),
            readiness,
            summary,
            issues: recentErrors,
            text: boundQaapSnapshotText(text),
            ...(Array.isArray(elements) && elements.length > 0 ? { elements } : {}),
            note: QAAP_AGENT_PREVIEW_UNTRUSTED_NOTE,
            ...(image ? { image } : {}),
        };
    }

    protected async doNavigate(
        sessionKey: string,
        baseUrl: string,
        request: QaapPreviewNavigateRequest,
        httpStatus?: number,
        signal?: AbortSignal,
    ): Promise<QaapAgentPreviewSnapshotResult> {
        const targetUrl = request.path ? new URL(request.path, baseUrl).toString() : baseUrl;
        const hadSession = this.sessions.has(sessionKey);
        const session = await this.ensureLiveSession(sessionKey, targetUrl, resolveQaapPreviewViewport(request), signal);
        signal?.throwIfAborted();
        // On a brand-new session, ensureLiveSession() just performed the initial navigation to targetUrl;
        // start from index 0 so console/page/network errors from that initial load are reported instead of skipped.
        const startIdx = hadSession ? session.consoleEntries.length : 0;
        if (request.back) {
            await session.page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => undefined);
        } else if (request.forward) {
            await session.page.goForward({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => undefined);
        } else if (request.reload) {
            await session.page.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 });
        } else if (request.path && session.page.url() !== targetUrl) {
            await session.page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        }
        await session.page.waitForTimeout(request.waitMs ?? DEFAULT_SETTLE_MS);
        signal?.throwIfAborted();
        this.touchSession(session);
        return this.readSessionSnapshot(session, {
            httpStatus,
            screenshot: request.screenshot,
            issueStartIndex: startIdx,
        });
    }

    protected async doInteract(
        sessionKey: string,
        baseUrl: string,
        request: QaapPreviewInteractRequest,
        httpStatus?: number,
        signal?: AbortSignal,
    ): Promise<QaapAgentPreviewSnapshotResult> {
        const hadSession = this.sessions.has(sessionKey);
        const session = await this.ensureLiveSession(sessionKey, baseUrl, resolveQaapPreviewViewport(request), signal);
        signal?.throwIfAborted();
        const startIdx = hadSession ? session.consoleEntries.length : 0;
        const { page } = session;
        const timeout = 10_000;

        switch (request.action) {
            case 'click':
                if (request.selector) {
                    await page.locator(request.selector).first().click({ timeout });
                } else if (request.text) {
                    await page.getByText(request.text).first().click({ timeout });
                } else if (request.x !== undefined && request.y !== undefined) {
                    await page.mouse.click(request.x, request.y);
                }
                break;
            case 'fill':
                await page.locator(request.selector!).first().fill(request.value ?? request.text ?? '', { timeout });
                break;
            case 'type':
                if (request.selector) {
                    await page.locator(request.selector).first().click({ timeout });
                }
                signal?.throwIfAborted();
                await page.keyboard.type(request.text ?? request.value ?? '');
                break;
            case 'press':
                if (request.selector) {
                    await page.locator(request.selector).first().press(request.key!, { timeout });
                } else {
                    await page.keyboard.press(request.key!);
                }
                break;
            case 'select':
                await page.locator(request.selector!).first().selectOption(request.value ?? request.text ?? '', { timeout });
                break;
            case 'hover':
                if (request.selector) {
                    await page.locator(request.selector).first().hover({ timeout });
                } else if (request.text) {
                    await page.getByText(request.text).first().hover({ timeout });
                } else if (request.x !== undefined && request.y !== undefined) {
                    await page.mouse.move(request.x, request.y);
                }
                break;
            case 'scroll':
                await page.mouse.wheel(0, request.deltaY ?? 480);
                break;
            case 'wait':
                if (request.selector) {
                    await page.locator(request.selector).first().waitFor({ state: 'visible', timeout: request.waitMs ?? 5000 });
                } else {
                    await page.waitForTimeout(request.waitMs ?? 1000);
                }
                break;
        }

        if (request.action !== 'wait') {
            await page.waitForTimeout(request.waitMs ?? INTERACT_SETTLE_MS);
        }
        signal?.throwIfAborted();
        this.touchSession(session);
        return this.readSessionSnapshot(session, {
            httpStatus,
            screenshot: request.screenshot,
            issueStartIndex: startIdx,
        });
    }

    protected async doEvaluate(
        sessionKey: string,
        baseUrl: string,
        request: QaapPreviewEvaluateRequest,
        signal?: AbortSignal,
    ): Promise<QaapAgentPreviewEvaluateResult> {
        const session = await this.ensureLiveSession(sessionKey, baseUrl, undefined, signal);
        signal?.throwIfAborted();
        const startIdx = session.consoleEntries.length;
        const timeoutMs = request.timeoutMs ?? 5000;
        const awaitPromise = request.awaitPromise !== false;
        const evalPromise = session.page.evaluate(
            `(${awaitPromise ? 'async ' : ''}() => { return (${request.expression}); })()`,
        );
        const value = await Promise.race([
            evalPromise,
            new Promise<never>((_resolve, reject) => {
                const timer = setTimeout(() => reject(new Error(`preview_evaluate timed out after ${timeoutMs}ms.`)), timeoutMs);
                timer.unref?.();
            }),
        ]);
        signal?.throwIfAborted();
        this.touchSession(session);
        let serialized: unknown = value;
        try {
            const raw = JSON.stringify(value);
            if (raw && raw.length > QAAP_PREVIEW_EVALUATE_MAX_CHARS) {
                serialized = `${raw.slice(0, QAAP_PREVIEW_EVALUATE_MAX_CHARS)}…(truncated)`;
            }
        } catch {
            serialized = String(value);
        }
        const errors = session.consoleEntries
            .slice(startIdx)
            .filter(entry => entry.kind === 'error')
            .map(entry => entry.text);
        return {
            url: String(session.page.url?.() ?? session.origin),
            value: serialized,
            errors,
            note: QAAP_AGENT_PREVIEW_UNTRUSTED_NOTE,
        };
    }

    protected async runPlaywrightScriptWithAutoWait(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        page: any,
        script: string,
        maxWaitMs: number = 2000,
    ): Promise<QaapBrowserPreparedTarget> {
        const deadline = Date.now() + maxWaitMs;
        let last: QaapBrowserPreparedTarget = { ok: false, error: 'Target element not found.' };
        while (true) {
            last = await page.evaluate(script) as QaapBrowserPreparedTarget;
            if (last?.ok || Date.now() >= deadline) {
                return last;
            }
            await page.waitForTimeout(50);
        }
    }

    protected async doFlow(
        sessionKey: string,
        baseUrl: string,
        request: QaapPreviewFlowRequest,
        httpStatus?: number,
        signal?: AbortSignal,
    ): Promise<QaapAgentPreviewFlowResult> {
        const hadSession = this.sessions.has(sessionKey);
        const session = await this.ensureLiveSession(sessionKey, baseUrl, resolveQaapPreviewViewport(request), signal);
        signal?.throwIfAborted();
        const startIdx = hadSession ? session.consoleEntries.length : 0;
        const { page } = session;
        const fast = request.fast !== false;
        const flowStartedAt = Date.now();
        const steps: QaapPreviewFlowStepOutcome[] = [];
        let ok = true;

        for (let i = 0; i < request.steps.length; i++) {
            signal?.throwIfAborted();
            const step = request.steps[i];
            const stepStartedAt = Date.now();
            try {
                if (step.op === 'goto') {
                    const targetUrl = resolveQaapPreviewRouteUrl(baseUrl, step.path ?? '/');
                    if (String(page.url?.() ?? '') !== targetUrl) {
                        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: step.timeoutMs ?? 15_000 });
                    }
                    await page.waitForTimeout(fast ? 60 : 180);
                    steps.push({
                        index: i,
                        op: step.op,
                        ok: true,
                        ms: Date.now() - stepStartedAt,
                        matched: targetUrl,
                    });
                } else if (step.op === 'wait') {
                    if (step.target || step.selector || step.text || step.urlIncludes) {
                        const probe = await this.runPlaywrightScriptWithAutoWait(
                            page,
                            buildQaapBrowserProbeScript({
                                target: step.target,
                                selector: step.selector,
                                text: step.text,
                                urlIncludes: step.urlIncludes,
                                absent: step.absent,
                                highlight: false,
                            }),
                            step.timeoutMs ?? 2500,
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
                        await page.waitForTimeout(Math.min(Math.max(0, step.waitMs ?? 300), 5000));
                        steps.push({
                            index: i,
                            op: step.op,
                            ok: true,
                            ms: Date.now() - stepStartedAt,
                        });
                    }
                } else if (step.op === 'assert') {
                    const probe = await this.runPlaywrightScriptWithAutoWait(
                        page,
                        buildQaapBrowserProbeScript({
                            target: step.target,
                            selector: step.selector,
                            text: step.text,
                            urlIncludes: step.urlIncludes,
                            absent: step.absent,
                            highlight: false,
                        }),
                        step.timeoutMs ?? 1500,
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
                        const prepared = await this.runPlaywrightScriptWithAutoWait(
                            page,
                            buildQaapBrowserInteractScript({
                                action: 'click',
                                target: step.target,
                                selector: step.selector,
                                text: step.text,
                                performClickInDom: true,
                                fast,
                            }),
                            step.timeoutMs ?? 2000,
                        );
                        if (!prepared?.ok) {
                            throw new Error(prepared?.error ?? 'Target element not found for press.');
                        }
                        matchedLabel = prepared.label;
                    }
                    signal?.throwIfAborted();
                    await page.keyboard.press(step.key ?? 'Enter');
                    await page.waitForTimeout(fast ? 30 : 80);
                    steps.push({
                        index: i,
                        op: step.op,
                        ok: true,
                        ms: Date.now() - stepStartedAt,
                        matched: matchedLabel || (step.key ?? 'Enter'),
                    });
                } else {
                    const prepared = await this.runPlaywrightScriptWithAutoWait(
                        page,
                        buildQaapBrowserInteractScript({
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
                        }),
                        step.timeoutMs ?? 2000,
                    );
                    if (!prepared?.ok) {
                        throw new Error(prepared?.error ?? `Could not perform ${step.op}.`);
                    }
                    if (step.waitMs && step.waitMs > 0) {
                        await page.waitForTimeout(Math.min(step.waitMs, 5000));
                    } else if (fast) {
                        await page.waitForTimeout(24);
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

        signal?.throwIfAborted();
        this.touchSession(session);
        const durationMs = Date.now() - flowStartedAt;
        const recentErrors = session.consoleEntries
            .slice(startIdx)
            .filter(entry => entry.kind === 'error' || entry.kind === 'network')
            .slice(-15)
            .map(entry => entry.text);
        const needSnapshot = !ok || request.includeSnapshot === true || request.screenshot === true;
        let snapshot: QaapAgentPreviewSnapshotResult | undefined;
        let elements: QaapPreviewInteractiveElement[] | undefined;
        let currentUrl = String(page.url?.() ?? session.origin);
        let title = '';
        if (needSnapshot) {
            snapshot = await this.readSessionSnapshot(session, {
                httpStatus,
                screenshot: request.screenshot,
                issueStartIndex: startIdx,
            });
            currentUrl = snapshot.url;
            title = snapshot.title ?? '';
        } else {
            title = String(await page.title().catch(() => '') ?? '');
            // Refresh the agent's view of the page (new rows, their checkboxes) without a full snapshot.
            const collected = await page.evaluate(COLLECT_INTERACTIVE_ELEMENTS_SCRIPT).catch(() => undefined);
            elements = Array.isArray(collected) ? collected as QaapPreviewInteractiveElement[] : undefined;
        }
        const completedSteps = steps.filter(item => item.ok).length;
        const readiness: QaapAgentPreviewFlowResult['readiness'] = (!ok || recentErrors.length > 0) ? 'failed' : 'render_ready';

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
            note: QAAP_AGENT_PREVIEW_UNTRUSTED_NOTE,
        };
    }

    protected async doSnapshot(url: string, request: QaapPreviewSnapshotRequest, httpStatus?: number, signal?: AbortSignal): Promise<QaapAgentPreviewSnapshotResult> {
        signal?.throwIfAborted();
        const { chromium } = loadPlaywrightCore();
        const launchEnv = await prepareHeadlessChromiumLaunchEnv();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let browser: any;
        const cancel = (): void => { browser?.close().catch(() => undefined); };
        signal?.addEventListener('abort', cancel, { once: true });
        try {
            signal?.throwIfAborted();
            browser = await chromium.launch({
                executablePath: resolveHeadlessChromiumExecutable(),
                headless: true,
                args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
                env: launchEnv.env,
            });
            signal?.throwIfAborted();
            const viewport = resolveQaapPreviewViewport(request) ?? { mode: 'desktop', ...DESKTOP_VIEWPORT };
            const mobile = viewport.mode === 'mobile';
            const context = await browser.newContext({
                viewport: { width: viewport.width, height: viewport.height },
                ...(mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
            });
            const page = await context.newPage();
            const result = await inspectQaapHeadlessPage(page, url, request.waitMs ?? DEFAULT_SETTLE_MS);
            const title = String(await page.title().catch(() => '') ?? '');
            const text = String(await page.evaluate('(document.body && (document.body.innerText || document.body.textContent)) || ""').catch(() => '') ?? '');
            const elements = await page.evaluate(COLLECT_INTERACTIVE_ELEMENTS_SCRIPT).catch(() => []) as QaapPreviewInteractiveElement[];
            let image: QaapAgentPreviewSnapshotResult['image'];
            if (request.screenshot) {
                let png: Buffer = await page.screenshot({ fullPage: request.fullPage === true, type: 'png' });
                if (png.length > QAAP_PREVIEW_SNAPSHOT_IMAGE_MAX_BYTES && request.fullPage) {
                    png = await page.screenshot({ fullPage: false, type: 'png' });
                }
                image = { data: png.toString('base64'), mimeType: 'image/png' };
            }
            return {
                url,
                ...(httpStatus !== undefined ? { httpStatus } : {}),
                ...(title ? { title } : {}),
                readiness: result.readiness ?? (result.status === 'passed' ? 'render_ready' : 'failed'),
                summary: result.summary,
                issues: [...result.issues],
                text: boundQaapSnapshotText(text),
                ...(Array.isArray(elements) && elements.length > 0 ? { elements } : {}),
                note: QAAP_AGENT_PREVIEW_UNTRUSTED_NOTE,
                ...(image ? { image } : {}),
            };
        } finally {
            signal?.removeEventListener('abort', cancel);
            await browser?.close().catch(() => undefined);
            await launchEnv.cleanup();
        }
    }
}
