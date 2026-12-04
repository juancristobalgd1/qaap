// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { Container } from '@theia/core/shared/inversify';
import { EnvVariablesServer } from '@theia/core/lib/common/env-variables';
import { LocalConnectionProvider, RemoteConnectionProvider } from '@theia/core/lib/browser/messaging/service-connection-provider';
import { FileServiceContribution } from '@theia/filesystem/lib/browser/file-service';
import { LocalRemoteFileSystemContribution } from '@theia/remote/lib/electron-browser/local-backend-services';
import { UserStorageContribution } from '@theia/userstorage/lib/browser/user-storage-contribution';
import { WorkspaceServer } from '@theia/workspace/lib/common/workspace-protocol';
import { QAAP_REMOTE_TOKEN_QUERY_PARAMETER } from '../common/qaap-remote-connection-token-protocol';
import { QaapRemoteSSHContribution } from './qaap-remote-ssh-contribution';
import { QaapRemoteWindowLocalServices } from './qaap-remote-window-local-services';

disableImportJSDOM();

describe('QaapRemoteSSHContribution (the token of a new SSH window)', () => {

    const globals = globalThis as unknown as { location?: { search: string } };
    let savedLocation: { search: string } | undefined;
    let opened: Array<{ search?: Record<string, string>; hash?: string }>;
    let reloaded: unknown[];
    let token: string | undefined;
    let asked: string[];
    let closed: number[];

    beforeEach(() => {
        closed = [];
        savedLocation = globals.location;
        globals.location = { search: '?port=3000' };
        opened = [];
        reloaded = [];
        asked = [];
        token = 'c'.repeat(64);
    });

    afterEach(() => {
        globals.location = savedLocation;
    });

    function createContribution(): QaapRemoteSSHContribution {
        const contribution = new QaapRemoteSSHContribution();
        Object.assign(contribution, {
            sshConnectionProvider: { establishConnection: async () => '49613' },
            remotePreferences: {},
            getConfigFilePath: async () => undefined,
            connectionTokens: { getToken: async (port: string) => { asked.push(port); return token; } },
            remoteStatusService: { connectionClosed: async (port: number) => { closed.push(port); } },
            windowService: {
                openNewDefaultWindow: (options: { search?: Record<string, string>; hash?: string }) => { opened.push(options); },
                reload: (options: unknown) => { reloaded.push(options); }
            }
        });
        return contribution;
    }

    it('takes the token of the connection from the local backend and puts it in the address of the window it opens', async () => {
        await createContribution().connectToHost('server', 'dev');
        expect(asked).to.deep.equal(['49613']);
        expect(opened).to.deep.equal([{ search: { port: '49613', localPort: '3000', [QAAP_REMOTE_TOKEN_QUERY_PARAMETER]: token } }]);
    });

    it('opens a new window even when asked to replace this one (a reload would keep the local page, which never gets the cookie)', async () => {
        await createContribution().connectToHost('server', 'dev', () => true, false);
        expect(opened).to.have.length(1);
        expect(reloaded).to.deep.equal([]);
    });

    it('opens the window on the given folder of the server', () => {
        const contribution = createContribution();
        (contribution as unknown as { pendingTokens: Map<string, string> }).pendingTokens.set('49613', 'd'.repeat(64));
        (contribution as unknown as { openRemote(port: string, newWindow: boolean, workspace?: string): void }).openRemote('49613', true, '/home/dev/project');
        expect(opened[0].hash).to.equal('/home/dev/project');
        expect(opened[0].search?.[QAAP_REMOTE_TOKEN_QUERY_PARAMETER]).to.equal('d'.repeat(64));
    });

    it('forgets the token once its window is opened, and when the user no longer wants the window', async () => {
        const contribution = createContribution();
        await contribution.connectToHost('server', 'dev');
        const pending = (contribution as unknown as { pendingTokens: Map<string, string> }).pendingTokens;
        expect(pending.size).to.equal(0);
        await contribution.connectToHost('server', 'dev', () => false);
        expect(pending.size).to.equal(0);
        expect(opened).to.have.length(1);
    });

    it('closes a connection the user cancelled while it was being set up, and only that one', async () => {
        const contribution = createContribution();
        await contribution.connectToHost('server', 'dev');
        expect(closed).to.deep.equal([]);
        await contribution.connectToHost('server', 'dev', () => false);
        // Its remote backend, tunnel and proxy would otherwise live until the desktop exits.
        expect(closed).to.deep.equal([49613]);
    });

    it('does not open a window for a connection the local backend has no token for (the server would answer 401)', async () => {
        token = undefined;
        let failure: Error | undefined;
        try {
            await createContribution().connectToHost('server', 'dev');
        } catch (error) {
            failure = error as Error;
        }
        expect(failure?.message).to.contain('no connection token');
        expect(opened).to.deep.equal([]);
    });
});

