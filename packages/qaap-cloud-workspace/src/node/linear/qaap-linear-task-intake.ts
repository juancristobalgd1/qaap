// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { QAAP_SKIP_AUTH_USER_LOGIN } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QaapAuthSessionUser } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { QaapGithubSessionStore } from '@theia/qaap-shared-core/lib/node/qaap-github-session-store';
import { fetchGithubRepositoryAccess, GithubApiError } from '@theia/qaap-shared-core/lib/node/qaap-github-api';
import {
    QAAP_LINEAR_ISSUE_IDENTIFIER_PATTERN,
    type QaapExternalTaskRefusal,
    type QaapRelayedExternalTaskTriggerEvent,
} from '../../common/qaap-external-task';
import { QaapExternalTaskDispatcher, type QaapExternalTaskRequester } from '../qaap-external-task-dispatcher';
import { isExternalTaskRepositoryAllowed } from '../qaap-external-task-intake';
import type {
    QaapExternalIntegrationLink,
    QaapExternalIntegrationOpenTask,
    QaapExternalIntegrationOwner,
    QaapExternalIntegrationStore,
} from '../qaap-external-integration-store';
import type { QaapRelayedExternalTaskPublisher, QaapRelayedExternalTaskReply } from '../qaap-external-task-relay';
import { QaapTaskPullRequestService } from '../qaap-task-pull-request-service';
import { QaapLinearApi, QaapLinearApiError, type QaapLinearActivityContent, type QaapLinearSessionContext } from './qaap-linear-api';
import { QaapExternalIntegrationStoreProvider, QaapLinearConfig } from './qaap-linear-config';
import { QaapLinearTokenService } from './qaap-linear-token-service';
import { cleanQaapLinearRequest, parseQaapLinearRepositoryHint, type QaapLinearAgentSessionEvent, type QaapLinearWebhookEvent } from './qaap-linear-webhook';

