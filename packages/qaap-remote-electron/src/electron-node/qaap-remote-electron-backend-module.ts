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
import { BackendApplicationContribution } from '@theia/core/lib/node/backend-application';
import { DefaultMessagingService } from '@theia/core/lib/node/messaging/default-messaging-service';
import { ReconnectableSocketChannel } from '@theia/core/lib/node/messaging/websocket-frontend-connection-service';
import { WebsocketEndpoint } from '@theia/core/lib/node/messaging/websocket-endpoint';
import { WsRequestValidatorContribution } from '@theia/core/lib/node/ws-request-validators';
import { RemotePortForwardingProviderImpl } from '@theia/remote/lib/electron-node/remote-port-forwarding-provider';
import { QAAP_REMOTE_CONNECTION_TOKEN_PATH } from '../common/qaap-remote-connection-token-protocol';
import { QaapElectronWsOriginValidator } from './qaap-electron-ws-origin-validator';
import { QaapRemoteConnectionGuard } from './qaap-remote-connection-guard';
import { QaapRemoteConnectionTokens } from './qaap-remote-connection-credentials';
import { QaapRemoteConnectionTokenServiceImpl } from './qaap-remote-connection-token-service';
import { QaapRemotePortForwardingProvider } from './qaap-remote-port-forwarding-provider';
import { QaapReconnectableSocketChannel } from './qaap-remote-window-channel';
import { QaapRemoteWindowHttpGuard } from './qaap-remote-window-http-guard';
import { QaapDefaultMessagingService } from './qaap-remote-window-messaging-service';
import { QaapRemoteWindowOrigin } from './qaap-remote-window-origin';
import { QaapRemoteWindowRoutePolicy } from './qaap-remote-window-route-policy';
import { QaapWebsocketEndpoint } from './qaap-remote-window-websocket-endpoint';
import { QaapRemoteWindowWsUpgradeValidator } from './qaap-remote-window-ws-upgrade-validator';

/**
 * Per-connection bindings. Theia registers `RemoteSSHConnectionProviderImpl` in its own
 * `ConnectionContainerModule` (it needs the frontend's QuickInput through the connection); this module is loaded
 * after it (the package is listed after `@theia/remote`) and rebinds the provider to the host-key verifying one.
 * The `ConnectionHandler` for `RemoteSSHConnectionProviderPath` upstream registers resolves
 * `RemoteSSHConnectionProvider` lazily from the connection container, so the rebind is what it serves.
 * It also binds the frontend's prompt service, which the provider asks for host-key confirmations and passphrases.
 */
export const qaapRemoteConnectionModule = ConnectionContainerModule.create(({ bind, rebind, bindFrontendService, bindBackendService }) => {
    // The host-key, passphrase and password questions go to the frontend that opened the connection (the SSH dialog).
    bindFrontendService(QAAP_REMOTE_SSH_PROMPT_PATH, QaapRemoteSshPromptClient);
    bind(QaapRemoteSSHConnectionProvider).toSelf().inSingletonScope();
    // `RemoteSSHConnectionProvider` is bound `toService(RemoteSSHConnectionProviderImpl)`, so this one rebind is enough.
    rebind(RemoteSSHConnectionProviderImpl).toService(QaapRemoteSSHConnectionProvider);
    // The window of an SSH server forwards ports of its own connection only, on this computer's loopback only.
    rebind(RemotePortForwardingProviderImpl).to(QaapRemotePortForwardingProvider).inSingletonScope();
    // The desktop window that opened a connection fetches its token here (the allowed list of an SSH window leaves this path out).
    bind(QaapRemoteConnectionTokenServiceImpl).toSelf().inSingletonScope();
    bindBackendService(QAAP_REMOTE_CONNECTION_TOKEN_PATH, QaapRemoteConnectionTokenServiceImpl);
});

export default new ContainerModule((bind, _unbind, isBound, rebind) => {
    // Lets the window of a live SSH connection open its local-services channel to this backend. Core's Electron hosting
    // module binds the validator before this package loads; a container without it (a spec) has nothing to replace.
    if (isBound(ElectronWsOriginValidator)) {
        rebind(ElectronWsOriginValidator).to(QaapElectronWsOriginValidator).inSingletonScope();
    }

    // The window of an SSH server (its JavaScript comes from the server) may open only the services in
    // `QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS` of this backend. Core's messaging module binds these before this package
    // loads; a container without it (a spec) has nothing to filter.
    bind(QaapRemoteWindowOrigin).toSelf().inSingletonScope();
    bind(QaapRemoteWindowRoutePolicy).toSelf().inSingletonScope();
    if (isBound(ReconnectableSocketChannel)) {
        // Transient, as Theia binds it: every connection gets its own channel.
        rebind(ReconnectableSocketChannel).to(QaapReconnectableSocketChannel);
    }
    if (isBound(DefaultMessagingService)) {
        rebind(DefaultMessagingService).to(QaapDefaultMessagingService).inSingletonScope();
    }
    if (isBound(WebsocketEndpoint)) {
        rebind(WebsocketEndpoint).to(QaapWebsocketEndpoint).inSingletonScope();
    }
    bind(QaapRemoteWindowHttpGuard).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapRemoteWindowHttpGuard);
    // The raw WebSocket upgrades of Qaap's own listeners are refused to an SSH window (only Socket.IO is open to it).
    bind(QaapRemoteWindowWsUpgradeValidator).toSelf().inSingletonScope();
    bind(WsRequestValidatorContribution).toService(QaapRemoteWindowWsUpgradeValidator);

    // The backend started ON an SSH server needs the connection token on every request; the desktop keeps the tokens.
    bind(QaapRemoteConnectionTokens).toSelf().inSingletonScope();
    bind(QaapRemoteConnectionGuard).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapRemoteConnectionGuard);
    bind(WsRequestValidatorContribution).toService(QaapRemoteConnectionGuard);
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
