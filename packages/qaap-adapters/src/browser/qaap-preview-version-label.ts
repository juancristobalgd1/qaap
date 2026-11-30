// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';

/** Structural subset of `QaapPreviewVersion` (qaap-shared-core); kept structural so this package has no new dependency. */
export interface QaapPreviewVersionLabelSource {
    readonly branch?: string;
    readonly revision: string;
    readonly defaultBranch?: string;
    readonly behindBy?: number;
}

/** Placeholder for the behind count inside the localized template; swapped for its own element below. */
const COUNT_MARKER = '\u0001';

/**
 * Fills `target` with the preview version: `<branch>` when up to date, or `<branch> · {n} behind <default>`
 * when the checked-out revision lacks commits from the default branch. The count is wrapped in a
 * `theia-mod-behind` element. Hides `target` when there is no version.
 */
export function renderQaapPreviewVersionLabel(target: HTMLElement, version: QaapPreviewVersionLabelSource | undefined): void {
    target.replaceChildren();
    if (!version) {
        target.hidden = true;
        target.removeAttribute('title');
        return;
    }
    target.hidden = false;
    target.title = nls.localize('qaap/preview/showingRevision', 'Preview revision {0}', version.revision);
    const branch = version.branch ?? version.revision.slice(0, 7);
    const behindBy = version.behindBy;
    if (!version.defaultBranch || behindBy === undefined || behindBy <= 0) {
        target.textContent = branch;
        return;
    }
    const template = nls.localize('qaap/preview/versionBehind', '{0} · {1} behind {2}', branch, COUNT_MARKER, version.defaultBranch);
    const [before, after = ''] = template.split(COUNT_MARKER);
    const count = target.ownerDocument.createElement('span');
    count.className = 'theia-mod-behind';
    count.textContent = String(behindBy);
    target.append(before, count, after);
}
