// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Wire contract of composer attachments kept OUTSIDE the project (phase 1 of `.qaap-plan-native-attachments.md`).
 *
 * The composer uploads the bytes to {@link QAAP_AGENT_ATTACHMENT_API_PATH}; the backend keeps them in app-owned,
 * per-owner storage (never in a repository or worktree) and answers with a {@link QaapAgentAttachmentRef}. Messages
 * carry only the ids; the backend resolves them per turn into absolute storage paths for the harness. The client never
 * names a filesystem path: ids are random 128-bit hex ({@link QAAP_AGENT_ATTACHMENT_ID_PATTERN}).
 *
 * Shared by the frontend (`@theia/qaap-shared-core`, `@theia/qaap-composer`, …) and the backend
 * (`@theia/qaap-cloud-workspace`), which imports this file instead of redefining it.
 */

/** Upload (`POST`, raw body) and unbound preview (`GET /:id`) route. */
export const QAAP_AGENT_ATTACHMENT_API_PATH = '/qaap/api/agent-attachments';

/** Attachment ids: 32 lower-case hex chars (128 random bits). Anything else is rejected before any lookup. */
export const QAAP_AGENT_ATTACHMENT_ID_PATTERN = /^[a-f0-9]{32}$/;

/**
 * Upload body content type. Not CORS-safelisted, so a cross-site page cannot send the upload without a preflight.
 * The bytes' real type is sniffed server-side; the declared type is only a hint ({@link QAAP_AGENT_ATTACHMENT_TYPE_HEADER}).
 */
export const QAAP_AGENT_ATTACHMENT_UPLOAD_CONTENT_TYPE = 'application/octet-stream';

/** Request header with the original file name, `encodeURIComponent`-encoded. Display only; never joined into a path. */
export const QAAP_AGENT_ATTACHMENT_NAME_HEADER = 'x-qaap-attachment-name';

/** Request header with the browser-declared MIME type (hint only). */
export const QAAP_AGENT_ATTACHMENT_TYPE_HEADER = 'x-qaap-attachment-type';

/** Image types accepted as images (sniffed from magic bytes). SVG is never an image here. */
export const QAAP_AGENT_ATTACHMENT_IMAGE_MIME_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** Max raw bytes of one image (3.75 MiB raw, i.e. 5 MB once base64-encoded). The client downscales above this. */
export const QAAP_AGENT_ATTACHMENT_MAX_IMAGE_BYTES = 3_932_160;

/** Max raw bytes of one non-image file. */
export const QAAP_AGENT_ATTACHMENT_MAX_FILE_BYTES = 10 * 1024 * 1024;

/** Max attachments on one posted message. */
export const QAAP_AGENT_ATTACHMENT_MAX_PER_MESSAGE = 8;

/** Max total raw bytes of the attachments of one posted message. */
export const QAAP_AGENT_ATTACHMENT_MAX_MESSAGE_BYTES = 20 * 1024 * 1024;

/** Long edge (px) the client downscales an over-cap image to. */
export const QAAP_AGENT_ATTACHMENT_DOWNSCALE_LONG_EDGE = 2000;

/** What the backend returns for an upload and stores on a message (`QaapAgentMessage.attachments`). */
export interface QaapAgentAttachmentRef {
    readonly id: string;
    /** Original file name, sanitised for display. Never a path. */
    readonly name: string;
    /** Sniffed image type for images; the sanitised declared type (display only) for other files. */
    readonly mimeType: string;
    /** Raw size in bytes. */
    readonly size: number;
}

export function isQaapAgentAttachmentId(value: unknown): value is string {
    return typeof value === 'string' && QAAP_AGENT_ATTACHMENT_ID_PATTERN.test(value);
}

export function isQaapAgentAttachmentImageMime(mimeType: string | undefined): boolean {
    return !!mimeType && QAAP_AGENT_ATTACHMENT_IMAGE_MIME_TYPES.includes(mimeType.toLowerCase());
}

/**
 * Ids of a request body's `attachments` field. Accepts `[{ id }]` or `['id']`. Returns `[]` when the field is absent,
 * `undefined` when it is present but malformed (not an array, a bad id, a duplicate, or more than
 * {@link QAAP_AGENT_ATTACHMENT_MAX_PER_MESSAGE} entries), so the caller answers 400.
 */
export function parseQaapAgentAttachmentIds(value: unknown): string[] | undefined {
    if (value === undefined || value === null) {
        return [];
    }
    if (!Array.isArray(value) || value.length > QAAP_AGENT_ATTACHMENT_MAX_PER_MESSAGE) {
        return undefined;
    }
    const ids: string[] = [];
    for (const entry of value) {
        const id = typeof entry === 'string' ? entry : (entry && typeof entry === 'object' ? (entry as { id?: unknown }).id : undefined);
        if (!isQaapAgentAttachmentId(id) || ids.includes(id)) {
            return undefined;
        }
        ids.push(id);
    }
    return ids;
}

/** URL of an uploaded attachment not yet bound to a conversation (composer chip preview). Owner-checked server-side. */
export function qaapAgentAttachmentUrl(attachmentId: string): string {
    return `${QAAP_AGENT_ATTACHMENT_API_PATH}/${encodeURIComponent(attachmentId)}`;
}

/** URL of an attachment of a conversation's message (transcript preview). Checked with the conversation's ownership. */
export function qaapAgentConversationAttachmentUrl(conversationId: string, attachmentId: string): string {
    return `/qaap/api/agent-conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

/** Human size for prompt lines: `512 B`, `123 KB`, `1.4 MB`. */
export function formatQaapAgentAttachmentSize(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 1024) {
        return `${Math.max(0, Math.round(bytes || 0))} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${Math.round(bytes / 1024)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The line the agent prompt carries for one attachment (every harness, phase 1). `absolutePath` is the backend storage
 * path readable by the agent; `undefined` when the attachment is gone (the line then says so, without a path).
 */
export function formatQaapAgentAttachmentPromptLine(ref: QaapAgentAttachmentRef, absolutePath: string | undefined): string {
    const image = isQaapAgentAttachmentImageMime(ref.mimeType);
    const label = image ? 'Attached image' : 'Attached file';
    const name = JSON.stringify(ref.name);
    if (!absolutePath) {
        return `${label} ${name} is no longer available.`;
    }
    const details = `${name}, ${ref.mimeType}, ${formatQaapAgentAttachmentSize(ref.size)}`;
    return image
        ? `${label}: ${absolutePath} (${details}). Open it with your file/image reading tool.`
        : `${label}: ${absolutePath} (${details}). Open it with your file reading tool.`;
}
