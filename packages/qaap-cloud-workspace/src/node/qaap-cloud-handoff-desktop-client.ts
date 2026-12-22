// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { randomUUID } from 'crypto';
import { inject, injectable } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import * as fs from 'fs';
import * as path from 'path';
import {
    QAAP_HANDOFF_FRAMING_CONTENT_TYPE,
    QAAP_HANDOFF_IMPORT_PATH,
    QAAP_HANDOFF_MIRROR_PATH,
    qaapHandoffActivatePath,
    qaapHandoffDeviceAckPath,
    qaapHandoffDeviceClaimPath,
    qaapHandoffExportPath,
    qaapHandoffHeartbeatPath,
    qaapHandoffPullPath,
    qaapHandoffLeasePath,
    type QaapConversationHandoffState,
    type QaapHandoffActivateResponse,
    type QaapHandoffAutoMarker,
    type QaapHandoffDeviceRequest,
    type QaapHandoffPullHeader,
    type QaapHandoffHeartbeatRequest,
    type QaapHandoffMirrorHeader,
    type QaapHandoffConversationDelta,
    type QaapHandoffConversationDocument,
    type QaapHandoffErrorCode,
    type QaapHandoffExportHeader,
    type QaapHandoffImportHeader,
    type QaapHandoffImportResponse,
    type QaapHandoffLease,
    type QaapHandoffManifest,
    type QaapLocalHandoffPreview,
    type QaapLocalHandoffResult,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QAAP_SKIP_AUTH_USER_LOGIN, parseQaapWorkspaceRepoRoot, resolveQaapReposRoot, resolveRepositoryWorkspacePath, resolveUserReposRoot } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import {
    applyQaapHandoffSnapshotIntoWorktree,
    applyQaapReturnBundleLocally,
    parseQaapGithubRepoIdentity,
    parseQaapHandoffManifest,
    createQaapHandoffSnapshot,
    createQaapHandoffSnapshotCommit,
    parseQaapHandoffReturnManifest,
    previewQaapHandoffSnapshot,
    QaapHandoffError,
    qaapHandoffRef,
    qaapLocalHandoffGit,
    type QaapHandoffGit,
} from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
import { QaapAgentEffort } from '@theia/qaap-shared-core/lib/common/qaap-agent-effort';
import { decodeQaapHandoffFrame, encodeQaapHandoffFrame } from '@theia/qaap-shared-core/lib/node/qaap-handoff-framing';
import type { QaapHandoffNoticeKind } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';
import type { QaapAgentConversation, QaapAgentMessage } from '../common/qaap-agent-conversation';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { collectQaapFamilyIds, isQaapFamilyTooLarge, QAAP_HANDOFF_MAX_FAMILY_SIZE } from './qaap-handoff-family';
import { QaapHandoffFamilyContinuation } from './qaap-handoff-family-continuation';
import { QaapConversationWorktreeService } from './qaap-conversation-worktree';
import { QaapCloudHandoffTransport, type QaapCloudHandoffTransportRequest, type QaapCloudHandoffTransportResponse } from './qaap-cloud-handoff-transport';
import {
    appendHandoffNotice,
    formatQaapHandoffBackNotice,
    sanitizePending,
    toStoredMessage,
    formatQaapHandoffMovedNotice,
    isQaapHandoffPlaceholderMessage,
    toQaapHandoffConversationDocument,
} from './qaap-handoff-conversation-service';
import { conversationHeads } from './qaap-tracked-conversation-map';

const TRANSFER_TIMEOUT_MS = 15 * 60_000;
/**
 * After this long a `moving` attempt the cloud does not hold can no longer land (the control plane gives a transfer
 * 10 minutes, the desktop 15): a local failure may then restore the previous lease.
 */
const TRANSIT_SETTLE_MS = 30 * 60_000;
/** Snapshot commits of a mirror carry this fixed date, so an unchanged tree gives the same snapshot commit every time. */
const MIRROR_SNAPSHOT_TIME_MS = 1_000_000_000_000;
/**
 * The last user message of a conversation document: its id and text. Used for the first message of a task started on
 * another device, which stays in the arriving copy until its turn is really posted.
 */
function lastUserMessage(messages: readonly { readonly id?: unknown; readonly role?: unknown; readonly content?: unknown }[]): { readonly id: string; readonly content: string } | undefined {
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (message.role === 'user' && typeof message.id === 'string') {
            return { id: message.id, content: typeof message.content === 'string' ? message.content : '' };
        }
    }
    return undefined;
}

/** A conversation born in the cloud that now exists on this computer (not yet acknowledged to the cloud). */
export interface QaapPulledConversation {
    readonly conversationId: string;
    readonly repoRoot: string;
    readonly worktreePath: string;
    readonly branch?: string;
    /** Messages the conversation had when it arrived: more than that means somebody wrote to it. */
    readonly messageCount: number;
    /** The request that brought it (the confirmation and the claims name it). */
    readonly requestId: string;
}
/** What a mirror upload reports back: which snapshot and conversation state the cloud now holds. */
export interface QaapAutoMirrorResult {
    readonly uploaded: boolean;
    readonly snapshotSha: string;
    readonly messageCount: number;
    readonly epoch: number;
    /** Size of the bundle sent (0 when nothing was uploaded). */
    readonly bytes: number;
}
/** What a family member that was running continues with in the cloud. */
const FAMILY_CLOUD_CONTINUATION_MESSAGE = 'This task was moved from the user\'s computer to the cloud while a turn was running, so that turn was stopped. '
    + 'Check the working tree (git status and git diff) to see where it stopped, then continue and finish the task.';
const IN_TRANSIT = (): string => nls.localize('theia/qaap/handoff/inTransit', 'This conversation is moving between this computer and Qaaq cloud. Try again in a moment.');

/**
 * Desktop side of moving a conversation (`doc/qaap-cloud-handoff.md`, step 3), desktop runtime only. Every request goes
 * through {@link QaapCloudHandoffTransport} (the Electron main process adds the link token).
 *
 * - {@link moveToCloud}: at a turn boundary, snapshot the working tree, upload it with the conversation (same id) and
 *   mark the local copy `handoff.state = 'cloud'` (read-only here).
 * - {@link bringBack}: ask the cloud for the lease back (export), apply the return bundle (fast path or a task worktree
 *   on conflict), merge the messages the cloud added, and mark the conversation `local` again.
 */
