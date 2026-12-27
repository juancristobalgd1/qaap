// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import {
    QaapAuthSessionUser,
    type QaapGithubIssueComment,
    type QaapGithubIssueSummary,
    type QaapGithubMergePullRequestResponse,
    type QaapGithubPullRequestCheck,
    type QaapGithubPullRequestFile,
    type QaapGithubPullRequestLabel,
    type QaapGithubPullRequestPerson,
    type QaapGithubPullRequestReview,
    type QaapGithubDiffLine,
    type QaapGithubPullRequestDiffFile,
    type QaapGithubPullRequestFilesResponse,
    QAAP_GITHUB_TIMELINE_TEXT_LIMIT,
    type QaapGithubPullRequestReviewVerdict,
    type QaapGithubPullRequestTimelineEvent,
    type QaapGithubPullRequestLine,
    type QaapGithubPullRequestSummary,
    type QaapGithubRepositorySummary,
} from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { isQaapHostedEnvironment } from '@theia/qaap-adapters/lib/common/qaap-hosted-runtime';
import { parseGithubRepositoryApiUrl } from '@theia/qaap-adapters/lib/common/qaap-github-pull-request-search';
import type { QaapGithubOAuthConfig } from './qaap-github-oauth-config';
import { githubRepositoryListCache } from './qaap-github-repository-list-cache';

interface GithubTokenResponse {
    access_token?: string;
    error?: string;
    error_description?: string;
}

interface GithubUserResponse {
    id?: unknown;
    login: string;
    name?: string | null;
    avatar_url?: string;
}

interface GithubRepoResponse {
    id: number;
    full_name: string;
    name: string;
    owner: { login: string };
    clone_url: string;
    html_url: string;
    default_branch: string;
    private: boolean;
    description?: string | null;
    updated_at: string;
    /** Merge settings; only reported to callers with push access. Absent means "unknown". */
    allow_merge_commit?: boolean;
    allow_squash_merge?: boolean;
    allow_rebase_merge?: boolean;
    /** What the caller may do; `pull` alone is also reported for any public repository. */
    permissions?: { admin?: boolean; maintain?: boolean; push?: boolean; triage?: boolean; pull?: boolean };
    visibility?: 'public' | 'private' | 'internal';
}

interface GithubCreateRepoResponse extends GithubRepoResponse {
}

interface GithubPullResponse {
    number: number;
    title: string;
    body?: string | null;
    html_url: string;
    updated_at: string;
    user?: { login?: string | null; avatar_url?: string | null } | null;
    labels?: Array<{ name?: string | null; color?: string | null }> | null;
    requested_reviewers?: Array<{ login?: string | null; avatar_url?: string | null }> | null;
    commits?: number;
    head: { ref: string; sha: string; repo?: { full_name?: string | null } | null };
    base: { ref: string };
    changed_files: number;
    additions: number;
    deletions: number;
    mergeable?: boolean | null;
    state: 'open' | 'closed';
    draft?: boolean;
    merged_at?: string | null;
    merge_commit_sha?: string | null;
}

interface GithubSearchIssueItem {
    number: number;
    title: string;
    body?: string | null;
    html_url: string;
    created_at?: string;
    updated_at: string;
    state: 'open' | 'closed';
    draft?: boolean;
    comments?: number;
    user?: { login?: string | null; avatar_url?: string | null } | null;
    labels?: Array<{ name?: string | null; color?: string | null }> | null;
    assignees?: Array<{ login?: string | null; avatar_url?: string | null }> | null;
    repository_url?: string;
    pull_request?: { merged_at?: string | null; html_url?: string } | null;
}

interface GithubSearchIssuesResponse {
    total_count?: number;
    incomplete_results?: boolean;
    items?: GithubSearchIssueItem[];
}

interface GithubOrgResponse {
    login?: string;
}

interface GithubPullFileResponse {
    filename: string;
    previous_filename?: string;
    status?: string;
    additions: number;
    deletions: number;
    patch?: string;
}

interface GithubMergePullResponse {
    merged?: boolean;
    message?: string;
    sha?: string;
}

/**
 * Per-request bound (headers + body) for every GitHub REST / OAuth call made by the backend.
 * Override with `QAAP_GITHUB_API_TIMEOUT_MS` (see packages/qaap-cloud-workspace/README.md).
 */
export function resolveGithubApiTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
    const configured = Number.parseInt(env.QAAP_GITHUB_API_TIMEOUT_MS?.trim() ?? '', 10);
    return Number.isInteger(configured) && configured > 0 ? configured : 30_000;
}

/**
 * Base URL of the GitHub REST API: always `https://api.github.com`, except in the local e2e mode
 * (skip-auth, `QAAP_CLOUD_MODE=local`, not production, not hosted), where `QAAP_GITHUB_API_BASE_URL`
 * (an `http(s)` URL, trailing slashes dropped) points every call at a local stub. A deployment can
 * never redirect the users' tokens elsewhere with it.
 */
export function resolveGithubApiBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
    const skipAuth = env.QAAP_SKIP_AUTH === 'true' || env.QAAP_SKIP_AUTH === '1';
    const localTestMode = skipAuth
        && env.QAAP_CLOUD_MODE?.trim().toLowerCase() === 'local'
        && env.NODE_ENV !== 'production'
        && !isQaapHostedEnvironment(env);
    const configured = env.QAAP_GITHUB_API_BASE_URL?.trim().replace(/\/+$/, '');
    if (localTestMode && configured && /^https?:\/\/[^\s]+$/i.test(configured)) {
        return configured;
    }
    return 'https://api.github.com';
}

/** Overall budget for the pull request listing; stays below the browser's 60 s request timeout. */
const GITHUB_PULL_REQUESTS_DEADLINE_MS = 45_000;
/** Repositories scanned concurrently by the pull request listing. */
const GITHUB_PULL_REQUESTS_CONCURRENCY = 4;

/** Statuses whose `Response` must be constructed without a body. */
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/** A refused or missing resource means the cached repository listing of that token may be out of date. */
function dropRepositoryListOnRefusal(status: number, init: RequestInit): void {
    if (status === 401 || status === 403 || status === 404) {
        const token = (init.headers as Record<string, string> | undefined)?.Authorization?.replace(/^Bearer /, '');
        if (token) {
            githubRepositoryListCache.drop(resolveGithubApiBaseUrl(), token);
        }
    }
}

/**
 * GitHub request with one deadline covering the headers AND the body: the body is buffered before
 * the timer is cleared, so a connection that stalls mid-body cannot hang the caller. Exported for tests.
 */
export async function fetchGithubRepositoryRequest(
    input: RequestInfo | URL,
    init: RequestInit,
    timeoutMs = resolveGithubApiTimeoutMs(),
): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(input, { ...init, signal: controller.signal });
        dropRepositoryListOnRefusal(response.status, init);
        const body = NULL_BODY_STATUSES.has(response.status) ? undefined : await response.arrayBuffer();
        return new Response(body, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
        });
    } catch (err) {
        if (controller.signal.aborted) {
            throw new Error(`GitHub repository request timed out after ${Math.ceil(timeoutMs / 1000)} seconds`);
        }
        throw err;
    } finally {
        clearTimeout(timeout);
    }
}

export async function exchangeGithubCode(
    config: QaapGithubOAuthConfig,
    code: string
): Promise<string> {
    const body = new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        redirect_uri: config.callbackUrl,
    });
    const response = await fetchGithubRepositoryRequest('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
    });
    // GitHub answers errors (5xx, rate limits, maintenance) with HTML; parsing that as JSON used to
    // surface an opaque "Unexpected token <" instead of an OAuth error.
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.toLowerCase().includes('json')) {
        throw new Error(`GitHub token exchange failed (HTTP ${response.status}${contentType ? `, ${contentType.split(';', 1)[0]}` : ''}).`);
    }
    const data = await response.json().catch(() => undefined) as GithubTokenResponse | undefined;
    if (!data) {
        throw new Error(`GitHub token exchange failed (HTTP ${response.status}, invalid JSON).`);
    }
    if (!response.ok || !data.access_token) {
        throw new Error(data.error_description || data.error || `GitHub token exchange failed (HTTP ${response.status}).`);
    }
    return data.access_token;
}

