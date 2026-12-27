// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapCoalescedRead } from '@theia/qaap-adapters/lib/browser/qaap-coalesced-read';
import type { QaapGitChangedFile } from '@theia/qaap-shared-core/lib/common/qaap-git-review';

export interface QaapComposerGitChanges {
    readonly ok: boolean;
    readonly status: number;
    readonly files: QaapGitChangedFile[];
}

const changesReads = new QaapCoalescedRead<QaapComposerGitChanges>();

/**
 * The composer's `GET /git-review/changes`: each mount, repaint and sync asks for it, seven at once when a
 * conversation opens. Coalesced per URL (folder and baseline), see {@link QaapCoalescedRead}.
 */
export function readComposerGitChanges(url: string): Promise<QaapComposerGitChanges> {
    return changesReads.read(url, async () => {
        const response = await fetch(url, { credentials: 'include' });
        const body = response.ok ? await response.json() as { files?: QaapGitChangedFile[] } : undefined;
        return { ok: response.ok, status: response.status, files: body?.files ?? [] };
    });
}
