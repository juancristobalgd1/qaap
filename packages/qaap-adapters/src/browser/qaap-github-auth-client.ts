// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapCoalescedRead } from './qaap-coalesced-read';
import { environment } from '@theia/core/shared/@theia/application-package/lib/environment';
import { QaapUserFacingError, QaapUserFacingErrors } from '../common/qaap-user-facing-error';
import {
    QAAP_AUTH_API_PATH,
    QAAP_GITHUB_SIGN_IN_REQUIRED_CODE,
    QAAP_BILLING_API_PATH,
    QAAP_BILLING_CANCEL_API_PATH,
    QAAP_BILLING_DETAILS_API_PATH,
    QAAP_BILLING_CHECKOUT_API_PATH,
    QAAP_BILLING_CONFIRM_CHECKOUT_API_PATH,
    QAAP_BILLING_DEV_ACTIVATE_API_PATH,
    QAAP_GITHUB_API_PATH,
    QAAP_GITHUB_OAUTH_START_PATH,
    QAAP_PROJECT_RESOURCES_API_PATH,
    QAAP_USER_SETTINGS_API_PATH,
    type QaapProjectResourcesResponse,
    type QaapProjectResourcesUpdateRequest,
    type QaapAuthConfigResponse,
    type QaapAuthSessionResponse,
    type QaapAuthSessionGithubCredential,
    type QaapGithubCreateRepositoryRequest,
    type QaapGithubJobLogResponse,
    type QaapGithubMergePullRequestRequest,
    type QaapGithubRerunFailedJobsRequest,
    type QaapGithubPullRequestFilesResponse,
    type QaapGithubPullRequestWriteRequest,
    type QaapGithubMergePullRequestResponse,
    type QaapGithubOpenRepositoryResponse,
    type QaapGithubOpenRepositoryRequest,
    type QaapGithubPullRequestDetailResponse,
    type QaapGithubPullRequestSearchResponse,
    type QaapGithubPullRequestStateFilter,
    type QaapGithubPullRequestViewFilter,
    type QaapGithubPullRequestSummary,
    type QaapGithubPullRequestsResponse,
    type QaapGithubRepositoriesResponse,
    type QaapGithubWorkspaceJob,
    type QaapGithubWorkspaceJobRequest,
    type QaapGithubWorkspaceJobsResponse,
    type QaapProjectSessionsResponse,
    type QaapProjectSessionUpsertRequest,
    type QaapProjectSessionSummary,
} from '../common/qaap-github-api-types';
import { rememberQaapHostedRuntime } from '../common/qaap-hosted-runtime';
import { rememberQaapDefaultAgentIdConfig } from '../common/qaap-default-agent-config';
import { fetchQaapGetWithTransientRetry } from '../common/qaap-transient-get';
import { takeQaapBootPrefetch } from './qaap-boot-prefetch';
import {
    activeGithubPullRequestsBackoff,
    recordGithubPullRequestsServerError,
    recordGithubPullRequestsSignInRequired,
    resetGithubPullRequestsBackoff,
} from './qaap-github-pull-requests-backoff';
import { nls } from '@theia/core/lib/common/nls';
import {
    clearQaapAuthSession,
    readQaapAccountUser,
    readQaapSignedIn,
    writeQaapAuthSession,
    type QaapAuthProvider,
} from './qaap-auth-session';

/**
 * Open / clone / create prepare a repository workspace on the server: they may first cold-start the
 * tenant backend and then run GitHub API calls (30 s each) plus git fetch/clone (120 s). The tenant
 * proxy answers with a 504 once ensure + response wait exceed `QAAP_TENANT_PROXY_IDLE_TIMEOUT_MS`
 * (180 s by default), so this client budget stays above the server's worst case: the user sees the
 * server's error instead of racing it with a client abort.
 */
export const QAAP_GITHUB_WORKSPACE_TIMEOUT_MS = 210_000;
const QAAP_GITHUB_LIST_TIMEOUT_MS = 30_000;
/** Pull request listing fans out over several repositories (server deadline 45 s). */
const QAAP_GITHUB_PULL_REQUESTS_TIMEOUT_MS = 60_000;
/** Paged PR search for the sidebar stays just above the 30 s server GitHub API timeout. */
const QAAP_GITHUB_PULL_REQUEST_SEARCH_TIMEOUT_MS = 35_000;
/**
 * The server merges (GitHub timeout 30 s) and, when the outcome is unknown, re-reads the pull request
 * (15 s) before answering, so this stays above that worst case.
 */
const QAAP_GITHUB_MERGE_TIMEOUT_MS = 90_000;
/** Removing a clone deletes a whole working tree on the server. */
const QAAP_GITHUB_DELETE_TIMEOUT_MS = 60_000;
/** Small JSON reads/writes against the Qaap backend (project sessions, settings, billing). */
const QAAP_API_REQUEST_TIMEOUT_MS = 15_000;
/** Checkout creation round-trips to the payment provider. */
const QAAP_BILLING_CHECKOUT_TIMEOUT_MS = 30_000;
const QAAP_AUTH_REQUEST_TIMEOUT_MS = 6000;
/**
 * Starting a background import only validates the request and registers the job, but the tenant
 * backend may need a cold start first (the proxy's ensure step), so this leaves room for that.
 */
const QAAP_GITHUB_WORKSPACE_JOB_START_TIMEOUT_MS = 60_000;

/** Statuses whose `Response` must be constructed without a body. */
const QAAP_NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * One deadline covers the headers AND the body: the body is buffered before the timer is cleared,
 * so callers' `response.json()` cannot hang on a connection that stalls mid-body.
 */
async function fetchQaapWithTimeout(
    input: RequestInfo | URL,
    init: RequestInit,
    timeoutMs: number,
    options: QaapFetchOptions = {},
): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const signal = controller.signal;
        const response = options.retryTransient === false
            ? await fetch(input, { ...init, signal })
            : await fetchQaapGetWithTransientRetry(input, { ...init, signal });
        const body = QAAP_NULL_BODY_STATUSES.has(response.status) ? undefined : await response.arrayBuffer();
        return new Response(body, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
        });
    } finally {
        clearTimeout(timeout);
    }
}

