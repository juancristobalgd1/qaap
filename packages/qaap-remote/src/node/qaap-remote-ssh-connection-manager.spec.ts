// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as net from 'node:net';
import { QaapRemoteSshHostKeyPin } from '../common/qaap-remote-ssh-protocol';
import { QaapRemoteHostKeyPolicy } from './qaap-remote-host-key';
import { QaapRemotePinnedHostKeyVerifier } from './qaap-remote-pinned-host-key-verifier';
import { QaapRemoteSshAddressClassifier } from './qaap-remote-ssh-address-classifier';
import { QaapRemoteSshCircuitBreaker, QAAP_REMOTE_SSH_CIRCUIT_WINDOW_MS } from './qaap-remote-ssh-circuit-breaker';
import { QaapRemoteSshConnectionManager, QaapRemoteSshConnectRequest } from './qaap-remote-ssh-connection-manager';
import { QaapRemoteSshKeyService } from './qaap-remote-ssh-key-service';
import { QaapRemoteSshAddressGuard, QaapRemoteSshDirectTransport, QaapRemoteSshProxyTransport } from './qaap-remote-ssh-transport';
import { QaapRemoteSshProxyCredential } from './qaap-remote-ssh-proxy-credential';
import { QaapRemoteSshTestServer } from './test/qaap-remote-ssh-test-server';

