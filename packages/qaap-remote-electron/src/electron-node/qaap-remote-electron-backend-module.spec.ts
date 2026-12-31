// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ILogger, MessageService, QuickInputService } from '@theia/core';
import { MockLogger } from '@theia/core/lib/common/test/mock-logger';
import { ApplicationPackage } from '@theia/core/shared/@theia/application-package';
import { RequestService } from '@theia/core/shared/@theia/request';
import { Container } from '@theia/core/shared/inversify';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { ConnectionContainerModule } from '@theia/core/lib/node/messaging/connection-container-module';
import { ConnectionHandler } from '@theia/core/lib/common/messaging/handler';
import { RemoteCliContribution } from '@theia/core/lib/node/remote/remote-cli-contribution';
import { RemoteCopyContribution } from '@theia/core/lib/node/remote/remote-copy-contribution';
import { BackendRemoteService } from '@theia/core/lib/node/remote/backend-remote-service';
import { RemoteSSHConnectionProvider } from '@theia/remote/lib/electron-common/remote-ssh-connection-provider';
import remoteBackendModule, { remoteConnectionModule } from '@theia/remote/lib/electron-node/remote-backend-module';
import { RemoteSSHConnectionProviderImpl } from '@theia/remote/lib/electron-node/ssh/remote-ssh-connection-provider';
import { RemoteCopyRegistryImpl } from '@theia/remote/lib/electron-node/setup/remote-copy-contribution';
import { RemoteSetupService } from '@theia/remote/lib/electron-node/setup/remote-setup-service';
import { ArchiveExtractor, ArchiveExtractorImpl } from '@theia/filesystem/lib/node/archive/archive-extractor';
import { ShellEnvironmentServer } from '@theia/core/lib/common/shell-environment';
import { expect } from 'chai';
import electronBackendHostingModule from '@theia/core/lib/electron-node/hosting/electron-backend-hosting-module';
import { WsRequestValidator, WsRequestValidatorContribution } from '@theia/core/lib/node/ws-request-validators';
import { BackendApplicationContribution, EarlyExpressMiddleware } from '@theia/core/lib/node/backend-application';
import { MainChannel as MainChannelIdentifier, DefaultMessagingService } from '@theia/core/lib/node/messaging/default-messaging-service';
import { messagingBackendModule } from '@theia/core/lib/node/messaging/messaging-backend-module';
import { ReconnectableSocketChannel } from '@theia/core/lib/node/messaging/websocket-frontend-connection-service';
import { WebsocketEndpoint } from '@theia/core/lib/node/messaging/websocket-endpoint';
import { RemotePortForwardingProvider } from '@theia/remote/lib/electron-common/remote-port-forwarding-provider';
import { RemotePortForwardingProviderImpl } from '@theia/remote/lib/electron-node/remote-port-forwarding-provider';
import { QaapElectronWsOriginValidator } from './qaap-electron-ws-origin-validator';
import qaapRemoteBackendModule, { qaapRemoteConnectionModule } from './qaap-remote-electron-backend-module';
import { QaapRemoteCopyContribution } from './qaap-remote-copy-contribution';
import { QaapRemoteFrontendCompression } from './qaap-remote-frontend-compression';
import { QaapRemoteCopyRegistry } from './qaap-remote-copy-registry';
import { QaapRemoteSSHConnectionProvider } from './qaap-remote-ssh-connection-provider';
import { QaapRemoteSetupService } from './qaap-remote-setup-service';
import { QaapRemoteSshPromptClient } from '../common/qaap-remote-ssh-prompts';
import { QAAP_REMOTE_CONNECTION_TOKEN_PATH } from '../common/qaap-remote-connection-token-protocol';
import { QaapRemoteConnectionGuard } from './qaap-remote-connection-guard';
import { QaapRemoteConnectionTokens } from './qaap-remote-connection-credentials';
import { QaapRemotePortForwardingProvider } from './qaap-remote-port-forwarding-provider';
import { QaapReconnectableSocketChannel } from './qaap-remote-window-channel';
import { QaapRemoteWindowHttpGuard } from './qaap-remote-window-http-guard';
import { QaapDefaultMessagingService } from './qaap-remote-window-messaging-service';
import { QaapRemoteWindowOrigin } from './qaap-remote-window-origin';
import { QaapWebsocketEndpoint } from './qaap-remote-window-websocket-endpoint';
import { QaapRemoteConnectionTokenServiceImpl } from './qaap-remote-connection-token-service';

/**
 * Loads Theia's remote backend module and Qaap's the way the generated backend does (dependency first), with the
 * services of other packages stubbed, and checks what the container hands out.
 */