function isQaapAbortError(err: unknown): boolean {
    // Body-read aborts surface as a DOMException, which is not always `instanceof Error`.
    return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

/** {@link fetchQaapWithTimeout}, mapping an abort to a user-facing timeout error. */
/** Per-call fetch behaviour. `retryTransient: false` sends the request once, for callers whose UI offers its own retry. */
interface QaapFetchOptions {
    readonly retryTransient?: boolean;
}

async function fetchQaapOrTimeoutError(
    input: RequestInfo | URL,
    init: RequestInit,
    timeoutMs: number,
    timeoutMessage: () => string,
    options: QaapFetchOptions = {},
): Promise<Response> {
    try {
        return await fetchQaapWithTimeout(input, init, timeoutMs, options);
    } catch (err) {
        if (isQaapAbortError(err)) {
            throw new Error(timeoutMessage());
        }
        throw err;
    }
}

const projectSessionsTimedOut = (): string => nls.localize(
    'qaap/projectSessions/timedOut',
    'Loading project sessions took too long. Please try again.'
);
const userSettingsTimedOut = (): string => nls.localize(
    'qaap/userSettings/timedOut',
    'The settings request took too long. Please try again.'
);
const billingTimedOut = (): string => nls.localize(
    'qaap/billing/timedOut',
    'The billing request took too long. Please try again.'
);

/**
 * Send the HttpOnly session cookie — the ONLY session credential. The id itself is
 * never available to JavaScript, so an XSS cannot exfiltrate the session.
 */
export function qaapAuthenticatedFetchInit(extra?: RequestInit): RequestInit {
    return {
        credentials: 'include',
        ...extra,
    };
}

export const QAAP_REQUIRE_LOGIN_EVENT = 'qaap-require-login';

export interface FetchQaapAuthConfigOptions {
    /** Bypass the shared cache and hit `/auth/config` again (e.g. build-freshness rechecks). */
    fresh?: boolean;
}

/**
 * Shared in-flight / resolved `/auth/config` request. Several contributions ask for the
 * config during startup; they all share one request. Only successful (`response.ok`)
 * results are cached; failures clear the cache so the next caller retries.
 */
let qaapAuthConfigCache: Promise<QaapAuthConfigResponse> | undefined;

/** Drop the cached `/auth/config` response so the next {@link fetchQaapAuthConfig} refetches. */
export function invalidateQaapAuthConfigCache(): void {
    qaapAuthConfigCache = undefined;
    invalidateQaapAuthSessionCache();
}

async function requestQaapAuthConfig(): Promise<{ config: QaapAuthConfigResponse, cacheable: boolean }> {
    const response = await fetchQaapWithTimeout(
        `${QAAP_AUTH_API_PATH}/config`,
        qaapAuthenticatedFetchInit(),
        QAAP_AUTH_REQUEST_TIMEOUT_MS,
    );
    if (!response.ok) {
        return { config: { githubOAuth: false }, cacheable: false };
    }
    const config = await response.json() as QaapAuthConfigResponse;
    if (typeof config.productionRuntime === 'boolean') {
        rememberQaapHostedRuntime(config.productionRuntime);
    }
    if (typeof config.defaultAgentId === 'string') {
        rememberQaapDefaultAgentIdConfig(config.defaultAgentId);
    }
    return { config, cacheable: true };
}

export function fetchQaapAuthConfig(options?: FetchQaapAuthConfigOptions): Promise<QaapAuthConfigResponse> {
    if (!options?.fresh && qaapAuthConfigCache) {
        return qaapAuthConfigCache;
    }
    const pending = requestQaapAuthConfig().then(result => {
        if (!result.cacheable && qaapAuthConfigCache === pending) {
            qaapAuthConfigCache = undefined;
        }
        return result.config;
    }, (error: unknown) => {
        if (qaapAuthConfigCache === pending) {
            qaapAuthConfigCache = undefined;
        }
        throw error;
    });
    qaapAuthConfigCache = pending;
    return pending;
}

/**
 * Answers of `/auth/session` are shared for this long: one boot asked it 8 times within a second (project sync, PR
 * inbox, GitHub chips, login contribution...), each a round trip to a possibly cold tenant. Any session change
 * (`qaap-auth-session-changed`), sign-out or auth-config invalidation drops the shared answer.
 */
const QAAP_AUTH_SESSION_SHARE_MS = 1_500;
let qaapAuthSessionShared: { readonly at: number; readonly answer: Promise<QaapAuthSessionResponse> } | undefined;
let qaapAuthSessionListenerInstalled = false;

/** Forgets the shared `/auth/session` answer, so the next call asks the server. */
export function invalidateQaapAuthSessionCache(): void {
    qaapAuthSessionShared = undefined;
}

export async function fetchQaapAuthSession(): Promise<QaapAuthSessionResponse> {
    if (!qaapAuthSessionListenerInstalled && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        qaapAuthSessionListenerInstalled = true;
        window.addEventListener('qaap-auth-session-changed', invalidateQaapAuthSessionCache);
    }
    const shared = qaapAuthSessionShared;
    if (shared && Date.now() - shared.at < QAAP_AUTH_SESSION_SHARE_MS) {
        return shared.answer;
    }
    const answer = requestQaapAuthSession();
    const entry = { at: Date.now(), answer };
    qaapAuthSessionShared = entry;
    // A failed request is never shared: the next caller asks again.
    answer.catch(() => {
        if (qaapAuthSessionShared === entry) {
            qaapAuthSessionShared = undefined;
        }
    });
    return answer;
}

async function requestQaapAuthSession(): Promise<QaapAuthSessionResponse> {
    const response = await fetchQaapWithTimeout(
        `${QAAP_AUTH_API_PATH}/session`,
        qaapAuthenticatedFetchInit(),
        QAAP_AUTH_REQUEST_TIMEOUT_MS,
    );
    if (response.status >= 500) {
        // The server failed, it did not say the session ended: a sign-out would drop the user's local state.
        throw new Error(`The session could not be read (${response.status})`);
    }
    if (!response.ok) {
        return { signedIn: false };
    }
    return response.json() as Promise<QaapAuthSessionResponse>;
}

/** A boot asks for the project sessions seven times, up to four at once. */
const projectSessionsReads = new QaapCoalescedRead<QaapProjectSessionsResponse>();

export async function fetchQaapProjectSessions(): Promise<QaapProjectSessionsResponse> {
    const shared = await projectSessionsReads.read('project-sessions', requestQaapProjectSessions);
    // Each caller gets its own rows: the Work Hub edits the ones it is given.
    return {
        sessions: shared.sessions.map(session => ({ ...session })),
        ...(shared.removedProjects ? { removedProjects: [...shared.removedProjects] } : {}),
    };
}

async function requestQaapProjectSessions(): Promise<QaapProjectSessionsResponse> {
    const response = await takeQaapBootPrefetch(`${QAAP_GITHUB_API_PATH}/project-sessions`, QAAP_API_REQUEST_TIMEOUT_MS) ?? await fetchQaapOrTimeoutError(
        `${QAAP_GITHUB_API_PATH}/project-sessions`,
        qaapAuthenticatedFetchInit(),
        QAAP_API_REQUEST_TIMEOUT_MS,
        projectSessionsTimedOut,
    );
    if (response.status === 401) {
        // Cookie session gone on the server — reconcile the local signed-in flag so the
        // login gate returns instead of a signed-in-but-broken UI.
        if (readQaapSignedIn()) {
            await syncQaapAuthSessionFromServer();
        }
        return { sessions: [] };
    }
    if (!response.ok) {
        return { sessions: [] };
    }
    const body = await response.json() as Partial<QaapProjectSessionsResponse>;
    return {
        sessions: Array.isArray(body.sessions) ? body.sessions : [],
        ...(Array.isArray(body.removedProjects)
            ? { removedProjects: body.removedProjects.filter((key): key is string => typeof key === 'string') }
            : {}),
    };
}

export async function upsertQaapProjectSession(patch: QaapProjectSessionUpsertRequest): Promise<QaapProjectSessionSummary | undefined> {
    const response = await fetchQaapOrTimeoutError(`${QAAP_GITHUB_API_PATH}/project-sessions`, qaapAuthenticatedFetchInit({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
    }), QAAP_API_REQUEST_TIMEOUT_MS, projectSessionsTimedOut);
    if (!response.ok) {
        return undefined;
    }
    const body = await response.json() as { session?: QaapProjectSessionSummary };
    return body.session;
}

export interface FetchQaapGithubRepositoriesOptions {
    /** Request HTTP 200 `{ signedIn: false }` on expired/missing GitHub tokens to avoid noisy browser 401 console errors. */
    readonly softAuth?: boolean;
    /** Ignore any active client-side sign-in backoff (used by explicit user actions such as opening the Import dialog). */
    readonly bypassBackoff?: boolean;
}

const inFlightGithubRepositories = new Map<string, Promise<QaapGithubRepositoriesResponse>>();
const inFlightGithubPullRequests = new Map<string, Promise<QaapGithubPullRequestsResponse>>();
const inFlightGithubPullRequestSearch = new Map<string, Promise<QaapGithubPullRequestSearchResponse>>();

function createGithubAuthRequiredError(code: string | undefined): Error {
    if (code === QAAP_GITHUB_SIGN_IN_REQUIRED_CODE) {
        return new QaapApiRequestError(
            nls.localize('qaap/githubRepositories/signInRequired', 'Sign in with GitHub to import your repositories.'),
            401,
            QAAP_GITHUB_SIGN_IN_REQUIRED_CODE,
        );
    }
    // Stored GitHub token expired/revoked. The Qaap session is left alone: clearing it locally (ONB-5) could not
    // end the server session, so the next session sync wrote it back and the Work Hub flipped between signed
    // in and out (and the repository dialog said "Connected as" and "Sign in" at once). Callers show a
    // "sign in to GitHub again" action instead.
    return new QaapUserFacingError(
        nls.localize('qaap/githubRepositories/sessionExpired', 'Your GitHub session expired. Please sign in again.'),
        401,
        'session_expired',
    );
}

export async function fetchQaapGithubRepositories(options?: FetchQaapGithubRepositoriesOptions): Promise<QaapGithubRepositoriesResponse> {
    if (options?.softAuth && !options.bypassBackoff) {
        const paused = activeGithubPullRequestsBackoff();
        if (paused?.reason === 'sign-in') {
            throw createGithubAuthRequiredError(paused.code);
        }
    }
    const url = options?.softAuth
        ? `${QAAP_GITHUB_API_PATH}/repositories?softAuth=1`
        : `${QAAP_GITHUB_API_PATH}/repositories`;
    const existing = inFlightGithubRepositories.get(url);
    if (existing) {
        return existing;
    }
    const pending = (async (): Promise<QaapGithubRepositoriesResponse> => {
        const response = await fetchQaapOrTimeoutError(
            url,
            qaapAuthenticatedFetchInit(),
            QAAP_GITHUB_LIST_TIMEOUT_MS,
            () => nls.localize(
                'qaap/githubRepositories/timedOut',
                'Loading GitHub repositories took too long. Please try again.'
            ),
        );
        if (response.status === 401) {
            // Desktop without a GitHub session: the app itself is signed in, only GitHub is missing. Keep
            // the local session and let the import dialog offer "Sign in with GitHub".
            const body = await response.clone().json().catch(() => undefined) as { code?: string } | undefined;
            const code = body?.code === QAAP_GITHUB_SIGN_IN_REQUIRED_CODE ? QAAP_GITHUB_SIGN_IN_REQUIRED_CODE : 'session_expired';
            recordGithubPullRequestsSignInRequired(undefined, code);
            throw createGithubAuthRequiredError(code);
        }
        if (!response.ok) {
            throw await QaapUserFacingErrors.fromResponse(response, `Failed to load GitHub repositories (${response.status})`);
        }
        const body = await response.json() as QaapGithubRepositoriesResponse & { signedIn?: boolean; code?: string };
        if (body.signedIn === false) {
            const code = body.code === QAAP_GITHUB_SIGN_IN_REQUIRED_CODE ? QAAP_GITHUB_SIGN_IN_REQUIRED_CODE : 'session_expired';
            recordGithubPullRequestsSignInRequired(undefined, code);
            throw createGithubAuthRequiredError(code);
        }
        resetGithubPullRequestsBackoff();
        return body;
    })();
    inFlightGithubRepositories.set(url, pending);
    try {
        return await pending;
    } finally {
        if (inFlightGithubRepositories.get(url) === pending) {
            inFlightGithubRepositories.delete(url);
        }
    }
}

/**
 * The open pull requests of the signed-in account. While the backoff of a failed earlier answer is in force
 * (see `qaap-github-pull-requests-backoff.ts`), no request is sent: a 401 answers signed out, a 5xx throws.
 */
export async function fetchQaapGithubPullRequests(
    repositories?: readonly string[],
): Promise<QaapGithubPullRequestsResponse> {
    const paused = activeGithubPullRequestsBackoff();
    if (paused?.reason === 'sign-in') {
        return { pullRequests: [], signedIn: false };
    }
    if (paused) {
        throw new QaapUserFacingError(
            nls.localize('qaap/githubPullRequests/temporarilyUnavailable', 'GitHub pull requests are not available right now. Retrying shortly.'),
            503,
            'github_pull_requests_backoff',
        );
    }
    const params = new URLSearchParams({ softAuth: '1' });
    if (repositories?.length) {
        params.set('repos', repositories.join(','));
    }
    const url = `${QAAP_GITHUB_API_PATH}/pull-requests?${params.toString()}`;
    const existing = inFlightGithubPullRequests.get(url);
    if (existing) {
        return existing;
    }
    const pending = (async (): Promise<QaapGithubPullRequestsResponse> => {
        const response = await fetchQaapOrTimeoutError(
            url,
            qaapAuthenticatedFetchInit(),
            QAAP_GITHUB_PULL_REQUESTS_TIMEOUT_MS,
            () => nls.localize(
                'qaap/githubPullRequests/timedOut',
                'Loading GitHub pull requests took too long. Please try again.'
            ),
        );
        if (response.status === 401) {
            recordGithubPullRequestsSignInRequired();
            return { pullRequests: [], signedIn: false };
        }
        if (!response.ok) {
            if (response.status >= 500) {
                recordGithubPullRequestsServerError();
            }
            throw await QaapUserFacingErrors.fromResponse(response, `Failed to load GitHub pull requests (${response.status})`);
        }
        const body = await response.json() as Partial<QaapGithubPullRequestsResponse> & { code?: string };
        if (body.signedIn === false) {
            const code = body.code === QAAP_GITHUB_SIGN_IN_REQUIRED_CODE ? QAAP_GITHUB_SIGN_IN_REQUIRED_CODE : 'session_expired';
            recordGithubPullRequestsSignInRequired(undefined, code);
            return { pullRequests: [], signedIn: false };
        }
        resetGithubPullRequestsBackoff();
        return {
            pullRequests: Array.isArray(body.pullRequests) ? body.pullRequests : [],
            currentRepository: body.currentRepository,
            signedIn: true,
        };
    })();
    inFlightGithubPullRequests.set(url, pending);
    try {
        return await pending;
    } finally {
        if (inFlightGithubPullRequests.get(url) === pending) {
            inFlightGithubPullRequests.delete(url);
        }
    }
}

/** One `#` reference of a repository's pull request list. */
export interface QaapGithubRepositoryPullRequestRef {
    readonly number: number;
    readonly title: string;
    readonly state: 'open' | 'closed' | 'merged';
}

/**
 * The most recently updated pull requests of one repository, any state (the composer's `#` menu). Scoped to the
 * repository on GitHub's side, so other activity of the account never displaces them.
 */
export async function fetchQaapGithubRepositoryPullRequests(
    owner: string,
    repo: string,
): Promise<{ readonly signedIn: boolean; readonly pullRequests: readonly QaapGithubRepositoryPullRequestRef[] }> {
    const params = new URLSearchParams({ owner, repo });
    const response = await fetchQaapOrTimeoutError(
        `${QAAP_GITHUB_API_PATH}/pull-requests/repository?${params.toString()}`,
        qaapAuthenticatedFetchInit(),
        QAAP_GITHUB_PULL_REQUESTS_TIMEOUT_MS,
        () => nls.localize('qaap/githubPullRequests/timedOut', 'Loading GitHub pull requests took too long. Please try again.'),
    );
    if (response.status === 401) {
        return { signedIn: false, pullRequests: [] };
    }
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response, `Failed to load GitHub pull requests (${response.status})`);
    }
    const body = await response.json() as { signedIn?: boolean; pullRequests?: unknown };
    const pullRequests = Array.isArray(body.pullRequests)
        ? body.pullRequests.filter((pr): pr is QaapGithubRepositoryPullRequestRef =>
            !!pr && typeof (pr as QaapGithubRepositoryPullRequestRef).number === 'number' && typeof (pr as QaapGithubRepositoryPullRequestRef).title === 'string')
        : [];
    return { signedIn: body.signedIn !== false, pullRequests };
}

