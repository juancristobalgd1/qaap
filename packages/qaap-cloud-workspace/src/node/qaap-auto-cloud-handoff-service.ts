// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { isQaapDesktopRuntime } from '@theia/qaap-adapters/lib/common/qaap-desktop-runtime';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { isQaapCloudHandoffEnabled } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import {
    QAAP_HANDOFF_MAX_ARMED_TTL_MS,
    type QaapAutoHandoffSettings,
    type QaapCloudHandoffBridgeStatus,
    type QaapCloudHandoffPowerEvent,
    type QaapConversationHandoffState,
    type QaapHandoffAutoMarker,
    type QaapHandoffErrorCode,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapHandoffError, qaapLocalHandoffGit, type QaapHandoffGit } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import { isQaapConversationWritableHere } from './qaap-handoff-conversation-guard';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapAutoCloudHandoffSettingsStore } from './qaap-auto-cloud-handoff-settings-store';
import { QaapCloudHandoffDesktopClient } from './qaap-cloud-handoff-desktop-client';
import { QaapCloudHandoffTransport } from './qaap-cloud-handoff-transport';
import { appendHandoffNotice } from './qaap-handoff-conversation-service';
import { collectQaapFamilyIds } from './qaap-handoff-family';
import { QaapHandoffFamilyContinuation } from './qaap-handoff-family-continuation';
import { conversationHeads, type QaapAgentConversationHead } from './qaap-tracked-conversation-map';

/** Housekeeping tick: arms new running conversations, heartbeats, re-mirrors, starts reconcilers. */
export const QAAP_AUTO_HANDOFF_TICK_MS = 5_000;
/**
 * The lease the desktop asks for with every armed heartbeat: the longest the cloud grants. A computer that sleeps tells the
 * cloud itself (`activate`), so the expiry only matters when that did not get through; a short lease stopped running turns
 * for one slow request on a loaded computer.
 */
export const QAAP_AUTO_HANDOFF_TTL_MS = QAAP_HANDOFF_MAX_ARMED_TTL_MS;
export const QAAP_AUTO_HANDOFF_HEARTBEAT_MS = 15_000;
/** This long before the cloud may take the lease the desktop asks one last time, and stops its own turn without an OK. */
export const QAAP_AUTO_HANDOFF_FENCE_MARGIN_MS = 20_000;
/** The last question's deadline: shorter than the margin, so the turn stops before the lease ends. */
const LAST_HEARTBEAT_DEADLINE_MS = 10_000;
/** At most one re-mirror per conversation in this time. */
export const QAAP_AUTO_HANDOFF_REMIRROR_MS = 20_000;
/** Duplicate OS wake events (`resume` then `unlock-screen`) inside this window count once. */
export const QAAP_AUTO_HANDOFF_WAKE_COOLDOWN_MS = 3_000;
/** Reconcile polling: 1, 2, 4, 8, 15 s, then every 15 s while awake. */
export const QAAP_AUTO_HANDOFF_BACKOFF_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000];
/** While the cloud still runs the continuation turn. */
export const QAAP_AUTO_HANDOFF_BUSY_POLL_MS = 8_000;
/** After a failed attempt to arm a conversation (transient failure) the next one waits this long, growing to the cap. */
const ARM_RETRY_MS = 15_000;
const ARM_RETRY_MAX_MS = 120_000;
/** A failed bring-back is retried this often, at most {@link MAX_BRING_BACK_FAILURES} times, then left to the manual button. */
const BRING_BACK_RETRY_MS = 30_000;
const MAX_BRING_BACK_FAILURES = 5;
/** An unconfirmable disarm (offline) is retried for this long. */
const DISARM_GIVE_UP_MS = 10 * 60_000;
/** The `suspended` backup refs (the edits a cloud result replaced) are kept this long, like the cloud's returned handoffs. */
const SUSPENDED_REF_RETENTION_MS = 7 * 24 * 60 * 60_000;
const SUSPENDED_REF_CLEANUP_EVERY_MS = 60 * 60_000;
/** The cached "is this desktop linked" answer. */
const LINK_STATUS_TTL_MS = 30_000;

/** The message that resumes a turn locally after the cloud confirmed it never promoted (the turn was cancelled at suspend). */
const LOCAL_RESUME_MESSAGE = 'This computer went to sleep and your turn was interrupted. Check the working tree (git status and git diff), then continue and finish the task you were working on.';
/** The same when the turn was stopped because the lease could not be renewed: no sleep happened, so none is claimed. */
const LOCAL_RESUME_AFTER_LOST_CONTACT_MESSAGE = 'This computer lost contact with Qaaq cloud for a while and your turn was interrupted. Check the working tree (git status and git diff), then continue and finish the task you were working on.';

/** Failures that will not go away by waiting: the conversation is left alone until its repository state changes. */
const INELIGIBLE_CODES: ReadonlySet<QaapHandoffErrorCode> = new Set<QaapHandoffErrorCode>([
    'no_remote_base', 'no_remote', 'not_github_remote', 'secrets_in_unpushed_commits', 'bundle_too_large', 'bundle_invalid',
    'snapshot_failed', 'repository_unavailable', 'conflict', 'cloud_sign_in_required', 'plan_required',
]);

interface ArmedConversation {
    readonly id: string;
    readonly epoch: number;
    /** When the last heartbeat the cloud answered was SENT: the cloud's lease started no earlier than that. */
    lastHeartbeatOkAt: number;
    lastHeartbeatAt: number;
    /** The last heartbeat failed: the next tick tries again. */
    heartbeatFailed?: boolean;
    /** The heartbeats on their way: a disarm waits for them, or a late one would arm the cloud again. */
    inFlight?: Promise<unknown>;
    /** The last question before stopping the turn is open. */
    confirming?: boolean;
    lastMirrorAt: number;
    lastSnapshotSha: string;
    lastMessageCount: number;
    heartbeating: boolean;
    mirroring: boolean;
    disarming: boolean;
    disarmStartedAt?: number;
}

interface Reconciler {
    readonly id: string;
    attempt: number;
    bringBackFailures: number;
    timer?: unknown;
    running: boolean;
    reported: boolean;
}

/**
 * The automatic handoff of the desktop (`doc/qaap-auto-cloud-handoff.md`), desktop runtime only and only when the user
 * turned it on: while a local turn runs it keeps a mirror of the conversation in the cloud and a heartbeat that arms the
 * cloud to take over, cancels its own turn before the cloud could (self-fencing), moves the conversation when the
 * computer sleeps, and on wake brings it back (or resumes it locally once the cloud confirmed it never took it).
 *
 * Every timer and the clock are overridable ({@link now}, {@link scheduleInterval}, {@link scheduleTimeout}) so specs
 * drive the whole thing by hand; {@link tick} runs one housekeeping pass.
 */
