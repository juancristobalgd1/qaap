// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';

/** The server's answer when a stored attachment id is no longer in the attachment store. */
const ATTACHMENT_NOT_FOUND_TEXT = /attachment not found/i;

/**
 * True when a send failed because an attached file vanished from the attachment store (HTTP 404
 * `Attachment not found.`), so the draft chip points at nothing. Works for conversation (create,
 * post-message, goal-loop start) and upload errors alike, since both carry the HTTP status.
 */
export function isQaapAttachmentNotFoundError(error: unknown): boolean {
    if (!(error instanceof Error)) {
        return false;
    }
    const status = (error as { readonly status?: unknown }).status;
    return status === 404 && ATTACHMENT_NOT_FOUND_TEXT.test(error.message);
}

/** The user-facing text for a send that failed on a vanished attachment: re-attach the file instead of a generic failure. */
export function qaapAttachmentNotFoundMessage(): string {
    return nls.localize(
        'qaap/composer/attachmentExpired',
        'An attached file is no longer available. Remove it and attach it again.',
    );
}
