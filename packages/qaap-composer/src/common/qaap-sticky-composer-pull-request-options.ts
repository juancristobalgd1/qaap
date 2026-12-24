// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { StickyComposerTokenOption } from './qaap-sticky-composer-mention';
import { QaapComposerInlineTokens } from './qaap-composer-inline-tokens';

/** A pull request the `#` menu offers. */
export interface StickyComposerPullRequestRef {
    readonly number: number;
    readonly title: string;
    readonly state?: 'open' | 'closed' | 'merged';
}

/** What the `#` menu knows about the project's pull requests. */
export type StickyComposerPullRequestListState =
    | { readonly kind: 'no-repository' }
    | { readonly kind: 'loading' }
    | { readonly kind: 'signed-out' }
    | { readonly kind: 'error'; readonly message: string }
    | { readonly kind: 'ready'; readonly pullRequests: readonly StickyComposerPullRequestRef[] };

/** Most recent first, at most this many rows: the menu is a quick reference, not the pull request browser. */
export const STICKY_COMPOSER_PULL_REQUEST_LIMIT = 30;

function placeholder(id: string, label: string): StickyComposerTokenOption {
    return { id, label, trigger: '#', insertBody: '', disabled: true };
}

/**
 * Options of the composer's `#` menu: the project's pull requests (`#687 feat(preview): …`), newest first. Picking one
 * inserts `#687 ` into the draft, with room for its icon; with `repository`, each row can also open its pull request. A state without pull requests answers one disabled row that says why.
 */
export function buildStickyComposerPullRequestOptions(
    state: StickyComposerPullRequestListState,
    repository?: { readonly owner: string; readonly name: string },
): StickyComposerTokenOption[] {
    switch (state.kind) {
        case 'no-repository':
            return [placeholder('pr-no-repository', nls.localize('qaap/composer/pullRequests/noRepository', 'This project has no GitHub repository'))];
        case 'loading':
            return [placeholder('pr-loading', nls.localize('qaap/composer/pullRequests/loading', 'Loading pull requests…'))];
        case 'signed-out':
            return [placeholder('pr-signed-out', nls.localize('qaap/composer/pullRequests/signedOut', 'Sign in to GitHub to list pull requests'))];
        case 'error':
            return [placeholder('pr-error', state.message)];
        default: {
            if (state.pullRequests.length === 0) {
                return [placeholder('pr-empty', nls.localize('qaap/composer/pullRequests/empty', 'No pull requests yet'))];
            }
            return [...state.pullRequests]
                .sort((a, b) => b.number - a.number)
                .slice(0, STICKY_COMPOSER_PULL_REQUEST_LIMIT)
                .map(pullRequest => ({
                    id: `pr-${pullRequest.number}`,
                    label: `#${pullRequest.number}`,
                    trigger: '#' as const,
                    insertBody: `${pullRequest.number} `,
                    insertText: `${QaapComposerInlineTokens.pullRequestText(pullRequest.number)} `,
                    ...(repository ? {
                        pullRequest: {
                            owner: repository.owner,
                            repo: repository.name,
                            number: pullRequest.number,
                            url: `https://github.com/${repository.owner}/${repository.name}/pull/${pullRequest.number}`,
                        },
                    } : {}),
                    description: pullRequest.title,
                    searchText: pullRequest.title,
                    pullRequestState: pullRequest.state ?? 'open',
                }));
        }
    }
}
