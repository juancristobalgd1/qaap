// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { isAllowedDevPreviewPort, QAAP_DEV_PREVIEW_MAX_PORT, QAAP_DEV_PREVIEW_MIN_PORT } from '../common/qaap-dev-preview-ports';
import { parseQaapIsolatedPreviewUrl } from '../common/qaap-isolated-preview-url';
import { lookupQaapPreviewDisplayPort, lookupQaapPreviewOriginForPort } from './qaap-preview-display-port-registry';

/** Same prefix as {@link QAAP_DEV_PREVIEW_PREFIX} in qaap-shared-core (keep in sync). */
export const QAAP_DEV_PREVIEW_PATH_PREFIX = '/qaap-dev';

/** Same prefix as {@link QAAP_IDENTITY_PREVIEW_PREFIX} in qaap-shared-core (keep in sync). */
export const QAAP_IDENTITY_PREVIEW_PATH_PREFIX = '/qaap-preview';

const LOCAL_DEV_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1']);
const BARE_LOCAL_DEV_URL_PATTERN = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?):(\d{2,5})(\/.*)?$/i;

function normalizeBareLocalDevUrl(url: string): string {
    const match = BARE_LOCAL_DEV_URL_PATTERN.exec(url.trim());
    if (!match) {
        return url;
    }
    const host = match[1].replace(/^\[?::1\]?$/i, '[::1]');
    return `http://${host}:${match[2]}${match[3] ?? '/'}`;
}

function parseDevPort(raw: string | undefined): number | undefined {
    const port = Number(raw);
    if (!isAllowedDevPreviewPort(port)) {
        return undefined;
    }
    return port;
}

function ideOrigin(): string | undefined {
    if (typeof window === 'undefined' || !window.location?.origin) {
        return undefined;
    }
    return window.location.origin.replace(/\/+$/, '');
}

/** Returns the port only when the URL targets `/qaap-dev/:port` on the IDE origin. */
export function getSameOriginPreviewProxyPort(url: string, publicOrigin?: string): number | undefined {
    const origin = (publicOrigin ?? ideOrigin())?.replace(/\/+$/, '');
    if (!origin) {
        return undefined;
    }
    try {
        const parsed = new URL(url, origin);
        if (parsed.origin !== new URL(origin).origin) {
            return undefined;
        }
        return parsePreviewProxyPath(parsed.pathname)?.port;
    } catch {
        return undefined;
    }
}

/**
 * Rewrites direct `http://localhost:5173/...` dev-server URLs to the same-origin
 * `/qaap-dev/:port/...` proxy so the element picker and inspector can access the iframe DOM.
 */
export function normalizePreviewUrlForSameOrigin(url: string, publicOrigin?: string): string {
    const trimmed = normalizeBareLocalDevUrl(url.trim());
    if (!trimmed) {
        return trimmed;
    }
    const origin = (publicOrigin ?? ideOrigin())?.replace(/\/+$/, '');
    if (!origin) {
        return trimmed;
    }
    try {
        const parsed = new URL(trimmed, origin);
        const ide = new URL(origin);

        if (parsed.origin === ide.origin && parsed.pathname.startsWith(`${QAAP_DEV_PREVIEW_PATH_PREFIX}/`)) {
            return parsed.toString();
        }

        if (parsePreviewIdentityPath(parsed.pathname)) {
            return parsed.toString();
        }

        if (!LOCAL_DEV_HOSTS.has(parsed.hostname)) {
            return trimmed;
        }

        const devPort = parseDevPort(parsed.port || undefined);
        const idePort = parseDevPort(ide.port || (ide.protocol === 'https:' ? '443' : '80'));
        if (devPort === undefined || devPort === idePort) {
            return trimmed;
        }

        const suffix = `${parsed.pathname}${parsed.search}${parsed.hash}` || '/';
        const path = suffix.startsWith('/') ? suffix : `/${suffix}`;
        return `${origin}${QAAP_DEV_PREVIEW_PATH_PREFIX}/${devPort}${path}`;
    } catch {
        return trimmed;
    }
}

