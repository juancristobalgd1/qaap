// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as path from 'path';
import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import { isQaapHostedEnvironment } from '@theia/qaap-adapters/lib/common/qaap-hosted-runtime';
import { isQaapCloudHandoffEnabled } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import {
    QAAP_HANDOFF_CONVERSATION_ID_PATTERN,
    QAAP_HANDOFF_MAX_BUNDLE_BYTES,
    QAAP_HANDOFF_RETENTION_MS,
    type QaapConversationHandoffState,
    type QaapHandoffConversationDelta,
    type QaapHandoffConversationDocument,
    type QaapHandoffExportHeader,
    type QaapHandoffImportResponse,
    type QaapHandoffLease,
    type QaapHandoffManifest,
    type QaapHandoffMessageDocument,
    type QaapHandoffReturnManifest,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapGithubAuthGuard, type QaapGithubAuthContext } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapGithubOauthEndpoint } from '@theia/qaap-shared-core/lib/node/qaap-github-oauth-endpoint';
import { QaapHostedProjectResolver } from '@theia/qaap-shared-core/lib/node/qaap-hosted-project-resolver';
import { QaapMissingCloneRecovery } from '@theia/qaap-shared-core/lib/node/qaap-missing-clone-recovery';
import { qaapHandoffNoticeTraceIdPrefix, type QaapHandoffNoticeKind } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';
import { QaapAgentEffort } from '@theia/qaap-shared-core/lib/common/qaap-agent-effort';
import {
    applyQaapHandoffSnapshotIntoWorktree,
    createQaapReturnBundle,
    parseQaapHandoffManifest,
    QAAP_HANDOFF_GIT_MEMORY_BOUNDS,
    QaapHandoffError,
    qaapHandoffRef,
    writeQaapHandoffBundle,
    type QaapHandoffGit,
} from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
import type { QaapDecodedHandoffFrame } from '@theia/qaap-shared-core/lib/node/qaap-handoff-framing';
import type {
    QaapAgentConversation,
    QaapAgentMessage,
    QaapContextCompaction,
    QaapPendingUserMessage,
} from '../common/qaap-agent-conversation';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapConversationWorktreeService } from './qaap-conversation-worktree';
import { tenantSnapshotFileOps } from './qaap-agent-conversation-store-snapshot-file-ops';
import { resolveQaapHandoffSide } from './qaap-handoff-conversation-guard';
import { QaapWebPushService } from './qaap-web-push-service';

/**
 * Fields a moved message may never bring: they point at the other side's processes. `attachments` are refs into the
 * owning backend's attachment store, so they are unbound on the other side and are dropped both ways.
 */
const MACHINE_LOCAL_MESSAGE_FIELDS = ['taskId', 'runActive', 'attachments'] as const;
const MAX_MESSAGES = 5000;
const MAX_PENDING = 100;
const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,160}$/;
const SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** How long an export with `force` waits for the cancelled turn to settle. */
const FORCE_SETTLE_TIMEOUT_MS = 30_000;
/** How often the cloud looks for returned handoffs past their retention. */
const SWEEP_INTERVAL_MS = 60 * 60_000;

/** The authenticated owner of a transfer request (a tenant assertion, or a link token in a shared backend). */
export type QaapHandoffCaller = Extract<QaapGithubAuthContext, { kind: 'authenticated' }>;

/**
 * Cloud side of moving conversations (`doc/qaap-cloud-handoff.md`, step 3): runs in the user's tenant backend (or a
 * shared hosted backend). Import clones the repository when needed, applies the snapshot into a handoff task worktree
 * of the project (`parallelBaseCwd` = the project, so the sidebar keeps one card) and stores the conversation under
 * its own id with the lease `{ state: 'cloud', epoch }`. Export hands the lease back (epoch + 1) with a return bundle
 * and the messages the cloud added. Every write is fenced by the epoch (`stale_epoch`).
 */
