// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { CancellationTokenSource } from '@theia/core/lib/common/cancellation';
import { expect } from 'chai';
import { QaapSshConfigHost } from '../common/qaap-ssh-config-hosts';
import { QaapRemoteSshDialogModel, QaapRemoteSshDialogView } from './qaap-remote-ssh-dialog-model';

const FINGERPRINT = 'SHA256:abcDEF123+/xyz';
const HOST_KEY_REQUEST = { host: 'example.com', port: 22, keyType: 'ssh-ed25519', fingerprint: FINGERPRINT };

/** A promise whose outcome the spec decides, standing in for the connection the backend runs. */
class Connection {
    resolve!: () => void;
    reject!: (error: Error) => void;
    readonly promise = new Promise<void>((resolve, reject) => { this.resolve = resolve; this.reject = reject; });
}

describe('qaap remote ssh dialog model', () => {

    const hosts: QaapSshConfigHost[] = [
        { alias: 'prod', hostName: '203.0.113.7', user: 'deploy' },
        { alias: 'nouser', hostName: 'n.example.com' },
        { alias: 'staging', hostName: 'staging.example.com', user: 'ci', port: '2222' }
    ];

    let connections: Array<{ host: string; user: string; connection: Connection; shouldOpen: () => boolean }>;
    let configUsers: Record<string, string | undefined>;
    let connected: number;
    let model: QaapRemoteSshDialogModel;

    beforeEach(() => {
        connections = [];
        configUsers = {};
        connected = 0;
        model = new QaapRemoteSshDialogModel({
            hosts,
            connect: (host, user, shouldOpen) => {
                const connection = new Connection();
                connections.push({ host, user, connection, shouldOpen });
                return connection.promise;
            },
            findConfigUser: async host => configUsers[host]
        });
        model.onDidConnect(() => { connected++; });
    });

    const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));
    const kind = (): QaapRemoteSshDialogView['kind'] => model.view.kind;

    describe('host list', () => {
        it('starts on the hosts and filters them by every word, over alias, address and user', () => {
            expect(kind()).to.equal('hosts');
            expect(model.filterHosts('').map(host => host.alias)).to.deep.equal(['prod', 'nouser', 'staging']);
            expect(model.filterHosts('PROD').map(host => host.alias)).to.deep.equal(['prod']);
            expect(model.filterHosts('example.com').map(host => host.alias)).to.deep.equal(['nouser', 'staging']);
            expect(model.filterHosts('ci 2222').map(host => host.alias)).to.deep.equal(['staging']);
            expect(model.filterHosts('deploy@203')).to.have.length(1);
            expect(model.filterHosts('nothing like this')).to.have.length(0);
        });

        it('connects to a host that has a user straight away, by its alias', () => {
            model.chooseHost(hosts[0]);
            expect(kind()).to.equal('connecting');
            expect(connections.map(({ host, user }) => ({ host, user }))).to.deep.equal([{ host: 'prod', user: 'deploy' }]);
        });

        it('asks for the user when the SSH config has none for the host', () => {
            model.chooseHost(hosts[1]);
            expect(model.view).to.deep.equal({ kind: 'form', host: 'nouser', user: '', userNeeded: true });
            expect(connections).to.have.length(0);
        });
    });

    describe('"Other host" form', () => {
        it('validates before connecting: nothing is attempted for an invalid host or port', async () => {
            for (const [host, problem] of [['', 'host-required'], ['bad host', 'host-invalid'], ['example.com:99999', 'port-invalid']]) {
                await model.submitForm(host, 'root');
                expect(model.view, host).to.deep.include({ kind: 'form', host });
                expect((model.view as { error?: { field: string; problem: string } }).error, host).to.deep.equal({ field: 'host', problem });
            }
            expect(connections).to.have.length(0);
        });

        it('connects with host:port and the typed user', async () => {
            await model.submitForm('example.com:2222', 'root');
            expect(connections.map(({ host, user }) => ({ host, user }))).to.deep.equal([{ host: 'example.com:2222', user: 'root' }]);
            expect(model.view).to.deep.equal({ kind: 'connecting', target: 'root@example.com:2222' });
        });

        it('takes the user from user@host', async () => {
            await model.submitForm('me@example.com', '');
            expect(connections[0]).to.deep.include({ host: 'example.com', user: 'me' });
        });

        it('uses the user of the SSH config when the form has none, and asks for one when the config has none either', async () => {
            configUsers['qaap-vps'] = 'root';
            await model.submitForm('qaap-vps', '');
            expect(connections[0]).to.deep.include({ host: 'qaap-vps', user: 'root' });

            await model.submitForm('unknown.example.com', '');
            expect(connections).to.have.length(1);
            expect((model.view as { error?: unknown }).error).to.deep.equal({ field: 'user', problem: 'user-required' });
        });
    });

    describe('connection', () => {
        it('closes the dialog (onDidConnect) when the connection is up', async () => {
            model.chooseHost(hosts[0]);
            connections[0].connection.resolve();
            await tick();
            expect(connected).to.equal(1);
        });

        it('shows a readable error and retries the same host and user', async () => {
            model.chooseHost(hosts[0]);
            connections[0].connection.reject(new Error('All configured authentication methods failed'));
            await tick();
            expect(model.view).to.deep.equal({ kind: 'error', message: 'All configured authentication methods failed' });

            model.retry();
            expect(kind()).to.equal('connecting');
            expect(connections).to.have.length(2);
            expect(connections[1]).to.deep.include({ host: 'prod', user: 'deploy' });
            connections[1].connection.resolve();
            await tick();
            expect(connected).to.equal(1);
        });

        it('does not retry unless an error is showing', () => {
            model.retry();
            expect(connections).to.have.length(0);
            model.chooseHost(hosts[0]);
            model.retry();
            expect(connections).to.have.length(1);
        });

        it('whenIdle resolves only after the connection attempt ends', async () => {
            await model.whenIdle();
            model.chooseHost(hosts[0]);
            let idle = false;
            void model.whenIdle().then(() => { idle = true; });
            await tick();
            expect(idle).to.equal(false);
            connections[0].connection.reject(new Error('boom'));
            await tick();
            expect(idle).to.equal(true);
        });
    });

    describe('host key (trust on first use)', () => {
        async function askHostKey(): Promise<{ answer: Promise<string | undefined> }> {
            model.chooseHost(hosts[0]);
            const answer = model.askHostKeyConfirmation(HOST_KEY_REQUEST);
            await tick();
            return { answer };
        }

        it('shows the fingerprint and waits for the user', async () => {
            await askHostKey();
            expect(model.view).to.deep.equal({ kind: 'hostKey', request: HOST_KEY_REQUEST });
        });

        it('trusts only when "yes" or the fingerprint is typed, and goes back to connecting', async () => {
            for (const typed of ['yes', ' YES ', FINGERPRINT, 'abcDEF123+/xyz']) {
                model = new QaapRemoteSshDialogModel({ hosts, connect: () => new Connection().promise, findConfigUser: async () => undefined });
                const { answer } = await askHostKey();
                expect(model.answerHostKey(typed), typed).to.equal(true);
                expect(await answer).to.equal(typed);
                expect(kind()).to.equal('connecting');
            }
        });

        it('ignores any other answer: the question stays open and nothing is trusted', async () => {
            const { answer } = await askHostKey();
            let settled = false;
            void answer.then(() => { settled = true; });
            for (const typed of ['', 'no', 'y', 'ok', 'yes please', 'SHA256:nope']) {
                expect(model.answerHostKey(typed), typed).to.equal(false);
            }
            await tick();
            expect(settled).to.equal(false);
            expect(kind()).to.equal('hostKey');
        });

        it('declining refuses the host', async () => {
            const { answer } = await askHostKey();
            model.declineHostKey();
            expect(await answer).to.equal(undefined);
        });

        it('closes the question when the connection goes away (token cancelled) and answers no', async () => {
            model.chooseHost(hosts[0]);
            const source = new CancellationTokenSource();
            const answer = model.askHostKeyConfirmation(HOST_KEY_REQUEST, source.token);
            await tick();
            expect(kind()).to.equal('hostKey');
            source.cancel();
            expect(await answer).to.equal(undefined);
            expect(model.answerHostKey('yes'), 'a late "yes" has nothing to answer').to.equal(false);
        });

        it('shows the other key types already known, for the man-in-the-middle warning', async () => {
            model.chooseHost(hosts[0]);
            void model.askHostKeyConfirmation({ ...HOST_KEY_REQUEST, knownKeyTypes: ['ssh-rsa'] });
            await tick();
            expect((model.view as { request: { knownKeyTypes?: string[] } }).request.knownKeyTypes).to.deep.equal(['ssh-rsa']);
        });
    });

    describe('changed or revoked host key', () => {
        const changed = { kind: 'changed' as const, host: 'example.com', port: 22, keyType: 'ssh-ed25519', fingerprint: 'SHA256:new', knownFingerprints: ['SHA256:old'] };

        it('is a dead end: the refusal view has no way to accept, whatever is answered', async () => {
            model.chooseHost(hosts[0]);
            await model.notifyHostKeyRefused(changed);
            expect(model.view).to.deep.equal({ kind: 'refused', refusal: changed });

            expect(model.answerHostKey('yes')).to.equal(false);
            expect(model.answerHostKey('SHA256:new')).to.equal(false);
            model.declineHostKey();
            model.answerSecret('yes');
            model.retry();
            expect(model.view, 'nothing moves the refusal on').to.deep.equal({ kind: 'refused', refusal: changed });
            expect(connections, 'and nothing reconnects').to.have.length(1);
        });

        it('keeps the refusal (instead of a bare error) when the connection then fails with it', async () => {
            model.chooseHost(hosts[0]);
            await model.notifyHostKeyRefused(changed);
            connections[0].connection.reject(new Error('REMOTE HOST IDENTIFICATION HAS CHANGED for example.com'));
            await tick();
            expect(kind()).to.equal('refused');
        });

        it('a revoked key is refused the same way', async () => {
            model.chooseHost(hosts[0]);
            await model.notifyHostKeyRefused({ kind: 'revoked', host: 'example.com', port: 22, keyType: 'ssh-ed25519', fingerprint: 'SHA256:new' });
            expect(kind()).to.equal('refused');
            expect(model.answerHostKey('yes')).to.equal(false);
        });

        it('can be left only by going back to the hosts', async () => {
            model.chooseHost(hosts[0]);
            await model.notifyHostKeyRefused(changed);
            model.showHosts();
            expect(kind()).to.equal('hosts');
        });
    });

    describe('passphrase and password', () => {
        it('asks inside the dialog and returns what was typed', async () => {
            model.chooseHost(hosts[0]);
            const answer = model.askInput({ title: 'Enter passphrase for /home/me/.ssh/id_ed25519', secret: true });
            await tick();
            expect(model.view).to.deep.equal({ kind: 'secret', request: { title: 'Enter passphrase for /home/me/.ssh/id_ed25519', secret: true } });
            model.answerSecret('hunter2');
            expect(await answer).to.equal('hunter2');
            expect(kind()).to.equal('connecting');
        });

        it('dismissing it answers undefined', async () => {
            model.chooseHost(hosts[0]);
            const answer = model.askInput({ title: 'Password', secret: true });
            await tick();
            model.answerSecret(undefined);
            expect(await answer).to.equal(undefined);
        });
    });

    describe('cancelling', () => {
        it('refuses the open question, and every later one, and never opens the window', async () => {
            model.chooseHost(hosts[0]);
            const hostKey = model.askHostKeyConfirmation(HOST_KEY_REQUEST);
            await tick();
            model.cancel();
            model.showHosts();
            expect(await hostKey).to.equal(undefined);
            expect(await model.askInput({ title: 'Passphrase', secret: true })).to.equal(undefined);
            expect(await model.askHostKeyConfirmation(HOST_KEY_REQUEST)).to.equal(undefined);
            expect(kind(), 'questions of an abandoned attempt do not take over the dialog').to.equal('hosts');
            expect(connections[0].shouldOpen()).to.equal(false);

            connections[0].connection.resolve();
            await tick();
            expect(connected, 'the abandoned connection does not close the dialog as a success').to.equal(0);
        });

        it('does not show an abandoned attempt\'s failure over what the user is doing now', async () => {
            model.chooseHost(hosts[0]);
            model.cancel();
            model.showForm('x');
            connections[0].connection.reject(new Error('late failure'));
            await tick();
            expect(kind()).to.equal('form');
        });

        it('a new attempt after cancelling is independent of the abandoned one', async () => {
            model.chooseHost(hosts[0]);
            model.cancel();
            model.chooseHost(hosts[2]);
            expect(connections[0].shouldOpen()).to.equal(false);
            expect(connections[1].shouldOpen()).to.equal(true);
            connections[0].connection.reject(new Error('late failure of the first'));
            await tick();
            expect(kind(), 'still connecting to the second').to.equal('connecting');
        });
    });

    describe('progress', () => {
        const connectingProgress = (): unknown => (model.view as { progress?: unknown }).progress;

        it('shows the progress the backend reports in the connecting view', async () => {
            model.chooseHost(hosts[0]);
            expect(connectingProgress()).to.equal(undefined);
            const views: QaapRemoteSshDialogView[] = [];
            model.onDidChangeView(view => views.push(view));
            await model.reportProgress({ step: 'uploading', percent: 63, transferredBytes: 51, totalBytes: 81 });
            expect(model.view).to.deep.equal({
                kind: 'connecting', target: 'deploy@prod',
                progress: { step: 'uploading', percent: 63, transferredBytes: 51, totalBytes: 81 }
            });
            expect(views).to.have.length(1);
        });

        it('keeps the progress while a question is open and shows it again when the question is answered', async () => {
            model.chooseHost(hosts[0]);
            await model.reportProgress({ step: 'identifying' });
            const secret = model.askInput({ title: 'Passphrase', secret: true });
            await tick();
            await model.reportProgress({ step: 'packaging' });
            expect(kind(), 'progress does not take over a question').to.equal('secret');
            model.answerSecret('pw');
            await secret;
            expect(model.view).to.deep.equal({ kind: 'connecting', target: 'deploy@prod', progress: { step: 'packaging' } });
        });

        it('ignores progress when no attempt runs', async () => {
            await model.reportProgress({ step: 'uploading', percent: 5 });
            expect(kind()).to.equal('hosts');
        });

        it('ignores the progress of an attempt the user cancelled', async () => {
            model.chooseHost(hosts[0]);
            model.cancel();
            model.showHosts();
            await model.reportProgress({ step: 'uploading', percent: 40 });
            expect(kind()).to.equal('hosts');
            model.showForm('x');
            await model.reportProgress({ step: 'uploading', percent: 41 });
            expect(kind()).to.equal('form');
        });

        it('ignores progress after the attempt failed or finished', async () => {
            model.chooseHost(hosts[0]);
            connections[0].connection.reject(new Error('boom'));
            await tick();
            await model.reportProgress({ step: 'starting' });
            expect(model.view).to.deep.equal({ kind: 'error', message: 'boom' });
            model.retry();
            connections[1].connection.resolve();
            await tick();
            await model.reportProgress({ step: 'starting' });
            expect(connected).to.equal(1);
        });

        it('starts every attempt without the progress of the previous one', async () => {
            model.chooseHost(hosts[0]);
            await model.reportProgress({ step: 'uploading', percent: 90 });
            connections[0].connection.reject(new Error('lost'));
            await tick();
            model.retry();
            expect(model.view).to.deep.equal({ kind: 'connecting', target: 'deploy@prod' });
        });
    });

    it('refuses questions when no attempt is running', async () => {
        expect(await model.askHostKeyConfirmation(HOST_KEY_REQUEST)).to.equal(undefined);
        expect(await model.askInput({ title: 'x', secret: true })).to.equal(undefined);
        expect(kind()).to.equal('hosts');
    });
});
