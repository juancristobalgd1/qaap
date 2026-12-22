// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { ChildProcess } from 'child_process';
import { inject, injectable } from '@theia/core/shared/inversify';
import {
    isQaapCloudHandoffBridgeMessage,
    QAAP_CLOUD_HANDOFF_IN_PROCESS_BRIDGE,
    qaapCloudHandoffInProcessControl,
    type QaapCloudHandoffBridgeMessage,
    type QaapCloudHandoffBridgeRequest,
    type QaapCloudHandoffBridgeResponse,
    type QaapCloudHandoffPowerEvent,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapCloudLinkMainService } from './qaap-cloud-link-main-service';

/**
 * Lets the desktop backend ask this (Electron main) process to send a handoff transfer request with the link token
 * (`doc/qaap-cloud-handoff.md`, step 3). The backend is forked with an IPC channel: it sends
 * `{ qaapCloudHandoff: 'request', id, request }` and gets `{ qaapCloudHandoff: 'response', id, response }` back. With
 * `--no-cluster` (backend in this process) the same service is reached through a global function. Only the backend
 * process can reach either; page JavaScript cannot, and the token is never part of a message.
 *
 * For the automatic handoff (`doc/qaap-auto-cloud-handoff.md`) the same channel also carries the main → backend power
 * notifications, a cheap `status` question (linked or not, from the token vault) and the backend's `busy` / idle report.
 */
@injectable()
export class QaapCloudHandoffMainBridge {

    @inject(QaapCloudLinkMainService)
    protected readonly link: QaapCloudLinkMainService;

    protected child: Pick<ChildProcess, 'on' | 'send' | 'connected'> | undefined;
    protected readonly busyListeners = new Set<(busy: boolean) => void>();
    protected readonly agentTurnsListeners = new Set<(running: number) => void>();
    protected agentTurns = 0;

    /** Answers the forked backend's transfer requests. Other messages on the channel are ignored. */
    attachToBackendProcess(child: Pick<ChildProcess, 'on' | 'send' | 'connected'>): void {
        this.child = child;
        console.info('[qaap-power] backend child attached to the handoff bridge');
        child.on('message', (message: unknown) => {
            if (!isQaapCloudHandoffBridgeMessage(message)) {
                return;
            }
            if (message.qaapCloudHandoff === 'request' && message.request) {
                this.handle(message.request).then(response => {
                    this.reply(child, { qaapCloudHandoff: 'response', id: message.id, response });
                }).catch(() => undefined);
            } else if (message.qaapCloudHandoff === 'status') {
                const status = this.link.linkStatus();
                console.info(`[qaap-power] status asked by the backend: linked=${status.linked}${status.unknown ? ' (unknown)' : ''}`);
                this.reply(child, { qaapCloudHandoff: 'status-response', id: message.id, status });
            } else if (message.qaapCloudHandoff === 'busy') {
                this.reportBusy(message.busy === true);
            } else if (message.qaapCloudHandoff === 'agent-turns') {
                this.reportAgentTurns(message.running);
            }
        });
        // A backend that went away runs no turns any more (a crash must not keep the Mac awake or block an update).
        child.on('exit', () => this.reportAgentTurns(0));
        this.hideBridgeMessagesFromLaterListeners(child);
    }