@injectable()
export class QaapHandoffConversationService {

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapConversationWorktreeService)
    protected readonly worktrees: QaapConversationWorktreeService;

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(QaapMissingCloneRecovery) @optional()
    protected readonly cloneRecovery: QaapMissingCloneRecovery | undefined;

    @inject(QaapHostedProjectResolver) @optional()
    protected readonly hostedProjects: QaapHostedProjectResolver | undefined;

    @inject(QaapWebPushService) @optional()
    protected readonly webPush: QaapWebPushService | undefined;

    @inject(QaapGithubOauthEndpoint) @optional()
    protected readonly github: QaapGithubOauthEndpoint | undefined;

    /** Conversations with an import or export in progress (a second one answers `busy`). */
    protected readonly inFlight = new Set<string>();
    protected sweepTimer: ReturnType<typeof setInterval> | undefined;

    @postConstruct()
    protected init(): void {
        // Only the cloud keeps returned handoff worktrees; the sweeper never runs on the desktop.
        if (isQaapCloudHandoffEnabled() && resolveQaapHandoffSide() === 'cloud') {
            this.sweepTimer = setInterval(() => {
                this.sweepReturnedHandoffs().catch(error => console.warn('[qaap-handoff] sweep failed', error instanceof Error ? error.message : String(error)));
            }, SWEEP_INTERVAL_MS);
            this.sweepTimer.unref?.();
        }
    }

    /**
     * Removes what a returned handoff left in the cloud once {@link QAAP_HANDOFF_RETENTION_MS} passed: its worktree, its
     * `qaap/handoff/*` branch and its `refs/qaap/handoff/<id>/*` refs; then `git worktree prune` and `git gc --prune=now`
     * on each clone touched, unless a turn is running there (an unreferenced object of a running turn must not be pruned).
     * The conversation stays (read-only) with `handoff.sweptAt`. Returns the ids swept.
     */
    async sweepReturnedHandoffs(now = this.now()): Promise<string[]> {
        const candidates = selectQaapHandoffSweepCandidates(this.store.conversations.values(), now);
        const git = this.git();
        const clones = new Set<string>();
        const swept: string[] = [];
        for (const conv of candidates) {
            if (this.inFlight.has(conv.id) || this.isBusy(conv)) {
                continue;
            }
            const repoRoot = conv.parallelBaseCwd;
            if (repoRoot && this.store.isDirectory(repoRoot)) {
                if (conv.cwd !== repoRoot) {
                    await git(repoRoot, ['worktree', 'remove', '--force', conv.cwd]);
                }
                if (conv.worktreeBranch?.startsWith('qaap/handoff/')) {
                    await git(repoRoot, ['branch', '-D', conv.worktreeBranch]);
                }
                const refs = await git(repoRoot, ['for-each-ref', '--format=%(refname)', `refs/qaap/handoff/${conv.id}/`]);
                for (const ref of refs.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith(`refs/qaap/handoff/${conv.id}/`))) {
                    await git(repoRoot, ['update-ref', '-d', ref]);
                }
                clones.add(repoRoot);
            }
            this.setHandoff(conv.id, { ...conv.handoff!, sweptAt: now });
            swept.push(conv.id);
        }
        for (const repoRoot of clones) {
            await git(repoRoot, ['worktree', 'prune']);
            const busy = [...this.store.conversations.values()].some(conv => (conv.cwd === repoRoot || conv.parallelBaseCwd === repoRoot) && this.isBusy(conv));
            if (!busy) {
                await git(repoRoot, [...QAAP_HANDOFF_GIT_MEMORY_BOUNDS, 'gc', '--quiet', '--prune=now'], { timeoutMs: 15 * 60_000 });
            }
        }
        return swept;
    }

    protected now(): number {
        return Date.now();
    }

    /** Git as the tenant uid (the store's mutating runner), with room for a whole bundle on stdout. */
    protected git(): QaapHandoffGit {
        return async (cwd, args, options = {}) => {
            if (options.binaryStdout) {
                const result = await this.store.mutatingGitBuffer(cwd, args, options.timeoutMs, options.env, QAAP_HANDOFF_MAX_BUNDLE_BYTES + 16 * 1024 * 1024);
                return { status: result.status, stdout: '', stderr: result.stderr, stdoutBuffer: result.stdout };
            }
            return this.store.mutatingGit(cwd, args, options.env, options.timeoutMs, options.input);
        };
    }

    // -----------------------------------------------------------------------------------------------------------
    // Import
    // -----------------------------------------------------------------------------------------------------------

    async importConversation(caller: QaapHandoffCaller, rawHeader: unknown, bundle: Buffer): Promise<QaapHandoffImportResponse> {
        const header = (rawHeader ?? {}) as Record<string, unknown>;
        const clientRequestId = typeof header.clientRequestId === 'string' && CLIENT_REQUEST_ID_PATTERN.test(header.clientRequestId)
            ? header.clientRequestId : undefined;
        const epoch = typeof header.epoch === 'number' && Number.isSafeInteger(header.epoch) && header.epoch >= 1 ? header.epoch : undefined;
        if (!clientRequestId || !epoch) {
            throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/clientrequestidAndEpochAreRequired', 'clientRequestId and epoch are required.'));
        }
        const manifest = parseQaapHandoffManifest(header.manifest);
        const doc = this.parseDocument(header.conversation);
        const login = caller.userLogin;
        const existing = this.store.get(doc.id);
        if (existing && !this.ownedBy(existing, login)) {
            throw new QaapHandoffError('not_owner', nls.localize('theia/qaap/handoff/thisConversationBelongsToSomeone', 'This conversation belongs to someone else.'));
        }
        if (existing?.handoff?.clientRequestId === clientRequestId && existing.handoff.state === 'cloud') {
            return { conversationId: doc.id, lease: this.leaseOf(existing), cloudPath: existing.cwd, replayed: true };
        }
        if (existing && existing.handoff?.state !== 'local') {
            throw existing.handoff
                ? new QaapHandoffError('already_in_cloud', nls.localize('theia/qaap/handoff/alreadyMoved', 'This conversation is already in Qaaq cloud.'))
                : new QaapHandoffError('conflict', nls.localize('theia/qaap/handoff/idTaken', 'A cloud conversation already uses this id.'));
        }
        if (existing?.handoff && epoch <= existing.handoff.epoch) {
            throw new QaapHandoffError('stale_epoch', nls.localize('theia/qaap/handoff/theDesktopHoldsAnOlder', 'The desktop holds an older lease than the cloud.'));
        }
        if (this.inFlight.has(doc.id)) {
            throw new QaapHandoffError('busy', nls.localize('theia/qaap/handoff/thisConversationIsAlreadyMoving', 'This conversation is already moving.'));
        }
        this.inFlight.add(doc.id);
        try {
            const repoRoot = await this.resolveRepository(caller, manifest);
            const git = this.git();
            const worktree = await applyQaapHandoffSnapshotIntoWorktree({
                git, repoRoot, bundle, manifest, conversationId: doc.id,
                ensureBase: () => this.fetchBase(caller, repoRoot, manifest, doc.id),
                createWorktree: startSha => this.createHandoffWorktree(repoRoot, login, startSha, doc.id, epoch),
            });
            const conversation = this.buildImportedConversation({
                doc, login, repoRoot, worktreePath: worktree.worktreePath, branch: worktree.branch, manifest, epoch, clientRequestId,
                localPath: typeof header.localPath === 'string' ? header.localPath.slice(0, 1024) : undefined,
            });
            this.store.upsertHandoffConversation(conversation);
            this.auth.logSecurityEvent('handoff_imported', { userLogin: login, conversationId: doc.id, epoch, bytes: bundle.length });
            const startMessage = typeof (header.start as { message?: unknown } | undefined)?.message === 'string'
                ? ((header.start as { message: string }).message).trim() : '';
            let started = false;
            if (startMessage) {
                try {
                    this.store.postUserMessage(doc.id, startMessage);
                    started = true;
                } catch (error) {
                    console.warn('[qaap-handoff] could not start the first cloud turn', error instanceof Error ? error.message : String(error));
                }
            }
            const stored = this.store.get(doc.id) ?? conversation;
            void this.notifyMovedToCloud(login, stored);
            return { conversationId: doc.id, lease: this.leaseOf(stored), cloudPath: stored.cwd, ...(started ? { started } : {}) };
        } finally {
            this.inFlight.delete(doc.id);
        }
    }

    /** Sends a push notification to the user's phone with a deep link straight to the moved conversation. */
    protected async notifyMovedToCloud(login: string, conversation: QaapAgentConversation): Promise<void> {
        if (!this.webPush) {
            return;
        }
        try {
            const title = nls.localize('theia/qaap/handoff/pushTitle', 'Ready on your phone');
            const convTitle = (conversation.title || nls.localize('theia/qaap/handoff/untitled', 'Moved conversation')).trim();
            const body = nls.localize(
                'theia/qaap/handoff/pushBody',
                '"{0}" moved to the cloud — tap to continue.',
                convTitle.length > 80 ? `${convTitle.slice(0, 77)}…` : convTitle,
            );
            await this.webPush.notify({
                userLogin: login,
                title,
                body,
                tag: `qaap-handoff-${conversation.id}`,
                conversationId: conversation.id,
                route: 'conversation',
                cwd: conversation.parallelBaseCwd ?? conversation.cwd,
            });
        } catch (error) {
            console.warn('[qaap-handoff] could not send moved-to-cloud push notification', error instanceof Error ? error.message : String(error));
        }
    }

    protected ownedBy(conv: QaapAgentConversation, login: string): boolean {
        return !conv.ownerLogin || conv.ownerLogin.toLowerCase() === login.toLowerCase();
    }

    /** The caller's clone of the manifest's repository (cloned again when it is missing). */
    protected async resolveRepository(caller: QaapHandoffCaller, manifest: QaapHandoffManifest): Promise<string> {
        const resolved = this.cloneRecovery
            ? await this.cloneRecovery.resolveOwnedRepositoryCwd(caller, manifest.repoIdentity)
            : this.auth.resolveOwnedRepositoryCwd(caller, manifest.repoIdentity);
        if (resolved.kind !== 'ok' || !path.isAbsolute(resolved.cwd) || !this.store.isDirectory(resolved.cwd)) {
            const reason = resolved.kind === 'clone-failed' ? resolved.error : undefined;
            throw new QaapHandoffError('repository_unavailable', reason ?? nls.localize('theia/qaap/handoff/repositoryUnavailable',
                'The repository {0} is not available in the cloud.', manifest.repoIdentity.slice('github:'.length)));
        }
        return resolved.cwd;
    }

    /** Brings the manifest's base commit (its remote branch) into the clone, under `refs/qaap/handoff/<id>/base`. */
    protected async fetchBase(caller: QaapHandoffCaller, repoRoot: string, manifest: QaapHandoffManifest, conversationId: string): Promise<void> {
        const destination = `refs/qaap/handoff/${conversationId}/base`;
        const remoteBranch = `refs/heads/${manifest.baseRef}`;
        const login = caller.userLogin;
        const project = isQaapHostedEnvironment() && this.hostedProjects
            ? await this.hostedProjects.resolve(login, repoRoot, async (dir, args) => {
                const result = await this.store.readGit(dir, args);
                if (result.status !== 0) {
                    throw new Error(result.stderr.trim() || `git ${args[0]} failed`);
                }
                return result.stdout;
            }).catch(() => undefined)
            : undefined;
        if (project && this.github) {
            await this.github.fetchHostedTaskBase(project, login, caller.session.accessToken, remoteBranch, destination);
            return;
        }
        await this.store.mutatingGit(repoRoot, ['fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', '--', 'origin', `+${remoteBranch}:${destination}`],
            undefined, 120_000);
    }

    /** A task worktree of the project at `startSha` on `qaap/handoff/<id>` (registered for hosted pushes). */
    protected async createHandoffWorktree(repoRoot: string, login: string, startSha: string, conversationId: string,
        epoch: number): Promise<{ worktreePath: string; branch: string }> {
        const created = await this.worktrees.create(repoRoot, login, { ref: startSha });
        for (const name of [`qaap/handoff/${conversationId}`, `qaap/handoff/${conversationId}-${epoch}`]) {
            const renamed = await this.store.mutatingGit(created.worktreePath, ['branch', '-m', created.branch, name]);
            if (renamed.status === 0) {
                return { worktreePath: created.worktreePath, branch: name };
            }
        }
        return created;
    }

    protected parseDocument(raw: unknown): QaapHandoffConversationDocument {
        const value = (raw ?? {}) as Partial<QaapHandoffConversationDocument>;
        if (typeof value.id !== 'string' || !QAAP_HANDOFF_CONVERSATION_ID_PATTERN.test(value.id)) {
            throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/invalidConversationId', 'Invalid conversation id.'));
        }
        if (!Array.isArray(value.messages) || value.messages.length > MAX_MESSAGES) {
            throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/invalidConversationMessages', 'Invalid conversation messages.'));
        }
        const messages = value.messages.map(message => {
            const m = (message ?? {}) as Partial<QaapHandoffMessageDocument>;
            if (typeof m.id !== 'string' || !m.id || m.id.length > 200 || (m.role !== 'user' && m.role !== 'agent') || typeof m.content !== 'string'
                || typeof m.createdAt !== 'number') {
                throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/invalidConversationMessage', 'Invalid conversation message.'));
            }
            return m as QaapHandoffMessageDocument;
        });
        return {
            id: value.id,
            title: typeof value.title === 'string' ? value.title.slice(0, 300) : '',
            agentId: typeof value.agentId === 'string' ? value.agentId.slice(0, 64) : '',
            ...(value.agentModel && typeof value.agentModel === 'object' ? { agentModel: value.agentModel } : {}),
            createdAt: typeof value.createdAt === 'number' ? value.createdAt : this.now(),
            messages,
            ...(Array.isArray(value.pendingUserMessages) ? { pendingUserMessages: value.pendingUserMessages.slice(0, MAX_PENDING) } : {}),
            ...(value.contextCompaction && typeof value.contextCompaction === 'object' ? { contextCompaction: value.contextCompaction } : {}),
            ...(typeof value.interactionModeId === 'string' ? { interactionModeId: value.interactionModeId.slice(0, 64) } : {}),
            ...(typeof value.effort === 'string' ? { effort: value.effort } : {}),
            ...(typeof value.approvalPolicyId === 'string' ? { approvalPolicyId: value.approvalPolicyId.slice(0, 64) } : {}),
            ...(value.toolApprovalRules && typeof value.toolApprovalRules === 'object' ? { toolApprovalRules: value.toolApprovalRules } : {}),
            ...(value.autoApprove === false ? { autoApprove: false } : {}),
            ...(typeof value.contextWindowSize === 'number' ? { contextWindowSize: value.contextWindowSize } : {}),
        };
    }

    protected buildImportedConversation(input: {
        readonly doc: QaapHandoffConversationDocument;
        readonly login: string;
        readonly repoRoot: string;
        readonly worktreePath: string;
        readonly branch?: string;
        readonly manifest: QaapHandoffManifest;
        readonly epoch: number;
        readonly clientRequestId: string;
        readonly localPath?: string;
    }): QaapAgentConversation {
        const { doc, manifest } = input;
        const now = this.now();
        const agentId = this.store.isKnownAgentId(doc.agentId) ? doc.agentId : this.store.taskRunner.defaultAgent(input.login);
        // Empty agent placeholders (an optimistic row, a turn that never wrote) never travel.
        const messages = doc.messages.filter(message => !isQaapHandoffPlaceholderMessage(message)).map(message => toStoredMessage(message, 'local'));
        // A new task created for the cloud has nothing to say "moved" about: no notice row ahead of its first message.
        const withNotice = messages.length > 0 ? appendHandoffNotice(messages, formatQaapHandoffMovedNotice(manifest), now) : messages;
        const agentModel = doc.agentModel as QaapAgentConversation['agentModel'];
        const compaction = doc.contextCompaction as QaapContextCompaction | undefined;
        const effort = QaapAgentEffort.parse(doc.effort);
        const handoff: QaapConversationHandoffState = {
            state: 'cloud',
            epoch: input.epoch,
            baseSha: manifest.snapshotSha,
            uploadedSha: manifest.snapshotSha,
            lastSyncAt: now,
            clientRequestId: input.clientRequestId,
            importedMessageCount: withNotice.length,
        };
        const where = input.localPath ? ` at ${input.localPath}` : '';
        const secretsNote = manifest.excluded.length ? `; secret files such as ${manifest.excluded.slice(0, 3).join(', ')} were not copied` : '';
        return {
            id: doc.id,
            cwd: input.worktreePath,
            agentId,
            ...(agentModel ? { agentModel, qaiqModel: agentModel } : {}),
            title: doc.title || nls.localize('theia/qaap/handoff/untitled', 'Moved conversation'),
            status: 'idle',
            createdAt: doc.createdAt,
            updatedAt: now,
            messages: withNotice,
            ownerLogin: input.login,
            parallelBaseCwd: input.repoRoot,
            ...(input.branch ? { worktreeBranch: input.branch } : {}),
            contextPreamble: `Earlier turns of this conversation ran on the user's computer${where}; the repository is now at ${input.worktreePath} `
                + `(branch ${input.branch ?? 'detached'}, uncommitted changes carried over${secretsNote}).`,
            ...(doc.interactionModeId ? { interactionModeId: doc.interactionModeId } : {}),
            ...(effort ? { effort } : {}),
            ...(doc.approvalPolicyId ? { approvalPolicyId: doc.approvalPolicyId } : {}),
            ...(doc.toolApprovalRules ? { toolApprovalRules: doc.toolApprovalRules as QaapAgentConversation['toolApprovalRules'] } : {}),
            ...(doc.autoApprove === false ? { autoApprove: false } : {}),
            ...(doc.contextWindowSize ? { contextWindowSize: doc.contextWindowSize } : {}),
            ...(compaction?.status === 'complete' ? { contextCompaction: compaction } : {}),
            ...(doc.pendingUserMessages?.length ? { pendingUserMessages: sanitizePending(doc.pendingUserMessages) } : {}),
            handoff,
        };
    }

    // -----------------------------------------------------------------------------------------------------------
    // Export, lease, heartbeat
    // -----------------------------------------------------------------------------------------------------------

    async exportConversation(caller: QaapHandoffCaller, conversationId: string, raw: unknown): Promise<QaapDecodedHandoffFrame<QaapHandoffExportHeader>> {
        const body = (raw ?? {}) as Record<string, unknown>;
        const clientRequestId = typeof body.clientRequestId === 'string' && CLIENT_REQUEST_ID_PATTERN.test(body.clientRequestId) ? body.clientRequestId : undefined;
        const epoch = typeof body.epoch === 'number' && Number.isSafeInteger(body.epoch) ? body.epoch : undefined;
        const haveSha = typeof body.haveSha === 'string' && SHA_PATTERN.test(body.haveSha) ? body.haveSha : undefined;
        if (!clientRequestId || epoch === undefined || !haveSha) {
            throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/clientrequestidEpochAndHaveshaAre', 'clientRequestId, epoch and haveSha are required.'));
        }
        const conv = this.requireOwned(caller, conversationId);
        const handoff = conv.handoff!;
        if (handoff.state === 'local' && handoff.exportRequestId === clientRequestId && epoch === handoff.epoch - 1) {
            return this.replayExport(conv, haveSha);
        }
        if (handoff.state === 'returning' || this.inFlight.has(conversationId)) {
            throw new QaapHandoffError('busy', nls.localize('theia/qaap/handoff/thisConversationIsAlreadyMoving', 'This conversation is already moving.'));
        }
        if (handoff.state !== 'cloud' || epoch !== handoff.epoch) {
            throw new QaapHandoffError('stale_epoch', nls.localize('theia/qaap/handoff/theLeaseMovedOnRefresh', 'The lease moved on; refresh it first.'));
        }
        this.inFlight.add(conversationId);
        try {
            if (this.isBusy(conv)) {
                if (body.force !== true) {
                    throw new QaapHandoffError('busy', nls.localize('theia/qaap/handoff/aTurnIsRunningIn',
                        'A turn is running in the cloud. Wait for it to finish or bring the conversation back anyway.'));
                }
                this.store.cancel(conversationId);
                await this.waitUntilIdle(conversationId);
            }
            this.setHandoff(conversationId, { ...handoff, state: 'returning' });
            let result: { readonly manifest: QaapHandoffReturnManifest; readonly bundle: Buffer };
            try {
                const current = this.store.get(conversationId)!;
                result = await createQaapReturnBundle(this.git(), current.cwd, conversationId, haveSha, { fileOps: tenantSnapshotFileOps(this.store, current.cwd) });
            } catch (error) {
                this.setHandoff(conversationId, handoff);
                throw error;
            }
            const now = this.now();
            const returned = this.setHandoff(conversationId, {
                ...handoff,
                state: 'local',
                epoch: handoff.epoch + 1,
                uploadedSha: result.manifest.snapshotSha,
                lastSyncAt: now,
                returnedAt: now,
                exportRequestId: clientRequestId,
            })!;
            this.auth.logSecurityEvent('handoff_exported', { userLogin: caller.userLogin, conversationId, epoch: handoff.epoch + 1, bytes: result.bundle.length });
            return { header: { lease: this.leaseOf(returned), returnManifest: result.manifest, delta: this.deltaOf(returned) }, bundle: result.bundle };
        } finally {
            this.inFlight.delete(conversationId);
        }
    }

    /** The same answer again for a lost export response: the bundle is rebuilt from `refs/qaap/handoff/<id>/return`. */
    protected async replayExport(conv: QaapAgentConversation, haveSha: string): Promise<QaapDecodedHandoffFrame<QaapHandoffExportHeader>> {
        const git = this.git();
        const returnRef = qaapHandoffRef(conv.id, 'return');
        const read = async (rev: string): Promise<string> => {
            const result = await git(conv.cwd, ['rev-parse', '--verify', rev]);
            const sha = result.stdout.trim();
            if (result.status !== 0 || !SHA_PATTERN.test(sha)) {
                throw new QaapHandoffError('not_found', nls.localize('theia/qaap/handoff/theReturnedSnapshotIsNo', 'The returned snapshot is no longer available.'));
            }
            return sha;
        };
        const snapshotSha = await read(`${returnRef}^{commit}`);
        const headSha = await read(`${returnRef}^1`);
        const bundle = await writeQaapHandoffBundle(git, conv.cwd, returnRef, haveSha);
        return {
            header: {
                lease: this.leaseOf(conv),
                returnManifest: { haveSha, snapshotSha, headSha, excluded: [], skipped: [], changedFiles: 0, bytes: bundle.length },
                delta: this.deltaOf(conv),
                replayed: true,
            },
            bundle,
        };
    }

    lease(caller: QaapHandoffCaller, conversationId: string): QaapHandoffLease {
        return this.leaseOf(this.requireOwned(caller, conversationId));
    }

    /** The desktop confirms the epoch it believes in; a stale one is told so (`stale_epoch`). */
    heartbeat(caller: QaapHandoffCaller, conversationId: string, raw: unknown): QaapHandoffLease {
        const epoch = (raw as { epoch?: unknown } | undefined)?.epoch;
        const conv = this.requireOwned(caller, conversationId);
        if (typeof epoch !== 'number' || epoch !== conv.handoff!.epoch) {
            throw new QaapHandoffError('stale_epoch', nls.localize('theia/qaap/handoff/theLeaseMovedOnRefresh', 'The lease moved on; refresh it first.'));
        }
        const next = this.setHandoff(conversationId, { ...conv.handoff!, heartbeatAt: this.now() }) ?? conv;
        return this.leaseOf(next);
    }

    protected requireOwned(caller: QaapHandoffCaller, conversationId: string): QaapAgentConversation & { handoff: QaapConversationHandoffState } {
        if (!QAAP_HANDOFF_CONVERSATION_ID_PATTERN.test(conversationId)) {
            throw new QaapHandoffError('not_found', nls.localize('theia/qaap/handoff/unknownConversation', 'Unknown conversation.'));
        }
        const conv = this.store.get(conversationId);
        // Someone else's conversation reads as missing, like elsewhere in the API.
        if (!conv || !conv.handoff || !conv.ownerLogin || conv.ownerLogin.toLowerCase() !== caller.userLogin.toLowerCase()) {
            throw new QaapHandoffError('not_found', nls.localize('theia/qaap/handoff/unknownConversation', 'Unknown conversation.'));
        }
        return conv as QaapAgentConversation & { handoff: QaapConversationHandoffState };
    }

    protected isBusy(conv: QaapAgentConversation): boolean {
        return conv.status === 'streaming' || this.store.getActiveTaskIdsForConversation(conv.id).length > 0;
    }

    protected async waitUntilIdle(conversationId: string): Promise<void> {
        const deadline = this.now() + FORCE_SETTLE_TIMEOUT_MS;
        while (this.now() < deadline) {
            const conv = this.store.get(conversationId);
            if (!conv || !this.isBusy(conv)) {
                return;
            }
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        throw new QaapHandoffError('busy', nls.localize('theia/qaap/handoff/theRunningTurnDidNot', 'The running turn did not stop in time.'));
    }

    protected setHandoff(conversationId: string, handoff: QaapConversationHandoffState): QaapAgentConversation | undefined {
        return this.store.updateHandoffConversation(conversationId, conv => ({ ...conv, handoff }));
    }

    protected leaseOf(conv: QaapAgentConversation): QaapHandoffLease {
        const handoff = conv.handoff;
        return {
            conversationId: conv.id,
            state: handoff?.state ?? 'cloud',
            epoch: handoff?.epoch ?? 0,
            ...(handoff?.baseSha ? { baseSha: handoff.baseSha } : {}),
            busy: this.isBusy(conv),
            ...(handoff?.heartbeatAt ? { heartbeatAt: handoff.heartbeatAt } : {}),
        };
    }

    /** What the cloud added since the import (messages after the imported ones) and the fields it may have changed. */
    protected deltaOf(conv: QaapAgentConversation): QaapHandoffConversationDelta {
        const from = conv.handoff?.importedMessageCount ?? conv.messages.length;
        return {
            messages: conv.messages.slice(from).filter(message => !isQaapHandoffPlaceholderMessage(message)).map(message => toDocumentMessage(message, 'cloud')),
            title: conv.title,
            agentId: conv.agentId,
            ...(conv.agentModel ? { agentModel: conv.agentModel } : {}),
            ...(conv.pendingUserMessages?.length ? { pendingUserMessages: conv.pendingUserMessages.map(withoutPendingAttachments) } : {}),
            ...(conv.contextCompaction ? { contextCompaction: conv.contextCompaction } : {}),
            updatedAt: conv.updatedAt,
        };
    }
}

