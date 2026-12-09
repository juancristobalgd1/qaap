// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, named, optional } from '@theia/core/shared/inversify';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import { QAAP_SKIP_AUTH_USER_LOGIN } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QaapAuthSessionUser } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { QaapGithubSessionStore } from '@theia/qaap-shared-core/lib/node/qaap-github-session-store';
import { fetchGithubPullRequestNumberForBranch, GithubApiError } from '@theia/qaap-shared-core/lib/node/qaap-github-api';
import type { QaapRelayedExternalTaskOutboxEntry, QaapRelayedExternalTaskSourceId } from '../common/qaap-external-task';
import { QaapExternalTaskDispatcher, type QaapExternalTaskRequester } from './qaap-external-task-dispatcher';
import { isQaapExternalTaskSourceEnabled } from './qaap-external-task-flags';
import {
    QAAP_EXTERNAL_INTEGRATION_MAX_REPLIES_PER_HANDLE,
    type QaapExternalIntegrationOpenTask,
    type QaapExternalIntegrationOwner,
    type QaapExternalIntegrationStore,
} from './qaap-external-integration-store';
import { QaapTaskPullRequestService } from './qaap-task-pull-request-service';

/**
 * A status the control plane will post, rebuilt from the tenant's report: only the kind, a pull request number it
 * confirmed with GitHub, and the attention flag survive. No text or URL from the tenant reaches a source.
 */
export type QaapRelayedExternalTaskReply =
    | { readonly kind: 'pull-request'; readonly number: number; readonly url: string; readonly needsAttention: boolean }
    | { readonly kind: 'no-changes' | 'failed' | 'blocked' | 'needs-sign-in' | 'awaiting-consent' };

export const QaapRelayedExternalTaskPublisher = Symbol('QaapRelayedExternalTaskPublisher');

/** One relayed source's way to answer in its origin (Linear agent activities, Slack thread messages). */
export interface QaapRelayedExternalTaskPublisher {
    readonly source: QaapRelayedExternalTaskSourceId;
    /** The integration store the source keeps its handles in (the relay reads and records through it). */
    store(): QaapExternalIntegrationStore;
    /** Posts one reply; `false` to retry on the next poll (the source could not be reached). */
    publish(task: QaapExternalIntegrationOpenTask, reply: QaapRelayedExternalTaskReply): Promise<boolean>;
    /** Shows the task is still running (Linear marks a silent session stale). */
    keepAlive(task: QaapExternalIntegrationOpenTask): Promise<void>;
}

/** Tells the relay a tenant is about to be paused or stopped (the reaper), so its outbox is collected first. */
export const QaapTenantIdleListener = Symbol('QaapTenantIdleListener');
export interface QaapTenantIdleListener {
    beforeTenantIdle(login: string): Promise<void>;
}

const POLL_INTERVAL_MS = 15_000;
const KEEP_ALIVE_EVERY_MS = 10 * 60 * 1000;
const STATUS_KINDS: ReadonlySet<string> = new Set(['pull-request', 'no-changes', 'failed', 'blocked', 'needs-sign-in', 'awaiting-consent']);

/**
 * The way back for relayed sources (doc/qaap-external-task-linear.md, "Vuelta"): every 15 s, for each login with an open
 * handle whose backend is running, read its outbox, validate each entry against what the control plane itself recorded
 * when it handed the trigger over, post through the source's publisher, record it, then acknowledge.
 *
 * The tenant is untrusted here (the agent shares its container): an entry is dropped unless its handle was issued to
 * that same login and the conversation matches; a pull request is announced only after GitHub confirms, with the
 * requester's token, that it exists in the bound repository on that conversation's branch; every handle has a reply cap.
 * The worst a compromised tenant can do is misreport the state of its own tasks.
 */
@injectable()
export class QaapExternalTaskRelay implements BackendApplicationContribution, QaapTenantIdleListener {

    @inject(QaapExternalTaskDispatcher)
    protected readonly dispatcher: QaapExternalTaskDispatcher;

    @inject(QaapGithubSessionStore)
    protected readonly sessions: QaapGithubSessionStore;