export async function fetchGithubUser(accessToken: string): Promise<QaapAuthSessionUser> {
    const response = await fetchGithubRepositoryRequest(`${resolveGithubApiBaseUrl()}/user`, {
        headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${accessToken}`,
            'User-Agent': 'Qaap-Theia',
        },
    });
    if (!response.ok) {
        throw new Error(`GitHub user API failed (${response.status})`);
    }
    const user = await response.json() as GithubUserResponse;
    // The numeric id is the only identity that survives a rename. An absent or malformed one is dropped, not
    // guessed: consumers treat a missing id as "sign in again" (QaapAuthSessionUser.stableGithubId).
    const githubId = QaapAuthSessionUser.isValidGithubId(user.id) ? user.id : undefined;
    return {
        provider: 'github',
        login: user.login,
        name: user.name?.trim() || user.login,
        avatarUrl: user.avatar_url,
        ...(githubId !== undefined ? { githubId } : {}),
    };
}

/** Pages of `GET /user/repos` requested at the same time, once the first one told how many there are. */
const GITHUB_REPOSITORIES_PAGE_CONCURRENCY = 3;
const GITHUB_REPOSITORIES_PER_PAGE = 100;

interface GithubRepositoryPage {
    readonly repositories: QaapGithubRepositorySummary[];
    /** `rel="last"` page of the `Link` header, when there are more pages. */
    readonly lastPage?: number;
    /** False when nothing follows: a short page, or a `Link` header without `rel="next"`. */
    readonly more: boolean;
}

async function fetchGithubRepositoryPage(accessToken: string, page: number): Promise<GithubRepositoryPage> {
    const url = new URL(`${resolveGithubApiBaseUrl()}/user/repos`);
    url.searchParams.set('per_page', String(GITHUB_REPOSITORIES_PER_PAGE));
    url.searchParams.set('page', String(page));
    url.searchParams.set('sort', 'updated');
    url.searchParams.set('direction', 'desc');
    const response = await fetchGithubRepositoryRequest(url.toString(), { headers: githubHeaders(accessToken) });
    if (!response.ok) {
        const error = new Error(`GitHub repositories API failed (${response.status})`) as Error & { status?: number };
        error.status = response.status;
        throw error;
    }
    const batch = await response.json() as GithubRepoResponse[];
    const link = response.headers.get('link');
    const last = link?.match(/[?&]page=(\d+)[^<>]*>;\s*rel="last"/)?.[1];
    return {
        repositories: batch.map(githubRepoToSummary),
        lastPage: last ? Number(last) : undefined,
        more: batch.length === GITHUB_REPOSITORIES_PER_PAGE && (!link || link.includes('rel="next"')),
    };
}

/** Every repository the token's user owns, collaborates on or reaches through an organization. Not cached. */
export async function fetchGithubRepositories(accessToken: string): Promise<QaapGithubRepositorySummary[]> {
    const first = await fetchGithubRepositoryPage(accessToken, 1);
    const pages = [first];
    const lastPage = first.lastPage ?? 1;
    let next = 2;
    let failed = false;
    const worker = async (): Promise<void> => {
        while (!failed && next <= lastPage) {
            const page = next++;
            try {
                pages[page - 1] = await fetchGithubRepositoryPage(accessToken, page);
            } catch (err) {
                failed = true;
                throw err;
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(GITHUB_REPOSITORIES_PAGE_CONCURRENCY, lastPage - 1) }, worker));
    // Without a `Link` header, or when the list grew while it was read, go on one page at a time.
    while (pages[pages.length - 1].more) {
        pages.push(await fetchGithubRepositoryPage(accessToken, pages.length + 1));
    }
    return pages.flatMap(page => page.repositories);
}

/** {@link fetchGithubRepositories} through the short per-token cache. */
export function listGithubRepositories(accessToken: string): Promise<QaapGithubRepositorySummary[]> {
    return githubRepositoryListCache.get(resolveGithubApiBaseUrl(), accessToken, () => fetchGithubRepositories(accessToken));
}

/**
 * The repository `owner/name`, only if it belongs to what {@link fetchGithubRepositories} would list for this
 * token; `undefined` otherwise. `GET /repos` also answers for any public repository, so it is trusted alone only
 * when the answer proves a relation: a private repository, or more than read permission. Everything else is
 * decided by the listing, as before.
 */
export async function fetchAccessibleGithubRepository(
    accessToken: string,
    owner: string,
    name: string,
): Promise<QaapGithubRepositorySummary | undefined> {
    const requested = `${owner}/${name}`.toLowerCase();
    const listed = async () => (await listGithubRepositories(accessToken))
        .find(repo => `${repo.owner}/${repo.name}`.toLowerCase() === requested);
    // `.` and `..` would be resolved by the URL into another API path.
    if ([owner, name].some(segment => segment === '.' || segment === '..')) {
        return undefined;
    }
    const response = await fetchGithubRepositoryRequest(
        `${resolveGithubApiBaseUrl()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
        { headers: githubHeaders(accessToken) },
    );
    if (response.status === 404) {
        return undefined;
    }
    // For example an organization enforcing SAML single sign-on, whose repositories the listing leaves out.
    if (response.status === 451 || (response.status === 403 && !isGithubRateLimitResponse(response))) {
        return listed();
    }
    if (!response.ok) {
        throw Object.assign(new Error(`GitHub repository API failed (${response.status})`), { status: response.status });
    }
    const repo = await response.json() as GithubRepoResponse;
    // A renamed or transferred repository redirects: the listing no longer has the old name either.
    if (repo.full_name?.toLowerCase() !== requested) {
        return undefined;
    }
    const permissions = repo.permissions;
    // `internal` repositories are readable across a whole enterprise without being listed.
    const related = (repo.private === true && repo.visibility !== 'internal')
        || !!(permissions?.admin || permissions?.maintain || permissions?.push || permissions?.triage);
    return related ? githubRepoToSummary(repo) : listed();
}

export async function fetchGithubRepository(accessToken: string | undefined, owner: string, name: string): Promise<QaapGithubRepositorySummary> {
    const response = await fetchGithubRepositoryRequest(
        `${resolveGithubApiBaseUrl()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
        { headers: githubHeaders(accessToken) },
    );
    if (!response.ok) {
        // `status` lets callers tell an expired sign-in (401) from a missing repository or outage.
        throw Object.assign(new Error(`GitHub repository API failed (${response.status})`), { status: response.status });
    }
    return githubRepoToSummary(await response.json() as GithubRepoResponse);
}

export async function createGithubRepository(
    accessToken: string,
    input: { name: string; private?: boolean; description?: string }
): Promise<QaapGithubRepositorySummary> {
    const response = await fetchGithubRepositoryRequest(`${resolveGithubApiBaseUrl()}/user/repos`, {
        method: 'POST',
        headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'User-Agent': 'Qaap-Theia',
        },
        body: JSON.stringify({
            name: input.name,
            private: input.private ?? true,
            description: input.description || undefined,
            auto_init: true,
        }),
    });
    const data = await response.json() as GithubCreateRepoResponse & { message?: string };
    if (!response.ok) {
        throw new Error(data.message || `GitHub create repository API failed (${response.status})`);
    }
    return githubRepoToSummary(data);
}

export async function fetchGithubPullRequests(
    accessToken: string,
    repositories: QaapGithubRepositorySummary[],
    deadlineMs = GITHUB_PULL_REQUESTS_DEADLINE_MS,
): Promise<QaapGithubPullRequestSummary[]> {
    const reposToScan = repositories.slice(0, 30);
    const maxTotal = Math.min(24, Math.max(8, repositories.length * 2));
    const deadline = Date.now() + deadlineMs;
    // Results stay in repository order even though repositories are scanned concurrently.
    const perRepository: QaapGithubPullRequestSummary[][] = [];
    let collected = 0;
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
        while (nextIndex < reposToScan.length && collected < maxTotal && deadline > Date.now()) {
            const index = nextIndex++;
            // One slow or failing repository must not fail the whole listing.
            const pulls = await fetchRepositoryPullRequests(accessToken, reposToScan[index], deadline).catch(() => []);
            perRepository[index] = pulls;
            collected += pulls.length;
        }
    };
    await Promise.all(Array.from({ length: Math.min(GITHUB_PULL_REQUESTS_CONCURRENCY, reposToScan.length) }, worker));
    return perRepository.flat().slice(0, maxTotal);
}

/** Time left before `deadline`, capped at the per-request GitHub timeout. */
function githubRequestBudgetMs(deadline: number): number {
    return Math.min(resolveGithubApiTimeoutMs(), deadline - Date.now());
}

async function fetchRepositoryPullRequests(
    accessToken: string,
    repo: QaapGithubRepositorySummary,
    deadline: number,
): Promise<QaapGithubPullRequestSummary[]> {
    const budget = githubRequestBudgetMs(deadline);
    if (budget <= 0) {
        return [];
    }
    const url = new URL(`${resolveGithubApiBaseUrl()}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/pulls`);
    url.searchParams.set('state', 'open');
    url.searchParams.set('per_page', '3');
    const response = await fetchGithubRepositoryRequest(url.toString(), {
        headers: githubHeaders(accessToken),
    }, budget);
    if (!response.ok) {
        return [];
    }
    const batch = await response.json() as GithubPullResponse[];
    return Promise.all(batch.map(async pull => {
        const filesBudget = githubRequestBudgetMs(deadline);
        const filesPreview = filesBudget > 0
            ? await fetchGithubPullRequestFiles(accessToken, repo.owner, repo.name, pull.number, filesBudget)
            : [];
        return {
            owner: repo.owner,
            repo: repo.name,
            number: pull.number,
            title: pull.title,
            description: pull.body ?? undefined,
            branch: pull.head.ref,
            base: pull.base.ref,
            author: pull.user?.login || 'unknown',
            files: pull.changed_files,
            adds: pull.additions,
            dels: pull.deletions,
            tests: 'unknown' as const,
            state: pull.merged_at ? 'merged' as const : pull.state,
            draft: pull.draft === true,
            htmlUrl: pull.html_url,
            mergeable: pull.mergeable ?? undefined,
            filesPreview,
            updatedAt: pull.updated_at,
        };
    }));
}

/** Error carrying the GitHub HTTP status and whether it was a (primary or secondary) rate limit. */
export class GithubApiError extends Error {
    constructor(message: string, readonly status: number, readonly rateLimited = false) {
        super(message);
    }
}

function isGithubRateLimitResponse(response: Response): boolean {
    if (response.status === 429) {
        return true;
    }
    return response.status === 403
        && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after'));
}

/** GitHub search never serves more than the first 1000 results of a query. */
export const GITHUB_SEARCH_RESULT_CAP = 1000;

export interface GithubPullRequestSearchPage {
    pullRequests: QaapGithubPullRequestSummary[];
    /** GitHub `total_count`, capped at what search can actually page through. */
    totalCount: number;
    incompleteResults: boolean;
}

/**
 * One page of `GET /search/issues` for a pull-request query, sorted by last update. Items are mapped
 * to partial summaries (search omits branches, diff stats and files). Pages beyond the 1000-result
 * cap come back empty instead of failing.
 */
export async function searchGithubPullRequests(
    accessToken: string,
    query: string,
    page: number,
    perPage: number,
    timeoutMs = resolveGithubApiTimeoutMs(),
): Promise<GithubPullRequestSearchPage> {
    const url = new URL(`${resolveGithubApiBaseUrl()}/search/issues`);
    url.searchParams.set('q', query);
    url.searchParams.set('sort', 'updated');
    url.searchParams.set('order', 'desc');
    url.searchParams.set('per_page', String(perPage));
    url.searchParams.set('page', String(page));
    const response = await fetchGithubRepositoryRequest(url.toString(), { headers: githubHeaders(accessToken) }, timeoutMs);
    if (response.status === 422) {
        // Past the 1000-result window (or a query GitHub refuses): nothing more to show.
        return { pullRequests: [], totalCount: 0, incompleteResults: false };
    }
    if (!response.ok) {
        const rateLimited = isGithubRateLimitResponse(response);
        throw new GithubApiError(
            rateLimited ? 'GitHub search rate limit reached' : `GitHub search API failed (${response.status})`,
            response.status,
            rateLimited,
        );
    }
    const body = await response.json() as GithubSearchIssuesResponse;
    const pullRequests: QaapGithubPullRequestSummary[] = [];
    for (const item of body.items ?? []) {
        const repository = parseGithubRepositoryApiUrl(item.repository_url);
        if (!repository || !item.pull_request) {
            continue;
        }
        pullRequests.push({
            owner: repository.owner,
            repo: repository.repo,
            number: item.number,
            title: item.title,
            description: item.body ?? undefined,
            branch: '',
            base: '',
            author: item.user?.login || 'unknown',
            files: 0,
            adds: 0,
            dels: 0,
            tests: 'unknown',
            state: item.pull_request.merged_at ? 'merged' : item.state,
            draft: item.draft === true,
            htmlUrl: item.pull_request.html_url || item.html_url,
            filesPreview: [],
            updatedAt: item.updated_at,
            partial: true,
        });
    }
    return {
        pullRequests,
        totalCount: Math.min(GITHUB_SEARCH_RESULT_CAP, Math.max(0, body.total_count ?? 0)),
        incompleteResults: body.incomplete_results === true,
    };
}

export interface GithubIssueSearchPage {
    issues: QaapGithubIssueSummary[];
    totalCount: number;
    incompleteResults: boolean;
}

export interface GithubIssueSearchOptions {
    readonly query: string;
    readonly sort: 'updated' | 'created' | 'comments';
    readonly order: 'asc' | 'desc';
    readonly page: number;
    readonly perPage: number;
    readonly timeoutMs?: number;
}

function mapGithubIssueLabels(raw: GithubSearchIssueItem['labels']): QaapGithubPullRequestLabel[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const labels: QaapGithubPullRequestLabel[] = [];
    for (const entry of raw) {
        const name = entry?.name?.trim();
        if (!name) {
            continue;
        }
        const color = entry.color?.trim().replace(/^#/, '');
        labels.push({
            name,
            color: color && /^[0-9a-fA-F]{6}$/.test(color) ? color : undefined,
        });
    }
    return labels;
}

function mapGithubIssuePeople(raw: GithubSearchIssueItem['assignees']): QaapGithubPullRequestPerson[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const people: QaapGithubPullRequestPerson[] = [];
    for (const entry of raw) {
        const login = entry?.login?.trim();
        if (!login) {
            continue;
        }
        people.push({
            login,
            avatarUrl: entry.avatar_url?.trim() || undefined,
        });
    }
    return people;
}

function mapGithubIssueSummary(owner: string, repo: string, item: GithubSearchIssueItem): QaapGithubIssueSummary {
    return {
        owner,
        repo,
        number: item.number,
        title: item.title,
        body: item.body ?? undefined,
        state: item.state === 'closed' ? 'closed' : 'open',
        author: item.user?.login?.trim() || 'unknown',
        authorAvatarUrl: item.user?.avatar_url?.trim() || undefined,
        labels: mapGithubIssueLabels(item.labels),
        assignees: mapGithubIssuePeople(item.assignees),
        comments: typeof item.comments === 'number' && Number.isFinite(item.comments) ? Math.max(0, item.comments) : 0,
        htmlUrl: item.html_url,
        createdAt: item.created_at || item.updated_at,
        updatedAt: item.updated_at,
    };
}

/**
 * One page of `GET /search/issues` for non-PR GitHub issues. Pages beyond the 1000-result cap
 * (422) return empty instead of failing.
 */
export async function searchGithubIssues(
    accessToken: string,
    options: GithubIssueSearchOptions,
): Promise<GithubIssueSearchPage> {
    const url = new URL(`${resolveGithubApiBaseUrl()}/search/issues`);
    url.searchParams.set('q', options.query);
    url.searchParams.set('sort', options.sort);
    url.searchParams.set('order', options.order);
    url.searchParams.set('per_page', String(options.perPage));
    url.searchParams.set('page', String(options.page));
    const response = await fetchGithubRepositoryRequest(
        url.toString(),
        { headers: githubHeaders(accessToken) },
        options.timeoutMs ?? resolveGithubApiTimeoutMs(),
    );
    if (response.status === 422) {
        return { issues: [], totalCount: 0, incompleteResults: false };
    }
    if (!response.ok) {
        const rateLimited = isGithubRateLimitResponse(response);
        throw new GithubApiError(
            rateLimited ? 'GitHub search rate limit reached' : `GitHub issue search API failed (${response.status})`,
            response.status,
            rateLimited,
        );
    }
    const body = await response.json() as GithubSearchIssuesResponse;
    const issues: QaapGithubIssueSummary[] = [];
    for (const item of body.items ?? []) {
        const repository = parseGithubRepositoryApiUrl(item.repository_url);
        if (!repository || item.pull_request) {
            continue;
        }
        issues.push(mapGithubIssueSummary(repository.owner, repository.repo, item));
    }
    return {
        issues,
        totalCount: Math.min(GITHUB_SEARCH_RESULT_CAP, Math.max(0, body.total_count ?? 0)),
        incompleteResults: body.incomplete_results === true,
    };
}

/** Full issue detail and comments (`GET /repos/{owner}/{repo}/issues/{number}` + `/comments`). */
export async function fetchGithubIssueDetail(
    accessToken: string,
    owner: string,
    repo: string,
    number: number,
    timeoutMs = resolveGithubApiTimeoutMs(),
): Promise<{ issue: QaapGithubIssueSummary; comments: QaapGithubIssueComment[] }> {
    const baseUrl = `${resolveGithubApiBaseUrl()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}`;
    const [issueResponse, commentsResponse] = await Promise.all([
        fetchGithubRepositoryRequest(baseUrl, { headers: githubHeaders(accessToken) }, timeoutMs),
        fetchGithubRepositoryRequest(`${baseUrl}/comments?per_page=100`, { headers: githubHeaders(accessToken) }, timeoutMs)
            .catch(() => undefined),
    ]);
    if (!issueResponse.ok) {
        throw new GithubApiError(
            `GitHub issue API failed (${issueResponse.status})`,
            issueResponse.status,
            isGithubRateLimitResponse(issueResponse),
        );
    }
    const rawIssue = await issueResponse.json() as GithubSearchIssueItem;
    if (rawIssue.pull_request) {
        throw new GithubApiError('Item is a pull request, not an issue', 404, false);
    }
    let comments: QaapGithubIssueComment[] = [];
    if (commentsResponse?.ok) {
        const rawComments = await commentsResponse.json() as Array<{
            id?: number;
            body?: string | null;
            html_url?: string;
            created_at?: string;
            updated_at?: string;
            user?: { login?: string | null; avatar_url?: string | null } | null;
        }>;
        if (Array.isArray(rawComments)) {
            comments = rawComments.map(entry => ({
                id: Number(entry.id ?? 0),
                author: entry.user?.login?.trim() || 'unknown',
                authorAvatarUrl: entry.user?.avatar_url?.trim() || undefined,
                body: String(entry.body ?? ''),
                createdAt: String(entry.created_at ?? ''),
                updatedAt: String(entry.updated_at ?? entry.created_at ?? ''),
                htmlUrl: entry.html_url || undefined,
            }));
        }
    }
    return {
        issue: mapGithubIssueSummary(owner, repo, rawIssue),
        comments,
    };
}

/** Logins of the organizations the user belongs to (public memberships unless `read:org` was granted). */
export async function fetchGithubUserOrganizations(accessToken: string, timeoutMs = resolveGithubApiTimeoutMs()): Promise<string[]> {
    const response = await fetchGithubRepositoryRequest(`${resolveGithubApiBaseUrl()}/user/orgs?per_page=100`, {
        headers: githubHeaders(accessToken),
    }, timeoutMs);
    if (!response.ok) {
        throw new GithubApiError(`GitHub organizations API failed (${response.status})`, response.status, isGithubRateLimitResponse(response));
    }
    const orgs = await response.json() as GithubOrgResponse[];
    return Array.isArray(orgs) ? orgs.map(org => org.login ?? '').filter(Boolean) : [];
}

/** Full summary (branches, diff stats, mergeability, files preview) for one pull request. */
export async function fetchGithubPullRequestDetail(
    accessToken: string,
    owner: string,
    repo: string,
    number: number,
): Promise<QaapGithubPullRequestSummary> {
    const response = await fetchGithubRepositoryRequest(
        `${resolveGithubApiBaseUrl()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}`,
        { headers: githubHeaders(accessToken) },
    );
    if (!response.ok) {
        throw new GithubApiError(`GitHub pull request API failed (${response.status})`, response.status, isGithubRateLimitResponse(response));
    }
    const pull = await response.json() as GithubPullResponse;
    // Files, checks, reviews and the timeline in parallel; the extras are best-effort and never fail the detail.
    const [filesPreview, checks, reviews, timeline] = await Promise.all([
        fetchGithubPullRequestFiles(accessToken, owner, repo, number),
        fetchGithubPullRequestChecks(accessToken, owner, repo, pull.head.sha).catch(() => undefined),
        fetchGithubPullRequestReviews(accessToken, owner, repo, number).catch(error => warnGithubDetailExtraFailed('reviews', error)),
        fetchGithubPullRequestTimeline(accessToken, owner, repo, number).catch(error => warnGithubDetailExtraFailed('timeline', error)),
    ]);
    return {
        ...githubPullToSummary(owner, repo, pull, filesPreview),
        authorAvatarUrl: pull.user?.avatar_url ?? undefined,
        labels: (pull.labels ?? []).filter(label => !!label?.name).map(label => ({ name: label.name!, color: label.color ?? undefined })),
        requestedReviewers: (pull.requested_reviewers ?? []).filter(user => !!user?.login)
            .map(user => ({ login: user.login!, avatarUrl: user.avatar_url ?? undefined })),
        commits: typeof pull.commits === 'number' ? pull.commits : undefined,
        checks,
        // The list mappers cannot see the checks, so the roll-up is derived here, from the check runs and statuses.
        tests: githubPullRequestTestsFromChecks(checks),
        reviews,
        timeline,
    };
}

/** Pull requests of `GET /repos/{owner}/{repo}/pulls?head=…` as far as the branch lookup reads them. */
export interface GithubPullRequestHeadCandidate {
    readonly merged_at?: string | null;
    readonly head?: { readonly sha?: string };
    readonly base?: { readonly ref?: string };
    readonly number: number;
    readonly state?: string;
}

/** The pull request a branch lookup answers with: an open one first, else the most recently updated (GitHub's order). */
export function pickGithubPullRequestNumberForBranch(pulls: readonly GithubPullRequestHeadCandidate[]): number | undefined {
    const open = pulls.find(pull => pull.state === 'open');
    return (open ?? pulls[0])?.number;
}

/** Number of the pull request whose head is `branch` in `owner/repo` (open, closed or merged), if any. */
export async function fetchGithubPullRequestNumberForBranch(accessToken: string, owner: string, repo: string, branch: string): Promise<number | undefined> {
    return pickGithubPullRequestNumberForBranch(await fetchGithubPullRequestsForHead(accessToken, owner, repo, branch, 'all'));
}

/** Pull requests whose head is `branch` in `owner/repo`, most recently updated first (`state`: GitHub's filter). */
export async function fetchGithubPullRequestsForHead(
    accessToken: string,
    owner: string,
    repo: string,
    branch: string,
    state: 'open' | 'all',
): Promise<GithubPullRequestHeadCandidate[]> {
    const url = new URL(`${resolveGithubApiBaseUrl()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`);
    url.searchParams.set('head', `${owner}:${branch}`);
    url.searchParams.set('state', state);
    url.searchParams.set('sort', 'updated');
    url.searchParams.set('direction', 'desc');
    url.searchParams.set('per_page', '10');
    const pulls = await githubGetJson<GithubPullRequestHeadCandidate[]>(accessToken, url.toString());
    return Array.isArray(pulls) ? pulls : [];
}

/** The open pull request among `pulls`, never a closed or merged one. */
export function pickGithubOpenPullRequestNumber(pulls: readonly GithubPullRequestHeadCandidate[]): number | undefined {
    return pulls.find(pull => pull.state === 'open')?.number;
}

/** One row of a repository's pull request list: just enough to reference it (`#687 title`). */
export interface QaapGithubRepositoryPullRequestRef {
    readonly number: number;
    readonly title: string;
    readonly state: 'open' | 'closed' | 'merged';
}

/**
 * The most recently updated pull requests of one repository, any state (`GET /repos/{owner}/{repo}/pulls?state=all`),
 * scoped to that repository before pagination, unlike the account-wide search.
 */
export async function fetchGithubRepositoryPullRequestRefs(
    accessToken: string,
    owner: string,
    repo: string,
    perPage = 30,
): Promise<QaapGithubRepositoryPullRequestRef[]> {
    const url = new URL(`${resolveGithubApiBaseUrl()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`);
    url.searchParams.set('state', 'all');
    url.searchParams.set('sort', 'updated');
    url.searchParams.set('direction', 'desc');
    url.searchParams.set('per_page', String(Math.max(1, Math.min(100, perPage))));
    const pulls = await githubGetJson<Array<Pick<GithubPullResponse, 'number' | 'title' | 'state' | 'merged_at'>>>(accessToken, url.toString());
    return (Array.isArray(pulls) ? pulls : []).map(pull => ({
        number: pull.number,
        title: pull.title,
        state: pull.merged_at ? 'merged' : pull.state,
    }));
}

/**
 * A best-effort part of the pull request detail (checks, reviews, timeline) failed: the detail still loads without it,
 * so say why in the backend log (the HTTP status, never the token). A 403 here is a token without that permission.
 */
function warnGithubDetailExtraFailed(what: string, error: unknown): undefined {
    const status = error instanceof GithubApiError ? `HTTP ${error.status}` : 'request failed';
    console.warn(`[qaap-github] pull request ${what} unavailable (${status}); the detail shows none.`);
    return undefined;
}

async function githubGetJson<T>(accessToken: string, url: string): Promise<T> {
    const response = await fetchGithubRepositoryRequest(url, { headers: githubHeaders(accessToken) });
    if (!response.ok) {
        throw new GithubApiError(`GitHub API failed (${response.status})`, response.status, isGithubRateLimitResponse(response));
    }
    return await response.json() as T;
}

/**
 * The workflow run and the job of a GitHub Actions check run, from its URL
 * (`https://github.com/{owner}/{repo}/actions/runs/{run}/job/{job}`). For GitHub Actions the check run id equals the job id,
 * but the URL is still parsed as the fallback-safe source of both ids, so callers never assume the equality.
 */
export function githubActionsRunAndJobIds(url: string | null | undefined): { workflowRunId?: number; jobId?: number } {
    const match = url?.match(/\/actions\/runs\/(\d+)\/job\/(\d+)/);
    if (!match) {
        return {};
    }
    const workflowRunId = Number(match[1]);
    const jobId = Number(match[2]);
    return workflowRunId > 0 && jobId > 0 ? { workflowRunId, jobId } : {};
}

/** Check runs (GitHub Actions and apps) plus legacy commit statuses on the head commit, deduplicated by name. */
export async function fetchGithubPullRequestChecks(accessToken: string, owner: string, repo: string, sha: string): Promise<QaapGithubPullRequestCheck[]> {
    const base = `${resolveGithubApiBaseUrl()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}`;
    const [runs, statuses] = await Promise.all([
        githubGetJson<{ check_runs?: Array<{
            id?: number; name?: string; status?: string; conclusion?: string | null; html_url?: string | null; details_url?: string | null;
            app?: { slug?: string | null } | null;
            output?: { title?: string | null; summary?: string | null; annotations_count?: number | null } | null;
        }> }>(
            accessToken, `${base}/check-runs?per_page=100`).catch(error => {
            warnGithubDetailExtraFailed('check runs', error);
            return { check_runs: [] };
        }),
        githubGetJson<{ statuses?: Array<{ context?: string; state?: string; target_url?: string | null; description?: string | null }> }>(
            accessToken, `${base}/status?per_page=100`).catch(error => {
            warnGithubDetailExtraFailed('commit statuses', error);
            return { statuses: [] };
        }),
    ]);
    const checks = new Map<string, QaapGithubPullRequestCheck>();
    for (const run of runs.check_runs ?? []) {
        if (!run.name || checks.has(run.name)) {
            continue;
        }
        const status = run.status === 'completed' || run.status === 'in_progress' ? run.status : 'queued';
        checks.set(run.name, {
            name: run.name,
            status,
            conclusion: status === 'completed' ? (run.conclusion ?? 'neutral') as QaapGithubPullRequestCheck['conclusion'] : undefined,
            url: run.html_url ?? run.details_url ?? undefined,
            ...(typeof run.id === 'number' && run.id > 0 ? { id: run.id } : {}),
            ...githubActionsRunAndJobIds(run.html_url ?? run.details_url),
            ...(run.app?.slug ? { appSlug: run.app.slug } : {}),
            ...(run.output?.title ? { outputTitle: run.output.title } : {}),
            ...(run.output?.summary ? { outputSummary: run.output.summary } : {}),
            ...(typeof run.output?.annotations_count === 'number' ? { annotationsCount: run.output.annotations_count } : {}),
        });
    }
    for (const entry of statuses.statuses ?? []) {
        if (!entry.context || checks.has(entry.context)) {
            continue;
        }
        const pending = entry.state === 'pending';
        checks.set(entry.context, {
            name: entry.context,
            status: pending ? 'in_progress' : 'completed',
            conclusion: pending ? undefined : entry.state === 'success' ? 'success' : 'failure',
            url: entry.target_url ?? undefined,
            ...(entry.description ? { outputSummary: entry.description } : {}),
        });
    }
    return [...checks.values()];
}

/**
 * The `tests` state of a pull request from the checks of its head commit, the same roll-up the detail's checks summary
 * shows: a check still running makes it `pending`, else any failing conclusion makes it `failing`, else `passing`.
 * No checks at all stays `unknown` ("No CI checks reported").
 */
export function githubPullRequestTestsFromChecks(checks: readonly QaapGithubPullRequestCheck[] | undefined): QaapGithubPullRequestSummary['tests'] {
    if (!checks || checks.length === 0) {
        return 'unknown';
    }
    if (checks.some(check => check.status !== 'completed')) {
        return 'pending';
    }
    const failed = checks.some(check => check.conclusion === 'failure' || check.conclusion === 'timed_out'
        || check.conclusion === 'cancelled' || check.conclusion === 'action_required');
    return failed ? 'failing' : 'passing';
}

const GITHUB_REVIEW_STATES: Record<string, QaapGithubPullRequestReview['state']> = {
    APPROVED: 'approved', CHANGES_REQUESTED: 'changes_requested', COMMENTED: 'commented', DISMISSED: 'dismissed', PENDING: 'pending',
};

/** Latest meaningful review per reviewer (a later comment-only review does not hide an approval). */
export async function fetchGithubPullRequestReviews(accessToken: string, owner: string, repo: string, number: number): Promise<QaapGithubPullRequestReview[]> {
    const reviews = await githubGetJson<Array<{ user?: { login?: string | null; avatar_url?: string | null } | null; state?: string }>>(
        accessToken, `${resolveGithubApiBaseUrl()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}/reviews?per_page=100`);
    const latest = new Map<string, QaapGithubPullRequestReview>();
    for (const review of reviews) {
        const login = review.user?.login;
        const state = GITHUB_REVIEW_STATES[review.state ?? ''];
        if (!login || !state || state === 'pending') {
            continue;
        }
        const previous = latest.get(login);
        if (state === 'commented' && previous && previous.state !== 'commented') {
            continue;
        }
        latest.set(login, { login, avatarUrl: review.user?.avatar_url ?? undefined, state });
    }
    return [...latest.values()];
}

/** The issue timeline (its newest events), mapped to a compact shape; unknown event types become `other`. */
export async function fetchGithubPullRequestTimeline(accessToken: string, owner: string, repo: string, number: number): Promise<QaapGithubPullRequestTimelineEvent[]> {
    type RawEvent = {
        event?: string; created_at?: string; submitted_at?: string; body?: string | null; state?: string; html_url?: string | null;
        actor?: { login?: string | null; avatar_url?: string | null } | null;
        user?: { login?: string | null; avatar_url?: string | null } | null;
        author?: { name?: string | null; date?: string | null } | null;
        committer?: { date?: string | null } | null;
        message?: string; label?: { name?: string | null } | null; rename?: { to?: string | null } | null;
    };
    // Oldest first on GitHub's side: the first page alone would never show what is new in a long pull request.
    const events = await githubGetNewestPages<RawEvent>(accessToken, `${githubRepoPath(owner, repo)}/issues/${number}/timeline`, 'read pull request timeline');
    const known = new Set(['commented', 'committed', 'reviewed', 'labeled', 'unlabeled', 'merged', 'closed', 'reopened',
        'review_requested', 'ready_for_review', 'convert_to_draft', 'head_ref_force_pushed', 'renamed']);
    const result: QaapGithubPullRequestTimelineEvent[] = [];
    for (const event of events) {
        const kind = (known.has(event.event ?? '') ? event.event : 'other') as QaapGithubPullRequestTimelineEvent['kind'];
        if (kind === 'other') {
            continue;
        }
        const person = event.actor ?? event.user ?? undefined;
        const text = kind === 'committed' ? event.message?.split('\n')[0]
            : kind === 'labeled' || kind === 'unlabeled' ? event.label?.name ?? undefined
            : kind === 'renamed' ? event.rename?.to ?? undefined
            : event.body ?? undefined;
        result.push({
            kind,
            actor: person?.login ?? (kind === 'committed' ? event.author?.name ?? undefined : undefined),
            actorAvatarUrl: person?.avatar_url ?? undefined,
            createdAt: event.created_at ?? event.submitted_at ?? event.author?.date ?? event.committer?.date ?? undefined,
            text: text?.trim() ? text.trim().slice(0, QAAP_GITHUB_TIMELINE_TEXT_LIMIT) : undefined,
            ...(text && text.trim().length > QAAP_GITHUB_TIMELINE_TEXT_LIMIT ? { textTruncated: true } : {}),
            reviewState: kind === 'reviewed' ? GITHUB_REVIEW_STATES[(event.state ?? '').toUpperCase()] : undefined,
            url: event.html_url ?? undefined,
        });
    }
    return result;
}

function githubPullToSummary(
    owner: string,
    repo: string,
    pull: GithubPullResponse,
    filesPreview: QaapGithubPullRequestFile[],
): QaapGithubPullRequestSummary {
    return {
        owner,
        repo,
        number: pull.number,
        title: pull.title,
        description: pull.body ?? undefined,
        branch: pull.head.ref,
        base: pull.base.ref,
        author: pull.user?.login || 'unknown',
        files: pull.changed_files ?? 0,
        adds: pull.additions ?? 0,
        dels: pull.deletions ?? 0,
        tests: 'unknown',
        state: pull.merged_at ? 'merged' : pull.state,
        draft: pull.draft === true,
        htmlUrl: pull.html_url,
        mergeable: pull.mergeable ?? undefined,
        filesPreview,
        updatedAt: pull.updated_at,
    };
}

export type GithubMergeMethod = 'merge' | 'squash' | 'rebase';

/** How long a repository's allowed merge methods are reused before GitHub is asked again. */
const GITHUB_MERGE_METHOD_TTL_MS = 5 * 60_000;
const githubMergeMethodCache = new Map<string, { method: GithubMergeMethod; expiresAt: number }>();

/**
 * Pick the first merge method the repository allows, in the order merge → squash → rebase, so repos
 * that disable merge commits no longer fail with 405. The answer is cached per repository for a few
 * minutes; if GitHub cannot be asked, fall back to `merge` without caching.
 */
export async function resolveGithubMergeMethod(accessToken: string, owner: string, repo: string): Promise<GithubMergeMethod> {
    const key = `${owner}/${repo}`.toLowerCase();
    const cached = githubMergeMethodCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.method;
    }
    let settings: GithubRepoResponse | undefined;
    try {
        const response = await fetchGithubRepositoryRequest(
            `${resolveGithubApiBaseUrl()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
            { headers: githubHeaders(accessToken) },
        );
        settings = response.ok ? await response.json() as GithubRepoResponse : undefined;
    } catch {
        settings = undefined;
    }
    if (!settings) {
        return 'merge';
    }
    const method: GithubMergeMethod = settings.allow_merge_commit !== false ? 'merge'
        : settings.allow_squash_merge !== false ? 'squash'
            : settings.allow_rebase_merge !== false ? 'rebase'
                : 'merge';
    githubMergeMethodCache.set(key, { method, expiresAt: Date.now() + GITHUB_MERGE_METHOD_TTL_MS });
    return method;
}

/** Budget for re-reading a pull request after an ambiguous merge outcome. */
const GITHUB_MERGE_RECHECK_TIMEOUT_MS = 15_000;

/**
 * Merge a pull request. A timeout, network error or GitHub 5xx leaves the outcome unknown (GitHub
 * may have merged it anyway), so the pull request is re-read once: already merged reports success,
 * which makes a retried merge idempotent; otherwise the error says whether it is still open.
 */
export async function mergeGithubPullRequest(
    accessToken: string,
    /** `sha`: merge only while this is still the head (GitHub refuses otherwise). */
    input: { owner: string; repo: string; number: number; sha?: string }
): Promise<QaapGithubMergePullRequestResponse> {
    const pullUrl = `${resolveGithubApiBaseUrl()}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls/${input.number}`;
    const mergeMethod = await resolveGithubMergeMethod(accessToken, input.owner, input.repo);
    let response: Response;
    try {
        response = await fetchGithubRepositoryRequest(`${pullUrl}/merge`, {
            method: 'PUT',
            headers: {
                ...githubHeaders(accessToken),
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                merge_method: mergeMethod,
                ...(input.sha ? { sha: input.sha } : {}),
                commit_title: `Merge pull request #${input.number}`,
            }),
        });
    } catch (err) {
        return confirmGithubPullRequestMerged(accessToken, pullUrl, input.number, err instanceof Error ? err.message : String(err));
    }
    const body = await response.json().catch(() => ({})) as GithubMergePullResponse;
    if (response.status >= 500) {
        return confirmGithubPullRequestMerged(accessToken, pullUrl, input.number, body.message || `GitHub merge API failed (${response.status})`);
    }
    if (!response.ok) {
        if (response.status === 405) {
            // Possibly a stale cached method (settings changed): ask GitHub again next time.
            githubMergeMethodCache.delete(`${input.owner}/${input.repo}`.toLowerCase());
        }
        throw new Error(body.message || `GitHub merge API failed (${response.status})`);
    }
    return {
        merged: body.merged === true,
        message: body.message || 'Pull request merged.',
        sha: body.sha,
    };
}

async function confirmGithubPullRequestMerged(
    accessToken: string,
    pullUrl: string,
    number: number,
    failure: string,
): Promise<QaapGithubMergePullRequestResponse> {
    let pull: GithubPullResponse | undefined;
    try {
        const response = await fetchGithubRepositoryRequest(pullUrl, { headers: githubHeaders(accessToken) }, GITHUB_MERGE_RECHECK_TIMEOUT_MS);
        pull = response.ok ? await response.json() as GithubPullResponse : undefined;
    } catch {
        pull = undefined;
    }
    if (pull?.merged_at) {
        return { merged: true, message: 'Pull request merged.', sha: pull.merge_commit_sha ?? undefined };
    }
    if (pull) {
        throw new Error(`Pull request #${number} was not merged (${failure}). It is still ${pull.state}; try again.`);
    }
    throw new Error(`Could not confirm whether pull request #${number} was merged (${failure}). Check it on GitHub before retrying.`);
}

export async function fetchGithubPullRequestFiles(
    accessToken: string,
    owner: string,
    repo: string,
    number: number,
    timeoutMs = resolveGithubApiTimeoutMs(),
): Promise<QaapGithubPullRequestFile[]> {
    const url = new URL(`${resolveGithubApiBaseUrl()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}/files`);
    url.searchParams.set('per_page', '8');
    let response: Response;
    try {
        response = await fetchGithubRepositoryRequest(url.toString(), {
            headers: githubHeaders(accessToken),
        }, timeoutMs);
    } catch {
        // The files preview is optional; a slow or failed call must not fail the whole PR list.
        return [];
    }
    if (!response.ok) {
        return [];
    }
    const files = await response.json() as GithubPullFileResponse[];
    return files.slice(0, 8).map(file => ({
        f: file.filename,
        ext: fileExtension(file.filename),
        adds: file.additions,
        dels: file.deletions,
        preview: parseGithubPatch(file.patch),
    }));
}

const GITHUB_DIFF_FILES_PER_PAGE = 100;
/** 300 files is more than anyone reads here; past that the pull request is read on GitHub. */
const GITHUB_DIFF_MAX_PAGES = 3;
const GITHUB_DIFF_MAX_LINES_PER_FILE = 3000;
const GITHUB_DIFF_MAX_LINES = 30_000;

/** Every changed file of a pull request with its diff, for the Code tab. */
export async function fetchGithubPullRequestDiff(accessToken: string, owner: string, repo: string, number: number): Promise<QaapGithubPullRequestFilesResponse> {
    const files: QaapGithubPullRequestDiffFile[] = [];
    let linesLeft = GITHUB_DIFF_MAX_LINES;
    for (let page = 1; page <= GITHUB_DIFF_MAX_PAGES; page++) {
        const batch = await githubGetJson<GithubPullFileResponse[]>(accessToken,
            `${githubRepoPath(owner, repo)}/pulls/${number}/files?per_page=${GITHUB_DIFF_FILES_PER_PAGE}&page=${page}`);
        for (const file of batch) {
            const parsed = parseGithubDiff(file.patch, Math.min(GITHUB_DIFF_MAX_LINES_PER_FILE, linesLeft));
            linesLeft -= parsed.lines.length;
            files.push({
                path: file.filename,
                ...(file.previous_filename ? { previousPath: file.previous_filename } : {}),
                status: file.status === 'added' || file.status === 'removed' || file.status === 'renamed' ? file.status : 'modified',
                adds: file.additions,
                dels: file.deletions,
                lines: parsed.lines,
                ...(parsed.truncated ? { truncated: true } : {}),
            });
        }
        if (batch.length < GITHUB_DIFF_FILES_PER_PAGE) {
            return { files };
        }
    }
    return { files, truncated: true };
}

function parseGithubDiff(patch: string | undefined, limit: number): { readonly lines: QaapGithubDiffLine[]; readonly truncated: boolean } {
    const lines: QaapGithubDiffLine[] = [];
    let oldLine = 0;
    let newLine = 0;
    for (const line of patch ? patch.split('\n') : []) {
        if (lines.length >= limit) {
            return { lines, truncated: true };
        }
        const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/.exec(line);
        if (hunk) {
            oldLine = Number(hunk[1]);
            newLine = Number(hunk[2]);
            lines.push({ t: 'hunk', o: oldLine, n: newLine, s: hunk[3] });
        } else if (line.startsWith('+')) {
            lines.push({ t: 'add', n: newLine++, s: line.slice(1) });
        } else if (line.startsWith('-')) {
            lines.push({ t: 'del', o: oldLine++, s: line.slice(1) });
        } else if (!line.startsWith('\\')) {
            // A leading backslash is git's own note ("No newline at end of file"), not a line of the file.
            lines.push({ t: 'ctx', o: oldLine++, n: newLine++, s: line.slice(1) });
        }
    }
    return { lines, truncated: false };
}

function parseGithubPatch(patch: string | undefined): QaapGithubPullRequestLine[] {
    if (!patch) {
        return [];
    }
    const preview: QaapGithubPullRequestLine[] = [];
    let oldLine = 0;
    let newLine = 0;
    for (const line of patch.split('\n')) {
        if (preview.length >= 16) {
            break;
        }
        const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if (hunk) {
            oldLine = Number(hunk[1]);
            newLine = Number(hunk[2]);
            continue;
        }
        if (line.startsWith('+++') || line.startsWith('---')) {
            continue;
        }
        if (line.startsWith('+')) {
            preview.push({ t: 'add', n: newLine++, s: line.slice(1) });
        } else if (line.startsWith('-')) {
            preview.push({ t: 'del', n: oldLine++, s: line.slice(1) });
        } else {
            preview.push({ t: 'ctx', n: newLine, s: line.startsWith(' ') ? line.slice(1) : line });
            oldLine += 1;
            newLine += 1;
        }
    }
    return preview;
}

function fileExtension(filename: string): string {
    const basename = filename.split('/').pop() || filename;
    const dot = basename.lastIndexOf('.');
    return dot > 0 ? basename.slice(dot + 1, dot + 5).toLowerCase() : 'file';
}

function githubHeaders(accessToken?: string): Record<string, string> {
    const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Qaap-Theia',
    };
    if (accessToken) {
        headers.Authorization = `Bearer ${accessToken}`;
    }
    return headers;
}

