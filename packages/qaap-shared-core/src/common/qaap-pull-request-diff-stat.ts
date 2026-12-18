// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * The diff numbers a pull request summary may or may not carry. GitHub's list and search endpoints omit
 * `additions` / `deletions` / `changed_files`, so the values can be missing at runtime even though the type says number.
 */
export interface QaapPullRequestDiffStatSource {
    readonly adds?: number;
    readonly dels?: number;
    readonly partial?: boolean;
}

/** Whether both line counts are real numbers and the summary is not a partial one (search results). */
export function hasPullRequestDiffStat(pullRequest: QaapPullRequestDiffStatSource): boolean {
    return !pullRequest.partial && Number.isFinite(pullRequest.adds) && Number.isFinite(pullRequest.dels);
}

/** `+12 -3`, or `undefined` when the counts are not known: never renders `undefined`. */
export function formatPullRequestDiffStat(pullRequest: QaapPullRequestDiffStatSource): string | undefined {
    return hasPullRequestDiffStat(pullRequest) ? `+${pullRequest.adds} -${pullRequest.dels}` : undefined;
}
