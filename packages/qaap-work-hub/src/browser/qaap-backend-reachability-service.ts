// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { environment } from '@theia/core/lib/common';
import { ConnectionStatus, ConnectionStatusService } from '@theia/core/lib/browser/connection-status-service';

/**
 * - `online`: the backend answers (or the connection is up).
 * - `restarting`: the browser has network, but the backend is starting/stopping or a proxy holds requests (deploy).
 * - `network-offline`: the client itself cannot reach the server (or the desktop app, which has no deploy proxy).
 */
export type QaapBackendReachability = 'online' | 'restarting' | 'network-offline';

/**
 * Tells a backend restart apart from a lost network after the websocket drops. A restart answers
 * `GET /qaap/api/health?probe=ready` with 5xx, or (Caddy holding the request during a deploy) not at all
 * within the probe timeout. A network failure makes `fetch` throw a `TypeError` immediately.
 */
@injectable()
export class QaapBackendReachabilityService {

    static readonly READY_PROBE_URL = '/qaap/api/health?probe=ready';
    static readonly SETTLE_DELAY_MS = 1500;
    static readonly PROBE_TIMEOUT_MS = 4000;
    static readonly POLL_INTERVAL_MS = 5000;

    @inject(ConnectionStatusService)
    protected readonly connectionStatusService: ConnectionStatusService;

    protected current: QaapBackendReachability = 'online';
    protected cycleTimer: unknown;
    protected cycleGeneration = 0;
    protected consecutiveReadyProbes = 0;
    protected readonly onDidChangeEmitter = new Emitter<QaapBackendReachability>();
    readonly onDidChange: Event<QaapBackendReachability> = this.onDidChangeEmitter.event;

    get state(): QaapBackendReachability {
        return this.current;
    }

    @postConstruct()
    protected init(): void {
        this.connectionStatusService.onStatusChange(status => this.handleConnectionStatus(status));
        if (this.connectionStatusService.currentStatus === ConnectionStatus.OFFLINE) {
            this.handleConnectionStatus(ConnectionStatus.OFFLINE);
        }
    }

    /** Resolves `true` as soon as the state is `online`, or `false` after `timeoutMs`. */
    whenOnline(timeoutMs: number): Promise<boolean> {
        if (this.current === 'online') {
            return Promise.resolve(true);
        }
        return new Promise<boolean>(resolve => {
            const listener = this.onDidChange(state => {
                if (state === 'online') {
                    finish(true);
                }
            });
            const timer = this.setTimer(() => finish(false), timeoutMs);
            const finish = (result: boolean): void => {
                listener.dispose();
                this.clearTimer(timer);
                resolve(result);
            };
        });
    }

    protected handleConnectionStatus(status: ConnectionStatus): void {
        if (status === ConnectionStatus.OFFLINE) {
            if (this.cycleTimer === undefined) {
                this.scheduleCycle(QaapBackendReachabilityService.SETTLE_DELAY_MS);
            }
            return;
        }
        this.cycleGeneration++;
        this.consecutiveReadyProbes = 0;
        this.clearTimer(this.cycleTimer);
        this.cycleTimer = undefined;
        this.setState('online');
    }

    protected scheduleCycle(delayMs: number): void {
        const generation = this.cycleGeneration;
        this.cycleTimer = this.setTimer(() => {
            this.cycleTimer = undefined;
            this.runCycle(generation).catch(() => undefined);
        }, delayMs);
    }

    protected async runCycle(generation: number): Promise<void> {
        const result = await this.classify();
        if (generation !== this.cycleGeneration) {
            return; // went back online (or restarted a cycle) while probing
        }
        this.setState(this.applyReadyGrace(result));
        // Always re-arm: only the real ONLINE connection event (handleConnectionStatus) ends the loop.
        this.scheduleCycle(QaapBackendReachabilityService.POLL_INTERVAL_MS);
    }

    /**
     * A ready answer while the connection is still OFFLINE is not proof of recovery: with per-tenant
     * backends the health endpoint is served by the control plane, which stays up while the tenant
     * backend (the one the socket talks to) restarts. The first such answer is a brief socket
     * reconnect and stays silent (no banner flash); one that repeats means the backend we need is down.
     */
    protected applyReadyGrace(result: QaapBackendReachability): QaapBackendReachability {
        if (result !== 'online') {
            this.consecutiveReadyProbes = 0;
            return result;
        }
        this.consecutiveReadyProbes++;
        if (this.current === 'restarting' || this.consecutiveReadyProbes >= 2) {
            return 'restarting';
        }
        return this.current;
    }

    protected async classify(): Promise<QaapBackendReachability> {
        if (this.isElectron() || this.isNavigatorOffline()) {
            return 'network-offline';
        }
        return this.probe();
    }

    /** Probes the readiness endpoint. Overridable for specs. */
    protected async probe(): Promise<QaapBackendReachability> {
        const controller = new AbortController();
        const timer = this.setTimer(() => controller.abort(), QaapBackendReachabilityService.PROBE_TIMEOUT_MS);
        try {
            const response = await this.fetchReadiness(QaapBackendReachabilityService.READY_PROBE_URL, { cache: 'no-store', signal: controller.signal });
            // 2xx/3xx/4xx: the server itself answered, so this is not a restart. Only 5xx (starting/stopping, bad gateway) is.
            return response.status >= 500 ? 'restarting' : 'online';
        } catch {
            // Our own timeout means the proxy is holding the request (deploy); any other failure is a network error.
            return controller.signal.aborted ? 'restarting' : 'network-offline';
        } finally {
            this.clearTimer(timer);
        }
    }

    protected setState(state: QaapBackendReachability): void {
        if (state !== this.current) {
            this.current = state;
            this.onDidChangeEmitter.fire(state);
        }
    }

    protected fetchReadiness(url: string, init: RequestInit): Promise<Pick<Response, 'status'>> {
        return fetch(url, init);
    }

    protected isElectron(): boolean {
        return environment.electron.is();
    }

    protected isNavigatorOffline(): boolean {
        return typeof navigator !== 'undefined' && navigator.onLine === false;
    }

    protected setTimer(handler: () => void, delayMs: number): unknown {
        return window.setTimeout(handler, delayMs);
    }

    protected clearTimer(handle: unknown): void {
        if (handle !== undefined) {
            window.clearTimeout(handle as number);
        }
    }
}