function githubRepoToSummary(repo: GithubRepoResponse): QaapGithubRepositorySummary {
    return {
        id: repo.id,
        fullName: repo.full_name,
        owner: repo.owner.login,
        name: repo.name,
        cloneUrl: repo.clone_url,
        htmlUrl: repo.html_url,
        defaultBranch: repo.default_branch,
        private: repo.private,
        description: repo.description ?? undefined,
        updatedAt: repo.updated_at,
    };
}

/** A pull request as the task pull request service needs it. */
export interface QaapGithubPullRequestRecord {
    readonly number: number;
    readonly url: string;
    readonly nodeId?: string;
    readonly title?: string;
    readonly body: string;
    readonly draft: boolean;
    readonly state: 'open' | 'closed';
    readonly merged: boolean;
    readonly headSha?: string;
    /** Head branch name and the repository it lives in (`owner/repo`; differs from the base for forks). */
    readonly headRef?: string;
    readonly headRepoFullName?: string;
    readonly baseRef?: string;
    readonly baseSha?: string;
    readonly baseRepoFullName?: string;
    /** Login that opened the pull request. */
    readonly authorLogin?: string;
    /** `false` when GitHub found a merge conflict; absent while GitHub is still computing it. */
    readonly mergeable?: boolean;
    /** GitHub `mergeable_state` (`clean`, `dirty`, `blocked`, `unstable`, `unknown`, …). */
    readonly mergeableState?: string;
}