/**
 * An empty agent row: no text, no error, no trace or segments (an optimistic placeholder or a turn that never wrote).
 * It never travels in either direction. A notice-only row has trace events, so it is not one.
 */
export function isQaapHandoffPlaceholderMessage(message: { readonly role?: unknown; readonly content?: unknown; readonly error?: unknown;
    readonly traceEvents?: unknown; readonly segments?: unknown }): boolean {
    return message.role === 'agent'
        && (typeof message.content !== 'string' || !message.content.trim())
        && (typeof message.error !== 'string' || !message.error.trim())
        && (!Array.isArray(message.traceEvents) || message.traceEvents.length === 0)
        && (!Array.isArray(message.segments) || message.segments.length === 0);
}

/** "1 file" / "N files". */
export function formatQaapHandoffFileCount(count: number): string {
    return count === 1
        ? nls.localize('theia/qaap/handoff/oneFile', '1 file')
        : nls.localize('theia/qaap/handoff/fileCount', '{0} files', String(count));
}

/** "Moved to cloud · N files · size · K excluded" (singular/plural for the files). */
export function formatQaapHandoffMovedNotice(manifest: Pick<QaapHandoffManifest, 'changedFiles' | 'bytes' | 'excluded' | 'skipped'>): string {
    return nls.localize('theia/qaap/handoff/movedToCloudNotice', 'Moved to cloud · {0} · {1} · {2} excluded',
        formatQaapHandoffFileCount(manifest.changedFiles), formatBytes(manifest.bytes), String(manifest.excluded.length + manifest.skipped.length));
}