const HOUR_MS = 60 * 60 * 1000;
const MAX_SESSIONS_TRIED = 3;
/** Conversation ids are UUIDs; anything else from a tenant is refused (it ends up in a branch name and a URL). */
export const QAAP_CONVERSATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function positiveInt(raw: string | undefined, fallback: number): number {
    const value = Number.parseInt(raw?.trim() ?? '', 10);
    return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** What Qaaq says in Linear. English: read in Linear by people who may not use Qaaq. Never the agent's own words. */
export namespace QaapLinearReplies {
    export const ack = 'On it. Qaaq is starting a task for this issue.';
    export const followUp = 'Got it. Qaaq added this to the task.';
    export const stillWorking = 'Still working on it.';
    export const onlyCreator = 'Only the person who started this session can add to this task.';
    export const noCreator = 'Qaaq only takes tasks a person starts: delegate the issue to Qaaq or mention it yourself.';
    export const noIssue = 'Qaaq works on issues: mention it in an issue or delegate one to it.';
    export const stop = 'Stopping from Linear is not supported yet. Open the task in Qaaq to stop it.';
    export const mentionYourself = 'Qaaq starts work only when you ask for it yourself: mention Qaaq in a comment with what to change.';
    export const notConfirmed = 'Qaaq could not confirm the task started. If it did, it will report here; otherwise try again in a few minutes.';
    export const nothingToDo = 'Qaaq cannot read this issue\'s text as a request (it was written or edited by someone else). Mention Qaaq with what to change.';
    export const unreachable = 'Qaaq could not start the task right now. Try again in a few minutes.';

    export function notLinked(settingsUrl: string): string {
        return `Link your Linear account in Qaaq first: ${settingsUrl} (Settings → Integrations).`;
    }

    export function signIn(settingsUrl: string): string {
        return `Sign in to Qaaq again so it can work for you: ${settingsUrl}`;
    }

    export function refusal(reason: QaapExternalTaskRefusal): string {
        switch (reason) {
            case 'no-repository': return 'Qaaq does not know which repository to use. Add "repo:owner/name" to your request, or set a default for this team in Qaaq (Settings → Integrations).';
            case 'no-push-permission': return 'You cannot push to that repository, so Qaaq did not start the task.';
            case 'no-clone': return 'Open that repository in Qaaq once so it has a checkout, then ask again.';
            case 'rate-limited': return 'Too many tasks from Linear in the last hour. Try again later.';
            case 'too-many-active': return 'Too many tasks are running. Try again when one finishes.';
            case 'not-opted-in': return 'Tasks from Linear are off for that repository in Qaaq.';
            default: return 'Qaaq could not start the task.';
        }
    }

    export function status(reply: QaapRelayedExternalTaskReply): QaapLinearActivityContent {
        switch (reply.kind) {
            case 'pull-request': {
                const verb = reply.updated ? 'Updated' : 'Opened';
                return {
                    type: 'response',
                    body: reply.needsAttention
                        ? `${verb} ${reply.url} as a draft: it needs attention before review.`
                        : `${verb} ${reply.url}.`,
                };
            }
            case 'no-changes': return { type: 'response', body: 'Finished without changing any file, so there is no pull request.' };
            case 'failed': return { type: 'error', body: 'Qaaq could not finish this task. Open it in Qaaq to see why.' };
            case 'blocked': return { type: 'elicitation', body: 'Qaaq is blocked and needs you. Open the task in Qaaq to see what it needs.' };
            case 'needs-sign-in': return { type: 'elicitation', body: 'Sign in to Qaaq again so it can open the pull request.' };
            case 'awaiting-consent': return { type: 'elicitation', body: 'The change is ready: allow Qaaq to open pull requests on this repository (in Qaaq).' };
        }
    }
}

interface ResolvedRepository {
    readonly owner: string;
    readonly repo: string;
    readonly repositoryId: number;
}

/**
 * Control-plane side of tasks from Linear (doc/qaap-external-task-linear.md). A verified `AgentSessionEvent`:
 * 1. durable dedup, our app in a known workspace;
 * 2. the session confirmed with Linear's API (its creator, the issue as Linear holds it now);
 * 3. the creator linked to a Qaaq account with a live GitHub session → acknowledged in Linear right away;
 * 4. limits, repository (the requester's `repo:` hint, else the project's or team's default), operator allowlist and
 *    real push permission with the requester's own GitHub token;
 * 5. the text filtered by trust (below), a handle opened, the neutral event handed to the requester's backend.
 *
 * Trust of the text: the agent's code lands on a branch whose CI runs with the repository's secrets before any review,
 * exactly as with GitHub issues. The description becomes prompt only when the requester wrote the issue and nobody else
 * edited the description; the title only when a non-guest human member wrote the issue; the requester's own words
 * always. Text from guests, integrations (Intercom, Asks…) or other people is never quoted.
 */
@injectable()
export class QaapLinearTaskIntake implements QaapRelayedExternalTaskPublisher {

    readonly source = 'linear' as const;

    @inject(QaapLinearConfig)
    protected readonly config: QaapLinearConfig;

    @inject(QaapLinearApi)
    protected readonly api: QaapLinearApi;

    @inject(QaapLinearTokenService)
    protected readonly tokens: QaapLinearTokenService;

    @inject(QaapExternalIntegrationStoreProvider)
    protected readonly stores: QaapExternalIntegrationStoreProvider;

    @inject(QaapGithubSessionStore)
    protected readonly sessions: QaapGithubSessionStore;

    @inject(QaapTaskPullRequestService)
    protected readonly pullRequests: QaapTaskPullRequestService;

    @inject(QaapExternalTaskDispatcher)
    protected readonly dispatcher: QaapExternalTaskDispatcher;

    /** The GitHub call, swappable in specs. */
    protected repositoryAccess: typeof fetchGithubRepositoryAccess = fetchGithubRepositoryAccess;

    protected readonly requesterHits = new Map<string, number[]>();
    /** One delivery at a time per session: a `created` and a fast `prompted` must not open two handles. */
    protected readonly sessionChains = new Map<string, Promise<string>>();
    protected readonly workspaceHits = new Map<string, number[]>();

    store(): QaapExternalIntegrationStore {
        return this.stores.get();
    }

    /** Everything after the signature check; returns what happened, for logs and specs. */
    handle(event: QaapLinearWebhookEvent): Promise<string> {
        if (event.kind !== 'agent-session') {
            return this.handleOne(event);
        }
        const previous = this.sessionChains.get(event.sessionId) ?? Promise.resolve('');
        const next = previous.catch(() => '').then(() => this.handleOne(event));
        this.sessionChains.set(event.sessionId, next);
        void next.finally(() => {
            if (this.sessionChains.get(event.sessionId) === next) {
                this.sessionChains.delete(event.sessionId);
            }
        }).catch(() => undefined);
        return next;
    }

    protected async handleOne(event: QaapLinearWebhookEvent): Promise<string> {
        if (event.kind === 'ignored') {
            return `ignored: ${event.reason}`;
        }
        const clientId = this.config.oauthClient()?.clientId;
        if (event.oauthClientId && clientId && event.oauthClientId !== clientId) {
            return 'ignored: another OAuth app';
        }
        if (event.kind === 'revoked') {
            return this.revoked(event.organizationId);
        }
        const label = `delivery ${event.deliveryId} (session ${event.sessionId}, ${event.action})`;
        if (!this.store().claimDelivery('linear', event.deliveryId)) {
            return this.log(label, 'duplicate');
        }
        const installation = this.store().getInstallation('linear', event.organizationId);
        if (!installation || installation.brokenAt) {
            return this.log(label, 'ignored: no working installation for the workspace');
        }
        if (installation.appUserId !== event.appUserId) {
            return this.log(label, 'ignored: not our app user');
        }
        let context: QaapLinearSessionContext | undefined;
        try {
            context = await this.tokens.withToken(event.organizationId, token => this.api.sessionContext(token, event.sessionId));
        } catch (error) {
            return this.log(label, `ignored: Linear did not confirm the session (${error instanceof Error ? error.message : String(error)})`);
        }
        if (!context) {
            return this.log(label, 'ignored: session not found');
        }
        return event.action === 'prompted' ? this.prompted(event, context, label) : this.created(event, context, label);
    }

    protected async created(event: QaapLinearAgentSessionEvent, context: QaapLinearSessionContext, label: string): Promise<string> {
        const workspaceId = event.organizationId;
        const ready = await this.requesterFor(workspaceId, event.sessionId, context.creatorId);
        if (typeof ready === 'string') {
            return this.log(label, ready);
        }
        const { link, requesters } = ready;
        // Within Linear's 10 s: say we heard before the slow part (GitHub checks, waking the backend).
        await this.reply(workspaceId, event.sessionId, undefined, { type: 'thought', body: QaapLinearReplies.ack });
        const issue = context.issue;
        if (!issue || !QAAP_LINEAR_ISSUE_IDENTIFIER_PATTERN.test(issue.identifier)) {
            await this.reply(workspaceId, event.sessionId, undefined, { type: 'error', body: QaapLinearReplies.noIssue });
            return this.log(label, 'refused: no issue');
        }
        const requesterText = context.comment && context.comment.userId === context.creatorId ? context.comment.body : '';
        const request = cleanQaapLinearRequest(requesterText);
        // An automation (a triage rule, a Loop) delegates on the assignee's behalf: the session's creator then never asked.
        // Work starts only on the creator's own comment or their own delegation in the issue history.
        if (!requesterText && !issue.delegatedBy.includes(context.creatorId!)) {
            await this.reply(workspaceId, event.sessionId, undefined, { type: 'elicitation', body: QaapLinearReplies.mentionYourself });
            return this.log(label, 'refused: the creator did not ask (no own comment or delegation)');
        }
        if (!this.withinRateLimits(link.owner.login, workspaceId)) {
            return this.refuse(workspaceId, event.sessionId, label, 'rate-limited');
        }
        const repository = await this.resolveRepository(workspaceId, issue, requesterText, requesters);
        if (typeof repository === 'string') {
            return this.refuse(workspaceId, event.sessionId, label, repository);
        }
        const trustedAuthor = !!issue.creator && !issue.creator.guest && !issue.creator.app && !issue.createdByIntegration;
        const requesterWrote = trustedAuthor && issue.creator!.id === context.creatorId;
        // A truncated history hides older edits: treat the text as edited by someone else.
        const onlyRequester = (editors: ReadonlyArray<string | undefined>): boolean => !issue.historyTruncated && editors.every(actor => actor === context.creatorId);
        const title = trustedAuthor && onlyRequester(issue.titleEditors) ? issue.title : '';
        const body = requesterWrote && onlyRequester(issue.descriptionEditors) ? issue.description : '';
        if (!title.trim() && !body.trim() && !request) {
            await this.reply(workspaceId, event.sessionId, undefined, { type: 'elicitation', body: QaapLinearReplies.nothingToDo });
            return this.log(label, 'refused: no trusted text');
        }
        const task = this.store().openTask({
            source: 'linear',
            workspaceId,
            owner: link.owner,
            target: { agentSessionId: event.sessionId },
            repository,
            subjectKey: `linear:${issue.id}`,
        });
        const relayed: QaapRelayedExternalTaskTriggerEvent = {
            source: 'linear',
            trigger: 'mention',
            deliveryId: event.deliveryId,
            handle: task.handle,
            owner: repository.owner,
            repo: repository.repo,
            repositoryId: repository.repositoryId,
            requester: requesters[0].login,
            subjectKey: task.subjectKey,
            subjectLabel: issue.identifier,
            linearIdentifier: issue.identifier,
            title,
            body,
            request,
        };
        return this.dispatch(task, requesters[0], relayed, label);
    }

    protected async prompted(event: QaapLinearAgentSessionEvent, context: QaapLinearSessionContext, label: string): Promise<string> {
        const workspaceId = event.organizationId;
        const activity = event.activity!;
        if (activity.signal === 'stop') {
            await this.reply(workspaceId, event.sessionId, undefined, { type: 'response', body: QaapLinearReplies.stop });
            return this.log(label, 'stop signal: not supported');
        }
        // Anyone in the workspace (guests too) can write in a session thread; only its creator steers the task.
        if (!context.creatorId || activity.userId !== context.creatorId) {
            await this.reply(workspaceId, event.sessionId, undefined, { type: 'thought', body: QaapLinearReplies.onlyCreator });
            return this.log(label, 'ignored: prompt by someone other than the session creator');
        }
        const ready = await this.requesterFor(workspaceId, event.sessionId, context.creatorId);
        if (typeof ready === 'string') {
            return this.log(label, ready);
        }
        const { link, requesters } = ready;
        const open = this.store().findOpenTaskByTarget('linear', 'agentSessionId', event.sessionId);
        if (!open || open.owner.githubId !== link.owner.githubId || !context.issue) {
            // No task for this session yet (it was refused, or forgotten): a prompt starts one, like a mention.
            return this.created(event, { ...context, comment: { id: activity.id, body: activity.body, userId: activity.userId } }, label);
        }
        const request = cleanQaapLinearRequest(activity.body);
        if (!request) {
            return this.log(label, 'ignored: empty prompt');
        }
        if (!this.withinRateLimits(link.owner.login, workspaceId)) {
            return this.refuse(workspaceId, event.sessionId, label, 'rate-limited');
        }
        await this.reply(workspaceId, event.sessionId, undefined, { type: 'thought', body: QaapLinearReplies.followUp });
        const relayed: QaapRelayedExternalTaskTriggerEvent = {
            source: 'linear',
            trigger: 'follow-up',
            deliveryId: event.deliveryId,
            handle: open.handle,
            owner: open.repository.owner,
            repo: open.repository.repo,
            repositoryId: open.repository.repositoryId,
            requester: requesters[0].login,
            subjectKey: open.subjectKey,
            subjectLabel: context.issue.identifier,
            ...(QAAP_LINEAR_ISSUE_IDENTIFIER_PATTERN.test(context.issue.identifier) ? { linearIdentifier: context.issue.identifier } : {}),
            title: '',
            body: '',
            request,
        };
        return this.dispatch(open, requesters[0], relayed, label);
    }

    protected async dispatch(task: QaapExternalIntegrationOpenTask, requester: QaapExternalTaskRequester, event: QaapRelayedExternalTaskTriggerEvent, label: string): Promise<string> {
        const sessionId = task.target.agentSessionId;
        const result = await this.dispatcher.dispatch(requester, { kind: 'launch', requester: requester.login, event });
        switch (result.status) {
            case 'started':
            case 'follow-up':
                if (!QAAP_CONVERSATION_ID_PATTERN.test(result.conversationId)) {
                    return this.log(label, 'refused: the backend answered with an invalid conversation id');
                }
                this.store().setConversation(task.handle, result.conversationId);
                await this.tokens.withToken(task.workspaceId, token => this.api.addExternalUrl(token, sessionId, 'Open in Qaaq', this.config.conversationUrl(result.conversationId)))
                    .catch(error => console.warn(`[qaap-linear] could not link the session to the task: ${error instanceof Error ? error.message : String(error)}`));
                return this.log(label, `${result.status} (${result.conversationId})`);
            case 'refused':
                if (event.trigger === 'mention') {
                    this.store().closeTask(task.handle);
                }
                return this.refuse(task.workspaceId, sessionId, label, result.reason);
            case 'duplicate':
                return this.log(label, 'duplicate in the backend');
            default:
                // The answer may be what got lost, not the task: keep the handle, so the first status the backend queues
                // for it is still delivered (the relay adopts its conversation).
                await this.reply(task.workspaceId, sessionId, undefined, { type: 'thought', body: QaapLinearReplies.notConfirmed });
                return this.log(label, `unreachable (${result.detail})`);
        }
    }

    /**
     * `OAuthApp revoked` is taken at its word only when the installation's own token stops working: a user revoking their
     * own authorization must never uninstall the app for the whole workspace.
     */
    protected async revoked(workspaceId: string): Promise<string> {
        if (!this.store().getInstallation('linear', workspaceId)) {
            return this.log(`workspace ${workspaceId}`, 'revocation for an unknown workspace');
        }
        try {
            const viewer = await this.tokens.withToken(workspaceId, token => this.api.viewer(token));
            if (viewer) {
                return this.log(`workspace ${workspaceId}`, 'revocation ignored: the installation token still works');
            }
        } catch (error) {
            if (!(error instanceof QaapLinearApiError) || !error.authFailed) {
                return this.log(`workspace ${workspaceId}`, 'revocation not confirmed: Linear unreachable, kept');
            }
        }
        this.store().removeWorkspace('linear', workspaceId);
        return this.log(`workspace ${workspaceId}`, 'app revoked: workspace forgotten');
    }

    /** The creator's link and live GitHub sessions, or why not (already answered in Linear). */
    protected async requesterFor(
        workspaceId: string,
        sessionId: string,
        creatorId: string | undefined,
    ): Promise<{ link: QaapExternalIntegrationLink; requesters: QaapExternalTaskRequester[] } | string> {
        if (!creatorId) {
            await this.reply(workspaceId, sessionId, undefined, { type: 'error', body: QaapLinearReplies.noCreator });
            return 'refused: no human creator';
        }
        const link = this.store().findLink('linear', workspaceId, creatorId);
        if (!link) {
            await this.reply(workspaceId, sessionId, undefined, { type: 'elicitation', body: QaapLinearReplies.notLinked(this.config.settingsUrl()) });
            return 'refused: not linked';
        }
        const requesters = this.requestersFor(link.owner);
        if (!requesters.length) {
            await this.reply(workspaceId, sessionId, undefined, { type: 'elicitation', body: QaapLinearReplies.signIn(this.config.publicOrigin()) });
            return 'refused: no live session';
        }
        return { link, requesters };
    }

    /**
     * The requester's `repo:owner/name`, else the issue's project default, else its team default; confirmed against the
     * operator allowlist and the requester's real push permission (by id: a default recorded for a repository that was
     * deleted and recreated under the same name no longer matches).
     */
    protected async resolveRepository(
        workspaceId: string,
        issue: NonNullable<QaapLinearSessionContext['issue']>,
        requesterText: string,
        requesters: QaapExternalTaskRequester[],
    ): Promise<ResolvedRepository | QaapExternalTaskRefusal> {
        const hint = parseQaapLinearRepositoryHint(requesterText);
        const mapping = hint ? undefined
            : (issue.projectId ? this.store().findMapping('linear', workspaceId, 'project', issue.projectId) : undefined)
            ?? this.store().findMapping('linear', workspaceId, 'team', issue.teamId);
        const wanted = hint ?? (mapping ? { owner: mapping.owner, repo: mapping.repo } : undefined);
        if (!wanted || !isExternalTaskRepositoryAllowed(wanted.owner, wanted.repo)) {
            return 'no-repository';
        }
        for (let index = 0; index < Math.min(requesters.length, MAX_SESSIONS_TRIED); index++) {
            try {
                const access = await this.repositoryAccess(requesters[index].token, wanted.owner, wanted.repo);
                if (!(access.id > 0) || (mapping && mapping.repositoryId !== access.id)) {
                    return 'no-repository';
                }
                if (!access.push) {
                    return 'no-push-permission';
                }
                // The session GitHub accepted goes first: it carries the hand-off.
                requesters.unshift(...requesters.splice(index, 1));
                const [fullOwner, fullRepo] = access.fullName.split('/');
                return { owner: fullOwner || wanted.owner, repo: fullRepo || wanted.repo, repositoryId: access.id };
            } catch (error) {
                if (error instanceof GithubApiError && error.status === 401) {
                    this.sessions.markTokenRejected(requesters[index].token);
                    continue;
                }
                return error instanceof GithubApiError && (error.status === 403 || error.status === 404) ? 'no-repository' : 'failed';
            }
        }
        return 'failed';
    }

    // --- replies (QaapRelayedExternalTaskPublisher) ---------------------------------------------------------------

    async publish(task: QaapExternalIntegrationOpenTask, reply: QaapRelayedExternalTaskReply): Promise<boolean> {
        const sessionId = task.target.agentSessionId;
        if (!sessionId) {
            return true;
        }
        const posted = await this.reply(task.workspaceId, sessionId, undefined, QaapLinearReplies.status(reply));
        if (posted && reply.kind === 'pull-request') {
            await this.tokens.withToken(task.workspaceId, token => this.api.addExternalUrl(token, sessionId, `Pull request #${reply.number}`, reply.url))
                .catch(() => undefined);
        }
        return posted;
    }

    async keepAlive(task: QaapExternalIntegrationOpenTask): Promise<void> {
        const sessionId = task.target.agentSessionId;
        if (sessionId) {
            await this.tokens.withToken(task.workspaceId, token => this.api.createActivity(token, sessionId, { type: 'thought', body: QaapLinearReplies.stillWorking }, true));
        }
    }

    protected async refuse(workspaceId: string, sessionId: string, label: string, reason: QaapExternalTaskRefusal): Promise<string> {
        await this.reply(workspaceId, sessionId, undefined, { type: reason === 'no-repository' ? 'elicitation' : 'error', body: QaapLinearReplies.refusal(reason) });
        return this.log(label, `refused: ${reason}`);
    }

    /** Posts an activity in the session; `false` when Linear could not be reached (the relay retries those). */
    protected async reply(workspaceId: string, sessionId: string, handle: string | undefined, content: QaapLinearActivityContent): Promise<boolean> {
        if (handle && !this.store().countReply(handle)) {
            return true;
        }
        try {
            const done = await this.tokens.withToken(workspaceId, async token => {
                await this.api.createActivity(token, sessionId, content);
                return true;
            });
            // No usable installation token (removed, broken): nothing to retry.
            return done === true || done === undefined;
        } catch (error) {
            console.warn(`[qaap-linear] could not post to session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
            // Linear unreachable or failing: retry on the next poll. Refused (4xx): retrying would not help.
            const transient = !(error instanceof QaapLinearApiError) || error.status >= 500;
            return !transient;
        }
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

    /** `QAAP_EXTERNAL_TASKS_MAX_PER_HOUR` (10) per requester, `QAAP_EXTERNAL_TASKS_MAX_PER_WORKSPACE_HOUR` (30) per workspace. */
    protected withinRateLimits(login: string, workspaceId: string, now: number = Date.now()): boolean {
        const perRequester = positiveInt(process.env.QAAP_EXTERNAL_TASKS_MAX_PER_HOUR, 10);
        const perWorkspace = positiveInt(process.env.QAAP_EXTERNAL_TASKS_MAX_PER_WORKSPACE_HOUR, 30);
        const recent = (hits: Map<string, number[]>, key: string): number[] => (hits.get(key) ?? []).filter(at => now - at < HOUR_MS);
        const requesterKey = login.toLowerCase();
        const requesterRecent = recent(this.requesterHits, requesterKey);
        const workspaceRecent = recent(this.workspaceHits, workspaceId);
        if (requesterRecent.length >= perRequester || workspaceRecent.length >= perWorkspace) {
            this.requesterHits.set(requesterKey, requesterRecent);
            this.workspaceHits.set(workspaceId, workspaceRecent);
            return false;
        }
        this.requesterHits.set(requesterKey, [...requesterRecent, now]);
        this.workspaceHits.set(workspaceId, [...workspaceRecent, now]);
        return true;
    }

    protected log(label: string, outcome: string): string {
        console.info(`[qaap-linear] ${label}: ${outcome}`);
        return outcome;
    }
}
