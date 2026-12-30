// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as path from 'path';
import * as fs from 'fs';
import { injectable } from '@theia/core/shared/inversify';
import * as express from '@theia/core/shared/express';
import { BackendApplicationServer, BackendApplicationPath } from '@theia/core/lib/node';
import { findQaapPackageFile } from '@theia/qaap-shared-core/lib/node/qaap-package-file';
import { parseQaapPreviewHostLabel, resolveQaapPreviewBaseDomainForRequest } from '@theia/qaap-shared-core/lib/node/qaap-preview-host';
import { QAAP_DESKTOP_DOWNLOAD_LINKS_PATH, resolveQaapDesktopDownloadLinks } from './qaap-desktop-download-links';

/**
 * esbuild emits content-addressed frontend chunks as `chunk-<hash>.(js|css)`, optionally followed
 * by a `.map` sourcemap suffix and/or a precompressed `.gz` / `.br` suffix. Any file matching this pattern
 * is safe to cache forever: a content change always produces a new hash, so the old URL is never
 * reused for different bytes.
 */
const HASHED_CHUNK_FILE_PATTERN = /^chunk-[A-Z0-9]+\.(js|css)(\.map)?(\.gz|\.br)?$/;

/** @internal Exported for unit tests only. Accepts URL paths and filesystem paths alike. */
export function qaapIsImmutableHashedChunkPath(filePath: string): boolean {
    return HASHED_CHUNK_FILE_PATTERN.test(path.posix.basename(filePath.replace(/\\/g, '/')));
}

/**
 * A GET/HEAD for a top-level hashed chunk (`/chunk-<hash>.js`, `.css`, `.map`, `.gz`, `.br`) that reached the end
 * of the static server: the file is not in this build. That is a tab opened before a deploy asking for the old
 * build's chunks; it must get an explicit 404, never another handler's HTML (the browser then reports a module
 * with MIME type text/html). Isolated preview hosts are left alone: they serve the previewed app's own files.
 *
 * @internal Exported for unit tests only.
 */
export function qaapIsMissingFrontendChunkRequest(
    method: string | undefined,
    rawUrl: string | undefined,
    host: string | undefined,
    previewBaseDomain?: string,
): boolean {
    if (method !== 'GET' && method !== 'HEAD') {
        return false;
    }
    const pathname = (rawUrl ?? '').split('?', 1)[0];
    if (!/^\/[^/]+$/.test(pathname) || !qaapIsImmutableHashedChunkPath(pathname)) {
        return false;
    }
    return !parseQaapPreviewHostLabel(host, previewBaseDomain ?? resolveQaapPreviewBaseDomainForRequest(host));
}

/** Directory of standalone Terms / Privacy HTML served at `/legal/*`. */
export function resolveQaapLegalPagesDir(): string {
    // Copied next to the frontend bundle (the backend bundle's `__dirname` is not the package).
    const copied = path.join(BackendApplicationPath, 'lib', 'frontend', 'legal');
    if (fs.existsSync(path.join(copied, 'terms.html'))) {
        return copied;
    }
    // `../../resources` is right only in the unbundled layout. In the bundle `__dirname` is lib/backend, so that
    // candidate is examples/browser/resources/legal, which does not exist: walk up to the installed package instead.
    const unbundled = path.resolve(__dirname, '../../resources/legal');
    return findQaapPackageFile('@theia/qaap-product', path.join('resources', 'legal'), { directCandidate: unbundled }) ?? unbundled;
}

/**
 * Product artwork served at `/<name>/*`: the sign-in screen (`login`), the signed-out marketing page
 * (`landing`) and the app icons (`media`). The browser copies these next to its bundle; the Electron
 * frontend does not, so they fall back to the packaged `resources/<name>` of `@theia/qaap-product`.
 */
export const QAAP_PRODUCT_STATIC_DIRS = ['login', 'landing', 'media'] as const;

/** Directory of one {@link QAAP_PRODUCT_STATIC_DIRS} entry, or undefined when neither location has it. */
export function resolveQaapProductStaticDir(name: string): string | undefined {
    const copied = path.join(BackendApplicationPath, 'lib', 'frontend', name);
    if (fs.existsSync(copied)) {
        return copied;
    }
    const packaged = findQaapPackageFile('@theia/qaap-product', path.join('resources', name), { startDirectory: BackendApplicationPath });
    if (packaged) {
        return packaged;
    }
    const sibling = path.resolve(__dirname, '../../resources', name);
    return fs.existsSync(sibling) ? sibling : undefined;
}

