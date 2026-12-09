// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import { json, type Application, type Request, type Response } from '@theia/core/shared/express';
import { BackendApplicationContribution, FileUri } from '@theia/core/lib/node';
import { execFile } from 'child_process';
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
import { isQaapHandoffDeniedPath } from './qaap-handoff-snapshot';

/**
 * Absolute lifetime of a grant. Using it never extends it: a leaked preview URL stops working at
 * the latest this long after it was minted (opening the preview again mints a new label).
 */
export const QAAP_STATIC_FILE_PREVIEW_MAX_LIFETIME_MS = 2 * 60 * 60_000;
const MAX_GRANTS_PER_OWNER = 32;
const MAX_GRANTS = 1024;
/** Claims (each mints a label the control plane must route) allowed per owner and window. */
export const QAAP_STATIC_FILE_PREVIEW_CLAIMS_PER_WINDOW = 30;
export const QAAP_STATIC_FILE_PREVIEW_CLAIM_WINDOW_MS = 60_000;
const GIT_CHECK_IGNORE_TIMEOUT_MS = 3_000;
/** How long one `git check-ignore` answer is reused for the same grant and path (a page loads many assets). */
const IGNORE_CACHE_TTL_MS = 5_000;
const IGNORE_CACHE_MAX_ENTRIES = 512;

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
    /** True when `root` itself holds `.git`: `git check-ignore` must then answer, or nothing is served. */
    readonly gitRoot: boolean;
    readonly createdAt: number;
    /** `createdAt + QAAP_STATIC_FILE_PREVIEW_MAX_LIFETIME_MS`; never moved. */
    readonly expiresAt: number;
    /** Only orders eviction when an owner holds too many grants. */
    lastUsedAt: number;
    /** Short-lived `git check-ignore` answers by root-relative path. */
    readonly ignoreCache: Map<string, { readonly ignored: boolean; readonly at: number }>;
}

/** The answer of `git check-ignore -q`: exit status (`undefined` when git did not run or timed out) and stderr. */
export interface QaapStaticFilePreviewGitResult {
    readonly status: number | undefined;
    readonly stderr: string;
}

/** Directories whose content is credentials, refused at any depth (most are also hidden segments). */
const SENSITIVE_DIRECTORIES = new Set(['.aws', '.ssh', '.docker', '.gnupg', '.kube']);

/**
 * True when a root-relative path (forward slashes) must never be served, even when it is tracked:
 * hidden segments, the handoff "never uploaded" deny-list (keys, certificates, credentials, Terraform
 * variables/state, …) and every Terraform state variant (`terraform.tfstate.1700000000.backup`).
 */
export function isQaapStaticFilePreviewSensitivePath(relativePath: string): boolean {
    const segments = relativePath.split('/').filter(Boolean);
    if (segments.length === 0) {
        return false;
    }
    if (segments.some(segment => segment.startsWith('.') || SENSITIVE_DIRECTORIES.has(segment.toLowerCase()))) {
        return true;
    }
    const base = segments[segments.length - 1].toLowerCase();
    return isQaapHandoffDeniedPath(segments.join('/')) || base.includes('.tfstate');
}

export type QaapStaticFilePreviewResolution =
    | { readonly kind: 'file'; readonly filePath: string }
    | { readonly kind: 'redirect'; readonly location: string }
    | { readonly kind: 'bad-request' }
    | { readonly kind: 'not-found' };

