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
    QAAP_HANDOFF_DEVICE_POLL_MAX_WAIT_SECONDS,
    QAAP_HANDOFF_DEVICE_REQUESTS_PATH,
    type QaapCloudHandoffPowerEvent,
    type QaapHandoffDeviceRequest,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import {
    isQaapRemoteCommand,
    type QaapRemoteWatch,
} from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
import { QaapHandoffError } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
import { QaapCloudHandoffTransport } from './qaap-cloud-handoff-transport';
import { QaapDeviceHandoffService } from './qaap-device-handoff-service';
import { QaapRemoteControlService } from './qaap-remote-control-service';
import { QaapRemoteLivePublisher } from './qaap-remote-live-publisher';

const NOT_LINKED_RETRY_MS = 60_000;
const BACKOFF_MS: readonly number[] = [5_000, 10_000, 20_000, 40_000, 60_000];

/**
 * The desktop's presence and its mailbox (`doc/qaap-move-to-device-handoff.md`): while the app runs and is linked, it keeps
 * a long poll open to the cloud through the main process (the link token stays there). Each poll tells the cloud this
 * computer is online (the phone then offers "Move to <this computer>") and carries back the conversations the user asked to
 * move here, which {@link QaapDeviceHandoffService} takes in the background so the next poll is never held up.
 * Desktop runtime only, behind `QAAP_CLOUD_HANDOFF`.
 */
@injectable()
export class QaapDeviceRequestPoller implements BackendApplicationContribution {

    @inject(QaapCloudHandoffTransport)
    protected readonly transport: QaapCloudHandoffTransport;

    @inject(QaapDeviceHandoffService)
    protected readonly device: QaapDeviceHandoffService;

    @inject(QaapRemoteControlService)
    protected readonly control: QaapRemoteControlService;

    @inject(QaapRemoteLivePublisher)
    protected readonly publisher: QaapRemoteLivePublisher;

    protected running = false;
    /** The cloud answered `remote=1` on the last poll: it takes remote commands and live pushes. */
    protected remoteSupported = false;
    protected paused = false;
    protected failures = 0;
    protected wake: (() => void) | undefined;
    protected unsubscribe: (() => void) | undefined;
    protected lastLogged: string | undefined;

    protected isServed(env: NodeJS.ProcessEnv = process.env): boolean {
        return isQaapCloudHandoffEnabled(env) && isQaapDesktopRuntime(env) && !isQaapTenantBackendMode(env);
    }

    protected log(message: string): void {
        console.info(`[qaap-device-handoff] ${message}`);
    }

    /** Logs a state once until it changes (an offline desktop would otherwise log at every retry). */
    protected logOnChange(message: string): void {
        if (this.lastLogged !== message) {
            this.lastLogged = message;
            this.log(message);
        }
    }

    onStart(): void {
        if (!this.isServed()) {
            return;
        }
        this.start();
    }

    onStop(): void {
        this.stop();
    }

    start(): void {
        if (this.running) {
            return;
        }
        this.running = true;
        this.unsubscribe = this.transport.onPower?.(event => this.onPower(event));
        this.log('presence poller started');
        // Copies of an arrival nobody confirmed (a crash) are settled with the cloud before anything new is taken.
        void this.device.discardStaleArrivals().catch(() => undefined);
        void this.loop();
    }

    stop(): void {
        this.running = false;
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        this.wake?.();
    }

    /** No polling while the computer sleeps (the cloud then sees it offline after a minute); polling resumes on wake. */
    onPower(event: QaapCloudHandoffPowerEvent): void {
        if (event === 'suspend') {
            this.paused = true;
            this.log('paused: the computer is going to sleep');
        } else if (this.paused) {
            this.paused = false;
            this.failures = 0;
            this.log('resumed: the computer woke up');
            this.wake?.();
        }
    }

    protected sleep(ms: number): Promise<void> {
        return new Promise(resolve => {
            const timer = setTimeout(done, ms);
            timer.unref?.();
            const self = this;
            function done(): void {
                clearTimeout(timer);
                if (self.wake === done) {
                    self.wake = undefined;
                }
                resolve();
            }
            this.wake = done;
        });
    }

