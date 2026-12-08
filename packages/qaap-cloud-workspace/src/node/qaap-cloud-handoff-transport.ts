// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { randomUUID } from 'crypto';
import { injectable } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import {
    isQaapCloudHandoffBridgeMessage,
    QAAP_CLOUD_HANDOFF_IN_PROCESS_BRIDGE,
    type QaapCloudHandoffBridgeMessage,
    type QaapCloudHandoffBridgeRequest,
    type QaapCloudHandoffBridgeResponse,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapCloudHandoffExchange } from '@theia/qaap-shared-core/lib/node/qaap-cloud-handoff-exchange';
import { QaapHandoffError } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';

export interface QaapCloudHandoffTransportRequest {
    readonly method: 'GET' | 'POST';
    readonly path: string;
    readonly contentType?: string;
    readonly body?: Buffer;
    readonly timeoutMs?: number;
}

export interface QaapCloudHandoffTransportResponse {
    readonly status: number;
    readonly contentType?: string;
    readonly body: Buffer;
}

/** Sends a handoff transfer request to the linked cloud (bound to the Electron main bridge on the desktop, faked in specs). */
export const QaapCloudHandoffTransport = Symbol('QaapCloudHandoffTransport');
export interface QaapCloudHandoffTransport {
    send(request: QaapCloudHandoffTransportRequest): Promise<QaapCloudHandoffTransportResponse>;
}

type BridgeProcess = Pick<NodeJS.Process, 'on' | 'off'> & { send?: (message: unknown) => boolean };

/**
 * Desktop backend side of the bridge to the Electron main process, which holds the link token
 * (`QaapCloudHandoffMainBridge`): bodies go through {@link QaapCloudHandoffExchange} files, the request over the forked
 * process's IPC channel (or the in-process function under `--no-cluster`). The backend never sees the token.
 */
@injectable()
export class QaapCloudHandoffBridgeTransport implements QaapCloudHandoffTransport {

    protected readonly exchange = new QaapCloudHandoffExchange();
    protected readonly pending = new Map<string, (response: QaapCloudHandoffBridgeResponse) => void>();
    protected listening = false;

    protected bridgeProcess(): BridgeProcess {
        return process;
    }

    async send(request: QaapCloudHandoffTransportRequest): Promise<QaapCloudHandoffTransportResponse> {
        const bodyFile = request.body ? await this.exchange.write('req', request.body) : undefined;
        let responseFile: string | undefined;
        try {
            const response = await this.dispatch({
                method: request.method,
                path: request.path,
                ...(request.contentType ? { contentType: request.contentType } : {}),
                ...(bodyFile ? { bodyFile } : {}),
                ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
            }, (request.timeoutMs ?? 60_000) + 30_000);
            responseFile = response.bodyFile;
            if (response.error) {
                throw new QaapHandoffError(response.error, response.error === 'not_linked'
                    ? nls.localize('theia/qaap/handoff/notLinked', 'Link this desktop app to Qaaq cloud first (Settings → Profile).')
                    : nls.localize('theia/qaap/handoff/unreachable', 'Could not reach Qaaq cloud.'));
            }
            const body = response.bodyFile ? await this.exchange.read(response.bodyFile) : Buffer.alloc(0);
            return { status: response.status, ...(response.contentType ? { contentType: response.contentType } : {}), body };
        } finally {
            await this.exchange.remove(bodyFile);
            await this.exchange.remove(responseFile);
        }
    }

    protected dispatch(request: QaapCloudHandoffBridgeRequest, timeoutMs: number): Promise<QaapCloudHandoffBridgeResponse> {
        const inProcess = (globalThis as Record<string, unknown>)[QAAP_CLOUD_HANDOFF_IN_PROCESS_BRIDGE];
        if (typeof inProcess === 'function') {
            return (inProcess as (req: QaapCloudHandoffBridgeRequest) => Promise<QaapCloudHandoffBridgeResponse>)(request);
        }
        const target = this.bridgeProcess();
        if (typeof target.send !== 'function') {
            return Promise.resolve({ status: 0, error: 'not_linked' });
        }
        this.listen(target);
        const id = randomUUID();
        return new Promise(resolve => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                resolve({ status: 0, error: 'cloud_unreachable' });
            }, timeoutMs);
            this.pending.set(id, response => {
                clearTimeout(timer);
                resolve(response);
            });
            const message: QaapCloudHandoffBridgeMessage = { qaapCloudHandoff: 'request', id, request };
            try {
                target.send!(message);
            } catch {
                clearTimeout(timer);
                this.pending.delete(id);
                resolve({ status: 0, error: 'not_linked' });
            }
        });
    }

    protected listen(target: BridgeProcess): void {
        if (this.listening) {
            return;
        }
        this.listening = true;
        target.on('message', (message: unknown) => {
            if (!isQaapCloudHandoffBridgeMessage(message) || message.qaapCloudHandoff !== 'response' || !message.response) {
                return;
            }
            const settle = this.pending.get(message.id);
            if (settle) {
                this.pending.delete(message.id);
                settle(message.response);
            }
        });
    }
}
