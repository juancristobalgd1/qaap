// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as path from 'path';
import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import { isQaapHostedEnvironment } from '@theia/qaap-adapters/lib/common/qaap-hosted-runtime';
import { isQaapCloudHandoffEnabled } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import { randomUUID } from 'crypto';
import {
    isQaapHandoffMirror,
    QAAP_HANDOFF_SEND_TO_DEVICE_MAX_BODY_BYTES,
    qaapHandoffSendToDeviceBodyBytes,
    QAAP_HANDOFF_CONVERSATION_ID_PATTERN,
    QAAP_HANDOFF_DEFAULT_ARMED_TTL_MS,
    QAAP_HANDOFF_MAX_ARMED_TTL_MS,
    QAAP_HANDOFF_MAX_BUNDLE_BYTES,
    QAAP_HANDOFF_MIN_ARMED_TTL_MS,
    QAAP_HANDOFF_RETENTION_MS,
    type QaapConversationHandoffState,
    QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS,
    type QaapHandoffActivateResponse,
    type QaapHandoffDeviceRequest,
    type QaapHandoffPendingDevice,
    type QaapHandoffPullHeader,
    type QaapHandoffAutoMarker,
    type QaapHandoffConversationDelta,
    type QaapHandoffConversationDocument,
    type QaapHandoffExportHeader,
    type QaapHandoffImportResponse,
    type QaapHandoffLease,
    type QaapHandoffManifest,
    type QaapHandoffMessageDocument,
    type QaapHandoffMirrorResponse,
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
    createQaapHandoffSnapshot,
    createQaapReturnBundle,
    importQaapHandoffSnapshotRefs,
    materializeQaapHandoffSnapshot,
    parseQaapHandoffManifest,
    previewQaapHandoffSnapshot,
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
import { collectQaapFamilyIds, isQaapFamilyTooLarge, QAAP_HANDOFF_MAX_FAMILY_SIZE } from './qaap-handoff-family';
import { QaapHandoffFamilyContinuation } from './qaap-handoff-family-continuation';
import {
    isQaapRemoteLiveHeader,
    type QaapRemoteAuthorizeResponse,
    type QaapRemoteLiveResponse,
    type QaapRemoteLiveView,
} from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
import { mergeQaapRemoteLive, mergeQaapRemoteLiveQueue, nextQaapRemoteLiveRevisions, sanitizeQaapRemoteLiveState } from './qaap-handoff-remote-live';
import { conversationHeads, type QaapAgentConversationHead } from './qaap-tracked-conversation-map';

/**
 * Fields a moved message may never bring: they point at the other side's processes. `attachments` are refs into the
 * owning backend's attachment store, so they are unbound on the other side and are dropped both ways.
 */
const MACHINE_LOCAL_MESSAGE_FIELDS = ['taskId', 'runActive', 'attachments'] as const;
const MAX_MESSAGES = 5000;
const MAX_PENDING = 100;
const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,160}$/;
const SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * The `start` of a send-to-device body: the first message of a new task on the computer, or `undefined` when there is none.
 * The limit is on the UTF-8 size of the whole JSON body (`deviceId` included), not on characters.
 */
