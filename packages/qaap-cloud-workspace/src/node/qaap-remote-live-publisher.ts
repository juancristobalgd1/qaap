// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { isQaapDesktopRuntime } from '@theia/qaap-adapters/lib/common/qaap-desktop-runtime';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { isQaapCloudHandoffEnabled } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import {
    QAAP_HANDOFF_FRAMING_CONTENT_TYPE,
    type QaapCloudHandoffPowerEvent,
    type QaapHandoffMessageDocument,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import {
    QAAP_REMOTE_LIVE_ACKED_MAX,
    QAAP_REMOTE_LIVE_BATCH_BYTES,
    QAAP_REMOTE_LIVE_ORDER_MAX,
    QAAP_REMOTE_LIVE_QUEUED_MAX,
    QAAP_REMOTE_LIVE_RECHECK_MS,
    QAAP_REMOTE_LIVE_WATCHED_INTERVAL_MS,
    QAAP_REMOTE_WATCH_TTL_MS,
    qaapHandoffDeviceLivePath,
    type QaapRemoteLiveHeader,
    type QaapRemoteLiveState,
    type QaapRemoteWatch,
} from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
import { encodeQaapHandoffFrame } from '@theia/qaap-shared-core/lib/node/qaap-handoff-framing';
import type { QaapAgentConversation, QaapAgentConversationEvent, QaapAgentMessage } from '../common/qaap-agent-conversation';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { QaapCloudHandoffTransport, type QaapCloudHandoffTransportResponse } from './qaap-cloud-handoff-transport';
import { qaapRemoteLiveDocumentOf, redactQaapRemoteLiveText, toQaapRemoteLiveQueuedMessage } from './qaap-remote-live-message';
import { QaapRemoteControlService, withoutRemoteControl } from './qaap-remote-control-service';
import { QaapToolGateAskBroker } from './qaap-tool-gate-ask-broker';
import { conversationHeads } from './qaap-tracked-conversation-map';

/** Waits after a failed push: 5, 10, 20, 40, then 60 seconds. */
const BACKOFF_MS: readonly number[] = [5_000, 10_000, 20_000, 40_000, 60_000];
const LIVE_TIMEOUT_MS = 20_000;
/** A message the cloud asks for is sent again at most this many times in a row. */
const MAX_RESEND_ROUNDS = 3;
/** A conversion step runs at most this long before it yields to the event loop (a 5000-message transcript takes longer). */
const BUILD_SLICE_MS = 10;
/** The smallest batch a refused push shrinks to; refused again, messages go one by one and a refused one is skipped. */
const MIN_BATCH_BYTES = 64 * 1024;

/** The state the cloud was last told: what decides whether a change is worth a push while nothing is watched. */
interface PushedState {
    readonly running: boolean;
    readonly waiting: boolean;
    readonly off: boolean;
    readonly title: string;
    /** The ids of the queued messages. */
    readonly queue: string;
}

const queueKeyOf = (state: QaapRemoteLiveState): string => [state.queuedCount ?? 0, ...(state.queued ?? []).map(message => message.id)].join();

interface Watch {
    readonly epoch: number;
    readonly until: number;
}

/** What the publisher knows about one conversation it publishes. */
interface Track {
    /** Revisions the cloud acknowledged, at most {@link QAAP_REMOTE_LIVE_ACKED_MAX}, oldest first. */
    readonly acked: Map<string, string>;
    /** Messages the cloud asked for again, sent with the next push. */
    readonly resend: Set<string>;
    /** How many times in a row the cloud asked for each message. */
    readonly missingRounds: Map<string, number>;
    pushed?: PushedState;
    lastPushAt: number;
    lastSeq: number;
    timer?: ReturnType<typeof setTimeout>;
    timerAt: number;
    inFlight: boolean;
    dirty: boolean;
    /** Bumped by every change that arrives while a push is in flight: a build that sees it moved on is stale. */
    changes: number;
    /** The batch size after a refusal (`bad_request`); undefined until one is refused. */
    batchBytes?: number;
    failures: number;
    retryAt: number;
    /** Set when the cloud refused this conversation (404 or stale epoch): nothing more until its handoff changes. */
    stopKey?: string;
}