interface GithubPullRequestRecordResponse {
    number: number;
    html_url: string;
    node_id?: string;
    title?: string | null;
    body?: string | null;
    draft?: boolean;
    state?: string;
    merged?: boolean;
    merged_at?: string | null;
    head?: { sha?: string | null; ref?: string | null; repo?: { full_name?: string | null } | null } | null;
    base?: { sha?: string | null; ref?: string | null; repo?: { full_name?: string | null } | null } | null;
    user?: { login?: string | null } | null;
    mergeable?: boolean | null;
    mergeable_state?: string | null;
    message?: string;
}

function githubPullRequestRecord(data: GithubPullRequestRecordResponse): QaapGithubPullRequestRecord {
    const headSha = data.head?.sha?.trim() || undefined;
    return {
        number: data.number,
        url: data.html_url,
        ...(data.node_id ? { nodeId: data.node_id } : {}),
        ...(data.title ? { title: data.title } : {}),
        body: data.body ?? '',
        draft: data.draft === true,
        state: data.state === 'closed' ? 'closed' : 'open',
        merged: data.merged === true || !!data.merged_at,
        ...(headSha ? { headSha } : {}),
        ...(data.head?.ref ? { headRef: data.head.ref } : {}),
        ...(data.head?.repo?.full_name ? { headRepoFullName: data.head.repo.full_name } : {}),
        ...(data.base?.ref ? { baseRef: data.base.ref } : {}),
        ...(data.base?.sha ? { baseSha: data.base.sha } : {}),
        ...(data.base?.repo?.full_name ? { baseRepoFullName: data.base.repo.full_name } : {}),
        ...(data.user?.login ? { authorLogin: data.user.login } : {}),
        ...(typeof data.mergeable === 'boolean' ? { mergeable: data.mergeable } : {}),
        ...(data.mergeable_state ? { mergeableState: data.mergeable_state } : {}),
    };
}

