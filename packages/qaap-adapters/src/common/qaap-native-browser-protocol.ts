// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { JsonRpcServer } from '@theia/core/lib/common/messaging/proxy-factory';

/** Electron main <-> renderer JSON-RPC channel for native WebContentsView browser tabs. */
export const QAAP_NATIVE_BROWSER_SERVICE_PATH = '/services/qaap-native-browser';

export const QaapNativeBrowserService = Symbol('QaapNativeBrowserService');

export interface QaapNativeBrowserBounds {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}

export interface QaapNativeBrowserStateEvent {
    readonly viewId: string;
    readonly url: string;
    readonly title?: string;
    readonly loading: boolean;
    readonly canGoBack: boolean;
    readonly canGoForward: boolean;
    readonly focused?: boolean;
    readonly error?: {
        readonly code: number;
        readonly description: string;
        readonly url: string;
    };
}

export interface QaapNativeBrowserEnsureOptions {
    readonly viewId: string;
    /** Renderer `webContents.id` so multi-window Electron attaches the view to the right window. */
    readonly ownerWebContentsId?: number;
    readonly url?: string;
    /** Shell origin of the owning Qaap window, used to block recursive self-framing. */
    readonly shellOrigin?: string;
}

export interface QaapNativeBrowserClient {
    onStateChanged(event: QaapNativeBrowserStateEvent): void;
}

export interface QaapNativeBrowserInteractiveElement {
    readonly tag: string;
    readonly role?: string;
    readonly text?: string;
    readonly selector: string;
    readonly type?: string;
    readonly placeholder?: string;
    /** State of a checkbox, radio or switch. */
    readonly checked?: boolean;
}

export interface QaapNativeBrowserConsoleEntry {
    readonly kind: 'error' | 'warn' | 'log' | 'network';
    readonly text: string;
    readonly url?: string;
    readonly status?: number;
    readonly timestamp: string;
}

export interface QaapNativeBrowserSnapshotRequest {
    readonly requestId?: string;
    readonly path?: string;
    readonly baseUrl?: string;
    readonly screenshot?: boolean;
    readonly fullPage?: boolean;
    readonly viewport?: 'desktop' | 'mobile';
    /** Exact viewport width in CSS pixels (with `height`); the native view keeps its pane size and reports it. */
    readonly width?: number;
    readonly height?: number;
    readonly waitMs?: number;
    readonly httpStatus?: number;
}

export interface QaapNativeBrowserNavigateRequest {
    readonly requestId?: string;
    readonly path?: string;
    readonly baseUrl?: string;
    readonly reload?: boolean;
    readonly back?: boolean;
    readonly forward?: boolean;
    readonly viewport?: 'desktop' | 'mobile';
    /** Exact viewport width in CSS pixels (with `height`); the native view keeps its pane size and reports it. */
    readonly width?: number;
    readonly height?: number;
    readonly waitMs?: number;
    readonly screenshot?: boolean;
    readonly httpStatus?: number;
}

export type QaapNativeBrowserInteractAction = 'click' | 'fill' | 'type' | 'press' | 'select' | 'hover' | 'scroll' | 'wait' | 'check' | 'uncheck';

export interface QaapNativeBrowserInteractRequest {
    readonly requestId?: string;
    readonly action: QaapNativeBrowserInteractAction;
    readonly baseUrl?: string;
    readonly target?: string;
    readonly selector?: string;
    readonly text?: string;
    readonly value?: string;
    readonly key?: string;
    readonly x?: number;
    readonly y?: number;
    readonly deltaY?: number;
    readonly waitMs?: number;
    readonly screenshot?: boolean;
    readonly viewport?: 'desktop' | 'mobile';
    /** Exact viewport width in CSS pixels (with `height`); the native view keeps its pane size and reports it. */
    readonly width?: number;
    readonly height?: number;
    readonly httpStatus?: number;
}

export type QaapNativeBrowserFlowStepAction = 'goto' | 'click' | 'fill' | 'type' | 'press' | 'select' | 'hover' | 'scroll' | 'wait' | 'assert' | 'check' | 'uncheck';