    @inject(QaapTaskPullRequestService)
    protected readonly pullRequests: QaapTaskPullRequestService;

    @inject(ContributionProvider) @named(QaapRelayedExternalTaskPublisher) @optional()
    protected readonly publisherProvider: ContributionProvider<QaapRelayedExternalTaskPublisher> | undefined;

    /** The GitHub call, swappable in specs. */
    protected pullRequestForBranch: typeof fetchGithubPullRequestNumberForBranch = fetchGithubPullRequestNumberForBranch;

    protected now: () => number = Date.now;

    protected timer: ReturnType<typeof setInterval> | undefined;
    protected readonly polling = new Map<string, Promise<void>>();

    initialize(): void {
        if (!this.enabledPublishers().length) {
            return;
        }
        this.timer = setInterval(() => void this.pollAll(), POLL_INTERVAL_MS);
        this.timer.unref?.();
    }

    onStop(): void {
        if (this.timer) {
            clearInterval(this.timer);
        }
    }

    async beforeTenantIdle(login: string): Promise<void> {
        await this.poll(login);
    }

    async pollAll(): Promise<void> {
        const logins = new Set<string>();
        for (const publisher of this.enabledPublishers()) {
            for (const login of publisher.store().listOpenLogins()) {
                logins.add(login.toLowerCase());
            }
        }
        await Promise.all([...logins].map(login => this.poll(login)));
    }

    /** One login at a time (the timer and the reaper may ask together). */
    poll(login: string): Promise<void> {
        const key = login.toLowerCase();
        let pending = this.polling.get(key);
        if (!pending) {
            pending = this.doPoll(login).catch(error => console.warn(`[qaap-external-task] relay poll for ${login} failed:`, error))
                .finally(() => this.polling.delete(key));
            this.polling.set(key, pending);
        }
        return pending;
    }

    protected async doPoll(login: string): Promise<void> {
        const publishers = this.enabledPublishers();
        const tasks = new Map<string, { task: QaapExternalIntegrationOpenTask; publisher: QaapRelayedExternalTaskPublisher }>();
        for (const publisher of publishers) {
            for (const task of publisher.store().listOpenTasksFor(login)) {
                tasks.set(task.handle, { task, publisher });
            }
        }
        if (!tasks.size) {
            return;
        }
        const owner = [...tasks.values()][0].task.owner;
        const requesters = this.requestersFor(owner);
        if (!requesters.length) {
            return;
        }
        const page = await this.dispatcher.readOutbox(requesters[0]);
        if (!page) {
            return;
        }
        const done: number[] = [];
        for (const entry of [...page.entries].sort((a, b) => a.seq - b.seq)) {
            const found = typeof entry?.handle === 'string' ? tasks.get(entry.handle) : undefined;
            if (!found || !this.belongsTo(found.task, login, entry)) {
                // Not a handle of this login, or not its conversation: never posted, just dropped.
                done.push(entry?.seq);
                continue;
            }
            const outcome = await this.deliver(found.publisher, found.task, entry, requesters);
            if (outcome !== 'retry') {
                done.push(entry.seq);
            }
        }
        await this.dispatcher.ackOutbox(requesters[0], done.filter(seq => Number.isSafeInteger(seq)));
        const now = this.now();
        for (const handle of new Set(page.active)) {
            const found = tasks.get(handle);
            if (found && now - (found.task.keepAliveAt ?? found.task.createdAt) >= KEEP_ALIVE_EVERY_MS) {
                found.publisher.store().touchKeepAlive(handle);
                await found.publisher.keepAlive(found.task).catch(() => undefined);
            }
        }
    }

    protected belongsTo(task: QaapExternalIntegrationOpenTask, login: string, entry: QaapRelayedExternalTaskOutboxEntry): boolean {
        return task.owner.login.toLowerCase() === login.toLowerCase()
            && typeof entry.conversationId === 'string' && entry.conversationId === task.conversationId
            && typeof entry.key === 'string' && entry.key.length <= 200
            && Number.isSafeInteger(entry.seq) && entry.seq > 0;
    }

