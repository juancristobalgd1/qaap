// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import {
    isQaapAgentAttachmentId,
    QAAP_AGENT_ATTACHMENT_API_PATH,
    QAAP_AGENT_ATTACHMENT_NAME_HEADER,
    QAAP_AGENT_ATTACHMENT_TYPE_HEADER,
    QAAP_AGENT_ATTACHMENT_UPLOAD_CONTENT_TYPE,
    type QaapAgentAttachmentRef,
} from './qaap-agent-attachment-contract';

/** A rejected upload: the server's own `{error}` text when it sent one, and the HTTP status. */
export class QaapAgentAttachmentUploadError extends Error {
    readonly status: number;

    constructor(message: string, status: number) {
        super(message);
        this.name = 'QaapAgentAttachmentUploadError';
        this.status = status;
    }
}

/**
 * Uploads one composer attachment to the app-owned attachment store (never into a project). The bytes go in the raw
 * request body; the name and the declared type travel in headers. Resolves with the ref the chip keeps.
 */
export async function uploadQaapAgentAttachment(
    file: Blob,
    name: string,
    options?: { readonly signal?: AbortSignal; readonly declaredType?: string },
): Promise<QaapAgentAttachmentRef> {
    const response = await fetch(QAAP_AGENT_ATTACHMENT_API_PATH, {
        method: 'POST',
        credentials: 'include',
        headers: {
            'Content-Type': QAAP_AGENT_ATTACHMENT_UPLOAD_CONTENT_TYPE,
            [QAAP_AGENT_ATTACHMENT_NAME_HEADER]: encodeURIComponent(name),
            [QAAP_AGENT_ATTACHMENT_TYPE_HEADER]: options?.declaredType ?? file.type,
        },
        body: file,
        signal: options?.signal,
    });
    if (!response.ok) {
        throw await buildUploadError(response);
    }
    return parseUploadResponse(await response.json());
}

async function buildUploadError(response: Response): Promise<QaapAgentAttachmentUploadError> {
    let serverText = '';
    try {
        const body = await response.json() as { readonly error?: unknown } | undefined;
        if (typeof body?.error === 'string') {
            serverText = body.error.trim();
        }
    } catch {
        // Not JSON: the status alone describes the failure.
    }
    const message = serverText || nls.localize(
        'qaap/agentAttachment/uploadFailed',
        'The attachment could not be uploaded (HTTP {0}).',
        String(response.status),
    );
    return new QaapAgentAttachmentUploadError(message, response.status);
}

function parseUploadResponse(value: unknown): QaapAgentAttachmentRef {
    const body = value as { readonly id?: unknown; readonly name?: unknown; readonly mimeType?: unknown; readonly size?: unknown } | undefined;
    if (!body || typeof body !== 'object'
        || !isQaapAgentAttachmentId(body.id)
        || typeof body.name !== 'string'
        || typeof body.mimeType !== 'string'
        || typeof body.size !== 'number') {
        throw new Error(nls.localize(
            'qaap/agentAttachment/uploadBadResponse',
            'The attachment upload returned an unexpected response.',
        ));
    }
    return { id: body.id, name: body.name, mimeType: body.mimeType, size: body.size };
}
