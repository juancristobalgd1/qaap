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
import { fetchGithubPullRequestHead, GithubApiError } from '@theia/qaap-shared-core/lib/node/qaap-github-api';
import type { QaapRelayedExternalTaskOutboxEntry, QaapRelayedExternalTaskSourceId } from '../common/qaap-external-task';
import { QaapExternalTaskDispatcher, type QaapExternalTaskRequester } from './qaap-external-task-dispatcher';
import { isQaapExternalTaskSourceEnabled } from './qaap-external-task-flags';
import type { QaapExternalIntegrationOpenTask, QaapExternalIntegrationOwner, QaapExternalIntegrationStore } from './qaap-external-integration-store';
import { QaapTaskPullRequestService } from './qaap-task-pull-request-service';

/**
 * A status the control plane will post, rebuilt from the tenant's report: only the kind, a pull request number it
 * confirmed with GitHub, and the attention flag survive. No text or URL from the tenant reaches a source.
 */
export type QaapRelayedExternalTaskReply =
    | { readonly kind: 'pull-request'; readonly number: number; readonly url: string; readonly needsAttention: boolean; readonly updated: boolean }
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
/** A task is kept alive in its source for at most a day; a tenant reporting it "running" forever cannot pin a handle. */
const KEEP_ALIVE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** An entry that keeps failing to post is dropped after this many polls (~10 min), so it cannot block the queue. */
const MAX_RETRIES_PER_ENTRY = 40;
const STATUS_KINDS: ReadonlySet<string> = new Set(['pull-request', 'no-changes', 'failed', 'blocked', 'needs-sign-in', 'awaiting-consent']);
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Delivery = 'posted' | 'dropped' | 'retry';

