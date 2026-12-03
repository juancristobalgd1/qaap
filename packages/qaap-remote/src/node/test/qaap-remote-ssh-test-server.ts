// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { timingSafeEqual } from 'node:crypto';
import * as net from 'node:net';
import { Connection, Server, utils } from 'ssh2';

export interface QaapRemoteSshTestServerOptions {
    /** Public keys (`<type> <base64>`) that may authenticate. Default: none. */
    readonly authorizedKeys?: readonly string[];
    /** Software name in the identification string (`SSH-2.0-<ident>`). */
    readonly ident?: string;
    /** Reuse a host key pair (to simulate a server that was reinstalled, pass a different one). */
    readonly hostKey?: { readonly private: string; readonly public: string };
}

/**
 * A real SSH server (the `ssh2` server side) on localhost for the connection specs: it presents an ed25519 host key,
 * accepts public-key authentication for the keys it is given and records what the clients tried.
 */
export class QaapRemoteSshTestServer {

    /** Methods clients attempted, in order (`publickey` appears once per probe and once per signed attempt). */
    readonly authMethods: string[] = [];
    connections = 0;
    protected readonly clients = new Set<Connection>();

    protected constructor(
        protected readonly server: Server,
        readonly port: number,
        /** The raw host key blob a client sees (what `hostVerifier` receives). */
        readonly hostKeyBlob: Buffer,
        readonly hostKey: { readonly private: string; readonly public: string },
    ) { }

    /**
     * A fresh ed25519 pair that `ssh2` can read back. Its generator writes about one ed25519 key in 200 in a form its
     * own parser rejects ("Malformed OpenSSH private key"), which made the specs fail at random; production draws again
     * the same way (`QaapRemoteSshKeyService.generate`).
     */
    static generateHostKey(): { readonly private: string; readonly public: string } {
        for (let attempt = 0; attempt < 20; attempt++) {
            const pair = utils.generateKeyPairSync('ed25519');
            if (!(utils.parseKey(pair.private) instanceof Error) && !(utils.parseKey(pair.public) instanceof Error)) {
                return { private: pair.private, public: pair.public };
            }
        }
        throw new Error('ssh2 kept generating unreadable ed25519 keys');
    }

    static async start(options: QaapRemoteSshTestServerOptions = {}): Promise<QaapRemoteSshTestServer> {
        const hostKey = options.hostKey ?? QaapRemoteSshTestServer.generateHostKey();
        const allowed = (options.authorizedKeys ?? []).map(line => {
            const parsed = utils.parseKey(line);
            if (parsed instanceof Error) {
                throw parsed;
            }
            return Array.isArray(parsed) ? parsed[0] : parsed;
        });
        let instance: QaapRemoteSshTestServer | undefined;
        const server = new Server({ hostKeys: [hostKey.private], ident: options.ident ?? 'qaap-test-sshd_1.0' }, client => {
            if (instance) {
                instance.connections++;
                instance.clients.add(client);
                client.on('close', () => instance!.clients.delete(client));
            }
            client.on('error', () => undefined);
            client.on('authentication', context => {
                instance?.authMethods.push(context.method);
                if (context.method === 'publickey') {
                    const match = allowed.find(key => key.type === context.key.algo && key.getPublicSSH().length === context.key.data.length
                        && timingSafeEqual(key.getPublicSSH(), context.key.data));
                    if (match && (!context.signature || match.verify(context.blob as Buffer, context.signature, context.hashAlgo) === true)) {
                        context.accept();
                        return;
                    }
                }
                context.reject(['publickey']);
            });
            client.on('ready', () => {
                client.on('session', accept => {
                    accept().on('exec', (acceptExec, _reject, _info) => {
                        const stream = acceptExec();
                        stream.exit(0);
                        stream.end();
                    });
                });
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as net.AddressInfo).port;
        const parsedHost = utils.parseKey(hostKey.public);
        if (parsedHost instanceof Error) {
            throw parsedHost;
        }
        const blob = (Array.isArray(parsedHost) ? parsedHost[0] : parsedHost).getPublicSSH();
        instance = new QaapRemoteSshTestServer(server, port, blob, hostKey);
        return instance;
    }

    async stop(): Promise<void> {
        for (const client of this.clients) {
            client.end();
        }
        await new Promise<void>(resolve => this.server.close(() => resolve()));
    }
}