async function githubJsonRequest<T>(accessToken: string, method: string, url: string, body: unknown, what: string): Promise<T> {
    const response = await fetchGithubRepositoryRequest(url, {
        method,
        headers: { ...githubHeaders(accessToken), 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let data: unknown = undefined;
    try {
        data = text ? JSON.parse(text) : undefined;
    } catch {
        data = undefined;
    }
    if (!response.ok) {
        const failure = data as { message?: string; errors?: unknown } | undefined;
        // "Unprocessable Entity" says nothing; the reason ("Can not approve your own pull request") comes as plain text in `errors`.
        const reasons = Array.isArray(failure?.errors) ? failure.errors.filter((entry): entry is string => typeof entry === 'string') : [];
        const message = reasons.join(' ') || failure?.message;
        throw new GithubApiError(message || `GitHub ${what} failed (${response.status})`, response.status, isGithubRateLimitResponse(response));
    }
    return data as T;
}

function githubRepoPath(owner: string, repo: string): string {
    return `${resolveGithubApiBaseUrl()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

/** `POST /repos/{owner}/{repo}/pulls`. */
export async function createGithubPullRequest(
    accessToken: string,
    input: { owner: string; repo: string; title: string; head: string; base: string; body: string; draft?: boolean },
): Promise<QaapGithubPullRequestRecord> {
    const data = await githubJsonRequest<GithubPullRequestRecordResponse>(accessToken, 'POST', `${githubRepoPath(input.owner, input.repo)}/pulls`, {
        title: input.title,
        head: input.head,
        base: input.base,
        body: input.body,
        draft: input.draft === true,
    }, 'create pull request');
    return githubPullRequestRecord(data);
}

/** `GET /repos/{owner}/{repo}/pulls/{number}`, including its raw body. */
export async function fetchGithubPullRequestRecord(accessToken: string, owner: string, repo: string, pullNumber: number): Promise<QaapGithubPullRequestRecord> {
    const data = await githubJsonRequest<GithubPullRequestRecordResponse>(accessToken, 'GET', `${githubRepoPath(owner, repo)}/pulls/${pullNumber}`,
        undefined, 'read pull request');
    return githubPullRequestRecord(data);
}

/** `PATCH /repos/{owner}/{repo}/pulls/{number}` (title and/or body). */
export async function updateGithubPullRequest(
    accessToken: string,
    input: { owner: string; repo: string; number: number; title?: string; body?: string },
): Promise<QaapGithubPullRequestRecord> {
    const data = await githubJsonRequest<GithubPullRequestRecordResponse>(accessToken, 'PATCH', `${githubRepoPath(input.owner, input.repo)}/pulls/${input.number}`, {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
    }, 'update pull request');
    return githubPullRequestRecord(data);
}

const GITHUB_REVIEW_EVENTS: Record<QaapGithubPullRequestReviewVerdict, string> = {
    approve: 'APPROVE', comment: 'COMMENT', request_changes: 'REQUEST_CHANGES',
};

/** `POST /repos/{owner}/{repo}/pulls/{number}/reviews`: a finished review on the current head. */
export async function createGithubPullRequestReview(
    accessToken: string,
    input: { owner: string; repo: string; number: number; verdict: QaapGithubPullRequestReviewVerdict; body: string },
): Promise<void> {
    await githubJsonRequest(accessToken, 'POST', `${githubRepoPath(input.owner, input.repo)}/pulls/${input.number}/reviews`, {
        event: GITHUB_REVIEW_EVENTS[input.verdict],
        ...(input.body ? { body: input.body } : {}),
    }, 'review pull request');
}

/** `POST /repos/{owner}/{repo}/issues/{number}/labels` (pull requests are issues). */
export async function addGithubIssueLabels(accessToken: string, owner: string, repo: string, issueNumber: number, labels: readonly string[]): Promise<void> {
    await githubJsonRequest<unknown>(accessToken, 'POST', `${githubRepoPath(owner, repo)}/issues/${issueNumber}/labels`, { labels: [...labels] }, 'add labels');
}

/** `DELETE /repos/{owner}/{repo}/issues/{number}/labels/{name}`; a label that is not there is fine. */
export async function removeGithubIssueLabel(accessToken: string, owner: string, repo: string, issueNumber: number, label: string): Promise<void> {
    try {
        await githubJsonRequest<unknown>(accessToken, 'DELETE',
            `${githubRepoPath(owner, repo)}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`, undefined, 'remove label');
    } catch (error) {
        if (!(error instanceof GithubApiError && error.status === 404)) {
            throw error;
        }
    }
}

/** A repository as the caller's token sees it: its stable id, visibility and the caller's push right. */
export interface QaapGithubRepositoryAccess {
    readonly id: number;
    readonly fullName: string;
    readonly private: boolean;
    readonly push: boolean;
}

/** `GET /repos/{owner}/{repo}` reduced to what an authorization decision needs. */
export async function fetchGithubRepositoryAccess(accessToken: string, owner: string, repo: string): Promise<QaapGithubRepositoryAccess> {
    const data = await githubJsonRequest<{ id?: number; full_name?: string; private?: boolean; permissions?: { push?: boolean } }>(
        accessToken, 'GET', githubRepoPath(owner, repo), undefined, 'read repository');
    return {
        id: Number(data?.id ?? 0),
        fullName: String(data?.full_name ?? `${owner}/${repo}`),
        private: data?.private === true,
        push: data?.permissions?.push === true,
    };
}

/** An issue (never a pull request: those carry `pullRequest: true`) as GitHub stores it now. */
export interface QaapGithubIssueRecord {
    readonly number: number;
    readonly title: string;
    readonly body: string;
    readonly authorLogin: string;
    /** `OWNER`, `MEMBER`, `COLLABORATOR`, `CONTRIBUTOR`, `NONE`, ... of the issue author. */
    readonly authorAssociation: string;
    readonly pullRequest: boolean;
    readonly htmlUrl: string;
    readonly state: string;
}

/** `GET /repos/{owner}/{repo}/issues/{number}`. */
export async function fetchGithubIssue(accessToken: string, owner: string, repo: string, issueNumber: number): Promise<QaapGithubIssueRecord> {
    const data = await githubJsonRequest<{
        number?: number; title?: string; body?: string | null; user?: { login?: string } | null; author_association?: string;
        pull_request?: unknown; html_url?: string; state?: string;
    }>(accessToken, 'GET', `${githubRepoPath(owner, repo)}/issues/${issueNumber}`, undefined, 'read issue');
    return {
        number: Number(data?.number ?? issueNumber),
        title: String(data?.title ?? ''),
        body: String(data?.body ?? ''),
        authorLogin: String(data?.user?.login ?? ''),
        authorAssociation: String(data?.author_association ?? 'NONE').toUpperCase(),
        pullRequest: data?.pull_request !== undefined && data?.pull_request !== null,
        htmlUrl: String(data?.html_url ?? ''),
        state: String(data?.state ?? ''),
    };
}

/** An issue comment as GitHub stores it now. */
export interface QaapGithubIssueCommentRecord {
    readonly id: number;
    readonly body: string;
    readonly authorLogin: string;
    readonly createdAt: string;
    readonly updatedAt: string;
}

function githubIssueCommentRecord(data: { id?: number; body?: string | null; user?: { login?: string } | null; created_at?: string; updated_at?: string }): QaapGithubIssueCommentRecord {
    return {
        id: Number(data?.id ?? 0),
        body: String(data?.body ?? ''),
        authorLogin: String(data?.user?.login ?? ''),
        createdAt: String(data?.created_at ?? ''),
        updatedAt: String(data?.updated_at ?? ''),
    };
}

/** `GET /repos/{owner}/{repo}/issues/comments/{id}`. */
export async function fetchGithubIssueComment(accessToken: string, owner: string, repo: string, commentId: number): Promise<QaapGithubIssueCommentRecord> {
    return githubIssueCommentRecord(await githubJsonRequest(accessToken, 'GET', `${githubRepoPath(owner, repo)}/issues/comments/${commentId}`,
        undefined, 'read issue comment'));
}

/** `POST /repos/{owner}/{repo}/issues/{number}/comments`. */
export async function createGithubIssueComment(accessToken: string, owner: string, repo: string, issueNumber: number, body: string): Promise<QaapGithubIssueCommentRecord> {
    return githubIssueCommentRecord(await githubJsonRequest(accessToken, 'POST', `${githubRepoPath(owner, repo)}/issues/${issueNumber}/comments`,
        { body }, 'comment on issue'));
}

/** One `labeled` event of an issue: who applied which label. */
export interface QaapGithubIssueLabelEvent {
    readonly actorLogin: string;
    readonly label: string;
    readonly createdAt: string;
}

/** The `labeled` events of an issue, newest page (`GET /repos/{owner}/{repo}/issues/{number}/events?per_page=100`). */
export async function fetchGithubIssueLabelEvents(accessToken: string, owner: string, repo: string, issueNumber: number): Promise<QaapGithubIssueLabelEvent[]> {
    const data = await githubJsonRequest<{ event?: string; actor?: { login?: string } | null; label?: { name?: string } | null; created_at?: string }[]>(
        accessToken, 'GET', `${githubRepoPath(owner, repo)}/issues/${issueNumber}/events?per_page=100`, undefined, 'read issue events');
    return (Array.isArray(data) ? data : [])
        .filter(event => event?.event === 'labeled')
        .map(event => ({ actorLogin: String(event.actor?.login ?? ''), label: String(event.label?.name ?? ''), createdAt: String(event.created_at ?? '') }));
}

/** One submitted GitHub pull request review with its numeric id and body (for PR watching). */
export interface QaapGithubPullRequestReviewRecord {
    readonly id: number;
    readonly author: string;
    readonly state: string;
    readonly body: string;
    /** GitHub `user.type` (`User`, `Bot`, `Organization`). */
    readonly authorType?: string;
    /** GitHub `author_association` (`OWNER`, `MEMBER`, `COLLABORATOR`, `CONTRIBUTOR`, `NONE`, …), upper case. */
    readonly authorAssociation?: string;
    /** `submitted_at`, epoch ms. */
    readonly createdAt?: number;
}

/** Most items a newest-pages listing returns (two pages of 100). */
const GITHUB_NEWEST_PAGES_PER_PAGE = 100;

/** The `page` of a `rel="last"` link in a GitHub `Link` header. Exported for tests. */
export function parseGithubLastPage(link: string | null | undefined): number | undefined {
    for (const part of (link ?? '').split(',')) {
        if (!/rel="last"/.test(part)) {
            continue;
        }
        const url = /<([^>]+)>/.exec(part)?.[1];
        const page = url ? Number.parseInt(new URL(url).searchParams.get('page') ?? '', 10) : NaN;
        return Number.isInteger(page) && page > 0 ? page : undefined;
    }
    return undefined;
}

/**
 * The newest items of an ascending GitHub listing (reviews, issue comments, review comments): the
 * first page tells the number of pages, then the last two pages are read. Reading only the first page
 * would show the oldest 100 items forever, so nothing new is ever seen past item 100.
 */
async function githubGetNewestPages<T>(accessToken: string, url: string, what: string): Promise<T[]> {
    const pageUrl = (page: number): string => {
        const parsed = new URL(url);
        parsed.searchParams.set('per_page', String(GITHUB_NEWEST_PAGES_PER_PAGE));
        parsed.searchParams.set('page', String(page));
        return parsed.toString();
    };
    const readPage = async (page: number): Promise<{ items: T[]; last?: number }> => {
        const response = await fetchGithubRepositoryRequest(pageUrl(page), { headers: githubHeaders(accessToken) });
        if (!response.ok) {
            throw new GithubApiError(`GitHub ${what} failed (${response.status})`, response.status, isGithubRateLimitResponse(response));
        }
        const data = await response.json() as unknown;
        return { items: Array.isArray(data) ? data as T[] : [], last: parseGithubLastPage(response.headers.get('link')) };
    };
    const first = await readPage(1);
    if (!first.last || first.last <= 1) {
        return first.items;
    }
    const previous = first.last - 1 === 1 ? first : await readPage(first.last - 1);
    const last = await readPage(first.last);
    return [...previous.items, ...last.items];
}

interface GithubRawAuthoredItem {
    id?: number;
    user?: { login?: string | null; type?: string | null } | null;
    author_association?: string | null;
    body?: string | null;
    created_at?: string | null;
    submitted_at?: string | null;
}

function githubAuthorFields(item: GithubRawAuthoredItem): { author: string; authorType?: string; authorAssociation?: string; createdAt?: number } {
    const createdAt = Date.parse(item.created_at ?? item.submitted_at ?? '');
    return {
        author: item.user?.login?.trim() ?? '',
        ...(item.user?.type ? { authorType: item.user.type } : {}),
        ...(item.author_association ? { authorAssociation: item.author_association.toUpperCase() } : {}),
        ...(Number.isFinite(createdAt) ? { createdAt } : {}),
    };
}

/** The newest pull request reviews (`/pulls/{number}/reviews`), keeping id, author, state and body. */
export async function fetchGithubPullRequestReviewRecords(
    accessToken: string,
    owner: string,
    repo: string,
    pullNumber: number,
): Promise<QaapGithubPullRequestReviewRecord[]> {
    const data = await githubGetNewestPages<GithubRawAuthoredItem & { state?: string | null }>(
        accessToken, `${githubRepoPath(owner, repo)}/pulls/${pullNumber}/reviews`, 'read pull request reviews');
    return data
        .filter(item => typeof item?.id === 'number' && item.id > 0)
        .map(item => ({
            id: item.id!,
            ...githubAuthorFields(item),
            state: item.state?.trim() ?? '',
            body: item.body ?? '',
        }));
}

/** One issue comment or inline review comment on a pull request (for PR watching). */
export interface QaapGithubPullRequestCommentRecord {
    readonly id: number;
    /** `issue`: the conversation tab; `review`: inline on the diff. The two id sequences are separate. */
    readonly kind: 'issue' | 'review';
    readonly author: string;
    readonly body: string;
    readonly path?: string;
    readonly line?: number;
    readonly authorType?: string;
    readonly authorAssociation?: string;
    readonly createdAt?: number;
}

/**
 * Fetches both issue comments (`/issues/{number}/comments`) and inline review comments
 * (`/pulls/{number}/comments`) for a pull request: the newest (up to 200) of each.
 */
export async function fetchGithubPullRequestComments(
    accessToken: string,
    owner: string,
    repo: string,
    pullNumber: number,
): Promise<QaapGithubPullRequestCommentRecord[]> {
    interface RawReviewComment extends GithubRawAuthoredItem { path?: string | null; line?: number | null; original_line?: number | null; }
    const base = githubRepoPath(owner, repo);
    const [issueComments, reviewComments] = await Promise.all([
        githubGetNewestPages<GithubRawAuthoredItem>(accessToken, `${base}/issues/${pullNumber}/comments`, 'read pull request issue comments'),
        githubGetNewestPages<RawReviewComment>(accessToken, `${base}/pulls/${pullNumber}/comments`, 'read pull request review comments'),
    ]);
    const results: QaapGithubPullRequestCommentRecord[] = [];
    for (const item of issueComments) {
        if (typeof item?.id === 'number' && item.id > 0) {
            results.push({ id: item.id, kind: 'issue', ...githubAuthorFields(item), body: item.body ?? '' });
        }
    }
    for (const item of reviewComments) {
        if (typeof item?.id === 'number' && item.id > 0) {
            const line = typeof item.line === 'number' ? item.line
                : typeof item.original_line === 'number' ? item.original_line : undefined;
            results.push({
                id: item.id,
                kind: 'review',
                ...githubAuthorFields(item),
                body: item.body ?? '',
                ...(item.path ? { path: item.path } : {}),
                ...(line !== undefined ? { line } : {}),
            });
        }
    }
    return results;
}

/** A collaborator's effective permission on a repository (`maintain` folds into `write`, `triage` into `read`). */
export type QaapGithubCollaboratorPermission = 'admin' | 'write' | 'read' | 'none';

/**
 * `GET /repos/{owner}/{repo}/collaborators/{username}/permission`. A login that is not a collaborator
 * (404) has `none`.
 */
export async function fetchGithubCollaboratorPermission(
    accessToken: string, owner: string, repo: string, login: string,
): Promise<QaapGithubCollaboratorPermission> {
    try {
        const data = await githubJsonRequest<{ permission?: string | null }>(accessToken, 'GET',
            `${githubRepoPath(owner, repo)}/collaborators/${encodeURIComponent(login)}/permission`, undefined, 'read collaborator permission');
        const permission = data?.permission?.trim().toLowerCase();
        return permission === 'admin' || permission === 'write' || permission === 'read' ? permission : 'none';
    } catch (error) {
        if (error instanceof GithubApiError && error.status === 404) {
            return 'none';
        }
        throw error;
    }
}

/** One annotation of a check run (`path:line: message`). */
export interface QaapGithubCheckRunAnnotation {
    readonly path?: string;
    readonly line?: number;
    readonly level?: string;
    readonly title?: string;
    readonly message: string;
}

/** `GET /repos/{owner}/{repo}/check-runs/{id}/annotations`, first `limit` items. */
export async function fetchGithubCheckRunAnnotations(
    accessToken: string, owner: string, repo: string, checkRunId: number, limit = 10,
): Promise<QaapGithubCheckRunAnnotation[]> {
    const data = await githubJsonRequest<Array<{
        path?: string | null; start_line?: number | null; annotation_level?: string | null; title?: string | null; message?: string | null;
    }>>(accessToken, 'GET', `${githubRepoPath(owner, repo)}/check-runs/${checkRunId}/annotations?per_page=${Math.min(50, Math.max(1, limit))}`,
        undefined, 'read check run annotations');
    return (Array.isArray(data) ? data : [])
        .filter(item => !!item?.message)
        .slice(0, limit)
        .map(item => ({
            message: item.message!,
            ...(item.path ? { path: item.path } : {}),
            ...(typeof item.start_line === 'number' ? { line: item.start_line } : {}),
            ...(item.annotation_level ? { level: item.annotation_level } : {}),
            ...(item.title ? { title: item.title } : {}),
        }));
}

/**
 * `POST /repos/{owner}/{repo}/actions/runs/{id}/rerun-failed-jobs`: re-runs only the failed jobs of a workflow
 * run. GitHub answers 201 with no body; a run that cannot be re-run is refused with its own status.
 */
export async function rerunGithubWorkflowRunFailedJobs(accessToken: string, owner: string, repo: string, runId: number): Promise<void> {
    const response = await fetchGithubRepositoryRequest(
        `${githubRepoPath(owner, repo)}/actions/runs/${runId}/rerun-failed-jobs`,
        { method: 'POST', headers: { ...githubHeaders(accessToken), 'Content-Type': 'application/json' }, body: '{}' },
    );
    if (!response.ok) {
        throw new GithubApiError(`GitHub re-run failed jobs failed (${response.status})`, response.status, isGithubRateLimitResponse(response));
    }
}

/** The tail of a GitHub Actions job log. */
export interface QaapGithubJobLogTail {
    readonly text: string;
    /** Bytes were dropped before {@link text} (the log was longer than what was kept or read). */
    readonly truncated: boolean;
}

/** Most bytes of a job log streamed before giving up (the kept tail is then of what was read). */
const GITHUB_JOB_LOG_MAX_READ_BYTES = 64 * 1024 * 1024;
const GITHUB_JOB_LOG_TIMEOUT_MS = 20_000;

/**
 * Downloads the log of a GitHub Actions job (`GET /repos/{owner}/{repo}/actions/jobs/{id}/logs`, a
 * redirect to a signed blob URL) and keeps only its last `tailBytes`. The redirect is followed by hand
 * so the token is never sent to the blob host; the body is streamed so a huge log never sits in memory.
 */
export async function fetchGithubActionsJobLogTail(
    accessToken: string, owner: string, repo: string, jobId: number, tailBytes = 64 * 1024,
): Promise<QaapGithubJobLogTail> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), GITHUB_JOB_LOG_TIMEOUT_MS);
    let kept = new Uint8Array(0);
    try {
        let response = await fetch(`${githubRepoPath(owner, repo)}/actions/jobs/${jobId}/logs`, {
            headers: githubHeaders(accessToken),
            redirect: 'manual',
            signal: controller.signal,
        });
        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('location');
            await response.body?.cancel().catch(() => undefined);
            if (!location) {
                throw new GithubApiError('GitHub job log redirect without a location', response.status, false);
            }
            response = await fetch(location, { headers: { 'User-Agent': 'Qaap-Theia' }, signal: controller.signal });
        }
        if (!response.ok || !response.body) {
            throw new GithubApiError(`GitHub read job log failed (${response.status})`, response.status, isGithubRateLimitResponse(response));
        }
        const reader = response.body.getReader();
        let read = 0;
        let truncated = false;
        while (true) {
            const { done, value } = await reader.read();
            if (done || !value) {
                break;
            }
            read += value.byteLength;
            const merged = new Uint8Array(kept.byteLength + value.byteLength);
            merged.set(kept, 0);
            merged.set(value, kept.byteLength);
            if (merged.byteLength > tailBytes) {
                truncated = true;
                kept = merged.slice(merged.byteLength - tailBytes);
            } else {
                kept = merged;
            }
            if (read >= GITHUB_JOB_LOG_MAX_READ_BYTES) {
                truncated = true;
                await reader.cancel().catch(() => undefined);
                break;
            }
        }
        return { text: new TextDecoder('utf-8', { fatal: false }).decode(kept), truncated };
    } catch (error) {
        if (controller.signal.aborted) {
            // A slow blob: keep the tail read so far rather than nothing.
            if (kept.byteLength > 0) {
                return { text: new TextDecoder('utf-8', { fatal: false }).decode(kept), truncated: true };
            }
            throw new Error(`GitHub job log download timed out after ${Math.ceil(GITHUB_JOB_LOG_TIMEOUT_MS / 1000)} seconds`);
        }
        throw error;
    } finally {
        clearTimeout(timeout);
    }
}

/**
 * Flips a pull request between draft and ready for review. REST cannot do this, so it goes through the
 * GraphQL `convertPullRequestToDraft` / `markPullRequestReadyForReview` mutations (`{base}/graphql`).
 */
export async function setGithubPullRequestDraft(accessToken: string, pullRequestNodeId: string, draft: boolean): Promise<void> {
    const mutation = draft
        ? 'mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { isDraft } } }'
        : 'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }';
    const data = await githubJsonRequest<{ errors?: { message?: string }[] }>(accessToken, 'POST', `${resolveGithubApiBaseUrl()}/graphql`,
        { query: mutation, variables: { id: pullRequestNodeId } }, 'change draft state');
    const error = data?.errors?.[0]?.message;
    if (error) {
        throw new GithubApiError(error, 200);
    }
}
