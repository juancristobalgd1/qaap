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
import { QaapRemoteSshEndpoint } from './qaap-remote-ssh-endpoint';
import { QaapRemoteSshHostValidator } from './qaap-remote-ssh-host-validator';
import { QaapRemoteSshKeyService } from './qaap-remote-ssh-key-service';
import { QaapRemoteSshPlatformAddresses } from './qaap-remote-ssh-platform-addresses';
import { QaapRemoteSshRegistryProvider } from './qaap-remote-ssh-registry-provider';

/**
 * Remote SSH servers, F2a: registry, keys, host-key pinning and the control-plane endpoint. Everything is inert unless
 * `QAAP_REMOTE_SSH` is on: the endpoint answers 404 and the registry's SQLite file is never opened.
 */
export default new ContainerModule(bind => {
    bind(QaapRemoteSshAddressClassifier).toSelf().inSingletonScope();
    bind(QaapRemoteSshPlatformAddresses).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapRemoteSshPlatformAddresses);
    bind(QaapRemoteSshHostValidator).toSelf().inSingletonScope();
    bind(QaapRemoteSshKeyService).toSelf().inSingletonScope();
    bind(QaapRemoteHostKeyPolicy).toSelf().inSingletonScope();
    bind(QaapRemoteSshRegistryProvider).toSelf().inSingletonScope();
    bindRootContributionProvider(bind, QaapRemoteSshAuditSink);
    bind(QaapRemoteSshAudit).toSelf().inSingletonScope();
    bind(QaapRemoteSshEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapRemoteSshEndpoint);
});
