// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { json, type Application, type Request, type Response } from '@theia/core/shared/express';
import { BackendApplicationContribution, FileUri } from '@theia/core/lib/node';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
    QAAP_STATIC_FILE_PREVIEW_CLAIM_PATH,
    QAAP_STATIC_FILE_PREVIEW_UNAVAILABLE_STATUS,
    type QaapStaticFilePreviewClaimResponse,
} from '@theia/qaap-adapters/lib/common/qaap-static-file-preview';
import { isQaapWorkspaceContainerPath } from '@theia/qaap-adapters/lib/common/qaap-workspace-container-path';
import { QaapGithubAuthGuard, type QaapGithubAuthContext } from './qaap-github-auth-guard';
import { resolveQaapIsolatedParentOrigin, resolveQaapPreviewBaseDomainForRequest } from './qaap-preview-host';
import { QAAP_TENANT_BACKEND_MODE_ENV } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QAAP_PREVIEW_ROUTE_HEADER, formatQaapPreviewRoutes } from '../common/qaap-preview-route';

/** A grant unused for this long is forgotten; opening the preview again issues a new one. */
export const QAAP_STATIC_FILE_PREVIEW_IDLE_TTL_MS = 24 * 60 * 60_000;
const MAX_GRANTS_PER_OWNER = 32;
const MAX_GRANTS = 1024;

/** Sandbox of every served document: scripts run, but the page can never navigate the Qaap tab. */
export const QAAP_STATIC_FILE_PREVIEW_SANDBOX =
    'sandbox allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';

/**
 * One isolated origin (`<hostLabel>.<QAAP_PREVIEW_BASE_DOMAIN>`) serving one directory of one owner.
 * The random host label is the capability: nothing else (no Qaap cookie, no session) is accepted or needed.
 */
export interface QaapStaticFilePreviewGrant {
    readonly hostLabel: string;
    /** `undefined` only under skip-auth (local development). */
    readonly ownerLogin: string | undefined;
    /** Real path (symlinks resolved) of the served directory. */
    readonly root: string;
    lastUsedAt: number;
}

export type QaapStaticFilePreviewResolution =
    | { readonly kind: 'file'; readonly filePath: string }
    | { readonly kind: 'redirect'; readonly location: string }
    | { readonly kind: 'bad-request' }
    | { readonly kind: 'not-found' };

/**
 * Maps a request path of an isolated static preview origin to a file below `root` (a real path).
 * Refuses, by construction: `.`/`..` segments (raw or percent-encoded), encoded separators and NUL,
 * hidden segments (`.git`, `.env`, …, also when reached through a symlink), anything whose real
 * location leaves `root`, and directory listings (a directory serves its `index.html` or 404).
 */