    protected async deliver(
        publisher: QaapRelayedExternalTaskPublisher,
        task: QaapExternalIntegrationOpenTask,
        entry: QaapRelayedExternalTaskOutboxEntry,
        requesters: readonly QaapExternalTaskRequester[],
    ): Promise<'posted' | 'dropped' | 'retry'> {
        if (task.published.includes(entry.key)) {
            return 'dropped';
        }
        const reply = await this.sanitize(task, entry, requesters);
        if (reply === 'retry') {
            return 'retry';
        }
        if (!reply) {
            console.warn(`[qaap-external-task] relay dropped ${entry.key} for handle ${task.handle}: it did not check out`);
            return 'dropped';
        }
        if (task.replies >= QAAP_EXTERNAL_INTEGRATION_MAX_REPLIES_PER_HANDLE) {
            return 'dropped';
        }
        if (!await publisher.publish(task, reply)) {
            return 'retry';
        }
        // Recorded before the tenant is told to drop the entry: a lost acknowledgement never posts it twice.
        publisher.store().recordPublished(task.handle, entry.key, entry.seq);
        return 'posted';
    }

    protected async sanitize(
        task: QaapExternalIntegrationOpenTask,
        entry: QaapRelayedExternalTaskOutboxEntry,
        requesters: readonly QaapExternalTaskRequester[],
    ): Promise<QaapRelayedExternalTaskReply | undefined | 'retry'> {
        const status = entry.status as { kind?: unknown; number?: unknown; needsAttention?: unknown } | undefined;
        const kind = typeof status?.kind === 'string' && STATUS_KINDS.has(status.kind) ? status.kind : undefined;
        if (!kind) {
            return undefined;
        }
        if (kind !== 'pull-request') {
            return { kind } as QaapRelayedExternalTaskReply;
        }
        const number = Number(status?.number);
        if (!Number.isSafeInteger(number) || number <= 0 || !task.conversationId) {
            return undefined;
        }
        const confirmed = await this.confirmPullRequest(task, number, requesters);
        if (confirmed !== true) {
            return confirmed === 'retry' ? 'retry' : undefined;
        }
        const { owner, repo } = task.repository;
        return {
            kind: 'pull-request',
            number,
            url: `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pull/${number}`,
            needsAttention: status?.needsAttention === true,
        };
    }

    /** The PR exists in the bound repository and its head is this conversation's task branch. */
    protected async confirmPullRequest(task: QaapExternalIntegrationOpenTask, number: number, requesters: readonly QaapExternalTaskRequester[]): Promise<boolean | 'retry'> {
        for (const requester of requesters.slice(0, 3)) {
            try {
                const found = await this.pullRequestForBranch(requester.token, task.repository.owner, task.repository.repo, `qaap/task/${task.conversationId}`);
                return found === number;
            } catch (error) {
                if (error instanceof GithubApiError && error.status === 401) {
                    this.sessions.markTokenRejected(requester.token);
                    continue;
                }
                return 'retry';
            }
        }
        return 'retry';
    }

    /** The owner's GitHub sessions, newest first, bound to the same account id (never the login alone). */
    protected requestersFor(owner: QaapExternalIntegrationOwner): QaapExternalTaskRequester[] {
        if (this.pullRequests.isTestMode()) {
            const token = this.pullRequests.resolveOwnerToken(QAAP_SKIP_AUTH_USER_LOGIN);
            return token && owner.login.toLowerCase() === QAAP_SKIP_AUTH_USER_LOGIN ? [{ login: QAAP_SKIP_AUTH_USER_LOGIN, token }] : [];
        }
        return this.sessions.listSessionsForLogin(owner.login)
            .filter(session => QaapAuthSessionUser.stableGithubId(session.user) === owner.githubId)
            .map(session => ({ login: session.user.login, token: session.accessToken, session }));
    }

    protected enabledPublishers(): QaapRelayedExternalTaskPublisher[] {
        // The control plane posts; a tenant backend (same flags, no tokens) never opens the integrations store.
        if (isQaapTenantBackendMode()) {
            return [];
        }
        return (this.publisherProvider?.getContributions() ?? []).filter(publisher => isQaapExternalTaskSourceEnabled(publisher.source));
    }
}