export interface QaapGithubPullRequestSearchRequest {
    readonly state: QaapGithubPullRequestStateFilter;
    readonly view: QaapGithubPullRequestViewFilter;
    readonly page?: number;
    /** Work Hub project repositories (`owner/name`) to include next to the user's own scope. */
    readonly repositories?: readonly string[];
    /** Bypass the backend's short-lived cache (explicit refresh). */
    readonly force?: boolean;
}

/** All pull requests (open, merged, closed) the signed-in user can see, one search page at a time. */
export async function searchQaapGithubPullRequests(request: QaapGithubPullRequestSearchRequest): Promise<QaapGithubPullRequestSearchResponse> {
    const page = request.page ?? 1;
    const paused = activeGithubPullRequestsBackoff();
    if (paused?.reason === 'sign-in') {
        return { pullRequests: [], page, hasMore: false, signedIn: false };
    }
    if (paused && !request.force) {
        throw new QaapUserFacingError(
            nls.localize('qaap/githubPullRequests/temporarilyUnavailable', 'GitHub pull requests are not available right now. Retrying shortly.'),
            503,
            'github_pull_requests_backoff',
        );
    }
    const params = new URLSearchParams({ state: request.state, view: request.view, page: String(page), softAuth: '1' });
    if (request.repositories?.length) {
        params.set('repos', request.repositories.join(','));
    }
    if (request.force) {
        params.set('force', '1');
    }
    const url = `${QAAP_GITHUB_API_PATH}/pull-requests/search?${params.toString()}`;
    const existing = inFlightGithubPullRequestSearch.get(url);
    if (existing) {
        return existing;
    }
    const pending = (async (): Promise<QaapGithubPullRequestSearchResponse> => {
        const response = await fetchQaapOrTimeoutError(
            url,
            qaapAuthenticatedFetchInit(),
            QAAP_GITHUB_PULL_REQUEST_SEARCH_TIMEOUT_MS,
            () => nls.localize(
                'qaap/githubPullRequests/timedOut',
                'Loading GitHub pull requests took too long. Please try again.'
            ),
        );
        if (response.status === 401) {
            recordGithubPullRequestsSignInRequired();
            return { pullRequests: [], page, hasMore: false, signedIn: false };
        }
        const body = await response.json().catch(() => ({})) as Partial<QaapGithubPullRequestSearchResponse> & { error?: string; code?: string };
        if (!response.ok) {
            if (response.status >= 500) {
                recordGithubPullRequestsServerError();
            }
            throw QaapUserFacingErrors.fromBody(JSON.stringify(body), response.status, undefined, `Failed to search GitHub pull requests (${response.status})`);
        }
        if (body.signedIn === false) {
            const code = body.code === QAAP_GITHUB_SIGN_IN_REQUIRED_CODE ? QAAP_GITHUB_SIGN_IN_REQUIRED_CODE : 'session_expired';
            recordGithubPullRequestsSignInRequired(undefined, code);
            return { pullRequests: [], page, hasMore: false, signedIn: false };
        }
        resetGithubPullRequestsBackoff();
        return {
            pullRequests: Array.isArray(body.pullRequests) ? body.pullRequests : [],
            page: typeof body.page === 'number' ? body.page : page,
            hasMore: body.hasMore === true,
            signedIn: true,
            rateLimited: body.rateLimited,
            incompleteResults: body.incompleteResults,
        };
    })();
    inFlightGithubPullRequestSearch.set(url, pending);
    try {
        return await pending;
    } finally {
        if (inFlightGithubPullRequestSearch.get(url) === pending) {
            inFlightGithubPullRequestSearch.delete(url);
        }
    }
}