/**
 * Maps a request path of an isolated static preview origin to a file below `root` (a real path).
 * Refuses, by construction: `.`/`..` segments (raw or percent-encoded), encoded separators and NUL,
 * hidden segments (`.git`, `.env`, …, also when reached through a symlink), sensitive names (keys,
 * certificates, credentials, Terraform state, see {@link isQaapStaticFilePreviewSensitivePath}),
 * anything whose real location leaves `root`, and directory listings (a directory serves its
 * `index.html` or 404). This is the first pass only: the file is re-verified once opened
 * ({@link openQaapStaticFilePreviewFile}) and git-ignored files are refused by the service.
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
    if (isQaapStaticFilePreviewSensitivePath(segments.join('/'))) {
        return { kind: 'not-found' };
    }
    root = canonicalPreviewRoot(root);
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
    if (trailingSlash || !stat.isFile() || isQaapStaticFilePreviewSensitivePath(path.relative(root, realTarget).split(path.sep).join('/'))) {
        return { kind: 'not-found' };
    }
    return { kind: 'file', filePath: realTarget };
}

/**
 * `root` as the native real path the checks below compare against. On Windows a path with 8.3 short names
 * (`C:\Users\RUNNER~1\…`) resolves to its long form, so an uncanonicalised root put every file "outside" it.
 */
function canonicalPreviewRoot(root: string): string {
    try {
        return fs.realpathSync.native(root);
    } catch {
        return root;
    }
}

