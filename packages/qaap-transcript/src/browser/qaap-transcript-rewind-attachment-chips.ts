// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { IMAGE_CONTEXT_VARIABLE } from '@theia/ai-chat/lib/common/image-context-variable';
import { FILE_VARIABLE } from '@theia/ai-core/lib/browser/file-variable-contribution';
import { isQaapAgentAttachmentImageMime, type QaapAgentAttachmentRef } from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import {
    buildComposerAttachmentContextArg,
    createComposerContextEntry,
    type StickyComposerContextEntry,
} from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';

/**
 * Composer chips for a message's stored attachments, so an edit or rewind puts them back on the composer. Each chip keeps
 * its ref (the unbound preview route) and its request names only the attachment id, the same shape a fresh upload gets
 * from the composer's device-attach module (which this layer cannot import).
 */
export function rewindAttachmentContextEntries(attachments: readonly QaapAgentAttachmentRef[]): StickyComposerContextEntry[] {
    return attachments.map(ref => ({
        ...createComposerContextEntry({
            variable: isQaapAgentAttachmentImageMime(ref.mimeType) ? IMAGE_CONTEXT_VARIABLE : FILE_VARIABLE,
            arg: buildComposerAttachmentContextArg(ref.id),
        }),
        attachment: ref,
    }));
}
