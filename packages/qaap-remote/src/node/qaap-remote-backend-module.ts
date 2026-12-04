// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ContainerModule } from '@theia/core/shared/inversify';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { bindRootContributionProvider } from '@theia/core';
import { QaapRemoteHostKeyPolicy } from './qaap-remote-host-key';
import { QaapRemoteSshAddressClassifier } from './qaap-remote-ssh-address-classifier';
import { QaapRemoteSshAudit, QaapRemoteSshAuditSink } from './qaap-remote-ssh-audit';
import { QaapRemoteSshConnectionManagerProvider } from './qaap-remote-ssh-connection-manager-provider';
import { QaapRemoteSshEgressLists } from './qaap-remote-ssh-egress-lists';
import { QaapRemoteSshEndpoint } from './qaap-remote-ssh-endpoint';
import { QaapRemoteSshHostValidator } from './qaap-remote-ssh-host-validator';
import { QaapRemoteSshKeyService } from './qaap-remote-ssh-key-service';
import { QaapRemoteSshPlatformAddresses } from './qaap-remote-ssh-platform-addresses';
import { QaapRemoteSshRegistryProvider } from './qaap-remote-ssh-registry-provider';
import { QaapRemoteSshTenantConnector } from './qaap-remote-ssh-tenant-connector';
import { QaapRemoteSshTenantEndpoint } from './qaap-remote-ssh-tenant-endpoint';
import { QaapRemoteSshTestService } from './qaap-remote-ssh-test-service';

/**
 * Remote SSH servers: registry, keys, host-key pinning and the control-plane endpoint (F2a), plus the connection test
 * (F2b-1): the control-plane test service and the tenant-backend connector. Everything is inert unless
 * `QAAP_REMOTE_SSH` is on: the endpoints answer 404 and neither the registry's SQLite file nor a transport is opened.
 *
 * `QaapRemoteSshEgress` (the tenant's Squid lists) and `QaapRemoteSshTenantChannel` (control plane → tenant) are
 * implemented and bound by `qaap-cloud-workspace`, which sits above this package.
 */
export default new ContainerModule(bind => {
    bind(QaapRemoteSshAddressClassifier).toSelf().inSingletonScope();
    bind(QaapRemoteSshPlatformAddresses).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapRemoteSshPlatformAddresses);
    bind(QaapRemoteSshHostValidator).toSelf().inSingletonScope();
    bind(QaapRemoteSshKeyService).toSelf().inSingletonScope();
    bind(QaapRemoteHostKeyPolicy).toSelf().inSingletonScope();
    bind(QaapRemoteSshRegistryProvider).toSelf().inSingletonScope();
    bind(QaapRemoteSshEgressLists).toSelf().inSingletonScope();
    bind(QaapRemoteSshConnectionManagerProvider).toSelf().inSingletonScope();
    bind(QaapRemoteSshTenantConnector).toSelf().inSingletonScope();
    bind(QaapRemoteSshTestService).toSelf().inSingletonScope();
    bindRootContributionProvider(bind, QaapRemoteSshAuditSink);
    bind(QaapRemoteSshAudit).toSelf().inSingletonScope();
    bind(QaapRemoteSshEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapRemoteSshEndpoint);
    bind(QaapRemoteSshTenantEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapRemoteSshTenantEndpoint);
});
