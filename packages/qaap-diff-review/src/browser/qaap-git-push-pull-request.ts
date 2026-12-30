// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import {
    QAAP_GIT_PUSH_PULL_REQUEST_API_PATH,
    type QaapGitPushPullRequestResponse,
} from '@theia/qaap-shared-core/lib/common/qaap-git-review';

/** What publishes a task's committed work now: opening its pull request, or pushing new commits to the open one. */
export interface QaapPublishCommittedWork {
    /** "Create PR", or "Push to #12". */
    readonly label: string;
    run(): Promise<unknown>;
}

/**
 * "Push & create PR": the backend pushes the current branch of `root` (sealed push, the GitHub token stays on the
 * server) and opens a pull request into the default branch, recorded on the conversation. A loading toast runs
 * while it works, then the pull request with an "Open PR" action, or the server's message. Never throws.
 */
export async function pushAndCreateQaapPullRequest(
    root: string,
    conversationId: string | undefined,
    openExternal: (url: string) => void = url => { window.open(url, '_blank', 'noopener,noreferrer'); },
): Promise<QaapGitPushPullRequestResponse | undefined> {
    MobileSnackbar.show(
        nls.localize('qaap/mobileProjects/pushCreatePrRunning', 'Pushing and creating the pull request…'),
        { kind: 'loading', duration: 0 },
    );
    try {
        const response = await fetch(QAAP_GIT_PUSH_PULL_REQUEST_API_PATH, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ root, ...(conversationId ? { conversationId } : {}) }),
        });
        if (!response.ok) {
            throw await QaapUserFacingErrors.fromResponse(response, `push and create pull request failed (${response.status})`);
        }
        const result = await response.json() as QaapGitPushPullRequestResponse;
        if (!result?.url) {
            throw new Error(nls.localize('qaap/mobileProjects/pushCreatePrNoUrl', 'GitHub did not return the pull request.'));
        }
        MobileSnackbar.show(
            result.existing
                ? nls.localize('qaap/mobileProjects/pushCreatePrExisting', 'Pushed {0}. Pull request #{1} was already open', result.branch, result.number)
                : nls.localize('qaap/mobileProjects/pushCreatePrDone', 'Pull request #{0} opened on {1}', result.number, `${result.owner}/${result.repo}`),
            {
                kind: 'success',
                duration: 10000,
                actionLabel: nls.localize('qaap/mobileProjects/openPr', 'Open PR'),
                onAction: () => openExternal(result.url),
            },
        );
        return result;
    } catch (error) {
        MobileSnackbar.show(
            QaapUserFacingErrors.toMessage(error, nls.localize('qaap/mobileProjects/pushCreatePrFailed', 'Could not push and create the pull request.')),
            { kind: 'warning', duration: 8000 },
        );
        return undefined;
    }
}