@injectable()
export class QaapCloudHandoffDesktopClient {

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapConversationWorktreeService)
    protected readonly worktrees: QaapConversationWorktreeService;

    @inject(QaapCloudHandoffTransport)
    protected readonly transport: QaapCloudHandoffTransport;

    protected readonly inFlight = new Set<string>();

    protected git(): QaapHandoffGit {
        return qaapLocalHandoffGit;
    }

    protected now(): number {
        return Date.now();
    }

    /**
     * Moves a conversation to the cloud together with its task family (`doc/qaap-move-to-device-handoff.md`): the root and
     * every conversation fanned out from it travel as one. All or nothing: every member is checked first (naming the one
     * that cannot move), running turns are stopped here and continue in the cloud, and a failure half-way brings the
     * members already moved back. `single` moves just this conversation (the family's own rollbacks use it).
     */
    async moveToCloud(conversationId: string,
        options: { readonly start?: { readonly message: string }; readonly omitPaths?: readonly string[]; readonly single?: boolean } = {}): Promise<QaapLocalHandoffResult> {
        const family = options.single ? [conversationId] : this.localFamily(conversationId);
        this.assertFamilySize(family);
        if (family.length <= 1) {
            return this.moveOneToCloud(conversationId, options);
        }
        return this.moveFamilyToCloud(family, options);
    }

    /** A family that is too big is refused as a whole: it never moves as a silent subset. */
    protected assertFamilySize(ids: readonly string[]): void {
        if (isQaapFamilyTooLarge(ids)) {
            throw new QaapHandoffError('family_ineligible', nls.localize('theia/qaap/handoff/familyTooLarge',
                'This task has {0} parts; at most {1} can move together, so none moved.', String(ids.length), String(QAAP_HANDOFF_MAX_FAMILY_SIZE)));
        }
    }

    /** The task family of `conversationId` on this computer, root first. */
    protected localFamily(conversationId: string): string[] {
        return collectQaapFamilyIds([...conversationHeads(this.store.conversations)], conversationId);
    }

    protected async moveFamilyToCloud(ids: readonly string[], options: { readonly omitPaths?: readonly string[] }): Promise<QaapLocalHandoffResult> {
        const members = ids.map(id => this.requireConversation(id));
        for (const member of members) {
            if (member.handoff && member.handoff.state !== 'local') {
                throw new QaapHandoffError('family_ineligible', nls.localize('theia/qaap/handoff/familyMemberAlreadyMoved',
                    '"{0}" is already in Qaaq cloud or moving, so this task cannot move as a whole.', member.title || member.id));
            }
        }
        for (const member of members) {
            try {
                await previewQaapHandoffSnapshot(this.git(), member.cwd, member === members[0] && options.omitPaths?.length ? { omitPaths: options.omitPaths } : {});
            } catch (error) {
                throw new QaapHandoffError('family_ineligible', nls.localize('theia/qaap/handoff/familyMemberCannotMoveToCloud',
                    '"{0}" cannot move to the cloud, so nothing moved: {1}', member.title || member.id, error instanceof Error ? error.message : String(error)));
            }
        }
        const running = new Set<string>();
        // Who is running is read for the whole family BEFORE anything is stopped: stopping the root cascades the Stop to
        // its delegated helpers, so a helper read after that looks idle and would not continue in the cloud.
        const busyIds = new Set(members.filter(member => this.isBusy(this.requireConversation(member.id))).map(member => member.id));
        for (const member of members) {
            const busy = busyIds.has(member.id);
            if (busy && this.isBusy(this.requireConversation(member.id))) {
                this.store.cancel(member.id);
            }
            if (busy) {
                await this.waitUntilSettled(member.id);
            }
            // A running turn, or a task that was given and never answered: it continues in the cloud.
            if (QaapHandoffFamilyContinuation.needsContinuation(this.requireConversation(member.id), busy)) {
                running.add(member.id);
            }
        }
        console.info(`[qaap-device-handoff] moving a family of ${members.length} to the cloud (${running.size} running turn(s) continue there)`);
        const moved: string[] = [];
        let rootResult: QaapLocalHandoffResult | undefined;
        try {
            for (const member of members) {
                const result = await this.moveOneToCloud(member.id, {
                    ...(running.has(member.id) ? { start: { message: QaapHandoffFamilyContinuation.messageFor(
                        FAMILY_CLOUD_CONTINUATION_MESSAGE, QaapHandoffFamilyContinuation.childrenOf(members, member.id)) } } : {}),
                    ...(member === members[0] && options.omitPaths?.length ? { omitPaths: options.omitPaths } : {}),
                });
                moved.push(member.id);
                rootResult ??= result;
            }
        } catch (error) {
            console.info(`[qaap-device-handoff] family move failed (${error instanceof Error ? error.message : String(error)}); bringing ${moved.length} member(s) back`);
            for (const id of [...moved].reverse()) {
                await this.bringBackOne(id, { force: true })
                    .catch(rollbackError => console.warn('[qaap-device-handoff] could not roll a family member back', id, rollbackError instanceof Error ? rollbackError.message : String(rollbackError)));
            }
            throw error;
        }
        return rootResult!;
    }

    /** Waits for a cancelled turn to stop (at most 30 s). */
    protected async waitUntilSettled(conversationId: string): Promise<void> {
        const deadline = this.now() + 30_000;
        while (this.now() < deadline) {
            const conv = this.store.get(conversationId);
            if (!conv || !this.isBusy(conv)) {
                return;
            }
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw new QaapHandoffError('busy', nls.localize('theia/qaap/handoff/theRunningTurnDidNot', 'The running turn did not stop in time.'));
    }

    /** One conversation, without its family. */
    protected async moveOneToCloud(conversationId: string,
        options: { readonly start?: { readonly message: string }; readonly omitPaths?: readonly string[] } = {}): Promise<QaapLocalHandoffResult> {
        return this.exclusive(conversationId, async () => {
            const conv = this.requireConversation(conversationId);
            // A `moving` lease seen here is an attempt whose outcome is unknown (answer lost, crash, quit): no move of this
            // conversation is in flight in this process. Ask the cloud first; when it does not hold the conversation, retry
            // with the same epoch and request id, so the cloud replays the import if it lands meanwhile.
            const leftover = conv.handoff?.state === 'moving' ? conv.handoff : undefined;
            if (leftover?.auto) {
                // The automatic handoff owns this lease until it is settled (it never moves by a manual retry).
                throw new QaapHandoffError('busy', IN_TRANSIT());
            }
            if (leftover) {
                const settled = await this.settleMoving(conv, leftover);
                if (settled) {
                    return settled;
                }
            }
            const prior: QaapConversationHandoffState | undefined = leftover ? this.priorOf(leftover) : conv.handoff;
            if (prior && prior.state !== 'local') {
                throw new QaapHandoffError('already_in_cloud', nls.localize('theia/qaap/handoff/alreadyMoved', 'This conversation is already in Qaaq cloud.'));
            }
            if (this.isBusy(conv)) {
                throw new QaapHandoffError('busy', nls.localize('theia/qaap/handoff/waitForTurn', 'Wait for the current turn to finish, then move the conversation.'));
            }
            const epoch = leftover?.epoch ?? (prior?.epoch ?? 0) + 1;
            const clientRequestId = leftover?.clientRequestId ?? randomUUID();
            this.setHandoff(conversationId, {
                ...(prior ?? {}), state: 'moving', epoch, clientRequestId, transitStartedAt: leftover?.transitStartedAt ?? this.now(),
            });
            // Restores the previous lease, but only while the cloud cannot hold this import: a leftover attempt may still
            // land (or have landed) until it is older than any transfer can take.
            const giveUp = (): void => {
                if (!leftover || this.transitExpired(leftover)) {
                    this.restoreHandoff(conversationId, prior);
                }
            };
            let snapshot: Awaited<ReturnType<typeof createQaapHandoffSnapshot>>;
            try {
                snapshot = await createQaapHandoffSnapshot(this.git(), conv.cwd, conversationId,
                    options.omitPaths?.length ? { omitPaths: options.omitPaths } : {});
            } catch (error) {
                giveUp();
                throw error;
            }
            const { manifest, bundle } = snapshot;
            const header: QaapHandoffImportHeader = {
                clientRequestId, epoch, manifest, conversation: this.toDocument(conv), localPath: conv.cwd,
                ...(options.start?.message?.trim() ? { start: { message: options.start.message.trim() } } : {}),
            };
            let response: QaapCloudHandoffTransportResponse;
            try {
                response = await this.sendTransfer({
                    method: 'POST', path: QAAP_HANDOFF_IMPORT_PATH, contentType: QAAP_HANDOFF_FRAMING_CONTENT_TYPE,
                    body: encodeQaapHandoffFrame(header, bundle), timeoutMs: TRANSFER_TIMEOUT_MS,
                });
            } catch (error) {
                // Refused before leaving this computer: nothing reached the cloud. Anything else: unknown, stay `moving`.
                if (this.neverSent(error)) {
                    giveUp();
                }
                throw error;
            }
            let lease: QaapHandoffLease;
            let cloudPath: string | undefined;
            if (response.status === 200 || response.status === 201) {
                const result = this.json<QaapHandoffImportResponse>(response);
                lease = result.lease;
                cloudPath = result.cloudPath;
            } else {
                const code = this.errorCode(response);
                if (code === 'busy' && response.status === 409) {
                    // An earlier attempt of this import is still being applied in the cloud.
                    throw this.interrupted();
                }
                if (code !== 'already_in_cloud') {
                    giveUp();
                    throw this.errorFrom(response);
                }
                // A previous attempt may have landed although its answer was lost: adopt the cloud's lease.
                const cloudLease = await this.fetchCloudLease(conversationId);
                if (cloudLease?.state !== 'cloud') {
                    giveUp();
                    throw this.errorFrom(response);
                }
                lease = cloudLease;
            }
            // From here the cloud holds the conversation: a failure below leaves `moving`, and the next attempt adopts it.
            return this.markInCloud(conv, lease, clientRequestId, manifest, cloudPath);
        });
    }

    /**
     * Brings a conversation back with its task family: every member that is in the cloud is checked first, then they come
     * back in order, and a failure half-way sends the ones already back to the cloud again (never half a family here).
     */
    async bringBack(conversationId: string, options: { readonly force?: boolean; readonly single?: boolean } = {}): Promise<QaapLocalHandoffResult> {
        const wholeFamily = options.single ? [] : this.localFamily(conversationId);
        this.assertFamilySize(wholeFamily);
        const inCloud = options.single ? [] : wholeFamily.filter(id => {
            const state = this.store.get(id)?.handoff?.state;
            return state === 'cloud' || state === 'returning';
        });
        if (inCloud.length <= 1) {
            return this.bringBackOne(conversationId, options);
        }
        for (const id of inCloud) {
            const member = this.requireConversation(id);
            const lease = await this.fetchCloudLease(id);
            if (!lease || (lease.state !== 'cloud' && lease.state !== 'returning')) {
                throw new QaapHandoffError('family_ineligible', nls.localize('theia/qaap/handoff/familyMemberNotInCloud',
                    '"{0}" is not running in the cloud, so this task cannot move as a whole.', member.title || member.id));
            }
            if (lease.busy && options.force !== true) {
                throw new QaapHandoffError('busy', nls.localize('theia/qaap/handoff/aTurnIsRunningIn',
                    'A turn is running in the cloud. Wait for it to finish or bring the conversation back anyway.'));
            }
        }
        console.info(`[qaap-device-handoff] bringing a family of ${inCloud.length} back from the cloud`);
        const done: string[] = [];
        let rootResult: QaapLocalHandoffResult | undefined;
        try {
            for (const id of inCloud) {
                const result = await this.bringBackOne(id, { force: options.force });
                done.push(id);
                rootResult ??= result;
            }
        } catch (error) {
            console.info(`[qaap-device-handoff] family bring-back failed (${error instanceof Error ? error.message : String(error)}); sending ${done.length} member(s) back to the cloud`);
            for (const id of [...done].reverse()) {
                await this.moveOneToCloud(id).catch(rollbackError => console.warn('[qaap-device-handoff] could not roll a family member back', id,
                    rollbackError instanceof Error ? rollbackError.message : String(rollbackError)));
            }
            throw error;
        }
        return rootResult!;
    }

    protected async bringBackOne(conversationId: string, options: { readonly force?: boolean } = {}): Promise<QaapLocalHandoffResult> {
        return this.exclusive(conversationId, async () => {
            const conv = this.requireConversation(conversationId);
            const handoff = conv.handoff;
            if (!handoff || handoff.state === 'local') {
                return { ok: true, state: 'local', epoch: handoff?.epoch ?? 0 };
            }
            if ((handoff.state !== 'cloud' && handoff.state !== 'returning') || !handoff.baseSha) {
                throw new QaapHandoffError('busy', IN_TRANSIT());
            }
            // The same request id for every attempt until the conversation is back: a retry after a lost answer (or after
            // a refusal while an earlier export was still running) makes the cloud replay that export.
            const exportRequestId = handoff.exportRequestId ?? randomUUID();
            const cloudState: QaapConversationHandoffState = { ...handoff, state: 'cloud', exportRequestId };
            this.setHandoff(conversationId, { ...handoff, state: 'returning', exportRequestId, transitStartedAt: handoff.transitStartedAt ?? this.now() });
            let response: QaapCloudHandoffTransportResponse;
            try {
                response = await this.sendTransfer({
                    method: 'POST', path: qaapHandoffExportPath(conversationId), contentType: 'application/json',
                    body: Buffer.from(JSON.stringify({ clientRequestId: exportRequestId, epoch: handoff.epoch, haveSha: handoff.baseSha, force: options.force === true })),
                    timeoutMs: TRANSFER_TIMEOUT_MS,
                });
            } catch (error) {
                // Unknown outcome (the cloud may have released the lease): stay `returning`, the next attempt replays.
                if (this.neverSent(error) && handoff.state === 'cloud') {
                    this.setHandoff(conversationId, cloudState);
                }
                throw error;
            }
            if (response.status !== 200) {
                if (this.errorCode(response) === 'stale_epoch') {
                    await this.settleStaleExport(conversationId, cloudState);
                } else {
                    this.setHandoff(conversationId, cloudState);
                }
                throw this.errorFrom(response);
            }
            // The cloud released the lease: a failure below leaves `returning`, and the next attempt replays the export.
            const frame = decodeQaapHandoffFrame<QaapHandoffExportHeader>(response.body);
            const returnManifest = parseQaapHandoffReturnManifest(frame.header.returnManifest);
            if (returnManifest.haveSha !== handoff.baseSha) {
                throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/wrongBase', 'The cloud answered for another snapshot.'));
            }
            const movedHeadSha = handoff.headSha ?? await this.parentOf(conv.cwd, handoff.baseSha);
            const baseRepo = conv.parallelBaseCwd ?? conv.cwd;
            const applied = await applyQaapReturnBundleLocally({
                git: this.git(), repoRoot: conv.cwd, conversationId, bundle: frame.bundle, returnManifest, movedHeadSha,
                // Automatic handoff only: an untouched tree gives way to the cloud result, which continued from the mirror.
                ...(handoff.auto?.suspendedSha ? { replaceLocalEditsSince: handoff.auto.suspendedSha } : {}),
                createWorktree: startSha => this.createLocalWorktree(baseRepo, conv.ownerLogin, startSha, conversationId, frame.header.lease.epoch),
            });
            const now = this.now();
            this.store.updateHandoffConversation(conversationId, current => {
                const merged = mergeQaapHandoffDelta(current, frame.header.delta, agentId => this.store.isKnownAgentId(agentId));
                return {
                    ...merged,
                    ...(applied.kind === 'conflict' ? {
                        cwd: applied.worktreePath,
                        parallelBaseCwd: baseRepo,
                        ...(applied.branch ? { worktreeBranch: applied.branch } : {}),
                    } : {}),
                    handoff: { state: 'local', epoch: frame.header.lease.epoch, lastSyncAt: now, uploadedSha: returnManifest.snapshotSha },
                };
            });
            const cloudTurns = (Array.isArray(frame.header.delta?.messages) ? frame.header.delta.messages : [])
                .filter(message => message?.role === 'user').length;
            this.addNotice(conversationId, formatQaapHandoffBackNotice(cloudTurns, applied.kind === 'fast-forward' ? returnManifest.changedFiles : undefined), 'back');
            if (applied.kind === 'fast-forward' && applied.replacedLocalEdits) {
                this.addNotice(conversationId, nls.localize('theia/qaap/handoff/replacedLocalEdits',
                    'Local edits made after the last cloud sync were replaced by the cloud result (kept in a backup ref)'), 'back');
            }
            return {
                ok: true, state: 'local', epoch: frame.header.lease.epoch, applied: applied.kind,
                ...(applied.kind === 'conflict' ? { worktreePath: applied.worktreePath } : {}),
            };
        });
    }

    /**
     * Settles a `moving` lease of an earlier attempt: when the cloud holds the conversation under that epoch, record it
     * as moved (the import landed, its answer was lost). `undefined`: the cloud does not hold it (yet); the caller retries
     * the same import. An unreachable cloud throws and leaves the lease `moving`.
     */
    protected async settleMoving(conv: QaapAgentConversation, leftover: QaapConversationHandoffState): Promise<QaapLocalHandoffResult | undefined> {
        const lease = await this.fetchCloudLease(conv.id);
        if (lease?.state !== 'cloud' || lease.epoch !== leftover.epoch) {
            return undefined;
        }
        return this.markInCloud(conv, lease, leftover.clientRequestId ?? randomUUID(), undefined, undefined);
    }

    /**
     * An export refused with `stale_epoch`: the desktop's epoch is not the cloud's. While the cloud still holds the
     * conversation, take its epoch (the next attempt then works); otherwise the outcome is unknown: stay `returning`.
     */
    protected async settleStaleExport(conversationId: string, cloudState: QaapConversationHandoffState): Promise<void> {
        let lease: QaapHandoffLease | undefined;
        try {
            lease = await this.fetchCloudLease(conversationId);
        } catch {
            return;
        }
        if (lease?.state === 'cloud') {
            this.setHandoff(conversationId, { ...cloudState, epoch: lease.epoch });
        }
    }

    /** Records the cloud's lease locally: `cloud`, read-only here. */
    protected async markInCloud(conv: QaapAgentConversation, lease: QaapHandoffLease, clientRequestId: string,
        manifest: QaapHandoffManifest | undefined, cloudPath: string | undefined, notice?: string | false): Promise<QaapLocalHandoffResult> {
        const conversationId = conv.id;
        const baseSha = lease.baseSha ?? manifest?.snapshotSha;
        let headSha: string | undefined;
        if (baseSha && manifest && baseSha === manifest.snapshotSha) {
            headSha = manifest.headSha;
        } else if (baseSha && (await this.git()(conv.cwd, ['cat-file', '-e', `${baseSha}^{commit}`])).status === 0) {
            headSha = await this.parentOf(conv.cwd, baseSha);
            await this.git()(conv.cwd, ['update-ref', qaapHandoffRef(conversationId, 'out'), baseSha]);
        }
        this.setHandoff(conversationId, {
            state: 'cloud', epoch: lease.epoch, ...(baseSha ? { baseSha, uploadedSha: baseSha } : {}), ...(headSha ? { headSha } : {}),
            lastSyncAt: this.now(), clientRequestId,
        });
        // A new task created for the cloud has no messages yet: no notice row ahead of its first message.
        const hasMessages = (this.store.get(conversationId)?.messages ?? []).some(message => !isQaapHandoffPlaceholderMessage(message));
        if (hasMessages && notice !== false) {
            this.addNotice(conversationId, notice ?? (manifest
                ? formatQaapHandoffMovedNotice(manifest)
                : nls.localize('theia/qaap/handoff/movedToCloudResumed', 'Moved to cloud')));
        }
        return { ok: true, state: 'cloud', epoch: lease.epoch, ...(manifest ? { manifest } : {}), ...(cloudPath ? { cloudPath } : {}) };
    }

    // -----------------------------------------------------------------------------------------------------------
    // Automatic handoff (`doc/qaap-auto-cloud-handoff.md`): mirror, heartbeat, activate, adopt
    // -----------------------------------------------------------------------------------------------------------

    /**
     * Uploads a mirror of the running conversation: the same snapshot, framing and limits as a move, but the desktop
     * keeps the lease (the cloud copy is read-only). With `previous` equal to the new snapshot and message count nothing
     * is sent (`uploaded: false`). Errors keep their code (`stale_epoch`: the cloud owns the conversation now).
     */
    async mirror(conversationId: string, previous?: { readonly snapshotSha: string; readonly messageCount: number }): Promise<QaapAutoMirrorResult> {
        return this.exclusive(conversationId, async () => {
            const conv = this.requireConversation(conversationId);
            if (conv.handoff && conv.handoff.state !== 'local') {
                throw new QaapHandoffError('already_in_cloud', nls.localize('theia/qaap/handoff/alreadyMoved', 'This conversation is already in Qaaq cloud.'));
            }
            const epoch = conv.handoff?.epoch ?? 0;
            const { manifest, bundle } = await createQaapHandoffSnapshot(this.git(), conv.cwd, conversationId, { now: () => MIRROR_SNAPSHOT_TIME_MS });
            const messageCount = conv.messages.length;
            if (previous && previous.snapshotSha === manifest.snapshotSha && previous.messageCount === messageCount) {
                return { uploaded: false, snapshotSha: manifest.snapshotSha, messageCount, epoch, bytes: 0 };
            }
            const header: QaapHandoffMirrorHeader = {
                clientRequestId: randomUUID(), epoch, manifest, conversation: { ...this.toDocument(conv), running: this.isBusy(conv) }, localPath: conv.cwd,
            };
            const response = await this.sendTransfer({
                method: 'POST', path: QAAP_HANDOFF_MIRROR_PATH, contentType: QAAP_HANDOFF_FRAMING_CONTENT_TYPE,
                body: encodeQaapHandoffFrame(header, bundle), timeoutMs: TRANSFER_TIMEOUT_MS,
            });
            if (response.status !== 200 && response.status !== 201) {
                throw this.errorFrom(response);
            }
            return { uploaded: true, snapshotSha: manifest.snapshotSha, messageCount, epoch, bytes: bundle.length };
        });
    }

    /** Heartbeat of the lease the desktop holds; `armed` / `ttlMs` arm or disarm the cloud's takeover of the mirror. */
    async heartbeat(conversationId: string, request: QaapHandoffHeartbeatRequest): Promise<QaapHandoffLease> {
        const response = await this.sendTransfer({
            method: 'POST', path: qaapHandoffHeartbeatPath(conversationId), contentType: 'application/json',
            body: Buffer.from(JSON.stringify(request)), timeoutMs: 20_000,
        });
        if (response.status !== 200) {
            throw this.errorFrom(response);
        }
        return this.json<QaapHandoffLease>(response);
    }

    /** Asks the cloud to promote the mirror now (the computer is going to sleep). */
    async activate(conversationId: string, epoch: number): Promise<QaapHandoffActivateResponse> {
        const response = await this.sendTransfer({
            method: 'POST', path: qaapHandoffActivatePath(conversationId), contentType: 'application/json',
            body: Buffer.from(JSON.stringify({ clientRequestId: randomUUID(), epoch })), timeoutMs: 60_000,
        });
        if (response.status !== 200 && response.status !== 201) {
            throw this.errorFrom(response);
        }
        return this.json<QaapHandoffActivateResponse>(response);
    }

    /**
     * The computer is going to sleep: snapshot the local tree (same filters and limits as a move) under
     * `refs/qaap/handoff/<id>/suspended`, so a return onto an untouched tree can replace the edits made after the last
     * mirror, with this ref as their backup. Returns the snapshot sha, or `undefined` when it cannot be made.
     */
    async snapshotSuspended(conversationId: string): Promise<string | undefined> {
        const conv = this.store.get(conversationId);
        if (!conv) {
            return undefined;
        }
        try {
            const snapshot = await createQaapHandoffSnapshotCommit(this.git(), conv.cwd);
            await this.git()(conv.cwd, ['update-ref', qaapHandoffRef(conversationId, 'suspended'), snapshot.snapshotSha]);
            return snapshot.snapshotSha;
        } catch (error) {
            console.warn('[qaap-auto-handoff] could not snapshot the tree at suspend', error instanceof Error ? error.message : String(error));
            return undefined;
        }
    }

    /**
     * The cloud took the conversation automatically (the lease says `cloud` at a newer epoch): record it locally, read-only
     * here, with the `auto` marker, ready for {@link bringBack}.
     */
    async adoptAutoCloudLease(conversationId: string, lease: QaapHandoffLease, auto: QaapHandoffAutoMarker): Promise<void> {
        await this.exclusive(conversationId, async () => {
            const conv = this.requireConversation(conversationId);
            await this.markInCloud(conv, lease, randomUUID(), undefined, undefined, auto.reason === 'suspend'
                ? nls.localize('theia/qaap/handoff/autoMovedNoticeSuspend', 'Moved to the cloud when this computer slept')
                : nls.localize('theia/qaap/handoff/autoMovedNoticeLost', 'Moved to the cloud when this computer stopped responding'));
            this.store.updateHandoffConversation(conversationId, current => ({ ...current, handoff: { ...current.handoff!, auto } }));
        });
    }

    // -----------------------------------------------------------------------------------------------------------
    // Move to a device (`doc/qaap-move-to-device-handoff.md`): a conversation born in the cloud arrives here
    // -----------------------------------------------------------------------------------------------------------

    /**
     * Takes a conversation born in the cloud: asks the cloud for its snapshot (`pull`), finds the repository on this
     * computer (or clones it into the canonical workspace path, so it lands on the project's one card), applies the snapshot
     * into a task worktree from the GitHub base and creates the local conversation under the same id with the lease here.
     * The cloud is NOT told yet: the caller acknowledges once the whole family arrived.
     */
    async pullFromCloud(request: QaapHandoffDeviceRequest): Promise<QaapPulledConversation> {
        return this.exclusive(request.conversationId, async () => {
            const id = request.conversationId;
            const existing = this.store.get(id);
            if (existing?.handoff?.arriving) {
                // The leftover of an earlier attempt that was never confirmed: it is thrown away, not a reason to refuse.
                await this.discardArriving(existing);
            } else if (existing) {
                throw new QaapHandoffError('conflict', nls.localize('theia/qaap/handoff/idTaken', 'A cloud conversation already uses this id.'));
            }
            const response = await this.sendTransfer({
                method: 'POST', path: qaapHandoffPullPath(id), contentType: 'application/json',
                body: Buffer.from(JSON.stringify({ requestId: request.requestId })), timeoutMs: TRANSFER_TIMEOUT_MS,
            });
            if (response.status !== 200) {
                throw this.errorFrom(response);
            }
            const frame = decodeQaapHandoffFrame<QaapHandoffPullHeader>(response.body);
            const header = frame.header;
            const manifest = parseQaapHandoffManifest(header.manifest);
            const doc = header.conversation;
            if (!doc || doc.id !== id || !Array.isArray(doc.messages) || !Number.isSafeInteger(header.epoch)) {
                throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/badAnswer', 'Qaaq cloud sent an unexpected answer.'));
            }
            const repoRoot = await this.resolveLocalRepository(manifest.repoIdentity);
            const login = this.localOwnerLogin();
            const worktree = await applyQaapHandoffSnapshotIntoWorktree({
                git: this.git(), repoRoot, bundle: frame.bundle, manifest, conversationId: id,
                ensureBase: () => this.fetchBaseLocally(repoRoot, manifest.baseRef, id),
                createWorktree: startSha => this.createLocalWorktree(repoRoot, login, startSha, id, header.epoch + 1),
            });
            const now = this.now();
            const agentId = this.store.isKnownAgentId(doc.agentId) ? doc.agentId : this.store.taskRunner.defaultAgent(login);
            // "Run in <computer>": the first message stays in the copy, marked on the arrival, until its turn is really posted
            // (then it is taken off and posted once, so the turn shows it once). A restart before that finds the marker.
            const first = request.firstTurn ? lastUserMessage(doc.messages) : undefined;
            const messages = doc.messages.filter(message => !isQaapHandoffPlaceholderMessage(message)).map(message => toStoredMessage(message, 'cloud'));
            const arrived = nls.localize('theia/qaap/handoff/movedHereNotice', 'Moved here from the cloud');
            const compaction = doc.contextCompaction as QaapAgentConversation['contextCompaction'] | undefined;
            const effort = QaapAgentEffort.parse(doc.effort);
            const conversation: QaapAgentConversation = {
                id, cwd: worktree.worktreePath, agentId,
                ...(doc.agentModel ? { agentModel: doc.agentModel as QaapAgentConversation['agentModel'], qaiqModel: doc.agentModel as QaapAgentConversation['agentModel'] } : {}),
                title: doc.title || nls.localize('theia/qaap/handoff/untitled', 'Moved conversation'),
                status: 'idle', createdAt: doc.createdAt, updatedAt: now,
                // A new task started for this computer ("Run in") was not moved from anywhere: no notice row and no toast.
                messages: messages.length > 0 && !request.firstTurn ? appendHandoffNotice(messages, arrived, now, 'back') : messages,
                ownerLogin: login, parallelBaseCwd: repoRoot,
                ...(worktree.branch ? { worktreeBranch: worktree.branch } : {}),
                ...(doc.parentConversationId ? { parentConversationId: doc.parentConversationId } : {}),
                ...(doc.interactionModeId ? { interactionModeId: doc.interactionModeId } : {}),
                ...(doc.approvalPolicyId ? { approvalPolicyId: doc.approvalPolicyId } : {}),
                ...(doc.toolApprovalRules ? { toolApprovalRules: doc.toolApprovalRules as QaapAgentConversation['toolApprovalRules'] } : {}),
                ...(doc.autoApprove === false ? { autoApprove: false } : {}),
                ...(doc.contextWindowSize ? { contextWindowSize: doc.contextWindowSize } : {}),
                ...(effort ? { effort } : {}),
                ...(compaction?.status === 'complete' ? { contextCompaction: compaction } : {}),
                ...(doc.pendingUserMessages?.length ? { pendingUserMessages: sanitizePending(doc.pendingUserMessages) } : {}),
                // Read-only until the cloud confirms: an acknowledgement that is late or fails must never leave it writable on
                // both sides.
                handoff: {
                    state: 'local', epoch: header.epoch + 1, uploadedSha: manifest.snapshotSha, lastSyncAt: now, ...(request.firstTurn ? {} : { movedHereAt: now }),
                    arriving: { requestId: request.requestId, since: now, ...(first ? { firstTurn: { messageId: first.id } } : {}) },
                },
            };
            this.store.upsertHandoffConversation(conversation);
            console.info(`[qaap-device-handoff] pulled ${id}: worktree ready, epoch=${header.epoch + 1}`);
            return {
                conversationId: id, repoRoot, worktreePath: worktree.worktreePath, ...(worktree.branch ? { branch: worktree.branch } : {}),
                messageCount: conversation.messages.length, requestId: request.requestId,
            };
        });
    }

    /**
     * Throws a pulled conversation away again (a family member failed, or the cloud took the request back): its record, its
     * worktree and its branch; the cloned repository stays. A conversation somebody already wrote to is kept, never deleted.
     * Returns whether it was discarded.
     */
    async discardPulled(pulled: QaapPulledConversation, options: { readonly force?: boolean } = {}): Promise<boolean> {
        const conv = this.store.get(pulled.conversationId);
        if (!options.force && conv && (this.isBusy(conv) || conv.messages.length > pulled.messageCount)) {
            console.warn(`[qaap-device-handoff] ${pulled.conversationId} changed since it arrived: kept, not discarded`);
            return false;
        }
        this.store.delete(pulled.conversationId);
        const git = this.git();
        await git(pulled.repoRoot, ['worktree', 'remove', '--force', pulled.worktreePath]).catch(() => undefined);
        if (pulled.branch) {
            await git(pulled.repoRoot, ['branch', '-D', pulled.branch]).catch(() => undefined);
        }
        return true;
    }

    /** The leftover of an arrival that was never confirmed (a crash, a cloud that restored it): same as {@link discardPulled}. */
    async discardArriving(conv: QaapAgentConversation): Promise<boolean> {
        const repoRoot = conv.parallelBaseCwd ?? conv.cwd;
        return this.discardPulled({
            conversationId: conv.id, repoRoot, worktreePath: conv.cwd, ...(conv.worktreeBranch ? { branch: conv.worktreeBranch } : {}),
            messageCount: conv.messages.length, requestId: conv.handoff?.arriving?.requestId ?? '',
        });
    }

    /** The cloud confirmed the arrival: the conversation is writable here now. */
    finalizeArrival(conversationId: string): void {
        this.store.updateHandoffConversation(conversationId, conv => {
            if (!conv.handoff?.arriving) {
                return conv;
            }
            const { arriving: _arriving, ...rest } = conv.handoff;
            return { ...conv, handoff: rest };
        });
    }

    /** "Still working on it": tells the cloud to keep the request's window open for the whole family. */
    async claimDeviceRequest(request: QaapHandoffDeviceRequest): Promise<void> {
        const response = await this.sendTransfer({
            method: 'POST', path: qaapHandoffDeviceClaimPath(request.conversationId), contentType: 'application/json',
            body: Buffer.from(JSON.stringify({ requestId: request.requestId })), timeoutMs: 20_000,
        });
        if (response.status !== 200) {
            throw this.errorFrom(response);
        }
    }

    /** Tells the cloud this device took (or could not take) a request; the cloud finishes or restores the conversation. */
    async acknowledgeDeviceRequest(request: QaapHandoffDeviceRequest,
        outcome: { readonly ok: boolean; readonly error?: string; readonly declined?: boolean }): Promise<void> {
        const response = await this.sendTransfer({
            method: 'POST', path: qaapHandoffDeviceAckPath(request.conversationId), contentType: 'application/json',
            body: Buffer.from(JSON.stringify({
                requestId: request.requestId, ok: outcome.ok, ...(outcome.error ? { error: outcome.error.slice(0, 200) } : {}),
                ...(outcome.declined ? { declined: true } : {}),
            })), timeoutMs: 30_000,
        });
        if (response.status !== 200) {
            throw this.errorFrom(response);
        }
    }

    /** The login new local conversations belong to on this computer: the one of the existing ones, else the dev bucket. */
    protected localOwnerLogin(): string {
        const counts = new Map<string, number>();
        for (const conv of conversationHeads(this.store.conversations)) {
            if (conv.ownerLogin) {
                counts.set(conv.ownerLogin, (counts.get(conv.ownerLogin) ?? 0) + 1);
            }
        }
        return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? QAAP_SKIP_AUTH_USER_LOGIN;
    }

    /**
     * The clone of `github:owner/repo` on this computer: the root of an existing project whose canonical path (or whose
     * `origin`) is that repository, so the conversation joins that project's one card; otherwise the canonical clone path
     * under the workspaces directory, cloned from GitHub when it does not exist yet.
     */
    protected async resolveLocalRepository(repoIdentity: string): Promise<string> {
        const wanted = /^github:([^/]+)\/([^/]+)$/.exec(repoIdentity);
        if (!wanted) {
            throw new QaapHandoffError('not_github_remote', nls.localize('theia/qaap/handoff/onlyRepositoriesWithAGithub', 'Only repositories with a GitHub remote can move to the cloud.'));
        }
        const [, owner, repo] = wanted;
        const roots = new Set<string>();
        for (const conv of conversationHeads(this.store.conversations)) {
            roots.add(conv.parallelBaseCwd ?? conv.cwd);
        }
        const isRepo = (root: string): boolean => fs.existsSync(path.join(root, '.git'));
        for (const root of roots) {
            const clone = parseQaapWorkspaceRepoRoot(root);
            if (clone && clone.owner.toLowerCase() === owner.toLowerCase() && clone.repo.toLowerCase() === repo.toLowerCase() && isRepo(root)) {
                return root;
            }
        }
        for (const root of roots) {
            if (isRepo(root) && await this.originIdentity(root) === repoIdentity.toLowerCase()) {
                return root;
            }
        }
        const reposRoot = resolveQaapReposRoot();
        const target = resolveRepositoryWorkspacePath(reposRoot, this.localOwnerLogin(), owner, repo);
        const userRoot = path.resolve(resolveUserReposRoot(reposRoot, this.localOwnerLogin()));
        const relative = path.relative(userRoot, path.resolve(target));
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || relative.split(path.sep).length !== 2) {
            // An owner or repository name that points outside the user's workspace directory is never cloned into.
            throw new QaapHandoffError('not_github_remote', nls.localize('theia/qaap/handoff/onlyRepositoriesWithAGithub', 'Only repositories with a GitHub remote can move to the cloud.'));
        }
        if (isRepo(target)) {
            return target;
        }
        console.info(`[qaap-device-handoff] cloning ${repoIdentity} into the workspaces directory`);
        await this.cloneRepository(owner, repo, target);
        return target;
    }

    protected async originIdentity(root: string): Promise<string | undefined> {
        const result = await this.git()(root, ['remote', 'get-url', 'origin']);
        return result.status === 0 ? parseQaapGithubRepoIdentity(result.stdout.trim())?.toLowerCase() : undefined;
    }

    /** Clones from GitHub with this computer's own git credentials. Overridable (specs clone from a local bare repository). */
    protected async cloneRepository(owner: string, repo: string, target: string): Promise<void> {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const result = await this.git()(path.dirname(target), ['clone', '--quiet', this.cloneUrl(owner, repo), target], { timeoutMs: 15 * 60_000 });
        if (result.status !== 0) {
            throw new QaapHandoffError('repository_unavailable', nls.localize('theia/qaap/handoff/cloneFailedHere',
                'Could not clone {0}/{1} on this computer: {2}', owner, repo, result.stderr.trim().slice(0, 300)));
        }
    }

    protected cloneUrl(owner: string, repo: string): string {
        return `https://github.com/${owner}/${repo}.git`;
    }

    /** The base commit's branch from GitHub into `refs/qaap/handoff/<id>/base`, with this computer's credentials. */
    protected async fetchBaseLocally(repoRoot: string, baseRef: string, conversationId: string): Promise<void> {
        const result = await this.git()(repoRoot, ['fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', '--', 'origin',
            `+refs/heads/${baseRef}:${qaapHandoffRef(conversationId, 'in').replace(/\/in$/, '/base')}`], { timeoutMs: 5 * 60_000 });
        if (result.status !== 0) {
            throw new QaapHandoffError('no_remote_base', nls.localize('theia/qaap/handoff/baseFetchFailed', 'Could not fetch {0} from GitHub: {1}', baseRef, result.stderr.trim().slice(0, 300)));
        }
    }

    /** The lease before a `moving` attempt (`undefined` for a first move). */
    protected priorOf(moving: QaapConversationHandoffState): QaapConversationHandoffState | undefined {
        if (moving.epoch <= 1) {
            return undefined;
        }
        const { clientRequestId: _request, transitStartedAt: _started, ...rest } = moving;
        return { ...rest, state: 'local', epoch: moving.epoch - 1 };
    }

    /** True once a transfer started longer ago than any transfer (and its processing in the cloud) can take. */
    protected transitExpired(handoff: QaapConversationHandoffState): boolean {
        return handoff.transitStartedAt === undefined || this.now() - handoff.transitStartedAt > TRANSIT_SETTLE_MS;
    }

    /**
     * The cloud's lease of a conversation; `undefined` when the cloud does not know it (404). Throws when the outcome is
     * unknown (connection, gateway) or the request is refused.
     */
    protected async fetchCloudLease(conversationId: string): Promise<QaapHandoffLease | undefined> {
        const response = await this.sendTransfer({ method: 'GET', path: qaapHandoffLeasePath(conversationId), timeoutMs: 30_000 });
        if (response.status === 404) {
            return undefined;
        }
        if (response.status !== 200) {
            throw this.errorFrom(response);
        }
        return this.json<QaapHandoffLease>(response);
    }

    /**
     * Sends a transfer. A thrown error (other than a refusal before anything left this computer) or a gateway / server
     * answer (5xx, 408) is an unknown outcome: the cloud may have done it. Both become `transfer_interrupted`.
     */
    protected async sendTransfer(request: QaapCloudHandoffTransportRequest): Promise<QaapCloudHandoffTransportResponse> {
        let response: QaapCloudHandoffTransportResponse;
        try {
            response = await this.transport.send(request);
        } catch (error) {
            if (this.neverSent(error)) {
                throw error;
            }
            throw this.interrupted();
        }
        if (response.status === 0 || response.status === 408 || response.status >= 500) {
            throw this.interrupted();
        }
        return response;
    }

    /** Refused by the Electron main process before any byte left this computer (not linked, route refused). */
    protected neverSent(error: unknown): boolean {
        return error instanceof QaapHandoffError && (error.code === 'not_linked' || error.code === 'bad_request');
    }

    protected interrupted(): QaapHandoffError {
        return new QaapHandoffError('transfer_interrupted', nls.localize('theia/qaap/handoff/interrupted',
            'The connection to Qaaq cloud dropped before it answered. Try again: the transfer picks up where it stopped.'));
    }

    /**
     * Dry run of {@link moveToCloud} for the confirmation dialog: the same snapshot and checks, nothing uploaded, no lease
     * or ref changed.
     */
    async preview(conversationId: string, options: { readonly omitPaths?: readonly string[] } = {}): Promise<QaapLocalHandoffPreview> {
        const conv = this.requireConversation(conversationId);
        const preview = await previewQaapHandoffSnapshot(this.git(), conv.cwd, options.omitPaths?.length ? { omitPaths: options.omitPaths } : {});
        return { ok: true, ...preview };
    }

    async lease(conversationId: string): Promise<QaapHandoffLease> {
        this.requireConversation(conversationId);
        const lease = await this.fetchCloudLease(conversationId);
        if (!lease) {
            throw new QaapHandoffError('not_found', nls.localize('theia/qaap/handoff/unknownConversation', 'Unknown conversation.'));
        }
        return lease;
    }

    protected async exclusive<T>(conversationId: string, job: () => Promise<T>): Promise<T> {
        if (this.inFlight.has(conversationId)) {
            throw new QaapHandoffError('busy', IN_TRANSIT());
        }
        this.inFlight.add(conversationId);
        try {
            return await job();
        } finally {
            this.inFlight.delete(conversationId);
        }
    }

    protected requireConversation(conversationId: string): QaapAgentConversation {
        const conv = this.store.get(conversationId);
        if (!conv) {
            throw new QaapHandoffError('not_found', nls.localize('theia/qaap/handoff/unknownConversation', 'Unknown conversation.'));
        }
        return conv;
    }

    protected isBusy(conv: QaapAgentConversation): boolean {
        return conv.status === 'streaming' || this.store.getActiveTaskIdsForConversation(conv.id).length > 0;
    }

    protected setHandoff(conversationId: string, handoff: QaapConversationHandoffState): void {
        this.store.updateHandoffConversation(conversationId, conv => ({ ...conv, handoff }));
    }

    protected restoreHandoff(conversationId: string, prior: QaapConversationHandoffState | undefined): void {
        this.store.updateHandoffConversation(conversationId, conv => {
            const { handoff: _dropped, ...rest } = conv;
            return prior ? { ...rest, handoff: prior } : rest;
        });
    }

    protected async parentOf(cwd: string, sha: string): Promise<string> {
        const result = await this.git()(cwd, ['rev-parse', '--verify', `${sha}^1`]);
        const parent = result.stdout.trim();
        if (result.status !== 0 || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(parent)) {
            throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/missingSnapshot', 'The snapshot of this conversation is missing on this computer.'));
        }
        return parent;
    }

    protected async createLocalWorktree(baseRepo: string, ownerLogin: string | undefined, startSha: string, conversationId: string,
        epoch: number): Promise<{ worktreePath: string; branch: string }> {
        const created = await this.worktrees.create(baseRepo, ownerLogin, { ref: startSha });
        for (const name of [`qaap/handoff/${conversationId}`, `qaap/handoff/${conversationId}-${epoch}`]) {
            const renamed = await this.git()(created.worktreePath, ['branch', '-m', created.branch, name]);
            if (renamed.status === 0) {
                return { worktreePath: created.worktreePath, branch: name };
            }
        }
        return created;
    }

    protected addNotice(conversationId: string, text: string, kind: QaapHandoffNoticeKind = 'moved'): void {
        this.store.updateHandoffConversation(conversationId, conv => ({ ...conv, messages: appendHandoffNotice(conv.messages, text, this.now(), kind) }));
    }

    protected toDocument(conv: QaapAgentConversation): QaapHandoffConversationDocument {
        return toQaapHandoffConversationDocument(conv, 'local');
    }

    protected json<T>(response: QaapCloudHandoffTransportResponse): T {
        try {
            return JSON.parse(response.body.toString('utf8')) as T;
        } catch {
            throw new QaapHandoffError('cloud_unreachable', nls.localize('theia/qaap/handoff/badAnswer', 'Qaaq cloud sent an unexpected answer.'));
        }
    }

    protected errorCode(response: QaapCloudHandoffTransportResponse): QaapHandoffErrorCode | undefined {
        try {
            const body = JSON.parse(response.body.toString('utf8')) as { error?: unknown };
            return typeof body.error === 'string' ? body.error as QaapHandoffErrorCode : undefined;
        } catch {
            return undefined;
        }
    }

    protected errorFrom(response: QaapCloudHandoffTransportResponse): QaapHandoffError {
        let message: string | undefined;
        let paths: string[] | undefined;
        try {
            const body = JSON.parse(response.body.toString('utf8')) as { message?: unknown; paths?: unknown };
            message = typeof body.message === 'string' ? body.message.slice(0, 500) : undefined;
            paths = Array.isArray(body.paths) ? body.paths.filter((item): item is string => typeof item === 'string').slice(0, 50).map(item => item.slice(0, 300)) : undefined;
        } catch {
            message = undefined;
        }
        const code = this.errorCode(response) ?? (response.status === 401 ? 'not_linked' : response.status === 404 ? 'not_found' : 'cloud_unreachable');
        return new QaapHandoffError(code, message ?? nls.localize('theia/qaap/handoff/cloudError', 'Qaaq cloud refused the request ({0}).', String(response.status)),
            paths?.length ? { paths } : {});
    }
}

