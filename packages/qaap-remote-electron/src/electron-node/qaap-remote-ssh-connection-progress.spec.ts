// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapRemoteSshProgress } from '../common/qaap-remote-ssh-progress';
import { QaapRemoteConnectionCredentials, QaapRemoteConnectionTokens } from './qaap-remote-connection-credentials';
import { QaapRemoteSSHConnection } from './qaap-remote-ssh-connection';
import { QaapRemoteSSHConnectionProvider } from './qaap-remote-ssh-connection-provider';

describe('qaap remote ssh connection provider (progress to the dialog)', () => {

    let reports: QaapRemoteSshProgress[];
    let notification: string[];
    let notificationClosed: boolean;
    let progressRejects: boolean;
    let progressThrows: boolean;
    let debugged: number;
    let disposed: number;
    let tokens: QaapRemoteConnectionTokens;
    let credentials: QaapRemoteConnectionCredentials | undefined;
    let disconnect: () => void;
    let setupBody: (report: (message: string) => void, connection: QaapRemoteSSHConnection) => Promise<void>;

    beforeEach(() => {
        reports = [];
        notification = [];
        notificationClosed = false;
        progressRejects = false;
        progressThrows = false;
        debugged = 0;
        disposed = 0;
        tokens = new QaapRemoteConnectionTokens();
        credentials = QaapRemoteConnectionCredentials.create();
        disconnect = () => undefined;
        setupBody = async () => undefined;
    });

    function createProvider(): QaapRemoteSSHConnectionProvider {
        const connection = Object.create(QaapRemoteSSHConnection.prototype) as QaapRemoteSSHConnection;
        Object.defineProperty(connection, 'onDidDisconnect', {
            value: (listener: () => void) => {
                disconnect = listener;
                return { dispose: () => undefined };
            }
        });
        // What the setup leaves on the connection when it has started the backend with its token.
        Object.assign(connection, { forwardOut: () => undefined, dispose: () => { disposed++; }, connectionCredentials: credentials });
        const provider = new QaapRemoteSSHConnectionProvider();
        Object.assign(provider, {
            logger: { debug: () => { debugged++; } },
            connectionTokens: tokens,
            promptClient: {
                reportProgress: (update: QaapRemoteSshProgress): Promise<void> => {
                    if (progressThrows) {
                        throw new Error('rpc is gone');
                    }
                    reports.push(update);
                    return progressRejects ? Promise.reject(new Error('rpc failed')) : Promise.resolve();
                }
            },
            messageService: {
                showProgress: async () => ({
                    report: (update: { message?: string }) => { notification.push(update.message ?? ''); },
                    cancel: () => { notificationClosed = true; }
                })
            },
            remoteSetup: { setup: async (options: { report: (message: string) => void; connection: QaapRemoteSSHConnection }) => setupBody(options.report, options.connection) },
            remoteConnectionService: { register: () => ({ dispose: () => undefined }) },
            serverProvider: { getProxyServer: async () => ({ address: () => ({ port: 4242 }), close: () => undefined }) }
        });
        (provider as unknown as { establishSSHConnection(): Promise<QaapRemoteSSHConnection> }).establishSSHConnection = async () => connection;
        return provider;
    }

    const open = (provider: QaapRemoteSSHConnectionProvider): Promise<string> => provider.establishConnection({ host: 'h', user: 'u', customConfigFile: undefined } as never);

    it('sends the stages Theia reports, and keeps Theia\'s own notification', async () => {
        setupBody = async report => {
            report('Identifying remote system...');
            report('Downloading and installing Node.js on remote...');
            report('Installing application on remote...');
            report('Starting application on remote...');
        };
        expect(await open(createProvider())).to.equal('4242');
        expect(reports.map(update => update.step)).to.deep.equal(['connecting', 'identifying', 'node', 'packaging', 'starting']);
        expect(notification).to.deep.equal([
            'Connecting to remote system...', 'Identifying remote system...', 'Downloading and installing Node.js on remote...',
            'Installing application on remote...', 'Starting application on remote...'
        ]);
        expect(notificationClosed).to.equal(true);
    });

    it('sends the upload percentage of the connection, throttled', async () => {
        setupBody = async (report, connection) => {
            report('Installing application on remote...');
            for (let percent = 0; percent <= 100; percent++) {
                connection.uploadObserver?.('uploading', percent * 10, 1000);
            }
        };
        await open(createProvider());
        const uploads = reports.filter(update => update.step === 'uploading');
        // Without a clock to wait on, the interval holds everything back except the first byte and the final 100 %.
        expect(uploads.map(update => update.percent)).to.deep.equal([0, 100]);
        expect(uploads[1]).to.deep.equal({ step: 'uploading', percent: 100, transferredBytes: 1000, totalBytes: 1000 });
    });

    it('ignores a status message it does not know', async () => {
        setupBody = async report => report('Reticulating splines...');
        await open(createProvider());
        expect(reports.map(update => update.step)).to.deep.equal(['connecting']);
        expect(notification).to.include('Reticulating splines...');
    });

    it('connects even when the frontend cannot take the progress (rejected or thrown)', async () => {
        progressRejects = true;
        expect(await open(createProvider())).to.equal('4242');
        progressRejects = false;
        progressThrows = true;
        expect(await open(createProvider())).to.equal('4242');
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(debugged).to.be.greaterThan(0);
    });

    it('keeps the token of the connection for its window while it lives, by the port of its tunnel, and drops it when it ends', async () => {
        const port = await open(createProvider());
        expect(port).to.equal('4242');
        expect(tokens.get(4242)).to.deep.equal(credentials);
        disconnect();
        expect(tokens.get(4242)).to.equal(undefined);
    });

    it('does not open a connection whose backend was started without a token', async () => {
        credentials = undefined;
        let failure: Error | undefined;
        try {
            await open(createProvider());
        } catch (error) {
            failure = error as Error;
        }
        expect(failure?.message).to.contain('without a connection token');
        expect(disposed, 'the connection is closed').to.equal(1);
        expect(tokens.get(4242)).to.equal(undefined);
    });

    it('closes the notification when the setup fails', async () => {
        setupBody = async () => { throw new Error('setup failed'); };
        let failure: Error | undefined;
        try {
            await open(createProvider());
        } catch (error) {
            failure = error as Error;
        }
        expect(failure?.message).to.equal('setup failed');
        expect(notificationClosed).to.equal(true);
    });
});