export function resolveQaapStaticFilePreviewPath(root: string, rawUrl: string): QaapStaticFilePreviewResolution {
    const pathname = rawUrl.split(/[?#]/, 1)[0] || '/';
    if (!pathname.startsWith('/')) {
        return { kind: 'bad-request' };
    }
    const segments: string[] = [];
    for (const raw of pathname.split('/')) {
        if (raw === '') {
            continue;
        }
        let decoded: string;
        try {
            decoded = decodeURIComponent(raw);
        } catch {
            return { kind: 'bad-request' };
        }
        if (decoded === '.' || decoded === '..' || /[\\/\0]/.test(decoded)) {
            return { kind: 'bad-request' };
        }
        if (decoded.startsWith('.')) {
            return { kind: 'not-found' };
        }
        segments.push(decoded);
    }
    const realTarget = realPathInside(root, path.join(root, ...segments));
    if (!realTarget) {
        return { kind: 'not-found' };
    }
    let stat: fs.Stats;
    try {
        stat = fs.statSync(realTarget);
    } catch {
        return { kind: 'not-found' };
    }
    const trailingSlash = pathname.endsWith('/');
    if (stat.isDirectory()) {
        if (!trailingSlash) {
            // Relative links of `dir/index.html` resolve against `dir/`, not its parent.
            const query = rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?')) : '';
            return { kind: 'redirect', location: `${pathname}/${query}` };
        }
        const index = realPathInside(root, path.join(realTarget, 'index.html'));
        return index && isRegularFile(index) ? { kind: 'file', filePath: index } : { kind: 'not-found' };
    }
    if (trailingSlash || !stat.isFile()) {
        return { kind: 'not-found' };
    }
    return { kind: 'file', filePath: realTarget };
}

/** The real path of `candidate` when it lies at or below `root` (a real path) without a hidden segment. */
function realPathInside(root: string, candidate: string): string | undefined {
    let real: string;
    try {
        real = fs.realpathSync.native(candidate);
    } catch {
        return undefined;
    }
    const relative = path.relative(root, real);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
        return undefined;
    }
    if (relative !== '' && relative.split(path.sep).some(segment => segment.startsWith('.'))) {
        return undefined;
    }
    return real;
}

function isRegularFile(filePath: string): boolean {
    try {
        return fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}

function firstHeader(value: string | string[] | undefined): string | undefined {
    const first = Array.isArray(value) ? value[0] : value;
    const trimmed = first?.split(',')[0]?.trim();
    return trimmed ? trimmed : undefined;
}

/**
 * Isolated-origin preview of workspace files ("Open Preview" of an HTML file in the IDE).
 *
 * Theia's mini-browser serves `file://` URIs from `<uuid>.mini-browser.<hostname>`, a host that has
 * no DNS or certificate on a hosted deployment and would otherwise be the Qaap origin itself. Here the
 * owner claims a capability for the directory of the file (its repository or worktree root, so
 * relative links and assets work); the files are then served from the same isolated preview domain
 * as dev-server previews, where the Qaap session cookie never exists. The capability is a random
 * 128-bit host label bound to the owner and to the real path of that directory.
 */
@injectable()
export class QaapStaticFilePreviewService implements BackendApplicationContribution {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    protected readonly grants = new Map<string, QaapStaticFilePreviewGrant>();

    configure(app: Application): void {
        app.post(QAAP_STATIC_FILE_PREVIEW_CLAIM_PATH, json({ limit: '16kb' }), (req, res) => this.handleClaim(req, res));
    }

    handleClaim(req: Request, res: Response): void {
        const ctx = this.auth.authenticate(req);
        if (ctx.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        const uri = (req.body as { uri?: unknown } | undefined)?.uri;
        if (typeof uri !== 'string' || !/^file:\/\//i.test(uri)) {
            res.status(400).json({ error: 'A file URI is required.' });
            return;
        }
        let filePath: string;
        try {
            filePath = path.resolve(FileUri.fsPath(uri));
        } catch {
            res.status(400).json({ error: 'A file URI is required.' });
            return;
        }
        if (!this.auth.ownsWorkspacePathStrictly(ctx, filePath)) {
            this.auth.logSecurityEvent('ownership_denied', { action: 'workspace_path', userLogin: this.auth.resolveUserLogin(ctx), targetPath: filePath });
            res.status(403).json({ error: 'Forbidden' });
            return;
        }
        const rawHost = firstHeader(req.headers['x-forwarded-host']) ?? firstHeader(req.headers.host);
        const baseDomain = resolveQaapPreviewBaseDomainForRequest(rawHost);
        if (!baseDomain) {
            res.status(QAAP_STATIC_FILE_PREVIEW_UNAVAILABLE_STATUS).json({ error: 'Isolated previews are not configured.' });
            return;
        }
        const root = this.resolveServedRoot(ctx, filePath);
        if (!root) {
            res.status(404).json({ error: 'File not found.' });
            return;
        }
        let realFile: string;
        try {
            realFile = fs.realpathSync.native(filePath);
        } catch {
            res.status(404).json({ error: 'File not found.' });
            return;
        }
        const relative = path.relative(root, realFile);
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !isRegularFile(realFile)
            || relative.split(path.sep).some(segment => segment.startsWith('.'))) {
            res.status(404).json({ error: 'File not found.' });
            return;
        }
        const grant = this.grantFor(this.auth.resolveUserLogin(ctx), root);
        const protocol = firstHeader(req.headers['x-forwarded-proto']) ?? req.protocol ?? 'https';
        const filePathInUrl = relative.split(path.sep).map(encodeURIComponent).join('/');
        if (/^(1|true)$/i.test(process.env[QAAP_TENANT_BACKEND_MODE_ENV]?.trim() ?? '')) {
            // The control plane learns `hostLabel → this tenant` from this authenticated answer
            // (it strips the header and only records it for the tenant's own session).
            res.setHeader(QAAP_PREVIEW_ROUTE_HEADER, formatQaapPreviewRoutes([{ kind: 'preview', id: grant.hostLabel }]));
        }
        const body: QaapStaticFilePreviewClaimResponse = {
            previewId: grant.hostLabel,
            previewUrl: `${protocol}://${grant.hostLabel}.${baseDomain}/${filePathInUrl}`,
        };
        res.setHeader('Cache-Control', 'no-store');
        res.json(body);
    }

    /**
     * Serves a request on an isolated preview host whose label is a static grant. Returns false
     * (without touching `res`) when the label is not one, so the caller can answer it otherwise.
     */
    serve(hostLabel: string, req: Request, res: Response): boolean {
        const grant = this.lookup(hostLabel);
        if (!grant) {
            return false;
        }
        const rawHost = firstHeader(req.headers['x-forwarded-host']) ?? firstHeader(req.headers.host);
        const parentOrigin = resolveQaapIsolatedParentOrigin(rawHost);
        // No Set-Cookie ever; the Qaap session cookie belongs to another site and is never sent here.
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.setHeader('Content-Security-Policy', `${QAAP_STATIC_FILE_PREVIEW_SANDBOX}; frame-ancestors ${parentOrigin ?? "'none'"}`);
        const method = (req.method ?? 'GET').toUpperCase();
        if (method !== 'GET' && method !== 'HEAD') {
            res.setHeader('Allow', 'GET, HEAD');
            res.status(405).type('text/plain').send('Method not allowed.');
            return true;
        }
        const resolution = resolveQaapStaticFilePreviewPath(grant.root, req.url || '/');
        switch (resolution.kind) {
            case 'redirect':
                res.redirect(301, resolution.location);
                return true;
            case 'bad-request':
                res.status(400).type('text/plain').send('Bad request.');
                return true;
            case 'not-found':
                res.status(404).type('text/plain').send('Not found.');
                return true;
            default:
                // Every check is done: `dotfiles: 'allow'` only stops `send` from refusing a served
                // directory that itself lives below a dot folder (e.g. the desktop `~/.qaap` clones).
                res.sendFile(resolution.filePath, { dotfiles: 'allow', cacheControl: false, lastModified: true }, error => {
                    if (error && !res.headersSent) {
                        res.status(404).type('text/plain').send('Not found.');
                    }
                });
                return true;
        }
    }

    /** The live grant of `hostLabel`, refreshing its idle deadline. */
    lookup(hostLabel: string, now: number = Date.now()): QaapStaticFilePreviewGrant | undefined {
        const grant = this.grants.get(hostLabel.toLowerCase());
        if (!grant) {
            return undefined;
        }
        if (now - grant.lastUsedAt > QAAP_STATIC_FILE_PREVIEW_IDLE_TTL_MS) {
            this.grants.delete(grant.hostLabel);
            return undefined;
        }
        grant.lastUsedAt = now;
        return grant;
    }

    /** One grant per owner and directory: opening several files of a repository shares one origin. */
    protected grantFor(ownerLogin: string | undefined, root: string, now: number = Date.now()): QaapStaticFilePreviewGrant {
        this.sweep(now);
        const owner = ownerLogin?.toLowerCase();
        const owned = [...this.grants.values()].filter(candidate => candidate.ownerLogin?.toLowerCase() === owner);
        const existing = owned.find(candidate => candidate.root === root);
        if (existing) {
            existing.lastUsedAt = now;
            return existing;
        }
        if (owned.length >= MAX_GRANTS_PER_OWNER) {
            this.evictOldest(owned);
        }
        if (this.grants.size >= MAX_GRANTS) {
            this.evictOldest([...this.grants.values()]);
        }
        const grant: QaapStaticFilePreviewGrant = { hostLabel: randomBytes(16).toString('hex'), ownerLogin, root, lastUsedAt: now };
        this.grants.set(grant.hostLabel, grant);
        return grant;
    }

    protected evictOldest(grants: QaapStaticFilePreviewGrant[]): void {
        const oldest = grants.reduce<QaapStaticFilePreviewGrant | undefined>((acc, candidate) => !acc || candidate.lastUsedAt < acc.lastUsedAt ? candidate : acc, undefined);
        if (oldest) {
            this.grants.delete(oldest.hostLabel);
        }
    }

    protected sweep(now: number): void {
        for (const grant of [...this.grants.values()]) {
            if (now - grant.lastUsedAt > QAAP_STATIC_FILE_PREVIEW_IDLE_TTL_MS) {
                this.grants.delete(grant.hostLabel);
            }
        }
    }

    /**
     * Real path of the directory to serve for `filePath`: the nearest ancestor holding `.git` (a
     * repository or worktree root, so `../assets` links work), searched only while every level is
     * the caller's own and not a workspace container; otherwise the file's own directory.
     */
    protected resolveServedRoot(ctx: QaapGithubAuthContext, filePath: string): string | undefined {
        const fileDirectory = path.dirname(filePath);
        let current = fileDirectory;
        while (this.auth.ownsWorkspacePathStrictly(ctx, current) && !isQaapWorkspaceContainerPath(current)) {
            if (fs.existsSync(path.join(current, '.git'))) {
                return this.realDirectory(current);
            }
            const parent = path.dirname(current);
            if (parent === current) {
                break;
            }
            current = parent;
        }
        return this.realDirectory(fileDirectory);
    }

    protected realDirectory(directory: string): string | undefined {
        try {
            const real = fs.realpathSync.native(directory);
            return fs.statSync(real).isDirectory() ? real : undefined;
        } catch {
            return undefined;
        }
    }
}