/** "Back on this computer · 1 turn / N turns ran in the cloud · …" (singular/plural). */
export function formatQaapHandoffBackNotice(cloudTurns: number, changedFiles: number | undefined): string {
    const turns = cloudTurns === 1
        ? nls.localize('theia/qaap/handoff/oneTurnInCloud', '1 turn ran in the cloud')
        : nls.localize('theia/qaap/handoff/turnsInCloud', '{0} turns ran in the cloud', String(cloudTurns));
    if (changedFiles === undefined) {
        return nls.localize('theia/qaap/handoff/backConflictNotice',
            'Back on this computer · {0} · this computer changed meanwhile, so the cloud work is in a separate worktree to review and merge', turns);
    }
    const files = changedFiles === 1
        ? nls.localize('theia/qaap/handoff/oneFileChanged', '1 file changed')
        : nls.localize('theia/qaap/handoff/filesChanged', '{0} files changed', String(changedFiles));
    return nls.localize('theia/qaap/handoff/backNotice', 'Back on this computer · {0} · {1}', turns, files);
}

/** A message from the wire as stored on this side: machine-local fields dropped, where it ran recorded. */
export function toStoredMessage(message: QaapHandoffMessageDocument, location: 'local' | 'cloud'): QaapAgentMessage {
    const copy: Record<string, unknown> = { ...message };
    for (const field of MACHINE_LOCAL_MESSAGE_FIELDS) {
        delete copy[field];
    }
    return { ...(copy as unknown as QaapAgentMessage), executionLocation: (message.executionLocation as 'local' | 'cloud' | undefined) ?? location };
}

