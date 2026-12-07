// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import {
    QAAP_GITHUB_API_PATH,
    type QaapGithubIssueDetailResponse,
    type QaapGithubIssueInvolvementFilter,
    type QaapGithubIssueSearchResponse,
    type QaapGithubIssueSort,
    type QaapGithubIssueStateFilter,
} from '@theia/qaap-adapters/lib/common/qaap-github-api-types';

export interface QaapWorkHubIssuesSearchParams {
    readonly state: QaapGithubIssueStateFilter;
    readonly involvement: QaapGithubIssueInvolvementFilter;
    readonly sort: QaapGithubIssueSort;
    readonly query?: string;
    readonly label?: string;
    readonly repositories?: readonly string[];
    readonly page?: number;
}

/** Browser HTTP client for the Work Hub Issues endpoints (`/qaap/api/github/issues`). */
export class QaapWorkHubIssuesClient {

    async searchIssues(params: QaapWorkHubIssuesSearchParams): Promise<QaapGithubIssueSearchResponse> {
        const search = new URLSearchParams();
        search.set('state', params.state);
        search.set('involvement', params.involvement);
        search.set('sort', params.sort);
        search.set('softAuth', '1');
        if (params.page && params.page > 1) {
            search.set('page', String(params.page));
        }
        if (params.query?.trim()) {
            search.set('q', params.query.trim());
        }
        if (params.label?.trim()) {
            search.set('label', params.label.trim());
        }
        if (params.repositories && params.repositories.length > 0) {
            search.set('repos', params.repositories.join(','));
        }
        const response = await fetch(`${QAAP_GITHUB_API_PATH}/issues?${search.toString()}`, {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' },
        });
        const payload = await this.readJson<Partial<QaapGithubIssueSearchResponse>>(response);
        if (response.status === 401) {
            return {
                issues: [],
                page: 1,
                hasMore: false,
                totalCount: 0,
                signedIn: false,
                error: payload?.error,
            };
        }
        if (response.status === 429) {
            return {
                issues: payload?.issues ?? [],
                page: payload?.page ?? params.page ?? 1,
                hasMore: false,
                totalCount: payload?.totalCount ?? 0,
                signedIn: true,
                rateLimited: true,
                error: payload?.error,
            };
        }
        if (!response.ok) {
            throw new Error(payload?.error || `Issues request failed (${response.status})`);
        }
        return {
            issues: Array.isArray(payload?.issues) ? payload.issues : [],
            page: typeof payload?.page === 'number' ? payload.page : (params.page ?? 1),
            hasMore: payload?.hasMore === true,
            totalCount: typeof payload?.totalCount === 'number' ? payload.totalCount : 0,
            signedIn: payload?.signedIn !== false,
            rateLimited: payload?.rateLimited === true,
            incompleteResults: payload?.incompleteResults === true,
            error: payload?.error,
        };
    }

    async getIssueDetail(owner: string, repo: string, number: number): Promise<QaapGithubIssueDetailResponse> {
        const search = new URLSearchParams({
            owner,
            repo,
            number: String(number),
        });
        const response = await fetch(`${QAAP_GITHUB_API_PATH}/issues/detail?${search.toString()}`, {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' },
        });
        const payload = await this.readJson<Partial<QaapGithubIssueDetailResponse> & { error?: string }>(response);
        if (!response.ok) {
            throw new Error(payload?.error || `Issue detail request failed (${response.status})`);
        }
        return {
            issue: payload?.issue,
            comments: Array.isArray(payload?.comments) ? payload.comments : [],
        };
    }

    protected async readJson<T>(response: Response): Promise<T | undefined> {
        try {
            return await response.json() as T;
        } catch {
            return undefined;
        }
    }
}
