// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { classifyQaapMarketplaceSource, QaapMarketplaceSourceRejection } from '../common/qaap-marketplace-source';

/** The result of checking what the owner typed: what it is, or why it cannot be added here. */
export type QaapAddMarketplaceSourceCheck =
    | { readonly ok: true; readonly kind: 'github' | 'directory' }
    | { readonly ok: false; readonly message: string };

/** The inputs that decide whether "Add marketplace" is enabled. */
export interface QaapAddMarketplaceDraft {
    readonly source: string;
    /** The owner ticked "I understand the risks…". */
    readonly acknowledged: boolean;
    /** An add request is in flight. */
    readonly busy: boolean;
}

function rejectionMessage(reason: QaapMarketplaceSourceRejection): string {
    switch (reason) {
        case 'unsupported-host':
            return nls.localize('qaap/plugins/addUnsupportedHost', 'Only GitHub repositories are supported for now.');
        case 'relative-path':
            return nls.localize('qaap/plugins/addRelativePath', 'Enter an absolute path, such as /Users/you/plugins.');
        case 'invalid-input':
        default:
            return nls.localize('qaap/plugins/addInvalidInput', 'Enter a GitHub repository, such as owner/repo.');
    }
}

/**
 * Classifies the typed source for the dialog. A local directory is refused with a message on a backend that does not
 * allow local sources (the server refuses it again with `local-sources-disabled`).
 */
export function checkAddMarketplaceSource(value: string, localSources: boolean): QaapAddMarketplaceSourceCheck {
    const result = classifyQaapMarketplaceSource(value);
    if (typeof result === 'string') {
        return { ok: false, message: rejectionMessage(result) };
    }
    if (result.kind === 'directory' && !localSources) {
        return { ok: false, message: nls.localize('qaap/plugins/addLocalDisabled', 'Local directories can only be added on the desktop app.') };
    }
    return { ok: true, kind: result.kind };
}

/**
 * "Add marketplace" is enabled only with a non-empty source, the risk box ticked, no request in flight, and a source
 * that is not an unsupported git host (GitLab, Bitbucket, `git@…`). Other refusals keep the button enabled and show
 * their inline message.
 */
export function canSubmitAddMarketplace(draft: QaapAddMarketplaceDraft): boolean {
    return !draft.busy && draft.acknowledged && draft.source.trim() !== '' && !isUnsupportedMarketplaceHost(draft.source);
}

/** True when the typed text names a git host other than GitHub; empty text is not an unsupported host. */
export function isUnsupportedMarketplaceHost(value: string): boolean {
    return value.trim() !== '' && classifyQaapMarketplaceSource(value) === 'unsupported-host';
}

/** The first line of dropped text or a dropped URI list, trimmed; `undefined` when there is none. */
export function firstDroppedLine(text: string): string | undefined {
    return text.split(/\r?\n/).map(part => part.trim()).find(part => part !== '' && !part.startsWith('#'));
}
