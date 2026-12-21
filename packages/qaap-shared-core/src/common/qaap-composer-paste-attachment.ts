// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';

/**
 * "Auto-convert long text" (Settings → General): a plain-text paste into the composer over
 * {@link QAAP_COMPOSER_LONG_PASTE_THRESHOLD} characters becomes a `.txt` attachment instead of flooding the textarea.
 * The attachment goes through the same upload pipeline as any pasted file, so the agent reads it by id.
 */

/** Boolean preference; default on. */
export const QAAP_COMPOSER_AUTO_CONVERT_LONG_PASTE_PREF = 'qaap.composer.autoConvertLongPaste';

/** Pasted text strictly longer than this many characters is converted. */
export const QAAP_COMPOSER_LONG_PASTE_THRESHOLD = 5000;

/** Whether a plain-text paste should become an attachment: the option is on and the text is over the threshold. */
export function shouldConvertPastedTextToAttachment(text: string | undefined, enabled: boolean): boolean {
    return enabled && typeof text === 'string' && text.length > QAAP_COMPOSER_LONG_PASTE_THRESHOLD;
}

/** `Pasted text (12,345 chars).txt` (localized): the digit grouping is fixed (not locale-dependent) so the count is stable. */
export function qaapPastedTextFileName(length: number): string {
    const formattedCount = String(Math.max(0, Math.floor(length))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return nls.localize('qaap/composer/pastedTextAttachmentName', 'Pasted text ({0} chars).txt', formattedCount);
}

/** The attachment file for a long paste. */
export function createPastedTextFile(text: string): File {
    return new File([text], qaapPastedTextFileName(text.length), { type: 'text/plain' });
}