describe('QaapRemoteSshConnectionManager', function (): void {
    this.timeout(20_000);

    const policy = new QaapRemoteHostKeyPolicy();
    const keys = new QaapRemoteSshKeyService();
    const HOST_ID = '11111111-2222-4333-8444-555555555555';
    const servers: QaapRemoteSshTestServer[] = [];
    const sockets: net.Server[] = [];

    afterEach(async () => {
        await Promise.all(servers.splice(0).map(server => server.stop()));
        await Promise.all(sockets.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    });

    const userKey = keys.generate();
    const publicLine = (pair = userKey): string => keys.publicKey(pair);

    const startServer = async (authorized: readonly string[] = [publicLine()], hostKey?: { private: string; public: string }): Promise<QaapRemoteSshTestServer> => {
        const server = await QaapRemoteSshTestServer.start({ authorizedKeys: authorized, ident: 'qaap-test-sshd_9.9', hostKey });
        servers.push(server);
        return server;
    };

    const directManager = (breaker?: QaapRemoteSshCircuitBreaker, extra: { handshakeTimeoutMs?: number; overallTimeoutMs?: number } = {}): QaapRemoteSshConnectionManager =>
        new QaapRemoteSshConnectionManager({
            transport: new QaapRemoteSshDirectTransport({
                guard: new QaapRemoteSshAddressGuard(new QaapRemoteSshAddressClassifier()),
                skipAddressCheck: true,
                connectTimeoutMs: 2_000,
            }),
            policy,
            breaker,
            ...extra,
        });

    const requestFor = (server: { port: number }, pair = userKey): QaapRemoteSshConnectRequest => ({
        owner: 'alice',
        hostId: HOST_ID,
        host: '127.0.0.1',
        port: server.port,
        username: 'deploy',
        privateKey: Buffer.from(pair.privateKey, 'utf8'),
    });

    const pinOf = (server: QaapRemoteSshTestServer): QaapRemoteSshHostKeyPin => ({
        algorithm: 'ssh-ed25519',
        fingerprint: policy.fingerprint(server.hostKeyBlob),
    });

    const run = (manager: QaapRemoteSshConnectionManager, request: QaapRemoteSshConnectRequest, pin?: QaapRemoteSshHostKeyPin): ReturnType<QaapRemoteSshConnectionManager['test']> =>
        manager.test(request, new QaapRemotePinnedHostKeyVerifier(policy, pin), pin);

    it('stops at a host key nobody confirmed, reports its fingerprint and offers no credential', async () => {
        const server = await startServer();
        const outcome = await run(directManager(), requestFor(server));
        expect(outcome).to.deep.equal({ kind: 'host-key-unconfirmed', hostKey: pinOf(server) });
        expect(server.authMethods).to.deep.equal([]);
    });

    it('authenticates against the confirmed key and reports the server version', async () => {
        const server = await startServer();
        const outcome = await run(directManager(), requestFor(server), pinOf(server));
        expect(outcome).to.deep.equal({ kind: 'ok', hostKey: pinOf(server), serverVersion: 'qaap-test-sshd_9.9' });
        // Public key only: never `none`, password or keyboard-interactive.
        expect(server.authMethods.every(method => method === 'publickey')).to.equal(true);
    });

    it('blocks a changed host key before any credential is offered', async () => {
        const original = await startServer();
        const pin = pinOf(original);
        const reinstalled = await startServer();
        const outcome = await run(directManager(), requestFor(reinstalled), pin);
        expect(outcome).to.deep.equal({ kind: 'host-key-changed', expected: pin, presented: pinOf(reinstalled) });
        expect(reinstalled.authMethods).to.deep.equal([]);
    });

    it('reports a rejected key once and never tries anything else', async () => {
        const server = await startServer([publicLine(keys.generate())]);
        const outcome = await run(directManager(), requestFor(server), pinOf(server));
        expect(outcome).to.deep.equal({ kind: 'auth-rejected', hostKey: pinOf(server) });
        expect(server.authMethods.length).to.be.greaterThan(0);
        expect(server.authMethods.every(method => method === 'publickey')).to.equal(true);
        // One key was offered (a probe and a signed attempt at most): far below the ceiling of 3 attempts.
        expect(server.authMethods.length).to.be.at.most(3);
    });

    it('only asks for the pinned host key algorithm once one is confirmed', () => {
        expect(policy.serverHostKeyAlgorithms({ algorithm: 'ssh-ed25519', fingerprint: `SHA256:${'A'.repeat(43)}` })).to.deep.equal(['ssh-ed25519']);
        expect(policy.serverHostKeyAlgorithms(undefined)[0]).to.equal('ssh-ed25519');
    });

    it('wipes the private key buffer it was given', async () => {
        const server = await startServer();
        const request = requestFor(server);
        await run(directManager(), request, pinOf(server));
        expect(request.privateKey.every(byte => byte === 0)).to.equal(true);
    });

    it('cuts a server off after 5 failures in an hour and stops dialling it', async () => {
        const server = await startServer([publicLine(keys.generate())]);
        let now = 1_000_000;
        const breaker = new QaapRemoteSshCircuitBreaker(() => now);
        const manager = directManager(breaker);
        const pin = pinOf(server);
        for (let attempt = 0; attempt < 5; attempt++) {
            expect((await run(manager, requestFor(server), pin)).kind).to.equal('auth-rejected');
        }
        const connectionsBefore = server.connections;
        const blocked = await run(manager, requestFor(server), pin);
        expect(blocked.kind).to.equal('circuit-open');
        expect(blocked.kind === 'circuit-open' && blocked.retryAfterSeconds).to.be.greaterThan(0);
        expect(server.connections).to.equal(connectionsBefore);
        // An hour later the oldest failure has aged out and the server is dialled again.
        now += QAAP_REMOTE_SSH_CIRCUIT_WINDOW_MS + 1;
        expect((await run(manager, requestFor(server), pin)).kind).to.equal('auth-rejected');
    });

    it('does not count the first contact (host key to confirm) as a failure, and a success closes the circuit', async () => {
        const server = await startServer();
        const manager = directManager();
        for (let attempt = 0; attempt < 8; attempt++) {
            expect((await run(manager, requestFor(server))).kind).to.equal('host-key-unconfirmed');
        }
        const wrong = await startServer([publicLine(keys.generate())]);
        const pin = pinOf(wrong);
        for (let attempt = 0; attempt < 4; attempt++) {
            await run(manager, requestFor(wrong), pin);
        }
        // A good connection (same owner and host id) resets the history.
        const good = await startServer();
        expect((await run(manager, requestFor(good), pinOf(good))).kind).to.equal('ok');
        expect((await run(manager, requestFor(wrong), pin)).kind).to.equal('auth-rejected');
    });

    it('gives up on a server that accepts the connection and never answers', async () => {
        const silent = net.createServer(socket => {
            socket.on('error', () => undefined);
            // Read (and ignore) what the client sends, so the client closing the connection is noticed.
            socket.resume();
        });
        sockets.push(silent);
        await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve));
        const port = (silent.address() as net.AddressInfo).port;
        const started = Date.now();
        const outcome = await run(directManager(undefined, { handshakeTimeoutMs: 300, overallTimeoutMs: 3_000 }), requestFor({ port }));
        expect(outcome).to.deep.equal({ kind: 'unreachable', reason: 'timeout' });
        expect(Date.now() - started).to.be.lessThan(4_000);
    });

    it('reports a closed port as refused', async () => {
        const closed = net.createServer();
        await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve));
        const port = (closed.address() as net.AddressInfo).port;
        await new Promise<void>(resolve => closed.close(() => resolve()));
        expect(await run(directManager(), requestFor({ port }))).to.deep.equal({ kind: 'unreachable', reason: 'refused' });
    });

    it('reports a server that does not speak SSH', async () => {
        const text = net.createServer(socket => {
            socket.on('error', () => undefined);
            // Read what the client sends, so the server side notices the client closing (otherwise `close()` never finishes).
            socket.resume();
            socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        });
        sockets.push(text);
        await new Promise<void>(resolve => text.listen(0, '127.0.0.1', resolve));
        const outcome = await run(directManager(undefined, { handshakeTimeoutMs: 1_000 }), requestFor({ port: (text.address() as net.AddressInfo).port }));
        expect(outcome.kind).to.equal('unreachable');
    });

    it('answers "busy" to a second connection to the same server while one is running', async () => {
        const server = await startServer();
        const manager = directManager();
        const first = run(manager, requestFor(server), pinOf(server));
        const second = await run(manager, requestFor(server), pinOf(server));
        expect(second).to.deep.equal({ kind: 'busy' });
        expect((await first).kind).to.equal('ok');
    });

    it('refuses a non-public address before opening any socket (guard)', async () => {
        const manager = new QaapRemoteSshConnectionManager({
            transport: new QaapRemoteSshDirectTransport({ guard: new QaapRemoteSshAddressGuard(new QaapRemoteSshAddressClassifier()) }),
            policy,
        });
        const outcome = await run(manager, { ...requestFor({ port: 22 }), host: '169.254.169.254' });
        expect(outcome).to.deep.equal({ kind: 'unreachable', reason: 'blocked-address' });
    });

    describe('through the egress proxy transport', () => {

        const credential = QaapRemoteSshProxyCredential.derive('s'.repeat(40));

        /** A minimal CONNECT proxy: checks the credential, then tunnels to the test server. */
        interface FakeProxy {
            readonly port: number;
            readonly requests: { readonly line: string; readonly authorization: string | undefined }[];
        }

        const startProxy = async (target: { port: number }, behaviour: 'allow' | 'deny' = 'allow'): Promise<FakeProxy> => {
            const requests: FakeProxy['requests'][number][] = [];
            const proxy = net.createServer(client => {
                client.on('error', () => undefined);
                let buffered = Buffer.alloc(0);
                const onData = (chunk: Buffer): void => {
                    buffered = Buffer.concat([buffered, chunk]);
                    const end = buffered.indexOf('\r\n\r\n');
                    if (end < 0) {
                        return;
                    }
                    client.off('data', onData);
                    const head = buffered.subarray(0, end).toString('latin1').split('\r\n');
                    const authorization = head.find(line => /^proxy-authorization:/i.test(line))?.split(': ')[1];
                    requests.push({ line: head[0], authorization });
                    if (authorization !== QaapRemoteSshProxyCredential.basicAuthorization(credential)) {
                        client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
                        return;
                    }
                    if (behaviour === 'deny') {
                        client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
                        return;
                    }
                    const upstream = net.connect(target.port, '127.0.0.1');
                    upstream.on('error', () => client.destroy());
                    upstream.on('connect', () => {
                        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
                        upstream.pipe(client);
                        client.pipe(upstream);
                    });
                    client.on('close', () => upstream.destroy());
                };
                client.on('data', onData);
            });
            sockets.push(proxy);
            await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
            return { port: (proxy.address() as net.AddressInfo).port, requests };
        };

        const proxied = (proxyPort: number, secret = 's'.repeat(40), resolver = async (): Promise<string[]> => { throw new Error('no dns in the tenant'); }): QaapRemoteSshConnectionManager =>
            new QaapRemoteSshConnectionManager({
                transport: new QaapRemoteSshProxyTransport({
                    proxyHost: '127.0.0.1',
                    proxyPort,
                    credential: QaapRemoteSshProxyCredential.derive(secret),
                    guard: new QaapRemoteSshAddressGuard(new QaapRemoteSshAddressClassifier(), resolver),
                    connectTimeoutMs: 2_000,
                }),
                policy,
            });

        const named = (server: { port: number }): QaapRemoteSshConnectRequest => ({ ...requestFor(server), host: 'ssh.example.com', port: 22 });

        it('opens the tunnel with CONNECT host:22 and the proxy credential, then speaks SSH over it', async () => {
            const server = await startServer();
            const proxy = await startProxy(server);
            const manager = proxied(proxy.port);
            const outcome = await run(manager, named(server), pinOf(server));
            expect(outcome.kind).to.equal('ok');
            expect(proxy.requests).to.have.length(1);
            expect(proxy.requests[0].line).to.equal('CONNECT ssh.example.com:22 HTTP/1.1');
            expect(proxy.requests[0].authorization).to.equal(QaapRemoteSshProxyCredential.basicAuthorization(credential));
        });

        it('reports a refused proxy credential as a proxy problem, not as the server failing', async () => {
            const server = await startServer();
            const proxy = await startProxy(server);
            const manager = proxied(proxy.port, 'x'.repeat(40));
            const results: string[] = [];
            for (let attempt = 0; attempt < 7; attempt++) {
                const outcome = await run(manager, named(server), pinOf(server));
                results.push(outcome.kind === 'unreachable' ? outcome.reason : outcome.kind);
            }
            // Never "circuit-open": a deployment problem must not lock the user's server out.
            expect(results.every(result => result === 'proxy-auth')).to.equal(true);
        });

        it('reports a target the proxy does not allow', async () => {
            const server = await startServer();
            const proxy = await startProxy(server, 'deny');
            expect(await run(proxied(proxy.port), named(server), pinOf(server))).to.deep.equal({ kind: 'unreachable', reason: 'proxy-denied' });
        });

        it('never reaches the proxy for a non-public literal address', async () => {
            const server = await startServer();
            const proxy = await startProxy(server);
            const outcome = await run(proxied(proxy.port), { ...named(server), host: '10.0.0.5' }, pinOf(server));
            expect(outcome).to.deep.equal({ kind: 'unreachable', reason: 'blocked-address' });
            expect(proxy.requests).to.have.length(0);
        });

        it('refuses a name that resolves to a private address (DNS rebinding) without asking the proxy', async () => {
            const server = await startServer();
            const proxy = await startProxy(server);
            const manager = proxied(proxy.port, 's'.repeat(40), async () => ['93.184.216.34', '169.254.169.254']);
            expect(await run(manager, named(server), pinOf(server))).to.deep.equal({ kind: 'unreachable', reason: 'blocked-address' });
            expect(proxy.requests).to.have.length(0);
        });

        it('reports a proxy that is down', async () => {
            const closed = net.createServer();
            await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve));
            const port = (closed.address() as net.AddressInfo).port;
            await new Promise<void>(resolve => closed.close(() => resolve()));
            const outcome = await run(proxied(port), named({ port: 1 }));
            expect(outcome).to.deep.equal({ kind: 'unreachable', reason: 'refused' });
        });
    });

    it('refuses to build the direct transport in production', () => {
        const saved = process.env.NODE_ENV;
        process.env.NODE_ENV = 'production';
        try {
            expect(() => new QaapRemoteSshDirectTransport({ guard: new QaapRemoteSshAddressGuard(new QaapRemoteSshAddressClassifier()) })).to.throw(/production/);
        } finally {
            if (saved === undefined) {
                delete process.env.NODE_ENV;
            } else {
                process.env.NODE_ENV = saved;
            }
        }
    });
});
