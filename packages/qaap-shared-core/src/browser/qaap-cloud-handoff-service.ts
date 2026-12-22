// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional, postConstruct, preDestroy } from '@theia/core/shared/inversify';
import { Emitter, type Event } from '@theia/core/lib/common/event';
import { environment } from '@theia/core/lib/common';
import { nls } from '@theia/core/lib/common/nls';
import { MessageService } from '@theia/core/lib/common/message-service';
import { StorageService } from '@theia/core/lib/browser/storage-service';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import {
    QaapCloudLinkService,
    QAAP_CLOUD_DEFAULT_URL,
    QAAP_HANDOFF_DEVICES_PATH,
    type QaapCloudLinkStatus,
    type QaapHandoffDeviceListResponse,
    type QaapHandoffDeviceSummary,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import {
    QAAP_LOCAL_AUTO_HANDOFF_SETTINGS_PATH,
    qaapLocalHandoffBringBackPath,
    qaapLocalHandoffMovePath,
    qaapHandoffSendToDevicePath,
    qaapLocalHandoffPreviewPath,
    type QaapAutoHandoffSettings,
    type QaapHandoffSendToDeviceResponse,
    type QaapLocalHandoffPreview,
    type QaapLocalHandoffResult,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import {
    QAAP_REMOTE_MESSAGE_MAX_BODY_BYTES,
    QAAP_REMOTE_MESSAGE_MAX_CHARS,
    QAAP_REMOTE_WATCH_RENEW_MS,
    REFUSAL_REASONS,
    qaapRemoteCommandBodyBytes,
    qaapRemoteCommandPath,
    type QaapRemoteCommandOutcome,
    type QaapRemoteCommandRequest,
    type QaapRemoteRefusalReason,
} from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
import { QAAP_GIT_PUSH_BRANCH_API_PATH } from '../common/qaap-git-review';
import {
    QAAP_REMOTE_CLIENT_TIMEOUT_MS,
    newQaapRemoteCommandId,
    resolveQaapRemoteControlUiState,
    type QaapRemoteControlHandoffView,
    type QaapRemoteControlMarkerView,
    type QaapRemoteControlUiState,
} from '../common/qaap-remote-control-ui-model';
import {
    buildQaapCloudHandoffRemoveLargeFilesPrompt,
    isQaapCloudHandoffLargeFilesFailure,
    describeQaapCloudHandoffFailure,
    describeQaapCloudHandoffPushFailure,
    resolveQaapCloudHandoffFailureAction,
    resolveQaapCloudHandoffUiState,
    resolveQaapCloudOpenUrl,
    type QaapCloudHandoffFailure,
    type QaapCloudHandoffLeaseView,
    type QaapCloudHandoffUiState,
} from '../common/qaap-cloud-handoff-ui-model';
import {
    QaapCloudHandoffChoiceDialog,
    QaapCloudHandoffLargeFilesDialog,
    type QaapCloudHandoffLargeFilesChoice,
    QaapCloudHandoffMoveDialog,
    QaapCloudHandoffPhoneDialog,
    type QaapCloudHandoffMoveChoice,
} from './qaap-cloud-handoff-dialogs';

/** A refused or failed request to the desktop backend's handoff routes. */
export class QaapCloudHandoffRequestError extends Error implements QaapCloudHandoffFailure {
    constructor(readonly code: string, message: string | undefined, readonly status: number, readonly paths?: readonly string[],
        readonly files?: ReadonlyArray<{ readonly path: string; readonly bytes: number }>, readonly limitBytes?: number) {
        super(message ?? code);
        this.name = 'QaapCloudHandoffRequestError';
    }
}

/** A linked computer went online or offline, as the phone's device poll saw it (see {@link QaapCloudHandoffService.onDidChangeDevicePresence}). */
export interface QaapDevicePresenceChange {
    readonly deviceId: string;
    readonly online: boolean;
}

/** Thrown for a remote command the cloud answered with an error code (`device_offline`, `stale_epoch`, `busy`, …). */
export const QAAP_REMOTE_UNKNOWN_CODE = 'remote_unknown';

/** What {@link QaapCloudHandoffService.getNoticeState} reports to the sidebar notices. */
export interface QaapCloudHandoffNoticeState {
    /** Linked to qaaq.dev, but the last link check did not get an answer. */
    readonly cloudUnreachable: boolean;
    /** The cloud revoked this computer's link (Settings → Profile). */
    readonly linkRevoked: boolean;
    /** The last move to the cloud or bring back failed, and none succeeded since. */
    readonly lastFailure?: { readonly message: string; readonly at: number };
}

export type QaapCloudHandoffMoveOutcome = 'moved' | 'cancelled' | 'failed' | 'unavailable';
export type QaapCloudHandoffBringBackOutcome = 'returned' | 'cancelled' | 'failed' | 'unavailable';

/** Where a new task from the Work Hub composer runs: this computer (default) or Qaaq cloud. */
export type QaapCloudHandoffNewTaskTarget = 'local' | 'cloud';

export interface QaapCloudHandoffMoveRequest {
    readonly conversationId: string;
    /** The project the conversation belongs to (its source repository path): "Remember for this project" is keyed by it. */
    readonly projectKey: string;
    /** Start a cloud turn right after the move with this message (new task created for the cloud). */
    readonly start?: string;
    /**
     * The conversation's working directory (its task worktree when isolated). With it, a branch GitHub does not have yet
     * gets a "Push branch" action that pushes it and resumes the move.
     */
    readonly cwd?: string;
    /** "Move without these files": repository paths left out of the upload (the confirmation lists them). */
    readonly omitPaths?: readonly string[];
}

/** Pushing the branch for a move failed; `code` is a `QaapGitPushBranchErrorCode`. */
export class QaapCloudHandoffPushError extends Error {
    constructor(readonly code: string, message: string | undefined) {
        super(message ?? code);
        this.name = 'QaapCloudHandoffPushError';
    }
}

const REMEMBERED_PROJECTS_KEY = 'qaap.cloudHandoff.confirmedProjects';

function normalizeProjectKey(key: string): string {
    return key.trim().replace(/[\\/]+$/, '');
}

/**
 * Desktop ↔ cloud handoff in the Work Hub (`doc/qaap-cloud-handoff.md`, step 4). Available only in the Electron desktop
 * app with `QAAP_CLOUD_HANDOFF` on (the Electron main process reports it through {@link QaapCloudLinkService}); every
 * entry point renders nothing otherwise.
 *
 * Owns the flows behind the UI: "Move to cloud" (link first → confirmation from a dry-run preview, once per project when
 * remembered → move), "Bring back" (offering to stop a running cloud turn), the new-task "This Mac | Cloud" choice, and
 * the transfer this window has in flight, so the views show a spinner before the lease changes on the backend.
 */
@injectable()
export class QaapCloudHandoffService {

    @inject(QaapCloudLinkService) @optional()
    protected readonly linkService: QaapCloudLinkService | undefined;

    @inject(StorageService) @optional()
    protected readonly storage: StorageService | undefined;

    @inject(MessageService) @optional()
    protected readonly messageService: MessageService | undefined;

    @inject(WindowService) @optional()
    protected readonly windowService: WindowService | undefined;

    /** The link check asks qaaq.dev (its own 15 s timeout) through Electron IPC: never wait on it longer than this. */
    protected readonly statusCheckTimeoutMs: number = 30_000;
    /** The dry run snapshots the working tree on this computer; a hung git must not leave the chip busy forever. */
    protected readonly previewTimeoutMs: number = 120_000;

    protected status: QaapCloudLinkStatus | undefined;
    /** The last link check threw or timed out (as opposed to answering "not enabled" / "not linked"). */
    protected statusCheckFailed = false;
    /** The last link check found this computer linked (kept across a failed check, which leaves {@link status} empty). */
    protected wasLinked = false;
    /** The link check has answered at least once (so the notice state is a reading, not a blank). */
    protected statusChecked = false;
    /** The last move or bring back that failed, until one succeeds (the sidebar notice "Moving to Qaaq cloud failed"). */
    protected lastFailure: { readonly message: string; readonly at: number } | undefined;
    /** Conversations whose "Move to cloud" click is being prepared (link check + dry run), before any dialog shows. */
    protected readonly preparing = new Set<string>();
    /** Conversations whose branch is being pushed for a move ("Push branch"). */
    protected readonly pushing = new Set<string>();
    protected readonly inFlight = new Map<string, 'moving' | 'returning'>();
    protected readonly newTaskTargets = new Map<string, QaapCloudHandoffNewTaskTarget>();
    protected rememberedProjects: Promise<Set<string>> | undefined;
    protected linkSettingsOpener: (() => unknown) | undefined;
    protected composerPrefiller: ((conversationId: string, text: string) => boolean) | undefined;

    protected readonly onDidChangeEmitter = new Emitter<string | undefined>();
    /** Fires with a conversation id when its handoff state may have changed, or `undefined` when availability did. */
    readonly onDidChange: Event<string | undefined> = this.onDidChangeEmitter.event;

    @postConstruct()
    protected init(): void {
        if (this.isDesktop() && this.linkService) {
            void this.refreshStatus();
        } else if (!this.isDesktop()) {
            this.startDevicePolling();
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // Move to a device (`doc/qaap-move-to-device-handoff.md`): the linked desktops, as the web / phone sees them
    // -----------------------------------------------------------------------------------------------------------

    /** Conversations with a Stop to their computer in flight (see {@link isRemoteStopPending}). */
    protected readonly remoteStopsInFlight = new Set<string>();
    protected devices: readonly QaapHandoffDeviceSummary[] = [];
    /** The cloud answered the device list (the handoff is on there); `false` after a refusal: nothing to poll. */
    protected devicesAvailable: boolean | undefined;
    protected devicePollTimer: ReturnType<typeof setInterval> | undefined;
    protected readonly seenDeviceOutcomes = new Set<string>();

    /** How often the web refreshes who is online (a desktop counts as online for 60 s after its last poll). */
    protected readonly devicePollIntervalMs: number = 20_000;

    /** Starts refreshing the device list while this page is the cloud web app. Overridable (specs do not poll). */
    protected startDevicePolling(): void {
        void this.refreshDevices();
        if (typeof setInterval === 'function') {
            this.devicePollTimer = setInterval(() => {
                if (this.devicesAvailable !== false) {
                    void this.refreshDevices();
                }
            }, this.devicePollIntervalMs);
            (this.devicePollTimer as { unref?: () => void } | undefined)?.unref?.();
        }
    }

    /** The owner's linked desktops with their online state (empty when the handoff is not available on this cloud). */
    listDevices(): readonly QaapHandoffDeviceSummary[] {
        return this.devices;
    }

    /** Whether the cloud answered the device list: Settings → Cloud & devices is offered on the web only then. */
    areDevicesAvailable(): boolean {
        return this.devicesAvailable === true;
    }

    /** Linked desktops that polled recently, most recently seen first. */
    onlineDevices(): readonly QaapHandoffDeviceSummary[] {
        return [...this.devices].filter(device => device.online).sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0));
    }

    /**
     * Asks the cloud who is linked. Only a definitive "not available here" (404 while the handoff is off, 501) stops the
     * polling; a network error, a 5xx or a bad answer keeps the last list and availability, so the next poll asks again.
     */
    async refreshDevices(): Promise<readonly QaapHandoffDeviceSummary[]> {
        let response: Response;
        try {
            response = await fetch(QAAP_HANDOFF_DEVICES_PATH, { credentials: 'include', headers: { accept: 'application/json' } });
        } catch {
            return this.devices;
        }
        const before = this.deviceStateKey();
        const previousOnline = new Map(this.devices.map(device => [device.id, device.online] as const));
        if (response.status === 404 || response.status === 501) {
            this.devicesAvailable = false;
            this.devices = [];
        } else if (response.ok) {
            const payload = await response.json().catch(() => undefined) as Partial<QaapHandoffDeviceListResponse> | undefined;
            if (!Array.isArray(payload?.devices)) {
                return this.devices;
            }
            this.devicesAvailable = true;
            this.devices = payload.devices;
        } else {
            return this.devices;
        }
        if (before !== this.deviceStateKey()) {
            this.onDidChangeEmitter.fire(undefined);
        }
        this.notifyDevicePresence(previousOnline);
        this.refreshWatch();
        return this.devices;
    }

    /** What a device list change compares: who is linked, online, and whether it accepts remote control. */
    protected deviceStateKey(): string {
        return JSON.stringify(this.devices.map(device => [device.id, device.online, device.remoteControl]));
    }

    /** Tells the listeners about every computer whose online state moved since the last list (offline = its live state stops). */
    protected notifyDevicePresence(previousOnline: ReadonlyMap<string, boolean>): void {
        const nowOnline = new Map(this.devices.map(device => [device.id, device.online] as const));
        for (const [deviceId, wasOnline] of previousOnline) {
            const online = nowOnline.get(deviceId) ?? false;
            if (online !== wasOnline) {
                this.onDidChangeDevicePresenceEmitter.fire({ deviceId, online });
            }
        }
    }

    /** Unlinks one of the owner's desktops from the web. */
    async unlinkDevice(deviceId: string): Promise<boolean> {
        try {
            const response = await fetch(`${QAAP_HANDOFF_DEVICES_PATH}/${encodeURIComponent(deviceId)}`, { method: 'DELETE', credentials: 'include' });
            if (response.ok) {
                await this.refreshDevices();
            }
            return response.ok;
        } catch {
            return false;
        }
    }

    /**
     * "Run in <computer>" for a new task: the cloud takes the conversation's first message and hands the task to that
     * computer, which runs it. Throws with the cloud's reason when the computer cannot take it (the caller shows it).
     */
    async startOnDevice(conversationId: string, deviceId: string, message: string): Promise<void> {
        try {
            await this.post<QaapHandoffSendToDeviceResponse>(qaapHandoffSendToDevicePath(conversationId), { deviceId, start: { message } });
        } catch (error) {
            void this.refreshDevices();
            throw new Error(error instanceof QaapCloudHandoffRequestError && error.message && error.message !== error.code
                ? error.message
                : nls.localize('qaap/handoff/device/startFailed', 'Could not start this task on your computer. Try again.'));
        }
        void this.refreshDevices();
    }

    /**
     * "Move to <device>": asks the cloud to hand the conversation (and its task family) to that desktop, which takes it the
     * next time it polls. The conversation turns read-only here until the desktop answers; the toast and the banner say so.
     */
    async moveToDevice(conversationId: string, deviceId: string): Promise<'requested' | 'failed'> {
        const device = this.devices.find(candidate => candidate.id === deviceId);
        try {
            await this.post<QaapHandoffSendToDeviceResponse>(qaapHandoffSendToDevicePath(conversationId), { deviceId });
        } catch (error) {
            MobileSnackbar.show(error instanceof QaapCloudHandoffRequestError && error.message && error.message !== error.code
                ? error.message
                : nls.localize('qaap/handoff/device/moveFailed', 'Could not move this task to your computer. Try again.'), { kind: 'warning', duration: 8000 });
            void this.refreshDevices();
            return 'failed';
        }
        MobileSnackbar.show(nls.localize('qaap/handoff/device/moving', 'Moving to {0}…', device?.deviceName ?? nls.localize('qaap/handoff/device/yourComputer', 'your computer')),
            { kind: 'loading', duration: 5000 });
        this.onDidChangeEmitter.fire(conversationId);
        return 'requested';
    }

    // -----------------------------------------------------------------------------------------------------------
    // Remote live control, the phone's side (`doc/qaap-remote-live-control.md`): follow-up messages, stop, and the watch
    // -----------------------------------------------------------------------------------------------------------

    protected readonly onDidChangeDevicePresenceEmitter = new Emitter<QaapDevicePresenceChange>();
    /** A linked computer went online or offline: the open conversations on it stop showing a running task while it is offline. */
    readonly onDidChangeDevicePresence: Event<QaapDevicePresenceChange> = this.onDidChangeDevicePresenceEmitter.event;

    protected remoteHandoffSource: ((conversationId: string) => QaapRemoteControlHandoffView | undefined) | undefined;
    protected watchedConversationId: string | undefined;
    protected watchTimer: ReturnType<typeof setInterval> | undefined;
    /** The conversation the running watch timer renews; the timer is only ever for one conversation. */
    protected watchTimerFor: string | undefined;

    /**
     * Gives the watch the handoff lease of a conversation by its id (the conversations service knows them all). The last
     * source attached wins; without one, nothing is ever watched.
     */
    attachRemoteControlSource(source: (conversationId: string) => QaapRemoteControlHandoffView | undefined): void {
        this.remoteHandoffSource = source;
    }

    /**
     * The remote control state of a conversation, or `undefined` when it is not one this phone controls remotely, or the
     * cloud has not answered the device list yet (nothing is decided then).
     */
    remoteControlOf(conversation: { readonly handoff?: QaapRemoteControlHandoffView }): QaapRemoteControlUiState | undefined {
        return this.devicesAvailable === true ? resolveQaapRemoteControlUiState(conversation.handoff, this.devices) : undefined;
    }

    /**
     * Sends a follow-up message to the task on its computer and resolves with the computer's answer: `accepted`, `refused`
     * (with the reason) or `unconfirmed` (delivered, no answer in time). The message is trimmed here, once.
     *
     * Throws a {@link QaapCloudHandoffRequestError} for: an empty or too large message (nothing is sent); an error answer of
     * the cloud (`device_offline`, `device_outdated`, `stale_epoch`, `not_found`, `busy`, …); and {@link QAAP_REMOTE_UNKNOWN_CODE}
     * when the answer is unknown (timeout, network, gateway error, unreadable answer), where the message may or may not have
     * run. The caller keeps the text and the `commandId`. This method never retries and never makes a new id: a retry passes
     * the same `commandId` again.
     */
    async sendRemoteMessage(conversationId: string, text: string, commandId: string): Promise<QaapRemoteCommandOutcome> {
        const message = text.trim();
        if (message.length === 0) {
            throw new QaapCloudHandoffRequestError('remote_message_empty', nls.localize('qaap/handoff/remote/empty', 'Write a message first.'), 0);
        }
        if (message.length > QAAP_REMOTE_MESSAGE_MAX_CHARS || qaapRemoteCommandBodyBytes(commandId, message) > QAAP_REMOTE_MESSAGE_MAX_BODY_BYTES) {
            throw new QaapCloudHandoffRequestError('remote_message_too_large',
                nls.localize('qaap/handoff/remote/tooLarge', 'This message is too long to send to a computer. Shorten it or split it.'), 0);
        }
        return this.postRemoteCommand(conversationId, { commandId, kind: 'message', message });
    }

    /**
     * Stops whatever the task on its computer runs now (it is a no-op there when nothing runs). Same answers and errors as
     * {@link sendRemoteMessage}. Pass the same `commandId` to retry an unknown answer; the default makes a new one.
     */
    async stopRemote(conversationId: string, commandId: string = newQaapRemoteCommandId()): Promise<QaapRemoteCommandOutcome> {
        return this.postRemoteCommand(conversationId, { commandId, kind: 'stop' });
    }

    /**
     * Stops the task on its computer and tells the person when that did not work: a snackbar with the reason. An unknown
     * answer offers "Try again", which sends the same command id (the computer runs a repeated id once). Resolves `true`
     * only when the computer confirmed the stop.
     */
    async stopRemoteAndReport(conversationId: string, commandId: string = newQaapRemoteCommandId()): Promise<boolean> {
        this.remoteStopsInFlight.add(conversationId);
        try {
            return await this.reportRemoteStop(conversationId, commandId);
        } finally {
            this.remoteStopsInFlight.delete(conversationId);
        }
    }

    /** True while a Stop sent to this conversation's computer has no answer yet: the composer reads "Stopping…". */
    isRemoteStopPending(conversationId: string): boolean {
        return this.remoteStopsInFlight.has(conversationId);
    }

    protected async reportRemoteStop(conversationId: string, commandId: string): Promise<boolean> {
        try {
            const outcome = await this.stopRemote(conversationId, commandId);
            if (outcome.outcome === 'refused') {
                MobileSnackbar.show(this.describeRemoteRefusal(outcome.reason), { kind: 'warning', duration: 6000 });
                return false;
            }
            if (outcome.outcome === 'unconfirmed') {
                MobileSnackbar.show(nls.localize('qaap/handoff/remote/stopUnconfirmed', 'Your computer has not confirmed the stop yet. Check the transcript.'),
                    { kind: 'warning', duration: 6000 });
                return false;
            }
            return true;
        } catch (error) {
            const retry = error instanceof QaapCloudHandoffRequestError && error.code === QAAP_REMOTE_UNKNOWN_CODE;
            MobileSnackbar.show(this.describeRemoteFailure(error), {
                kind: 'warning',
                duration: 8000,
                ...(retry ? {
                    actionLabel: nls.localize('qaap/handoff/retry', 'Try again'),
                    onAction: () => { void this.stopRemoteAndReport(conversationId, commandId); },
                } : {}),
            });
            return false;
        }
    }

    /** What the person reads when the computer refused a remote command (see {@link QaapRemoteRefusalReason}). */
    describeRemoteRefusal(reason: QaapRemoteRefusalReason): string {
        switch (reason) {
            case 'declined':
                return nls.localize('qaap/handoff/remote/refused/declined', 'Your computer does not accept remote control right now. Turn on "Accept tasks from my other devices" there.');
            case 'not_here':
                return nls.localize('qaap/handoff/remote/refused/notHere', 'This task is no longer on your computer.');
            case 'stale_epoch':
                return nls.localize('qaap/handoff/remote/refused/staleEpoch', 'This task has moved. Nothing was sent to it.');
            case 'moving':
                return nls.localize('qaap/handoff/remote/refused/moving', 'This task is moving. Try again in a moment.');
            case 'expired':
                return nls.localize('qaap/handoff/remote/refused/expired', 'Your computer took too long to answer. Nothing was run.');
            case 'not_controllable':
                return nls.localize('qaap/handoff/remote/refused/notControllable', 'This task was not started from here, so it cannot be controlled from here yet.');
            case 'rate_limited':
                return nls.localize('qaap/handoff/remote/refused/rateLimited', 'Too many requests in a row. Wait a moment, then try again.');
            case 'failed':
            default:
                return nls.localize('qaap/handoff/remote/refused/failed', 'Your computer could not run it. Try again.');
        }
    }

    /** What the person reads when a remote command did not reach the computer (the cloud answered with an error). */
    describeRemoteFailure(error: unknown): string {
        if (error instanceof QaapCloudHandoffRequestError) {
            if (error.code === 'remote_message_empty' || error.code === 'remote_message_too_large') {
                return error.message;
            }
            if (error.code === 'device_offline') {
                return nls.localize('qaap/handoff/remote/error/offline', 'Your computer is offline, so nothing was sent to it.');
            }
            if (error.code === 'device_outdated') {
                return nls.localize('qaap/handoff/remote/error/outdated', 'Update Qaaq on your computer to control this task from here.');
            }
            if (error.code === 'stale_epoch') {
                return nls.localize('qaap/handoff/remote/error/staleEpoch', 'This task has moved. Nothing was sent to it.');
            }
            if (error.code === 'not_found') {
                return nls.localize('qaap/handoff/remote/error/notFound', 'This task is no longer on your computer.');
            }
            if (error.code === 'busy') {
                return nls.localize('qaap/handoff/remote/error/busy', 'Your computer is busy with another request. Try again in a moment.');
            }
            if (error.status === 429) {
                return nls.localize('qaap/handoff/remote/error/rateLimited', 'Too many requests in a row. Wait a moment, then try again.');
            }
        }
        return nls.localize('qaap/handoff/remote/error/other', 'Your computer did not take it. Try again.');
    }

    /**
     * One `remote-command` request. The control plane holds it until the computer answers; the phone gives up after
     * {@link QAAP_REMOTE_CLIENT_TIMEOUT_MS}. Every answer that is not a verdict of the computer is thrown as
     * {@link QAAP_REMOTE_UNKNOWN_CODE}, so a refusal and an unknown outcome are never confused.
     */
    protected async postRemoteCommand(conversationId: string, body: QaapRemoteCommandRequest): Promise<QaapRemoteCommandOutcome> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), QAAP_REMOTE_CLIENT_TIMEOUT_MS);
        try {
            const response = await fetch(qaapRemoteCommandPath(conversationId), {
                method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: controller.signal,
            });
            if (response.status === 202) {
                return { outcome: 'unconfirmed' };
            }
            if (response.status >= 500) {
                throw new QaapCloudHandoffRequestError(QAAP_REMOTE_UNKNOWN_CODE, undefined, response.status);
            }
            const payload = await response.json().catch(() => undefined) as Record<string, unknown> | undefined;
            if (response.ok) {
                const outcome = this.readRemoteOutcome(payload);
                if (!outcome) {
                    throw new QaapCloudHandoffRequestError(QAAP_REMOTE_UNKNOWN_CODE, undefined, response.status);
                }
                return outcome;
            }
            throw new QaapCloudHandoffRequestError(typeof payload?.error === 'string' ? payload.error : `http_${response.status}`,
                typeof payload?.message === 'string' ? payload.message : undefined, response.status);
        } catch (error) {
            if (error instanceof QaapCloudHandoffRequestError) {
                throw error;
            }
            // Network failure, timeout (the abort) or a body that did not arrive: the computer may have run it.
            throw new QaapCloudHandoffRequestError(QAAP_REMOTE_UNKNOWN_CODE, undefined, 0);
        } finally {
            clearTimeout(timer);
        }
    }

    /** The `accepted` / `stopped` / `refused` verdict of a 200 answer, or `undefined` for anything else. */
    protected readRemoteOutcome(payload: Record<string, unknown> | undefined): QaapRemoteCommandOutcome | undefined {
        if (payload?.outcome === 'accepted' || payload?.outcome === 'stopped') {
            return { outcome: payload.outcome };
        }
        if (payload?.outcome === 'refused' && REFUSAL_REASONS.includes(payload.reason)) {
            return { outcome: 'refused', reason: payload.reason as QaapRemoteRefusalReason };
        }
        return undefined;
    }

    /**
     * The conversation the phone's transcript shows, or `undefined` when it closes. While it is a task on a computer that
     * accepts remote control, the page is visible and the computer is online, the phone renews a watch every
     * {@link QAAP_REMOTE_WATCH_RENEW_MS}, so the computer publishes the task's changes at once. Otherwise nothing is sent
     * and no timer or listener is left behind.
     */
    setWatchedConversation(conversationId: string | undefined): void {
        this.watchedConversationId = conversationId;
        if (conversationId === undefined) {
            this.removeWatchListener();
        } else if (typeof document !== 'undefined') {
            // Kept while a conversation is open, so a page that becomes visible again starts the watch again.
            document.addEventListener('visibilitychange', this.onWatchVisibilityChanged);
        }
        this.refreshWatch();
    }

    /**
     * Starts, keeps or stops the watch so that it matches what the page shows right now. Called when the open conversation's
     * handoff changes and after a task is sent to a computer, so the watch does not wait for the next renewal.
     */
    refreshWatch(): void {
        const id = this.watchedConversationId;
        const wanted = id !== undefined && this.isWatchWanted(id);
        if (this.watchTimer !== undefined && (!wanted || this.watchTimerFor !== id)) {
            this.stopWatch();
        }
        if (id !== undefined && wanted && this.watchTimer === undefined) {
            this.startWatch(id);
        }
    }

    protected isWatchWanted(conversationId: string): boolean {
        if (typeof document === 'undefined' || document.visibilityState !== 'visible') {
            return false;
        }
        const handoff = this.remoteHandoffSource?.(conversationId);
        return !!handoff && this.remoteControlOf({ handoff })?.mode === 'live';
    }

    protected startWatch(conversationId: string): void {
        this.watchTimerFor = conversationId;
        this.watchTimer = setInterval(() => this.onWatchTick(), QAAP_REMOTE_WATCH_RENEW_MS);
        this.sendWatch(conversationId);
    }

    /** Clears the renewal timer only; the visibility listener stays while a conversation is open (see setWatchedConversation). */
    protected stopWatch(): void {
        if (this.watchTimer !== undefined) {
            clearInterval(this.watchTimer);
        }
        this.watchTimer = undefined;
        this.watchTimerFor = undefined;
    }

    protected removeWatchListener(): void {
        if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', this.onWatchVisibilityChanged);
        }
    }

    protected readonly onWatchVisibilityChanged = (): void => this.refreshWatch();

    /** Each renewal re-checks the conditions first: a watch never renews for a page or a task that no longer needs it. */
    protected onWatchTick(): void {
        this.refreshWatch();
        if (this.watchTimer !== undefined && this.watchTimerFor !== undefined) {
            this.sendWatch(this.watchTimerFor);
        }
    }

    /** A watch that fails is not shown to the person: the next renewal tries again, and the checks above stop it. */
    protected sendWatch(conversationId: string): void {
        this.postRemoteCommand(conversationId, { commandId: newQaapRemoteCommandId(), kind: 'watch' }).catch(() => undefined);
    }

    /**
     * Ends the watch and its timers. Called on destroy and by the mobile panel when it is disposed; the service stays usable.
     */
    @preDestroy()
    disposeRemoteControl(): void {
        this.watchedConversationId = undefined;
        this.stopWatch();
        this.removeWatchListener();
        if (this.devicePollTimer !== undefined) {
            clearInterval(this.devicePollTimer);
            this.devicePollTimer = undefined;
        }
    }

    /** Running in the Electron desktop app (overridable for specs). */
    protected isDesktop(): boolean {
        return environment.electron.is();
    }

    /**
     * The web/mobile app (qaaq.dev), which holds the cloud copy of a moved conversation. Never true in the desktop
     * app, even with the handoff flag off: there a returned conversation is simply local.
     */
    isCloudSide(): boolean {
        return !this.isDesktop();
    }

    /** Desktop app with `QAAP_CLOUD_HANDOFF` on: the handoff UI renders. */
    isAvailable(): boolean {
        return this.isDesktop() && !!this.linkService && !!this.status?.enabled;
    }

    /** Linked to a qaaq.dev account (as of the last status check). */
    isLinked(): boolean {
        return this.isAvailable() && !!this.status?.linked;
    }

    cloudUrl(): string {
        return this.status?.cloudUrl ?? QAAP_CLOUD_DEFAULT_URL;
    }

    /** Human-readable name of this linked desktop machine (when known), else undefined. */
    deviceName(): string | undefined {
        return this.status?.linked?.deviceName?.trim() || undefined;
    }

    async refreshStatus(): Promise<QaapCloudLinkStatus | undefined> {
        if (!this.isDesktop() || !this.linkService) {
            return undefined;
        }
        const wasAvailable = this.isAvailable();
        const wasLinked = this.isLinked();
        const healthBefore = this.noticeHealthKey();
        try {
            this.status = await this.linkService.getStatus();
            this.statusCheckFailed = false;
            this.statusChecked = true;
            this.wasLinked = !!this.status?.linked;
        } catch (error) {
            console.warn('[qaap-cloud-handoff] link status check failed', error);
            this.status = undefined;
            this.statusCheckFailed = true;
        }
        if (wasAvailable !== this.isAvailable() || wasLinked !== this.isLinked() || healthBefore !== this.noticeHealthKey()) {
            this.onDidChangeEmitter.fire(undefined);
        }
        return this.status;
    }

    /** Whether the link check has answered at least once (off the desktop app there is nothing to check). */
    hasCheckedStatus(): boolean {
        return !this.isDesktop() || !this.linkService || this.statusChecked;
    }

    /**
     * What the sidebar notices need to know about the cloud link: the computer is linked but the cloud did not answer
     * the last check, the cloud revoked the link, or the last move / bring back failed. Empty off the desktop app.
     */
    getNoticeState(): QaapCloudHandoffNoticeState {
        if (!this.isDesktop() || !this.linkService) {
            return { cloudUnreachable: false, linkRevoked: false };
        }
        return {
            cloudUnreachable: this.isCloudUnreachable(),
            linkRevoked: !!this.status?.enabled && !!this.status.revokedRemotely,
            ...(this.lastFailure ? { lastFailure: this.lastFailure } : {}),
        };
    }

    /** Opens Settings → Profile → Qaaq cloud account (when the Work Hub that owns the settings sheet registered the opener). */
    openLinkSettings(): void {
        void this.linkSettingsOpener?.();
    }

    /** The computer is linked but the cloud did not answer: the IPC check failed, or the main process fell back to its cached link. */
    protected isCloudUnreachable(): boolean {
        return (this.statusCheckFailed && this.wasLinked) || (!!this.status?.linked && this.status.reachable === false);
    }

    protected noticeHealthKey(): string {
        return `${this.isCloudUnreachable()}|${!!this.status?.revokedRemotely}`;
    }

    protected setLastFailure(failure: { readonly message: string } | undefined): void {
        if (!failure && !this.lastFailure) {
            return;
        }
        this.lastFailure = failure ? { message: failure.message, at: Date.now() } : undefined;
        this.onDidChangeEmitter.fire(undefined);
    }

    /** True while a "Move to cloud" click is being prepared: the chip shows "Preparing…" until a dialog or message takes over. */
    isPreparing(conversationId: string): boolean {
        return this.preparing.has(conversationId);
    }

    /** What the views show for a conversation: its lease, or the transfer this window has in flight. */
    stateOf(conversation: { readonly id: string; readonly handoff?: QaapCloudHandoffLeaseView; readonly remoteControl?: QaapRemoteControlMarkerView }): QaapCloudHandoffUiState {
        this.noteAutoReturn(conversation);
        return resolveQaapCloudHandoffUiState(conversation.handoff, this.inFlight.get(conversation.id));
    }

    /**
     * Records what a view saw of a conversation's lease so the quiet toasts (a return from an automatic handoff, a move to a
     * device) fire once. {@link stateOf} does this for the desktop; the web view, which has no `stateOf`, calls it directly.
     */
    noteConversation(conversation: { readonly id: string; readonly handoff?: QaapCloudHandoffLeaseView }): void {
        this.noteAutoReturn(conversation);
    }

    /** Conversations last seen mid automatic handoff (they came back by themselves when this stops being true). */
    protected readonly seenAutoHandoff = new Set<string>();

    /**
     * Every view that draws a conversation asks {@link stateOf}, so this is where a return from an automatic handoff is
     * noticed: the conversation was in the middle of one and now lives on this computer again. A quiet toast says so.
     */
    protected noteAutoReturn(conversation: { readonly id: string; readonly handoff?: QaapCloudHandoffLeaseView; readonly remoteControl?: QaapRemoteControlMarkerView }): void {
        const handoff = conversation.handoff;
        this.noteDeviceOutcome(conversation);
        if (handoff?.auto) {
            this.seenAutoHandoff.add(conversation.id);
        } else if (this.seenAutoHandoff.delete(conversation.id) && (!handoff || handoff.state === 'local') && this.isAvailable()) {
            MobileSnackbar.show(nls.localize('qaap/handoff/auto/returned', 'Updated from Qaaq cloud'), { kind: 'success', duration: 4000 });
        }
    }

    /**
     * Quiet toasts for a move to a device, once each: on the desktop "Moved here from the cloud" (the conversation just
     * arrived); on the phone "Moved to <device>" or that the desktop did not take it in time.
     */
    protected noteDeviceOutcome(conversation: { readonly id: string; readonly handoff?: QaapCloudHandoffLeaseView; readonly remoteControl?: QaapRemoteControlMarkerView }): void {
        // On the computer: a follow-up the phone sent arrived. The marker keeps the last one, so each message toasts once.
        const lastMessageAt = conversation.remoteControl?.lastMessageAt;
        if (this.isDesktop() && lastMessageAt !== undefined && Date.now() - lastMessageAt < 2 * 60_000
            && this.markOutcomeSeen(`${conversation.id}:remote:${lastMessageAt}`)) {
            MobileSnackbar.show(nls.localize('qaap/handoff/remote/fromOtherDevice', 'Message from your other device'), { kind: 'success', duration: 5000 });
        }
        const handoff = conversation.handoff;
        if (!handoff) {
            return;
        }
        if (handoff.movedHereAt && this.isDesktop() && Date.now() - handoff.movedHereAt < 2 * 60_000 && this.markOutcomeSeen(`${conversation.id}:here:${handoff.movedHereAt}`)) {
            MobileSnackbar.show(nls.localize('qaap/handoff/device/movedHere', 'Moved here from the cloud'), { kind: 'success', duration: 4000 });
        }
        if (!this.isDesktop() && handoff.movedToDevice && Date.now() - handoff.movedToDevice.at < 2 * 60_000
            && this.markOutcomeSeen(`${conversation.id}:to:${handoff.movedToDevice.at}`)) {
            const name = this.devices.find(device => device.id === handoff.movedToDevice!.deviceId)?.deviceName;
            MobileSnackbar.show(name
                ? nls.localize('qaap/handoff/device/movedTo', 'Moved to {0}', name)
                : nls.localize('qaap/handoff/device/movedToComputer', 'Moved to your computer'), { kind: 'success', duration: 5000 });
        }
        if (!this.isDesktop() && handoff.deviceFailure && Date.now() - handoff.deviceFailure.at < 5 * 60_000
            && this.markOutcomeSeen(`${conversation.id}:failed:${handoff.deviceFailure.at}`)) {
            if (handoff.deviceFailure.reason === 'declined') {
                const name = this.devices.find(device => device.id === handoff.deviceFailure!.deviceId)?.deviceName;
                MobileSnackbar.show(name
                    ? nls.localize('qaap/handoff/device/declined', '{0} does not accept remote tasks', name)
                    : nls.localize('qaap/handoff/device/declinedComputer', 'Your computer does not accept remote tasks'), { kind: 'warning', duration: 10_000 });
            } else {
                MobileSnackbar.show(nls.localize('qaap/handoff/device/notTaken',
                    'Your computer did not take this task, so it stayed in the cloud. The turn that was running was stopped.'), { kind: 'warning', duration: 10_000 });
            }
        }
    }

    protected markOutcomeSeen(key: string): boolean {
        if (this.seenDeviceOutcomes.has(key)) {
            return false;
        }
        this.seenDeviceOutcomes.add(key);
        return true;
    }

    /** The opt-in for moving running tasks to the cloud when this computer sleeps (`doc/qaap-auto-cloud-handoff.md`). */
    async getAutoSettings(): Promise<QaapAutoHandoffSettings> {
        return this.autoSettingsRequest('GET');
    }

    async setAutoSettings(enabled: boolean): Promise<QaapAutoHandoffSettings> {
        return this.autoSettingsRequest('PUT', { enabled });
    }

    /** "Accept tasks from my other devices" on this computer (`doc/qaap-move-to-device-handoff.md`). */
    async setAcceptRemoteTasks(acceptRemoteTasks: boolean): Promise<QaapAutoHandoffSettings> {
        return this.autoSettingsRequest('PUT', { acceptRemoteTasks });
    }

    protected async autoSettingsRequest(method: 'GET' | 'PUT', body?: object): Promise<QaapAutoHandoffSettings> {
        let response: Response;
        try {
            response = await fetch(QAAP_LOCAL_AUTO_HANDOFF_SETTINGS_PATH, {
                method, credentials: 'include',
                ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
            });
        } catch (error) {
            throw new QaapCloudHandoffRequestError('local_backend_unreachable', error instanceof Error ? error.message : undefined, 0);
        }
        const payload = await response.json().catch(() => ({})) as { enabled?: unknown; acceptRemoteTasks?: unknown; error?: unknown; message?: unknown };
        if (!response.ok || typeof payload.enabled !== 'boolean') {
            throw new QaapCloudHandoffRequestError(typeof payload.error === 'string' ? payload.error : `http_${response.status}`,
                typeof payload.message === 'string' ? payload.message : undefined, response.status);
        }
        // Both switches come back: the screen must show what the desktop stored, not a default.
        return typeof payload.acceptRemoteTasks === 'boolean'
            ? { enabled: payload.enabled, acceptRemoteTasks: payload.acceptRemoteTasks }
            : { enabled: payload.enabled };
    }

    /** Opens Settings → Profile → Qaaq cloud account; set by the Work Hub that owns the settings sheet. */
    setLinkSettingsOpener(opener: (() => unknown) | undefined): void {
        this.linkSettingsOpener = opener;
    }

    /**
     * Puts text in the open conversation's composer (not sent); returns false when that conversation's composer is not on
     * screen. Set by the Work Hub that owns the composer.
     */
    setComposerPrefiller(prefiller: ((conversationId: string, text: string) => boolean) | undefined): void {
        this.composerPrefiller = prefiller;
    }

    /** Deep link to this conversation on qaaq.dev (or the Work Hub root when no id is passed). */
    cloudConversationUrl(conversationId?: string): string {
        return resolveQaapCloudOpenUrl(this.cloudUrl(), conversationId);
    }

    /** Opens the moved conversation (or the cloud's Work Hub) in the system browser. */
    openOnWeb(conversationId?: string): void {
        const url = this.cloudConversationUrl(conversationId);
        if (this.windowService) {
            this.windowService.openNewWindow(url, { external: true });
        } else {
            window.open(url, '_blank', 'noopener');
        }
    }

    /** Shows a QR code + copyable deep link to continue this conversation directly on a phone. */
    showContinueOnPhone(conversationId: string): void {
        const url = this.cloudConversationUrl(conversationId);
        void new QaapCloudHandoffPhoneDialog({
            url,
            onOpenBrowser: () => this.openOnWeb(conversationId),
            onCopyUrl: async () => {
                try {
                    await navigator.clipboard?.writeText(url);
                } catch {
                    // Clipboard may be unavailable in restricted contexts; URL remains selectable in the dialog.
                }
            },
        }).open();
    }

    // -----------------------------------------------------------------------------------------------------------
    // New task: "This Mac | Cloud"
    // -----------------------------------------------------------------------------------------------------------

    newTaskTarget(projectKey: string): QaapCloudHandoffNewTaskTarget {
        return this.isAvailable() ? this.newTaskTargets.get(normalizeProjectKey(projectKey)) ?? 'local' : 'local';
    }

    /** Picks where new tasks of a project run. Cloud needs a linked account: when missing, the link prompt shows instead. */
    async chooseNewTaskTarget(projectKey: string, target: QaapCloudHandoffNewTaskTarget): Promise<QaapCloudHandoffNewTaskTarget> {
        const key = normalizeProjectKey(projectKey);
        if (target === 'cloud') {
            await this.refreshStatus();
            if (!this.isAvailable()) {
                return 'local';
            }
            if (!this.isLinked()) {
                await this.promptLink();
                return this.newTaskTarget(key);
            }
        }
        this.newTaskTargets.set(key, target);
        this.onDidChangeEmitter.fire(undefined);
        return target;
    }

    // -----------------------------------------------------------------------------------------------------------
    // Flows
    // -----------------------------------------------------------------------------------------------------------

    /**
     * "Move to cloud": link first when needed, confirm with a dry-run preview (skipped for a remembered project), then
     * move (and start a cloud turn with `start`).
     *
     * Every call ends in something the user sees: the chip turns busy ("Preparing…") while the link check and the dry
     * run run, then the link prompt, the confirmation, or a message saying why the move cannot happen (with "Try
     * again" where retrying can help). It never rejects.
     */
    async moveToCloud(request: QaapCloudHandoffMoveRequest): Promise<QaapCloudHandoffMoveOutcome> {
        const { conversationId } = request;
        if (!this.isAvailable()) {
            this.notifyNotice(nls.localize('qaap/handoff/unavailable', 'Moving to Qaaq cloud is not available in this app right now.'));
            return 'unavailable';
        }
        if (this.inFlight.has(conversationId)) {
            // The banner and the sidebar row already show the spinner of the running transfer.
            return 'cancelled';
        }
        if (this.preparing.has(conversationId) || this.pushing.has(conversationId)) {
            // The chip shows "Preparing…"; another entry point (the sidebar menu) gets told why nothing new starts.
            this.notifyNotice(nls.localize('qaap/handoff/alreadyPreparing', 'Already preparing the move to Qaaq cloud…'));
            return 'cancelled';
        }
        const retry = (): void => { void this.moveToCloud(request); };
        const pushBranch = request.cwd ? (): void => { void this.pushBranchThenMove(request); } : undefined;
        this.setPreparing(conversationId, true);
        try {
            await this.withTimeout(this.refreshStatus(), this.statusCheckTimeoutMs, () => { this.statusCheckFailed = true; });
            if (!this.isAvailable()) {
                this.setPreparing(conversationId, false);
                if (this.statusCheckFailed) {
                    this.notifyFailure(new QaapCloudHandoffRequestError('status_unavailable', undefined, 0), { retry });
                } else {
                    this.notifyNotice(nls.localize('qaap/handoff/unavailable', 'Moving to Qaaq cloud is not available in this app right now.'));
                }
                return 'unavailable';
            }
            if (!this.isLinked()) {
                this.setPreparing(conversationId, false);
                await this.promptLink();
                return 'cancelled';
            }
            // Leaving files out is always confirmed (the dialog lists them), even for a remembered project.
            if (request.omitPaths?.length || !(await this.isProjectRemembered(request.projectKey))) {
                const preview = await this.post<QaapLocalHandoffPreview>(qaapLocalHandoffPreviewPath(conversationId),
                    request.omitPaths?.length ? { omitPaths: request.omitPaths } : {}, this.previewTimeoutMs);
                this.setPreparing(conversationId, false);
                const choice = await this.confirmMove(preview);
                if (!choice) {
                    return 'cancelled';
                }
                if (choice.remember) {
                    await this.rememberProject(request.projectKey);
                }
            }
        } catch (error) {
            this.setPreparing(conversationId, false);
            console.error('[qaap-cloud-handoff] preparing the move failed', error);
            if (!this.offerLargeFileChoices(request, error)) {
                this.notifyFailure(error, { retry, pushBranch });
            }
            return 'failed';
        }
        this.setPreparing(conversationId, false);
        this.setInFlight(conversationId, 'moving');
        // A new task for the cloud is not open yet (no banner): say what is happening until the move answers.
        const progress = !!request.start?.trim();
        if (progress) {
            this.notifyProgress(nls.localize('qaap/handoff/banner/moving', 'Moving to the cloud…'));
        }
        try {
            const start = request.start?.trim();
            await this.post<QaapLocalHandoffResult>(qaapLocalHandoffMovePath(conversationId), {
                ...(start ? { start: { message: start } } : {}),
                ...(request.omitPaths?.length ? { omitPaths: request.omitPaths } : {}),
            });
            this.setLastFailure(undefined);
            this.notifyMoved(conversationId);
            return 'moved';
        } catch (error) {
            if (progress) {
                this.endProgress();
            }
            console.error('[qaap-cloud-handoff] move to cloud failed', error);
            if (!this.offerLargeFileChoices(request, error)) {
                this.notifyFailure(error);
            }
            return 'failed';
        } finally {
            this.setInFlight(conversationId, undefined);
        }
    }

    /**
     * "Push branch" from a failed move whose branch GitHub does not have yet (`no_remote_base`): pushes the conversation's
     * current branch with upstream set, through the same push as "Commit & Push" (local git credentials on the desktop;
     * never forced, nothing committed: uncommitted changes travel with the move's working-tree snapshot anyway), then
     * resumes the move (dry run → confirmation) without another click. A failed push says why and what to do next.
     */
    async pushBranchThenMove(request: QaapCloudHandoffMoveRequest): Promise<QaapCloudHandoffMoveOutcome> {
        const { conversationId, cwd } = request;
        if (!cwd) {
            return 'unavailable';
        }
        if (this.pushing.has(conversationId) || this.preparing.has(conversationId) || this.inFlight.has(conversationId)) {
            this.notifyNotice(nls.localize('qaap/handoff/push/already', 'Already pushing the branch…'));
            return 'cancelled';
        }
        this.pushing.add(conversationId);
        this.setPreparing(conversationId, true);
        this.notifyProgress(nls.localize('qaap/handoff/push/running', 'Pushing branch…'));
        let branch: string | undefined;
        try {
            branch = await this.pushBranch(cwd);
        } catch (error) {
            console.error('[qaap-cloud-handoff] pushing the branch for the move failed', error);
            this.pushing.delete(conversationId);
            this.setPreparing(conversationId, false);
            const code = error instanceof QaapCloudHandoffPushError ? error.code : 'failed';
            const retryable = code === 'auth' || code === 'failed';
            this.notifyPushFailure(describeQaapCloudHandoffPushFailure(code, error instanceof Error ? error.message : String(error)),
                retryable ? () => { void this.pushBranchThenMove(request); } : undefined);
            return 'failed';
        }
        this.pushing.delete(conversationId);
        this.setPreparing(conversationId, false);
        this.notifyProgress(branch
            ? nls.localize('qaap/handoff/push/doneNamed', 'Pushed {0}. Preparing the move…', branch)
            : nls.localize('qaap/handoff/push/done', 'Branch pushed. Preparing the move…'));
        return this.moveToCloud(request);
    }

    /**
     * A move refused for oversized files in the unpushed commits: the files with their sizes, then "Move without these
     * files" (the move resumes, leaving exactly those paths out) or "Ask the agent to remove them" (a ready prompt in the
     * composer, not sent). Returns false for any other failure. Never "Try again": it cannot succeed unchanged.
     */
    protected offerLargeFileChoices(request: QaapCloudHandoffMoveRequest, error: unknown): boolean {
        // A new task created for the cloud is removed again when its move fails (its draft returns to the composer):
        // nothing is left to move without the files, so it only gets the message with the sizes.
        if (request.start || !(error instanceof QaapCloudHandoffRequestError) || !isQaapCloudHandoffLargeFilesFailure(error) || !error.files) {
            return false;
        }
        const files = error.files;
        const limitBytes = error.limitBytes ?? 5 * 1024 * 1024;
        const canAskAgent = !!this.composerPrefiller;
        void this.chooseLargeFilesAction(files, limitBytes, canAskAgent).then(choice => {
            if (choice === 'move-without') {
                const omitPaths = [...new Set([...(request.omitPaths ?? []), ...files.map(file => file.path)])];
                return this.moveToCloud({ ...request, omitPaths });
            }
            if (choice === 'ask-agent') {
                const prompt = buildQaapCloudHandoffRemoveLargeFilesPrompt(files, limitBytes);
                if (!this.composerPrefiller?.(request.conversationId, prompt)) {
                    this.notifyNotice(nls.localize('qaap/handoff/largeFiles/openConversation',
                        'Open the conversation to ask the agent to remove the large files.'));
                }
            }
            return undefined;
        }).catch(failure => console.error('[qaap-cloud-handoff] large files choice failed', failure));
        return true;
    }

    /** "Bring back": when a cloud turn is running, offers to stop it ("Bring back now"). */
    async bringBack(conversationId: string): Promise<QaapCloudHandoffBringBackOutcome> {
        if (!this.isAvailable()) {
            return 'unavailable';
        }
        if (this.inFlight.has(conversationId)) {
            return 'cancelled';
        }
        let force = false;
        for (;;) {
            this.setInFlight(conversationId, 'returning');
            try {
                const result = await this.post<QaapLocalHandoffResult>(qaapLocalHandoffBringBackPath(conversationId), { force });
                this.setInFlight(conversationId, undefined);
                this.setLastFailure(undefined);
                this.notifySuccess(result.ok && result.applied === 'conflict'
                    ? nls.localize('qaap/handoff/broughtBackConflict',
                        'Back on this computer. Your local copy changed meanwhile, so the cloud work is in a separate worktree to review.')
                    : nls.localize('qaap/handoff/broughtBack', 'Back on this computer'));
                return 'returned';
            } catch (error) {
                this.setInFlight(conversationId, undefined);
                if (!force && error instanceof QaapCloudHandoffRequestError && error.code === 'busy' && error.status === 409) {
                    if (await this.confirmForceBringBack()) {
                        force = true;
                        continue;
                    }
                    return 'cancelled';
                }
                this.notifyFailure(error);
                return 'failed';
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // Seams (dialogs, notifications, HTTP): overridable, replaced in specs.
    // -----------------------------------------------------------------------------------------------------------

    /** "Link this computer first" with a "Link to qaaq.dev" button that opens Settings → Profile. */
    protected async promptLink(): Promise<void> {
        const link = await new QaapCloudHandoffChoiceDialog({
            title: nls.localize('qaap/handoff/linkFirst/title', 'Link this computer to qaaq.dev'),
            message: nls.localize('qaap/handoff/linkFirst/message',
                'To move conversations to Qaaq cloud, link this desktop app to your qaaq.dev account first. It takes one approval in your browser.'),
            confirmLabel: nls.localize('qaap/handoff/link', 'Link to qaaq.dev'),
        }).open();
        if (link) {
            if (this.linkSettingsOpener) {
                this.linkSettingsOpener();
            } else {
                // No Work Hub settings sheet to open (never a silent "Link" button): say where the link lives.
                this.notifyNotice(nls.localize('qaap/handoff/error/notLinked',
                    'Link this computer to your qaaq.dev account first (Settings → Profile → Qaaq cloud account).'));
            }
        }
    }

    protected chooseLargeFilesAction(files: ReadonlyArray<{ readonly path: string; readonly bytes: number }>, limitBytes: number,
        canAskAgent: boolean): Promise<QaapCloudHandoffLargeFilesChoice | undefined> {
        return new QaapCloudHandoffLargeFilesDialog(files, limitBytes, canAskAgent).open();
    }

    protected confirmMove(preview: QaapLocalHandoffPreview): Promise<QaapCloudHandoffMoveChoice | undefined> {
        return new QaapCloudHandoffMoveDialog(preview).open();
    }

    protected async confirmForceBringBack(): Promise<boolean> {
        return await new QaapCloudHandoffChoiceDialog({
            title: nls.localize('qaap/handoff/force/title', 'A turn is running in the cloud'),
            message: nls.localize('qaap/handoff/force/message',
                'Bringing the conversation back now stops the running cloud turn. What it did so far comes back with it.'),
            confirmLabel: nls.localize('qaap/handoff/force/confirm', 'Bring back now (stops the cloud turn)'),
        }).open() === true;
    }

    /** A progress toast that stays until the next notification (or {@link endProgress}). */
    protected notifyProgress(message: string): void {
        MobileSnackbar.show(message, { kind: 'loading', duration: 0 });
    }

    protected endProgress(): void {
        MobileSnackbar.dismiss();
    }

    /** "Moved to Qaaq cloud" with "Open in cloud" (this conversation on the cloud web app, in the system browser). */
    protected notifyMoved(conversationId: string): void {
        MobileSnackbar.show(nls.localize('qaap/handoff/moved', 'Moved to Qaaq cloud'), {
            kind: 'success',
            duration: 8000,
            actionLabel: nls.localize('qaap/handoff/banner/openInCloud', 'Open in cloud'),
            onAction: () => this.openOnWeb(conversationId),
        });
    }

    protected notifySuccess(message: string): void {
        MobileSnackbar.show(message, { kind: 'success', duration: 2400 });
    }

    /** A neutral explanation (nothing failed, the move just cannot happen now). */
    protected notifyNotice(message: string): void {
        MobileSnackbar.show(message, { kind: 'warning', duration: 6000 });
    }

    /**
     * A refused or failed request, in the Work Hub's own toast (lifted above the composer, where the click happened).
     * The toast offers what can fix it ({@link resolveQaapCloudHandoffFailureAction}): "Push branch" for a branch
     * GitHub does not have yet, "Try again" for a transient failure, nothing when the user must change something first.
     */
    protected notifyFailure(error: unknown, actions: { readonly retry?: () => void; readonly pushBranch?: () => void } = {}): void {
        const failure: QaapCloudHandoffFailure = error instanceof QaapCloudHandoffRequestError
            ? error
            : { code: 'unexpected', message: error instanceof Error ? error.message : String(error) };
        const text = describeQaapCloudHandoffFailure(failure);
        // A failed link check is the "cloud not responding" notice; every other failure is the last transfer's.
        if (failure.code !== 'status_unavailable') {
            this.setLastFailure({ message: text });
        }
        const offered = resolveQaapCloudHandoffFailureAction(failure.code);
        const action = offered === 'push-branch' && actions.pushBranch
            ? { actionLabel: nls.localize('qaap/handoff/push/action', 'Push branch'), onAction: actions.pushBranch }
            : offered === 'retry' && actions.retry
                ? { actionLabel: nls.localize('qaap/handoff/tryAgain', 'Try again'), onAction: actions.retry }
                : undefined;
        MobileSnackbar.show(text, { kind: 'warning', duration: action ? 10_000 : 8000, ...(action ?? {}) });
    }

    /** A failed "Push branch", with "Try again" when retrying can help (credentials fixed, network back). */
    protected notifyPushFailure(message: string, retry: (() => void) | undefined): void {
        MobileSnackbar.show(message, {
            kind: 'warning',
            duration: retry ? 10_000 : 8000,
            ...(retry ? { actionLabel: nls.localize('qaap/handoff/tryAgain', 'Try again'), onAction: retry } : {}),
        });
    }

    /**
     * Pushes the current branch of `cwd` through the git-review push route (the same push as "Commit & Push"); resolves
     * with the branch name, or throws a {@link QaapCloudHandoffPushError}.
     */
    protected async pushBranch(cwd: string): Promise<string | undefined> {
        let response: Response;
        try {
            response = await fetch(QAAP_GIT_PUSH_BRANCH_API_PATH, {
                method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root: cwd }),
            });
        } catch (error) {
            throw new QaapCloudHandoffPushError('failed', error instanceof Error ? error.message : undefined);
        }
        let payload: Record<string, unknown> = {};
        try {
            payload = await response.json() as Record<string, unknown>;
        } catch {
            payload = {};
        }
        if (!response.ok || payload.ok !== true) {
            throw new QaapCloudHandoffPushError(typeof payload.code === 'string' ? payload.code : 'failed',
                typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`);
        }
        return typeof payload.branch === 'string' ? payload.branch : undefined;
    }

    /** Resolves like `promise`, or calls `onTimeout` and rejects with `status_unavailable` after `ms`. */
    protected withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                onTimeout();
                reject(new QaapCloudHandoffRequestError('status_unavailable', undefined, 0));
            }, ms);
            promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
        });
    }

    /** Same-origin JSON POST to the desktop backend (the Electron security cookie goes with it). */
    protected async post<T>(path: string, body: object, timeoutMs?: number): Promise<T> {
        let response: Response;
        const controller = timeoutMs ? new AbortController() : undefined;
        const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
        try {
            response = await fetch(path, {
                method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
                ...(controller ? { signal: controller.signal } : {}),
            });
        } catch (error) {
            clearTimeout(timer);
            if (controller?.signal.aborted) {
                throw new QaapCloudHandoffRequestError('preview_timeout', undefined, 0);
            }
            throw new QaapCloudHandoffRequestError('local_backend_unreachable', error instanceof Error ? error.message : undefined, 0);
        }
        let payload: Record<string, unknown> = {};
        try {
            payload = await response.json() as Record<string, unknown>;
        } catch {
            if (controller?.signal.aborted) {
                throw new QaapCloudHandoffRequestError('preview_timeout', undefined, 0);
            }
            payload = {};
        } finally {
            clearTimeout(timer);
        }
        if (!response.ok || payload.ok === false) {
            const paths = Array.isArray(payload.paths) ? payload.paths.filter((item): item is string => typeof item === 'string') : undefined;
            const files = Array.isArray(payload.files)
                ? payload.files.filter((item): item is { path: string; bytes: number } => !!item && typeof item === 'object'
                    && typeof (item as { path?: unknown }).path === 'string' && typeof (item as { bytes?: unknown }).bytes === 'number')
                    .map(item => ({ path: item.path, bytes: item.bytes }))
                : undefined;
            const limitBytes = typeof payload.limitBytes === 'number' && payload.limitBytes > 0 ? payload.limitBytes : undefined;
            throw new QaapCloudHandoffRequestError(typeof payload.error === 'string' ? payload.error : `http_${response.status}`,
                typeof payload.message === 'string' ? payload.message : undefined, response.status, paths, files, limitBytes);
        }
        return payload as T;
    }

    protected setPreparing(conversationId: string, preparing: boolean): void {
        if (preparing === this.preparing.has(conversationId)) {
            return;
        }
        if (preparing) {
            this.preparing.add(conversationId);
        } else {
            this.preparing.delete(conversationId);
        }
        this.onDidChangeEmitter.fire(conversationId);
    }

    protected setInFlight(conversationId: string, phase: 'moving' | 'returning' | undefined): void {
        if (phase) {
            this.inFlight.set(conversationId, phase);
        } else {
            this.inFlight.delete(conversationId);
        }
        this.onDidChangeEmitter.fire(conversationId);
    }

    // -----------------------------------------------------------------------------------------------------------
    // "Remember for this project"
    // -----------------------------------------------------------------------------------------------------------

    async isProjectRemembered(projectKey: string): Promise<boolean> {
        return (await this.loadRememberedProjects()).has(normalizeProjectKey(projectKey));
    }

    protected async rememberProject(projectKey: string): Promise<void> {
        const projects = await this.loadRememberedProjects();
        projects.add(normalizeProjectKey(projectKey));
        await this.storage?.setData(REMEMBERED_PROJECTS_KEY, [...projects]);
    }

    protected loadRememberedProjects(): Promise<Set<string>> {
        if (!this.rememberedProjects) {
            this.rememberedProjects = (async () => {
                let stored: unknown;
                try {
                    stored = await this.storage?.getData<string[]>(REMEMBERED_PROJECTS_KEY, []);
                } catch {
                    stored = [];
                }
                return new Set((Array.isArray(stored) ? stored : []).filter((key): key is string => typeof key === 'string'));
            })();
        }
        return this.rememberedProjects;
    }
}