/**
 * The way back for relayed sources (doc/qaap-external-task-linear.md, "Vuelta"): every 15 s, for each login with an open
 * handle whose backend is running, read its outbox, validate each entry against what the control plane itself recorded
 * when it handed the trigger over, post through the source's publisher, record it, then acknowledge.
 *
 * The tenant is untrusted here (the agent shares its container): an entry is dropped unless its handle was issued to
 * that same login and the conversation matches; a pull request is announced only after GitHub confirms, with the
 * requester's token, that it is in the bound repository on that conversation's task branch; every handle has a reply
 * cap, reserved in one transaction per reply. The worst a compromised tenant can do is misreport its own tasks.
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
    protected pullRequestHead: typeof fetchGithubPullRequestHead = fetchGithubPullRequestHead;

    protected now: () => number = Date.now;

    protected timer: ReturnType<typeof setInterval> | undefined;
    protected readonly polling = new Map<string, Promise<void>>();
    /** Failed posting attempts per `handle#seq` (in memory: a restart only grants a few more tries). */
    protected readonly retries = new Map<string, number>();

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
        const tasks = this.openTasksFor(login);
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
            const outcome = await this.handleEntry(login, entry, requesters);
            if (outcome === 'retry') {
                const key = `${entry.handle}#${entry.seq}`;
                const attempts = (this.retries.get(key) ?? 0) + 1;
                this.retries.set(key, attempts);
                if (attempts < MAX_RETRIES_PER_ENTRY) {
                    continue;
                }
                console.warn(`[qaap-external-task] relay gave up on entry ${entry.seq} of handle ${entry.handle} after ${attempts} attempts`);
            }
            this.retries.delete(`${entry.handle}#${entry.seq}`);
            if (Number.isSafeInteger(entry.seq)) {
                done.push(entry.seq);
            }
        }
        await this.dispatcher.ackOutbox(requesters[0], done);
        await this.keepAlive(login, page.active);
    }

    protected async handleEntry(login: string, entry: QaapRelayedExternalTaskOutboxEntry, requesters: readonly QaapExternalTaskRequester[]): Promise<Delivery> {
        // Re-read the handle for every entry: a page may hold many entries for one handle (reply cap, published keys).
        const found = typeof entry?.handle === 'string' ? this.openTasksFor(login).get(entry.handle) : undefined;
        if (!found || !this.isWellFormed(entry)) {
            // Not a handle of this login (or not an entry at all): never posted, just dropped.
            return 'dropped';
        }
        let { task } = found;
        if (!task.conversationId) {
            // The intake lost the backend's answer: the first entry of this handle names the conversation.
            if (!CONVERSATION_ID.test(entry.conversationId)) {
                return 'dropped';
            }
            found.publisher.store().setConversation(task.handle, entry.conversationId);
            task = { ...task, conversationId: entry.conversationId };
        }
        if (entry.conversationId !== task.conversationId || task.published.includes(entry.key)) {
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
        const store = found.publisher.store();
        if (!store.reserveReply(task.handle, entry.key, entry.seq)) {
            return 'dropped';
        }
        if (!await found.publisher.publish(task, reply)) {
            store.releaseReply(task.handle, entry.key);
            return 'retry';
        }
        return 'posted';
    }

    protected isWellFormed(entry: QaapRelayedExternalTaskOutboxEntry): boolean {
        return typeof entry.conversationId === 'string' && entry.conversationId.length <= 64
            && typeof entry.key === 'string' && entry.key.length > 0 && entry.key.length <= 200
            && Number.isSafeInteger(entry.seq) && entry.seq > 0;
    }

    protected async keepAlive(login: string, active: readonly string[]): Promise<void> {
        const now = this.now();
        const tasks = this.openTasksFor(login);
        for (const handle of new Set(active)) {
            const found = tasks.get(handle);
            if (!found || now - found.task.createdAt > KEEP_ALIVE_MAX_AGE_MS || now - (found.task.keepAliveAt ?? found.task.createdAt) < KEEP_ALIVE_EVERY_MS) {
                continue;
            }
            found.publisher.store().touchKeepAlive(handle);
            await found.publisher.keepAlive(found.task).catch(() => undefined);
        }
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
            updated: task.published.some(key => key.startsWith('pr:') || key.startsWith('final:')),
        };
    }

    /**
     * The PR is in the bound repository, from a branch of that same repository named after this conversation
     * (`qaap/task/<id>`, or `qaap/task/<id>-<n>` once the task service had to start a fresh branch).
     */
    protected async confirmPullRequest(task: QaapExternalIntegrationOpenTask, number: number, requesters: readonly QaapExternalTaskRequester[]): Promise<boolean | 'retry'> {
        const branch = new RegExp(`^qaap/task/${task.conversationId!.replace(/[^0-9a-f-]/gi, '')}(?:-\\d{1,4})?$`);
        for (const requester of requesters.slice(0, 3)) {
            try {
                const head = await this.pullRequestHead(requester.token, task.repository.owner, task.repository.repo, number);
                return head.number === number && branch.test(head.headRef)
                    && head.headRepositoryId === task.repository.repositoryId && head.baseRepositoryId === task.repository.repositoryId;
            } catch (error) {
                if (error instanceof GithubApiError && error.status === 401) {
                    this.sessions.markTokenRejected(requester.token);
                    continue;
                }
                if (error instanceof GithubApiError && (error.status === 403 || error.status === 404) && !error.rateLimited) {
                    return false;
                }
                return 'retry';
            }
        }
        return 'retry';
    }

    protected openTasksFor(login: string): Map<string, { task: QaapExternalIntegrationOpenTask; publisher: QaapRelayedExternalTaskPublisher }> {
        const tasks = new Map<string, { task: QaapExternalIntegrationOpenTask; publisher: QaapRelayedExternalTaskPublisher }>();
        for (const publisher of this.enabledPublishers()) {
            for (const task of publisher.store().listOpenTasksFor(login)) {
                tasks.set(task.handle, { task, publisher });
            }
        }
        return tasks;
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