describe('QaapRemoteWindowLocalServices (what an SSH window takes from the desktop\'s local backend)', () => {

    class RemoteUserStorage { }
    class LocalFileSystemContribution { }

    /** Theia's bindings in the window of an SSH server, and the two connection providers that tell where a service comes from. */
    function createContainer(): { container: Container; proxies: Array<{ from: 'server' | 'desktop'; path: string }> } {
        const proxies: Array<{ from: 'server' | 'desktop'; path: string }> = [];
        const container = new Container();
        container.bind(RemoteConnectionProvider).toConstantValue({ createProxy: (path: string) => { proxies.push({ from: 'server', path }); return { from: 'server', path }; } });
        container.bind(LocalConnectionProvider).toConstantValue({ createProxy: (path: string) => { proxies.push({ from: 'desktop', path }); return { from: 'desktop', path }; } });
        container.bind(UserStorageContribution).to(RemoteUserStorage as never).inSingletonScope();
        container.bind(LocalRemoteFileSystemContribution).to(LocalFileSystemContribution as never).inSingletonScope();
        container.bind(WorkspaceServer).toDynamicValue(ctx =>
            ctx.container.get<{ createProxy(path: string): unknown }>(LocalConnectionProvider).createProxy('/services/workspace')).inSingletonScope();
        return { container, proxies };
    }

    const apply = (container: Container): void => QaapRemoteWindowLocalServices.bindForRemoteWindow(
        container.isBound.bind(container), container.rebind.bind(container));

    it('keeps the settings of an SSH window in the server\'s own storage, not in what the desktop\'s local backend reads from the Mac', async () => {
        const { container } = createContainer();
        expect(container.get(UserStorageContribution)).to.be.instanceOf(RemoteUserStorage);
        apply(container);
        // The plain contribution reads the config folder from the environment of the backend that serves the window (the server's).
        container.bind(EnvVariablesServer).toConstantValue({} as EnvVariablesServer);
        expect(container.get(UserStorageContribution)).to.be.instanceOf(UserStorageContribution);
    });

    it('registers no file system of the Mac in the SSH window', () => {
        const { container } = createContainer();
        apply(container);
        const contribution = container.get<FileServiceContribution>(LocalRemoteFileSystemContribution);
        expect(contribution).to.not.be.instanceOf(LocalFileSystemContribution);
        expect(contribution.registerFileSystemProviders({} as never)).to.equal(undefined);
    });

    it('reads the recent folders from the server, never from the desktop\'s local backend', () => {
        const { container, proxies } = createContainer();
        apply(container);
        expect(container.get(WorkspaceServer)).to.deep.equal({ from: 'server', path: '/services/workspace' });
        expect(proxies.filter(proxy => proxy.from === 'desktop')).to.deep.equal([]);
    });

    it('works without the local file system contribution (a build without Theia\'s remote module)', () => {
        const { container } = createContainer();
        container.unbind(LocalRemoteFileSystemContribution);
        expect(() => apply(container)).to.not.throw();
    });
});
