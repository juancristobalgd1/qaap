// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as path from 'path';
import { json } from 'body-parser';
import URI from '@theia/core/lib/common/uri';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { Application, NextFunction, Request, Response } from '@theia/core/shared/express';
import { inject, injectable } from '@theia/core/shared/inversify';
import { FileDownloadEndpoint } from '@theia/filesystem/lib/node/download/file-download-endpoint';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { isRealPathUnder } from '@theia/qaap-shared-core/lib/node/qaap-realpath-guard';
import { QaapPluginCodeRoots } from './qaap-plugin-code-roots';

/**
 * Requires a session and path ownership on the upstream file routes (`/files`, `/files/download`, `/file`),
 * which perform neither.
 *
 * The guards are registered on the same Express paths right before the upstream routes, so route matching
 * (case, trailing slash, HEAD) cannot differ between the check and the handler. Skip-auth (desktop, local dev)
 * keeps the upstream behaviour.
 */
@injectable()
export class QaapFileDownloadEndpoint extends FileDownloadEndpoint {

    protected static readonly SINGLE_FILE_PATH = '/file';

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    override configure(app: Application): void {
        // The multi-file download lists its files in the JSON body, so parse it before checking them.
        app.use(FileDownloadEndpoint.PATH, (req, res, next) => this.requireSession(req, res, next), json(),
            (req, res, next) => this.guardDownload(req, res, next));
        app.get(QaapFileDownloadEndpoint.SINGLE_FILE_PATH, (req, res, next) => this.requireSession(req, res, next),
            (req, res, next) => this.guardSingleFile(req, res, next));
        super.configure(app);
    }

    protected requireSession(req: Request, res: Response, next: NextFunction): void {
        const context = this.auth.authenticate(req);
        if (context.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        // Desktop windows load from `file://`, so only cookie-authenticated callers get the cross-site check.
        const fetchSite = req.headers['sec-fetch-site'];
        if (context.kind === 'authenticated' && fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
            res.status(403).json({ error: 'Forbidden' });
            return;
        }
        next();
    }

    /** Covers `/files?uri=…`, `PUT /files {uris}`, and `/files/download?id=…` (an unguessable id, so a session is enough). */
    protected guardDownload(req: Request, res: Response, next: NextFunction): void {
        const uris: unknown[] = [];
        if (req.query.uri !== undefined) {
            uris.push(req.query.uri);
        }
        const bodyUris: unknown = req.body?.uris;
        if (bodyUris !== undefined) {
            uris.push(...(Array.isArray(bodyUris) ? bodyUris : [bodyUris]));
        }
        for (const uri of uris) {
            // The upstream handlers read some URIs raw and some normalized by `URI`: both must be allowed.
            const targets = this.toPaths(uri, raw => [FileUri.fsPath(raw), FileUri.fsPath(new URI(raw).toString(true)), FileUri.fsPath(new URI(raw))]);
            if (!targets) {
                res.status(400).json({ error: 'Invalid uri' });
                return;
            }
            if (!targets.every(target => this.auth.assertWorkspacePathOwned(req, res, target, 'workspace_path'))) {
                return;
            }
        }
        next();
    }

    /** `/file?<uri>` also serves the gutter icons that extensions ship, hence the read-only plugin code roots. */
    protected guardSingleFile(req: Request, res: Response, next: NextFunction): void {
        const queryStart = req.url.indexOf('?');
        const query = queryStart < 0 ? '' : req.url.slice(queryStart + 1);
        const targets = query ? this.toPaths(query, raw => [FileUri.fsPath(decodeURIComponent(raw))]) : undefined;
        if (!targets) {
            res.status(400).json({ error: 'Invalid uri' });
            return;
        }
        const pluginRoots = QaapPluginCodeRoots.resolve();
        for (const target of targets) {
            if (!pluginRoots.some(root => isRealPathUnder(target, root))
                && !this.auth.assertWorkspacePathOwned(req, res, target, 'workspace_path')) {
                return;
            }
        }
        next();
    }

    /**
     * The file system paths a URI stands for, or `undefined` when it is malformed. Paths with `..` are refused: the
     * file system resolves them after following symlinks, a lexical ownership check before.
     */
    protected toPaths(uri: unknown, resolve: (raw: string) => string[]): string[] | undefined {
        if (typeof uri !== 'string' || uri.includes('\0')) {
            return undefined;
        }
        try {
            const paths = resolve(uri);
            return paths.every(fsPath => path.isAbsolute(fsPath) && !fsPath.includes('\0') && !fsPath.split(/[\\/]/).includes('..'))
                ? paths
                : undefined;
        } catch {
            return undefined;
        }
    }
}