/**
 * Explains why {@link normalizePreviewUrlForSameOrigin} leaves a loopback URL untouched, so the
 * caller can tell the user it will load from their own machine rather than the workspace.
 * Returns `undefined` for non-loopback URLs and for URLs that are rewritten to the proxy.
 *
 * Privileged ports (< 1024) stay unproxied on purpose: a workspace dev server cannot bind them
 * without root, so on a shared host they belong to system services (reverse proxy, Qaap itself),
 * and the backend claim/probe model only accepts ports 1024–65535.
 */
export function explainUnproxiedLocalPreviewUrl(url: string, publicOrigin?: string): string | undefined {
    const trimmed = normalizeBareLocalDevUrl(url.trim());
    const origin = (publicOrigin ?? ideOrigin())?.replace(/\/+$/, '');
    if (!trimmed || !origin) {
        return undefined;
    }
    try {
        const parsed = new URL(trimmed, origin);
        const ide = new URL(origin);
        if (!LOCAL_DEV_HOSTS.has(parsed.hostname)
            || parsePreviewIdentityPath(parsed.pathname)
            || (parsed.origin === ide.origin && parsed.pathname.startsWith(`${QAAP_DEV_PREVIEW_PATH_PREFIX}/`))) {
            return undefined;
        }
        const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
        const idePort = Number(ide.port || (ide.protocol === 'https:' ? 443 : 80));
        if (port < QAAP_DEV_PREVIEW_MIN_PORT) {
            return `Port ${port} is a privileged port, which the preview proxy does not forward. `
                + 'This URL loads from your own computer, not the workspace. '
                + `Run the dev server on a port from ${QAAP_DEV_PREVIEW_MIN_PORT} to ${QAAP_DEV_PREVIEW_MAX_PORT} (for example 5173 or 3000).`;
        }
        if (port === idePort) {
            return `Port ${port} is the Qaap IDE's own port and cannot be previewed. `
                + 'Run the dev server on a different port.';
        }
        return undefined;
    } catch {
        return undefined;
    }
}

export function buildSameOriginDevPreviewUrl(port: number, publicOrigin?: string): string {
    const origin = (publicOrigin ?? ideOrigin())?.replace(/\/+$/, '');
    if (!origin) {
        return `http://127.0.0.1:${port}/`;
    }
    return `${origin}${QAAP_DEV_PREVIEW_PATH_PREFIX}/${port}/`;
}

export interface QaapPreviewProxyPath {
    readonly port: number;
    readonly targetPath: string;
}

/** Parses `/qaap-dev/5173/...` paths on the IDE origin. */
export function parsePreviewProxyPath(pathname: string): QaapPreviewProxyPath | undefined {
    const match = /^\/qaap-dev\/(\d+)(\/.*)?$/.exec(pathname);
    if (!match) {
        return undefined;
    }
    const port = parseDevPort(match[1]);
    if (port === undefined) {
        return undefined;
    }
    return { port, targetPath: match[2] || '/' };
}

export interface QaapPreviewIdentityPath {
    readonly previewId: string;
    readonly targetPath: string;
}

/**
 * Parses `/qaap-preview/:previewId/...` paths on the IDE origin.
 *
 * The preview id is an opaque, server-issued identity (`userId+workspaceId+projectId+processId`);
 * it is never interpreted here beyond a conservative character check.
 */
export function parsePreviewIdentityPath(pathname: string): QaapPreviewIdentityPath | undefined {
    const match = /^\/qaap-preview\/([A-Za-z0-9._-]{1,128})(\/.*)?$/.exec(pathname);
    if (!match) {
        return undefined;
    }
    return { previewId: match[1], targetPath: match[2] || '/' };
}