export interface QaapNativeBrowserFlowStep {
    readonly op: QaapNativeBrowserFlowStepAction;
    readonly path?: string;
    readonly target?: string;
    readonly selector?: string;
    readonly text?: string;
    readonly value?: string;
    readonly key?: string;
    readonly x?: number;
    readonly y?: number;
    readonly deltaY?: number;
    readonly urlIncludes?: string;
    readonly absent?: boolean;
    readonly timeoutMs?: number;
    readonly waitMs?: number;
}

export interface QaapNativeBrowserFlowRequest {
    readonly requestId?: string;
    readonly steps: readonly QaapNativeBrowserFlowStep[];
    readonly baseUrl?: string;
    readonly fast?: boolean;
    readonly includeSnapshot?: boolean;
    readonly screenshot?: boolean;
    readonly viewport?: 'desktop' | 'mobile';
    /** Exact viewport width in CSS pixels (with `height`); the native view keeps its pane size and reports it. */
    readonly width?: number;
    readonly height?: number;
    readonly httpStatus?: number;
}

export interface QaapNativeBrowserFlowStepOutcome {
    readonly index: number;
    readonly op: QaapNativeBrowserFlowStepAction;
    readonly ok: boolean;
    readonly ms: number;
    readonly matched?: string;
    readonly error?: string;
    /** Final state of the toggle after `check` / `uncheck`. */
    readonly checked?: boolean;
    readonly hint?: string;
}

export interface QaapNativeBrowserFlowResult {
    readonly ok: boolean;
    readonly completedSteps: number;
    readonly totalSteps: number;
    readonly durationMs: number;
    readonly url: string;
    readonly title?: string;
    readonly readiness: 'render_ready' | 'failed';
    readonly steps: readonly QaapNativeBrowserFlowStepOutcome[];
    readonly issues: readonly string[];
    readonly snapshot?: QaapNativeBrowserSnapshotResult;
    readonly image?: { readonly data: string; readonly mimeType: 'image/png' };
    /** Interactive elements after the flow (only without a snapshot), for the refreshed `controls` list. */
    readonly elements?: readonly QaapNativeBrowserInteractiveElement[];
    readonly note: string;
}

export interface QaapNativeBrowserEvaluateRequest {
    readonly requestId?: string;
    readonly expression: string;
    readonly baseUrl?: string;
    readonly awaitPromise?: boolean;
    readonly timeoutMs?: number;
}

export interface QaapNativeBrowserConsoleRequest {
    readonly level?: 'all' | 'error' | 'warn' | 'log' | 'network';
    readonly limit?: number;
    readonly clear?: boolean;
}

export interface QaapNativeBrowserSnapshotResult {
    readonly url: string;
    readonly httpStatus?: number;
    readonly title?: string;
    readonly readiness: 'render_ready' | 'failed';
    readonly summary: string;
    readonly issues: readonly string[];
    readonly text: string;
    readonly elements?: readonly QaapNativeBrowserInteractiveElement[];
    readonly note: string;
    readonly image?: { readonly data: string; readonly mimeType: 'image/png' };
}

export interface QaapNativeBrowserEvaluateResult {
    readonly url: string;
    readonly value: unknown;
    readonly truncated?: boolean;
    readonly errors: readonly string[];
    readonly note: string;
}

export interface QaapNativeBrowserConsoleResult {
    readonly url?: string;
    readonly entries: readonly QaapNativeBrowserConsoleEntry[];
    readonly totalBuffered: number;
    readonly note: string;
}

