// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type * as http from 'http';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { nls } from '@theia/core/lib/common/nls';
import { json } from 'body-parser';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapAsyncRoute } from '@theia/qaap-shared-core/lib/node/qaap-async-route';
import {
    QAAP_ENV_VARS_API_PATH,
    QAAP_ENV_VARS_IMPORT_MAX_BYTES,
    QAAP_ENV_VARS_IMPORT_PATH,
    QAAP_ENV_VARS_MAX_PER_SCOPE,
    QAAP_ENV_VARS_VALUE_MAX_BYTES,
    QaapEnvVarImportResult,
    QaapEnvVarList,
    isQaapEnvVarScope,
    parseQaapDotEnv,
} from '@theia/qaap-shared-core/lib/common/qaap-environment-variables-protocol';
import { QaapLocalHandoffRequestValidator } from '../qaap-local-handoff-endpoint';
import { isQaapHarnessEnvSecretRuntime } from '../qaap-harness-launch-overrides';
import { QaapEnvVarStore, QaapEnvVarStoreError, QaapEnvVarStoreErrorCode } from './qaap-env-var-store';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * User-facing text of every refusal (`theia/qaap-cloud-workspace/envVars/<key>`). The `code` next to it
 * (`env-vars-<code>`) is the stable contract; the store's own messages are never passed through.
 */
namespace QaapEnvVarMessages {
    export const signIn = (): string => nls.localize('theia/qaap-cloud-workspace/envVars/signIn', 'Sign in first.');
    export const apiToken = (): string => nls.localize('theia/qaap-cloud-workspace/envVars/apiToken', 'API tokens cannot manage environment variables; sign in with the browser.');
    export const crossSite = (): string => nls.localize('theia/qaap-cloud-workspace/envVars/crossSite', 'Cross-site request refused.');
    export const untrustedLocal = (): string => nls.localize('theia/qaap-cloud-workspace/envVars/untrustedLocal', 'Environment variables can only be managed from the desktop app window.');
    export const jsonRequired = (): string => nls.localize('theia/qaap-cloud-workspace/envVars/jsonRequired', 'Send the request as application/json.');
    export const badRequest = (): string => nls.localize('theia/qaap-cloud-workspace/envVars/badRequest', 'The request is not valid.');
    export const importTooLarge = (): string => nls.localize('theia/qaap-cloud-workspace/envVars/importTooLarge', 'The .env text is too large (limit: 512 KB).');

    export function store(code: QaapEnvVarStoreErrorCode): string {
        switch (code) {
            case 'invalid-owner':
                return signIn();
            case 'invalid-scope':
                return nls.localize('theia/qaap-cloud-workspace/envVars/invalidScope', 'Choose All projects or one of your projects.');
            case 'invalid-name':
                return nls.localize('theia/qaap-cloud-workspace/envVars/invalidName',
                    'A name starts with a letter or underscore and has only letters, digits and underscores.');
            case 'reserved-name':
                return nls.localize('theia/qaap-cloud-workspace/envVars/reservedName',
                    'This name is reserved by the system (for example PATH, HOME, NODE_OPTIONS, LD_*, DYLD_*, QAAP_* or an AI provider key).');
            case 'invalid-value':
                return nls.localize('theia/qaap-cloud-workspace/envVars/invalidValue', 'The value cannot contain a null character.');
            case 'value-too-large':
                return nls.localize('theia/qaap-cloud-workspace/envVars/valueTooLarge', 'The value is too large (limit: {0} KB).', QAAP_ENV_VARS_VALUE_MAX_BYTES / 1024);
            case 'value-required':
                return nls.localize('theia/qaap-cloud-workspace/envVars/valueRequired', 'Enter a value.');
            case 'limit-reached':
                return nls.localize('theia/qaap-cloud-workspace/envVars/limitReached', 'At most {0} variables per scope.', QAAP_ENV_VARS_MAX_PER_SCOPE);
            case 'name-taken':
                return nls.localize('theia/qaap-cloud-workspace/envVars/nameTaken', 'A variable with this name already exists.');
            case 'not-found':
                return nls.localize('theia/qaap-cloud-workspace/envVars/notFound', 'This variable no longer exists.');
            case 'encryption-unavailable':
                return nls.localize('theia/qaap-cloud-workspace/envVars/encryptionUnavailable',
                    'This server has no encryption key configured, so it does not store environment variables.');
            case 'keychain-waiting':
                return nls.localize('theia/qaap-cloud-workspace/envVars/keychainWaiting',
                    'macOS is asking for permission to read your saved variables. On that computer, enter your password in the keychain window and choose Always Allow, then try again.');
            case 'storage-failed':
            default:
                return nls.localize('theia/qaap-cloud-workspace/envVars/storageFailed', 'The variable could not be saved.');
        }
    }
}