/** Full detail (branches, diff stats, mergeability, files preview) of one pull request. */
export async function fetchQaapGithubPullRequestDetail(
    owner: string,
    repo: string,
    number: number,
): Promise<QaapGithubPullRequestSummary | undefined> {
    const params = new URLSearchParams({ owner, repo, number: String(number) });
    const response = await fetchQaapOrTimeoutError(
        `${QAAP_GITHUB_API_PATH}/pull-requests/detail?${params.toString()}`,
        qaapAuthenticatedFetchInit(),
        QAAP_GITHUB_LIST_TIMEOUT_MS,
        () => nls.localize('qaap/githubPullRequests/detailTimedOut', 'Loading the pull request took too long.'),
    );
    if (!response.ok) {
        return undefined;
    }
    const body = await response.json().catch(() => ({})) as QaapGithubPullRequestDetailResponse;
    return body.pullRequest;
}

/** What a pull request lookup found: the detail, nothing for the branch, no GitHub session, or a failure. */
export type QaapGithubPullRequestLookup =
    | { readonly kind: 'found'; readonly pullRequest: QaapGithubPullRequestSummary }
    | { readonly kind: 'none' }
    | { readonly kind: 'signed-out' }
    | { readonly kind: 'error'; readonly message: string };

/**
 * Full detail of the pull request `number`, or of the pull request whose head is `branch` (an open one
 * first). Never throws: transport failures come back as `error`.
 */
export async function lookupQaapGithubPullRequest(query: {
    readonly owner: string;
    readonly repo: string;
    readonly number?: number;
    readonly branch?: string;
}): Promise<QaapGithubPullRequestLookup> {
    const params = new URLSearchParams({ owner: query.owner, repo: query.repo });
    const byNumber = query.number !== undefined;
    if (byNumber) {
        params.set('number', String(query.number));
    } else if (query.branch) {
        params.set('branch', query.branch);
    } else {
        return { kind: 'none' };
    }
    const path = byNumber ? 'pull-requests/detail' : 'pull-requests/by-branch';
    try {
        const response = await fetchQaapOrTimeoutError(
            `${QAAP_GITHUB_API_PATH}/${path}?${params.toString()}`,
            qaapAuthenticatedFetchInit(),
            QAAP_GITHUB_LIST_TIMEOUT_MS,
            () => nls.localize('qaap/githubPullRequests/detailTimedOut', 'Loading the pull request took too long.'),
            // The panel answers 503 with "Connect GitHub" and offers Try again, so a gateway answer is not retried here.
            { retryTransient: false },
        );
        if (response.status === 401 || response.status === 503) {
            return { kind: 'signed-out' };
        }
        if (response.status === 404) {
            return { kind: 'none' };
        }
        const body = await response.json().catch(() => ({})) as QaapGithubPullRequestDetailResponse & { error?: string };
        if (!response.ok || !body.pullRequest) {
            return { kind: 'error', message: body.error ?? nls.localize('qaap/githubPullRequests/loadFailed', 'Failed to load the pull request ({0}).', response.status) };
        }
        return { kind: 'found', pullRequest: body.pullRequest };
    } catch (err) {
        return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
    }
}

export async function mergeQaapGithubPullRequest(request: QaapGithubMergePullRequestRequest): Promise<QaapGithubMergePullRequestResponse> {
    // The server already confirms ambiguous outcomes; a client timeout still leaves it unknown.
    const response = await fetchQaapOrTimeoutError(`${QAAP_GITHUB_API_PATH}/pull-requests/merge`, qaapAuthenticatedFetchInit({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
    }), QAAP_GITHUB_MERGE_TIMEOUT_MS, () => nls.localize(
        'qaap/githubMerge/timedOut',
        'Merging the pull request took too long; it may still complete on GitHub. Refresh the pull requests to check before retrying.'
    ));
    const body = await response.json().catch(() => ({})) as Partial<QaapGithubMergePullRequestResponse> & { error?: string };
    if (!response.ok) {
        throw QaapUserFacingErrors.fromBody(JSON.stringify(body), response.status, undefined, `Failed to merge pull request (${response.status})`);
    }
    return body as QaapGithubMergePullRequestResponse;
}

