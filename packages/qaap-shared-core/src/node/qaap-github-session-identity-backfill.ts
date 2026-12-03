// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { QaapAuthSessionUser } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { fetchGithubUser } from './qaap-github-api';
import { QaapGithubSessionStore, type QaapGithubStoredSession } from './qaap-github-session-store';

/**
 * Gives a GitHub session created before account ids were stored its `githubId`, without a new sign-in.
 *
 * Nothing in the stored-session path already calls `GET /user`, so the first authenticated request that
 * finds such a session schedules one lookup here ({@link schedule}, from `QaapGithubAuthGuard.authenticate`).
 * It runs in the background: the request that triggered it is never delayed or failed by it, and a failed
 * lookup (revoked token, GitHub down) only means the next attempt waits {@link retryAfterMs}. Until the id
 * is stored, consumers see `QaapAuthSessionUser.stableGithubId` as `undefined` and ask the user to sign in.
 */
@injectable()
export class QaapGithubSessionIdentityBackfill {

    @inject(QaapGithubSessionStore)
    protected readonly sessions: QaapGithubSessionStore;

    /** Minimum time between two lookups for the same session, whatever the outcome of the first. */
    protected readonly retryAfterMs = 10 * 60 * 1000;

    /** Lookups running at once across all sessions, so a restart with many old sessions does not burst GitHub. */
    protected readonly maxConcurrent = 4;

    protected readonly maxTrackedSessions = 1000;

    protected readonly inFlight = new Set<string>();

    /** Session id -> earliest time of its next lookup. */
    protected readonly nextAttemptAt = new Map<string, number>();

    /** Fire and forget: never throws and never rejects. */
    schedule(sessionId: string, session: QaapGithubStoredSession, now: number = Date.now()): void {
        if (session.user.provider !== 'github' || !session.accessToken
            || QaapAuthSessionUser.isValidGithubId(session.user.githubId)
            || this.inFlight.has(sessionId) || this.inFlight.size >= this.maxConcurrent
            || (this.nextAttemptAt.get(sessionId) ?? 0) > now) {
            return;
        }
        this.rememberAttempt(sessionId, now);
        this.inFlight.add(sessionId);
        this.backfill(sessionId, session.accessToken, session.user.login).catch(() => undefined).finally(() => this.inFlight.delete(sessionId));
    }

    /** Resolves once the lookups started so far finished; for tests. */
    async idle(): Promise<void> {
        while (this.inFlight.size > 0) {
            await new Promise(resolve => setImmediate(resolve));
        }
    }

    protected async backfill(sessionId: string, accessToken: string, expectedLogin: string): Promise<void> {
        let user: QaapAuthSessionUser;
        try {
            user = await this.fetchUser(accessToken);
        } catch {
            return; // retried after `retryAfterMs`; the error text could carry request details, so it is not logged
        }
        // The id is only recorded for the account the session was created for. A token that now answers as another
        // login (a renamed account, or a login that was reassigned) must not bind this session to that account's id.
        // The attempt stays on the normal backoff, so a mismatch is retried at most once per `retryAfterMs`.
        if (user.login.trim().toLowerCase() !== expectedLogin.trim().toLowerCase()) {
            console.warn(`[qaap-auth] Not recording the GitHub account id of session ${sessionId}: the token no longer belongs to the signed-in login.`);
            return;
        }
        if (QaapAuthSessionUser.isValidGithubId(user.githubId) && this.sessions.setSessionGithubId(sessionId, user.githubId)) {
            this.nextAttemptAt.delete(sessionId);
        }
    }

    /** `GET /user` with the session's token; a seam for tests. */
    protected fetchUser(accessToken: string): Promise<QaapAuthSessionUser> {
        return fetchGithubUser(accessToken);
    }

    protected rememberAttempt(sessionId: string, now: number): void {
        if (this.nextAttemptAt.size >= this.maxTrackedSessions) {
            for (const [id, at] of this.nextAttemptAt) {
                if (at <= now) {
                    this.nextAttemptAt.delete(id);
                }
            }
            if (this.nextAttemptAt.size >= this.maxTrackedSessions) {
                const oldest = this.nextAttemptAt.keys().next().value;
                if (oldest !== undefined) {
                    this.nextAttemptAt.delete(oldest);
                }
            }
        }
        this.nextAttemptAt.set(sessionId, now + this.retryAfterMs);
    }
}
