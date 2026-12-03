// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { ConnectConfig } from 'ssh2';
import { Client } from 'ssh2';
import type * as net from 'node:net';
import {
    QaapRemoteSshConnectOutcome,
    QaapRemoteSshHostKeyPin,
    QaapRemoteSshUnreachableReason,
} from '../common/qaap-remote-ssh-protocol';
import { QaapRemoteHostKeyDecision, QaapRemoteHostKeyPolicy, QaapRemoteHostKeyVerifier } from './qaap-remote-host-key';
import { QaapRemoteSshCircuitBreaker } from './qaap-remote-ssh-circuit-breaker';
import { QaapRemoteSshTransport, QaapRemoteSshTransportError } from './qaap-remote-ssh-transport';

/** Authentication attempts per connection. There is one key and no passwords, so one attempt is all there is. */
export const QAAP_REMOTE_SSH_MAX_AUTH_ATTEMPTS = 3;

export interface QaapRemoteSshConnectRequest {
    /** Normalized login of the owner. */
    readonly owner: string;
    /** The owner's GitHub account id, handed to the host-key verifier (the registry-backed one needs it). */
    readonly ownerGithubId?: number;
    readonly hostId: string;
    readonly host: string;
    readonly port: number;
    readonly username: string;
    /** The private key. The manager wipes this buffer when the handshake is over; the caller must not reuse it. */
    readonly privateKey: Buffer;
}

export interface QaapRemoteSshConnectionManagerOptions {
    readonly transport: QaapRemoteSshTransport;
    readonly policy: QaapRemoteHostKeyPolicy;
    readonly breaker?: QaapRemoteSshCircuitBreaker;
    /** Handshake and authentication budget once the transport is up (default 15 s). */
    readonly handshakeTimeoutMs?: number;
    /** Hard cap on the whole attempt, transport included (default 30 s). */
    readonly overallTimeoutMs?: number;
}

/** What the server called itself before the key exchange: `SSH-2.0-<software>[ <comments>]`. */
function readServerVersion(socket: net.Socket): () => string | undefined {
    let seen = Buffer.alloc(0);
    let version: string | undefined;
    const onData = (chunk: Buffer): void => {
        if (version !== undefined || seen.length > 4096) {
            socket.off('data', onData);
            return;
        }
        seen = Buffer.concat([seen, chunk]);
        const match = /(?:^|\n)SSH-2\.0-([\x20-\x7e]{1,80})\r?\n/.exec(seen.toString('latin1'));
        if (match) {
            // Printable ASCII only and at most 64 characters: it is text a third-party server chose.
            version = match[1].trim().slice(0, 64);
            socket.off('data', onData);
        }
    };
    // Prepended so it sees the first bytes without consuming them: ssh2 reads the same stream.
    socket.prependListener('data', onData);
    return () => version;
}

/**
 * Opens SSH connections from a tenant backend (F2b-1: the connection test; F2b-2 reuses it for the terminal).
 *
 * - The socket comes from a {@link QaapRemoteSshTransport}: an HTTP `CONNECT` to the tenant's own Squid SSH listener in
 *   production.
 * - The host key goes through a {@link QaapRemoteHostKeyVerifier} (TOFU) BEFORE any credential is offered: a key nobody
 *   confirmed, or one that is not the confirmed key, aborts the connection and reports the fingerprint. The offered
 *   algorithms come from {@link QaapRemoteHostKeyPolicy.serverHostKeyAlgorithms}.
 * - One public-key attempt, no passwords, no automatic retries. Timeouts bound the handshake and the whole attempt.
 * - A circuit per server stops dialling after 5 failures in an hour; only one connection per server at a time.
 * - Nothing here logs: not the key, not the host, not the proxy credential. Outcomes carry stable codes and public
 *   fingerprints only.
 */
export class QaapRemoteSshConnectionManager {

    protected readonly transport: QaapRemoteSshTransport;
    protected readonly policy: QaapRemoteHostKeyPolicy;
    protected readonly breaker: QaapRemoteSshCircuitBreaker;
    protected readonly handshakeTimeoutMs: number;
    protected readonly overallTimeoutMs: number;
    protected readonly inFlight = new Set<string>();

    constructor(options: QaapRemoteSshConnectionManagerOptions) {
        this.transport = options.transport;
        this.policy = options.policy;
        this.breaker = options.breaker ?? new QaapRemoteSshCircuitBreaker();
        this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 15_000;
        this.overallTimeoutMs = options.overallTimeoutMs ?? 30_000;
    }

    /**
     * Connects, authenticates and disconnects. Never rejects: every way it can end is an outcome. The private key
     * buffer is wiped before this returns.
     */
    async test(request: QaapRemoteSshConnectRequest, verifier: QaapRemoteHostKeyVerifier, pinned?: QaapRemoteSshHostKeyPin): Promise<QaapRemoteSshConnectOutcome> {
        const key = `${request.owner}/${request.hostId}`;
        try {
            const retryAfterSeconds = this.breaker.retryAfterSeconds(key);
            if (retryAfterSeconds !== undefined) {
                return { kind: 'circuit-open', retryAfterSeconds };
            }
            if (this.inFlight.has(key)) {
                return { kind: 'busy' };
            }
            this.inFlight.add(key);
            try {
                const outcome = await this.attempt(request, verifier, pinned);
                this.account(key, outcome);
                return outcome;
            } finally {
                this.inFlight.delete(key);
            }
        } finally {
            request.privateKey.fill(0);
        }
    }

