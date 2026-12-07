// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createSign } from 'crypto';
import * as fs from 'fs';
import { injectable } from '@theia/core/shared/inversify';
import { resolveGithubApiBaseUrl } from '@theia/qaap-shared-core/lib/node/qaap-github-api';
import {
    QAAP_SELF_REPAIR_LABEL,
    qaapSelfRepairFingerprint,
    qaapSelfRepairIssueBody,
    qaapSelfRepairIssueTitle,
    qaapSelfRepairOccurrenceComment,
    type QaapSelfRepairReport,
} from './qaap-self-repair-report';

/** `owner/name` of Qaap's own repository; unset turns "Qaap repair" issues off. */
export const QAAP_SELF_REPAIR_REPO_ENV = 'QAAP_SELF_REPAIR_REPO';
/** GitHub App with Issues: read & write, installed on that repository. */
export const QAAP_SELF_REPAIR_APP_ID_ENV = 'QAAP_SELF_REPAIR_GITHUB_APP_ID';
/** The App's private key (PEM; `\n` escapes accepted), or {@link QAAP_SELF_REPAIR_APP_PRIVATE_KEY_FILE_ENV}. */
export const QAAP_SELF_REPAIR_APP_PRIVATE_KEY_ENV = 'QAAP_SELF_REPAIR_GITHUB_APP_PRIVATE_KEY';
export const QAAP_SELF_REPAIR_APP_PRIVATE_KEY_FILE_ENV = 'QAAP_SELF_REPAIR_GITHUB_APP_PRIVATE_KEY_FILE';
/** Alternative to the App: a token allowed to write issues on that repository only. */
export const QAAP_SELF_REPAIR_TOKEN_ENV = 'QAAP_SELF_REPAIR_GITHUB_TOKEN';

/** Upper bound of open `qaap-repair` issue pages read at startup (100 per page). */
export const QAAP_SELF_REPAIR_MAX_ISSUE_PAGES = 20;

/** A fingerprint writes to GitHub at most once per window; occurrences in between are counted and noted next time. */
export const QAAP_SELF_REPAIR_WRITE_WINDOW_MS = 60 * 60 * 1000;

export type QaapSelfRepairFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{
    readonly ok: boolean;
    readonly status: number;
    json(): Promise<unknown>;
}>;

interface FingerprintState {
    issueNumber?: number;
    lastWriteAt?: number;
    /** Occurrences seen since the last write. */
    pending: number;
}

/**
 * Files "Qaap repair" reports as issues in Qaap's own repository, one issue per fingerprint (found again through the
 * hidden marker in its body), with later occurrences added as throttled comments. It runs where the GitHub credentials
 * live: the control plane, or a single backend; tenant backends only queue reports.
 */
@injectable()
export class QaapSelfRepairReporter {

    protected fetchImpl: QaapSelfRepairFetch = (url, init) => fetch(url, init);
    protected readonly fingerprints = new Map<string, FingerprintState>();
    protected installationToken: { value: string; expiresAt: number } | undefined;
    protected openIssuesLoaded = false;

    isConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
        return !!this.repository(env)
            && (!!env[QAAP_SELF_REPAIR_TOKEN_ENV]?.trim() || (!!env[QAAP_SELF_REPAIR_APP_ID_ENV]?.trim() && !!this.privateKey(env)));
    }

    /** Files every report; never throws (a failure is logged and later reports try again). */
    async file(reports: readonly QaapSelfRepairReport[], now = Date.now()): Promise<void> {
        if (reports.length === 0 || !this.isConfigured()) {
            return;
        }
        for (const report of reports) {
            try {
                await this.fileOne(report, now);
            } catch (error) {
                console.warn(`[qaap-self-repair] could not file a report: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }

    protected async fileOne(report: QaapSelfRepairReport, now: number): Promise<void> {
        const fingerprint = qaapSelfRepairFingerprint(report);
        const repo = this.repository()!;
        await this.loadOpenIssues(repo);
        const state = this.fingerprints.get(fingerprint) ?? { pending: 0 };
        this.fingerprints.set(fingerprint, state);
        state.pending++;
        if (state.lastWriteAt !== undefined && now - state.lastWriteAt < QAAP_SELF_REPAIR_WRITE_WINDOW_MS) {
            return;
        }
        if (state.issueNumber === undefined) {
            const created = await this.request<{ number: number }>('POST', `/repos/${repo.owner}/${repo.name}/issues`, {
                title: qaapSelfRepairIssueTitle(report),
                body: qaapSelfRepairIssueBody(report, fingerprint),
                labels: [QAAP_SELF_REPAIR_LABEL],
            });
            state.issueNumber = created.number;
        } else {
            await this.request('POST', `/repos/${repo.owner}/${repo.name}/issues/${state.issueNumber}/comments`, {
                body: qaapSelfRepairOccurrenceComment(report, state.pending),
            });
        }
        state.lastWriteAt = now;
        state.pending = 0;
    }

    /** Once per process: maps the open `qaap-repair` issues back to their fingerprints, so a restart reuses them. */
    protected async loadOpenIssues(repo: { owner: string; name: string }): Promise<void> {
        if (this.openIssuesLoaded) {
            return;
        }
        // Every page: a fingerprint missed here would get a duplicate issue after a restart.
        for (let page = 1; page <= QAAP_SELF_REPAIR_MAX_ISSUE_PAGES; page++) {
            const issues = await this.request<Array<{ number: number; body?: string | null; pull_request?: unknown }>>(
                'GET', `/repos/${repo.owner}/${repo.name}/issues?state=open&labels=${QAAP_SELF_REPAIR_LABEL}&per_page=100&page=${page}`);
            const list = Array.isArray(issues) ? issues : [];
            for (const issue of list) {
                const match = issue.pull_request ? undefined : /<!-- qaap-repair:([a-f0-9]{16}) -->/.exec(issue.body ?? '');
                if (match) {
                    const state = this.fingerprints.get(match[1]) ?? { pending: 0 };
                    state.issueNumber ??= issue.number;
                    this.fingerprints.set(match[1], state);
                }
            }
            if (list.length < 100) {
                break;
            }
        }
        this.openIssuesLoaded = true;
    }

    protected async request<T>(method: string, path: string, body?: unknown): Promise<T> {
        const token = await this.accessToken();
        const response = await this.fetchImpl(`${resolveGithubApiBaseUrl()}${path}`, {
            method,
            headers: {
                ...this.githubHeaders(token),
                ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        if (!response.ok) {
            throw new Error(`GitHub ${method} ${path.split('?')[0]} answered ${response.status}`);
        }
        return await response.json() as T;
    }

    /** The static token, else an App installation token (cached until shortly before it expires). */
    protected async accessToken(now = Date.now()): Promise<string> {
        const token = process.env[QAAP_SELF_REPAIR_TOKEN_ENV]?.trim();
        if (token) {
            return token;
        }
        if (this.installationToken && this.installationToken.expiresAt - 5 * 60 * 1000 > now) {
            return this.installationToken.value;
        }
        const repo = this.repository()!;
        const headers = this.githubHeaders(this.appJwt(now));
        const base = resolveGithubApiBaseUrl();
        const installation = await this.fetchImpl(`${base}/repos/${repo.owner}/${repo.name}/installation`, { method: 'GET', headers });
        if (!installation.ok) {
            throw new Error(`the GitHub App is not installed on ${repo.owner}/${repo.name} (${installation.status})`);
        }
        const { id } = await installation.json() as { id: number };
        const created = await this.fetchImpl(`${base}/app/installations/${id}/access_tokens`, { method: 'POST', headers });
        if (!created.ok) {
            throw new Error(`could not get an installation token (${created.status})`);
        }
        const { token: value, expires_at: expiresAt } = await created.json() as { token: string; expires_at: string };
        this.installationToken = { value, expiresAt: Date.parse(expiresAt) || now + 50 * 60 * 1000 };
        return value;
    }

    protected githubHeaders(bearer: string): Record<string, string> {
        return {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${bearer}`,
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'qaap-self-repair',
        };
    }

    /** RS256 App JWT, valid ten minutes (issued a minute in the past for clock drift), as GitHub requires. */
    protected appJwt(now: number): string {
        const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
        const issuedAt = Math.floor(now / 1000) - 60;
        const appId = process.env[QAAP_SELF_REPAIR_APP_ID_ENV]!.trim();
        const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: issuedAt, exp: issuedAt + 600, iss: appId })}`;
        const signature = createSign('RSA-SHA256').update(unsigned).sign(this.privateKey()!).toString('base64url');
        return `${unsigned}.${signature}`;
    }

    protected privateKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
        const inline = env[QAAP_SELF_REPAIR_APP_PRIVATE_KEY_ENV]?.trim();
        if (inline) {
            return inline.replace(/\\n/g, '\n');
        }
        const file = env[QAAP_SELF_REPAIR_APP_PRIVATE_KEY_FILE_ENV]?.trim();
        if (!file) {
            return undefined;
        }
        try {
            return fs.readFileSync(file, 'utf8');
        } catch {
            return undefined;
        }
    }

    protected repository(env: NodeJS.ProcessEnv = process.env): { owner: string; name: string } | undefined {
        const match = /^([\w.-]+)\/([\w.-]+)$/.exec(env[QAAP_SELF_REPAIR_REPO_ENV]?.trim() ?? '');
        return match ? { owner: match[1], name: match[2] } : undefined;
    }
}
