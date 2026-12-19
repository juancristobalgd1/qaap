// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import {
    forgetQaapPreviewDisplayPort,
    forgetQaapPreviewDisplayPortByHostLabel,
    forgetQaapPreviewDisplayPortByPort,
    rememberQaapPreviewDisplayPort,
} from '@theia/qaap-adapters/lib/browser/qaap-preview-display-port-registry';
import {
    QAAP_DEV_PREVIEW_CURRENT_PATH,
    QAAP_DEV_PREVIEW_MEMORY_PATH,
    QAAP_DEV_PREVIEW_PROBE_PATH,
    QAAP_IDENTITY_PREVIEW_PROBE_PATH,
    buildQaapDevPreviewOpenUrl,
    buildQaapIdentityPreviewUrl,
    isQaapDevPreviewClaimState,
    isQaapIsolatedPreviewHostLabel,
    type QaapDevPreviewClaimState,
    type QaapDevPreviewMemoryStatus,
    type QaapDevPreviewProbeResponse,
} from '../common/qaap-dev-preview';

/**
 * Client-side budget for one probe. It must exceed the backend's own worst case, a HEAD and then a
 * GET each waiting `PROBE_TIMEOUT_MS` (2 × 2500 ms) on a dev server that accepts but is still
 * compiling; otherwise the client aborts first and never sees the `listening` answer.
 */
const PROBE_TIMEOUT_MS = 6000;

/** Per-request timeout, combined with the caller's optional cancellation signal. */
function probeSignal(signal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
    if (!signal) {
        return timeout;
    }
    if (typeof AbortSignal.any === 'function') {
        return AbortSignal.any([signal, timeout]);
    }
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    timeout.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
        abort();
    }
    return controller.signal;
}

/** Origin of the Qaap IDE (e.g. `http://161.97.69.219:3000` on a VPS). */
export function getQaapPublicOrigin(): string {
    if (typeof window === 'undefined' || !window.location?.origin) {
        return '';
    }
    return window.location.origin.replace(/\/+$/, '');
}

/** Preview URL for the current host via the same-origin `/qaap-dev/:port/` proxy. */
export function toDevPreviewUrl(port: number, origin: string = getQaapPublicOrigin()): string {
    if (!origin) {
        return buildQaapDevPreviewOpenUrl(`http://127.0.0.1:${port}`, port);
    }
    return buildQaapDevPreviewOpenUrl(origin, port);
}

/**
 * Asks the Qaap backend whether a dev server is listening inside the workspace host.
 * Never uses `127.0.0.1` from the browser (that would target the user's device, not the VPS).
 */
export interface WaitForDevPreviewOptions {
    readonly maxAttempts?: number;
    readonly intervalMs?: number;
    /** Stops polling and aborts the in-flight probe. */
    readonly signal?: AbortSignal;
    /** Jitter source in [0, 1); injectable for deterministic tests. */
    readonly random?: () => number;
    /**
     * How long to keep polling a port that answers `listening` (its connection was accepted but the
     * dev server has not answered yet, e.g. a first compile), measured from the first such answer.
     * Listening probes do not use up `maxAttempts`. Unset: listening probes count like any other.
     */
    readonly listeningGraceMs?: number;
    /** Called the first time a probe reports the port as listening. */
    readonly onListening?: () => void;
    /** Probe source; defaults to {@link probeQaapDevPreviewPort}. Injectable for tests. */
    readonly probe?: (port: number, signal?: AbortSignal) => Promise<QaapDevPreviewProbeResponse>;
}

const MAX_PROBE_BACKOFF_MS = 4000;

/**
 * Sleep schedule between probes: starts at `intervalMs`, grows ×1.5 up to 4 s (or `intervalMs`
 * if larger), each step jittered ±20%, and keeps the caller's historical sleep budget of `(maxAttempts - 1) × intervalMs`
 * — the last sleep is clamped so the final probe lands where the fixed schedule's would.
 */
export function devPreviewProbeBackoffDelays(maxAttempts: number, intervalMs: number, random: () => number = Math.random): number[] {
    const delays: number[] = [];
    let remaining = Math.max(0, maxAttempts - 1) * Math.max(0, intervalMs);
    let delay = intervalMs;
    const maxDelay = Math.max(intervalMs, MAX_PROBE_BACKOFF_MS);
    while (remaining > 0 && delay > 0) {
        // ±20% jitter keeps several preview surfaces from probing in lockstep.
        const next = Math.min(delay * (0.8 + 0.4 * random()), remaining);
        delays.push(next);
        remaining -= next;
        delay = Math.min(delay * 1.5, maxDelay);
    }
    return delays;
}

