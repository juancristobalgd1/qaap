// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as dns from 'node:dns';
import * as net from 'node:net';
import { QaapRemoteSshUnreachableReason } from '../common/qaap-remote-ssh-protocol';
import { QaapRemoteSshAddressClassifier } from './qaap-remote-ssh-address-classifier';
import type { QaapRemoteSshPlatformAddresses } from './qaap-remote-ssh-platform-addresses';
import { QaapRemoteSshProxyCredential, QaapRemoteSshProxyCredentialValue } from './qaap-remote-ssh-proxy-credential';

/** A transport failure with a stable, secret-free reason. */
export class QaapRemoteSshTransportError extends Error {
    constructor(readonly reason: QaapRemoteSshUnreachableReason, message?: string) {
        super(message ?? reason);
        this.name = 'QaapRemoteSshTransportError';
    }
}

export interface QaapRemoteSshTransportTarget {
    readonly host: string;
    readonly port: number;
}

/** Opens the byte stream an SSH client then speaks over. */
export interface QaapRemoteSshTransport {
    open(target: QaapRemoteSshTransportTarget): Promise<net.Socket>;
}

export type QaapRemoteSshResolver = (host: string) => Promise<readonly string[]>;

const MAX_PROXY_RESPONSE_HEAD = 8 * 1024;

/**
 * Shared by both transports: refuses a target whose address is not public BEFORE a socket is opened (DNS rebinding:
 * the name is resolved here, every address is classified, and a single non-public one refuses the whole name).
 */
export class QaapRemoteSshAddressGuard {

    constructor(
        protected readonly classifier: QaapRemoteSshAddressClassifier,
        protected readonly resolve: QaapRemoteSshResolver = QaapRemoteSshAddressGuard.systemResolver,
        /** The platform's own addresses and the operator's block list (`QAAP_REMOTE_SSH_BLOCKED_ADDRESSES`); only known on the control plane. */
        protected readonly platformAddresses?: QaapRemoteSshPlatformAddresses,
    ) { }

    static readonly systemResolver: QaapRemoteSshResolver = async host =>
        (await dns.promises.lookup(host, { all: true, verbatim: true })).map(entry => entry.address);

    /**
     * The addresses a connection to `host` may use. A literal address must itself be public. For a name, `undefined`
     * means "it does not resolve HERE" (a tenant on a private network has no DNS of its own, the proxy resolves);
     * the caller decides whether that is acceptable.
     */
    async check(host: string): Promise<readonly string[] | undefined> {
        if (net.isIP(host) !== 0) {
            return [this.requirePublic(host)];
        }
        let addresses: readonly string[];
        try {
            addresses = await this.resolve(host);
        } catch {
            return undefined;
        }
        if (addresses.length === 0) {
            return undefined;
        }
        const resolved: string[] = [];
        for (const address of addresses) {
            resolved.push(this.requirePublic(address));
        }
        return resolved;
    }

    /** The canonical address when it is public, not the platform's own and not on the operator's block list; otherwise throws `blocked-address`. */
    protected requirePublic(address: string): string {
        const verdict = this.classifier.classify(address);
        if (verdict.kind !== 'public' || this.platformAddresses?.check(verdict.address)) {
            throw new QaapRemoteSshTransportError('blocked-address');
        }
        return verdict.address;
    }
}

export interface QaapRemoteSshProxyTransportOptions {
    readonly proxyHost: string;
    readonly proxyPort: number;
    readonly credential: QaapRemoteSshProxyCredentialValue;
    readonly guard: QaapRemoteSshAddressGuard;
    readonly connectTimeoutMs?: number;
}

/**
 * Production transport: an HTTP `CONNECT host:22` to the SSH listener of the tenant's own Squid proxy, with its
 * proxy-auth credential. The proxy is the egress control (only registered servers, never a private address); this
 * class adds the early classification of the address so a bad target is refused without even asking the proxy.
 *
 * The tenant has no direct route to the internet, so a host NAME is usually not resolvable here: the proxy
 * resolves it, and its `private_or_special_dst` rule is then the barrier against DNS rebinding.
 */
export class QaapRemoteSshProxyTransport implements QaapRemoteSshTransport {

    constructor(protected readonly options: QaapRemoteSshProxyTransportOptions) { }

    async open(target: QaapRemoteSshTransportTarget): Promise<net.Socket> {
        await this.options.guard.check(target.host);
        const timeoutMs = this.options.connectTimeoutMs ?? 10_000;
        const socket = await this.connect(this.options.proxyHost, this.options.proxyPort, timeoutMs);
        try {
            await this.tunnel(socket, target, timeoutMs);
        } catch (error) {
            socket.destroy();
            throw error;
        }
        return socket;
    }