/** A stored message as it travels: machine-local fields dropped, where it ran recorded. */
export function toDocumentMessage(message: QaapAgentMessage, location: 'local' | 'cloud'): QaapHandoffMessageDocument {
    const copy: Record<string, unknown> = { ...message };
    for (const field of MACHINE_LOCAL_MESSAGE_FIELDS) {
        delete copy[field];
    }
    return { ...(copy as unknown as QaapHandoffMessageDocument), executionLocation: message.executionLocation ?? location };
}

/**
 * Adds a neutral notice row (a `notice-handoff-<kind>-` trace event, drawn as a muted cloud row by the transcript) to the
 * last agent message, or a new agent row without text.
 */
export function appendHandoffNotice(messages: readonly QaapAgentMessage[], text: string, at: number, kind: QaapHandoffNoticeKind = 'moved'): QaapAgentMessage[] {
    const notice = { type: 'error' as const, id: `${qaapHandoffNoticeTraceIdPrefix(kind)}${at}`, message: text, startedAt: at };
    const last = messages[messages.length - 1];
    if (last?.role === 'agent') {
        return [...messages.slice(0, -1), { ...last, traceEvents: [...(last.traceEvents ?? []), notice] }];
    }
    return [...messages, { id: `handoff-${at}`, role: 'agent', content: '', createdAt: at, traceEvents: [notice] }];
}

