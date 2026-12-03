// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ContainerModule } from '@theia/core/shared/inversify';
import { ConnectionContainerModule } from '@theia/core/lib/node/messaging/connection-container-module';
import { RemoteCopyContribution } from '@theia/core/lib/node/remote/remote-copy-contribution';
import { RemoteSSHConnectionProviderImpl } from '@theia/remote/lib/electron-node/ssh/remote-ssh-connection-provider';
import { RemoteCopyRegistryImpl } from '@theia/remote/lib/electron-node/setup/remote-copy-contribution';
import { RemoteSetupService } from '@theia/remote/lib/electron-node/setup/remote-setup-service';
import { QAAP_REMOTE_SSH_PROMPT_PATH, QaapRemoteSshPromptClient } from '../common/qaap-remote-ssh-prompts';
import { QaapHostKeyVerifier } from './qaap-host-key-verifier';
import { QaapKnownHosts } from './qaap-known-hosts';
import { QaapRemoteCopyContribution } from './qaap-remote-copy-contribution';
import { QaapRemoteCopyRegistry } from './qaap-remote-copy-registry';
import { QaapRemoteFrontendCompression } from './qaap-remote-frontend-compression';
import { QaapRemoteSSHConnectionProvider } from './qaap-remote-ssh-connection-provider';
import { QaapRemoteSetupService } from './qaap-remote-setup-service';
import { ElectronWsOriginValidator } from '@theia/core/lib/electron-node/hosting/electron-ws-origin-validator';
import { QaapElectronWsOriginValidator } from './qaap-electron-ws-origin-validator';

/**
 * Per-connection bindings. Theia registers `RemoteSSHConnectionProviderImpl` in its own
 * `ConnectionContainerModule` (it needs the frontend's QuickInput through the connection); this module is loaded
 * after it (the package is listed after `@theia/remote`) and rebinds the provider to the host-key verifying one.
 * The `ConnectionHandler` for `RemoteSSHConnectionProviderPath` upstream registers resolves
 * `RemoteSSHConnectionProvider` lazily from the connection container, so the rebind is what it serves.
 * It also binds the frontend's prompt service, which the provider asks for host-key confirmations and passphrases.
 */
export const qaapRemoteConnectionModule = ConnectionContainerModule.create(({ bind, rebind, bindFrontendService }) => {
    // The host-key, passphrase and password questions go to the frontend that opened the connection (the SSH dialog).
    bindFrontendService(QAAP_REMOTE_SSH_PROMPT_PATH, QaapRemoteSshPromptClient);
    bind(QaapRemoteSSHConnectionProvider).toSelf().inSingletonScope();
    // `RemoteSSHConnectionProvider` is bound `toService(RemoteSSHConnectionProviderImpl)`, so this one rebind is enough.
    rebind(RemoteSSHConnectionProviderImpl).toService(QaapRemoteSSHConnectionProvider);
});

export default new ContainerModule((bind, _unbind, isBound, rebind) => {
    // Lets the window of a live SSH connection open its local-services channel to this backend. Core's Electron hosting
    // module binds the validator before this package loads; a container without it (a spec) has nothing to replace.
    if (isBound(ElectronWsOriginValidator)) {
        rebind(ElectronWsOriginValidator).to(QaapElectronWsOriginValidator).inSingletonScope();
    }
    bind(QaapKnownHosts).toSelf().inSingletonScope();
    bind(QaapHostKeyVerifier).toSelf().inSingletonScope();

    // The remote backend listens on 127.0.0.1 only (Theia binds 0.0.0.0).
    bind(QaapRemoteSetupService).toSelf().inSingletonScope();
    rebind(RemoteSetupService).toService(QaapRemoteSetupService);

    // The Qaap packages' runtime files (node_modules/@theia/qaap-*) next to Theia's lib/backend.
    bind(QaapRemoteCopyRegistry).toSelf().inSingletonScope();
    rebind(RemoteCopyRegistryImpl).toService(QaapRemoteCopyRegistry);
    bind(QaapRemoteCopyContribution).toSelf().inSingletonScope();
    bind(RemoteCopyContribution).toService(QaapRemoteCopyContribution);
    // Brotli companions of lib/frontend's scripts and styles, which the remote backend serves compressed through the tunnel.
    bind(QaapRemoteFrontendCompression).toSelf().inSingletonScope();
    bind(RemoteCopyContribution).toService(QaapRemoteFrontendCompression);

    bind(ConnectionContainerModule).toConstantValue(qaapRemoteConnectionModule);
});