/** The real path of `candidate` when it lies at or below `root` (a real path) without a hidden or credentials-directory segment. */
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
    if (relative !== '' && relative.split(path.sep).some(segment => segment.startsWith('.') || SENSITIVE_DIRECTORIES.has(segment.toLowerCase()))) {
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

/** A served file opened once; every later check and the response body use this descriptor only. */
export interface QaapStaticFilePreviewOpenedFile {
    readonly handle: fs.promises.FileHandle;
    readonly stat: fs.Stats;
    /** Real path of the opened file, verified at or below the root. */
    readonly realPath: string;
    /** `realPath` relative to the root, with forward slashes. */
    readonly relativePath: string;
}

/** `/proc/self/fd` resolves a descriptor to the path it was opened through (Linux); elsewhere it is absent. */
const PROC_FD_DIRECTORY = '/proc/self/fd';

/**
 * Opens `filePath` (a real path checked by {@link resolveQaapStaticFilePreviewPath}) and re-verifies the
 * *opened* file, closing the window between that check and the read in which a process of the agent could
 * swap a path component for a symlink to a file only the backend may read:
 * - `O_NOFOLLOW` refuses a symlink as the last component, `O_NONBLOCK` keeps a swapped-in FIFO from
 *   blocking the open;
 * - the descriptor must be a regular file;
 * - its real location (`/proc/self/fd/<fd>` on Linux; elsewhere the path is resolved again and must name the
 *   same device and inode as the descriptor) must be at or below `root`, without a hidden or sensitive segment.
 * Returns `undefined` (descriptor closed) when any check fails.
 */
export async function openQaapStaticFilePreviewFile(root: string, filePath: string): Promise<QaapStaticFilePreviewOpenedFile | undefined> {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    let handle: fs.promises.FileHandle;
    try {
        handle = await fs.promises.open(filePath, flags);
    } catch {
        return undefined;
    }
    try {
        root = canonicalPreviewRoot(root);
        const stat = await handle.stat();
        if (!stat.isFile()) {
            throw new Error('not a regular file');
        }
        const realPath = await realPathOfDescriptor(handle, filePath, stat);
        const relative = realPath === undefined ? undefined : path.relative(root, realPath);
        if (realPath === undefined || relative === undefined || relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
            throw new Error('outside the root');
        }
        const relativePath = relative.split(path.sep).join('/');
        if (isQaapStaticFilePreviewSensitivePath(relativePath)) {
            throw new Error('sensitive');
        }
        return { handle, stat, realPath, relativePath };
    } catch {
        await handle.close().catch(() => undefined);
        return undefined;
    }
}

async function realPathOfDescriptor(handle: fs.promises.FileHandle, filePath: string, stat: fs.Stats): Promise<string | undefined> {
    if (fs.existsSync(PROC_FD_DIRECTORY)) {
        try {
            return await fs.promises.realpath(path.join(PROC_FD_DIRECTORY, String(handle.fd)));
        } catch {
            return undefined;
        }
    }
    // No /proc: the path, resolved after the open, must still name the very file that was opened.
    try {
        // Native, like canonicalPreviewRoot: the JS realpath keeps Windows 8.3 short names.
        const real = fs.realpathSync.native(filePath);
        const current = await fs.promises.stat(real);
        return current.dev === stat.dev && current.ino === stat.ino ? real : undefined;
    } catch {
        return undefined;
    }
}

/** Inherited git variables that would redirect the repository, index or config; never passed to `check-ignore`. */
const STRIPPED_GIT_ENV_RE = new RegExp('^(?:GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_COMMON_DIR|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES'
    + '|GIT_NAMESPACE|GIT_CEILING_DIRECTORIES|GIT_CONFIG(?:_.*)?|GIT_EXEC_PATH|LD_PRELOAD|DYLD_INSERT_LIBRARIES)$');

/**
 * Runs `git check-ignore -q -- <relativePath>` in `root` without a shell, with a timeout, with fsmonitor off
 * (the only config that can make an index read run a program) and without system/global config.
 * `safe.directory=*`: the root tenant backend reads repositories the agent uid owns; trust comes from
 * the ownership check of the claim, not from git's ownership heuristic.
 */
export function runQaapStaticFilePreviewCheckIgnore(root: string, relativePath: string): Promise<QaapStaticFilePreviewGitResult> {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (!STRIPPED_GIT_ENV_RE.test(key.toUpperCase())) {
            env[key] = value;
        }
    }
    env.GIT_CONFIG_NOSYSTEM = '1';
    if (process.platform !== 'win32') {
        env.GIT_CONFIG_GLOBAL = '/dev/null';
    }
    env.GIT_TERMINAL_PROMPT = '0';
    env.LC_ALL = 'C';
    delete env.LANGUAGE;
    return new Promise(resolve => {
        execFile('git', [
            '-c', 'core.fsmonitor=false',
            '-c', 'safe.directory=*',
            '--no-optional-locks',
            '-C', root,
            'check-ignore', '-q', '--', relativePath,
        ], { env, timeout: GIT_CHECK_IGNORE_TIMEOUT_MS, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 64 * 1024 }, (error, _stdout, stderr) => {
            const code = (error as { code?: unknown } | null)?.code;
            const killed = (error as { killed?: boolean } | null)?.killed === true;
            resolve({
                status: !error ? 0 : (!killed && typeof code === 'number' ? code : undefined),
                stderr: String(stderr ?? ''),
            });
        });
    });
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
 *
 * The label is a bearer capability (a third-party script in the previewed page can read
 * `location.href`), so its reach is bounded: git-ignored files and sensitive names are never served,
 * every claim mints a fresh label, and a label dies {@link QAAP_STATIC_FILE_PREVIEW_MAX_LIFETIME_MS}
 * after it was minted whatever its use.
 */
@injectable()
export class QaapStaticFilePreviewService implements BackendApplicationContribution {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    protected readonly grants = new Map<string, QaapStaticFilePreviewGrant>();
    /** Claim timestamps per owner (lower-case login, `''` under skip-auth) inside the rate window. */
    protected readonly claimTimes = new Map<string, number[]>();

    configure(app: Application): void {
        app.post(QAAP_STATIC_FILE_PREVIEW_CLAIM_PATH, json({ limit: '16kb' }), (req, res) => {
            this.handleClaim(req, res).catch(() => {
                if (!res.headersSent) {
                    res.status(500).json({ error: nls.localize('theia/qaap/staticPreview/couldNotOpen', 'Could not open a preview.') });
                }
            });
        });
    }

    async handleClaim(req: Request, res: Response): Promise<void> {
        const ctx = this.auth.authenticate(req);
        if (ctx.kind === 'unauthorized') {
            res.status(401).json({ error: nls.localize('theia/qaap/staticPreview/notSignedIn', 'Not signed in') });
            return;
        }
        const uri = (req.body as { uri?: unknown } | undefined)?.uri;
        if (typeof uri !== 'string' || !/^file:\/\//i.test(uri)) {
            res.status(400).json({ error: nls.localize('theia/qaap/staticPreview/fileUriRequired', 'A file URI is required.') });
            return;
        }
        let filePath: string;
        try {
            filePath = path.resolve(FileUri.fsPath(uri));
        } catch {
            res.status(400).json({ error: nls.localize('theia/qaap/staticPreview/fileUriRequired', 'A file URI is required.') });
            return;
        }
        if (!this.auth.ownsWorkspacePathStrictly(ctx, filePath)) {
            this.auth.logSecurityEvent('ownership_denied', { action: 'workspace_path', userLogin: this.auth.resolveUserLogin(ctx), targetPath: filePath });
            res.status(403).json({ error: nls.localize('theia/qaap/staticPreview/forbidden', 'Forbidden') });
            return;
        }
        const rawHost = firstHeader(req.headers['x-forwarded-host']) ?? firstHeader(req.headers.host);
        const baseDomain = resolveQaapPreviewBaseDomainForRequest(rawHost);
        if (!baseDomain) {
            res.status(QAAP_STATIC_FILE_PREVIEW_UNAVAILABLE_STATUS).json({ error: nls.localize('theia/qaap/staticPreview/notConfigured', 'Isolated previews are not configured.') });
            return;
        }
        const served = this.resolveServedRoot(ctx, filePath);
        if (!served) {
            res.status(404).json({ error: nls.localize('theia/qaap/staticPreview/fileNotFound', 'File not found.') });
            return;
        }
        const { root, gitRoot } = served;
        let realFile: string;
        try {
            realFile = fs.realpathSync.native(filePath);
        } catch {
            res.status(404).json({ error: nls.localize('theia/qaap/staticPreview/fileNotFound', 'File not found.') });
            return;
        }
        const relative = path.relative(root, realFile);
        const relativePath = relative.split(path.sep).join('/');
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !isRegularFile(realFile)
            || isQaapStaticFilePreviewSensitivePath(relativePath)
            || !await this.isServable(root, gitRoot, relativePath)) {
            res.status(404).json({ error: nls.localize('theia/qaap/staticPreview/fileNotFound', 'File not found.') });
            return;
        }
        const grant = this.grantFor(this.auth.resolveUserLogin(ctx), root, gitRoot);
        if (!grant) {
            res.setHeader('Retry-After', String(Math.ceil(QAAP_STATIC_FILE_PREVIEW_CLAIM_WINDOW_MS / 1000)));
            res.status(429).json({ error: nls.localize('theia/qaap/staticPreview/tooMany', 'Too many previews opened; try again in a minute.') });
            return;
        }
        const protocol = firstHeader(req.headers['x-forwarded-proto']) ?? req.protocol ?? 'https';
        const filePathInUrl = relativePath.split('/').map(encodeURIComponent).join('/');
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
            res.status(405).type('text/plain').send(nls.localize('theia/qaap/staticPreview/methodNotAllowed', 'Method not allowed.'));
            return true;
        }
        const resolution = resolveQaapStaticFilePreviewPath(grant.root, req.url || '/');
        switch (resolution.kind) {
            case 'redirect':
                res.redirect(301, resolution.location);
                return true;
            case 'bad-request':
                res.status(400).type('text/plain').send(nls.localize('theia/qaap/staticPreview/badRequest', 'Bad request.'));
                return true;
            case 'not-found':
                sendNotFound(res);
                return true;
            default:
                this.sendVerifiedFile(grant, resolution.filePath, method === 'HEAD', res).catch(() => {
                    if (!res.headersSent) {
                        sendNotFound(res);
                    } else {
                        res.destroy();
                    }
                });
                return true;
        }
    }

    /**
     * Streams `filePath` from a descriptor opened once and verified ({@link openQaapStaticFilePreviewFile}),
     * after refusing git-ignored files. Headers are set here, not by `send`, so nothing reopens the path.
     */
    protected async sendVerifiedFile(grant: QaapStaticFilePreviewGrant, filePath: string, headOnly: boolean, res: Response): Promise<void> {
        const opened = await openQaapStaticFilePreviewFile(grant.root, filePath);
        if (!opened) {
            sendNotFound(res);
            return;
        }
        let streaming = false;
        try {
            if (!await this.isServable(grant.root, grant.gitRoot, opened.relativePath, grant)) {
                sendNotFound(res);
                return;
            }
            res.status(200);
            res.type(path.extname(opened.realPath) || 'application/octet-stream');
            res.setHeader('Content-Length', String(opened.stat.size));
            res.setHeader('Last-Modified', opened.stat.mtime.toUTCString());
            res.setHeader('Accept-Ranges', 'none');
            if (headOnly || opened.stat.size === 0) {
                res.end();
                return;
            }
            // Exactly the verified size: a file growing meanwhile never overruns Content-Length.
            const stream = opened.handle.createReadStream({ start: 0, end: opened.stat.size - 1, autoClose: true });
            streaming = true;
            stream.on('error', () => res.destroy());
            res.on('close', () => stream.destroy());
            stream.pipe(res);
        } finally {
            if (!streaming) {
                await opened.handle.close().catch(() => undefined);
            }
        }
    }

    /**
     * False when git ignores `relativePath` below `root` (untracked secrets, build output, `.env.local`…).
     * In a repository root (`gitRoot`) git must answer "not ignored"; any failure (timeout, missing git,
     * corrupt repository) refuses. Outside a repository nothing is ignored. Answers are cached per grant
     * for a few seconds, since a page loads many assets.
     */
    protected async isServable(root: string, gitRoot: boolean, relativePath: string, grant?: QaapStaticFilePreviewGrant, now: number = Date.now()): Promise<boolean> {
        const cached = grant?.ignoreCache.get(relativePath);
        if (cached && now - cached.at <= IGNORE_CACHE_TTL_MS) {
            return !cached.ignored;
        }
        const result = await this.runCheckIgnore(root, relativePath);
        let ignored: boolean;
        if (result.status === 1) {
            ignored = false;
        } else if (result.status === 0) {
            ignored = true;
        } else {
            // 128 "not a git repository" only means "nothing is ignored" when no repository was expected.
            ignored = gitRoot || !/not a git repository/i.test(result.stderr);
        }
        if (grant) {
            if (grant.ignoreCache.size >= IGNORE_CACHE_MAX_ENTRIES) {
                grant.ignoreCache.clear();
            }
            grant.ignoreCache.set(relativePath, { ignored, at: now });
        }
        return !ignored;
    }

    protected runCheckIgnore(root: string, relativePath: string): Promise<QaapStaticFilePreviewGitResult> {
        return runQaapStaticFilePreviewCheckIgnore(root, relativePath);
    }

    /** The live grant of `hostLabel`. Use never extends its lifetime. */
    lookup(hostLabel: string, now: number = Date.now()): QaapStaticFilePreviewGrant | undefined {
        const grant = this.grants.get(hostLabel.toLowerCase());
        if (!grant) {
            return undefined;
        }
        if (now >= grant.expiresAt) {
            this.grants.delete(grant.hostLabel);
            return undefined;
        }
        // Orders eviction only; `expiresAt` never moves.
        grant.lastUsedAt = now;
        return grant;
    }

    /**
     * Mints a fresh grant for every claim (a leaked label is never handed out again). Over the claim
     * rate limit, the newest live grant of the same owner and directory is answered instead (nothing new
     * to route), or `undefined` when there is none.
     */
    protected grantFor(ownerLogin: string | undefined, root: string, gitRoot: boolean, now: number = Date.now()): QaapStaticFilePreviewGrant | undefined {
        this.sweep(now);
        const owner = ownerLogin?.toLowerCase();
        const owned = [...this.grants.values()].filter(candidate => candidate.ownerLogin?.toLowerCase() === owner);
        if (!this.takeClaimSlot(owner ?? '', now)) {
            return owned
                .filter(candidate => candidate.root === root)
                .reduce<QaapStaticFilePreviewGrant | undefined>((acc, candidate) => !acc || candidate.createdAt > acc.createdAt ? candidate : acc, undefined);
        }
        if (owned.length >= MAX_GRANTS_PER_OWNER) {
            this.evictOldest(owned);
        }
        if (this.grants.size >= MAX_GRANTS) {
            this.evictOldest([...this.grants.values()]);
        }
        const grant: QaapStaticFilePreviewGrant = {
            hostLabel: randomBytes(16).toString('hex'),
            ownerLogin,
            root,
            gitRoot,
            createdAt: now,
            expiresAt: now + QAAP_STATIC_FILE_PREVIEW_MAX_LIFETIME_MS,
            lastUsedAt: now,
            ignoreCache: new Map(),
        };
        this.grants.set(grant.hostLabel, grant);
        return grant;
    }

    /** Sliding-window limit of minted labels per owner (each one is a route the control plane stores). */
    protected takeClaimSlot(owner: string, now: number): boolean {
        const recent = (this.claimTimes.get(owner) ?? []).filter(at => now - at < QAAP_STATIC_FILE_PREVIEW_CLAIM_WINDOW_MS);
        if (recent.length >= QAAP_STATIC_FILE_PREVIEW_CLAIMS_PER_WINDOW) {
            this.claimTimes.set(owner, recent);
            return false;
        }
        recent.push(now);
        this.claimTimes.set(owner, recent);
        return true;
    }

    protected evictOldest(grants: QaapStaticFilePreviewGrant[]): void {
        const oldest = grants.reduce<QaapStaticFilePreviewGrant | undefined>((acc, candidate) => !acc || candidate.lastUsedAt < acc.lastUsedAt ? candidate : acc, undefined);
        if (oldest) {
            this.grants.delete(oldest.hostLabel);
        }
    }

    protected sweep(now: number): void {
        for (const grant of [...this.grants.values()]) {
            if (now >= grant.expiresAt) {
                this.grants.delete(grant.hostLabel);
            }
        }
        for (const [owner, times] of [...this.claimTimes]) {
            if (times.every(at => now - at >= QAAP_STATIC_FILE_PREVIEW_CLAIM_WINDOW_MS)) {
                this.claimTimes.delete(owner);
            }
        }
    }

    /**
     * Real path of the directory to serve for `filePath`: the nearest ancestor holding `.git` (a
     * repository or worktree root, so `../assets` links work), searched only while every level is
     * the caller's own and not a workspace container; otherwise the file's own directory. Under
     * skip-auth (local development) every path counts as "own", so the search could climb to `$HOME`
     * or `/`: there only the file's own directory is served.
     */
    protected resolveServedRoot(ctx: QaapGithubAuthContext, filePath: string): { readonly root: string; readonly gitRoot: boolean } | undefined {
        const fileDirectory = path.dirname(filePath);
        const own = (directory: string): { root: string; gitRoot: boolean } | undefined => {
            const root = this.realDirectory(directory);
            return root ? { root, gitRoot: fs.existsSync(path.join(root, '.git')) } : undefined;
        };
        if (ctx.kind === 'skip') {
            return own(fileDirectory);
        }
        let current = fileDirectory;
        while (this.auth.ownsWorkspacePathStrictly(ctx, current) && !isQaapWorkspaceContainerPath(current)) {
            if (fs.existsSync(path.join(current, '.git'))) {
                return own(current);
            }
            const parent = path.dirname(current);
            if (parent === current) {
                break;
            }
            current = parent;
        }
        return own(fileDirectory);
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

function sendNotFound(res: Response): void {
    if (!res.headersSent) {
        res.status(404).type('text/plain').send(nls.localize('theia/qaap/staticPreview/notFound', 'Not found.'));
    }
}