/**
 * Serves `lib/frontend` with long-term caching for hashed, content-addressed chunks,
 * and the packaged `/legal/*` Terms of Use and Privacy Notice (no bundle required).
 *
 * The generated `src-gen/backend/server.js` only binds its default static server when no
 * {@link BackendApplicationServer} is bound yet (`if (!container.isBound(...))`), so this binding
 * is the sanctioned seam to own frontend static serving. It replicates the generated defaults
 * (service worker / manifest / shell HTML must never be cached long-term) and adds the
 * chunk-immutable branch: `Cache-Control: public, max-age=31536000, immutable` for hashed chunks,
 * while `bundle.js` and other non-hashed assets keep the default revalidated behavior.
 */
@injectable()
export class QaapFrontendStaticServer implements BackendApplicationServer {

    configure(app: express.Application): void {
        // Do not advertise the Express stack to every response.
        app.disable('x-powered-by');
        // Browsers request /favicon.ico unconditionally; point them at the packaged logo instead of a 404.
        app.get('/favicon.ico', (_req: express.Request, res: express.Response) => {
            res.setHeader('Cache-Control', 'public, max-age=86400');
            res.redirect(302, '/media/qaap-logo.svg');
        });
        // Installer links for the landing page's desktop invitation; env-driven, never cached.
        app.get(QAAP_DESKTOP_DOWNLOAD_LINKS_PATH, (_req: express.Request, res: express.Response) => {
            res.setHeader('Cache-Control', 'no-cache');
            res.json(resolveQaapDesktopDownloadLinks(process.env));
        });
        const legalDir = resolveQaapLegalPagesDir();
        app.use('/legal', express.static(legalDir, {
            index: false,
            setHeaders: res => {
                res.setHeader('Cache-Control', 'no-cache');
                res.setHeader('X-Content-Type-Options', 'nosniff');
            },
        }));
        for (const name of QAAP_PRODUCT_STATIC_DIRS) {
            const dir = resolveQaapProductStaticDir(name);
            if (dir) {
                app.use(`/${name}`, express.static(dir, { index: false }));
            }
        }
        const frontendDir = path.join(BackendApplicationPath, 'lib', 'frontend');
        app.use(express.static(frontendDir, {
            setHeaders: (res, filePath) => this.setStaticHeaders(res, filePath, frontendDir),
        }));
        app.use((req, res, next) => this.rejectMissingFrontendChunk(req, res, next));
    }

    /** Explicit 404 for a hashed chunk this build does not have (see {@link qaapIsMissingFrontendChunkRequest}). */
    protected rejectMissingFrontendChunk(req: express.Request, res: express.Response, next: express.NextFunction): void {
        const forwardedHost = req.headers?.['x-forwarded-host'];
        const host = (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost)?.split(',')[0]?.trim() ?? req.headers?.host;
        // `originalUrl`: the gzip / brotli handlers rewrite `req.url` to a companion that may not exist either.
        if (!qaapIsMissingFrontendChunkRequest(req.method, req.originalUrl ?? req.url, host)) {
            next();
            return;
        }
        res.status(404);
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.end('Not found');
    }

    protected setStaticHeaders(res: express.Response, filePath: string, frontendDir: string): void {
        // `express.static` sees the rewritten `.gz` / `.br` companion: judge the logical file.
        const base = path.basename(filePath).replace(/\.(gz|br)$/, '');
        // Normalize both sides: on win32 a `/`-rooted dir never string-equals its `\` form.
        const topLevel = path.resolve(path.dirname(filePath)) === path.resolve(frontendDir);
        if (base === 'service-worker.js') {
            // The service worker controls a wider scope than its own location and must not be
            // cached by the browser for long — users would otherwise be stuck on stale workers.
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Service-Worker-Allowed', '/');
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        } else if (base === 'manifest.webmanifest') {
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
        } else if (base === 'index.html' || base === 'secondary-window.html') {
            // The shell HTML is small and references hashed chunk URLs — never cache it
            // long-term, otherwise stale shells will reference deleted bundle hashes.
            res.setHeader('Cache-Control', 'no-cache');
        } else if (topLevel && qaapIsImmutableHashedChunkPath(path.basename(filePath))) {
            // esbuild only ever emits hashed chunks at the top level of
            // lib/frontend — nested lookalikes are not content-addressed.
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
    }
}