/** Polls the backend probe with backoff until the dev server responds or the budget is spent. */
export async function waitForQaapDevPreviewPort(
    port: number,
    options: WaitForDevPreviewOptions = {},
): Promise<QaapDevPreviewProbeResponse | undefined> {
    const signal = options.signal;
    if ((options.maxAttempts ?? 30) <= 0) {
        return undefined;
    }
    const probe = options.probe ?? probeQaapDevPreviewPort;
    const intervalMs = options.intervalMs ?? 500;
    const graceMs = options.listeningGraceMs ?? 0;
    const delays = devPreviewProbeBackoffDelays(options.maxAttempts ?? 30, intervalMs, options.random);
    let attempt = 0;
    let listeningSince: number | undefined;
    while (!signal?.aborted) {
        const result = await probe(port, signal);
        if (result.ready) {
            return result;
        }
        if (result.listening) {
            if (listeningSince === undefined) {
                listeningSince = Date.now();
                options.onListening?.();
            }
            if (graceMs > 0) {
                if (Date.now() - listeningSince >= graceMs) {
                    return undefined;
                }
                // Still compiling: poll at the normal interval without spending an attempt.
                await sleepUnlessAborted(intervalMs, signal);
                continue;
            }
        }
        if (attempt >= delays.length) {
            return undefined;
        }
        await sleepUnlessAborted(delays[attempt], signal);
        attempt++;
    }
    return undefined;
}

