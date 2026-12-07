// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type {
    QaapGithubIssueInvolvementFilter,
    QaapGithubIssueSort,
    QaapGithubIssueStateFilter,
    QaapGithubIssueSummary,
} from './qaap-github-api-types';
import {
    GITHUB_SEARCH_QUERY_MAX_LENGTH,
    isValidGithubLogin,
    isValidGithubRepositoryKey,
} from './qaap-github-pull-request-search';

export const QAAP_GITHUB_ISSUE_STATE_FILTERS: readonly QaapGithubIssueStateFilter[] = ['open', 'closed', 'all'];
export const QAAP_GITHUB_ISSUE_INVOLVEMENT_FILTERS: readonly QaapGithubIssueInvolvementFilter[] = ['all', 'assigned', 'created', 'mentioned'];
export const QAAP_GITHUB_ISSUE_SORTS: readonly QaapGithubIssueSort[] = ['updated', 'newest', 'oldest', 'comments'];

export interface GithubIssueSearchQueryInput {
    /** Signed-in GitHub login; required when scoping by involvement or when no repos are listed. */
    readonly login?: string;
    readonly state: QaapGithubIssueStateFilter;
    readonly involvement?: QaapGithubIssueInvolvementFilter;
    /** `owner/name` repositories (selected project or all Work Hub GitHub projects). */
    readonly repositories?: readonly string[];
    /** Free-text search query typed by the user. */
    readonly search?: string;
    /** Optional label filter. */
    readonly label?: string;
}

export function parseGithubIssueStateFilter(raw: unknown): QaapGithubIssueStateFilter {
    return typeof raw === 'string' && (QAAP_GITHUB_ISSUE_STATE_FILTERS as readonly string[]).includes(raw)
        ? raw as QaapGithubIssueStateFilter
        : 'open';
}

export function parseGithubIssueInvolvementFilter(raw: unknown): QaapGithubIssueInvolvementFilter {
    return typeof raw === 'string' && (QAAP_GITHUB_ISSUE_INVOLVEMENT_FILTERS as readonly string[]).includes(raw)
        ? raw as QaapGithubIssueInvolvementFilter
        : 'all';
}

export function parseGithubIssueSort(raw: unknown): QaapGithubIssueSort {
    return typeof raw === 'string' && (QAAP_GITHUB_ISSUE_SORTS as readonly string[]).includes(raw)
        ? raw as QaapGithubIssueSort
        : 'updated';
}

export function githubIssueSortParams(sort: QaapGithubIssueSort): { readonly sort: 'updated' | 'created' | 'comments'; readonly order: 'asc' | 'desc' } {
    switch (sort) {
        case 'newest':
            return { sort: 'created', order: 'desc' };
        case 'oldest':
            return { sort: 'created', order: 'asc' };
        case 'comments':
            return { sort: 'comments', order: 'desc' };
        default:
            return { sort: 'updated', order: 'desc' };
    }
}