export interface QaapNativeBrowserService extends JsonRpcServer<QaapNativeBrowserClient> {
    ensureView(options: QaapNativeBrowserEnsureOptions): Promise<QaapNativeBrowserStateEvent>;
    navigate(viewId: string, url: string, options?: { readonly hard?: boolean }): Promise<void>;
    setBounds(viewId: string, bounds: QaapNativeBrowserBounds, visible: boolean): Promise<void>;
    goBack(viewId: string): Promise<void>;
    goForward(viewId: string): Promise<void>;
    reload(viewId: string, hard?: boolean): Promise<void>;
    focus(viewId: string): Promise<void>;
    openDevTools(viewId: string): Promise<void>;
    destroyView(viewId: string): Promise<void>;
    destroyAllForOwner(ownerWebContentsId?: number): Promise<void>;
    agentSnapshot?(viewId: string, request: QaapNativeBrowserSnapshotRequest): Promise<QaapNativeBrowserSnapshotResult>;
    agentNavigate?(viewId: string, request: QaapNativeBrowserNavigateRequest): Promise<QaapNativeBrowserSnapshotResult>;
    agentInteract?(viewId: string, request: QaapNativeBrowserInteractRequest): Promise<QaapNativeBrowserSnapshotResult>;
    cancelAgentCommand?(viewId: string, requestId: string): Promise<void>;
    agentFlow?(viewId: string, request: QaapNativeBrowserFlowRequest): Promise<QaapNativeBrowserFlowResult>;
    agentEvaluate?(viewId: string, request: QaapNativeBrowserEvaluateRequest): Promise<QaapNativeBrowserEvaluateResult>;
    agentConsole?(viewId: string, request: QaapNativeBrowserConsoleRequest): Promise<QaapNativeBrowserConsoleResult>;
    /** JPEG data URL of what the view shows, painted in its place while it is hidden behind a menu. */
    capturePlaceholder?(viewId: string): Promise<string | undefined>;
}

/** Minimum dimension (CSS px) required before showing a native WebContentsView. */
export const QAAP_NATIVE_BROWSER_MIN_VISIBLE_PX = 10;

/**
 * Only `http:` and `https:` URLs may load in a native browser view, and the Qaap IDE shell
 * origin itself is blocked unless addressing a `/qaap-preview/` or `/qaap-dev/` proxy path.
 */
export function isAllowedQaapNativeBrowserUrl(url: string, shellOrigin?: string): boolean {
    const trimmed = url.trim();
    if (!trimmed) {
        return false;
    }
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return false;
    }
    if (shellOrigin) {
        try {
            const shell = new URL(shellOrigin);
            if (parsed.origin === shell.origin) {
                return parsed.pathname.startsWith('/qaap-preview/')
                    || parsed.pathname.startsWith('/qaap-dev/');
            }
        } catch {
            // Ignore malformed shellOrigin; scheme check above already passed.
        }
    }
    return true;
}

/** Rounds and clamps bounds to non-negative integers acceptable to Electron `View.setBounds`. */
export function sanitizeQaapNativeBrowserBounds(bounds: QaapNativeBrowserBounds): QaapNativeBrowserBounds {
    const x = Number.isFinite(bounds.x) ? Math.max(0, Math.round(bounds.x)) : 0;
    const y = Number.isFinite(bounds.y) ? Math.max(0, Math.round(bounds.y)) : 0;
    const width = Number.isFinite(bounds.width) ? Math.max(0, Math.round(bounds.width)) : 0;
    const height = Number.isFinite(bounds.height) ? Math.max(0, Math.round(bounds.height)) : 0;
    return { x, y, width, height };
}

/**
 * The native preview is the user's visible pane, so an agent call never resizes it. When the call asked for an exact
 * `width` x `height` that differs from the pane, returns a sentence for the snapshot summary; otherwise `undefined`.
 */
export function describeQaapNativeBrowserViewportMismatch(
    requested: { readonly width?: number; readonly height?: number },
    pane: { readonly width: number; readonly height: number },
): string | undefined {
    if (requested.width === undefined || requested.height === undefined) {
        return undefined;
    }
    if (pane.width <= 0 || pane.height <= 0 || (requested.width === pane.width && requested.height === pane.height)) {
        return undefined;
    }
    return `Requested viewport ${requested.width}x${requested.height}, but the desktop preview pane is ${pane.width}x${pane.height}`
        + ' and is not resized for agent calls.';
}
