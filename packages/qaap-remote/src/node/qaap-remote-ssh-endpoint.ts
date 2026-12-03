// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import type { Application, NextFunction, Request, Response } from '@theia/core/shared/express';
import { nls } from '@theia/core/lib/common/nls';
import { json } from 'body-parser';
import { QaapAuthSessionUser } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapAsyncRoute } from '@theia/qaap-shared-core/lib/node/qaap-async-route';
import {
    QAAP_REMOTE_SSH_API_PATH,
    QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY,
    QAAP_REMOTE_SSH_MAX_HOSTS,
    QaapRemoteSshErrorCode,
    QaapRemoteSshFlag,
} from '../common/qaap-remote-ssh-protocol';
import { QaapRemoteSshAudit } from './qaap-remote-ssh-audit';
import { QaapRemoteSshRegistry, QaapRemoteSshRegistryError, QaapRemoteSshResolvedOwner } from './qaap-remote-ssh-registry';
import { QaapRemoteSshRegistryProvider } from './qaap-remote-ssh-registry-provider';
import { QaapRemoteSshEgress } from './qaap-remote-ssh-seams';
import { QaapRemoteSshAttemptsError, QaapRemoteSshTestService } from './qaap-remote-ssh-test-service';

const HOST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** User-facing text of every refusal, localized. The `code` next to it (`remote-ssh-<code>`) is the contract for programs. */
namespace QaapRemoteSshMessages {
    export const signIn = (): string => nls.localize('theia/qaap-remote/signInFirst', 'Sign in first.');
    export const apiToken = (): string => nls.localize('theia/qaap-remote/apiTokenRefused', 'API tokens cannot manage servers; sign in with the browser.');
    export const crossSite = (): string => nls.localize('theia/qaap-remote/crossSiteRefused', 'Cross-site request refused.');
    export const githubIdRequired = (): string => nls.localize('theia/qaap-remote/githubIdRequired', 'Sign out and sign in again to manage servers.');
    export const jsonRequired = (): string => nls.localize('theia/qaap-remote/jsonRequired', 'Send the request as application/json.');

    /**
     * The registry's own messages are for logs and tests; what the person reads is fixed text, except for
     * `invalid-host` and `invalid-key`, whose message is already written for them (and never holds key material).
     */
    export function registry(code: QaapRemoteSshErrorCode, message: string): string {
        switch (code) {
            case 'not-found':
                return nls.localize('theia/qaap-remote/unknownServer', 'Unknown server.');
            case 'invalid-owner':
                return signIn();
            case 'github-id-required':
                return githubIdRequired();
            case 'host-exists':
                return nls.localize('theia/qaap-remote/hostExists', 'This server is already in your list for that user name.');
            case 'host-key-conflict':
                return nls.localize('theia/qaap-remote/hostKeyConflict', 'A different host key is already confirmed. Forget it first.');
            case 'host-limit':
                return nls.localize('theia/qaap-remote/hostLimit', 'You can add at most {0} servers. Remove one first.', QAAP_REMOTE_SSH_MAX_HOSTS);
            case 'daily-limit':
                return nls.localize('theia/qaap-remote/dailyLimit', 'You can add at most {0} servers per day. Try again tomorrow.', QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY);
            case 'key-limit':
                return nls.localize('theia/qaap-remote/keyLimit', 'This server\'s key was replaced too many times today. Try again tomorrow.');
            case 'sealing-unavailable':
                return nls.localize('theia/qaap-remote/sealingUnavailable', 'Servers cannot be added right now. Contact support.');
            case 'confirmation-expired':
                return nls.localize('theia/qaap-remote/confirmationExpired', 'The fingerprint confirmation expired. Test the connection again.');
            case 'too-many-attempts':
                return nls.localize('theia/qaap-remote/tooManyAttempts', 'Too many connection attempts. Wait a little and try again.');
            case 'connect-unavailable':
                return nls.localize('theia/qaap-remote/connectUnavailable', 'Cannot connect to servers right now. Try again in a moment.');
            case 'invalid-host':
            case 'invalid-key':
                return message;
            case 'invalid-input':
            default:
                return nls.localize('theia/qaap-remote/invalidInput', 'The server settings are not valid.');
        }
    }
}