/** A queued message as it travels: its attachment refs point at the sender's store, so they never leave it. */
function withoutPendingAttachments(message: QaapPendingUserMessage): QaapPendingUserMessage {
    const { attachments: _attachments, ...rest } = message;
    return rest;
}

function sanitizePending(raw: readonly unknown[]): QaapPendingUserMessage[] {
    return raw.flatMap(item => {
        const value = (item ?? {}) as Partial<QaapPendingUserMessage>;
        return typeof value.id === 'string' && typeof value.content === 'string' && typeof value.createdAt === 'number'
            ? [{ id: value.id.slice(0, 200), content: value.content, createdAt: value.createdAt }]
            : [];
    });
}

export function formatBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${Math.round(bytes / 1024)} KB`;
    }
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Returned handoffs (lease back on the desktop) older than `retentionMs` and not swept yet. */
export function selectQaapHandoffSweepCandidates(conversations: Iterable<QaapAgentConversation>, now: number,
    retentionMs = QAAP_HANDOFF_RETENTION_MS): QaapAgentConversation[] {
    const selected: QaapAgentConversation[] = [];
    for (const conv of conversations) {
        const handoff = conv.handoff;
        if (handoff?.state === 'local' && typeof handoff.returnedAt === 'number' && !handoff.sweptAt && now - handoff.returnedAt >= retentionMs) {
            selected.push(conv);
        }
    }
    return selected;
}