export interface QaapPreviewUrlIdentity extends QaapPreviewIdentityPath {
    /**
     * Set for an isolated-origin preview (`https://<hostLabel>.<baseDomain>/…`): `previewId` is then
     * the host label (a backend-accepted alias, not the canonical id) and `targetPath` the pathname.
     */
    readonly isolatedOrigin?: string;
}

/**
 * Identity carried by a full preview URL: a same-origin `/qaap-preview/:previewId/…` path, or an
 * isolated-origin preview whose host label stands in for the preview id. Prefer this over
 * {@link parsePreviewIdentityPath} whenever the whole URL (not only its pathname) is available.
 */
export function parsePreviewIdentityUrl(url: string | undefined, publicOrigin?: string): QaapPreviewUrlIdentity | undefined {
    const trimmed = url?.trim();
    if (!trimmed) {
        return undefined;
    }
    const origin = (publicOrigin ?? ideOrigin())?.replace(/\/+$/, '');
    const isolated = parseQaapIsolatedPreviewUrl(trimmed, origin);
    if (isolated) {
        return { previewId: isolated.hostLabel, targetPath: new URL(trimmed).pathname || '/', isolatedOrigin: isolated.origin };
    }
    try {
        return parsePreviewIdentityPath(new URL(trimmed, origin ?? 'http://localhost/').pathname);
    } catch {
        return undefined;
    }
}

/** True for an isolated-origin preview URL (never same-origin with the Qaap app). */
export function isIsolatedPreviewUrl(url: string | undefined, publicOrigin?: string): boolean {
    return !!parseQaapIsolatedPreviewUrl(url, (publicOrigin ?? ideOrigin())?.replace(/\/+$/, ''));
}

/**
 * Replaces a retired preview/proxy identity with the newly claimed identity while preserving the
 * app route, query, and hash. A fresh claim supersedes the previous `/qaap-preview/:id/` URL, so
 * continuing to navigate to the caller's original URL would render the proxy's execution-mismatch
 * 403 page even though the replacement claim is valid.
 */
export function rebasePreviewUrlToIdentityClaim(sourceUrl: string, claimedPreviewUrl: string): string {
    try {
        const source = new URL(sourceUrl);
        const claimed = new URL(claimedPreviewUrl);
        const claimedIdentity = parsePreviewIdentityUrl(claimedPreviewUrl);
        if (!claimedIdentity) {
            return claimedPreviewUrl;
        }
        const sourceIdentity = parsePreviewIdentityUrl(sourceUrl);
        const sourceProxy = parsePreviewProxyPath(source.pathname);
        const targetPath = sourceIdentity?.targetPath
            ?? sourceProxy?.targetPath
            ?? source.pathname
            ?? '/';
        const normalizedTargetPath = targetPath.startsWith('/') ? targetPath : `/${targetPath}`;
        // An isolated origin serves the app at its root; a same-origin identity under its prefix.
        claimed.pathname = claimedIdentity.isolatedOrigin
            ? normalizedTargetPath
            : `${QAAP_IDENTITY_PREVIEW_PATH_PREFIX}/${encodeURIComponent(claimedIdentity.previewId)}${normalizedTargetPath}`;
        claimed.search = source.search;
        claimed.hash = source.hash;
        return claimed.toString();
    } catch {
        return claimedPreviewUrl;
    }
}

function normalizeNestedPreviewPath(nestedPath: string): string | undefined {
    const trimmed = nestedPath.trim();
    if (!trimmed || trimmed === '/') {
        return undefined;
    }
    const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    if (/\.[a-zA-Z0-9]+$/.test(withSlash.replace(/\/+$/, ''))) {
        return withSlash.replace(/\/+$/, '');
    }
    return withSlash.endsWith('/') ? withSlash : `${withSlash}/`;
}

