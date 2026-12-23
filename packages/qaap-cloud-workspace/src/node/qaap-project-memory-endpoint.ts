// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { json } from 'body-parser';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import {
    QAAP_PROJECT_MEMORY_EDIT_MAX_CHARS, QAAP_PROJECT_MEMORY_READ_PATH, QAAP_PROJECT_MEMORY_WRITE_PATH, type QaapProjectMemoryDocument,
} from '@theia/qaap-shared-core/lib/common/qaap-project-memory-protocol';
import { readProjectMemoryDocument, writeProjectMemoryDocument } from './qaap-project-memory';

/** Settings → Memory: reads and replaces the notes of one of the caller's own projects. */
@injectable()
export class QaapProjectMemoryEndpoint implements BackendApplicationContribution {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    configure(app: Application): void {
        app.post(QAAP_PROJECT_MEMORY_READ_PATH, json({ limit: '8kb' }), (req, res) => this.handle(req, res, cwd => readProjectMemoryDocument(cwd)));
        app.post(QAAP_PROJECT_MEMORY_WRITE_PATH, json({ limit: '300kb' }), (req, res) => this.handle(req, res, cwd => {
            const { text, revision } = (req.body ?? {}) as { text?: unknown; revision?: unknown };
            if (typeof text !== 'string' || typeof revision !== 'string' || text.length > QAAP_PROJECT_MEMORY_EDIT_MAX_CHARS) {
                res.status(400).json({ error: nls.localize('theia/qaap-cloud-workspace/projectMemory/invalid', 'The notes are not valid or are too long.') });
                return undefined;
            }
            const saved = writeProjectMemoryDocument(cwd, text, revision);
            if (!saved) {
                res.status(409).json({
                    error: nls.localize('theia/qaap-cloud-workspace/projectMemory/changed',
                        'The notes changed while you were editing. Copy your text, reload the notes and try again.'),
                });
            }
            return saved;
        }));
    }

    protected handle(req: Request, res: Response, run: (cwd: string) => QaapProjectMemoryDocument | undefined): void {
        const ctx = this.auth.authenticate(req);
        if (ctx.kind === 'unauthorized') {
            res.status(401).json({ error: nls.localize('theia/qaap-cloud-workspace/projectMemory/signIn', 'Sign in again to see the notes.') });
            return;
        }
        const cwd = (req.body as { cwd?: unknown } | undefined)?.cwd;
        if (typeof cwd !== 'string' || !cwd.trim()) {
            res.status(400).json({ error: nls.localize('theia/qaap-cloud-workspace/projectMemory/chooseProject', 'Choose a project.') });
            return;
        }
        const resolved = this.auth.resolveOwnedRepositoryCwd(ctx, cwd);
        if (resolved.kind === 'needs-project') {
            res.status(400).json({ error: nls.localize('theia/qaap-cloud-workspace/projectMemory/chooseProject', 'Choose a project.') });
            return;
        }
        if (resolved.kind !== 'ok') {
            this.auth.denyForbidden(res, req, 'workspace_path', { cwd });
            return;
        }
        try {
            const document = run(resolved.cwd);
            if (document) {
                res.json(document);
            }
        } catch (error) {
            console.warn('[qaap-project-memory] request failed:', error instanceof Error ? error.message : String(error));
            res.status(500).json({ error: nls.localize('theia/qaap-cloud-workspace/projectMemory/failed', 'The notes of this project could not be read or saved.') });
        }
    }
}