/**
 * `${QAAP_ENV_VARS_API_PATH}`: Settings → Environment variables.
 *
 * - The owner is the authenticated session's login, never a request field (in a tenant backend that login is the
 *   proxy's HMAC assertion). A personal API token does not count.
 * - On the desktop app the request must also come from the app window itself (Electron token, loopback host), the
 *   same bar as the cloud handoff routes.
 * - Mutations carry the CSRF bar of the other cookie-authenticated mutations (`Sec-Fetch-Site` same-origin or none)
 *   and must be JSON (415 otherwise).
 * - No response carries a value: names, scope, timestamps and `hasValue` only.
 */
@injectable()
export class QaapEnvVarEndpoint implements BackendApplicationContribution {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(QaapEnvVarStore)
    protected readonly store: QaapEnvVarStore;

    @inject(QaapLocalHandoffRequestValidator) @optional()
    protected readonly requestValidator: QaapLocalHandoffRequestValidator | undefined;

    configure(app: Application): void {
        app.use(QAAP_ENV_VARS_API_PATH, json({ limit: '768kb' }));
        app.get(QAAP_ENV_VARS_API_PATH, QaapAsyncRoute.wrap('qaap-env-vars-list', (req, res) => this.handleList(req, res)));
        app.put(QAAP_ENV_VARS_API_PATH, QaapAsyncRoute.wrap('qaap-env-vars-upsert', (req, res) => this.handleUpsert(req, res)));
        app.delete(QAAP_ENV_VARS_API_PATH, QaapAsyncRoute.wrap('qaap-env-vars-delete', (req, res) => this.handleDelete(req, res)));
        app.post(QAAP_ENV_VARS_IMPORT_PATH, QaapAsyncRoute.wrap('qaap-env-vars-import', (req, res) => this.handleImport(req, res)));
    }

