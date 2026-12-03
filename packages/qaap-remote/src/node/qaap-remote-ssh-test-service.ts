// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { QaapRemoteSshConnectOutcome, QaapRemoteSshTestResult } from '../common/qaap-remote-ssh-protocol';
import { QaapRemoteSshAudit } from './qaap-remote-ssh-audit';
import { QaapRemoteSshCircuitBreaker } from './qaap-remote-ssh-circuit-breaker';
import { QaapRemoteSshConfirmationTokens } from './qaap-remote-ssh-confirmation-tokens';
import { QaapRemoteSshConnectionManagerProvider } from './qaap-remote-ssh-connection-manager-provider';
import { QaapRemoteSshHostRecord, QaapRemoteSshOwner, QaapRemoteSshRegistry, QaapRemoteSshRegistryError } from './qaap-remote-ssh-registry';
import { QaapRemoteSshRegistryProvider } from './qaap-remote-ssh-registry-provider';
import { QaapRemoteSshTenantChannel, QaapRemoteSshTenantConnectRequest } from './qaap-remote-ssh-seams';
import { QaapRemoteSshTenantConnector } from './qaap-remote-ssh-tenant-connector';

/** Connection tests one user may start per minute, successful or not. */
export const QAAP_REMOTE_SSH_TESTS_PER_MINUTE = 6;

/** A refusal to dial: the circuit is open, a test is already running, or the user is testing too fast. */
export class QaapRemoteSshAttemptsError extends QaapRemoteSshRegistryError {
    constructor(readonly reason: 'circuit-open' | 'busy' | 'rate-limited', readonly retryAfterSeconds?: number) {
        super('too-many-attempts', `Too many connection attempts (${reason})`);
        this.name = 'QaapRemoteSshAttemptsError';
    }
}

/**
 * The control plane's half of "Test connection" and "Confirm fingerprint".
 *
 * `test` opens the server's private key for this one call, hands it to the tenant backend over the internal signed
 * channel, and wipes its copy. It never stores a fingerprint: when the server presents a key nobody confirmed it issues
 * a one-use token bound to that key, and `confirm` pins exactly what that token was issued for.
 */
@injectable()
export class QaapRemoteSshTestService {

    @inject(QaapRemoteSshRegistryProvider)
    protected readonly registries: QaapRemoteSshRegistryProvider;

    @inject(QaapRemoteSshAudit)
    protected readonly audit: QaapRemoteSshAudit;

    @inject(QaapRemoteSshTenantChannel) @optional()
    protected readonly channel: QaapRemoteSshTenantChannel | undefined;

    @inject(QaapRemoteSshConnectionManagerProvider)
    protected readonly managers: QaapRemoteSshConnectionManagerProvider;

    @inject(QaapRemoteSshTenantConnector)
    protected readonly connector: QaapRemoteSshTenantConnector;

    protected readonly tokens = new QaapRemoteSshConfirmationTokens();
    protected readonly breaker = new QaapRemoteSshCircuitBreaker();
    protected readonly recentTests = new Map<string, number[]>();

    async test(owner: QaapRemoteSshOwner, hostId: string): Promise<QaapRemoteSshTestResult> {
        const registry = this.registries.get();
        const normalizedLogin = QaapRemoteSshRegistry.normalizeOwner(owner?.login);
        this.throttle(normalizedLogin);
        // Throws `github-id-required` without an account id and finds nothing bound to another id.
        const record = registry.get(owner, hostId);
        if (!record) {
            throw new QaapRemoteSshRegistryError('not-found', 'Remote server not found');
        }
        const channel = this.resolveChannel();
        // Before any key is opened: a name that now resolves to a private, platform or blocked address is refused here, on the
        // control plane, where DNS and the platform's own addresses are known (DNS rebinding; the proxy checks again).
        if (!await this.addressIsAllowed(record.host)) {
            this.record(record, 'unreachable:blocked-address');
            return { status: 'unreachable', reason: 'blocked-address' };
        }
        const key = `${record.owner}/${record.id}`;
        const retryAfterSeconds = this.breaker.retryAfterSeconds(key);
        if (retryAfterSeconds !== undefined) {
            this.record(record, 'circuit-open');
            throw new QaapRemoteSshAttemptsError('circuit-open', retryAfterSeconds);
        }
        let outcome: QaapRemoteSshConnectOutcome;
        const privateKey = registry.openPrivateKey({ login: record.owner, githubId: record.ownerGithubId }, record.id);
        try {
            const request: QaapRemoteSshTenantConnectRequest = {
                owner: record.owner,
                ownerGithubId: record.ownerGithubId,
                hostId: record.id,
                host: record.host,
                port: record.port,
                username: record.username,
                privateKey: privateKey.toString('utf8'),
                ...(record.hostKey ? { hostKey: { algorithm: record.hostKey.algorithm, fingerprint: record.hostKey.fingerprint } } : {}),
            };
            outcome = await channel.connect(request);
        } catch {
            // The tenant could not be reached or refused the request: nothing about the server is known.
            this.record(record, 'tenant-unavailable');
            throw new QaapRemoteSshRegistryError('connect-unavailable', 'The connection could not be started');
        } finally {
            privateKey.fill(0);
        }
        return this.present(record, key, outcome);
    }