/** One push ready to be framed and sent. */
interface BuiltPush {
    readonly header: QaapRemoteLiveHeader;
    readonly sent: ReadonlyArray<readonly [string, string]>;
    readonly remaining: boolean;
    readonly candidates: number;
}

function toPushedState(state: QaapRemoteLiveState): PushedState {
    return { running: state.running, waiting: state.waiting === true, off: state.off === true, title: state.title, queue: queueKeyOf(state) };
}

function sameState(state: QaapRemoteLiveState, pushed: PushedState | undefined): boolean {
    return pushed !== undefined && pushed.running === state.running && pushed.waiting === (state.waiting === true)
        && pushed.off === (state.off === true) && pushed.title === state.title && pushed.queue === queueKeyOf(state);
}

function conversationIdOf(event: QaapAgentConversationEvent): string | undefined {
    if ('conversationId' in event) {
        return event.conversationId;
    }
    if ('conversation' in event) {
        return event.conversation.id;
    }
    return undefined;
}

function lastUserTime(conv: QaapAgentConversation): number | undefined {
    for (let index = conv.messages.length - 1; index >= 0; index--) {
        const message = conv.messages[index];
        if (message.role === 'user') {
            return message.createdAt;
        }
    }
    return undefined;
}

function parseJson(body: Buffer): Record<string, unknown> {
    try {
        const parsed: unknown = JSON.parse(body.toString('utf8'));
        return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
    } catch {
        return {};
    }
}

/**
 * The computer's live transcript for the phone (`doc/qaap-remote-live-control` §1.2). It publishes only the conversations this
 * computer holds for the phone: a conversation needs this computer's marker, a lease that is local here, the switch on, and the
 * cloud's `remote=1`. Changed messages are sent whole, in order, trimmed and redacted; the cloud answers with the ids it is missing.
 * Nothing here runs on the turn's path: every push is asynchronous, paced, and backed off when it fails.
 */