/**
 * The browser's door to the user's server list (`${QAAP_REMOTE_SSH_API_PATH}`): list, add, remove, replace the key,
 * forget the confirmed host key.
 *
 * Security model (same as the egress allowlist endpoint): only the BROWSER SESSION of the owner can touch the owner's servers.
 * - It is a control-plane path (see `isControlPlanePath` in the tenant proxy): the proxy never forwards it to a
 *   tenant backend, and a tenant backend that somehow runs this module answers 404, so a workspace (or an agent
 *   inside one) can neither list nor change the servers. No key is ever in a tenant at rest or in a response: in F2b the
 *   control plane opens a key only inside its own connection manager, and a decrypted key reaches the tenant backend
 *   solely in memory for the duration of a handshake (design §3.4), never through this endpoint nor on disk.
 * - The owner is always the session's login AND its numeric GitHub account id (`QaapAuthSessionUser.stableGithubId`); a
 *   `login` or id parameter is never read. A session without the id (older, or not a GitHub one) is refused with 403
 *   `remote-ssh-github-id-required` and sees nothing: the servers are never bound to the login alone, because a login can be
 *   renamed and later taken by someone else.
 * - A personal API token does not count (403).
 * - Mutations carry the same CSRF bar as the other cookie-authenticated mutations (`Sec-Fetch-Site` same-origin or
 *   `none`, else a JSON content type), checked after authentication.
 * - Everything is a 404 while the feature is off (`QAAP_REMOTE_SSH`, optionally limited by
 *   `QAAP_REMOTE_SSH_ALLOWED_LOGINS`), after authentication, so the endpoint reveals nothing to a signed-out caller.
 * - Responses carry public material only. The private key has no route out of {@link QaapRemoteSshRegistry}.
 * - Every mutation is audited as `remote.ssh.*`.
 */
@injectable()
export class QaapRemoteSshEndpoint implements BackendApplicationContribution {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(QaapRemoteSshRegistryProvider)
    protected readonly registries: QaapRemoteSshRegistryProvider;

    @inject(QaapRemoteSshAudit)
    protected readonly audit: QaapRemoteSshAudit;

    @inject(QaapRemoteSshTestService)
    protected readonly tester: QaapRemoteSshTestService;

    /** Puts the servers into the tenant's egress proxy lists. Unbound where there is no proxy (the endpoint then connects nowhere). */
    @inject(QaapRemoteSshEgress) @optional()
    protected readonly egress: QaapRemoteSshEgress | undefined;

    configure(app: Application): void {
        const base = QAAP_REMOTE_SSH_API_PATH;
        app.use(base, json({ limit: '32kb' }));
        app.use(base, (error: unknown, req: Request, res: Response, next: NextFunction) => this.handleBodyError(error, req, res, next));
        app.get(base, QaapAsyncRoute.wrap('qaap-remote-ssh-list', (req, res) => this.handleList(req, res)));
        app.post(base, QaapAsyncRoute.wrap('qaap-remote-ssh-create', (req, res) => this.handleCreate(req, res)));
        app.post(`${base}/:id/key`, QaapAsyncRoute.wrap('qaap-remote-ssh-key', (req, res) => this.handleRegenerateKey(req, res)));
        app.post(`${base}/:id/test`, QaapAsyncRoute.wrap('qaap-remote-ssh-test', (req, res) => this.handleTest(req, res)));
        app.post(`${base}/:id/host-key`, QaapAsyncRoute.wrap('qaap-remote-ssh-confirm', (req, res) => this.handleConfirmHostKey(req, res)));
        app.delete(`${base}/:id/host-key`, QaapAsyncRoute.wrap('qaap-remote-ssh-forget', (req, res) => this.handleForgetHostKey(req, res)));
        app.delete(`${base}/:id`, QaapAsyncRoute.wrap('qaap-remote-ssh-remove', (req, res) => this.handleRemove(req, res)));
    }

    /**
     * A body that is not JSON (or is too large) is a 400/413 `invalid-input`, never the framework's default page. The error
     * is neither logged nor echoed: its `.body` is the raw request text, which can be a private key being pasted.
     * Authentication still comes first, so a caller without a session sees 401 (or 404 while the feature is off).
     */
    protected handleBodyError(error: unknown, req: Request, res: Response, next: NextFunction): void {
        if (!error || typeof error !== 'object' || !('type' in error)) {
            next(error);
            return;
        }
        if (!this.requireOwner(req, res, req.method !== 'GET')) {
            return;
        }
        const tooLarge = (error as { type?: unknown }).type === 'entity.too.large';
        res.status(tooLarge ? 413 : 400).json({ error: QaapRemoteSshMessages.registry('invalid-input', ''), code: 'remote-ssh-invalid-input' });
    }

