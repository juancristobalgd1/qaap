// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { ChildProcess } from 'child_process';
import { inject, injectable } from '@theia/core/shared/inversify';
import {
    isQaapCloudHandoffBridgeMessage,
    QAAP_CLOUD_HANDOFF_IN_PROCESS_BRIDGE,
    type QaapCloudHandoffBridgeMessage,
    type QaapCloudHandoffBridgeRequest,
    type QaapCloudHandoffBridgeResponse,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapCloudLinkMainService } from './qaap-cloud-link-main-service';

/**
 * Lets the desktop backend ask this (Electron main) process to send a handoff transfer request with the link token
 * (`doc/qaap-cloud-handoff.md`, step 3). The backend is forked with an IPC channel: it sends
 * `{ qaapCloudHandoff: 'request', id, request }` and gets `{ qaapCloudHandoff: 'response', id, response }` back. With
 * `--no-cluster` (backend in this process) the same service is reached through a global function. Only the backend
 * process can reach either; page JavaScript cannot, and the token is never part of a message.
 */
@injectable()
export class QaapCloudHandoffMainBridge {

    @inject(QaapCloudLinkMainService)
    protected readonly link: QaapCloudLinkMainService;

    /** Answers the forked backend's transfer requests. Other messages on the channel are ignored. */
    attachToBackendProcess(child: Pick<ChildProcess, 'on' | 'send' | 'connected'>): void {
        child.on('message', (message: unknown) => {
            if (!isQaapCloudHandoffBridgeMessage(message) || message.qaapCloudHandoff !== 'request' || !message.request) {
                return;
            }
            this.handle(message.request).then(response => {
                if (child.connected) {
                    const reply: QaapCloudHandoffBridgeMessage = { qaapCloudHandoff: 'response', id: message.id, response };
                    child.send(reply);
                }
            }).catch(() => undefined);
        });
    }

    /** The in-process route for a backend started with `--no-cluster`. */
    installInProcess(target: Record<string, unknown> = globalThis as unknown as Record<string, unknown>): void {
        target[QAAP_CLOUD_HANDOFF_IN_PROCESS_BRIDGE] = (request: QaapCloudHandoffBridgeRequest) => this.handle(request);
    }

    protected async handle(request: QaapCloudHandoffBridgeRequest): Promise<QaapCloudHandoffBridgeResponse> {
        try {
            return await this.link.sendTransfer(request);
        } catch {
            return { status: 0, error: 'cloud_unreachable' };
        }
    }
}