    /**
     * Pins the host key a test saw. `token` is the only input: it identifies the fingerprint, and the control plane
     * took that fingerprint from a real connection. Throws `confirmation-expired` for anything else.
     */
    confirm(owner: QaapRemoteSshOwner, hostId: string, token: unknown): QaapRemoteSshHostRecord {
        const registry = this.registries.get();
        if (!registry.get(owner, hostId)) {
            throw new QaapRemoteSshRegistryError('not-found', 'Remote server not found');
        }
        const pin = this.tokens.consume(QaapRemoteSshRegistry.normalizeOwner(owner.login), hostId, token);
        if (!pin) {
            throw new QaapRemoteSshRegistryError('confirmation-expired', 'The fingerprint confirmation expired');
        }
        const record = registry.confirmHostKey(owner, hostId, pin);
        this.breaker.reset(`${record.owner}/${record.id}`);
        return record;
    }

    /** A server was removed or its fingerprint forgotten: pending confirmations and failure history no longer apply. */
    forget(owner: QaapRemoteSshOwner, hostId: string): void {
        const normalizedOwner = QaapRemoteSshRegistry.normalizeOwner(owner?.login);
        this.tokens.revoke(normalizedOwner, hostId);
        this.breaker.reset(`${normalizedOwner}/${hostId}`);
    }

    protected async addressIsAllowed(host: string): Promise<boolean> {
        try {
            await this.managers.createGuard().check(host);
            return true;
        } catch {
            return false;
        }
    }

    protected resolveChannel(): QaapRemoteSshTenantChannel {
        if (this.managers.isDirect()) {
            // Development only: this process is its own tenant.
            return { connect: request => this.connector.connect(request, request.owner, request.ownerGithubId) };
        }
        if (this.channel) {
            return this.channel;
        }
        throw new QaapRemoteSshRegistryError('connect-unavailable', 'There is no way to connect from here');
    }

    protected present(record: QaapRemoteSshHostRecord, key: string, outcome: QaapRemoteSshConnectOutcome): QaapRemoteSshTestResult {
        this.account(key, outcome);
        switch (outcome.kind) {
            case 'ok':
                this.record(record, 'ok', outcome.hostKey);
                return { status: 'ok', hostKey: outcome.hostKey, ...(outcome.serverVersion ? { serverVersion: outcome.serverVersion } : {}) };
            case 'host-key-unconfirmed': {
                this.record(record, 'host-key-unconfirmed', outcome.hostKey);
                const issued = this.tokens.issue(record.owner, record.id, outcome.hostKey);
                return { status: 'host-key-unconfirmed', hostKey: outcome.hostKey, confirmToken: issued.token, expiresInSeconds: issued.expiresInSeconds };
            }
            case 'host-key-changed':
                this.record(record, 'host-key-changed', outcome.presented);
                return { status: 'host-key-changed', expected: outcome.expected, ...(outcome.presented ? { presented: outcome.presented } : {}) };
            case 'auth-rejected':
                this.record(record, 'auth-rejected', outcome.hostKey);
                return { status: 'auth-rejected', hostKey: outcome.hostKey };
            case 'unreachable':
                this.record(record, `unreachable:${outcome.reason}`);
                return { status: 'unreachable', reason: outcome.reason };
            case 'circuit-open':
                this.record(record, 'circuit-open');
                throw new QaapRemoteSshAttemptsError('circuit-open', outcome.retryAfterSeconds);
            case 'busy':
            default:
                throw new QaapRemoteSshAttemptsError('busy');
        }
    }

    /** Same accounting as the tenant's own circuit; problems that are ours (proxy, address check) never count against the server. */
    protected account(key: string, outcome: QaapRemoteSshConnectOutcome): void {
        if (outcome.kind === 'ok') {
            this.breaker.recordSuccess(key);
        } else if (outcome.kind === 'auth-rejected' || outcome.kind === 'host-key-changed'
            || (outcome.kind === 'unreachable' && !['proxy-auth', 'proxy-denied', 'blocked-address'].includes(outcome.reason))) {
            this.breaker.recordFailure(key);
        }
    }

    protected throttle(owner: string): void {
        const now = Date.now();
        const recent = (this.recentTests.get(owner) ?? []).filter(at => now - at < 60_000);
        if (recent.length >= QAAP_REMOTE_SSH_TESTS_PER_MINUTE) {
            this.recentTests.set(owner, recent);
            throw new QaapRemoteSshAttemptsError('rate-limited', Math.max(1, Math.ceil((recent[0] + 60_000 - now) / 1000)));
        }
        recent.push(now);
        this.recentTests.set(owner, recent);
    }

    /** `remote.ssh.connect`: who connected to which server and how it ended. Public values only. */
    protected record(record: QaapRemoteSshHostRecord, result: string, hostKey?: { readonly algorithm: string; readonly fingerprint: string }): void {
        this.audit.record('remote.ssh.connect', {
            userLogin: record.owner,
            hostId: record.id,
            host: record.host,
            port: record.port,
            username: record.username,
            result,
            hostKeyAlgorithm: hostKey?.algorithm,
            hostKeyFingerprint: hostKey?.fingerprint,
        });
    }
}