function parseDeviceStartMessage(value: unknown, deviceId: string): string | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }
    const raw = typeof value === 'object' ? (value as { message?: unknown }).message : undefined;
    const message = typeof raw === 'string' ? raw.trim() : '';
    if (!message || qaapHandoffSendToDeviceBodyBytes(deviceId, message) > QAAP_HANDOFF_SEND_TO_DEVICE_MAX_BODY_BYTES) {
        throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/startMessageInvalid',
            'The first message must be text whose request body is at most {0} bytes in UTF-8.', String(QAAP_HANDOFF_SEND_TO_DEVICE_MAX_BODY_BYTES)));
    }
    return message;
}
/** How long an export with `force` waits for the cancelled turn to settle. */
const FORCE_SETTLE_TIMEOUT_MS = 30_000;
/** How often the cloud looks for returned handoffs past their retention. */
const SWEEP_INTERVAL_MS = 60 * 60_000;
/** How often the cloud looks for armed mirrors whose owner stopped heartbeating (`doc/qaap-auto-cloud-handoff.md`). */
export const QAAP_HANDOFF_ARMED_SWEEP_INTERVAL_MS = 10_000;
/** A mirror that is not armed and had no heartbeat or new snapshot for this long is dropped by the hourly sweep. */
export const QAAP_HANDOFF_MIRROR_RETENTION_MS = QAAP_HANDOFF_RETENTION_MS;
/** After a failed promotion the sweep leaves that mirror alone this long (no tight retry loop). */
const PROMOTION_RETRY_BACKOFF_MS = 60_000;
/** The task the continuation turn of an automatic handoff gives the agent. */
const QAAP_AUTO_HANDOFF_CONTINUATION_MESSAGE = 'The user\'s computer went to sleep while you were working on this task, so the conversation moved to the cloud '
    + 'automatically. Inspect the working tree (git status and git diff) to see where you stopped, then finish the task.';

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

    /** Promotions that failed, by conversation id → when the sweep may try again. */
    protected readonly promotionRetryAt = new Map<string, number>();
    protected armedSweepTimer: ReturnType<typeof setInterval> | undefined;
    protected armedSweepRunning = false;
    /** Cloud only: the revision the cloud holds of each live message, by conversation (in memory: a restart asks for the gaps). */
    protected readonly liveRevisions = new Map<string, Map<string, string>>();

    @postConstruct()
    protected init(): void {
        // Only the cloud keeps returned handoff worktrees and promotes mirrors; the sweepers never run on the desktop.
        if (this.shouldRunSweeps()) {
            this.sweepTimer = setInterval(() => {
                this.sweepReturnedHandoffs().catch(error => console.warn('[qaap-handoff] sweep failed', error instanceof Error ? error.message : String(error)));
                this.sweepStaleMirrors().catch(error => console.warn('[qaap-handoff] mirror sweep failed', error instanceof Error ? error.message : String(error)));
            }, SWEEP_INTERVAL_MS);
            this.sweepTimer.unref?.();
            this.start();
        }
    }

    protected shouldRunSweeps(): boolean {
        return isQaapCloudHandoffEnabled() && resolveQaapHandoffSide() === 'cloud';
    }

    /** Starts the armed-mirror sweep ({@link QAAP_HANDOFF_ARMED_SWEEP_INTERVAL_MS}); idempotent. */
    start(): void {
        if (this.armedSweepTimer) {
            return;
        }
        this.armedSweepTimer = this.scheduleInterval(() => {
            try {
                this.sweepPendingDevices();
            } catch (error) {
                console.warn('[qaap-handoff] device request sweep failed', error instanceof Error ? error.message : String(error));
            }
            this.sweepArmedMirrors().catch(error => console.warn('[qaap-handoff] armed sweep failed', error instanceof Error ? error.message : String(error)));
        }, QAAP_HANDOFF_ARMED_SWEEP_INTERVAL_MS);
    }

    /** Stops both sweeps (the backend is shutting down). */
    stop(): void {
        if (this.armedSweepTimer) {
            this.cancelInterval(this.armedSweepTimer);
            this.armedSweepTimer = undefined;
        }
        if (this.sweepTimer) {
            clearInterval(this.sweepTimer);
            this.sweepTimer = undefined;
        }
    }

    /** The timer seam of the armed sweep (specs drive it by hand). */
    protected scheduleInterval(job: () => void, intervalMs: number): ReturnType<typeof setInterval> {
        const timer = setInterval(job, intervalMs);
        timer.unref?.();
        return timer;
    }

    protected cancelInterval(timer: ReturnType<typeof setInterval>): void {
        clearInterval(timer);
    }

    /**
     * Removes what a returned handoff left in the cloud once {@link QAAP_HANDOFF_RETENTION_MS} passed: its worktree, its
     * `qaap/handoff/*` branch and its `refs/qaap/handoff/<id>/*` refs; then `git worktree prune` and `git gc --prune=now`
     * on each clone touched, unless a turn is running there (an unreferenced object of a running turn must not be pruned).
     * The conversation stays (read-only) with `handoff.sweptAt`. Returns the ids swept.
     */
    async sweepReturnedHandoffs(now = this.now()): Promise<string[]> {
        const candidates = selectQaapHandoffSweepCandidates(conversationHeads(this.store.conversations), now);
        const git = this.git();
        const clones = new Set<string>();
        const swept: string[] = [];
        for (const conv of candidates) {
            if (this.inFlight.has(conv.id) || this.isBusy(conv)) {
                continue;
            }
            const repoRoot = await this.removeHandoffArtifacts(conv);
            if (repoRoot) {
                clones.add(repoRoot);
            }
            this.setHandoff(conv.id, { ...conv.handoff!, sweptAt: now });
            swept.push(conv.id);
        }
        for (const repoRoot of clones) {
            await git(repoRoot, ['worktree', 'prune']);
            const busy = [...conversationHeads(this.store.conversations)].some(conv => (conv.cwd === repoRoot || conv.parallelBaseCwd === repoRoot) && this.isBusy(conv));
            if (!busy) {
                await git(repoRoot, [...QAAP_HANDOFF_GIT_MEMORY_BOUNDS, 'gc', '--quiet', '--prune=now'], { timeoutMs: 15 * 60_000 });
            }
        }
        return swept;
    }

    /**
     * Removes a handoff conversation's cloud leftovers: its worktree, its `qaap/handoff/*` branch and its
     * `refs/qaap/handoff/<id>/*` refs. Returns the clone it touched (to be pruned), if any.
     */
    protected async removeHandoffArtifacts(conv: QaapAgentConversationHead): Promise<string | undefined> {
        const git = this.git();
        const repoRoot = conv.parallelBaseCwd;
        if (!repoRoot || !this.store.isDirectory(repoRoot)) {
            return undefined;
        }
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
        return repoRoot;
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

    async importConversation(caller: QaapHandoffCaller, rawHeader: unknown, bundle: Buffer, deviceId?: string): Promise<QaapHandoffImportResponse> {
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
                originDeviceId: deviceId,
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
                kind: 'handoff',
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
            ...(typeof value.running === 'boolean' ? { running: value.running } : {}),
            ...(typeof value.parentConversationId === 'string' && QAAP_HANDOFF_CONVERSATION_ID_PATTERN.test(value.parentConversationId)
                ? { parentConversationId: value.parentConversationId } : {}),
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
        /** The linked desktop that sent it (moving it to ANOTHER desktop is a pull, not a return). */
        readonly originDeviceId?: string;
        /** A mirror: the desktop keeps the lease, so the copy is `state: 'local'`, has no worktree yet and no notice row. */
        readonly mirror?: Pick<QaapConversationHandoffState, 'armedUntil' | 'heartbeatAt' | 'disarmedAt' | 'mirrorRunning' | 'movedToDevice' | 'live'>;
    }): QaapAgentConversation {
        const { doc, manifest } = input;
        const now = this.now();
        const agentId = this.store.isKnownAgentId(doc.agentId) ? doc.agentId : this.store.taskRunner.defaultAgent(input.login);
        // Empty agent placeholders (an optimistic row, a turn that never wrote) never travel.
        const messages = doc.messages.filter(message => !isQaapHandoffPlaceholderMessage(message)).map(message => toStoredMessage(message, 'local'));
        // A new task created for the cloud has nothing to say "moved" about: no notice row ahead of its first message.
        const withNotice = messages.length > 0 && !input.mirror ? appendHandoffNotice(messages, formatQaapHandoffMovedNotice(manifest), now) : messages;
        const agentModel = doc.agentModel as QaapAgentConversation['agentModel'];
        const compaction = doc.contextCompaction as QaapContextCompaction | undefined;
        const effort = QaapAgentEffort.parse(doc.effort);
        const handoff: QaapConversationHandoffState = input.mirror
            ? {
                state: 'local',
                epoch: input.epoch,
                baseSha: manifest.snapshotSha,
                uploadedSha: manifest.snapshotSha,
                lastSyncAt: now,
                clientRequestId: input.clientRequestId,
                mirrorSha: manifest.snapshotSha,
                mirrorAt: now,
                ...(input.originDeviceId ? { originDeviceId: input.originDeviceId } : {}),
                ...(input.mirror.armedUntil ? { armedUntil: input.mirror.armedUntil } : {}),
                ...(input.mirror.heartbeatAt ? { heartbeatAt: input.mirror.heartbeatAt } : {}),
                ...(input.mirror.disarmedAt ? { disarmedAt: input.mirror.disarmedAt } : {}),
                ...(input.mirror.mirrorRunning !== undefined ? { mirrorRunning: input.mirror.mirrorRunning } : {}),
                ...(input.mirror.movedToDevice ? { movedToDevice: input.mirror.movedToDevice } : {}),
                // The live view of a task on the computer stays with the task (it is only ever set together with movedToDevice).
                ...(input.mirror.movedToDevice && input.mirror.live ? { live: input.mirror.live } : {}),
            }
            : {
                state: 'cloud',
                epoch: input.epoch,
                baseSha: manifest.snapshotSha,
                uploadedSha: manifest.snapshotSha,
                lastSyncAt: now,
                clientRequestId: input.clientRequestId,
                importedMessageCount: withNotice.length,
                ...(input.originDeviceId ? { originDeviceId: input.originDeviceId } : {}),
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
            ...(input.mirror ? {} : { parallelBaseCwd: input.repoRoot }),
            ...(doc.parentConversationId ? { parentConversationId: doc.parentConversationId } : {}),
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
    // Mirror, activate and promotion (`doc/qaap-auto-cloud-handoff.md`)
    // -----------------------------------------------------------------------------------------------------------

    /**
     * Stores a snapshot of a conversation the desktop still owns, WITHOUT taking the lease: the cloud copy is
     * `{ state: 'local', epoch, mirrorSha, mirrorAt }`, read-only, with no worktree and hidden from the cloud lists until
     * it is promoted. A copy the cloud owns (or one at a newer epoch) answers `stale_epoch`. Re-mirroring replaces the
     * snapshot and keeps the armed state. Idempotent by `clientRequestId`.
     */
    async mirrorConversation(caller: QaapHandoffCaller, rawHeader: unknown, bundle: Buffer, deviceId?: string): Promise<QaapHandoffMirrorResponse> {
        const header = (rawHeader ?? {}) as Record<string, unknown>;
        const clientRequestId = typeof header.clientRequestId === 'string' && CLIENT_REQUEST_ID_PATTERN.test(header.clientRequestId)
            ? header.clientRequestId : undefined;
        const epoch = typeof header.epoch === 'number' && Number.isSafeInteger(header.epoch) && header.epoch >= 0 ? header.epoch : undefined;
        if (!clientRequestId || epoch === undefined) {
            throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/clientrequestidAndEpochAreRequired', 'clientRequestId and epoch are required.'));
        }
        const manifest = parseQaapHandoffManifest(header.manifest);
        const doc = this.parseDocument(header.conversation);
        const login = caller.userLogin;
        const existing = this.store.get(doc.id);
        if (existing && !this.ownedBy(existing, login)) {
            throw new QaapHandoffError('not_owner', nls.localize('theia/qaap/handoff/thisConversationBelongsToSomeone', 'This conversation belongs to someone else.'));
        }
        if (existing && isQaapHandoffMirror(existing.handoff) && existing.handoff!.clientRequestId === clientRequestId && existing.handoff!.epoch === epoch) {
            return { conversationId: doc.id, lease: this.leaseOf(existing), replayed: true };
        }
        if (existing && !existing.handoff) {
            throw new QaapHandoffError('conflict', nls.localize('theia/qaap/handoff/idTaken', 'A cloud conversation already uses this id.'));
        }
        if (existing?.handoff && (existing.handoff.state !== 'local' || epoch < existing.handoff.epoch)) {
            throw new QaapHandoffError('stale_epoch', nls.localize('theia/qaap/handoff/theDesktopHoldsAnOlder', 'The desktop holds an older lease than the cloud.'));
        }
        if (this.inFlight.has(doc.id)) {
            throw new QaapHandoffError('busy', nls.localize('theia/qaap/handoff/thisConversationIsAlreadyMoving', 'This conversation is already moving.'));
        }
        this.inFlight.add(doc.id);
        try {
            const repoRoot = await this.resolveRepository(caller, manifest);
            const git = this.git();
            if (existing?.handoff && !isQaapHandoffMirror(existing.handoff) && !existing.handoff.sweptAt) {
                // An earlier trip left a returned worktree behind: it goes before the mirror takes the conversation over.
                if (this.isBusy(existing)) {
                    throw new QaapHandoffError('busy', nls.localize('theia/qaap/handoff/thisConversationIsAlreadyMoving', 'This conversation is already moving.'));
                }
                await this.removeHandoffArtifacts(existing);
            }
            await importQaapHandoffSnapshotRefs({
                git, repoRoot, bundle, manifest, conversationId: doc.id,
                ensureBase: () => this.fetchBase(caller, repoRoot, manifest, doc.id),
            }, 'mirror');
            // A heartbeat or disarm may have landed during the awaits: carry the newest lease fields, not the captured ones.
            const latest = this.store.get(doc.id);
            const latestHandoff = latest?.handoff;
            const sameLease = existing?.handoff
                ? !!latestHandoff && latestHandoff.state === existing.handoff.state && latestHandoff.epoch === existing.handoff.epoch
                    && isQaapHandoffMirror(latestHandoff) === isQaapHandoffMirror(existing.handoff)
                : !latest;
            if (!sameLease) {
                throw new QaapHandoffError('stale_epoch', nls.localize('theia/qaap/handoff/theDesktopHoldsAnOlder', 'The desktop holds an older lease than the cloud.'));
            }
            const previous = latest && isQaapHandoffMirror(latestHandoff) ? latestHandoff! : undefined;
            const conversation = this.buildImportedConversation({
                doc, login, repoRoot, worktreePath: repoRoot, manifest, epoch, clientRequestId,
                localPath: typeof header.localPath === 'string' ? header.localPath.slice(0, 1024) : undefined,
                originDeviceId: deviceId ?? previous?.originDeviceId,
                mirror: {
                    armedUntil: previous?.armedUntil, heartbeatAt: previous?.heartbeatAt, disarmedAt: previous?.disarmedAt, mirrorRunning: doc.running,
                    // The task was moved to the computer from the phone: the mirror keeps that, so the phone still shows it.
                    movedToDevice: latest?.handoff?.movedToDevice,
                    live: latest?.handoff?.live,
                },
            });
            const stored = this.store.upsertHandoffConversation(conversation);
            // The messages were replaced by the mirror's: every live message the cloud holds is unknown again, so the next
            // live push asks for the last ones (a late mirror cannot leave an old last message in place).
            this.liveRevisions.delete(doc.id);
            this.auth.logSecurityEvent('handoff_mirrored', { userLogin: login, conversationId: doc.id, epoch, bytes: bundle.length });
            return { conversationId: doc.id, lease: this.leaseOf(stored) };
        } finally {
            this.inFlight.delete(doc.id);
        }
    }

    /**
     * The desktop is going to sleep: promotes its mirror now (cloud lease, `epoch + 1`, `auto.reason: 'suspend'`),
     * materializes the worktree and starts the continuation turn. A mirror that was never armed is accepted too, but one
     * the desktop explicitly disarmed (`armed: false`) is not.
     * Idempotent per epoch: a mirror already promoted (by an earlier activate or by the sweep) answers `replayed`.
     */
    async activate(caller: QaapHandoffCaller, conversationId: string, raw: unknown): Promise<QaapHandoffActivateResponse> {
        const body = (raw ?? {}) as Record<string, unknown>;
        const clientRequestId = typeof body.clientRequestId === 'string' && CLIENT_REQUEST_ID_PATTERN.test(body.clientRequestId) ? body.clientRequestId : undefined;
        const epoch = typeof body.epoch === 'number' && Number.isSafeInteger(body.epoch) && body.epoch >= 0 ? body.epoch : undefined;
        if (!clientRequestId || epoch === undefined) {
            throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/clientrequestidAndEpochAreRequired', 'clientRequestId and epoch are required.'));
        }
        const conv = this.requireOwned(caller, conversationId);
        const handoff = conv.handoff;
        if (handoff.state === 'cloud' && handoff.auto && handoff.epoch === epoch + 1) {
            return { conversationId, lease: this.leaseOf(conv), cloudPath: conv.cwd, replayed: true };
        }
        if (this.inFlight.has(conversationId)) {
            throw new QaapHandoffError('busy', nls.localize('theia/qaap/handoff/thisConversationIsAlreadyMoving', 'This conversation is already moving.'));
        }
        // A mirror the desktop explicitly disarmed stays with the desktop: a late activate (sent before it slept) cannot take it.
        if (!isQaapHandoffMirror(handoff) || handoff.epoch !== epoch || handoff.disarmedAt !== undefined) {
            throw new QaapHandoffError('stale_epoch', nls.localize('theia/qaap/handoff/theLeaseMovedOnRefresh', 'The lease moved on; refresh it first.'));
        }
        const promoted = await this.promoteMirror(conv, 'suspend', clientRequestId);
        return { conversationId, lease: this.leaseOf(promoted.conversation), cloudPath: promoted.conversation.cwd, ...(promoted.started ? { started: true } : {}) };
    }

    /**
     * Promotes every armed mirror whose `armedUntil` passed (the owner stopped heartbeating) with
     * `auto.reason: 'heartbeat_lost'`. Disarmed mirrors are never promoted here. A failed promotion is not retried for
     * {@link PROMOTION_RETRY_BACKOFF_MS}. Returns the ids promoted.
     */
    async sweepArmedMirrors(now = this.now()): Promise<string[]> {
        if (this.armedSweepRunning) {
            return [];
        }
        this.armedSweepRunning = true;
        const promoted: string[] = [];
        try {
            for (const listed of [...conversationHeads(this.store.conversations)]) {
                // Only a mirror can be promoted: the head decides that, so a cold row is loaded only for a mirror.
                if (!listed.handoff || !isQaapHandoffMirror(listed.handoff)) {
                    continue;
                }
                // A family promotes as a whole: an earlier iteration may have switched this one already, so the full copy is read here.
                const conv = this.store.get(listed.id);
                const handoff = conv?.handoff;
                if (!conv || !handoff || !isQaapHandoffMirror(handoff) || typeof handoff.armedUntil !== 'number' || handoff.armedUntil > now
                    || this.inFlight.has(conv.id) || (this.promotionRetryAt.get(conv.id) ?? 0) > now) {
                    continue;
                }
                try {
                    const result = await this.promoteMirror(conv, 'heartbeat_lost', `auto-sweep-${conv.id}-${handoff.epoch}`.slice(0, 160));
                    for (const promotedId of result.promotedIds) {
                        this.promotionRetryAt.delete(promotedId);
                        promoted.push(promotedId);
                    }
                } catch (error) {
                    this.promotionRetryAt.set(conv.id, now + PROMOTION_RETRY_BACKOFF_MS);
                    console.warn('[qaap-handoff] could not promote a mirror', conv.id, error instanceof Error ? error.message : String(error));
                }
            }
        } finally {
            this.armedSweepRunning = false;
        }
        return promoted;
    }

    /**
     * Drops mirrors nobody will promote: not armed (never armed, or disarmed) and without a heartbeat or a new snapshot
     * for {@link QAAP_HANDOFF_MIRROR_RETENTION_MS}. Their `refs/qaap/handoff/<id>/*` refs go (the next gc frees the
     * objects) and the hidden conversation record is deleted. An armed mirror is never touched here: the armed sweep
     * promotes it once it expires. Returns the ids dropped.
     */
    async sweepStaleMirrors(now = this.now()): Promise<string[]> {
        const dropped: string[] = [];
        for (const conv of [...conversationHeads(this.store.conversations)]) {
            const handoff = conv.handoff;
            if (!handoff || !isQaapHandoffMirror(handoff) || typeof handoff.armedUntil === 'number' || this.inFlight.has(conv.id)) {
                continue;
            }
            const lastSeen = Math.max(handoff.heartbeatAt ?? 0, handoff.mirrorAt ?? 0);
            if (now - lastSeen < QAAP_HANDOFF_MIRROR_RETENTION_MS) {
                continue;
            }
            try {
                const git = this.git();
                const refs = await git(conv.cwd, ['for-each-ref', '--format=%(refname)', `refs/qaap/handoff/${conv.id}/`]);
                for (const ref of refs.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith(`refs/qaap/handoff/${conv.id}/`))) {
                    await git(conv.cwd, ['update-ref', '-d', ref]);
                }
                // A mirror may have been re-armed or replaced while git ran.
                const again = this.store.get(conv.id)?.handoff;
                if (again && isQaapHandoffMirror(again) && typeof again.armedUntil !== 'number' && again.mirrorAt === handoff.mirrorAt) {
                    if (again.movedToDevice) {
                        // A task the phone started on the computer stays visible: only the mirror's own fields go.
                        this.store.updateHandoffConversation(conv.id, current => {
                            const { mirrorAt: _mirrorAt, mirrorSha: _mirrorSha, mirrorRunning: _mirrorRunning, armedUntil: _armedUntil,
                                heartbeatAt: _heartbeatAt, disarmedAt: _disarmedAt, ...rest } = current.handoff!;
                            return { ...current, handoff: rest };
                        });
                    } else {
                        this.store.delete(conv.id);
                        dropped.push(conv.id);
                    }
                }
            } catch (error) {
                console.warn('[qaap-handoff] could not drop a stale mirror', conv.id, error instanceof Error ? error.message : String(error));
            }
        }
        return dropped;
    }

    /**
     * Whether `conv` is still the mirror at `epoch` that a promotion for `reason` may take: still a mirror, not disarmed
     * since the promotion began, and (a lease-expiry promotion) still past its `armedUntil`.
     */
    protected stillPromotable(conv: QaapAgentConversation | undefined, epoch: number, reason: QaapHandoffAutoMarker['reason'], startedAt: number): boolean {
        const handoff = conv?.handoff;
        if (!conv || !handoff || !isQaapHandoffMirror(handoff) || !handoff.mirrorSha || handoff.epoch !== epoch) {
            return false;
        }
        if (typeof handoff.disarmedAt === 'number' && handoff.disarmedAt >= startedAt) {
            return false;
        }
        // A lease-expiry promotion takes armed members only; that the family really expired is checked once for all of them.
        return reason !== 'heartbeat_lost' || typeof handoff.armedUntil === 'number';
    }

    /** The mirrors that promote together with `conv`: its task family, the ones at the same epoch the desktop did not disarm. */
    protected mirrorFamily(conv: QaapAgentConversation): QaapAgentConversation[] {
        const epoch = conv.handoff?.epoch;
        const ids = collectQaapFamilyIds([...conversationHeads(this.store.conversations)], conv.id);
        const members: QaapAgentConversation[] = [];
        for (const id of ids) {
            const member = this.store.get(id);
            if (member && (member.id === conv.id || (isQaapHandoffMirror(member.handoff) && member.handoff!.epoch === epoch
                && member.handoff!.disarmedAt === undefined && member.ownerLogin?.toLowerCase() === conv.ownerLogin?.toLowerCase()))) {
                members.push(member);
            }
        }
        return members;
    }

    /**
     * The mirror becomes the cloud's, together with the rest of its task family (all or nothing): every member gets its
     * worktree first (the import's own materialization, from the stored snapshot ref), and only when all are ready, and
     * every member is still a mirror the owner has not disarmed, they all switch at once (lease at `epoch + 1` with the
     * `auto` marker). A failure before that removes the worktrees again and nothing changed. Then the members that had a
     * turn running continue it, and one "Ready on your phone" push goes out.
     */
    protected async promoteMirror(conv: QaapAgentConversation, reason: QaapHandoffAutoMarker['reason'], clientRequestId: string): Promise<{
        readonly conversation: QaapAgentConversation; readonly started: boolean; readonly promotedIds: readonly string[] }> {
        const members = this.mirrorFamily(conv);
        for (const member of members) {
            if (this.inFlight.has(member.id)) {
                throw new QaapHandoffError('busy', nls.localize('theia/qaap/handoff/thisConversationIsAlreadyMoving', 'This conversation is already moving.'));
            }
        }
        for (const member of members) {
            this.inFlight.add(member.id);
        }
        const startedAt = this.now();
        const prepared: PreparedMirrorPromotion[] = [];
        try {
            for (const member of members) {
                prepared.push(await this.prepareMirrorPromotion(member, reason, clientRequestId, startedAt));
            }
            // The awaits above gave the owner time to disarm or heartbeat. Everything from this check to the store writes is
            // synchronous, so a disarm the desktop already got an OK for either lands before it (the promotion is dropped)
            // or after it (the desktop then hears `stale_epoch`): never both owners, never half a family.
            if (reason === 'heartbeat_lost' && !this.familyExpired(conv)) {
                throw new QaapHandoffError('stale_epoch', nls.localize('theia/qaap/handoff/theLeaseMovedOnRefresh', 'The lease moved on; refresh it first.'));
            }
            for (const item of prepared) {
                if (!this.stillPromotable(this.store.get(item.id), item.expectedEpoch, reason, startedAt)) {
                    throw new QaapHandoffError('stale_epoch', nls.localize('theia/qaap/handoff/theLeaseMovedOnRefresh', 'The lease moved on; refresh it first.'));
                }
            }
            for (const item of prepared) {
                item.commit();
            }
        } catch (error) {
            for (const item of prepared) {
                await item.abort();
            }
            for (const member of members) {
                this.inFlight.delete(member.id);
            }
            throw error;
        }
        try {
            let started = false;
            const promoted = prepared.map(item => this.store.get(item.id)).filter((member): member is QaapAgentConversation => !!member);
            for (const item of QaapHandoffFamilyContinuation.helpersFirst(prepared.map(entry => ({ ...entry, conversationId: entry.id })),
                id => this.store.get(id)?.parentConversationId)) {
                const member = this.store.get(item.id);
                if (item.running || (!!member && QaapHandoffFamilyContinuation.hasUnansweredUserMessage(member))) {
                    try {
                        // The store has no hidden-message option: the continuation is a short visible user message. A parent
                        // that delegated is told its subtasks moved with it, so it does not delegate them again.
                        this.store.postUserMessage(item.id, QaapHandoffFamilyContinuation.messageFor(
                            QAAP_AUTO_HANDOFF_CONTINUATION_MESSAGE, QaapHandoffFamilyContinuation.childrenOf(promoted, item.id)));
                        if (item.id === conv.id) {
                            started = true;
                        }
                    } catch (error) {
                        console.warn('[qaap-handoff] could not start the continuation turn', error instanceof Error ? error.message : String(error));
                    }
                }
            }
            const login = conv.ownerLogin ?? '';
            const root = this.store.get(prepared[0].id);
            if (root) {
                void this.notifyMovedToCloud(login, root);
            }
            if (prepared.length > 1) {
                console.info(`[qaap-device-handoff] promoted a family of ${prepared.length} (root ${prepared[0].id}) reason=${reason}`);
            }
            return { conversation: this.store.get(conv.id) ?? conv, started, promotedIds: prepared.map(item => item.id) };
        } finally {
            for (const member of members) {
                this.inFlight.delete(member.id);
            }
        }
    }

    /** Everything a promotion needs except the switch: the worktree, ready; `commit` switches (sync), `abort` undoes. */
    protected async prepareMirrorPromotion(conv: QaapAgentConversation, reason: QaapHandoffAutoMarker['reason'], clientRequestId: string,
        startedAt: number): Promise<PreparedMirrorPromotion> {
        const id = conv.id;
        const login = conv.ownerLogin ?? '';
        // Re-read under the guard: a heartbeat, a mirror or another promotion may have landed meanwhile.
        const current = this.store.get(id);
        const handoff = current?.handoff;
        if (!current || !handoff || !isQaapHandoffMirror(handoff) || !handoff.mirrorSha || handoff.epoch !== conv.handoff?.epoch) {
            throw new QaapHandoffError('stale_epoch', nls.localize('theia/qaap/handoff/theLeaseMovedOnRefresh', 'The lease moved on; refresh it first.'));
        }
        if (reason === 'heartbeat_lost' && !this.familyExpired(conv)) {
            throw new QaapHandoffError('stale_epoch', nls.localize('theia/qaap/handoff/theLeaseMovedOnRefresh', 'The lease moved on; refresh it first.'));
        }
        const repoRoot = current.cwd;
        const mirrorSha = handoff.mirrorSha;
        const git = this.git();
        const head = await git(repoRoot, ['rev-parse', '--verify', `${mirrorSha}^1`]);
        const headSha = head.stdout.trim();
        if (head.status !== 0 || !SHA_PATTERN.test(headSha)) {
            throw new QaapHandoffError('not_found', nls.localize('theia/qaap/handoff/theMirrorIsNoLonger', 'The mirrored snapshot is no longer available.'));
        }
        const epoch = handoff.epoch + 1;
        const worktree = await this.createHandoffWorktree(repoRoot, login, headSha, id, epoch);
        const abort = async (): Promise<void> => {
            await git(repoRoot, ['worktree', 'remove', '--force', worktree.worktreePath]).catch(() => undefined);
            if (worktree.branch) {
                await git(repoRoot, ['branch', '-D', worktree.branch]).catch(() => undefined);
            }
        };
        try {
            await materializeQaapHandoffSnapshot(git, worktree.worktreePath, mirrorSha);
            await git(repoRoot, ['update-ref', qaapHandoffRef(id, 'in'), mirrorSha]);
        } catch (error) {
            await abort();
            throw error;
        }
        const commit = (): QaapAgentConversation => {
            const now = this.now();
            const noticeText = reason === 'suspend'
                ? nls.localize('theia/qaap/handoff/autoSuspendNotice', 'Moved to the cloud when this computer went to sleep')
                : nls.localize('theia/qaap/handoff/autoLostNotice', 'Moved to the cloud when this computer stopped responding');
            const fresh = this.store.get(id)!;
            const messages = fresh.messages.length > 0 ? appendHandoffNotice(fresh.messages, noticeText, now) : fresh.messages;
            const promotedHandoff: QaapConversationHandoffState = {
                state: 'cloud',
                epoch,
                baseSha: mirrorSha,
                uploadedSha: mirrorSha,
                lastSyncAt: now,
                clientRequestId,
                importedMessageCount: messages.length,
                auto: { reason, at: now },
                ...(handoff.originDeviceId ? { originDeviceId: handoff.originDeviceId } : {}),
                // A task the phone started on the computer keeps that fact (its control resumes after a return); its live view ends here.
                ...(fresh.handoff?.movedToDevice ? { movedToDevice: fresh.handoff.movedToDevice } : {}),
            };
            this.liveRevisions.delete(id);
            const promoted = this.store.upsertHandoffConversation({
                ...fresh,
                cwd: worktree.worktreePath,
                parallelBaseCwd: repoRoot,
                ...(worktree.branch ? { worktreeBranch: worktree.branch } : {}),
                status: 'idle',
                updatedAt: now,
                messages,
                ...(fresh.contextPreamble ? { contextPreamble: fresh.contextPreamble.split(repoRoot).join(worktree.worktreePath) } : {}),
                handoff: promotedHandoff,
            });
            this.auth.logSecurityEvent('handoff_auto_promoted', { userLogin: login, conversationId: id, epoch, reason });
            return promoted;
        };
        // A mirror taken by an older desktop does not say whether a turn ran: it did (a mirror only exists for a running turn).
        return { id, expectedEpoch: handoff.epoch, running: handoff.mirrorRunning !== false, commit, abort };
    }

    /** True when some member of `conv`'s family has an expired armed lease (the family then promotes as a whole). */
    protected familyExpired(conv: QaapAgentConversation): boolean {
        const now = this.now();
        return this.mirrorFamily(conv).some(member => typeof member.handoff?.armedUntil === 'number' && member.handoff.armedUntil <= now);
    }

    // -----------------------------------------------------------------------------------------------------------
    // Move to a device (`doc/qaap-move-to-device-handoff.md`): the phone asks, the desktop pulls
    // -----------------------------------------------------------------------------------------------------------

    /**
     * The owner asked (from the phone) to continue on one of their desktops. The control plane already checked that the
     * device is theirs and online. The whole family moves or nothing does: every member is checked first, running turns are
     * cancelled, and each member is marked `pendingDevice` (read-only here until the desktop acknowledges). A failure
     * half-way puts every member back as it was.
     */
    async sendToDevice(caller: QaapHandoffCaller, conversationId: string, raw: unknown): Promise<{
        readonly conversationIds: readonly string[]; readonly requests: readonly QaapHandoffDeviceRequest[] }> {
        const body = (raw ?? {}) as { deviceId?: unknown; start?: unknown };
        const deviceId = typeof body.deviceId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(body.deviceId) ? body.deviceId : undefined;
        if (!deviceId) {
            throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/deviceIdRequired', 'deviceId is required.'));
        }
        const startMessage = parseDeviceStartMessage(body.start, deviceId);
        if (!QAAP_HANDOFF_CONVERSATION_ID_PATTERN.test(conversationId)) {
            throw new QaapHandoffError('not_found', nls.localize('theia/qaap/handoff/unknownConversation', 'Unknown conversation.'));
        }
        const requested = this.store.get(conversationId);
        if (!requested || !this.ownedBy(requested, caller.userLogin) || !requested.ownerLogin) {
            throw new QaapHandoffError('not_found', nls.localize('theia/qaap/handoff/unknownConversation', 'Unknown conversation.'));
        }
        const ids = collectQaapFamilyIds([...conversationHeads(this.store.conversations)], conversationId);
        if (isQaapFamilyTooLarge(ids)) {
            throw new QaapHandoffError('family_ineligible', nls.localize('theia/qaap/handoff/familyTooLarge',
                'This task has {0} parts; at most {1} can move together, so none moved.', String(ids.length), String(QAAP_HANDOFF_MAX_FAMILY_SIZE)));
        }
        const rootId = ids[0];
        const members = ids.map(id => this.store.get(id)!);
        if (startMessage !== undefined && (members.length !== 1 || (requested.messages?.length ?? 0) > 0)) {
            // A first message is only for a new task: one conversation with nothing said yet.
            throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/startOnlyForNewTask',
                'Only a new task that has no messages yet can start on your computer.'));
        }
        for (const member of members) {
            if (!this.ownedBy(member, caller.userLogin) || !member.ownerLogin || this.inFlight.has(member.id) || member.handoff?.pendingDevice
                || (member.handoff && member.handoff.state !== 'cloud')) {
                throw new QaapHandoffError('family_ineligible', nls.localize('theia/qaap/handoff/familyMemberNotInCloud',
                    '"{0}" is not running in the cloud, so this task cannot move to your computer.', member.title || member.id));
            }
        }
        // Everything that can refuse refuses before anything changes.
        const kindOf = (member: QaapAgentConversation): 'return' | 'pull' => member.handoff?.state === 'cloud' && member.handoff.baseSha
            && (!member.handoff.originDeviceId || member.handoff.originDeviceId === deviceId) ? 'return' : 'pull';
        for (const member of members) {
            if (kindOf(member) === 'return') {
                // It came from this very desktop: it goes back through the export, which needs no remote base.
                continue;
            }
            try {
                await previewQaapHandoffSnapshot(this.git(), member.cwd);
            } catch (error) {
                throw new QaapHandoffError('family_ineligible', nls.localize('theia/qaap/handoff/familyMemberCannotMove',
                    '"{0}" cannot move to your computer: {1}', member.title || member.id, error instanceof Error ? error.message : String(error)));
            }
        }
        for (const member of members) {
            this.inFlight.add(member.id);
        }
        const before = new Map<string, QaapAgentConversation>();
        const requests: QaapHandoffDeviceRequest[] = [];
        let startedMessageId: string | undefined;
        try {
            const now = this.now();
            if (startMessage !== undefined) {
                // Visible at once and carried by the pulled document, but no turn starts here: the desktop runs it.
                startedMessageId = randomUUID();
                const firstMessage: QaapAgentMessage = { id: startedMessageId, role: 'user', content: startMessage, createdAt: now };
                this.store.updateHandoffConversation(members[0].id, current => ({ ...current, messages: [...current.messages, firstMessage], updatedAt: now }));
            }
            // Who is running is read for the whole family BEFORE anything is stopped: stopping the root cascades the Stop
            // to its delegated helpers, so a helper read after that looks idle and would not continue on the desktop.
            const runningIds = new Set(members.filter(member => this.isBusy(this.store.get(member.id)!)).map(member => member.id));
            for (const member of members) {
                const running = runningIds.has(member.id);
                if (running && this.isBusy(this.store.get(member.id)!)) {
                    this.store.cancel(member.id);
                }
                if (running) {
                    await this.waitUntilIdle(member.id);
                }
                const fresh = this.store.get(member.id)!;
                // A running turn, or a task that was given and never answered (a queued helper): it continues on the desktop.
                const continues = startMessage !== undefined || QaapHandoffFamilyContinuation.needsContinuation(fresh, running);
                before.set(member.id, member);
                const handoff = fresh.handoff;
                const firstTurn = startMessage !== undefined ? { firstTurn: true as const } : {};
                const pendingDevice: QaapHandoffPendingDevice = {
                    deviceId, requestId: randomUUID(), requestedAt: now,
                    kind: kindOf(fresh),
                    continuation: continues,
                    ...(handoff ? {} : { cloudBorn: true }),
                    rootConversationId: rootId,
                    ...firstTurn,
                };
                const { deviceFailure: _failure, ...kept } = handoff ?? { state: 'cloud' as const, epoch: 0 };
                this.setHandoff(member.id, { ...kept, pendingDevice });
                requests.push({
                    requestId: pendingDevice.requestId, conversationId: member.id, rootConversationId: rootId,
                    kind: pendingDevice.kind, continuation: continues, requestedAt: now, ...firstTurn,
                });
            }
        } catch (error) {
            for (const [id, original] of before) {
                this.store.updateHandoffConversation(id, current => ({ ...current, ...(original.handoff ? { handoff: original.handoff } : { handoff: undefined }) }));
            }
            if (startedMessageId !== undefined) {
                // The first message was appended before the failure: it goes too, so nothing is half sent.
                const removed = startedMessageId;
                this.store.updateHandoffConversation(members[0].id, current => ({ ...current, messages: current.messages.filter(message => message.id !== removed) }));
            }
            throw error;
        } finally {
            for (const member of members) {
                this.inFlight.delete(member.id);
            }
        }
        this.auth.logSecurityEvent('handoff_send_to_device', { userLogin: caller.userLogin, conversationId, members: ids.length, deviceId });
        console.info(`[qaap-device-handoff] send-to-device ${conversationId}: family of ${ids.length}, device=${deviceId.slice(0, 8)}, kinds=${requests.map(request => request.kind).join(',')}`);
        return { conversationIds: ids, requests };
    }

    /**
     * The desktop pulls a conversation born in the cloud (`kind: 'pull'`): a snapshot of its working tree (the same
     * filters and limits as a move) and the conversation document. Idempotent: the same request answers again.
     */
    async pullConversation(caller: QaapHandoffCaller, conversationId: string, raw: unknown, deviceId: string | undefined): Promise<QaapDecodedHandoffFrame<QaapHandoffPullHeader>> {
        const requestId = (raw as { requestId?: unknown } | undefined)?.requestId;
        const conv = this.requireOwned(caller, conversationId);
        const pending = conv.handoff.pendingDevice;
        if (!pending || typeof requestId !== 'string' || pending.requestId !== requestId || pending.kind !== 'pull' || !deviceId || pending.deviceId !== deviceId) {
            throw new QaapHandoffError('stale_epoch', nls.localize('theia/qaap/handoff/noSuchDeviceRequest', 'This request is no longer pending.'));
        }
        if (this.inFlight.has(conversationId)) {
            throw new QaapHandoffError('busy', nls.localize('theia/qaap/handoff/thisConversationIsAlreadyMoving', 'This conversation is already moving.'));
        }
        this.inFlight.add(conversationId);
        try {
            const { manifest, bundle } = await createQaapHandoffSnapshot(this.git(), conv.cwd, conversationId, { now: () => pending.requestedAt });
            console.info(`[qaap-device-handoff] pull ${conversationId}: sha=${manifest.snapshotSha.slice(0, 8)} bytes=${bundle.length}`);
            return {
                header: {
                    requestId, kind: 'pull', continuation: pending.continuation, rootConversationId: pending.rootConversationId,
                    epoch: conv.handoff.epoch, manifest, conversation: toQaapHandoffConversationDocument(conv, 'cloud'),
                },
                bundle,
            };
        } finally {
            this.inFlight.delete(conversationId);
        }
    }

    /**
     * The desktop answers for one conversation. `ok` finishes the move (a pulled conversation now lives there, read-only
     * here; an exported one was already handed back); `error` puts it back as it was and tells the phone once.
     */
    deviceAck(caller: QaapHandoffCaller, conversationId: string, raw: unknown, deviceId: string | undefined): QaapHandoffLease {
        const body = (raw ?? {}) as { requestId?: unknown; ok?: unknown; error?: unknown; declined?: unknown };
        const conv = this.requireOwned(caller, conversationId);
        const handoff = conv.handoff;
        const pending = handoff.pendingDevice;
        if (typeof body.requestId !== 'string' || typeof body.ok !== 'boolean') {
            throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/requestIdAndOkRequired', 'requestId and ok are required.'));
        }
        if (!pending) {
            // An exported conversation (or one that already failed) has nothing pending: the answer is a replay.
            if (body.ok && handoff.state === 'local' && handoff.movedToDevice) {
                return this.leaseOf(conv);
            }
            throw new QaapHandoffError('stale_epoch', nls.localize('theia/qaap/handoff/noSuchDeviceRequest', 'This request is no longer pending.'));
        }
        if (pending.requestId !== body.requestId || !deviceId || pending.deviceId !== deviceId) {
            throw new QaapHandoffError('stale_epoch', nls.localize('theia/qaap/handoff/noSuchDeviceRequest', 'This request is no longer pending.'));
        }
        const now = this.now();
        if (body.ok) {
            const { pendingDevice: _pending, ...rest } = handoff;
            const moved = this.setHandoff(conversationId, {
                ...rest, state: 'local', epoch: handoff.epoch + 1, lastSyncAt: now, returnedAt: now,
                exportRequestId: pending.requestId, movedToDevice: { deviceId: pending.deviceId, at: now },
            })!;
            console.info(`[qaap-device-handoff] ack ok ${conversationId}: now on the desktop, epoch=${handoff.epoch + 1}`);
            return this.leaseOf(moved);
        }
        this.restoreAfterDeviceFailure(conv, body.declined === true ? 'declined' : 'error');
        console.info(`[qaap-device-handoff] ack error ${conversationId}: ${typeof body.error === 'string' ? body.error.slice(0, 120) : 'unspecified'}; restored`);
        return this.leaseOf(this.store.get(conversationId) ?? conv);
    }

    /**
     * The desktop is still working on a request (a long clone, a big snapshot): the 2 minute window of the whole family
     * counts from now. Only for the device the request was made for.
     */
    claimDeviceRequest(caller: QaapHandoffCaller, conversationId: string, raw: unknown, deviceId: string | undefined): QaapHandoffLease {
        const requestId = (raw as { requestId?: unknown } | undefined)?.requestId;
        const conv = this.requireOwned(caller, conversationId);
        const pending = conv.handoff.pendingDevice;
        if (!pending || typeof requestId !== 'string' || pending.requestId !== requestId || !deviceId || pending.deviceId !== deviceId) {
            throw new QaapHandoffError('stale_epoch', nls.localize('theia/qaap/handoff/noSuchDeviceRequest', 'This request is no longer pending.'));
        }
        return this.leaseOf(this.setHandoff(conversationId, { ...conv.handoff, pendingDevice: { ...pending, claimedAt: this.now() } }) ?? conv);
    }

    /** Puts a conversation whose move to a device failed back as it was; the phone shows `deviceFailure` once. */
    protected restoreAfterDeviceFailure(conv: QaapAgentConversation, reason: 'timeout' | 'error' | 'declined'): void {
        const handoff = conv.handoff;
        const pending = handoff?.pendingDevice;
        if (!handoff || !pending) {
            return;
        }
        const { pendingDevice: _pending, ...rest } = handoff;
        const failure = { at: this.now(), deviceId: pending.deviceId, reason };
        if (pending.cloudBorn) {
            // It never had a lease: it is a plain cloud conversation again (the notice rides on a minimal marker).
            this.store.updateHandoffConversation(conv.id, current => ({ ...current, handoff: { ...rest, deviceFailure: failure } }));
        } else {
            this.setHandoff(conv.id, { ...rest, deviceFailure: failure });
        }
    }

    /**
     * Requests the desktop did not answer within {@link QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS}: every member of that family
     * still waiting is restored (the cancelled turn is not resumed) and flagged for the phone. Returns the ids restored.
     */
    sweepPendingDevices(now = this.now()): string[] {
        // A family is one unit: it waits as long as its most recently claimed member, and is restored as a whole.
        const families = new Map<string, QaapAgentConversationHead[]>();
        for (const conv of [...conversationHeads(this.store.conversations)]) {
            const pending = conv.handoff?.pendingDevice;
            if (pending) {
                const key = `${pending.rootConversationId}\u0000${pending.deviceId}`;
                const family = families.get(key);
                if (family) {
                    family.push(conv);
                } else {
                    families.set(key, [conv]);
                }
            }
        }
        const restored: string[] = [];
        for (const members of families.values()) {
            const deadline = Math.max(...members.map(member => member.handoff!.pendingDevice!.claimedAt ?? member.handoff!.pendingDevice!.requestedAt));
            if (now - deadline < QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS || members.some(member => this.inFlight.has(member.id))) {
                continue;
            }
            for (const member of members) {
                // Only a family that timed out is loaded: the restore writes the full row.
                const conv = this.store.get(member.id);
                if (!conv) {
                    continue;
                }
                this.restoreAfterDeviceFailure(conv, 'timeout');
                console.info(`[qaap-device-handoff] request ${conv.id} timed out: restored in the cloud`);
                restored.push(conv.id);
            }
        }
        return restored;
    }

    // -----------------------------------------------------------------------------------------------------------
    // Export, lease, heartbeat
    // -----------------------------------------------------------------------------------------------------------

    async exportConversation(caller: QaapHandoffCaller, conversationId: string, raw: unknown, deviceId?: string): Promise<QaapDecodedHandoffFrame<QaapHandoffExportHeader>> {
        const body = (raw ?? {}) as Record<string, unknown>;
        const clientRequestId = typeof body.clientRequestId === 'string' && CLIENT_REQUEST_ID_PATTERN.test(body.clientRequestId) ? body.clientRequestId : undefined;
        const epoch = typeof body.epoch === 'number' && Number.isSafeInteger(body.epoch) ? body.epoch : undefined;
        const haveSha = typeof body.haveSha === 'string' && SHA_PATTERN.test(body.haveSha) ? body.haveSha : undefined;
        if (!clientRequestId || epoch === undefined || !haveSha) {
            throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/clientrequestidEpochAndHaveshaAre', 'clientRequestId, epoch and haveSha are required.'));
        }
        const conv = this.requireOwned(caller, conversationId);
        const handoff = conv.handoff!;
        // A conversation waiting for one desktop is exported to that desktop only, and only as a return (a pull is not one).
        if (handoff.pendingDevice && (handoff.pendingDevice.kind !== 'return' || !deviceId || handoff.pendingDevice.deviceId !== deviceId)) {
            throw new QaapHandoffError('stale_epoch', nls.localize('theia/qaap/handoff/noSuchDeviceRequest', 'This request is no longer pending.'));
        }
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
            const { pendingDevice, ...withoutPending } = handoff;
            const returned = this.setHandoff(conversationId, {
                ...withoutPending,
                ...(pendingDevice ? { movedToDevice: { deviceId: pendingDevice.deviceId, at: now } } : {}),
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

    /**
     * The desktop confirms the epoch it believes in; a stale one is told so (`stale_epoch`). On a mirror, `armed: true`
     * stores `armedUntil = now + ttlMs` (clamped, default 60 s) and `armed: false` clears it.
     */
    heartbeat(caller: QaapHandoffCaller, conversationId: string, raw: unknown): QaapHandoffLease {
        const body = (raw ?? {}) as { epoch?: unknown; armed?: unknown; ttlMs?: unknown };
        const conv = this.requireOwned(caller, conversationId);
        if (typeof body.epoch !== 'number' || body.epoch !== conv.handoff.epoch) {
            throw new QaapHandoffError('stale_epoch', nls.localize('theia/qaap/handoff/theLeaseMovedOnRefresh', 'The lease moved on; refresh it first.'));
        }
        if (body.armed !== undefined && typeof body.armed !== 'boolean') {
            throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/badHeartbeat', 'Invalid heartbeat.'));
        }
        const now = this.now();
        let next: QaapConversationHandoffState = { ...conv.handoff, heartbeatAt: now };
        if (isQaapHandoffMirror(conv.handoff)) {
            if (body.armed === true) {
                const { disarmedAt: _disarmedAt, ...rearmed } = next;
                next = { ...rearmed, armedUntil: now + clampArmedTtl(body.ttlMs) };
            } else if (body.armed === false) {
                const { armedUntil: _armedUntil, ...disarmed } = next;
                next = { ...disarmed, disarmedAt: now };
            }
        }
        return this.leaseOf(this.setHandoff(conversationId, next) ?? conv);
    }

    // -----------------------------------------------------------------------------------------------------------
    // Remote control of a task the phone started on the computer (`qaap-remote-control-protocol.ts`)
    // -----------------------------------------------------------------------------------------------------------

    /**
     * The phone asks whether its login may control this conversation: answers the computer that holds the lease and the
     * epoch it holds it at. Only the owner, and only while the computer holds the lease. It never supplies a command.
     */
    authorizeRemote(caller: QaapHandoffCaller, conversationId: string): QaapRemoteAuthorizeResponse {
        const conv = this.requireOwned(caller, conversationId);
        const handoff = conv.handoff;
        const movedTo = handoff.movedToDevice;
        if (handoff.state !== 'local' || handoff.pendingDevice || !movedTo) {
            throw new QaapHandoffError('stale_epoch', nls.localize('theia/qaap/handoff/theLeaseMovedOnRefresh', 'The lease moved on; refresh it first.'));
        }
        return { deviceId: movedTo.deviceId, epoch: handoff.epoch };
    }

    /**
     * The computer publishes the changed messages and the state of a task the phone started on it. Accepted only from the
     * computer that holds the lease, at its epoch, with a `seq` newer than the last accepted one; anything else is
     * `stale_epoch`. The status stays as it is: the cloud copy never runs the turn. Answers the ids the cloud still needs.
     */
    receiveLive(caller: QaapHandoffCaller, conversationId: string, rawHeader: unknown, deviceId: string | undefined): QaapRemoteLiveResponse {
        const conv = this.requireOwned(caller, conversationId);
        if (!isQaapRemoteLiveHeader(rawHeader)) {
            throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/remoteLiveInvalid', 'Invalid live update.'));
        }
        const header = rawHeader;
        const handoff = conv.handoff;
        const movedTo = handoff.movedToDevice;
        if (handoff.state !== 'local' || handoff.pendingDevice || !deviceId || !movedTo || movedTo.deviceId !== deviceId
            || header.epoch !== handoff.epoch || header.seq <= (handoff.live?.seq ?? -1)) {
            throw new QaapHandoffError('stale_epoch', nls.localize('theia/qaap/handoff/theLeaseMovedOnRefresh', 'The lease moved on; refresh it first.'));
        }
        const held = this.liveRevisions.get(conversationId) ?? new Map<string, string>();
        const merged = mergeQaapRemoteLive(conv.messages, held, header);
        const live: QaapRemoteLiveView = { ...sanitizeQaapRemoteLiveState(header.state), seq: header.seq, at: this.now() };
        const next: QaapAgentConversation = {
            ...conv, messages: merged.messages, handoff: { ...handoff, live },
            pendingUserMessages: mergeQaapRemoteLiveQueue(conv.pendingUserMessages, header.state, merged.messages),
            // Every accepted push moves it on: clients drop a summary older than the last message, and the conditional GET
            // answers "not changed" while it stands still. A computer whose clock runs ahead cannot push it past now.
            updatedAt: Math.max(conv.updatedAt + 1, Math.min(header.state.updatedAt, this.now())),
        };
        if (!this.store.applyRemoteLive(conversationId, next, merged.changed)) {
            throw new QaapHandoffError('not_found', nls.localize('theia/qaap/handoff/unknownConversation', 'Unknown conversation.'));
        }
        this.liveRevisions.set(conversationId, nextQaapRemoteLiveRevisions(header, held, merged.messages));
        return { ok: true, missing: merged.missing };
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

    protected isBusy(conv: QaapAgentConversationHead): boolean {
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
            ...(isQaapHandoffMirror(handoff) ? { mirror: true } : {}),
            ...(handoff?.armedUntil ? { armedUntil: handoff.armedUntil } : {}),
            ...(handoff?.auto ? { auto: handoff.auto } : {}),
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

/** The armed lease length a heartbeat asks for, within the cloud's bounds. */
function clampArmedTtl(raw: unknown): number {
    const ttl = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : QAAP_HANDOFF_DEFAULT_ARMED_TTL_MS;
    return Math.min(QAAP_HANDOFF_MAX_ARMED_TTL_MS, Math.max(QAAP_HANDOFF_MIN_ARMED_TTL_MS, ttl));
}

/** The part of a conversation that travels, from either side (`location`: where its messages ran). */
export function toQaapHandoffConversationDocument(conv: QaapAgentConversation, location: 'local' | 'cloud'): QaapHandoffConversationDocument {
    return {
        id: conv.id,
        title: conv.title,
        agentId: conv.agentId,
        ...(conv.agentModel ? { agentModel: conv.agentModel } : {}),
        createdAt: conv.createdAt,
        // Empty agent placeholders never travel.
        messages: conv.messages.filter(message => !isQaapHandoffPlaceholderMessage(message)).map(message => toDocumentMessage(message, location)),
        ...(conv.pendingUserMessages?.length ? { pendingUserMessages: conv.pendingUserMessages.map(withoutPendingAttachments) } : {}),
        ...(conv.contextCompaction ? { contextCompaction: conv.contextCompaction } : {}),
        ...(conv.interactionModeId ? { interactionModeId: conv.interactionModeId } : {}),
        ...(conv.effort ? { effort: conv.effort } : {}),
        ...(conv.approvalPolicyId ? { approvalPolicyId: conv.approvalPolicyId } : {}),
        ...(conv.toolApprovalRules ? { toolApprovalRules: conv.toolApprovalRules } : {}),
        ...(conv.autoApprove === false ? { autoApprove: false } : {}),
        ...(conv.contextWindowSize ? { contextWindowSize: conv.contextWindowSize } : {}),
        ...(conv.parentConversationId ? { parentConversationId: conv.parentConversationId } : {}),
    };
}

/** A queued message as it travels: its attachment refs point at the sender's store, so they never leave it. */
function withoutPendingAttachments(message: QaapPendingUserMessage): QaapPendingUserMessage {
    const { attachments: _attachments, ...rest } = message;
    return rest;
}

export function sanitizePending(raw: readonly unknown[]): QaapPendingUserMessage[] {
    return raw.flatMap(item => {
        const value = (item ?? {}) as Partial<QaapPendingUserMessage>;
        return typeof value.id === 'string' && typeof value.content === 'string' && typeof value.createdAt === 'number'
            ? [{
                id: value.id.slice(0, 200), content: value.content, createdAt: value.createdAt,
                // Without it the delivered message (it gets a new id) cannot be matched, and the queued copy never goes.
                ...(typeof value.clientMessageId === 'string' && value.clientMessageId ? { clientMessageId: value.clientMessageId.slice(0, 200) } : {}),
            }]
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

/** A mirror promotion that is ready except for the switch (`doc/qaap-move-to-device-handoff.md`: families promote all or nothing). */
interface PreparedMirrorPromotion {
    readonly id: string;
    readonly expectedEpoch: number;
    /** A turn was running when the mirror was taken: it continues after the promotion. */
    readonly running: boolean;
    readonly commit: () => QaapAgentConversation;
    readonly abort: () => Promise<void>;
}

/** Returned handoffs (lease back on the desktop) older than `retentionMs` and not swept yet. */
export function selectQaapHandoffSweepCandidates(conversations: Iterable<QaapAgentConversationHead>, now: number,
    retentionMs = QAAP_HANDOFF_RETENTION_MS): QaapAgentConversationHead[] {
    const selected: QaapAgentConversationHead[] = [];
    for (const conv of conversations) {
        const handoff = conv.handoff;
        if (handoff?.state === 'local' && typeof handoff.returnedAt === 'number' && !handoff.sweptAt && now - handoff.returnedAt >= retentionMs) {
            selected.push(conv);
        }
    }
    return selected;
}