@injectable()
export class QaapRemoteLivePublisher implements BackendApplicationContribution {

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapRemoteControlService)
    protected readonly control: QaapRemoteControlService;

    @inject(QaapCloudHandoffTransport)
    protected readonly transport: QaapCloudHandoffTransport;

    @inject(QaapAgentTaskRunner)
    protected readonly taskRunner: QaapAgentTaskRunner;

    @inject(QaapToolGateAskBroker)
    protected readonly askBroker: QaapToolGateAskBroker;

    protected readonly tracks = new Map<string, Track>();
    protected watches = new Map<string, Watch>();
    protected cloudSupported = false;
    protected unlinked = false;
    protected paused = false;
    protected running = false;
    protected disposables: Array<() => void> = [];
    protected recheckTimer: ReturnType<typeof setInterval> | undefined;

    protected isServed(env: NodeJS.ProcessEnv = process.env): boolean {
        return isQaapCloudHandoffEnabled(env) && isQaapDesktopRuntime(env) && !isQaapTenantBackendMode(env);
    }

    protected log(message: string): void {
        console.info(`[qaap-remote-live] ${message}`);
    }

    onStart(): void {
        if (this.isServed()) {
            this.start();
        }
    }

    onStop(): void {
        this.stop();
    }

    start(): void {
        if (this.running) {
            return;
        }
        this.running = true;
        const subscription = this.store.onDidChange(event => {
            const id = conversationIdOf(event);
            if (id !== undefined) {
                this.consider(id);
            }
        });
        this.disposables.push(() => subscription.dispose());
        // A command the computer applied is published at once (a message that starts a turn, or a stop).
        const applied = this.control.onDidApply(conversationId => this.schedule(conversationId, true));
        this.disposables.push(() => applied.dispose());
        const unsubscribePower = this.transport.onPower?.(event => this.onPower(event));
        if (unsubscribePower) {
            this.disposables.push(unsubscribePower);
        }
        this.recheckTimer = setInterval(() => this.recheck(), QAAP_REMOTE_LIVE_RECHECK_MS);
        this.recheckTimer.unref?.();
        this.log('live publisher started');
        this.recheck();
    }

    stop(): void {
        this.running = false;
        for (const dispose of this.disposables.splice(0)) {
            dispose();
        }
        if (this.recheckTimer !== undefined) {
            clearInterval(this.recheckTimer);
            this.recheckTimer = undefined;
        }
        this.clearTimers();
    }

    /** No pushes while the computer sleeps. On wake the state is checked again: a command sent before the sleep is never run late. */
    onPower(event: QaapCloudHandoffPowerEvent): void {
        if (event === 'suspend') {
            this.paused = true;
            this.clearTimers();
            this.log('paused: the computer is going to sleep');
        } else if (this.paused) {
            this.paused = false;
            this.log('resumed: the computer woke up');
            this.recheck();
        }
    }

    /**
     * Called by the device poller after each answer. `supported` is the cloud's `remote=1`; `watches` are the transcripts the phone
     * looks at. An answer also means the computer is linked (again), so a stop for "not linked" ends here.
     */
    noteCloudAnswer(supported: boolean, watches: readonly QaapRemoteWatch[]): void {
        this.cloudSupported = supported;
        this.unlinked = false;
        const next = new Map<string, Watch>();
        if (supported) {
            const now = Date.now();
            for (const watch of watches) {
                next.set(watch.conversationId, { epoch: watch.epoch, until: now + Math.min(watch.ttlMs, QAAP_REMOTE_WATCH_TTL_MS) });
            }
        }
        this.watches = next;
        this.recheck();
    }

    /** Every conversation with a marker is looked at again: the state may have changed without an event (an approval prompt). */
    protected recheck(): void {
        if (!this.running || this.paused) {
            return;
        }
        if (!this.control.isAccepting()) {
            this.publishOff();
            return;
        }
        for (const conv of [...conversationHeads(this.store.conversations)]) {
            if (conv.remoteControl) {
                this.consider(conv.id);
            }
        }
    }

    /** The switch went off: each conversation gets one last push that says so, then nothing more until it is on again. */
    protected publishOff(): void {
        for (const [conversationId, track] of this.tracks) {
            if (track.pushed && !track.pushed.off) {
                this.schedule(conversationId, true);
            }
        }
    }

    /** Decides whether a conversation needs a push now, from the store as it is. */
    protected consider(conversationId: string): void {
        if (!this.running || this.paused || !this.cloudSupported || this.unlinked || !this.control.isAccepting()) {
            return;
        }
        const conv = this.store.get(conversationId);
        if (!conv?.remoteControl || this.control.controlRefusal(conv) !== undefined) {
            return;
        }
        const track = this.trackOf(conversationId);
        const key = `${conv.handoff?.epoch}:${conv.remoteControl.requestId}`;
        if (track.stopKey !== undefined && track.stopKey !== key) {
            // The handoff changed since the cloud refused this conversation: it is published again.
            track.stopKey = undefined;
            track.dirty = true;
        }
        const watched = this.isWatched(conv);
        if (!watched && track.pushed === undefined && conv.remoteControl.lastPushedAt !== undefined && conv.updatedAt <= conv.remoteControl.lastPushedAt) {
            // Started after a turn that was pushed in full: nothing to say until something changes.
            return;
        }
        // Watched: any change is worth a push (paced). Not watched: only a change of running, waiting, queue, title or switch.
        if (watched || track.dirty || !sameState(this.liveStateOf(conv, false), track.pushed)) {
            this.schedule(conversationId);
        }
    }

    protected isWatched(conv: QaapAgentConversation): boolean {
        const watch = this.watches.get(conv.id);
        return watch !== undefined && watch.until > Date.now() && watch.epoch === conv.handoff?.epoch;
    }

    protected liveStateOf(conv: QaapAgentConversation, off: boolean): QaapRemoteLiveState {
        const running = conv.status === 'streaming';
        const waiting = running && this.isWaiting(conv.id);
        const turnStartedAt = running ? lastUserTime(conv) : undefined;
        const queued = conv.pendingUserMessages ?? [];
        return {
            running,
            // The title is text that leaves the computer too: it is redacted like every message.
            title: redactQaapRemoteLiveText(conv.title),
            updatedAt: conv.updatedAt,
            ...(waiting ? { waiting } : {}),
            ...(turnStartedAt !== undefined ? { turnStartedAt } : {}),
            ...(queued.length > 0 ? { queuedCount: queued.length, queued: queued.slice(0, QAAP_REMOTE_LIVE_QUEUED_MAX).map(toQaapRemoteLiveQueuedMessage) } : {}),
            ...(off ? { off } : {}),
        };
    }

    /** The turn is parked on a person: an approval, a tool question or a private secret. */
    protected isWaiting(conversationId: string): boolean {
        if (this.store.hasSecretRequestPending(conversationId)) {
            return true;
        }
        return this.store.getActiveTaskIdsForConversation(conversationId).some(taskId =>
            this.askBroker.count(taskId) > 0 || this.taskRunner.listPendingQaiqControlRequests(taskId).length > 0);
    }

    protected trackOf(conversationId: string): Track {
        let track = this.tracks.get(conversationId);
        if (!track) {
            track = {
                acked: new Map(), resend: new Set(), missingRounds: new Map(), lastPushAt: 0, lastSeq: 0, timerAt: 0,
                inFlight: false, dirty: false, changes: 0, failures: 0, retryAt: 0,
            };
            this.tracks.set(conversationId, track);
        }
        return track;
    }

    protected clearTimers(): void {
        for (const track of this.tracks.values()) {
            if (track.timer !== undefined) {
                clearTimeout(track.timer);
                track.timer = undefined;
            }
        }
    }

    /**
     * Arms a push. While a push is in flight the request is only marked dirty. Watched conversations are paced to one push per
     * {@link QAAP_REMOTE_LIVE_WATCHED_INTERVAL_MS}; a failure waits out its backoff; `immediate` skips the pacing (the rest of a batch).
     */
    protected schedule(conversationId: string, immediate = false): void {
        const track = this.trackOf(conversationId);
        if (track.inFlight) {
            track.dirty = true;
            track.changes++;
            return;
        }
        const now = Date.now();
        const floor = Math.max(0, track.retryAt - now);
        const pacing = Math.max(0, track.lastPushAt + QAAP_REMOTE_LIVE_WATCHED_INTERVAL_MS - now);
        const delay = immediate ? floor : Math.max(floor, pacing);
        const at = now + delay;
        if (track.timer !== undefined && track.timerAt <= at) {
            return;
        }
        if (track.timer !== undefined) {
            clearTimeout(track.timer);
        }
        track.timerAt = at;
        track.timer = setTimeout(() => {
            track.timer = undefined;
            void this.push(conversationId);
        }, delay);
        track.timer.unref?.();
    }

    /** One push of one conversation, if anything changed. Never throws; a failure is recorded and backed off. */
    protected async push(conversationId: string): Promise<void> {
        const track = this.trackOf(conversationId);
        if (track.inFlight) {
            track.dirty = true;
            return;
        }
        if (!this.running || this.paused || !this.cloudSupported || this.unlinked) {
            return;
        }
        const conv = this.store.get(conversationId);
        const marker = conv?.remoteControl;
        if (!conv || !marker || !conv.handoff) {
            return;
        }
        // The switch is read again here: the cloud's answer is never what allows a push.
        const off = !this.control.isAccepting();
        if (off && (track.pushed === undefined || track.pushed.off)) {
            return;
        }
        const refusal = this.control.controlRefusal(conv);
        if (refusal !== undefined && !(off && refusal === 'declined')) {
            return;
        }
        const epoch = conv.handoff.epoch;
        const key = `${epoch}:${marker.requestId}`;
        if (track.stopKey === key) {
            return;
        }
        const state = this.liveStateOf(conv, off);
        track.inFlight = true;
        track.dirty = false;
        const changes = track.changes;
        try {
            // The build yields to the event loop: a change that arrives meanwhile makes it stale, and the dirty flag restarts it.
            const built = await this.build(conv, epoch, track, state, () => track.changes !== changes);
            if (built && !(built.candidates === 0 && sameState(state, track.pushed) && !track.dirty)) {
                track.lastPushAt = Date.now();
                const body = encodeQaapHandoffFrame(built.header, Buffer.alloc(0));
                const response = await this.transport.send({
                    method: 'POST', path: qaapHandoffDeviceLivePath(conversationId), contentType: QAAP_HANDOFF_FRAMING_CONTENT_TYPE, body, timeoutMs: LIVE_TIMEOUT_MS,
                });
                this.answered(conversationId, track, response, built, state, key);
            }
        } catch (error) {
            this.failed(conversationId, track, error instanceof Error ? error.message : String(error));
        } finally {
            track.inFlight = false;
        }
        if (track.dirty) {
            // The rest of a batch goes straight away; after a failure the backoff decides.
            this.schedule(conversationId, track.failures === 0);
        }
    }

    /**
     * The header of a push: the newest ids with their revisions, and the changed messages among those the cloud can be expected to
     * hold. Only the newest {@link QAAP_REMOTE_LIVE_ACKED_MAX} ids are compared, plus those the cloud asked for, so an old message is
     * not sent again after the window forgot it.
     */
    /**
     * The next push, as a pure function of the conversation at the time of the call. It yields to the event loop every
     * {@link BUILD_SLICE_MS}; it returns `undefined` when `superseded` turns true meanwhile (the caller then restarts from the change).
     */
    protected async build(conv: QaapAgentConversation, epoch: number, track: Track, state: QaapRemoteLiveState,
        superseded: () => boolean): Promise<BuiltPush | undefined> {
        const messages = conv.messages;
        const first = Math.max(0, messages.length - QAAP_REMOTE_LIVE_ORDER_MAX);
        const slice = { startedAt: Date.now() };
        const order: Array<readonly [string, string]> = [];
        const byIndex: QaapAgentMessage[] = [];
        for (let index = first; index < messages.length; index++) {
            if (!await this.breathe(slice, superseded)) {
                return undefined;
            }
            const message = messages[index];
            order.push([message.id, qaapRemoteLiveDocumentOf(message).revision]);
            byIndex.push(message);
        }
        const windowStart = order.length - QAAP_REMOTE_LIVE_ACKED_MAX;
        const candidates: number[] = [];
        for (let index = 0; index < order.length; index++) {
            const [id, revision] = order[index];
            if (track.acked.get(id) === revision) {
                continue;
            }
            if (index < windowStart && !track.acked.has(id) && !track.resend.has(id)) {
                continue;
            }
            candidates.push(index);
        }
        const batch: QaapHandoffMessageDocument[] = [];
        const sent: Array<readonly [string, string]> = [];
        const batchLimit = track.batchBytes ?? QAAP_REMOTE_LIVE_BATCH_BYTES;
        let bytes = 2;
        for (const index of candidates) {
            if (!await this.breathe(slice, superseded)) {
                return undefined;
            }
            const { document, revision } = qaapRemoteLiveDocumentOf(byIndex[index]);
            const size = Buffer.byteLength(JSON.stringify(document), 'utf8') + 1;
            if (sent.length > 0 && bytes + size > batchLimit) {
                break;
            }
            batch.push(document);
            sent.push([order[index][0], revision]);
            bytes += size;
        }
        track.lastSeq = Math.max(Date.now(), track.lastSeq + 1);
        return {
            header: { epoch, seq: track.lastSeq, order, messages: batch, state },
            sent,
            remaining: sent.length < candidates.length,
            candidates: candidates.length,
        };
    }

    /** Yields to the event loop once the current slice has run {@link BUILD_SLICE_MS}; false when the build is superseded. */
    protected async breathe(slice: { startedAt: number }, superseded: () => boolean): Promise<boolean> {
        if (Date.now() - slice.startedAt < BUILD_SLICE_MS) {
            return true;
        }
        await new Promise<void>(resolve => setImmediate(resolve));
        slice.startedAt = Date.now();
        return !superseded();
    }

    protected answered(conversationId: string, track: Track, response: QaapCloudHandoffTransportResponse, built: BuiltPush, state: QaapRemoteLiveState, key: string): void {
        if (response.status === 200) {
            track.batchBytes = undefined;
            for (const [id, revision] of built.sent) {
                track.acked.set(id, revision);
                track.resend.delete(id);
            }
            while (track.acked.size > QAAP_REMOTE_LIVE_ACKED_MAX) {
                const { value } = track.acked.keys().next();
                if (value === undefined) {
                    break;
                }
                track.acked.delete(value);
            }
            const missing = Array.isArray(parseJson(response.body).missing)
                ? (parseJson(response.body).missing as unknown[]).filter((id): id is string => typeof id === 'string')
                : [];
            let resend = false;
            for (const [id] of built.sent) {
                if (!missing.includes(id)) {
                    track.missingRounds.delete(id);
                }
            }
            for (const id of missing) {
                track.acked.delete(id);
                const rounds = (track.missingRounds.get(id) ?? 0) + 1;
                track.missingRounds.set(id, rounds);
                if (rounds <= MAX_RESEND_ROUNDS) {
                    track.resend.add(id);
                    resend = true;
                } else {
                    this.log(`the cloud keeps missing a message of ${conversationId}; not sending it again`);
                }
            }
            const wasRunning = track.pushed?.running === true;
            track.pushed = toPushedState(state);
            track.failures = 0;
            track.retryAt = 0;
            track.dirty = built.remaining || resend;
            if (wasRunning && !state.running) {
                this.markPushed(conversationId);
            }
            return;
        }
        if (response.status === 401) {
            // Unlinked: nothing is pushed until the next poll answers.
            this.unlinked = true;
            track.dirty = true;
            this.releaseRemoteControl();
            this.log('not linked to the cloud: publishing stops and the phone loses control until it is linked again');
            return;
        }
        const code = parseJson(response.body).error;
        if (response.status === 400 && code === 'bad_request') {
            // The cloud refused this content (too large): the same content is never sent again. The batch shrinks, at last to one
            // message; a single refused message is marked as sent so the rest goes on without it.
            if (built.sent.length === 0) {
                // Not a message: the state or the order itself is refused. Sending it again at once would never end.
                this.failed(conversationId, track, 'bad_request');
                return;
            }
            if (built.sent.length > 1) {
                const batchBytes = track.batchBytes ?? QAAP_REMOTE_LIVE_BATCH_BYTES;
                track.batchBytes = batchBytes <= MIN_BATCH_BYTES ? 1 : Math.max(MIN_BATCH_BYTES, Math.floor(batchBytes / 2));
            } else if (built.sent.length === 1) {
                const [id, revision] = built.sent[0];
                track.acked.set(id, revision);
                track.resend.delete(id);
                track.missingRounds.delete(id);
                this.log(`skipped a message of ${conversationId} the cloud refused as too large`);
            }
            track.dirty = true;
            return;
        }
        if (code === 'not_found' || code === 'stale_epoch') {
            // The cloud holds this conversation elsewhere (or not at all): nothing more until its handoff changes. A 404 without
            // the code is a cloud that does not serve the route now (an older tenant during a deploy): that one is tried again.
            track.stopKey = key;
            track.dirty = false;
            this.log(`stopped publishing ${conversationId}: the cloud does not hold it here`);
            return;
        }
        this.failed(conversationId, track, `status ${response.status}`);
    }

    protected failed(conversationId: string, track: Track, reason: string): void {
        track.failures += 1;
        track.retryAt = Date.now() + BACKOFF_MS[Math.min(track.failures - 1, BACKOFF_MS.length - 1)];
        track.dirty = true;
        this.log(`could not publish ${conversationId} (${reason}); trying again`);
    }

    /**
     * This computer was unlinked (the poll said so). The markers go, so linking again, maybe to another account, neither
     * publishes these conversations there nor lets that account control them.
     */
    noteUnlinked(): void {
        this.unlinked = true;
        this.watches = new Map();
        this.releaseRemoteControl();
    }

    /** The computer is no longer linked: no conversation stays handed to the phone, so no later command can reach it. */
    protected releaseRemoteControl(): void {
        for (const conv of [...conversationHeads(this.store.conversations)]) {
            if (conv.remoteControl) {
                this.store.updateHandoffConversation(conv.id, withoutRemoteControl);
            }
        }
    }

    /** Stamps the end of a turn on the marker: a restart then knows which conversations still need one push. */
    protected markPushed(conversationId: string): void {
        this.store.updateHandoffConversation(conversationId, current => current.remoteControl
            ? { ...current, remoteControl: { ...current.remoteControl, lastPushedAt: Date.now() } }
            : current);
    }
}