describe('qaap remote electron backend module', () => {

    function createRootContainer(): Container {
        const container = new Container();
        // What other packages bind and `remoteBackendModule` rebinds or injects.
        container.bind(BackendRemoteService).toConstantValue({} as BackendRemoteService);
        container.bind(ApplicationPackage).toConstantValue({ projectPath: '/app', pck: { name: 'app', version: '1.0.0' } } as ApplicationPackage);
        container.bind(RequestService).toConstantValue({} as RequestService);
        container.bind(ContributionProvider).toConstantValue({ getContributions: () => [] }).whenTargetNamed(RemoteCliContribution);
        bindBackendStubs(container);
        container.load(remoteBackendModule, qaapRemoteBackendModule);
        return container;
    }

    /**
     * What the guards of the backend inject from Theia's application module, bound as the real backend binds them:
     * `ArchiveExtractor` by `filesystemBackendModule` (the remote native-dependency service injects it, so the window
     * validators reach it) and `ShellEnvironmentServer` by core's `backendApplicationModule` (here a stub: the real one
     * needs the settings service and the shell, and nothing this spec resolves reaches it through a validator).
     */
    function bindBackendStubs(container: Container): void {
        container.bind(EarlyExpressMiddleware).toConstantValue(new EarlyExpressMiddleware());
        container.bind(ILogger).to(MockLogger).inSingletonScope();
        container.bind(ArchiveExtractorImpl).toSelf().inSingletonScope();
        container.bind(ArchiveExtractor).toService(ArchiveExtractorImpl);
        container.bind(ShellEnvironmentServer).toConstantValue({} as ShellEnvironmentServer);
    }

    it('validates the WebSocket origin with the Qaap validator when core\'s Electron hosting module is loaded', () => {
        const container = new Container();
        container.bind(BackendRemoteService).toConstantValue({ isRemoteServer: () => false } as BackendRemoteService);
        container.bind(ApplicationPackage).toConstantValue({ projectPath: '/app', pck: { name: 'app', version: '1.0.0' } } as ApplicationPackage);
        container.bind(RequestService).toConstantValue({} as RequestService);
        container.bind(ContributionProvider).toConstantValue({ getContributions: () => [] }).whenTargetNamed(RemoteCliContribution);
        bindBackendStubs(container);
        container.load(electronBackendHostingModule, remoteBackendModule, qaapRemoteBackendModule);
        const validators = container.getAll(WsRequestValidatorContribution);
        expect(validators.some(validator => validator instanceof QaapElectronWsOriginValidator)).to.equal(true);
    });

    it('serves Qaap\'s setup service wherever Theia\'s is injected', async () => {
        const container = createRootContainer();
        const setup = await container.getAsync(RemoteSetupService);
        expect(setup).to.be.instanceOf(QaapRemoteSetupService);
        expect(await container.getAsync(RemoteSetupService)).to.equal(setup);
    });

    it('serves the Qaap copy registry wherever Theia\'s is injected, and registers the copy contribution', async () => {
        const container = createRootContainer();
        expect(await container.getAsync(RemoteCopyRegistryImpl)).to.be.instanceOf(QaapRemoteCopyRegistry);
        expect((await container.getAllAsync(RemoteCopyContribution)).some(contribution => contribution instanceof QaapRemoteCopyContribution)).to.equal(true);
    });

    it('registers the frontend compression among the copy contributions', async () => {
        const container = createRootContainer();
        expect((await container.getAllAsync(RemoteCopyContribution)).some(contribution => contribution instanceof QaapRemoteFrontendCompression)).to.equal(true);
    });

    it('registers the Qaap connection module after Theia\'s, so its rebind finds Theia\'s binding', () => {
        const container = createRootContainer();
        const modules = container.getAll<unknown>(ConnectionContainerModule);
        expect(modules).to.deep.equal([remoteConnectionModule, qaapRemoteConnectionModule]);
    });

    it('makes the per-connection SSH provider the host-key verifying one', async () => {
        const root = createRootContainer();
        const connection = root.createChild();
        connection.bind(QuickInputService).toConstantValue({} as QuickInputService);
        connection.bind(MessageService).toConstantValue({} as MessageService);
        connection.load(...root.getAll<never>(ConnectionContainerModule));
        // The module binds the RPC proxy to the frontend's prompt service (`bindFrontendService`); a stub stands in for it here.
        expect(connection.isBound(QaapRemoteSshPromptClient), 'the frontend prompt service is bound per connection').to.equal(true);
        connection.rebind(QaapRemoteSshPromptClient).toConstantValue({ askInput: async () => 'secret' } as unknown as QaapRemoteSshPromptClient);

        const provider = await connection.getAsync(RemoteSSHConnectionProvider);
        expect(provider).to.be.instanceOf(QaapRemoteSSHConnectionProvider);
        expect(await connection.getAsync(RemoteSSHConnectionProviderImpl)).to.equal(provider);
        // The upstream provider asks passphrases through `quickInputService`; it now reaches the frontend prompt (the SSH dialog).
        const quickInput = (provider as unknown as { quickInputService: QuickInputService }).quickInputService;
        expect(await quickInput.input({ title: 'Enter passphrase', password: true })).to.equal('secret');
    });

    describe('the filter of the services an SSH window may open', () => {

        /** Core's messaging module with the services it injects stubbed, then Theia's remote module and Qaap's, as the generated backend loads them. */
        function createMessagingContainer(): Container {
            const container = new Container();
            container.bind(BackendRemoteService).toConstantValue({ isRemoteServer: () => false } as BackendRemoteService);
            container.bind(ApplicationPackage).toConstantValue({ projectPath: '/app', pck: { name: 'app', version: '1.0.0' } } as ApplicationPackage);
            container.bind(RequestService).toConstantValue({} as RequestService);
            container.bind(ContributionProvider).toConstantValue({ getContributions: () => [] }).whenTargetNamed(RemoteCliContribution);
            container.bind(WsRequestValidator).toConstantValue({ allowWsUpgrade: async () => true } as unknown as WsRequestValidator);
            bindBackendStubs(container);
            container.load(messagingBackendModule, remoteBackendModule, qaapRemoteBackendModule);
            // The origin check itself is tested on its own; here only what the container builds matters.
            container.rebind(QaapRemoteWindowOrigin).toConstantValue({ isRemoteWindowRequest: () => true } as unknown as QaapRemoteWindowOrigin);
            return container;
        }

        it('replaces the channel, the messaging service and the WebSocket endpoint of core wherever they are injected', async () => {
            const container = createMessagingContainer();
            expect(await container.getAsync(ReconnectableSocketChannel)).to.be.instanceOf(QaapReconnectableSocketChannel);
            expect(await container.getAsync(DefaultMessagingService)).to.be.instanceOf(QaapDefaultMessagingService);
            expect(await container.getAsync(WebsocketEndpoint)).to.be.instanceOf(QaapWebsocketEndpoint);
        });

        it('keeps one messaging service and one endpoint (the contributions and the registrations all use them), and a channel per connection', async () => {
            const container = createMessagingContainer();
            const service = await container.getAsync(DefaultMessagingService);
            expect(await container.getAsync(DefaultMessagingService)).to.equal(service);
            expect((await container.getAllAsync(BackendApplicationContribution)).filter(contribution => contribution === service)).to.have.length(1);
            const endpoint = await container.getAsync(WebsocketEndpoint);
            expect(await container.getAsync(WebsocketEndpoint)).to.equal(endpoint);
            expect((await container.getAllAsync(BackendApplicationContribution)).filter(contribution => contribution === endpoint)).to.have.length(1);
            expect(await container.getAsync(ReconnectableSocketChannel)).to.not.equal(await container.getAsync(ReconnectableSocketChannel));
        });

        it('installs the HTTP guard and the connection guard as backend contributions, the second one also as WebSocket validator', async () => {
            const container = createMessagingContainer();
            const contributions = await container.getAllAsync(BackendApplicationContribution);
            expect(contributions.some(contribution => contribution instanceof QaapRemoteWindowHttpGuard)).to.equal(true);
            const guard = contributions.find(contribution => contribution instanceof QaapRemoteConnectionGuard);
            expect(guard).to.not.equal(undefined);
            expect((await container.getAllAsync(WsRequestValidatorContribution)).includes(guard as never)).to.equal(true);
        });

        it('keeps the tokens of the connections in one place for the whole backend', async () => {
            const container = createMessagingContainer();
            const tokens = await container.getAsync(QaapRemoteConnectionTokens);
            expect(await container.getAsync(QaapRemoteConnectionTokens)).to.equal(tokens);
            const connection = container.createChild();
            expect(await connection.getAsync(QaapRemoteConnectionTokens)).to.equal(tokens);
        });

        it('gives every connection its own port forwarding provider, the restricted one, and a service for its token', async () => {
            const root = createMessagingContainer();
            const connection = root.createChild();
            connection.bind(QuickInputService).toConstantValue({} as QuickInputService);
            connection.bind(MessageService).toConstantValue({} as MessageService);
            connection.bind(MainChannelIdentifier).toConstantValue({});
            connection.load(...root.getAll<never>(ConnectionContainerModule));

            const provider = await connection.getAsync(RemotePortForwardingProvider);
            expect(provider).to.be.instanceOf(QaapRemotePortForwardingProvider);
            expect(await connection.getAsync(RemotePortForwardingProviderImpl)).to.equal(provider);
            expect(await connection.getAsync(QaapRemoteConnectionTokenServiceImpl)).to.be.instanceOf(QaapRemoteConnectionTokenServiceImpl);

            const handlers = connection.getAll<{ path: string }>(ConnectionHandler);
            expect(handlers.some(handler => handler.path === QAAP_REMOTE_CONNECTION_TOKEN_PATH)).to.equal(true);
        });
    });
});
