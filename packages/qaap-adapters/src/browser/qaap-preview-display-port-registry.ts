// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { isAllowedDevPreviewPort } from '../common/qaap-dev-preview-ports';

/** Upper bound on remembered origins; the oldest entry is evicted first. */
const MAX_REMEMBERED_PREVIEW_ORIGINS = 64;

/**
 * Dev-server port per isolated preview origin (`http://<hostLabel>.<base>/`), most recently
 * remembered last. Isolated origins hide the port in an opaque label, so the URL bar uses this to
 * show `http://localhost:<port>/` and to map a typed `localhost:<port>` back to the identity origin.
 */
const remembered = new Map<string, number>();

/** Origin of an absolute http(s) URL or origin string; `undefined` for relative or other URLs. */
function previewOriginOf(urlOrOrigin: string | undefined): string | undefined {
    const trimmed = urlOrOrigin?.trim();
    if (!trimmed) {
        return undefined;
    }
    try {
        const parsed = new URL(trimmed);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined;
    } catch {
        return undefined;
    }
}

/** The IDE's own origin. Same-origin identity URLs share it, so they cannot be told apart by origin. */
function isIdeOrigin(origin: string): boolean {
    return typeof window !== 'undefined' && !!window.location?.origin && window.location.origin === origin;
}

/**
 * Only loopback identity hosts (`<label>.localhost`, the desktop app and local runs) are shown as
 * `localhost:<port>`: there the dev server really is on this machine's localhost. A hosted preview
 * (`<label>.preview.example.com`) keeps its real URL, since `localhost:<port>` would not reach it.
 */
function isLoopbackPreviewOrigin(origin: string): boolean {
    try {
        const hostname = new URL(origin).hostname.toLowerCase();
        return hostname.endsWith('.localhost');
    } catch {
        return false;
    }
}

/**
 * Remembers that the preview at `previewUrlOrOrigin` serves the dev server on `port`. Only absolute
 * URLs on a separate origin are kept (an isolated preview); same-origin identities and invalid ports
 * are ignored. Re-remembering an origin refreshes its recency.
 */
export function rememberQaapPreviewDisplayPort(previewUrlOrOrigin: string, port: number): void {
    const origin = previewOriginOf(previewUrlOrOrigin);
    if (!origin || isIdeOrigin(origin) || !isLoopbackPreviewOrigin(origin) || !Number.isInteger(port) || !isAllowedDevPreviewPort(port)) {
        return;
    }
    remembered.delete(origin);
    remembered.set(origin, port);
    while (remembered.size > MAX_REMEMBERED_PREVIEW_ORIGINS) {
        const oldest = remembered.keys().next().value;
        if (oldest === undefined) {
            break;
        }
        remembered.delete(oldest);
    }
}

/** The remembered dev-server port of the URL's origin, or `undefined` when none is known. */
export function lookupQaapPreviewDisplayPort(url: string): number | undefined {
    const origin = previewOriginOf(url);
    return origin === undefined ? undefined : remembered.get(origin);
}

/**
 * The most recently remembered isolated origin that serves `port`, or `undefined`. Used to map a
 * typed `localhost:<port>` address back onto the preview it stands for.
 */
export function lookupQaapPreviewOriginForPort(port: number): string | undefined {
    const origins = [...remembered.keys()];
    for (let i = origins.length - 1; i >= 0; i--) {
        if (remembered.get(origins[i]) === port) {
            return origins[i];
        }
    }
    return undefined;
}

/**
 * Forgets the remembered port mapping for `previewUrlOrOrigin` (called when a preview claim is
 * released or probes as `gone`). Returns true when an entry was removed.
 */
export function forgetQaapPreviewDisplayPort(previewUrlOrOrigin: string | undefined): boolean {
    const origin = previewOriginOf(previewUrlOrOrigin);
    return origin !== undefined && remembered.delete(origin);
}

/**
 * Forgets every remembered isolated origin mapped to `port` (called when a port probe answers
 * with no active claim). Returns true when at least one entry was removed.
 */
export function forgetQaapPreviewDisplayPortByPort(port: number): boolean {
    if (!Number.isInteger(port)) {
        return false;
    }
    let removed = false;
    for (const [origin, mappedPort] of [...remembered.entries()]) {
        if (mappedPort === port) {
            remembered.delete(origin);
            removed = true;
        }
    }
    return removed;
}

/**
 * Forgets any remembered loopback identity origin whose host label matches `hostLabel`
 * (`http://<hostLabel>.localhost:<port>`). Used when an identity probe only has the host label
 * (or canonical alias) and receives `403`/`gone` without a `previewUrl` in the response.
 */
export function forgetQaapPreviewDisplayPortByHostLabel(hostLabel: string | undefined): boolean {
    const normalized = hostLabel?.trim().toLowerCase();
    if (!normalized) {
        return false;
    }
    const prefix = `${normalized}.localhost`;
    let removed = false;
    for (const origin of [...remembered.keys()]) {
        try {
            if (new URL(origin).hostname.toLowerCase() === prefix) {
                remembered.delete(origin);
                removed = true;
            }
        } catch {
            /* ignore malformed origin */
        }
    }
    return removed;
}

/** Drops every remembered preview display-port mapping (intended for tests). */
export function clearQaapPreviewDisplayPortRegistry(): void {
    remembered.clear();
}
