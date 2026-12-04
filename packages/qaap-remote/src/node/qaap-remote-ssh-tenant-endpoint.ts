// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { raw } from 'body-parser';
import { QaapAuthSessionUser } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import {
    isQaapTenantBackendMode,
    QAAP_TENANT_BACKEND_SECRET_ENV,
    QAAP_TENANT_LOGIN_ENV,
} from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import {
    QAAP_REMOTE_SSH_TENANT_CONNECT_PATH,
    QAAP_REMOTE_SSH_TENANT_REQUEST_HEADER,
    QaapRemoteSshFlag,
} from '../common/qaap-remote-ssh-protocol';
import { QaapRemoteSshConnectRequestError, QaapRemoteSshTenantConnector } from './qaap-remote-ssh-tenant-connector';
import { QaapRemoteSshReplayGuard, QaapRemoteSshTenantRequest } from './qaap-remote-ssh-tenant-request';

/** Optional: the numeric GitHub id of the tenant's owner, set by whoever spawns the tenant backend. */
export const QAAP_TENANT_GITHUB_ID_ENV = 'QAAP_TENANT_GITHUB_ID';

/**
 * Tenant-backend door of "connect" (F2b-1). Only the control plane can use it:
 * - it answers 404 outside a tenant backend and while `QAAP_REMOTE_SSH` is off;
 * - the path is under `/qaap/api/cloud/runtime/`, a control-plane prefix the browser proxy never forwards;
 * - the request must carry a signature made with the tenant-scoped secret over the exact body (the agent, which shares
 *   this container's network, does not have the secret), once (replays inside the window are refused);
 * - the body holds the decrypted private key: it is read from the wire into memory and never logged, stored or echoed.
 *   The answer is an outcome code and public fingerprints.
 */
@injectable()
export class QaapRemoteSshTenantEndpoint implements BackendApplicationContribution {

    @inject(QaapRemoteSshTenantConnector)
    protected readonly connector: QaapRemoteSshTenantConnector;

    protected readonly replay = new QaapRemoteSshReplayGuard();

    configure(app: Application): void {
        app.post(
            QAAP_REMOTE_SSH_TENANT_CONNECT_PATH,
            raw({ type: () => true, limit: '32kb' }),
            (req, res) => void this.handle(req, res).catch(() => {
                if (!res.headersSent) {
                    res.status(500).json({ error: 'failed' });
                }
            }),
        );
    }

    /**
     * The GitHub account id this tenant belongs to, when the orchestrator tells it (`QAAP_TENANT_GITHUB_ID`): a connect
     * request for another account's server is then refused here too. Without it the check is the signed request's own id,
     * which the control plane takes from the registry row of the signed-in account.
     */
    protected tenantGithubId(): number | undefined {
        const value = Number(process.env[QAAP_TENANT_GITHUB_ID_ENV]);
        return QaapAuthSessionUser.isValidGithubId(value) ? value : undefined;
    }

    protected async handle(req: Request, res: Response): Promise<void> {
        if (!isQaapTenantBackendMode() || !QaapRemoteSshFlag.isEnabled()) {
            res.status(404).end();
            return;
        }
        const body: unknown = req.body;
        const header = req.headers[QAAP_REMOTE_SSH_TENANT_REQUEST_HEADER];
        const signature = typeof header === 'string' ? header : undefined;
        if (!Buffer.isBuffer(body)
            || !QaapRemoteSshTenantRequest.verify(signature, process.env[QAAP_TENANT_BACKEND_SECRET_ENV], process.env[QAAP_TENANT_LOGIN_ENV], body)) {
            res.status(401).json({ error: 'unauthorized' });
            return;
        }
        const nonce = QaapRemoteSshTenantRequest.parse(signature)?.nonce;
        if (!nonce || !this.replay.accept(nonce)) {
            res.status(401).json({ error: 'unauthorized' });
            return;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(body.toString('utf8'));
        } catch {
            res.status(400).json({ error: 'invalid' });
            return;
        } finally {
            // The wire copy of the private key is no longer needed (the parsed string lives until the connector is done).
            body.fill(0);
        }
        try {
            const outcome = await this.connector.connect(parsed, process.env[QAAP_TENANT_LOGIN_ENV], this.tenantGithubId());
            res.set('Cache-Control', 'no-store').json(outcome);
        } catch (error) {
            if (error instanceof QaapRemoteSshConnectRequestError) {
                res.status(400).json({ error: 'invalid' });
                return;
            }
            throw error;
        }
    }
}