/**
 * Message fields the desktop accepts back from the cloud: what the transcript shows, never anything that steers how a
 * local turn runs (no context preamble, model fallback, loop or task bookkeeping).
 */
const RETURNED_MESSAGE_FIELDS = [
    'id', 'role', 'content', 'createdAt', 'traceEvents', 'segments', 'turnVerdict', 'runUserMessageId', 'runFinishedAt', 'error', 'turnAgentId',
] as const;

function sanitizeReturnedMessage(raw: unknown): QaapAgentMessage | undefined {
    const value = (raw ?? {}) as Record<string, unknown>;
    if (typeof value.id !== 'string' || !value.id || value.id.length > 200 || (value.role !== 'user' && value.role !== 'agent')
        || typeof value.content !== 'string' || typeof value.createdAt !== 'number') {
        return undefined;
    }
    const message: Record<string, unknown> = {};
    for (const field of RETURNED_MESSAGE_FIELDS) {
        const fieldValue = value[field];
        if (fieldValue === undefined) {
            continue;
        }
        if ((field === 'traceEvents' || field === 'segments') && !Array.isArray(fieldValue)) {
            continue;
        }
        if (field === 'turnVerdict' && (!fieldValue || typeof fieldValue !== 'object' || Array.isArray(fieldValue))) {
            continue;
        }
        if ((field === 'runUserMessageId' || field === 'error' || field === 'turnAgentId') && typeof fieldValue !== 'string') {
            continue;
        }
        if (field === 'runFinishedAt' && typeof fieldValue !== 'number') {
            continue;
        }
        message[field] = fieldValue;
    }
    return { ...(message as unknown as QaapAgentMessage), executionLocation: 'cloud' };
}

