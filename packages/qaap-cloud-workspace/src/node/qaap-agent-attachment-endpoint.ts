// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { Application, Request, Response } from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import {
    QAAP_AGENT_ATTACHMENT_API_PATH,
    QAAP_AGENT_ATTACHMENT_MAX_FILE_BYTES,
    QAAP_AGENT_ATTACHMENT_NAME_HEADER,
    QAAP_AGENT_ATTACHMENT_TYPE_HEADER,
    QAAP_AGENT_ATTACHMENT_UPLOAD_CONTENT_TYPE,
    isQaapAgentAttachmentId,
    isQaapAgentAttachmentImageMime,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import { QaapAsyncRoute } from '@theia/qaap-shared-core/lib/node/qaap-async-route';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapAgentAttachmentRecord, QaapAgentAttachmentStore } from './qaap-agent-attachment-store';

/**
 * Writes a stored attachment with the hardened headers every attachment response carries: the file is never rendered as
 * a page (`CSP: sandbox`), never embedded cross-origin (`CORP: same-origin`), never sniffed (`nosniff`), and only images
 * are shown inline. Shared by the composer preview route and the conversation route.
 */
export function sendQaapAgentAttachment(res: Response, record: QaapAgentAttachmentRecord, bytes: Buffer): void {
    const image = record.kind === 'image' && isQaapAgentAttachmentImageMime(record.mimeType);
    res.setHeader('Content-Type', image ? record.mimeType : 'application/octet-stream');
    res.setHeader('Content-Disposition', `${image ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(record.name)}`);
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.setHeader('Content-Length', String(bytes.length));
    res.status(200);
    res.end(bytes);
}

/**
 * Upload and unbound preview of composer attachments (`QAAP_AGENT_ATTACHMENT_API_PATH`). Owner-scoped: a foreign or
 * unknown id answers 404 alike. Reads go through {@link QaapAgentAttachmentStore.readVerified}, so a swapped file is never served.
 */
@injectable()
export class QaapAgentAttachmentEndpoint implements BackendApplicationContribution {

    @inject(QaapAgentAttachmentStore)
    protected readonly store: QaapAgentAttachmentStore;

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    configure(app: Application): void {
        app.post(QAAP_AGENT_ATTACHMENT_API_PATH, QaapAsyncRoute.wrap('qaap-agent-attachment', (req, res) => this.handleUpload(req, res)));
        app.get(`${QAAP_AGENT_ATTACHMENT_API_PATH}/:id`, (req, res) => this.handleGet(req, res));
    }

    protected async handleUpload(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res);
        if (!owner) {
            return;
        }
        if (this.fetchSite(req) === 'cross-site') {
            res.status(403).json({ error: 'Cross-site uploads are not allowed.' });
            return;
        }
        const contentType = this.header(req, 'content-type')?.split(';')[0]?.trim().toLowerCase();
        if (contentType !== QAAP_AGENT_ATTACHMENT_UPLOAD_CONTENT_TYPE) {
            res.status(415).json({ error: 'Attachment must be sent as application/octet-stream.' });
            return;
        }
        const declaredLength = Number(this.header(req, 'content-length'));
        if (Number.isFinite(declaredLength) && declaredLength > QAAP_AGENT_ATTACHMENT_MAX_FILE_BYTES) {
            res.status(413).json({ error: 'Attachment exceeds the size limit.' });
            return;
        }
        const bytes = await this.readBody(req, res);
        if (!bytes) {
            return;
        }
        const result = this.store.save({
            ownerKey: owner,
            ownerLogin: this.auth.resolveUserLogin(this.auth.authenticate(req)),
            name: this.decodedName(this.header(req, QAAP_AGENT_ATTACHMENT_NAME_HEADER)),
            declaredType: this.header(req, QAAP_AGENT_ATTACHMENT_TYPE_HEADER),
            bytes,
        });
        if (result.ok) {
            res.status(201).json(result.ref);
            return;
        }
        res.status(result.status).json({ error: result.error });
    }

    protected handleGet(req: Request, res: Response): void {
        const owner = this.requireOwner(req, res);
        if (!owner) {
            return;
        }
        const id = req.params.id;
        if (!isQaapAgentAttachmentId(id)) {
            res.status(404).json({ error: 'Attachment not found.' });
            return;
        }
        const record = this.store.getOwned(id, owner);
        const bytes = record ? this.store.readVerified(record) : undefined;
        if (!record || !bytes) {
            res.status(404).json({ error: 'Attachment not found.' });
            return;
        }
        sendQaapAgentAttachment(res, record, bytes);
    }

    /** Owner of the request's login, or `undefined` after answering 401 (not signed in) or 403 (no usable login). */
    protected requireOwner(req: Request, res: Response): string | undefined {
        const ctx = this.auth.authenticate(req);
        if (ctx.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return undefined;
        }
        const owner = QaapAgentAttachmentStore.ownerKey(this.auth.resolveUserLogin(ctx));
        if (!owner) {
            res.status(403).json({ error: 'Attachments are not available for this account.' });
            return undefined;
        }
        return owner;
    }

    /** The raw body, capped at the file limit while it streams. Answers 413 or 400 and returns `undefined` when it fails. */
    protected async readBody(req: Request, res: Response): Promise<Buffer | undefined> {
        const chunks: Buffer[] = [];
        let total = 0;
        try {
            for await (const raw of req) {
                const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
                total += chunk.length;
                if (total > QAAP_AGENT_ATTACHMENT_MAX_FILE_BYTES) {
                    // Stop reading the rest of the body: the connection cannot be reused after this answer.
                    res.setHeader('Connection', 'close');
                    res.status(413).json({ error: 'Attachment exceeds the size limit.' });
                    return undefined;
                }
                chunks.push(chunk);
            }
        } catch {
            res.status(400).json({ error: 'Could not read the attachment.' });
            return undefined;
        }
        return Buffer.concat(chunks);
    }

    /** The name header decoded; a malformed encoding falls back to the default name (display only, never a path). */
    protected decodedName(raw: string | undefined): string {
        if (!raw) {
            return '';
        }
        try {
            return decodeURIComponent(raw);
        } catch {
            return '';
        }
    }

    protected fetchSite(req: Request): string | undefined {
        return this.header(req, 'sec-fetch-site')?.toLowerCase();
    }

    protected header(req: Request, name: string): string | undefined {
        const value = req.headers?.[name];
        return Array.isArray(value) ? value[0] : value;
    }
}