/** App path under a preview identity, `/qaap-dev/:port`, or a direct localhost URL. */
export function previewAppPathFromUrl(url: string | undefined): string | undefined {
    const trimmed = url?.trim();
    if (!trimmed) {
        return undefined;
    }
    try {
        const parsed = new URL(trimmed);
        const identity = parsePreviewIdentityUrl(trimmed);
        if (identity) {
            return identity.targetPath && identity.targetPath !== '/' ? identity.targetPath : undefined;
        }
        const proxy = parsePreviewProxyPath(parsed.pathname);
        if (proxy) {
            return proxy.targetPath && proxy.targetPath !== '/' ? proxy.targetPath : undefined;
        }
        if (parsed.pathname && parsed.pathname !== '/') {
            return parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`;
        }
        return undefined;
    } catch {
        return undefined;
    }
}

/**
 * Single open-URL for Preview: rebase onto the live identity, then pin a nested static
 * entry (`/docs/demo/`) when the claim still points at `/`. Call this at every mount,
 * remount, and claim fetch — not only at bootstrap `openPreview`.
 */
export function resolveEffectivePreviewUrl(options: {
    readonly candidateUrl: string;
    readonly identityUrl?: string;
    readonly nestedEntry?: string;
    readonly rememberedUrls?: readonly (string | undefined)[];
}): string {
    const candidate = options.candidateUrl.trim();
    const identity = options.identityUrl?.trim();
    const rememberedPath = (options.rememberedUrls ?? [])
        .map(previewAppPathFromUrl)
        .find((path): path is string => !!path);
    const nested = previewAppPathFromUrl(candidate)
        ?? rememberedPath
        ?? options.nestedEntry;
    let next = candidate || identity || '';
    if (!next) {
        return next;
    }
    if (identity) {
        try {
            // Isolated claims are identity-bearing too: rebase the app route onto that origin
            // instead of letting a direct localhost candidate fall back to `/qaap-dev/:port`.
            if (parsePreviewIdentityUrl(identity)) {
                next = rebasePreviewUrlToIdentityClaim(next, identity);
            }
        } catch {
            /* keep next */
        }
    }
    if (nested) {
        next = applyNestedPathToPreviewUrl(next, nested);
    }
    return normalizePreviewUrlForSameOrigin(next);
}

/**
 * When a nested static demo (e.g. `/docs/demo/`) is served from the workspace root, identity
 * claims still advertise `/qaap-preview/:id/`. Opening that root hits backend `/` → "Not found".
 * If the preview URL has no app path yet, pin the nested entry so relative `../css` / `../js`
 * resolve under the identity prefix.
 */
export function applyNestedPathToPreviewUrl(previewUrl: string, nestedPath: string): string {
    const nested = normalizeNestedPreviewPath(nestedPath);
    if (!nested) {
        return previewUrl;
    }
    try {
        const parsed = new URL(previewUrl);
        const identity = parsePreviewIdentityUrl(previewUrl);
        if (identity) {
            if (identity.targetPath && identity.targetPath !== '/') {
                return previewUrl;
            }
            parsed.pathname = identity.isolatedOrigin
                ? nested
                : `${QAAP_IDENTITY_PREVIEW_PATH_PREFIX}/${encodeURIComponent(identity.previewId)}${nested}`;
            return parsed.toString();
        }
        const proxy = parsePreviewProxyPath(parsed.pathname);
        if (proxy) {
            if (proxy.targetPath && proxy.targetPath !== '/') {
                return previewUrl;
            }
            parsed.pathname = `${QAAP_DEV_PREVIEW_PATH_PREFIX}/${proxy.port}${nested}`;
            return parsed.toString();
        }
        if (!parsed.pathname || parsed.pathname === '/') {
            parsed.pathname = nested;
            return parsed.toString();
        }
        return previewUrl;
    } catch {
        return previewUrl;
    }
}

/**
 * User-facing URL for browsing history (direct `localhost:PORT` instead of `/qaap-dev/:port/`).
 */
function stripPreviewHistoryCacheBust(url: URL): void {
    url.searchParams.delete('_qaap_cache_bust');
    url.searchParams.delete('qaap_preview_token');
    if (!url.searchParams.toString()) {
        url.search = '';
    }
}

export function toPreviewHistoryDisplayUrl(url: string, publicOrigin?: string): string {
    const trimmed = url.trim();
    if (!trimmed) {
        return trimmed;
    }
    const origin = (publicOrigin ?? ideOrigin())?.replace(/\/+$/, '');
    try {
        const parsed = new URL(trimmed, origin);
        stripPreviewHistoryCacheBust(parsed);
        const proxy = parsePreviewProxyPath(parsed.pathname);
        if (proxy) {
            const suffix = `${proxy.targetPath}${parsed.search}${parsed.hash}` || '/';
            const path = suffix.startsWith('/') ? suffix : `/${suffix}`;
            return `http://localhost:${proxy.port}${path}`;
        }
        // An isolated identity origin hides its port in the host label; show the dev-server port instead.
        // The registry never stores the IDE origin, so this cannot touch same-origin identity URLs.
        const rememberedPort = lookupQaapPreviewDisplayPort(parsed.origin);
        if (rememberedPort !== undefined) {
            const suffix = `${parsed.pathname}${parsed.search}${parsed.hash}` || '/';
            const path = suffix.startsWith('/') ? suffix : `/${suffix}`;
            return `http://localhost:${rememberedPort}${path}`;
        }
        if (origin) {
            const ide = new URL(origin);
            if (parsed.origin !== ide.origin) {
                return parsed.toString();
            }
        }
        if (LOCAL_DEV_HOSTS.has(parsed.hostname)) {
            const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
            const suffix = `${parsed.pathname}${parsed.search}${parsed.hash}` || '/';
            const path = suffix.startsWith('/') ? suffix : `/${suffix}`;
            return `http://localhost:${port}${path}`;
        }
        return parsed.toString();
    } catch {
        return trimmed;
    }
}

