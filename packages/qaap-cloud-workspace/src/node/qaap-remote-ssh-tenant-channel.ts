// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import * as http from 'node:http';
import {
    QAAP_REMOTE_SSH_TENANT_CONNECT_PATH,
    QAAP_REMOTE_SSH_TENANT_REQUEST_HEADER,
    type QaapRemoteSshConnectOutcome,
} from '@theia/qaap-remote/lib/common/qaap-remote-ssh-protocol';
import type { QaapRemoteSshTenantChannel, QaapRemoteSshTenantConnectRequest } from '@theia/qaap-remote/lib/node/qaap-remote-ssh-seams';
import { QaapRemoteSshTenantRequest } from '@theia/qaap-remote/lib/node/qaap-remote-ssh-tenant-request';
import { QaapDockerOrchestrator } from './qaap-docker-orchestrator';

const OUTCOME_KINDS = new Set(['ok', 'host-key-unconfirmed', 'host-key-changed', 'auth-rejected', 'unreachable', 'circuit-open', 'busy']);
const MAX_RESPONSE_BYTES = 16 * 1024;
/** The tenant's own attempt is capped at 30 s; the rest is the wake of a sleeping backend. */
const REQUEST_TIMEOUT_MS = 60_000;

/**
 * The control plane's authenticated channel to a tenant backend for "open an SSH connection and report".
 *
 * The decrypted private key is in the request body, so the request is signed over the exact body with the
 * tenant-scoped secret (`QaapRemoteSshTenantRequest`), sent to the backend's loopback/internal address, and never logged.
 * The body buffer is wiped once the request has gone out. The tenant answers with an outcome code and public fingerprints.
 */
@injectable()
export class QaapRemoteSshTenantChannelImpl implements QaapRemoteSshTenantChannel {

    @inject(QaapDockerOrchestrator)
    protected readonly docker: QaapDockerOrchestrator;

    async connect(request: QaapRemoteSshTenantConnectRequest): Promise<QaapRemoteSshConnectOutcome> {
        if (!this.docker.isBackendPerTenantEnabled()) {
            throw new Error('Remote SSH connections need backend-per-tenant mode.');
        }
        const target = await this.docker.ensureTenantBackend(request.owner, this.docker.tenantRootForLogin(request.owner));
        const body = Buffer.from(JSON.stringify(request), 'utf8');
        try {
            const signature = QaapRemoteSshTenantRequest.sign(request.owner, this.docker.getTenantBackendAssertionSecret(request.owner), body);
            return await this.post(target.host, target.port, signature, body);
        } finally {
            body.fill(0);
        }
    }

    protected post(host: string, port: number, signature: string, body: Buffer): Promise<QaapRemoteSshConnectOutcome> {
        return new Promise((resolve, reject) => {
            const upstream = http.request({
                host,
                port,
                method: 'POST',
                path: QAAP_REMOTE_SSH_TENANT_CONNECT_PATH,
                headers: {
                    host: `${host}:${port}`,
                    'content-type': 'application/octet-stream',
                    'content-length': String(body.length),
                    [QAAP_REMOTE_SSH_TENANT_REQUEST_HEADER]: signature,
                },
                timeout: REQUEST_TIMEOUT_MS,
            }, response => {
                const chunks: Buffer[] = [];
                let size = 0;
                response.on('data', (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > MAX_RESPONSE_BYTES) {
                        upstream.destroy(new Error('The tenant answer is too large'));
                        return;
                    }
                    chunks.push(chunk);
                });
                response.on('end', () => {
                    if (response.statusCode !== 200) {
                        // Status only: the body is never part of an error, it could echo what was sent.
                        reject(new Error(`The tenant answered HTTP ${response.statusCode}`));
                        return;
                    }
                    try {
                        const outcome = JSON.parse(Buffer.concat(chunks).toString('utf8')) as QaapRemoteSshConnectOutcome;
                        if (!outcome || typeof outcome !== 'object' || !OUTCOME_KINDS.has(outcome.kind)) {
                            throw new Error('unexpected outcome');
                        }
                        resolve(outcome);
                    } catch {
                        reject(new Error('The tenant answer is not a connection outcome'));
                    }
                });
                response.on('error', () => reject(new Error('The tenant answer was interrupted')));
            });
            upstream.on('timeout', () => upstream.destroy(new Error('The tenant did not answer in time')));
            upstream.on('error', error => reject(new Error(error.message)));
            upstream.end(body);
        });
    }
}