/** The last lines of one GitHub Actions job log. Rejects with a readable message (a sign-in, a missing log, a limit). */
export async function fetchQaapGithubActionsJobLog(owner: string, repo: string, jobId: number): Promise<QaapGithubJobLogResponse> {
    const params = new URLSearchParams({ owner, repo, jobId: String(jobId) });
    const response = await fetchQaapOrTimeoutError(`${QAAP_GITHUB_API_PATH}/actions/job-log?${params.toString()}`, qaapAuthenticatedFetchInit(),
        QAAP_GITHUB_PULL_REQUESTS_TIMEOUT_MS, () => nls.localize('qaap/githubActions/logTimedOut', 'Reading the job log took too long.'));
    const body = await response.json().catch(() => ({})) as Partial<QaapGithubJobLogResponse> & { error?: string };
    if (!response.ok || typeof body.text !== 'string') {
        throw QaapUserFacingErrors.fromBody(JSON.stringify(body), response.status, undefined,
            nls.localize('qaap/githubActions/logUnavailable', 'The job log could not be read ({0}).', String(response.status)));
    }
    return body as QaapGithubJobLogResponse;
}

/** Re-runs only the failed jobs of one workflow run. Rejects with GitHub's reason when it refuses. */
export async function rerunQaapGithubFailedJobs(request: QaapGithubRerunFailedJobsRequest): Promise<void> {
    const response = await fetchQaapOrTimeoutError(`${QAAP_GITHUB_API_PATH}/actions/rerun-failed`, qaapAuthenticatedFetchInit({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
    }), QAAP_GITHUB_MERGE_TIMEOUT_MS, () => nls.localize(
        'qaap/githubActions/rerunTimedOut',
        'Re-running the jobs took too long; GitHub may still start them. Refresh the pull request to check.'
    ));
    if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        throw QaapUserFacingErrors.fromBody(JSON.stringify(body), response.status, undefined,
            nls.localize('qaap/githubActions/rerunUnavailable', 'The failed jobs could not be re-run ({0}).', String(response.status)));
    }
}

/** Every changed file of a pull request with its whole diff. Rejects with a readable message. */
export async function fetchQaapGithubPullRequestFiles(owner: string, repo: string, number: number): Promise<QaapGithubPullRequestFilesResponse> {
    const params = new URLSearchParams({ owner, repo, number: String(number) });
    const response = await fetchQaapOrTimeoutError(`${QAAP_GITHUB_API_PATH}/pull-requests/files?${params.toString()}`, qaapAuthenticatedFetchInit(),
        QAAP_GITHUB_PULL_REQUESTS_TIMEOUT_MS, () => nls.localize('qaap/githubPullRequests/filesTimedOut', 'Loading the changes took too long.'));
    const body = await response.json().catch(() => ({})) as Partial<QaapGithubPullRequestFilesResponse> & { error?: string };
    if (!response.ok || !body.files) {
        throw new Error(body.error ?? nls.localize('qaap/githubPullRequests/filesFailed', 'The changes could not be loaded ({0}).', response.status));
    }
    return { files: body.files, truncated: body.truncated };
}

/** Publishes a comment, a review or a new description on GitHub. Rejects with GitHub's own reason when it refuses. */
export async function writeQaapGithubPullRequest(request: QaapGithubPullRequestWriteRequest): Promise<void> {
    const response = await fetchQaapOrTimeoutError(`${QAAP_GITHUB_API_PATH}/pull-requests/write`, qaapAuthenticatedFetchInit({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
    }), QAAP_GITHUB_LIST_TIMEOUT_MS, () => nls.localize(
        'qaap/githubWrite/timedOut',
        'GitHub took too long to answer; it may still have been published. Check the pull request before sending it again.'
    ));
    if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string; code?: string };
        if (body.code === 'description_changed') {
            throw new Error(nls.localize('qaap/githubWrite/descriptionChanged',
                'The description changed on GitHub meanwhile, so yours was not saved. Copy your text, reopen the pull request and edit it again.'));
        }
        throw QaapUserFacingErrors.fromBody(JSON.stringify(body), response.status, undefined, `GitHub did not accept it (${response.status})`);
    }
}

/**
 * Opens (and clones when missing) a repository workspace. Pass `explicit` only for a user-initiated
 * import: the server refuses to clone a project the user removed unless it is explicit.
 */
export async function openQaapGithubRepository(
    owner: string,
    name: string,
    options: { readonly explicit?: boolean } = {},
): Promise<QaapGithubOpenRepositoryResponse> {
    const url = `${QAAP_GITHUB_API_PATH}/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/open`;
    // POST, not GET: this endpoint clones/pulls to disk, and SameSite=Lax only protects
    // non-GET requests from cross-site initiation.
    const openTimedOut = (): string => nls.localize(
        'qaap/githubOpen/timedOut',
        'Opening the GitHub repository took too long. Please try again.'
    );
    const response = await fetchQaapOrTimeoutError(
        url,
        qaapAuthenticatedFetchInit(options.explicit
            ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ explicit: true }) }
            : { method: 'POST' }),
        QAAP_GITHUB_WORKSPACE_TIMEOUT_MS,
        openTimedOut,
    );
    if (response.status === 504) {
        throw new Error(openTimedOut());
    }
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response, `Failed to open GitHub repository (${response.status})`);
    }
    return response.json() as Promise<QaapGithubOpenRepositoryResponse>;
}