/** Resolves after `ms`, or at once when `signal` has aborted (an already-fired abort never wakes a timer). */
function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.resolve();
    }
    return new Promise<void>(resolve => {
        const onAbort = (): void => {
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/** `signal` aborts the in-flight probe; an aborted probe resolves to the not-ready fallback. */
/**
 * `root` (a project root URI) asks the backend whether an unclaimed listener runs inside it; the
 * answer comes back as `listenerInRoot`.
 */
export async function probeQaapDevPreviewPort(port: number, signal?: AbortSignal, root?: string): Promise<QaapDevPreviewProbeResponse> {
    const origin = getQaapPublicOrigin();
    const fallback: QaapDevPreviewProbeResponse = {
        ready: false,
        previewUrl: toDevPreviewUrl(port, origin),
    };
    if (!origin) {
        return fallback;
    }
    try {
        const query = root ? `?root=${encodeURIComponent(root)}` : '';
        const response = await fetch(`${origin}${QAAP_DEV_PREVIEW_PROBE_PATH}/${port}${query}`, {
            cache: 'no-store',
            signal: probeSignal(signal),
        });
        if (!response.ok) {
            return fallback;
        }
        const body = await response.json() as QaapDevPreviewProbeResponse;
        const previewUrl = body.previewUrl || fallback.previewUrl;
        const previewId = typeof body.previewId === 'string' ? body.previewId : undefined;
        if (body.ready && previewUrl) {
            rememberQaapPreviewDisplayPort(previewUrl, port);
        } else if (!body.ready && !body.listening && previewId === undefined) {
            // Definitive "no active claim on this port": drop any stale port→origin mapping.
            forgetQaapPreviewDisplayPortByPort(port);
        }
        return {
            ready: !!body.ready,
            readiness: body.ready ? 'transport_ready' : body.readiness === 'failed' ? 'failed' : undefined,
            ...(!body.ready && body.listening === true ? { listening: true } : {}),
            ...(typeof body.listenerInRoot === 'boolean' ? { listenerInRoot: body.listenerInRoot } : {}),
            previewUrl,
            previewId,
            workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
            projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
            processId: typeof body.processId === 'string' ? body.processId : undefined,
            conversationId: typeof body.conversationId === 'string' ? body.conversationId : undefined,
            root: typeof body.root === 'string' ? body.root : undefined,
        };
    } catch {
        // Timed out or unreachable: the IDE backend did not answer, which says nothing about the dev server.
        return { ...fallback, probeFailed: true };
    }
}

/**
 * Resolves the caller's newest live claim for a project. Used to reconcile a surface stuck on a
 * superseded `/qaap-preview/<previewId>/` URL (chained dev runs: retry, second tab, backend
 * restart) with the currently registered execution — without requiring a page reload.
 */
export async function fetchQaapCurrentDevPreview(
    projectCandidates: Array<string | undefined>,
    conversationId?: string,
    signal?: AbortSignal,
): Promise<QaapDevPreviewProbeResponse | undefined> {
    return (await fetchQaapCurrentDevPreviewOutcome(projectCandidates, conversationId, signal)).claim;
}

/** Outcome of a current-claim lookup: the claim (if any), and whether the IDE backend could not answer at all. */
export interface QaapCurrentDevPreviewOutcome {
    /** The newest live claim; `undefined` when there is none or the lookup failed. */
    readonly claim?: QaapDevPreviewProbeResponse;
    /** True when the request threw, timed out, or the backend answered with a non-404 error (no verdict). */
    readonly unreachable: boolean;
}

/**
 * Like {@link fetchQaapCurrentDevPreview}, but tells "no claim" (`unreachable: false`, no `claim`)
 * apart from "could not ask" (`unreachable: true`), so a caller can avoid reporting a dead preview
 * when the backend merely failed to answer.
 */
export async function fetchQaapCurrentDevPreviewOutcome(
    projectCandidates: Array<string | undefined>,
    conversationId?: string,
    signal?: AbortSignal,
): Promise<QaapCurrentDevPreviewOutcome> {
    const origin = getQaapPublicOrigin();
    const candidates = projectCandidates.filter((value): value is string => !!value?.trim());
    if (!origin || candidates.length === 0) {
        return { unreachable: !origin };
    }
    try {
        const projectQuery = candidates.map(value => `projectId=${encodeURIComponent(value)}`).join('&');
        // Prefer this Work Hub section's claim. The server falls back to the project's shared dev
        // server (same root, sibling section) when this section has none, so a sibling claim is
        // adopted only for the same root, never for another project or worktree.
        const conversationQuery = conversationId?.trim()
            ? `&conversationId=${encodeURIComponent(conversationId.trim())}`
            : '';
        const query = `${projectQuery}${conversationQuery}`;
        const response = await fetch(`${origin}${QAAP_DEV_PREVIEW_CURRENT_PATH}?${query}`, {
            cache: 'no-store',
            signal: probeSignal(signal),
        });
        // "No claim" is a normal result: current backends answer 200 without `previewId`,
        // older ones 404. Both are a definitive "no claim". Other errors (5xx while a tenant
        // backend cold-starts, 403) say nothing about the preview.
        if (response.status === 404) {
            return { unreachable: false };
        }
        if (!response.ok) {
            return { unreachable: true };
        }
        const body = await response.json() as QaapDevPreviewProbeResponse;
        if (typeof body.previewId !== 'string' || typeof body.previewUrl !== 'string' || !body.previewUrl) {
            return { unreachable: false };
        }
        const claim: QaapDevPreviewProbeResponse = {
            ready: !!body.ready,
            readiness: body.ready ? 'transport_ready' : body.readiness === 'failed' ? 'failed' : undefined,
            ...(!body.ready && body.listening === true ? { listening: true } : {}),
            previewUrl: body.previewUrl,
            previewId: body.previewId,
            workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
            projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
            processId: typeof body.processId === 'string' ? body.processId : undefined,
            port: typeof body.port === 'number' ? body.port : undefined,
            conversationId: typeof body.conversationId === 'string' ? body.conversationId : undefined,
        };
        if (claim.port !== undefined) {
            rememberQaapPreviewDisplayPort(claim.previewUrl, claim.port);
        }
        return { claim, unreachable: false };
    } catch {
        return { unreachable: true };
    }
}

/** Kernel OOM kills in the backend's memory cgroup; `undefined` where the backend cannot tell. */
export async function fetchQaapDevPreviewOomKillCount(signal?: AbortSignal): Promise<number | undefined> {
    const origin = getQaapPublicOrigin();
    if (!origin) {
        return undefined;
    }
    try {
        const response = await fetch(`${origin}${QAAP_DEV_PREVIEW_MEMORY_PATH}`, {
            cache: 'no-store',
            signal: probeSignal(signal),
        });
        if (!response.ok) {
            return undefined;
        }
        const body = await response.json() as QaapDevPreviewMemoryStatus;
        return Number.isInteger(body.oomKills) ? body.oomKills : undefined;
    } catch {
        return undefined;
    }
}

/** Resolves an owner-authorized execution preview without exposing its reserved port. */
/**
 * Maps an identity-probe HTTP outcome to a {@link QaapDevPreviewClaimState}. Only a 403 (no claim
 * for this user) or an explicit backend `state` is definitive; network errors, timeouts and
 * non-403 error statuses (5xx/503 while a tenant backend cold-starts, 404 on an older router)
 * are `unknown` — transient, never evidence that the preview is dead.
 */
export function resolveQaapIdentityProbeState(
    outcome: { readonly status: number; readonly body?: { readonly ready?: unknown; readonly state?: unknown } } | 'network-error',
): QaapDevPreviewClaimState {
    if (outcome === 'network-error') {
        return 'unknown';
    }
    if (outcome.status === 403) {
        return 'gone';
    }
    if (outcome.status < 200 || outcome.status >= 300 || !outcome.body) {
        return 'unknown';
    }
    if (isQaapDevPreviewClaimState(outcome.body.state)) {
        return outcome.body.state;
    }
    // Backends predating `state` answer 200 only for an existing claim.
    return outcome.body.ready ? 'ready' : 'stopped';
}

/**
 * Probes one identity preview. `previewId` may be the canonical id or an isolated-origin host
 * label (the backend accepts both). `knownPreviewUrl` is the last URL the backend returned for this
 * claim; it is the fallback `previewUrl` when the probe cannot answer, because a same-origin
 * `/qaap-preview/<id>/` guess is wrong in isolated-origin mode.
 */
export async function probeQaapIdentityPreview(
    previewId: string,
    signal?: AbortSignal,
    knownPreviewUrl?: string,
): Promise<QaapDevPreviewProbeResponse> {
    const origin = getQaapPublicOrigin();
    const fallbackPreviewUrl = (): string => {
        if (knownPreviewUrl) {
            return knownPreviewUrl;
        }
        // A host label only addresses an isolated origin, which the frontend cannot rebuild.
        return origin && !isQaapIsolatedPreviewHostLabel(previewId) ? buildQaapIdentityPreviewUrl(origin, previewId) : '';
    };
    const forgetGone = (responsePreviewUrl?: string): void => {
        if (knownPreviewUrl) {
            forgetQaapPreviewDisplayPort(knownPreviewUrl);
        }
        if (responsePreviewUrl) {
            forgetQaapPreviewDisplayPort(responsePreviewUrl);
        }
        forgetQaapPreviewDisplayPortByHostLabel(previewId);
    };
    const fallback = (state: QaapDevPreviewClaimState): QaapDevPreviewProbeResponse => {
        if (state === 'gone') {
            forgetGone();
        }
        return {
            ready: false,
            previewUrl: fallbackPreviewUrl(),
            previewId,
            state,
        };
    };
    if (!origin) {
        return fallback('unknown');
    }
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(previewId)) {
        return fallback('gone');
    }
    let response: Response;
    try {
        response = await fetch(`${origin}${QAAP_IDENTITY_PREVIEW_PROBE_PATH}/${encodeURIComponent(previewId)}`, {
            cache: 'no-store',
            signal: probeSignal(signal),
        });
    } catch {
        return fallback('unknown');
    }
    if (!response.ok) {
        return fallback(resolveQaapIdentityProbeState({ status: response.status }));
    }
    let body: QaapDevPreviewProbeResponse;
    try {
        body = await response.json() as QaapDevPreviewProbeResponse;
    } catch {
        return fallback('unknown');
    }
    const state = resolveQaapIdentityProbeState({ status: response.status, body });
    const previewUrl = body.previewUrl || fallbackPreviewUrl();
    const port = typeof body.port === 'number' ? body.port : undefined;
    if (state === 'gone') {
        forgetGone(body.previewUrl);
    } else if (port !== undefined) {
        rememberQaapPreviewDisplayPort(previewUrl, port);
    }
    return {
        ready: state === 'ready',
        readiness: state === 'ready' ? 'transport_ready' : body.readiness === 'failed' ? 'failed' : undefined,
        previewUrl,
        previewId: typeof body.previewId === 'string' ? body.previewId : previewId,
        workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
        projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
        conversationId: typeof body.conversationId === 'string' ? body.conversationId : undefined,
        processId: typeof body.processId === 'string' ? body.processId : undefined,
        ...(port !== undefined ? { port } : {}),
        state,
    };
}