    protected async handleList(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, false);
        if (owner) {
            await this.answer(res, async () => this.send(res, 200, this.registry().summarizeList(owner)));
        }
    }

    protected async handleCreate(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        if (!owner) {
            return;
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        await this.answer(res, async () => {
            let record;
            try {
                record = this.registry().create(owner, {
                    label: body.label as string,
                    host: body.host as string,
                    username: body.username as string,
                    port: body.port as number | undefined,
                    privateKey: body.privateKey as string | undefined,
                });
            } catch (error) {
                if (error instanceof QaapRemoteSshRegistryError && (error.code === 'host-limit' || error.code === 'daily-limit')) {
                    this.audit.record('remote.ssh.limit', { userLogin: owner.login, limit: error.code });
                }
                throw error;
            }
            try {
                // The proxy must know the server before the first connection (that connection is what shows its fingerprint).
                await this.syncEgress(owner);
            } catch (error) {
                this.registry().remove(owner, record.id);
                throw this.egressFailure(error);
            }
            this.audit.record('remote.ssh.host_add', {
                userLogin: owner.login, hostId: record.id, host: record.host, port: record.port, username: record.username,
                keyFingerprint: record.keyFingerprint, importedKey: record.importedKey,
            });
            this.send(res, 201, this.registry().summarize(record));
        });
    }

    /** "Test connection": connects through the egress proxy and answers with what it found (see `QaapRemoteSshTestResult`). */
    protected async handleTest(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        const id = owner && this.requireId(req, res);
        if (!owner || !id) {
            return;
        }
        await this.answer(res, async () => {
            this.send(res, 200, await this.tester.test(owner, id));
        });
    }

    /**
     * "Confirm": pins the fingerprint the last test of this server saw. The body is only the token that test returned;
     * no fingerprint comes from the client.
     */
    protected async handleConfirmHostKey(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        const id = owner && this.requireId(req, res);
        if (!owner || !id) {
            return;
        }
        await this.answer(res, async () => {
            const record = this.tester.confirm(owner, id, (req.body as { token?: unknown } | undefined)?.token);
            await this.syncEgress(owner).catch(error => this.warnEgress(error));
            this.audit.record('remote.ssh.host_key_confirm', {
                userLogin: owner.login, hostId: id, host: record.host,
                hostKeyAlgorithm: record.hostKey?.algorithm, hostKeyFingerprint: record.hostKey?.fingerprint,
            });
            this.send(res, 200, this.registry().summarize(record));
        });
    }

    /** Rewrites the tenant's proxy lists from its registered servers (add, remove and confirm all end here). */
    protected async syncEgress(owner: QaapRemoteSshResolvedOwner): Promise<void> {
        if (!this.egress) {
            return;
        }
        const result = await this.egress.apply(owner.login, this.registry().list(owner));
        if (!result.reloaded) {
            console.warn('[qaap-remote-ssh] the egress proxy was not signalled; it reads the new server list at its next start');
        }
    }

    protected egressFailure(error: unknown): QaapRemoteSshRegistryError {
        this.warnEgress(error);
        return new QaapRemoteSshRegistryError('connect-unavailable', 'The egress list could not be written');
    }

    protected warnEgress(error: unknown): void {
        console.warn(`[qaap-remote-ssh] could not update the egress proxy list: ${error instanceof Error ? error.message : String(error)}`);
    }

    protected async handleRegenerateKey(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        const id = owner && this.requireId(req, res);
        if (!owner || !id) {
            return;
        }
        const privateKey = (req.body as { privateKey?: unknown } | undefined)?.privateKey;
        await this.answer(res, async () => {
            if (privateKey !== undefined && typeof privateKey !== 'string') {
                throw new QaapRemoteSshRegistryError('invalid-input', 'The private key must be text');
            }
            const before = this.registry().get(owner, id);
            let record;
            try {
                record = this.registry().regenerateKey(owner, id, { privateKey });
            } catch (error) {
                if (error instanceof QaapRemoteSshRegistryError && error.code === 'key-limit') {
                    this.audit.record('remote.ssh.limit', { userLogin: owner.login, hostId: id, limit: error.code });
                }
                throw error;
            }
            this.audit.record('remote.ssh.key_regenerate', {
                userLogin: owner.login, hostId: id, host: record.host, importedKey: record.importedKey,
                previousKeyFingerprint: before?.keyFingerprint, keyFingerprint: record.keyFingerprint,
            });
            this.send(res, 200, this.registry().summarize(record));
        });
    }

    protected async handleForgetHostKey(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        const id = owner && this.requireId(req, res);
        if (!owner || !id) {
            return;
        }
        await this.answer(res, async () => {
            const before = this.registry().get(owner, id);
            const record = this.registry().forgetHostKey(owner, id);
            this.tester.forget(owner, id);
            this.audit.record('remote.ssh.host_key_forget', {
                userLogin: owner.login, hostId: id, host: record.host,
                hostKeyAlgorithm: before?.hostKey?.algorithm, hostKeyFingerprint: before?.hostKey?.fingerprint,
            });
            this.send(res, 200, this.registry().summarize(record));
        });
    }

    protected async handleRemove(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        const id = owner && this.requireId(req, res);
        if (!owner || !id) {
            return;
        }
        await this.answer(res, async () => {
            const before = this.registry().get(owner, id);
            const removed = this.registry().remove(owner, id);
            this.tester.forget(owner, id);
            if (removed) {
                // A removal is a revocation: the proxy must stop allowing the server, so a failure is logged loudly.
                await this.syncEgress(owner).catch(error => this.warnEgress(error));
                this.audit.record('remote.ssh.host_remove', {
                    userLogin: owner.login, hostId: id, host: before?.host, keyFingerprint: before?.keyFingerprint,
                });
            }
            this.send(res, removed ? 200 : 404, { removed });
        });
    }

    protected registry(): QaapRemoteSshRegistry {
        return this.registries.get();
    }

    /** Runs `operation`, mapping the registry's stable errors to HTTP statuses. */
    protected async answer(res: Response, operation: () => Promise<void>): Promise<void> {
        try {
            await operation();
        } catch (error) {
            if (error instanceof QaapRemoteSshRegistryError) {
                const status = this.statusOf(error.code);
                if (error instanceof QaapRemoteSshAttemptsError && error.retryAfterSeconds !== undefined) {
                    res.set('Retry-After', String(error.retryAfterSeconds));
                }
                res.status(status).json({ error: QaapRemoteSshMessages.registry(error.code, error.message), code: `remote-ssh-${error.code}` });
                return;
            }
            throw error;
        }
    }

    /** HTTP status of a stable registry error code. */
    protected statusOf(code: QaapRemoteSshErrorCode): number {
        switch (code) {
            case 'not-found':
                return 404;
            case 'invalid-owner':
                return 401;
            case 'github-id-required':
                return 403;
            case 'host-exists':
            case 'host-key-conflict':
                return 409;
            case 'host-limit':
            case 'daily-limit':
            case 'key-limit':
            case 'too-many-attempts':
                return 429;
            case 'sealing-unavailable':
            case 'connect-unavailable':
                return 503;
            default:
                return 400;
        }
    }

    protected send(res: Response, status: number, body: unknown): void {
        res.set('Cache-Control', 'no-store').status(status).json(body);
    }

    protected requireId(req: Request, res: Response): string | undefined {
        const id = req.params.id;
        if (typeof id !== 'string' || !HOST_ID_PATTERN.test(id)) {
            res.status(404).json({ error: QaapRemoteSshMessages.registry('not-found', ''), code: 'remote-ssh-not-found' });
            return undefined;
        }
        return id;
    }

    /**
     * The login and GitHub account id of the signed-in BROWSER session, or `undefined` after answering the request.
     * Authentication comes first, so a caller without a session always sees 401 whatever else it sent.
     */
    protected requireOwner(req: Request, res: Response, mutation: boolean): QaapRemoteSshResolvedOwner | undefined {
        if (isQaapTenantBackendMode()) {
            res.status(404).end();
            return undefined;
        }
        const context = this.auth.authenticate(req);
        if (context.kind === 'unauthorized') {
            res.status(401).json({ error: QaapRemoteSshMessages.signIn(), code: 'remote-ssh-unauthorized' });
            return undefined;
        }
        if (context.kind === 'authenticated' && context.apiTokenId) {
            res.status(403).json({ error: QaapRemoteSshMessages.apiToken(), code: 'remote-ssh-api-token' });
            return undefined;
        }
        if (!QaapRemoteSshFlag.isAllowed(context.userLogin)) {
            res.status(404).end();
            return undefined;
        }
        if (mutation) {
            // `same-site` is refused too: sibling subdomains (previews of user apps) send the session cookie.
            const fetchSite = req.headers['sec-fetch-site'];
            if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
                res.status(403).json({ error: QaapRemoteSshMessages.crossSite(), code: 'remote-ssh-cross-site' });
                return undefined;
            }
            if (req.method !== 'DELETE' && fetchSite === undefined && !/^application\/json\s*(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
                res.status(415).json({ error: QaapRemoteSshMessages.jsonRequired(), code: 'remote-ssh-json-required' });
                return undefined;
            }
        }
        // Fail closed: without the stable id the servers cannot be bound to the account, and the login is never a fallback.
        // Only a real session can carry one (skip-auth has none), and it belongs to the session's own user.
        const githubId = context.kind === 'authenticated' ? QaapAuthSessionUser.stableGithubId(context.session?.user) : undefined;
        if (githubId === undefined) {
            res.status(403).json({ error: QaapRemoteSshMessages.githubIdRequired(), code: 'remote-ssh-github-id-required' });
            return undefined;
        }
        return { login: context.userLogin, githubId };
    }
}