/**
 * Text for the URL bar: an isolated identity URL whose dev-server port is known is shown as
 * `http://localhost:<port>/…` (the form the user recognises). Any other URL is returned unchanged.
 */
export function toPreviewUrlBarDisplayUrl(url: string, publicOrigin?: string): string {
    if (lookupQaapPreviewDisplayPort(url) === undefined) {
        return url;
    }
    return toPreviewHistoryDisplayUrl(url, publicOrigin);
}

/**
 * Inverse of {@link toPreviewHistoryDisplayUrl} for typed addresses: `localhost:<port>/path` (or
 * `http://localhost:<port>/path`) maps to the isolated identity origin remembered for that port, so
 * the preview loads the live identity rather than a bare port. Any other URL, and a port with no
 * remembered origin, is returned unchanged.
 */
export function resolveRememberedPreviewIdentityUrl(url: string): string {
    const trimmed = normalizeBareLocalDevUrl(url.trim());
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return url;
        }
        if (!LOCAL_DEV_HOSTS.has(parsed.hostname) || !parsed.port) {
            return url;
        }
        const origin = lookupQaapPreviewOriginForPort(Number(parsed.port));
        if (!origin) {
            return url;
        }
        return `${origin}${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
        return url;
    }
}

/** Stable key so proxy and direct dev URLs dedupe to one history row. */
export function canonicalPreviewHistoryKey(url: string, publicOrigin?: string): string {
    const display = toPreviewHistoryDisplayUrl(url, publicOrigin);
    if (!display) {
        return '';
    }
    try {
        const parsed = new URL(display);
        const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
        const path = parsed.pathname.replace(/\/+$/, '') || '/';
        return `${parsed.protocol}//${parsed.hostname}:${port}${path}${parsed.search}`;
    } catch {
        return display.toLowerCase();
    }
}