    protected connect(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
        return new Promise((resolve, reject) => {
            const socket = net.connect({ host, port });
            const timer = setTimeout(() => {
                socket.destroy();
                reject(new QaapRemoteSshTransportError('timeout'));
            }, timeoutMs);
            socket.once('connect', () => {
                clearTimeout(timer);
                socket.removeAllListeners('error');
                resolve(socket);
            });
            socket.once('error', error => {
                clearTimeout(timer);
                socket.destroy();
                // The thing that is down here is the proxy, not the user's server: say so.
                reject(new QaapRemoteSshTransportError((error as NodeJS.ErrnoException).code === 'ECONNREFUSED' ? 'refused' : 'unreachable'));
            });
        });
    }

    protected tunnel(socket: net.Socket, target: QaapRemoteSshTransportTarget, timeoutMs: number): Promise<void> {
        const authority = net.isIPv6(target.host) ? `[${target.host}]:${target.port}` : `${target.host}:${target.port}`;
        return new Promise((resolve, reject) => {
            let head = Buffer.alloc(0);
            const cleanup = (): void => {
                clearTimeout(timer);
                socket.off('data', onData);
                socket.off('error', onError);
                socket.off('close', onClose);
            };
            const fail = (reason: QaapRemoteSshUnreachableReason): void => {
                cleanup();
                reject(new QaapRemoteSshTransportError(reason));
            };
            const timer = setTimeout(() => fail('timeout'), timeoutMs);
            const onError = (): void => fail('unreachable');
            const onClose = (): void => fail('unreachable');
            const onData = (chunk: Buffer): void => {
                head = Buffer.concat([head, chunk]);
                const end = head.indexOf('\r\n\r\n');
                if (end < 0) {
                    if (head.length > MAX_PROXY_RESPONSE_HEAD) {
                        fail('protocol');
                    }
                    return;
                }
                const status = /^HTTP\/1\.[01] (\d{3})/.exec(head.subarray(0, end).toString('latin1'));
                if (!status) {
                    fail('protocol');
                    return;
                }
                const code = Number(status[1]);
                if (code !== 200) {
                    fail(code === 407 ? 'proxy-auth' : code === 403 ? 'proxy-denied' : 'unreachable');
                    return;
                }
                const rest = head.subarray(end + 4);
                cleanup();
                // Removing our 'data' listener leaves the socket flowing, and ssh2 attaches its own only after an async
                // crypto init: a banner arriving in between would be emitted to nobody and lost (the handshake then
                // hangs). Pause until ssh2 calls `sock.resume()` itself.
                socket.pause();
                if (rest.length > 0) {
                    // The server speaks first: whatever arrived with the 200 belongs to the SSH client.
                    socket.unshift(rest);
                }
                resolve();
            };
            socket.on('data', onData);
            socket.on('error', onError);
            socket.on('close', onClose);
            socket.write([
                `CONNECT ${authority} HTTP/1.1`,
                `Host: ${authority}`,
                `Proxy-Authorization: ${QaapRemoteSshProxyCredential.basicAuthorization(this.options.credential)}`,
                'User-Agent: qaaq-remote-ssh',
                '',
                '',
            ].join('\r\n'));
        });
    }
}

export interface QaapRemoteSshDirectTransportOptions {
    readonly guard: QaapRemoteSshAddressGuard;
    readonly connectTimeoutMs?: number;
    /**
     * Skips the address check. Only for tests that talk to a server on localhost; the constructor refuses it (and the
     * direct transport altogether) when `NODE_ENV` is `production`.
     */
    readonly skipAddressCheck?: boolean;
}

/**
 * Development and test transport: connects straight to the server (no proxy). It is never selected in a hosted
 * deployment, where the tenant has no route out; it refuses to exist under `NODE_ENV=production`. The name is
 * resolved here and the connection goes to the classified address, so what was checked is what is used.
 */
export class QaapRemoteSshDirectTransport implements QaapRemoteSshTransport {

    constructor(protected readonly options: QaapRemoteSshDirectTransportOptions) {
        if (process.env.NODE_ENV === 'production') {
            throw new Error('The direct SSH transport is not available in production.');
        }
    }

    async open(target: QaapRemoteSshTransportTarget): Promise<net.Socket> {
        let address = target.host;
        if (!this.options.skipAddressCheck) {
            const resolved = await this.options.guard.check(target.host);
            if (!resolved || resolved.length === 0) {
                throw new QaapRemoteSshTransportError('unreachable');
            }
            address = resolved[0];
        }
        const timeoutMs = this.options.connectTimeoutMs ?? 10_000;
        return new Promise((resolve, reject) => {
            const socket = net.connect({ host: address, port: target.port });
            const timer = setTimeout(() => {
                socket.destroy();
                reject(new QaapRemoteSshTransportError('timeout'));
            }, timeoutMs);
            socket.once('connect', () => {
                clearTimeout(timer);
                socket.removeAllListeners('error');
                resolve(socket);
            });
            socket.once('error', error => {
                clearTimeout(timer);
                socket.destroy();
                reject(new QaapRemoteSshTransportError((error as NodeJS.ErrnoException).code === 'ECONNREFUSED' ? 'refused' : 'unreachable'));
            });
        });
    }
}