    protected async handleList(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, false);
        if (!owner) {
            return;
        }
        await this.answer(res, async () => {
            const scope = this.scopeOf(req.query.scope);
            const body: QaapEnvVarList = { scope, variables: this.store.list(owner, scope), limit: QAAP_ENV_VARS_MAX_PER_SCOPE };
            this.send(res, 200, body);
        });
    }

    protected async handleUpsert(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        if (!owner) {
            return;
        }
        await this.answer(res, async () => {
            const body = this.bodyOf(req);
            const scope = this.scopeOf(body.scope);
            const name = this.stringOf(body.name);
            const value = body.value === undefined ? undefined : this.stringOf(body.value);
            const renameFrom = body.renameFrom === undefined ? undefined : this.stringOf(body.renameFrom);
            this.send(res, 200, await this.store.upsert(owner, { scope, name, ...(value !== undefined ? { value } : {}), ...(renameFrom !== undefined ? { renameFrom } : {}) }));
        });
    }

    protected async handleDelete(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        if (!owner) {
            return;
        }
        await this.answer(res, async () => {
            const removed = await this.store.remove(owner, this.scopeOf(req.query.scope), this.stringOf(req.query.name));
            if (!removed) {
                throw new QaapEnvVarStoreError('not-found', 'unknown variable');
            }
            this.send(res, 200, { removed: true });
        });
    }

    /** Dry run (default) lists what an import would do; `apply: true` stores the entries that are allowed. */
    protected async handleImport(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        if (!owner) {
            return;
        }
        await this.answer(res, async () => {
            const body = this.bodyOf(req);
            const scope = this.scopeOf(body.scope);
            const content = this.stringOf(body.content);
            if (Buffer.byteLength(content, 'utf8') > QAAP_ENV_VARS_IMPORT_MAX_BYTES) {
                res.status(413).json({ error: QaapEnvVarMessages.importTooLarge(), code: 'env-vars-import-too-large' });
                return;
            }
            const parsed = parseQaapDotEnv(content);
            const apply = body.apply === true;
            const entries = apply
                ? await this.store.applyImport(owner, scope, parsed.entries)
                : this.store.classifyImport(owner, scope, parsed.entries);
            const result: QaapEnvVarImportResult = { applied: apply, entries, skippedLines: parsed.skippedLines };
            this.send(res, 200, result);
        });
    }

    protected scopeOf(value: unknown): string {
        if (!isQaapEnvVarScope(value)) {
            throw new QaapEnvVarStoreError('invalid-scope', 'invalid scope');
        }
        return value;
    }

    protected stringOf(value: unknown): string {
        if (typeof value !== 'string') {
            throw new QaapEnvVarRequestError();
        }
        return value;
    }

    protected bodyOf(req: Request): Record<string, unknown> {
        const body: unknown = req.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new QaapEnvVarRequestError();
        }
        return body as Record<string, unknown>;
    }

    protected async answer(res: Response, operation: () => Promise<void>): Promise<void> {
        try {
            await operation();
        } catch (error) {
            if (error instanceof QaapEnvVarStoreError) {
                const status = error.code === 'not-found' ? 404
                    : error.code === 'invalid-owner' ? 401
                        : error.code === 'encryption-unavailable' || error.code === 'storage-failed' || error.code === 'keychain-waiting' ? 503
                            : error.code === 'limit-reached' || error.code === 'name-taken' ? 409
                                : 400;
                res.status(status).json({ error: QaapEnvVarMessages.store(error.code), code: `env-vars-${error.code}` });
                return;
            }
            if (error instanceof QaapEnvVarRequestError) {
                res.status(400).json({ error: QaapEnvVarMessages.badRequest(), code: 'env-vars-bad-request' });
                return;
            }
            throw error;
        }
    }

    protected send(res: Response, status: number, body: unknown): void {
        res.set('Cache-Control', 'no-store').status(status).json(body);
    }

    /** The desktop window itself: Electron security token, a loopback `Host` (no DNS rebinding), same-origin. */
    protected isTrustedLocalRequest(req: Request): boolean {
        if (!this.requestValidator?.allowRequest(req as unknown as http.IncomingMessage)) {
            return false;
        }
        const host = req.headers.host ?? '';
        const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':', 1)[0];
        return LOOPBACK_HOSTS.has(hostname.toLowerCase());
    }

    /** The signed-in owner's login, or `undefined` after answering the request. Authentication comes first. */
    protected requireOwner(req: Request, res: Response, mutation: boolean): string | undefined {
        const context = this.auth.authenticate(req);
        if (context.kind === 'unauthorized') {
            res.status(401).json({ error: QaapEnvVarMessages.signIn(), code: 'env-vars-unauthorized' });
            return undefined;
        }
        if (context.kind === 'authenticated' && context.apiTokenId) {
            res.status(403).json({ error: QaapEnvVarMessages.apiToken(), code: 'env-vars-api-token' });
            return undefined;
        }
        if (isQaapHarnessEnvSecretRuntime() && !this.isTrustedLocalRequest(req)) {
            this.auth.logSecurityEvent('env_vars_refused', { host: req.headers.host, fetchSite: req.headers['sec-fetch-site'] });
            res.status(403).json({ error: QaapEnvVarMessages.untrustedLocal(), code: 'env-vars-untrusted-local' });
            return undefined;
        }
        if (mutation) {
            // `same-site` is refused too: sibling subdomains (previews of user apps) send the session cookie.
            const fetchSite = req.headers['sec-fetch-site'];
            if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
                res.status(403).json({ error: QaapEnvVarMessages.crossSite(), code: 'env-vars-cross-site' });
                return undefined;
            }
        }
        if ((req.method === 'PUT' || req.method === 'POST') && !/^application\/json\s*(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
            res.status(415).json({ error: QaapEnvVarMessages.jsonRequired(), code: 'env-vars-json-required' });
            return undefined;
        }
        const login = this.auth.resolveUserLogin(context);
        const owner = QaapEnvVarStore.normalizeOwner(login);
        if (!owner) {
            res.status(401).json({ error: QaapEnvVarMessages.signIn(), code: 'env-vars-unauthorized' });
            return undefined;
        }
        return owner;
    }
}

/** The body or a query parameter is not the shape the route takes. */
class QaapEnvVarRequestError extends Error { }