    protected async loop(): Promise<void> {
        while (this.running) {
            if (this.paused) {
                await this.sleep(1_000);
                continue;
            }
            try {
                const first = this.transport.status ? await this.transport.status() : undefined;
                if (first && !first.linked) {
                    if (first.unknown) {
                        this.logOnChange('waiting: the link could not be read; macOS may be asking for keychain permission');
                    } else {
                        this.logOnChange('not polling: this computer is not linked to the configured Qaaq cloud');
                    }
                    // Asked twice, and only two definite "not linked" answers unlink: a main process that is slow to answer, or a
                    // link token that cannot be read yet, keeps the markers of the conversations handed to the phone.
                    const second = await this.transport.status!();
                    if (!first.unknown && !second.linked && !second.unknown) {
                        this.publisher.noteUnlinked();
                    }
                    await this.sleep(NOT_LINKED_RETRY_MS);
                    continue;
                }
                await this.pollOnce();
                this.failures = 0;
            } catch (error) {
                this.failures++;
                const code = error instanceof QaapHandoffError ? error.code : 'error';
                this.logOnChange(`poll failed (${code}); retrying`);
                await this.sleep(BACKOFF_MS[Math.min(this.failures - 1, BACKOFF_MS.length - 1)]);
            }
        }
    }

    /** Whether the cloud answered `remote=1` on the last poll. */
    cloudSupportsRemote(): boolean {
        return this.remoteSupported;
    }

    /**
     * One long poll. Returns the requests it brought; they are taken in the background. A refusal (not linked, rate limit) or a
     * dropped connection throws, and the loop backs off. The remote part (commands, watches) is handed on in the background too, so
     * the next poll is never held up.
     */
    async pollOnce(): Promise<readonly QaapHandoffDeviceRequest[]> {
        const pollStartedAt = Date.now();
        const response = await this.transport.send({
            method: 'GET', path: `${QAAP_HANDOFF_DEVICE_REQUESTS_PATH}?wait=${QAAP_HANDOFF_DEVICE_POLL_MAX_WAIT_SECONDS}&remote=1`,
            timeoutMs: (QAAP_HANDOFF_DEVICE_POLL_MAX_WAIT_SECONDS + 15) * 1000,
        });
        if (response.status === 401) {
            this.publisher.noteUnlinked();
            throw new QaapHandoffError('not_linked', 'Not linked.');
        }
        if (response.status !== 200) {
            throw new QaapHandoffError('cloud_unreachable', `Qaaq cloud answered ${response.status}.`);
        }
        this.logOnChange('online: polling the cloud for conversations to take');
        let requests: QaapHandoffDeviceRequest[] = [];
        let parsed: { requests?: unknown; remote?: unknown; commands?: unknown; watch?: unknown } = {};
        try {
            parsed = JSON.parse(response.body.toString('utf8')) as typeof parsed;
            requests = Array.isArray(parsed.requests) ? parsed.requests.filter(isDeviceRequest).map(withFirstTurnFlag) : [];
        } catch {
            requests = [];
        }
        this.handleRemote(parsed, pollStartedAt);
        if (requests.length > 0) {
            this.log(`received ${requests.length} request(s): ${requests.map(request => `${request.conversationId}(${request.kind})`).join(', ')}`);
            void this.device.handleRequests(requests).catch(error => this.log(`could not take the requests: ${error instanceof Error ? error.message : String(error)}`));
        }
        return requests;
    }

    /**
     * The remote part of an answer. Only with `remote: 1` does the cloud send commands and watches; an older cloud has neither, and
     * the publisher then stays silent. Every command is still checked by the control service before it runs.
     */
    protected handleRemote(parsed: { remote?: unknown; commands?: unknown; watch?: unknown }, pollStartedAt: number): void {
        this.remoteSupported = parsed.remote === 1;
        const watches = this.remoteSupported && Array.isArray(parsed.watch) ? parsed.watch.filter(isWatch) : [];
        this.publisher.noteCloudAnswer(this.remoteSupported, watches);
        if (!this.remoteSupported || !Array.isArray(parsed.commands)) {
            return;
        }
        const commands = parsed.commands.filter(isQaapRemoteCommand);
        if (commands.length > 0) {
            this.control.handleCommands(commands, pollStartedAt);
        }
    }
}

function isWatch(value: unknown): value is QaapRemoteWatch {
    const watch = value as Partial<QaapRemoteWatch> | undefined;
    return !!watch && typeof watch.conversationId === 'string' && Number.isSafeInteger(watch.epoch)
        && typeof watch.ttlMs === 'number' && Number.isFinite(watch.ttlMs) && watch.ttlMs > 0;
}

/** Keeps `firstTurn` as a boolean (an answer from an older cloud has no such field: an ordinary request). */
function withFirstTurnFlag(request: QaapHandoffDeviceRequest): QaapHandoffDeviceRequest {
    return { ...request, firstTurn: request.firstTurn === true };
}

function isDeviceRequest(value: unknown): value is QaapHandoffDeviceRequest {
    const request = value as Partial<QaapHandoffDeviceRequest> | undefined;
    return !!request && typeof request.requestId === 'string' && typeof request.conversationId === 'string'
        && typeof request.rootConversationId === 'string' && (request.kind === 'pull' || request.kind === 'return')
        && typeof request.continuation === 'boolean' && typeof request.requestedAt === 'number';
}