/** Delete this user's on-disk clone of `owner/name` from the VPS. Does not delete the GitHub remote. */
export async function deleteQaapGithubRepository(owner: string, name: string): Promise<void> {
    const url = `${QAAP_GITHUB_API_PATH}/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    const response = await fetchQaapOrTimeoutError(
        url,
        qaapAuthenticatedFetchInit({ method: 'DELETE' }),
        QAAP_GITHUB_DELETE_TIMEOUT_MS,
        () => nls.localize(
            'qaap/githubDelete/timedOut',
            'Removing the repository took too long. Please try again.'
        ),
    );
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response, `Failed to remove repository (${response.status})`);
    }
}

/** Remove the card of the caller's task worktree `slug` from the hub for good (the source clone stays). */
export async function deleteQaapWorktreeProject(slug: string): Promise<void> {
    const response = await fetchQaapOrTimeoutError(
        `${QAAP_GITHUB_API_PATH}/worktrees/${encodeURIComponent(slug)}`,
        qaapAuthenticatedFetchInit({ method: 'DELETE' }),
        QAAP_GITHUB_DELETE_TIMEOUT_MS,
        () => nls.localize(
            'qaap/githubDelete/timedOut',
            'Removing the repository took too long. Please try again.'
        ),
    );
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response, `Failed to remove the worktree (${response.status})`);
    }
}

export async function createQaapGithubRepository(request: QaapGithubCreateRepositoryRequest): Promise<QaapGithubOpenRepositoryResponse> {
    // Creating also clones the new repository into the workspace, so it gets the workspace budget.
    const createTimedOut = (): string => nls.localize(
        'qaap/githubCreate/timedOut',
        'Creating the GitHub repository took too long. It may already exist on GitHub: find it in your repository list and open it, which clones it into your workspace.'
    );
    const response = await fetchQaapOrTimeoutError(`${QAAP_GITHUB_API_PATH}/repositories`, qaapAuthenticatedFetchInit({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
    }), QAAP_GITHUB_WORKSPACE_TIMEOUT_MS, createTimedOut);
    if (response.status === 504) {
        throw new Error(createTimedOut());
    }
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response, `Failed to create GitHub repository (${response.status})`);
    }
    return response.json() as Promise<QaapGithubOpenRepositoryResponse>;
}

/** "New local project": a git folder under the caller's repos root. No GitHub call is made. */
export async function createQaapLocalProject(name: string): Promise<{ name: string; workspaceUri: string }> {
    const response = await fetchQaapOrTimeoutError(`${QAAP_GITHUB_API_PATH}/local-projects`, qaapAuthenticatedFetchInit({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
    }), QAAP_GITHUB_WORKSPACE_TIMEOUT_MS, () => nls.localize('qaap/localProject/timedOut', 'Creating the local project took too long. Try again.'));
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response, `Failed to create local project (${response.status})`);
    }
    return response.json() as Promise<{ name: string; workspaceUri: string }>;
}

export async function cloneQaapGithubRepository(repository: string): Promise<QaapGithubOpenRepositoryResponse> {
    const request: QaapGithubOpenRepositoryRequest = { repository };
    const cloneTimedOut = (): string => nls.localize(
        'qaap/githubClone/timedOut',
        'Cloning the GitHub repository took too long. Check the URL and try again.'
    );
    const response = await fetchQaapOrTimeoutError(
        `${QAAP_GITHUB_API_PATH}/repositories/open`,
        qaapAuthenticatedFetchInit({
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(request),
        }),
        QAAP_GITHUB_WORKSPACE_TIMEOUT_MS,
        cloneTimedOut,
    );
    if (response.status === 504) {
        throw new Error(cloneTimedOut());
    }
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response, `Failed to clone GitHub repository (${response.status})`);
    }
    return response.json() as Promise<QaapGithubOpenRepositoryResponse>;
}

/** A failed Qaap API call that keeps the HTTP status (e.g. 404 from an older backend). */
export class QaapApiRequestError extends Error {
    constructor(message: string, readonly status: number, readonly code?: string, readonly details?: string) {
        super(message);
        this.name = 'QaapApiRequestError';
    }
}

async function readQaapApiError(response: Response, fallback: string): Promise<QaapApiRequestError> {
    const error = await QaapUserFacingErrors.fromResponse(response, fallback);
    return new QaapApiRequestError(error.message, response.status, error.code, error.details);
}

const workspaceJobTimedOut = (): string => nls.localize(
    'qaap/githubWorkspaceJob/timedOut',
    'The server did not answer in time. Check your connection and try again.'
);

/** Start (or join, when the same repository is already importing) a background clone/open job. */
export async function startQaapGithubWorkspaceJob(request: QaapGithubWorkspaceJobRequest): Promise<QaapGithubWorkspaceJob> {
    const response = await fetchQaapOrTimeoutError(
        `${QAAP_GITHUB_API_PATH}/workspace-jobs`,
        qaapAuthenticatedFetchInit({
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(request),
        }),
        QAAP_GITHUB_WORKSPACE_JOB_START_TIMEOUT_MS,
        workspaceJobTimedOut,
    );
    if (!response.ok) {
        throw await readQaapApiError(response, `Failed to start the repository import (${response.status})`);
    }
    return response.json() as Promise<QaapGithubWorkspaceJob>;
}

export async function fetchQaapGithubWorkspaceJob(id: string): Promise<QaapGithubWorkspaceJob> {
    const response = await fetchQaapOrTimeoutError(
        `${QAAP_GITHUB_API_PATH}/workspace-jobs/${encodeURIComponent(id)}`,
        qaapAuthenticatedFetchInit(),
        QAAP_API_REQUEST_TIMEOUT_MS,
        workspaceJobTimedOut,
    );
    if (!response.ok) {
        throw await readQaapApiError(response, `Failed to read the repository import (${response.status})`);
    }
    return response.json() as Promise<QaapGithubWorkspaceJob>;
}

/** Running (and recently finished) imports of the signed-in user, to resume progress after a reload. */
export async function listQaapGithubWorkspaceJobs(): Promise<QaapGithubWorkspaceJob[]> {
    const response = await fetchQaapOrTimeoutError(
        `${QAAP_GITHUB_API_PATH}/workspace-jobs`,
        qaapAuthenticatedFetchInit(),
        QAAP_API_REQUEST_TIMEOUT_MS,
        workspaceJobTimedOut,
    );
    if (!response.ok) {
        throw await readQaapApiError(response, `Failed to list repository imports (${response.status})`);
    }
    const body = await response.json() as QaapGithubWorkspaceJobsResponse;
    return Array.isArray(body.jobs) ? body.jobs : [];
}

export async function cancelQaapGithubWorkspaceJob(id: string): Promise<QaapGithubWorkspaceJob> {
    const response = await fetchQaapOrTimeoutError(
        `${QAAP_GITHUB_API_PATH}/workspace-jobs/${encodeURIComponent(id)}/cancel`,
        qaapAuthenticatedFetchInit({ method: 'POST' }),
        QAAP_API_REQUEST_TIMEOUT_MS,
        workspaceJobTimedOut,
    );
    if (!response.ok) {
        throw await readQaapApiError(response, `Failed to cancel the repository import (${response.status})`);
    }
    return response.json() as Promise<QaapGithubWorkspaceJob>;
}

export async function fetchQaapUserAiSettings(): Promise<Record<string, unknown>> {
    const response = await takeQaapBootPrefetch(QAAP_USER_SETTINGS_API_PATH, QAAP_API_REQUEST_TIMEOUT_MS) ?? await fetchQaapOrTimeoutError(
        QAAP_USER_SETTINGS_API_PATH,
        qaapAuthenticatedFetchInit(),
        QAAP_API_REQUEST_TIMEOUT_MS,
        userSettingsTimedOut,
    );
    if (!response.ok) {
        return {};
    }
    const body = await response.json() as { settings?: Record<string, unknown> };
    return body.settings && typeof body.settings === 'object' ? body.settings : {};
}

/**
 * The per-user AI settings mirror as stored right now, for a read-modify-write. Unlike
 * {@link fetchQaapUserAiSettings} it never consumes the boot prefetch (that belongs to the settings sync)
 * and it throws instead of returning `{}` when the read fails, so a caller never writes back a partial mirror.
 */
export async function fetchQaapUserAiSettingsForUpdate(): Promise<Record<string, unknown>> {
    const response = await fetchQaapOrTimeoutError(
        QAAP_USER_SETTINGS_API_PATH,
        qaapAuthenticatedFetchInit(),
        QAAP_API_REQUEST_TIMEOUT_MS,
        userSettingsTimedOut,
    );
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response, `Failed to read AI settings (${response.status})`);
    }
    const body = await response.json() as { settings?: Record<string, unknown> };
    if (!body.settings || typeof body.settings !== 'object' || Array.isArray(body.settings)) {
        throw new Error('The AI settings response has no settings object.');
    }
    return body.settings;
}

/** One plan of the Starter / Pro catalog, as the backend snapshot reports it. */
export interface QaapBillingPlanSnapshot {
    readonly id: string;
    readonly priceUsdMonthly: number;
    readonly memoryOptionsGb: ReadonlyArray<number>;
    readonly defaultMemoryGb: number;
    readonly cpuLimit: number;
    readonly storageGb: number;
    readonly maxActiveRepos: number;
    readonly maxConcurrentAgents: number;
    readonly idlePauseMinutes: number;
}

/** Signed-in billing snapshot (account, plan allowances, catalog, checkout availability). */
export interface QaapBillingApiResponse {
    readonly account: {
        readonly login: string;
        readonly planId: string;
        readonly updatedAt: string;
        readonly provider?: string;
        readonly customerId?: string;
        readonly subscriptionId?: string;
        /** Last applied subscription status (`active`, `past_due`, `canceled`, `pending`). */
        readonly subscriptionStatus?: string;
        readonly subscriptionEventAt?: number;
    };
    readonly entitlements: {
        readonly planId: string;
        readonly priceUsdMonthly: number;
        readonly memoryOptionsGb: ReadonlyArray<number>;
        readonly defaultMemoryGb: number;
        readonly cpuLimit: number;
        readonly storageGb: number;
        readonly maxActiveRepos: number;
        readonly maxConcurrentAgents: number;
        readonly idlePauseMinutes: number;
    };
    readonly catalog: {
        readonly plans: ReadonlyArray<QaapBillingPlanSnapshot>;
    };
    readonly checkout?: {
        readonly checkoutEnabled: boolean;
        readonly devActivateEnabled: boolean;
        readonly payablePlanIds: ReadonlyArray<string>;
    };
}

export async function fetchQaapBilling(): Promise<QaapBillingApiResponse | undefined> {
    const response = await fetchQaapOrTimeoutError(
        QAAP_BILLING_API_PATH,
        qaapAuthenticatedFetchInit(),
        QAAP_API_REQUEST_TIMEOUT_MS,
        billingTimedOut,
    );
    if (!response.ok) {
        return undefined;
    }
    return response.json() as Promise<QaapBillingApiResponse>;
}

export async function createQaapBillingCheckout(planId: 'starter' | 'pro'): Promise<{ url: string }> {
    const response = await fetchQaapOrTimeoutError(QAAP_BILLING_CHECKOUT_API_PATH, qaapAuthenticatedFetchInit({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId }),
    }), QAAP_BILLING_CHECKOUT_TIMEOUT_MS, billingTimedOut);
    const body = await response.json().catch(() => ({})) as {
        url?: string;
        error?: string;
        message?: string;
        devActivateEnabled?: boolean;
    };
    if (!response.ok || !body.url) {
        const error = new QaapUserFacingError(
            QaapUserFacingErrors.parse(JSON.stringify(body), response.status, undefined, `Checkout failed (${response.status})`).message,
            response.status
        ) as Error & {
            code?: string;
            devActivateEnabled?: boolean;
        };
        error.code = body.error;
        error.devActivateEnabled = body.devActivateEnabled;
        throw error;
    }
    return { url: body.url };
}

/** Apply a completed hosted checkout (its id from the return URL) to the signed-in account (idempotent with the webhook). */
export async function confirmQaapBillingCheckout(checkoutId: string): Promise<QaapBillingApiResponse | undefined> {
    const response = await fetchQaapOrTimeoutError(QAAP_BILLING_CONFIRM_CHECKOUT_API_PATH, qaapAuthenticatedFetchInit({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ checkoutId }),
    }), QAAP_BILLING_CHECKOUT_TIMEOUT_MS, billingTimedOut);
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response, `Confirm checkout failed (${response.status})`);
    }
    return response.json() as Promise<QaapBillingApiResponse>;
}

/** Cancels the signed-in account's subscription; resolves with the re-read billing snapshot. */
export async function cancelQaapBillingSubscription(): Promise<QaapBillingApiResponse> {
    const response = await fetchQaapOrTimeoutError(QAAP_BILLING_CANCEL_API_PATH, qaapAuthenticatedFetchInit({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
    }), QAAP_BILLING_CHECKOUT_TIMEOUT_MS, billingTimedOut);
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response, `Cancel subscription failed (${response.status})`);
    }
    return response.json() as Promise<QaapBillingApiResponse>;
}

/** Card on file reported by the payment provider. */
export interface QaapBillingCardSummary {
    readonly brand?: string;
    readonly last4: string;
    readonly expiryMonth?: number;
    readonly expiryYear?: number;
}

/** One payment of the subscription. */
export interface QaapBillingInvoiceSummary {
    readonly id: string;
    readonly date: string;
    readonly totalAmount: number;
    readonly currency: string;
    readonly status: string;
    /** Tax included in `totalAmount`, in the same currency. */
    readonly taxAmount?: number;
    /** Same-origin address of the PDF receipt; absent when there is none. */
    readonly pdfPath?: string;
}

/** Read-only billing details; a part the provider could not supply is absent. */
export interface QaapBillingDetailsResponse {
    /** Bytes the user's projects take; absent from older servers, on the desktop and while it is being measured. */
    readonly storageUsedBytes?: number;
    readonly renewsAt?: string;
    /** The paid period ends here and does not renew. */
    readonly endsAt?: string;
    /** The payment provider's page for this subscription: card, receipts and cancellation. */
    readonly manageUrl?: string;
    readonly paymentMethod?: QaapBillingCardSummary;
    readonly invoices?: ReadonlyArray<QaapBillingInvoiceSummary>;
}

/** Renewal date, card on file and invoices of the signed-in user; `undefined` when they cannot be read. */
export async function fetchQaapBillingDetails(): Promise<QaapBillingDetailsResponse | undefined> {
    const response = await fetchQaapOrTimeoutError(
        QAAP_BILLING_DETAILS_API_PATH,
        qaapAuthenticatedFetchInit(),
        QAAP_BILLING_CHECKOUT_TIMEOUT_MS,
        billingTimedOut,
    );
    if (!response.ok) {
        return undefined;
    }
    return response.json() as Promise<QaapBillingDetailsResponse>;
}

/** Container memory choice of one repository (`repo` is `owner/name`); the plan decides the allowed values. */
export async function fetchQaapProjectResources(repo: string): Promise<QaapProjectResourcesResponse | undefined> {
    const response = await fetchQaapOrTimeoutError(
        `${QAAP_PROJECT_RESOURCES_API_PATH}?repo=${encodeURIComponent(repo)}`,
        qaapAuthenticatedFetchInit(),
        QAAP_API_REQUEST_TIMEOUT_MS,
        billingTimedOut,
    );
    if (!response.ok) {
        return undefined;
    }
    return response.json() as Promise<QaapProjectResourcesResponse>;
}

/** Saves the container memory for one repository; rejects values the owner's plan does not include. */
export async function saveQaapProjectResources(
    request: QaapProjectResourcesUpdateRequest,
): Promise<QaapProjectResourcesResponse> {
    const response = await fetchQaapOrTimeoutError(QAAP_PROJECT_RESOURCES_API_PATH, qaapAuthenticatedFetchInit({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
    }), QAAP_API_REQUEST_TIMEOUT_MS, billingTimedOut);
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response, `Save workspace memory failed (${response.status})`);
    }
    return response.json() as Promise<QaapProjectResourcesResponse>;
}

export async function activateQaapBillingPlanDev(
    planId: 'free' | 'starter' | 'pro',
): Promise<QaapBillingApiResponse | undefined> {
    const response = await fetchQaapOrTimeoutError(QAAP_BILLING_DEV_ACTIVATE_API_PATH, qaapAuthenticatedFetchInit({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId }),
    }), QAAP_API_REQUEST_TIMEOUT_MS, billingTimedOut);
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response, `Dev activate failed (${response.status})`);
    }
    return fetchQaapBilling();
}

export async function putQaapUserAiSettings(settings: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await fetchQaapOrTimeoutError(QAAP_USER_SETTINGS_API_PATH, qaapAuthenticatedFetchInit({
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings }),
    }), QAAP_API_REQUEST_TIMEOUT_MS, userSettingsTimedOut);
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response, `Failed to save AI settings (${response.status})`);
    }
    const body = await response.json() as { settings?: Record<string, unknown> };
    return body.settings && typeof body.settings === 'object' ? body.settings : settings;
}

/**
 * Cancelable window event that asks the desktop app to sign in with GitHub without leaving the page. The
 * Work Hub handles it (device flow in the system browser) and calls `preventDefault()`.
 */
export const QAAP_DESKTOP_GITHUB_SIGN_IN_EVENT = 'qaap-desktop-github-sign-in';

/**
 * Starts "Sign in with GitHub". Web: navigates to the OAuth start route (the callback brings the page back).
 * Desktop (Electron): never navigates the app window, which would drop its state and load GitHub inside the
 * app; it asks the desktop sign-in handler instead, which completes the sign-in in the system browser. The same handler
 * takes it in a browser page of the desktop backend, which has no web OAuth.
 */
export function startGithubOAuth(): void {
    const request = new window.CustomEvent(QAAP_DESKTOP_GITHUB_SIGN_IN_EVENT, { cancelable: true });
    if (!window.dispatchEvent(request)) {
        return;
    }
    if (environment.electron.is()) {
        console.warn('[qaap] GitHub sign-in is not available in this desktop window: no sign-in handler is installed.');
        return;
    }
    QaapGithubOAuthNavigation.assign(QAAP_GITHUB_OAUTH_START_PATH);
}

/** Page navigation of the web sign-in; a seam so tests can observe it (jsdom's `location` cannot be stubbed). */
export const QaapGithubOAuthNavigation = {
    assign(url: string): void {
        window.location.assign(url);
    },
};

export async function signOutQaapAuth(): Promise<void> {
    try {
        await fetchQaapWithTimeout(`${QAAP_AUTH_API_PATH}/signout`, qaapAuthenticatedFetchInit({ method: 'POST' }), QAAP_AUTH_REQUEST_TIMEOUT_MS);
    } catch {
        /* still clear local session */
    }
    invalidateQaapAuthConfigCache();
    qaapDesktopGithubCredential = undefined;
    clearQaapAuthSession();
    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('qaap-mobile-projects-cache-clear'));
    }
}

let qaapDesktopGithubCredential: QaapAuthSessionGithubCredential | undefined;
/** Whether the server already said if there is a GitHub account; until then nobody should be asked to connect one. */
let qaapGithubAccountRead = false;

/**
 * Desktop without a Qaap GitHub session: the source and GitHub user of the user's own credential (gh,
 * `GH_TOKEN`) that serves the Work Hub's GitHub data, from the last `/auth/session`. Never a token; memory only.
 */
export function readQaapDesktopGithubCredential(): QaapAuthSessionGithubCredential | undefined {
    return qaapDesktopGithubCredential;
}

/**
 * Whether the app shows a GitHub account: the one the user signed in with, or on the desktop the one of `gh` / `GH_TOKEN`.
 * Either can be signed out of. Local mode without any has nobody signed in.
 */
export function isQaapGithubAccountConnected(): boolean {
    return !!readQaapAccountUser() || !!qaapDesktopGithubCredential;
}

/** Whether to ask for a GitHub account: there is none, and that is known. The app opens before the server answers. */
export function isQaapGithubAccountMissing(): boolean {
    return qaapGithubAccountRead && !isQaapGithubAccountConnected();
}

/**
 * Reads the desktop GitHub credential from `/auth/session` without touching the stored Qaap session. The desktop app
 * runs in local (skip-auth) mode, where the startup never syncs the session, so without this the Profile and every
 * other surface that follows the credential showed "Not signed in" although `gh` was signed in. Fires
 * `qaap-auth-session-changed` when the GitHub account changed or is first known to be missing; resolves with the current credential.
 */
export async function refreshQaapDesktopGithubCredential(): Promise<QaapAuthSessionGithubCredential | undefined> {
    const session = await fetchQaapAuthSession().catch(() => undefined);
    if (!session) {
        return qaapDesktopGithubCredential;
    }
    const next = session.signedIn && session.githubCredential?.user?.login ? session.githubCredential : undefined;
    const firstRead = !qaapGithubAccountRead && session.signedIn;
    qaapGithubAccountRead ||= session.signedIn;
    const changed = firstRead && !next && !readQaapAccountUser()
        || next?.user.login !== qaapDesktopGithubCredential?.user.login
        || next?.user.avatarUrl !== qaapDesktopGithubCredential?.user.avatarUrl;
    qaapDesktopGithubCredential = next;
    if (changed && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('qaap-auth-session-changed'));
    }
    return next;
}

/** Apply server session to local storage; returns true when signed in. */
export async function syncQaapAuthSessionFromServer(config?: QaapAuthConfigResponse): Promise<boolean> {
    const resolvedConfig = config ?? await fetchQaapAuthConfig().catch(() => ({ skipAuth: false, githubOAuth: false }));
    const session = await fetchQaapAuthSession();
    qaapGithubAccountRead ||= session.signedIn;
    qaapDesktopGithubCredential = session.signedIn && session.githubCredential?.user?.login ? session.githubCredential : undefined;
    if (!session.signedIn || !session.user) {
        if (!resolvedConfig.skipAuth) {
            clearQaapAuthSession();
        }
        return false;
    }
    writeQaapAuthSession(session.user.provider as QaapAuthProvider, session.user);
    return true;
}

/** True while the URL still carries OAuth return params (before {@link consumeQaapOAuthReturnFromUrl}). */
export function peekQaapOAuthReturnFromUrl(): 'github' | 'error' | undefined {
    if (typeof window === 'undefined') {
        return undefined;
    }
    const params = new URLSearchParams(window.location.search);
    if (params.has('qaap_oauth_error')) {
        return 'error';
    }
    if (params.get('qaap_oauth') === 'github') {
        return 'github';
    }
    return undefined;
}

/** Remove login gate DOM/CSS so the workbench is visible again. */
export function revealQaapWorkbenchAfterAuth(): void {
    if (typeof document === 'undefined') {
        return;
    }
    document.body.classList.remove('qaap-login-active');
    document.getElementById('qaap-login-host')?.remove();
}

/**
 * Clean OAuth query params from the URL. When `clearHash` is true (fresh GitHub sign-in),
 * drop the hash so Theia does not boot into a stale workspace route before the shell is ready.
 */
export function stripQaapOAuthParamsFromUrl(clearHash = false, forceEmptyWindow = false): void {
    if (typeof window === 'undefined') {
        return;
    }
    const url = new URL(window.location.href);
    url.searchParams.delete('qaap_oauth');
    url.searchParams.delete('qaap_oauth_error');
    if (forceEmptyWindow) {
        url.hash = '!empty';
    } else if (clearHash) {
        url.hash = '';
    }
    window.history.replaceState({}, '', url.pathname + url.search + url.hash);
}

/** Sync session after GitHub redirect; reveal IDE and normalize the URL when successful. */
export async function completeQaapGithubOAuthReturn(): Promise<boolean> {
    if (peekQaapOAuthReturnFromUrl() !== 'github') {
        return false;
    }
    invalidateQaapAuthConfigCache();
    const ok = await syncQaapAuthSessionFromServer().catch(() => false);
    consumeQaapOAuthReturnFromUrl();
    if (ok) {
        revealQaapWorkbenchAfterAuth();
        // Keep #!empty from the OAuth redirect; only strip query params so workspace restore stays stable.
        stripQaapOAuthParamsFromUrl(false);
    }
    return ok;
}

/** Backend-provided machine-readable reason for the last failed OAuth callback. */
export function peekQaapOAuthErrorReasonFromUrl(): string | undefined {
    if (typeof window === 'undefined') {
        return undefined;
    }
    const reason = new URLSearchParams(window.location.search).get('qaap_oauth_reason');
    return reason && reason.length > 0 ? reason : undefined;
}

export function consumeQaapOAuthReturnFromUrl(): 'github' | 'error' | undefined {
    if (typeof window === 'undefined') {
        return undefined;
    }
    const params = new URLSearchParams(window.location.search);
    if (params.has('qaap_oauth_error')) {
        const next = new URL(window.location.href);
        next.searchParams.delete('qaap_oauth_error');
        next.searchParams.delete('qaap_oauth_reason');
        window.history.replaceState({}, '', next.pathname + next.search + next.hash);
        return 'error';
    }
    const provider = params.get('qaap_oauth');
    if (provider === 'github') {
        const next = new URL(window.location.href);
        next.searchParams.delete('qaap_oauth');
        window.history.replaceState({}, '', next.pathname + next.search + next.hash);
        return 'github';
    }
    return undefined;
}