    /**
     * Upstream resolves the backend port from the FIRST `message` the forked backend sends (`address.port`). The handoff
     * channel shares that IPC pipe, and the backend may ask `status` before it announces its address: that message would
     * be taken for the address (port `undefined`, "invalid Domain attribute" on the token cookie, app quits). Listeners
     * registered after this one therefore never see bridge messages.
     */
    protected hideBridgeMessagesFromLaterListeners(child: Pick<ChildProcess, 'on'>): void {
        type Listener = (...args: unknown[]) => void;
        type Registrar = (event: string, listener: Listener) => unknown;
        const target = child as unknown as Record<string, Registrar | undefined>;
        const wrappers = new WeakMap<Listener, Listener>();
        const wrap = (listener: Listener): Listener => {
            let wrapper = wrappers.get(listener);
            if (!wrapper) {
                wrapper = (message: unknown, ...rest: unknown[]) => {
                    if (!isQaapCloudHandoffBridgeMessage(message)) {
                        listener(message, ...rest);
                    }
                };
                wrappers.set(listener, wrapper);
            }
            return wrapper;
        };
        for (const name of ['on', 'addListener', 'once', 'prependListener', 'prependOnceListener', 'off', 'removeListener']) {
            const original = target[name];
            if (typeof original !== 'function') {
                continue;
            }
            target[name] = (event: string, listener: Listener): unknown => {
                const result = original.call(child, event, event === 'message' && typeof listener === 'function' ? wrap(listener) : listener);
                return result === undefined ? result : child;
            };
        }
    }

    protected reply(child: Pick<ChildProcess, 'send' | 'connected'>, message: QaapCloudHandoffBridgeMessage): void {
        try {
            if (child.connected) {
                child.send(message);
            }
        } catch {
            // The backend went away.
        }
    }

    /** The in-process route for a backend started with `--no-cluster`. */
    installInProcess(target: Record<string, unknown> = globalThis as unknown as Record<string, unknown>): void {
        target[QAAP_CLOUD_HANDOFF_IN_PROCESS_BRIDGE] = (request: QaapCloudHandoffBridgeRequest) => this.handle(request);
        const control = qaapCloudHandoffInProcessControl(target);
        control.status = () => this.link.linkStatus();
        control.setBusy = busy => this.reportBusy(busy);
        control.setAgentTurns = running => this.reportAgentTurns(running);
    }

    /**
     * Forwards a power event to the backend: over the retained child's channel, and to the in-process listeners (a
     * backend running in this process under `--no-cluster`; nobody listens there when the backend is forked).
     */
    sendPower(event: QaapCloudHandoffPowerEvent, target: Record<string, unknown> = globalThis as unknown as Record<string, unknown>): void {
        const listeners = [...qaapCloudHandoffInProcessControl(target).powerListeners];
        console.info(`[qaap-power] forwarding ${event}: backend child=${this.child ? (this.child.connected ? 'connected' : 'disconnected') : 'none'}, in-process listeners=${listeners.length}`);
        if (this.child) {
            this.reply(this.child, { qaapCloudHandoff: 'power', id: `power-${Date.now()}`, event });
        }
        for (const listener of listeners) {
            try {
                listener(event);
            } catch (error) {
                console.warn('[qaap-handoff] power listener failed', error instanceof Error ? error.message : String(error));
            }
        }
    }

    /** Called when the backend reports a transfer in progress or finished. */
    onDidChangeBusy(listener: (busy: boolean) => void): () => void {
        this.busyListeners.add(listener);
        return () => this.busyListeners.delete(listener);
    }

    /** Local agent turns running in the backend now. Independent of the cloud handoff: see the `agent-turns` message. */
    getAgentTurns(): number {
        return this.agentTurns;
    }

    /** Called with the number of running local agent turns every time it changes. */
    onDidChangeAgentTurns(listener: (running: number) => void): () => void {
        this.agentTurnsListeners.add(listener);
        return () => this.agentTurnsListeners.delete(listener);
    }

    protected reportAgentTurns(running: unknown): void {
        const next = typeof running === 'number' && Number.isFinite(running) ? Math.max(0, Math.floor(running)) : 0;
        if (next === this.agentTurns) {
            return;
        }
        this.agentTurns = next;
        for (const listener of [...this.agentTurnsListeners]) {
            listener(next);
        }
    }

    protected reportBusy(busy: boolean): void {
        for (const listener of [...this.busyListeners]) {
            listener(busy);
        }
    }

    protected async handle(request: QaapCloudHandoffBridgeRequest): Promise<QaapCloudHandoffBridgeResponse> {
        try {
            return await this.link.sendTransfer(request);
        } catch {
            return { status: 0, error: 'cloud_unreachable' };
        }
    }
}
