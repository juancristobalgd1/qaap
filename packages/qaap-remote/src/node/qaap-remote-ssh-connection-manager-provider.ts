// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { isQaapTenantBackendMode, QAAP_TENANT_BACKEND_SECRET_ENV } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QAAP_REMOTE_SSH_PROXY_HOST, QAAP_REMOTE_SSH_PROXY_PORT } from '../common/qaap-remote-ssh-protocol';
import { QaapRemoteHostKeyPolicy } from './qaap-remote-host-key';
import { QaapRemoteSshAddressClassifier } from './qaap-remote-ssh-address-classifier';
import { QaapRemoteSshConnectionManager } from './qaap-remote-ssh-connection-manager';
import { QaapRemoteSshPlatformAddresses } from './qaap-remote-ssh-platform-addresses';
import { QaapRemoteSshProxyCredential } from './qaap-remote-ssh-proxy-credential';
import {
    QaapRemoteSshAddressGuard,
    QaapRemoteSshDirectTransport,
    QaapRemoteSshProxyTransport,
    QaapRemoteSshTransport,
} from './qaap-remote-ssh-transport';

/**
 * Development switch: connect straight from this process, with no egress proxy. Never honoured under
 * `NODE_ENV=production` (the transport itself refuses to exist there), and never needed in a hosted deployment, where
 * the tenant backend has no route out except its proxy.
 */
export const QAAP_REMOTE_SSH_DIRECT_ENV = 'QAAP_REMOTE_SSH_DIRECT';

/** Optional `host:port` of the SSH listener, for staging recipes and local proxies. Default: the tenant's own proxy alias. */
export const QAAP_REMOTE_SSH_PROXY_ENV = 'QAAP_REMOTE_SSH_PROXY';

/**
 * Builds the connection manager on first use: only a process that actually serves a connection (a tenant backend, or a
 * development control plane) needs a transport, and the proxy transport needs the tenant secret.
 */
@injectable()
export class QaapRemoteSshConnectionManagerProvider {

    @inject(QaapRemoteHostKeyPolicy)
    protected readonly policy: QaapRemoteHostKeyPolicy;

    @inject(QaapRemoteSshAddressClassifier)
    protected readonly classifier: QaapRemoteSshAddressClassifier;

    @inject(QaapRemoteSshPlatformAddresses) @optional()
    protected readonly platformAddresses: QaapRemoteSshPlatformAddresses | undefined;

    protected manager: QaapRemoteSshConnectionManager | undefined;

    /**
     * Whether this process connects without a proxy (development only: never under `NODE_ENV=production` and never
     * inside a tenant backend, whatever the environment says).
     */
    isDirect(env: NodeJS.ProcessEnv = process.env): boolean {
        return /^(1|true)$/i.test(env[QAAP_REMOTE_SSH_DIRECT_ENV]?.trim() ?? '')
            && env.NODE_ENV !== 'production'
            && !isQaapTenantBackendMode(env);
    }

    /** The address check every connection starts with: public address, not the platform's, not on the operator's block list. */
    createGuard(): QaapRemoteSshAddressGuard {
        return new QaapRemoteSshAddressGuard(this.classifier, undefined, this.platformAddresses);
    }

    get(): QaapRemoteSshConnectionManager {
        this.manager ??= new QaapRemoteSshConnectionManager({ transport: this.createTransport(), policy: this.policy });
        return this.manager;
    }

    protected createTransport(env: NodeJS.ProcessEnv = process.env): QaapRemoteSshTransport {
        const guard = this.createGuard();
        if (this.isDirect(env)) {
            return new QaapRemoteSshDirectTransport({ guard });
        }
        const [host, port] = this.proxyAddress(env);
        return new QaapRemoteSshProxyTransport({
            proxyHost: host,
            proxyPort: port,
            credential: QaapRemoteSshProxyCredential.derive(env[QAAP_TENANT_BACKEND_SECRET_ENV]),
            guard,
        });
    }

    protected proxyAddress(env: NodeJS.ProcessEnv): [string, number] {
        const configured = /^([A-Za-z0-9.-]{1,253}):(\d{1,5})$/.exec(env[QAAP_REMOTE_SSH_PROXY_ENV]?.trim() ?? '');
        return configured ? [configured[1], Number(configured[2])] : [QAAP_REMOTE_SSH_PROXY_HOST, QAAP_REMOTE_SSH_PROXY_PORT];
    }
}