/** Strips control characters and collapses whitespace for safe inclusion in a GitHub search query. */
export function sanitizeGithubIssueSearchText(raw: unknown, maxLength = 120): string {
    if (typeof raw !== 'string') {
        return '';
    }
    const cleaned = raw.replace(/[\r\n\t\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
    return cleaned.length > maxLength ? cleaned.slice(0, maxLength).trim() : cleaned;
}

function formatLabelQualifier(raw: unknown): string | undefined {
    const cleaned = sanitizeGithubIssueSearchText(raw, 64).replace(/"/g, '');
    if (!cleaned) {
        return undefined;
    }
    return /\s/.test(cleaned) ? `label:"${cleaned}"` : `label:${cleaned}`;
}

function uniqueValidRepositories(repositories: readonly string[] | undefined): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const raw of repositories ?? []) {
        const repo = raw.trim();
        const key = repo.toLowerCase();
        if (isValidGithubRepositoryKey(repo) && !seen.has(key)) {
            seen.add(key);
            result.push(repo);
        }
    }
    return result;
}

/**
 * Builds one or more GitHub `GET /search/issues` queries (`is:issue ...`), each within GitHub's
 * 256-character cap, packing every requested `repo:` qualifier across bounded chunks so no project
 * is silently dropped when many repositories or a long search string are active.
 * Returns `[]` when there is neither a valid repository scope nor a valid signed-in login.
 */
export function buildGithubIssueSearchQueries(input: GithubIssueSearchQueryInput): string[] {
    const login = typeof input.login === 'string' ? input.login.trim() : '';
    const validLogin = isValidGithubLogin(login) ? login : undefined;
    const repos = uniqueValidRepositories(input.repositories);
    const involvement = input.involvement ?? 'all';

    if (repos.length === 0 && !validLogin) {
        return [];
    }

    const fixedParts: string[] = ['is:issue'];
    if (input.state === 'open') {
        fixedParts.push('is:open');
    } else if (input.state === 'closed') {
        fixedParts.push('is:closed');
    }

    if (validLogin) {
        if (involvement === 'assigned') {
            fixedParts.push(`assignee:${validLogin}`);
        } else if (involvement === 'created') {
            fixedParts.push(`author:${validLogin}`);
        } else if (involvement === 'mentioned') {
            fixedParts.push(`mentions:${validLogin}`);
        } else if (repos.length === 0) {
            fixedParts.push(`involves:${validLogin}`);
        }
    } else if (involvement !== 'all') {
        return [];
    }

    const labelQualifier = formatLabelQualifier(input.label);
    if (labelQualifier) {
        fixedParts.push(labelQualifier);
    }

    const fixed = fixedParts.join(' ');
    const searchText = sanitizeGithubIssueSearchText(input.search);
    const searchSuffix = searchText ? ` ${searchText}` : '';

    if (repos.length === 0) {
        const full = `${fixed}${searchSuffix}`;
        return [full.length <= GITHUB_SEARCH_QUERY_MAX_LENGTH ? full : full.slice(0, GITHUB_SEARCH_QUERY_MAX_LENGTH).trim()];
    }

    const queries: string[] = [];
    let current = fixed;
    let count = 0;
    for (const repo of repos) {
        const qualifier = `repo:${repo}`;
        const candidate = `${current} ${qualifier}`;
        if (candidate.length + searchSuffix.length > GITHUB_SEARCH_QUERY_MAX_LENGTH && count > 0) {
            queries.push(`${current}${searchSuffix}`);
            current = fixed;
            count = 0;
        }
        const nextCandidate = `${current} ${qualifier}`;
        if (nextCandidate.length + searchSuffix.length <= GITHUB_SEARCH_QUERY_MAX_LENGTH) {
            current = nextCandidate;
            count += 1;
            continue;
        }
        // Single repo + long search text: keep the repo qualifier and truncate search text to fit.
        if (nextCandidate.length <= GITHUB_SEARCH_QUERY_MAX_LENGTH) {
            const remaining = GITHUB_SEARCH_QUERY_MAX_LENGTH - nextCandidate.length - 1;
            queries.push(remaining > 0 && searchText
                ? `${nextCandidate} ${searchText.slice(0, remaining).trim()}`
                : nextCandidate);
        }
    }
    if (count > 0) {
        queries.push(`${current}${searchSuffix}`);
    }
    return queries;
}

/** First bounded GitHub issue search query for `input`, or `undefined` when unscoped. */
export function buildGithubIssueSearchQuery(input: GithubIssueSearchQueryInput): string | undefined {
    return buildGithubIssueSearchQueries(input)[0];
}

function issueTimestampMs(iso: string): number {
    const value = Date.parse(iso);
    return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

/** Deduplicates issues across chunked repository queries and orders them according to `sort`. */
export function mergeGithubIssueSummaries(
    lists: ReadonlyArray<readonly QaapGithubIssueSummary[]>,
    sort: QaapGithubIssueSort,
): QaapGithubIssueSummary[] {
    const merged = new Map<string, QaapGithubIssueSummary>();
    for (const list of lists) {
        for (const issue of list) {
            const key = `${issue.owner}/${issue.repo}#${issue.number}`.toLowerCase();
            if (!merged.has(key)) {
                merged.set(key, issue);
            }
        }
    }
    const items = Array.from(merged.values());
    items.sort((a, b) => {
        if (sort === 'comments') {
            const diff = b.comments - a.comments;
            if (diff !== 0) {
                return diff;
            }
        } else if (sort === 'newest') {
            const diff = issueTimestampMs(b.createdAt) - issueTimestampMs(a.createdAt);
            if (diff !== 0) {
                return diff;
            }
        } else if (sort === 'oldest') {
            const diff = issueTimestampMs(a.createdAt) - issueTimestampMs(b.createdAt);
            if (diff !== 0) {
                return diff;
            }
        }
        return issueTimestampMs(b.updatedAt) - issueTimestampMs(a.updatedAt);
    });
    return items;
}