@injectable()
export class QaapAutoCloudHandoffService implements BackendApplicationContribution {

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapCloudHandoffDesktopClient)
    protected readonly client: QaapCloudHandoffDesktopClient;

    @inject(QaapCloudHandoffTransport)
    protected readonly transport: QaapCloudHandoffTransport;

    @inject(QaapAutoCloudHandoffSettingsStore)
    protected readonly settingsStore: QaapAutoCloudHandoffSettingsStore;

    protected readonly armed = new Map<string, ArmedConversation>();
    protected readonly arming = new Set<string>();
    protected readonly nextArmAttemptAt = new Map<string, number>();
    protected readonly armFailures = new Map<string, number>();
    protected readonly reconcilers = new Map<string, Reconciler>();
    /** Conversations whose automatic bring-back kept failing: left to the manual button until the next wake. */
    protected readonly gaveUp = new Set<string>();
    /** `${cwd}\0${HEAD}` → why the conversation cannot move; the user hears it once. */
    protected readonly ineligible = new Map<string, string>();
    protected suspended = false;
    /** Counts suspends, so an arm that straddled one notices even if the computer already woke. */
    protected suspendCount = 0;
    protected lastWakeAt = 0;
    protected lastRefCleanupAt = 0;
    protected busyCount = 0;
    protected enabledCache: boolean | undefined;
    protected linkedCache: { readonly at: number; readonly linked: boolean } | undefined;
    protected tickTimer: unknown;
    protected readonly disposables: Array<() => void> = [];

    // -----------------------------------------------------------------------------------------------------------
    // Seams
    // -----------------------------------------------------------------------------------------------------------

    protected now(): number {
        return Date.now();
    }

    protected scheduleInterval(job: () => void, intervalMs: number): unknown {
        const timer = setInterval(job, intervalMs);
        timer.unref?.();
        return timer;
    }

    protected cancelInterval(timer: unknown): void {
        clearInterval(timer as ReturnType<typeof setInterval>);
    }

    protected scheduleTimeout(job: () => void, delayMs: number): unknown {
        const timer = setTimeout(job, delayMs);
        timer.unref?.();
        return timer;
    }

    protected cancelTimeout(timer: unknown): void {
        clearTimeout(timer as ReturnType<typeof setTimeout>);
    }

    /** `HEAD` of a working tree (the eligibility cache key); `undefined` when it cannot be read. */
    protected async headOf(cwd: string): Promise<string | undefined> {
        try {
            const result = await qaapLocalHandoffGit(cwd, ['rev-parse', '--verify', 'HEAD']);
            const head = result.stdout.trim();
            return result.status === 0 && head ? head : undefined;
        } catch {
            return undefined;
        }
    }

    protected git(): QaapHandoffGit {
        return qaapLocalHandoffGit;
    }

    /**
     * Deletes `refs/qaap/handoff/<id>/suspended` backups older than 7 days (by their commit date), except for a
     * conversation that is still settling an automatic handoff. Returns the refs deleted.
     */
    async cleanupSuspendedRefs(now = this.now()): Promise<string[]> {
        const deleted: string[] = [];
        const repos = new Set<string>();
        const active = new Set<string>();
        for (const conv of conversationHeads(this.store.conversations)) {
            repos.add(conv.cwd);
            if (this.needsReconcile(conv)) {
                active.add(conv.id);
            }
        }
        const git = this.git();
        for (const repo of [...repos].slice(0, 200)) {
            try {
                const listed = await git(repo, ['for-each-ref', '--format=%(refname)%09%(committerdate:unix)', 'refs/qaap/handoff/']);
                if (listed.status !== 0) {
                    continue;
                }
                for (const line of listed.stdout.split(/\r?\n/)) {
                    const [ref, seconds] = line.split('\t');
                    const match = /^refs\/qaap\/handoff\/([^/]+)\/suspended$/.exec(ref ?? '');
                    if (match && !active.has(match[1]) && now - Number(seconds) * 1000 >= SUSPENDED_REF_RETENTION_MS) {
                        await git(repo, ['update-ref', '-d', ref]);
                        deleted.push(ref);
                    }
                }
            } catch {
                // Not a repository (any more): nothing to clean.
            }
        }
        return deleted;
    }

    protected isServed(env: NodeJS.ProcessEnv = process.env): boolean {
        return isQaapCloudHandoffEnabled(env) && isQaapDesktopRuntime(env) && !isQaapTenantBackendMode(env);
    }

    // -----------------------------------------------------------------------------------------------------------
    // Logging (console.info, `[qaap-auto-handoff]`): ids, codes, sizes and short shas only; never tokens or user paths.
    // -----------------------------------------------------------------------------------------------------------

    /** The last reason logged per key: a repeated reason is not logged again (a tick every 5 s would flood the log). */
    protected readonly lastLogged = new Map<string, string>();

    protected log(message: string): void {
        console.info(`[qaap-auto-handoff] ${message}`);
    }

    /** Logs `message` unless the same one was the last for `key`; `clear` forgets it so a later repeat is logged again. */
    protected logOnChange(key: string, message: string): void {
        if (this.lastLogged.get(key) !== message) {
            this.lastLogged.set(key, message);
            this.log(message);
        }
    }

    protected short(sha: string | undefined): string {
        return sha ? sha.slice(0, 8) : '-';
    }

    protected describeError(error: unknown): string {
        return error instanceof QaapHandoffError ? error.code : error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120);
    }

    // -----------------------------------------------------------------------------------------------------------
    // Lifecycle and settings
    // -----------------------------------------------------------------------------------------------------------

    onStart(): void {
        if (this.isServed()) {
            this.start();
            void this.logStartup();
        } else {
            this.log(`not started: flag=${isQaapCloudHandoffEnabled()} desktop=${isQaapDesktopRuntime()} tenant=${isQaapTenantBackendMode()}`);
        }
    }

    protected async logStartup(): Promise<void> {
        let linked = 'unknown';
        try {
            const answer = this.transport.status ? await this.transport.status() : undefined;
            linked = answer ? (answer.unknown ? 'unknown (not readable now)' : String(answer.linked)) : 'unknown (no main process)';
        } catch {
            linked = 'unknown (status failed)';
        }
        this.log(`started: enabled=${this.getSettings().enabled} linked=${linked} flag=${isQaapCloudHandoffEnabled()} desktop=${isQaapDesktopRuntime()} power=${this.transport.onPower ? 'subscribed' : 'unavailable'}`);
    }

    onStop(): void {
        this.stop();
    }

    /** Starts the observers and the housekeeping timer. Idempotent. */
    start(): void {
        if (this.tickTimer) {
            return;
        }
        const changes = this.store.onDidChange(event => {
            if ((event.type === 'created' || event.type === 'updated') && event.conversation.status === 'streaming'
                && isQaapConversationWritableHere(event.conversation)) {
                void this.considerArming(event.conversation.id);
            }
        });
        this.disposables.push(() => changes.dispose());
        const settles = this.store.onDidSettleTurn(settlement => {
            const armed = this.armed.get(settlement.conversationId);
            if (armed) {
                void this.maintain(armed, this.now());
            }
        });
        this.disposables.push(() => settles.dispose());
        const unsubscribe = this.transport.onPower?.(event => this.onPower(event));
        if (unsubscribe) {
            this.disposables.push(unsubscribe);
        }
        this.tickTimer = this.scheduleInterval(() => { void this.tick(); }, QAAP_AUTO_HANDOFF_TICK_MS);
        void this.tick();
    }

    stop(): void {
        if (this.tickTimer) {
            this.cancelInterval(this.tickTimer);
            this.tickTimer = undefined;
        }
        for (const dispose of this.disposables.splice(0)) {
            dispose();
        }
        for (const reconciler of this.reconcilers.values()) {
            this.clearReconcilerTimer(reconciler);
        }
        this.reconcilers.clear();
    }

    getSettings(): QaapAutoHandoffSettings {
        this.enabledCache ??= this.settingsStore.get().enabled;
        return { enabled: this.enabledCache, acceptRemoteTasks: this.settingsStore.get().acceptRemoteTasks };
    }

    /**
     * Persists the switches (a switch left out keeps its value). Turning the automatic handoff off disarms every mirror
     * (the cloud then never takes anything over). "Accept tasks from my other devices" is read by the device poller.
     */
    async setSettings(settings: Partial<QaapAutoHandoffSettings>): Promise<QaapAutoHandoffSettings> {
        const saved = this.settingsStore.set(settings);
        this.enabledCache = saved.enabled;
        this.log(`setting changed: enabled=${saved.enabled} acceptRemoteTasks=${saved.acceptRemoteTasks}`);
        if (!saved.enabled) {
            await Promise.all([...this.armed.values()].map(armed => this.disarm(armed)));
        } else {
            void this.tick();
        }
        return saved;
    }

    protected isEnabled(): boolean {
        return this.isServed() && this.getSettings().enabled;
    }

    /**
     * The link answer, cached for {@link LINK_STATUS_TTL_MS}. Only a definite answer is cached: an `unknown` one (the desktop
     * could not read its link yet, e.g. while macOS asks for keychain permission) is asked again on the next arm attempt.
     */
    protected async linkAnswer(): Promise<{ readonly linked: boolean; readonly unknown: boolean }> {
        const now = this.now();
        if (this.linkedCache && now - this.linkedCache.at < LINK_STATUS_TTL_MS) {
            return { linked: this.linkedCache.linked, unknown: false };
        }
        // Without a status question (no main process) the transfers themselves fail with `not_linked`.
        if (!this.transport.status) {
            this.linkedCache = { at: now, linked: true };
            return { linked: true, unknown: false };
        }
        let answer: QaapCloudHandoffBridgeStatus;
        try {
            answer = await this.transport.status();
        } catch {
            answer = { linked: false, unknown: true };
        }
        if (answer.unknown) {
            this.linkedCache = undefined;
            return { linked: false, unknown: true };
        }
        this.linkedCache = { at: now, linked: answer.linked };
        return { linked: answer.linked, unknown: false };
    }

    // -----------------------------------------------------------------------------------------------------------
    // Housekeeping
    // -----------------------------------------------------------------------------------------------------------

    /**
     * One pass: arms conversations whose turn is running, heartbeats / re-mirrors / disarms the armed ones and starts the
     * reconcilers of conversations that moved automatically. Long transfers run in the background and never hold up a
     * heartbeat; the returned promise settles when everything this pass started has.
     */
    async tick(): Promise<void> {
        const now = this.now();
        const ops: Array<Promise<unknown>> = [];
        if (!this.suspended && this.isServed()) {
            if (this.isEnabled()) {
                for (const conv of [...conversationHeads(this.store.conversations)]) {
                    if (conv.status === 'streaming' && !this.armed.has(conv.id)) {
                        ops.push(this.considerArming(conv.id));
                    }
                }
            } else {
                for (const conv of conversationHeads(this.store.conversations)) {
                    if (conv.status === 'streaming') {
                        this.logOnChange(`arm:${conv.id}`, `not arming ${conv.id}: disabled`);
                    }
                }
                if (this.armed.size > 0) {
                    ops.push(...[...this.armed.values()].map(armed => this.disarm(armed)));
                }
            }
            for (const armed of [...this.armed.values()]) {
                ops.push(this.maintain(armed, now));
            }
            this.ensureReconcilers();
            if (now - this.lastRefCleanupAt >= SUSPENDED_REF_CLEANUP_EVERY_MS) {
                this.lastRefCleanupAt = now;
                ops.push(this.cleanupSuspendedRefs(now));
            }
        }
        await Promise.allSettled(ops);
    }

    protected isTurnRunning(conv: QaapAgentConversation): boolean {
        return conv.status === 'streaming' || this.store.getActiveTaskIdsForConversation(conv.id).length > 0;
    }

    /** A conversation the automatic handoff may arm: its lease is the desktop's and nothing is moving. */
    protected isArmable(conv: QaapAgentConversation): boolean {
        return conv.status === 'streaming' && (!conv.handoff || (conv.handoff.state === 'local' && !conv.handoff.auto));
    }

    protected busy(delta: 1 | -1): void {
        const before = this.busyCount;
        this.busyCount = Math.max(0, this.busyCount + delta);
        if ((before === 0) !== (this.busyCount === 0)) {
            this.transport.reportBusy?.(this.busyCount > 0);
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // Arming: mirror, then heartbeat
    // -----------------------------------------------------------------------------------------------------------

    /** The members of `id`'s task family that exist, root first. */
    protected familyMembers(id: string): QaapAgentConversation[] {
        return collectQaapFamilyIds([...conversationHeads(this.store.conversations)], id)
            .map(memberId => this.store.get(memberId))
            .filter((member): member is QaapAgentConversation => !!member);
    }

    /** A turn runs in some member of the family: the family stays armed as a whole while it does. */
    protected familyRunning(id: string): boolean {
        return this.familyMembers(id).some(member => this.isTurnRunning(member));
    }

    /**
     * Arms the family of `id` (`doc/qaap-move-to-device-handoff.md`): a task that fanned out children travels with all of
     * them, so every member is mirrored and armed, or none stays armed. `force` arms for a member that is not itself
     * streaming (a child that appeared while the family is armed).
     */
    protected async considerArming(id: string, force = false): Promise<void> {
        const now = this.now();
        if (this.armed.has(id) || this.arming.has(id)) {
            return;
        }
        if (this.suspended) {
            this.logOnChange(`arm:${id}`, `not arming ${id}: suspended`);
            return;
        }
        if (!this.isEnabled()) {
            this.logOnChange(`arm:${id}`, `not arming ${id}: disabled`);
            return;
        }
        if ((this.nextArmAttemptAt.get(id) ?? 0) > now) {
            return;
        }
        const conv = this.store.get(id);
        if (!conv) {
            return;
        }
        if (!force && !this.isArmable(conv)) {
            this.logOnChange(`arm:${id}`, `not arming ${id}: ${conv.status !== 'streaming' ? 'idle' : `handoff state ${conv.handoff?.state ?? '-'}${conv.handoff?.auto ? ' (auto)' : ''}`}`);
            return;
        }
        const members = this.familyMembers(id);
        const blocked = members.find(member => member.handoff && (member.handoff.state !== 'local' || member.handoff.auto));
        if (blocked) {
            this.logOnChange(`arm:${id}`, `not arming ${id}: family member ${blocked.id} is in handoff state ${blocked.handoff!.state}${blocked.handoff!.auto ? ' (auto)' : ''}`);
            return;
        }
        const toArm = members.filter(member => !this.armed.has(member.id) && !this.arming.has(member.id));
        for (const member of toArm) {
            this.arming.add(member.id);
        }
        const suspendCountAtStart = this.suspendCount;
        this.busy(1);
        // Set first: update events arrive many times a second, and each pass costs a git call.
        this.nextArmAttemptAt.set(id, now + ARM_RETRY_MS);
        const armedNow: ArmedConversation[] = [];
        try {
            const link = await this.linkAnswer();
            if (!link.linked) {
                if (link.unknown) {
                    // Not a verdict: the link could not be read yet. Nothing armed is touched; the next attempt comes sooner.
                    this.nextArmAttemptAt.set(id, now + ARM_RETRY_MS);
                    this.logOnChange(`arm:${id}`, `not arming ${id}: the link could not be read; macOS may be asking for keychain permission`);
                    return;
                }
                this.nextArmAttemptAt.set(id, now + LINK_STATUS_TTL_MS);
                this.logOnChange(`arm:${id}`, `not arming ${id}: not_linked (this computer is not linked to the configured Qaaq cloud)`);
                return;
            }
            const keys = new Map<string, string>();
            for (const member of toArm) {
                const head = await this.headOf(member.cwd);
                const key = `${member.cwd}\u0000${head ?? ''}`;
                keys.set(member.id, key);
                if (this.ineligible.has(key)) {
                    this.logOnChange(`arm:${id}`, `not arming ${id}: ineligible (${this.ineligible.get(key)})${members.length > 1 ? ` for family member ${member.id}` : ''}`);
                    await this.disarmExistingFamily(members, toArm);
                    return;
                }
            }
            for (const member of toArm) {
                try {
                    const result = await this.client.mirror(member.id);
                    const at = this.now();
                    await this.client.heartbeat(member.id, { epoch: result.epoch, armed: true, ttlMs: QAAP_AUTO_HANDOFF_TTL_MS });
                    armedNow.push({
                        id: member.id, epoch: result.epoch, lastHeartbeatOkAt: at, lastHeartbeatAt: at, lastMirrorAt: at,
                        lastSnapshotSha: result.snapshotSha, lastMessageCount: result.messageCount,
                        heartbeating: false, mirroring: false, disarming: false,
                    });
                    this.log(`mirror ok ${member.id}: epoch=${result.epoch} sha=${this.short(result.snapshotSha)} bytes=${result.bytes} messages=${result.messageCount}; armed (ttl ${QAAP_AUTO_HANDOFF_TTL_MS / 1000}s)`);
                } catch (error) {
                    this.logOnChange(`arm:${id}`, `arm failed ${member.id}: ${this.describeError(error)}`);
                    // All or nothing: the members already armed in this pass are disarmed again.
                    for (const entry of armedNow) {
                        await this.client.heartbeat(entry.id, { epoch: entry.epoch, armed: false }).catch(() => undefined);
                    }
                    armedNow.length = 0;
                    this.onArmFailure(member, keys.get(member.id) ?? '', error);
                    await this.disarmExistingFamily(members, toArm);
                    if (members.length > 1) {
                        this.log(`family of ${id} is not armed: ${member.id} could not be mirrored`);
                    }
                    return;
                }
            }
            this.lastLogged.delete(`arm:${id}`);
            for (const member of toArm) {
                this.armFailures.delete(member.id);
                this.nextArmAttemptAt.delete(member.id);
            }
            if (!toArm.every(member => this.store.get(member.id))) {
                return;
            }
            if (this.suspended || this.suspendCount !== suspendCountAtStart) {
                // The computer slept while the mirrors uploaded: the cloud is armed now, so it goes through the suspend path
                // (turns cancelled, leases moving, activate, snapshot) and the wake reconciles it.
                this.log(`suspend arrived while arming ${id}: moving ${armedNow.map(entry => entry.id).join(', ')}`);
                for (const entry of armedNow) {
                    this.suspendArmed(entry);
                }
                return;
            }
            for (const entry of armedNow) {
                this.armed.set(entry.id, entry);
            }
        } finally {
            for (const member of toArm) {
                this.arming.delete(member.id);
            }
            this.busy(-1);
        }
    }

    /**
     * All or nothing also for a child that joins an already armed family: when it cannot be armed, the members armed
     * earlier are disarmed too, so the cloud never promotes the family without it (the desktop would fence the child).
     */
    protected async disarmExistingFamily(members: QaapAgentConversation[], toArm: QaapAgentConversation[]): Promise<void> {
        const joining = new Set(toArm.map(member => member.id));
        const existing = members.filter(member => !joining.has(member.id)).map(member => this.armed.get(member.id)).filter((entry): entry is ArmedConversation => !!entry);
        await Promise.all(existing.map(entry => this.disarm(entry)));
    }

    protected onArmFailure(conv: QaapAgentConversation, key: string, error: unknown): void {
        const code = error instanceof QaapHandoffError ? error.code : undefined;
        const message = error instanceof Error ? error.message : String(error);
        if (code && INELIGIBLE_CODES.has(code)) {
            this.ineligible.set(key, code);
            this.reportOnce(conv, message);
            return;
        }
        const failures = (this.armFailures.get(conv.id) ?? 0) + 1;
        this.armFailures.set(conv.id, failures);
        // Transient (offline, rate limited, not linked, a stale epoch): back off, no tight loop.
        this.nextArmAttemptAt.set(conv.id, this.now() + Math.min(ARM_RETRY_MAX_MS, ARM_RETRY_MS * 2 ** (failures - 1)));
        if (code === 'not_linked') {
            this.linkedCache = undefined;
        }
    }

    /** Says once, as a quiet row in the transcript, why this conversation is not covered by the automatic handoff. */
    protected reportOnce(conv: QaapAgentConversation, reason: string): void {
        const text = nls.localize('theia/qaap/handoff/autoNotCovered', 'Automatic cloud handoff is off for this task: {0}', reason);
        this.store.updateHandoffConversation(conv.id, current => ({ ...current, messages: appendHandoffNotice(current.messages, text, this.now(), 'moved') }));
    }

    // -----------------------------------------------------------------------------------------------------------
    // Armed conversations
    // -----------------------------------------------------------------------------------------------------------

    protected fenceAfterMs(): number {
        return QAAP_AUTO_HANDOFF_TTL_MS - QAAP_AUTO_HANDOFF_FENCE_MARGIN_MS;
    }

    protected async maintain(armed: ArmedConversation, now: number): Promise<void> {
        if (!this.armed.has(armed.id) || this.suspended) {
            return;
        }
        const conv = this.store.get(armed.id);
        if (!conv || (conv.handoff && conv.handoff.state !== 'local')) {
            this.armed.delete(armed.id);
            return;
        }
        if (!this.familyRunning(conv.id)) {
            await this.disarm(armed);
            return;
        }
        this.armMissingFamilyMembers(armed.id);
        if (now - armed.lastHeartbeatOkAt >= this.fenceAfterMs()) {
            await this.confirmLeaseOrFence(armed);
            return;
        }
        const ops: Array<Promise<void>> = [];
        if ((armed.heartbeatFailed || now - armed.lastHeartbeatAt >= QAAP_AUTO_HANDOFF_HEARTBEAT_MS) && !armed.heartbeating) {
            ops.push(this.heartbeat(armed));
        }
        if (now - armed.lastMirrorAt >= QAAP_AUTO_HANDOFF_REMIRROR_MS && !armed.mirroring) {
            ops.push(this.remirror(armed));
        }
        await Promise.all(ops);
    }

    /** A child that appeared after the family was armed joins it (or, if it cannot, the family is disarmed as a whole). */
    protected armMissingFamilyMembers(id: string): void {
        for (const member of this.familyMembers(id)) {
            if (!this.armed.has(member.id) && !this.arming.has(member.id) && (!member.handoff || (member.handoff.state === 'local' && !member.handoff.auto))) {
                void this.considerArming(member.id, true);
                return;
            }
        }
    }

    /** Sends one armed heartbeat; an OK renews the lease from the moment it was sent. */
    protected async renewLease(armed: ArmedConversation): Promise<void> {
        const sentAt = this.now();
        armed.lastHeartbeatAt = sentAt;
        const sent = this.client.heartbeat(armed.id, { epoch: armed.epoch, armed: true, ttlMs: QAAP_AUTO_HANDOFF_TTL_MS });
        const inFlight: Promise<unknown> = Promise.allSettled([armed.inFlight, sent]);
        armed.inFlight = inFlight;
        try {
            await sent;
            armed.lastHeartbeatOkAt = Math.max(armed.lastHeartbeatOkAt, sentAt);
            armed.heartbeatFailed = false;
        } catch (error) {
            armed.heartbeatFailed = true;
            throw error;
        } finally {
            void inFlight.then(() => {
                if (armed.inFlight === inFlight) {
                    armed.inFlight = undefined;
                }
            });
        }
    }

    /**
     * No heartbeat was answered for almost a whole lease. That alone does not mean the cloud took it: this computer's timers may
     * just have run late (memory pressure). The cloud is asked once more, with a deadline that ends before the lease does; the
     * turn is stopped only without an OK.
     */
    protected async confirmLeaseOrFence(armed: ArmedConversation): Promise<void> {
        if (armed.confirming) {
            return;
        }
        armed.confirming = true;
        let timer: unknown;
        try {
            const deadline = new Promise<false>(resolve => {
                timer = this.scheduleTimeout(() => resolve(false), LAST_HEARTBEAT_DEADLINE_MS);
            });
            const confirmed = await Promise.race([this.renewLease(armed).then(() => true, () => false), deadline]);
            // Another heartbeat may have been answered meanwhile, or a suspend taken over.
            if (this.armed.get(armed.id) !== armed || this.suspended) {
                return;
            }
            if (confirmed || this.now() - armed.lastHeartbeatOkAt < this.fenceAfterMs()) {
                this.log(`lease of ${armed.id} confirmed late; the turn goes on`);
            } else if (!this.familyRunning(armed.id)) {
                // The turn ended by itself while the question was open: there is nothing to stop.
                void this.disarm(armed);
            } else {
                this.fence(armed, 'heartbeat_lost');
            }
        } finally {
            this.cancelTimeout(timer);
            armed.confirming = false;
        }
    }

    protected async heartbeat(armed: ArmedConversation): Promise<void> {
        armed.heartbeating = true;
        try {
            await this.renewLease(armed);
            if (this.lastLogged.delete(`hb:${armed.id}`)) {
                this.log(`heartbeat recovered ${armed.id}`);
            }
        } catch (error) {
            this.logOnChange(`hb:${armed.id}`, `heartbeat failed ${armed.id}: ${this.describeError(error)}`);
            if (this.isLeaseLost(error)) {
                // The cloud holds the lease at a newer epoch (it took over while this computer was unreachable).
                this.fence(armed, 'heartbeat_lost');
            }
            // Any other failure: the next heartbeat tries again; the fence below catches a lease that is running out.
        } finally {
            armed.heartbeating = false;
        }
    }

    protected async remirror(armed: ArmedConversation): Promise<void> {
        armed.mirroring = true;
        armed.lastMirrorAt = this.now();
        this.busy(1);
        try {
            const result = await this.client.mirror(armed.id, { snapshotSha: armed.lastSnapshotSha, messageCount: armed.lastMessageCount });
            armed.lastSnapshotSha = result.snapshotSha;
            armed.lastMessageCount = result.messageCount;
            armed.lastMirrorAt = this.now();
            if (result.uploaded) {
                this.log(`re-mirror ok ${armed.id}: sha=${this.short(result.snapshotSha)} bytes=${result.bytes} messages=${result.messageCount}`);
            }
        } catch (error) {
            this.logOnChange(`mirror:${armed.id}`, `re-mirror failed ${armed.id}: ${this.describeError(error)}`);
            if (this.isLeaseLost(error)) {
                this.fence(armed, 'heartbeat_lost');
            }
        } finally {
            armed.mirroring = false;
            this.busy(-1);
        }
    }

    protected isLeaseLost(error: unknown): boolean {
        return error instanceof QaapHandoffError && (error.code === 'stale_epoch' || error.code === 'already_in_cloud');
    }

    /** The turn settled (or the opt-in went off): tell the cloud never to take this mirror. Retried until confirmed. */
    protected async disarm(armed: ArmedConversation): Promise<void> {
        if (armed.disarming) {
            return;
        }
        armed.disarming = true;
        armed.disarmStartedAt ??= this.now();
        try {
            await armed.inFlight;
            if (this.armed.get(armed.id) !== armed) {
                return;
            }
            await this.client.heartbeat(armed.id, { epoch: armed.epoch, armed: false });
            this.armed.delete(armed.id);
            this.lastLogged.delete(`arm:${armed.id}`);
            this.log(`disarmed ${armed.id}`);
        } catch (error) {
            this.logOnChange(`disarm:${armed.id}`, `disarm failed ${armed.id}: ${this.describeError(error)}`);
            if (this.isLeaseLost(error)) {
                // The cloud took it before the disarm could land: settle it like any other automatic move.
                this.fence(armed, 'heartbeat_lost');
            } else if (this.now() - armed.disarmStartedAt >= DISARM_GIVE_UP_MS) {
                this.armed.delete(armed.id);
            }
        } finally {
            armed.disarming = false;
        }
    }

    /**
     * Self-fencing and suspend share this: stop the local turn so nothing changes the tree afterwards, and park the
     * conversation as moving automatically (the composer is read-only) until {@link reconcile} knows who owns it.
     */
    protected fence(armed: ArmedConversation, reason: QaapHandoffAutoMarker['reason'], expand = true): void {
        if (expand && this.armed.get(armed.id) !== armed) {
            // Already stopped with its family (several members hear "stale" at the same time).
            return;
        }
        if (expand) {
            // The family stops as a whole: its other armed members, and any member still running here that was never armed.
            for (const member of this.familyMembers(armed.id)) {
                if (member.id === armed.id) {
                    continue;
                }
                const sibling = this.armed.get(member.id);
                if (sibling) {
                    this.fenceOne(sibling, reason);
                } else {
                    this.fenceLoose(member, reason);
                }
            }
        }
        this.fenceOne(armed, reason);
    }

    protected fenceOne(armed: ArmedConversation, reason: QaapHandoffAutoMarker['reason']): void {
        this.log(`fencing ${armed.id}: reason=${reason} epoch=${armed.epoch} (local turn cancelled, lease parked as moving)`);
        this.armed.delete(armed.id);
        const conv = this.store.get(armed.id);
        if (!conv) {
            return;
        }
        try {
            this.store.cancel(armed.id);
        } catch (error) {
            console.warn('[qaap-auto-handoff] could not cancel the local turn', error instanceof Error ? error.message : String(error));
        }
        const at = this.now();
        this.store.updateHandoffConversation(armed.id, current => ({
            ...current,
            handoff: { ...(current.handoff ?? {}), state: 'moving', epoch: armed.epoch, auto: { reason, at }, transitStartedAt: at },
        }));
    }

    /** A family member that was never armed but runs here: it stops with its family and is parked the same way. */
    protected fenceLoose(member: QaapAgentConversation, reason: QaapHandoffAutoMarker['reason']): void {
        if (this.armed.has(member.id) || !this.isTurnRunning(member) || (member.handoff && member.handoff.state !== 'local')) {
            return;
        }
        this.log(`fencing ${member.id}: reason=${reason} (family member that was not mirrored; local turn cancelled)`);
        try {
            this.store.cancel(member.id);
        } catch (error) {
            console.warn('[qaap-auto-handoff] could not cancel the local turn', error instanceof Error ? error.message : String(error));
        }
        const at = this.now();
        this.store.updateHandoffConversation(member.id, current => ({
            ...current,
            handoff: { ...(current.handoff ?? {}), state: 'moving', epoch: current.handoff?.epoch ?? 0, auto: { reason, at }, transitStartedAt: at },
        }));
    }

    // -----------------------------------------------------------------------------------------------------------
    // Power
    // -----------------------------------------------------------------------------------------------------------

    onPower(event: QaapCloudHandoffPowerEvent): void {
        this.log(`power event received: ${event} (armed=${this.armed.size} suspended=${this.suspended} served=${this.isServed()})`);
        if (!this.isServed()) {
            return;
        }
        if (event === 'suspend') {
            this.onSuspend();
        } else if (event === 'resume' || event === 'unlock-screen') {
            this.onWake(event === 'resume');
        }
    }

    /**
     * Lid closed: nothing may change the tree from here on. Every armed conversation is cancelled, parked as moving with
     * `auto: suspend`, and the cloud is told to promote its mirror right now, without waiting for an answer (the network
     * may already be gone: the lease expiring does the same).
     */
    protected onSuspend(): void {
        this.suspended = true;
        this.log(`suspend: ${this.armed.size === 0 ? 'nothing armed, nothing to move' : `moving ${[...this.armed.keys()].join(', ')}`}`);
        for (const reconciler of this.reconcilers.values()) {
            this.clearReconcilerTimer(reconciler);
        }
        this.reconcilers.clear();
        this.suspendCount++;
        const armedList = [...this.armed.values()];
        const familyIds = new Set<string>();
        for (const armed of armedList) {
            for (const member of this.familyMembers(armed.id)) {
                familyIds.add(member.id);
            }
        }
        for (const armed of armedList) {
            this.suspendArmed(armed);
        }
        for (const id of familyIds) {
            const member = this.store.get(id);
            if (member && !armedList.some(armed => armed.id === id)) {
                this.fenceLoose(member, 'suspend');
            }
        }
    }

    /** Fences an armed conversation for the sleep and tells the cloud to promote its mirror (no waiting for the answer). */
    protected suspendArmed(armed: ArmedConversation): void {
        this.fence(armed, 'suspend', false);
        this.log(`activate sent ${armed.id}: epoch=${armed.epoch}`);
        this.client.activate(armed.id, armed.epoch).then(
            result => this.log(`activate ok ${armed.id}: cloud epoch=${result.lease?.epoch}${result.replayed ? ' (replayed)' : ''}`),
            error => this.log(`activate failed ${armed.id}: ${this.describeError(error)} (the cloud promotes when the lease expires)`),
        );
        void this.recordSuspendedSnapshot(armed.id);
    }

    /**
     * After the turn was cancelled and the cloud told: snapshot the local tree into `refs/qaap/handoff/<id>/suspended` and
     * remember its sha in the `auto` marker. Never delays the activate; if the process froze first it finishes on wake.
     */
    protected async recordSuspendedSnapshot(conversationId: string): Promise<void> {
        const suspendedSha = await this.client.snapshotSuspended(conversationId);
        this.log(`suspend snapshot ${conversationId}: ${suspendedSha ? this.short(suspendedSha) : 'not available'}`);
        if (!suspendedSha) {
            return;
        }
        this.store.updateHandoffConversation(conversationId, current => current.handoff?.auto
            ? { ...current, handoff: { ...current.handoff, auto: { ...current.handoff.auto, suspendedSha } } }
            : current);
    }

    /** `slept`: the system says it slept. Unlocking the screen alone does not mean that: late heartbeats are then checked with the cloud. */
    protected onWake(slept = true): void {
        const now = this.now();
        // `resume` and `unlock-screen` often arrive together: the second one is a duplicate. A wake after a suspend never is.
        if (!this.suspended && now - this.lastWakeAt < QAAP_AUTO_HANDOFF_WAKE_COOLDOWN_MS) {
            this.log('wake ignored: duplicate of the previous one');
            return;
        }
        this.log(`wake: reconciling ${[...conversationHeads(this.store.conversations)].filter(conv => this.needsReconcile(conv)).length} conversation(s)`);
        this.lastWakeAt = now;
        this.gaveUp.clear();
        this.suspended = false;
        this.linkedCache = undefined;
        // Timers froze while asleep: judge the heartbeats by the wall clock before anything else.
        for (const armed of slept ? [...this.armed.values()] : []) {
            if (now - armed.lastHeartbeatOkAt >= this.fenceAfterMs()) {
                this.fence(armed, 'heartbeat_lost');
            }
        }
        this.ensureReconcilers(true);
        void this.tick();
    }

    // -----------------------------------------------------------------------------------------------------------
    // Reconciliation after wake
    // -----------------------------------------------------------------------------------------------------------

    protected needsReconcile(conv: QaapAgentConversationHead): boolean {
        return !!conv.handoff?.auto && (conv.handoff.state === 'moving' || conv.handoff.state === 'cloud');
    }

    protected ensureReconcilers(reset = false): void {
        for (const conv of conversationHeads(this.store.conversations)) {
            if (!this.needsReconcile(conv) || (this.gaveUp.has(conv.id) && !reset)) {
                continue;
            }
            const existing = this.reconcilers.get(conv.id);
            if (existing && reset) {
                this.clearReconcilerTimer(existing);
                existing.attempt = 0;
                this.scheduleReconcile(existing, 0);
            } else if (!existing) {
                const reconciler: Reconciler = { id: conv.id, attempt: 0, bringBackFailures: 0, running: false, reported: false };
                this.reconcilers.set(conv.id, reconciler);
                this.scheduleReconcile(reconciler, 0);
            }
        }
    }

    protected scheduleReconcile(reconciler: Reconciler, delayMs: number): void {
        this.clearReconcilerTimer(reconciler);
        reconciler.timer = this.scheduleTimeout(() => {
            reconciler.timer = undefined;
            void this.reconcile(reconciler.id);
        }, delayMs);
    }

    protected clearReconcilerTimer(reconciler: Reconciler): void {
        if (reconciler.timer !== undefined) {
            this.cancelTimeout(reconciler.timer);
            reconciler.timer = undefined;
        }
    }

    protected finishReconcile(reconciler: Reconciler): void {
        this.clearReconcilerTimer(reconciler);
        this.reconcilers.delete(reconciler.id);
    }

    protected retryLater(reconciler: Reconciler): void {
        const delay = QAAP_AUTO_HANDOFF_BACKOFF_MS[Math.min(reconciler.attempt, QAAP_AUTO_HANDOFF_BACKOFF_MS.length - 1)];
        reconciler.attempt++;
        this.scheduleReconcile(reconciler, delay);
    }

    /**
     * Settles who owns an automatically moved conversation, per the cloud's lease (`doc/qaap-auto-cloud-handoff.md`):
     * - cloud, idle: adopt the lease and bring the work back;
     * - cloud, busy: adopt it and poll every 8 s;
     * - a mirror that never promoted (or no cloud copy): disarm it, and only once the cloud confirmed that, give the
     *   conversation back its local lease and resume the turn here. No split brain.
     */
    async reconcile(conversationId: string): Promise<void> {
        const reconciler = this.reconcilers.get(conversationId);
        if (!reconciler || reconciler.running || this.suspended) {
            return;
        }
        const conv = this.store.get(conversationId);
        if (!conv || !this.needsReconcile(conv)) {
            this.finishReconcile(reconciler);
            return;
        }
        reconciler.running = true;
        this.busy(1);
        try {
            await this.reconcileOnce(reconciler, conv);
        } catch (error) {
            if (this.reconcilers.get(conversationId) === reconciler && !this.suspended) {
                this.retryLater(reconciler);
            }
            this.log(`reconcile ${conversationId} failed: ${this.describeError(error)}; retrying with backoff`);
            if (!(error instanceof QaapHandoffError) || error.code === 'not_linked') {
                this.linkedCache = undefined;
            }
        } finally {
            reconciler.running = false;
            this.busy(-1);
        }
    }

    protected async reconcileOnce(reconciler: Reconciler, conv: QaapAgentConversation): Promise<void> {
        const handoff = conv.handoff!;
        let lease: Awaited<ReturnType<QaapCloudHandoffDesktopClient['lease']>> | undefined;
        try {
            lease = await this.client.lease(conv.id);
        } catch (error) {
            if (!(error instanceof QaapHandoffError) || error.code !== 'not_found') {
                throw error;
            }
        }
        reconciler.attempt = 0;
        this.log(`reconcile ${conv.id}: local=${handoff.state}@${handoff.epoch} cloud=${lease ? `${lease.state}@${lease.epoch}${lease.busy ? ' busy' : ''}${lease.mirror ? ' mirror' : ''}` : 'no copy'}`);
        if (lease && lease.state === 'cloud' && lease.epoch >= handoff.epoch && (handoff.state === 'cloud' || lease.epoch > handoff.epoch)) {
            if (handoff.state === 'moving') {
                // The cloud's marker says why and when; the suspend snapshot is only known here.
                await this.client.adoptAutoCloudLease(conv.id, lease, {
                    ...(lease.auto ?? handoff.auto!), ...(handoff.auto?.suspendedSha ? { suspendedSha: handoff.auto.suspendedSha } : {}),
                });
            }
            if (lease.busy) {
                this.log(`reconcile ${conv.id}: finishing in the cloud, polling every ${QAAP_AUTO_HANDOFF_BUSY_POLL_MS / 1000}s`);
                this.scheduleReconcile(reconciler, QAAP_AUTO_HANDOFF_BUSY_POLL_MS);
                return;
            }
            if (!this.isReconcileRoot(conv)) {
                // The family root brings every member back in one go (all or nothing).
                this.scheduleReconcile(reconciler, QAAP_AUTO_HANDOFF_BUSY_POLL_MS);
                return;
            }
            if (!await this.familyReadyToReturn(conv)) {
                this.log(`reconcile ${conv.id}: a family member is still working in the cloud, polling every ${QAAP_AUTO_HANDOFF_BUSY_POLL_MS / 1000}s`);
                this.scheduleReconcile(reconciler, QAAP_AUTO_HANDOFF_BUSY_POLL_MS);
                return;
            }
            await this.bringBack(reconciler, conv.id);
            return;
        }
        if (handoff.state !== 'moving') {
            // Already adopted but the cloud's lease is not (yet) a cloud one: look again.
            this.retryLater(reconciler);
            return;
        }
        if (lease && lease.state !== 'local') {
            // Moving or returning in the cloud: not settled; ask again soon.
            this.retryLater(reconciler);
            return;
        }
        if (lease?.mirror) {
            // The cloud holds only a mirror: disarm it. The OK is what makes the local resume safe.
            try {
                await this.client.heartbeat(conv.id, { epoch: handoff.epoch, armed: false });
                this.log(`reconcile ${conv.id}: cloud never took it, mirror disarmed`);
            } catch (error) {
                this.log(`reconcile ${conv.id}: disarm failed: ${this.describeError(error)}`);
                if (this.isLeaseLost(error)) {
                    // It was promoted between the lease read and the disarm: look again, now as a cloud lease.
                    this.scheduleReconcile(reconciler, 0);
                    return;
                }
                throw error;
            }
        }
        this.resumeLocally(reconciler, conv.id, handoff);
    }

    /** No ancestor of this conversation is itself waiting to come back: it is the one that brings its family back. */
    protected isReconcileRoot(conv: QaapAgentConversation): boolean {
        const parent = conv.parentConversationId ? this.store.get(conv.parentConversationId) : undefined;
        return !parent || !this.needsReconcile(parent);
    }

    /** Every other member of the family that moved is adopted and idle in the cloud (the sleeping computer's family returns as one). */
    protected async familyReadyToReturn(root: QaapAgentConversation): Promise<boolean> {
        for (const member of this.familyMembers(root.id)) {
            if (member.id === root.id || !this.needsReconcile(member)) {
                continue;
            }
            const lease = await this.client.lease(member.id).catch(error => {
                if (error instanceof QaapHandoffError && error.code === 'not_found') {
                    return undefined;
                }
                throw error;
            });
            if (!lease || lease.state !== 'cloud') {
                continue;
            }
            if (member.handoff?.state === 'moving') {
                await this.client.adoptAutoCloudLease(member.id, lease, {
                    ...(lease.auto ?? member.handoff.auto!), ...(member.handoff.auto?.suspendedSha ? { suspendedSha: member.handoff.auto.suspendedSha } : {}),
                });
            }
            if (lease.busy) {
                return false;
            }
        }
        return true;
    }

    /** The cloud confirmed it never took the conversation: the lease is the desktop's again and the turn picks up. */
    protected resumeLocally(reconciler: Reconciler, conversationId: string, moving: QaapConversationHandoffState): void {
        this.log(`resuming ${conversationId} locally (lease back on this computer, epoch ${moving.epoch})`);
        this.store.updateHandoffConversation(conversationId, current => {
            const { handoff: _handoff, ...rest } = current;
            return { ...rest, handoff: { state: 'local', epoch: moving.epoch, lastSyncAt: this.now(), ...(moving.uploadedSha ? { uploadedSha: moving.uploadedSha } : {}) } };
        });
        this.finishReconcile(reconciler);
        try {
            // A parent that delegated is reminded that its subtasks are still its own: it consults them, it does not delegate again.
            this.store.postUserMessage(conversationId, QaapHandoffFamilyContinuation.messageFor(
                moving.auto?.reason === 'suspend' ? LOCAL_RESUME_MESSAGE : LOCAL_RESUME_AFTER_LOST_CONTACT_MESSAGE, QaapHandoffFamilyContinuation.childrenOf(this.familyMembers(conversationId), conversationId)));
        } catch (error) {
            console.warn('[qaap-auto-handoff] could not resume the turn locally', error instanceof Error ? error.message : String(error));
        }
    }

    protected async bringBack(reconciler: Reconciler, conversationId: string): Promise<void> {
        try {
            const result = await this.client.bringBack(conversationId);
            this.log(`bring-back ok ${conversationId}: ${(result as { applied?: string }).applied ?? 'applied'}`);
            this.finishReconcile(reconciler);
        } catch (error) {
            const code = error instanceof QaapHandoffError ? error.code : undefined;
            this.log(`bring-back failed ${conversationId}: ${this.describeError(error)} (attempt ${reconciler.bringBackFailures + 1})`);
            if (code === 'busy') {
                // A turn is still running in the cloud, or an earlier export is being applied.
                this.scheduleReconcile(reconciler, QAAP_AUTO_HANDOFF_BUSY_POLL_MS);
                return;
            }
            reconciler.bringBackFailures++;
            if (!reconciler.reported) {
                reconciler.reported = true;
                const conv = this.store.get(conversationId);
                if (conv) {
                    this.store.updateHandoffConversation(conversationId, current => ({
                        ...current,
                        messages: appendHandoffNotice(current.messages, nls.localize('theia/qaap/handoff/autoBringBackFailed',
                            'Could not bring this task back from the cloud automatically: {0}', error instanceof Error ? error.message : String(error)),
                        this.now(), 'back'),
                    }));
                }
            }
            if (reconciler.bringBackFailures >= MAX_BRING_BACK_FAILURES) {
                this.log(`bring-back ${conversationId}: giving up until the next wake (use "Bring back now")`);
                // Stop trying on its own: "Bring back" stays available by hand.
                this.gaveUp.add(conversationId);
                this.finishReconcile(reconciler);
                return;
            }
            this.scheduleReconcile(reconciler, BRING_BACK_RETRY_MS);
        }
    }
}
