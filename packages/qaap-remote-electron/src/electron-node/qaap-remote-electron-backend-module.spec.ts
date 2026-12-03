// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ILogger, MessageService, QuickInputService } from '@theia/core';
import { ApplicationPackage } from '@theia/core/shared/@theia/application-package';
import { RequestService } from '@theia/core/shared/@theia/request';
import { Container } from '@theia/core/shared/inversify';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { ConnectionContainerModule } from '@theia/core/lib/node/messaging/connection-container-module';
import { RemoteCliContribution } from '@theia/core/lib/node/remote/remote-cli-contribution';
import { RemoteCopyContribution } from '@theia/core/lib/node/remote/remote-copy-contribution';
import { BackendRemoteService } from '@theia/core/lib/node/remote/backend-remote-service';
import { RemoteSSHConnectionProvider } from '@theia/remote/lib/electron-common/remote-ssh-connection-provider';
import remoteBackendModule, { remoteConnectionModule } from '@theia/remote/lib/electron-node/remote-backend-module';
import { RemoteSSHConnectionProviderImpl } from '@theia/remote/lib/electron-node/ssh/remote-ssh-connection-provider';
import { RemoteCopyRegistryImpl } from '@theia/remote/lib/electron-node/setup/remote-copy-contribution';
import { RemoteSetupService } from '@theia/remote/lib/electron-node/setup/remote-setup-service';
import { expect } from 'chai';
import electronBackendHostingModule from '@theia/core/lib/electron-node/hosting/electron-backend-hosting-module';
import { WsRequestValidatorContribution } from '@theia/core/lib/node/ws-request-validators';
import { QaapElectronWsOriginValidator } from './qaap-electron-ws-origin-validator';
import qaapRemoteBackendModule, { qaapRemoteConnectionModule } from './qaap-remote-electron-backend-module';
import { QaapRemoteCopyContribution } from './qaap-remote-copy-contribution';
import { QaapRemoteFrontendCompression } from './qaap-remote-frontend-compression';
import { QaapRemoteCopyRegistry } from './qaap-remote-copy-registry';
import { QaapRemoteSSHConnectionProvider } from './qaap-remote-ssh-connection-provider';
import { QaapRemoteSetupService } from './qaap-remote-setup-service';
import { QaapRemoteSshPromptClient } from '../common/qaap-remote-ssh-prompts';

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
        container.load(remoteBackendModule, qaapRemoteBackendModule);
        return container;
    }

    it('validates the WebSocket origin with the Qaap validator when core\'s Electron hosting module is loaded', () => {
        const container = new Container();
        container.bind(BackendRemoteService).toConstantValue({ isRemoteServer: () => false } as BackendRemoteService);
        container.bind(ApplicationPackage).toConstantValue({ projectPath: '/app', pck: { name: 'app', version: '1.0.0' } } as ApplicationPackage);
        container.bind(RequestService).toConstantValue({} as RequestService);
        container.bind(ContributionProvider).toConstantValue({ getContributions: () => [] }).whenTargetNamed(RemoteCliContribution);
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
        connection.bind(ILogger).toConstantValue({} as ILogger).whenTargetNamed('remote:RemoteSSHConnectionProviderImpl');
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
});