/**
 * Merges what the cloud added into the local conversation: messages by id (replaced when present, appended otherwise),
 * reduced to {@link RETURNED_MESSAGE_FIELDS} and marked as run in the cloud; the title; the agent only when this app
 * knows it; a well-formed compaction summary. Messages still queued in the cloud are dropped: they never start a turn
 * on this computer by themselves. The model stays the local one.
 */
export function mergeQaapHandoffDelta(conv: QaapAgentConversation, delta: QaapHandoffConversationDelta,
    isKnownAgentId: (agentId: string) => boolean): QaapAgentConversation {
    const incoming = (Array.isArray(delta?.messages) ? delta.messages : [])
        .filter(message => !isQaapHandoffPlaceholderMessage((message ?? {}) as Record<string, unknown>))
        .map(sanitizeReturnedMessage)
        .filter((message): message is QaapAgentMessage => !!message);
    const byId = new Map(incoming.map(message => [message.id, message]));
    const messages: QaapAgentMessage[] = conv.messages.map(message => byId.get(message.id) ?? message);
    const known = new Set(conv.messages.map(message => message.id));
    messages.push(...incoming.filter(message => !known.has(message.id)));
    const compaction = delta?.contextCompaction as Partial<NonNullable<QaapAgentConversation['contextCompaction']>> | undefined;
    const validCompaction = !!compaction && typeof compaction === 'object' && compaction.status === 'complete'
        && typeof compaction.summary === 'string' && typeof compaction.startedAt === 'number'
        && typeof compaction.compactedMessageCount === 'number' && compaction.compactedMessageCount >= 0
        && compaction.compactedMessageCount <= messages.length && typeof compaction.sourceMessageCount === 'number';
    const agentId = typeof delta?.agentId === 'string' && delta.agentId && isKnownAgentId(delta.agentId) ? delta.agentId : undefined;
    return {
        ...conv,
        messages,
        status: 'idle',
        ...(typeof delta?.title === 'string' && delta.title ? { title: delta.title.slice(0, 300) } : {}),
        ...(agentId ? { agentId } : {}),
        ...(validCompaction ? { contextCompaction: compaction as NonNullable<QaapAgentConversation['contextCompaction']> } : {}),
        updatedAt: Math.max(conv.updatedAt, typeof delta?.updatedAt === 'number' && Number.isFinite(delta.updatedAt) ? Math.min(delta.updatedAt, Date.now()) : 0),
    };
}