    /** Forgets the failure history of a server (deleted, or its key or fingerprint was replaced on purpose). */
    reset(owner: string, hostId: string): void {
        this.breaker.reset(`${owner}/${hostId}`);
    }

    protected account(key: string, outcome: QaapRemoteSshConnectOutcome): void {
        switch (outcome.kind) {
            case 'ok':
                this.breaker.recordSuccess(key);
                break;
            case 'auth-rejected':
            case 'host-key-changed':
                this.breaker.recordFailure(key);
                break;
            case 'unreachable':
                // A proxy that refuses us or an address Qaaq refuses is not the server failing.
                if (outcome.reason !== 'proxy-auth' && outcome.reason !== 'proxy-denied' && outcome.reason !== 'blocked-address') {
                    this.breaker.recordFailure(key);
                }
                break;
            default:
                // `host-key-unconfirmed` is the normal first contact, not a failure.
                break;
        }
    }

    protected async attempt(request: QaapRemoteSshConnectRequest, verifier: QaapRemoteHostKeyVerifier, pinned: QaapRemoteSshHostKeyPin | undefined): Promise<QaapRemoteSshConnectOutcome> {
        const deadline = Date.now() + this.overallTimeoutMs;
        let socket: net.Socket;
        try {
            socket = await this.withDeadline(this.transport.open({ host: request.host, port: request.port }), deadline);
        } catch (error) {
            return { kind: 'unreachable', reason: error instanceof QaapRemoteSshTransportError ? error.reason : 'unreachable' };
        }
        const serverVersion = readServerVersion(socket);
        return new Promise<QaapRemoteSshConnectOutcome>(resolve => {
            const client = new Client();
            let decision: QaapRemoteHostKeyDecision | undefined;
            let settled = false;
            let authAttempts = 0;
            const keys: Buffer[] = [request.privateKey];
            const finish = (outcome: QaapRemoteSshConnectOutcome): void => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                try {
                    client.end();
                } catch {
                    // Already closed.
                }
                socket.destroy();
                resolve(outcome);
            };
            const timer = setTimeout(() => finish({ kind: 'unreachable', reason: 'timeout' }), Math.max(1_000, deadline - Date.now()));
            /** What a stopped connection means, given what the verifier decided. */
            const explain = (fallback: QaapRemoteSshConnectOutcome): QaapRemoteSshConnectOutcome => {
                if (decision?.kind === 'confirm') {
                    return { kind: 'host-key-unconfirmed', hostKey: decision.presented };
                }
                if (decision?.kind === 'reject') {
                    return { kind: 'host-key-changed', expected: decision.expected, ...(decision.presented ? { presented: decision.presented } : {}) };
                }
                return fallback;
            };
            client.on('ready', () => {
                // `ready` is only reachable after the verifier said `accept`.
                if (decision?.kind !== 'accept') {
                    finish({ kind: 'unreachable', reason: 'protocol' });
                    return;
                }
                finish({ kind: 'ok', hostKey: decision.presented, ...(serverVersion() ? { serverVersion: serverVersion() } : {}) });
            });
            client.on('error', (error: Error & { level?: string }) => {
                const verified = decision?.kind === 'accept' ? decision.presented : undefined;
                if (error.level === 'client-authentication' && verified) {
                    finish({ kind: 'auth-rejected', hostKey: verified });
                    return;
                }
                finish(explain({ kind: 'unreachable', reason: this.reasonOf(error, decision !== undefined) }));
            });
            client.on('close', () => {
                const verified = decision?.kind === 'accept' ? decision.presented : undefined;
                finish(explain(verified
                    ? { kind: 'auth-rejected', hostKey: verified }
                    : { kind: 'unreachable', reason: 'unreachable' }));
            });
            const config: ConnectConfig = {
                sock: socket,
                username: request.username,
                readyTimeout: this.handshakeTimeoutMs,
                // Only the pinned key type once one is confirmed; the strong-first list otherwise.
                algorithms: { serverHostKey: this.policy.serverHostKeyAlgorithms(pinned) as never },
                hostVerifier: (rawKey: Buffer, verify: (valid: boolean) => void): void => {
                    verifier.verify({ owner: request.owner, ownerGithubId: request.ownerGithubId, hostId: request.hostId }, rawKey).then(answer => {
                        decision = answer;
                        verify(answer.kind === 'accept');
                    }, () => verify(false));
                },
                authHandler: (_methods, _partial, next) => {
                    authAttempts++;
                    if (authAttempts > Math.min(QAAP_REMOTE_SSH_MAX_AUTH_ATTEMPTS, keys.length)) {
                        // One key, no passwords: once the key was refused there is nothing left to try.
                        return false;
                    }
                    return next({ type: 'publickey', username: request.username, key: keys[authAttempts - 1] }) as never;
                },
            };
            try {
                client.connect(config);
            } catch {
                finish({ kind: 'unreachable', reason: 'protocol' });
            }
        });
    }

    protected reasonOf(error: Error & { level?: string }, handshakeStarted: boolean): QaapRemoteSshUnreachableReason {
        if (error.level === 'client-timeout') {
            return 'timeout';
        }
        if (error.level === 'protocol' || error.level === 'handshake') {
            return 'protocol';
        }
        return handshakeStarted ? 'protocol' : 'unreachable';
    }

    protected withDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => reject(new QaapRemoteSshTransportError('timeout')), Math.max(1_000, deadline - Date.now()));
            promise.then(value => {
                clearTimeout(timer);
                resolve(value);
            }, error => {
                clearTimeout(timer);
                reject(error);
            });
        });
    }
}
