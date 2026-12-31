// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type * as http from 'http';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { isQaapDesktopRuntime } from '@theia/qaap-adapters/lib/common/qaap-desktop-runtime';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { isQaapCloudHandoffEnabled } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import { QAAP_LOCAL_AUTO_HANDOFF_SETTINGS_PATH, QAAP_LOCAL_HANDOFF_API_PATH, type QaapHandoffErrorCode } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapHandoffError, normalizeQaapHandoffOmitPaths } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { collectQaapFamilyIds } from './qaap-handoff-family';
import { withoutRemoteControl } from './qaap-remote-control-service';
import { QaapAutoCloudHandoffService } from './qaap-auto-cloud-handoff-service';
import { QaapCloudHandoffDesktopClient } from './qaap-cloud-handoff-desktop-client';
import { conversationHeads } from './qaap-tracked-conversation-map';

type QaapLocalHandoffRoute = 'move' | 'bring-back' | 'lease' | 'preview';

/**
 * Checks the Electron window's security token on a request (bound in the electron-node module to
 * `ElectronTokenValidator.allowRequest`). Unbound (not the Electron backend): every local handoff request is refused.
 */
export const QaapLocalHandoffRequestValidator = Symbol('QaapLocalHandoffRequestValidator');
export interface QaapLocalHandoffRequestValidator {
    allowRequest(request: http.IncomingMessage): boolean;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const STATUS_BY_CODE: Partial<Record<QaapHandoffErrorCode, number>> = {
    bad_request: 400,
    not_linked: 401,
    not_found: 404,
    busy: 409,
    stale_epoch: 409,
    already_in_cloud: 409,
    conflict: 409,
    cloud_sign_in_required: 409,
    bundle_too_large: 413,
    return_too_large: 413,
    no_remote_base: 422,
    no_remote: 422,
    secrets_in_unpushed_commits: 422,
    not_github_remote: 422,
    bundle_invalid: 422,
    repository_unavailable: 422,
    cloud_unreachable: 502,
    transfer_interrupted: 502,
    family_ineligible: 422,
};

/**
 * Desktop backend routes the Work Hub calls to move a conversation to Qaaq cloud and back (`doc/qaap-cloud-handoff.md`;
 * the UI comes in step 4): `POST /qaap/api/cloud-handoff/conversations/:id/move-to-cloud` (`{ start?: { message } }`),
 * `POST …/:id/bring-back` (`{ force?: boolean }`), `GET …/:id/lease` and `POST …/:id/preview` (dry run of a move for the
 * confirmation dialog: nothing is uploaded). Desktop runtime only, behind
 * `QAAP_CLOUD_HANDOFF`; 404 everywhere else. Posts must be JSON (a cross-site form cannot send that without a
 * preflight this backend never grants).
 */
@injectable()
export class QaapLocalHandoffEndpoint implements BackendApplicationContribution {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapCloudHandoffDesktopClient)
    protected readonly client: QaapCloudHandoffDesktopClient;

    @inject(QaapAutoCloudHandoffService)
    protected readonly autoHandoff: QaapAutoCloudHandoffService;

    @inject(QaapLocalHandoffRequestValidator) @optional()
    protected readonly requestValidator: QaapLocalHandoffRequestValidator | undefined;

    configure(app: Application): void {
        const base = `${QAAP_LOCAL_HANDOFF_API_PATH}/conversations/:id`;
        app.post(`${base}/move-to-cloud`, (req, res) => this.handle(req, res, 'move'));
        app.post(`${base}/bring-back`, (req, res) => this.handle(req, res, 'bring-back'));
        app.get(`${base}/lease`, (req, res) => this.handle(req, res, 'lease'));
        app.post(`${base}/preview`, (req, res) => this.handle(req, res, 'preview'));
        // Automatic handoff on sleep (`doc/qaap-auto-cloud-handoff.md`): the opt-in, same trust as the other routes.
        app.get(QAAP_LOCAL_AUTO_HANDOFF_SETTINGS_PATH, (req, res) => { void this.handleAutoSettings(req, res); });
        app.put(QAAP_LOCAL_AUTO_HANDOFF_SETTINGS_PATH, (req, res) => { void this.handleAutoSettings(req, res); });
    }

    /** `GET` → `{ enabled }`; `PUT { enabled: boolean }` → `{ enabled }`. */
    protected async handleAutoSettings(req: Request, res: Response): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        if (!this.isServed()) {
            res.status(404).end();
            return;
        }
        if (!this.isTrustedLocalRequest(req)) {
            this.auth.logSecurityEvent('local_handoff_refused', { route: 'auto-settings', host: req.headers.host, fetchSite: req.headers['sec-fetch-site'] });
            res.status(403).json({ error: 'Forbidden' });
            return;
        }
        if (this.auth.authenticate(req).kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        if (req.method === 'GET') {
            res.json(this.autoHandoff.getSettings());
            return;
        }
        // Either switch, or both: { "enabled"?: boolean, "acceptRemoteTasks"?: boolean }.
        const body = (req.body as { enabled?: unknown; acceptRemoteTasks?: unknown } | undefined) ?? {};
        const enabled = typeof body.enabled === 'boolean' ? body.enabled : undefined;
        const acceptRemoteTasks = typeof body.acceptRemoteTasks === 'boolean' ? body.acceptRemoteTasks : undefined;
        if (!req.is('application/json') || (enabled === undefined && acceptRemoteTasks === undefined)) {
            res.status(400).json({ error: 'bad_request', message: nls.localize('theia/qaap/handoff/autoSettingsBody', 'Send { "enabled": true | false } as JSON.') });
            return;
        }
        try {
            res.json(await this.autoHandoff.setSettings({
                ...(enabled !== undefined ? { enabled } : {}),
                ...(acceptRemoteTasks !== undefined ? { acceptRemoteTasks } : {}),
            }));
        } catch (error) {
            console.warn('[qaap-auto-handoff] could not save the settings', error instanceof Error ? error.message : String(error));
            res.status(500).json({ error: 'snapshot_failed', message: nls.localize('theia/qaap/handoff/failed', 'The transfer failed. Try again.') });
        }
    }

    protected isServed(env: NodeJS.ProcessEnv = process.env): boolean {
        return isQaapCloudHandoffEnabled(env) && isQaapDesktopRuntime(env) && !isQaapTenantBackendMode(env);
    }

    /**
     * Only the desktop window itself: its Electron security token cookie, a loopback `Host` (no DNS rebinding) and, when
     * the browser says, a same-origin request.
     */
    protected isTrustedLocalRequest(req: Request): boolean {
        if (!this.requestValidator?.allowRequest(req as unknown as http.IncomingMessage)) {
            return false;
        }
        const host = req.headers.host ?? '';
        const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':', 1)[0];
        if (!LOOPBACK_HOSTS.has(hostname.toLowerCase())) {
            return false;
        }
        const fetchSite = req.headers['sec-fetch-site'];
        return fetchSite === undefined || fetchSite === 'same-origin';
    }

    /** A manual bring-back or move ends the phone's remote control of the whole task family, which moves as one (the automatic handoff keeps it). */
    protected endRemoteControl(id: string): void {
        for (const memberId of collectQaapFamilyIds([...conversationHeads(this.store.conversations)], id)) {
            this.store.updateHandoffConversation(memberId, withoutRemoteControl);
        }
    }

    protected async handle(req: Request, res: Response, route: QaapLocalHandoffRoute): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        if (!this.isServed()) {
            res.status(404).end();
            return;
        }
        if (!this.isTrustedLocalRequest(req)) {
            this.auth.logSecurityEvent('local_handoff_refused', { route, host: req.headers.host, fetchSite: req.headers['sec-fetch-site'] });
            res.status(403).json({ error: 'Forbidden' });
            return;
        }
        const ctx = this.auth.authenticate(req);
        if (ctx.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        if (route !== 'lease' && !req.is('application/json')) {
            res.status(415).json({ error: 'bad_request', message: nls.localize('theia/qaap/handoff/jsonOnly', 'Send this request as JSON.') });
            return;
        }
        const id = req.params.id as string ?? '';
        const conv = this.store.get(id);
        const login = this.auth.resolveUserLogin(ctx);
        if (!conv || (ctx.kind === 'authenticated' && conv.ownerLogin && conv.ownerLogin.toLowerCase() !== login?.toLowerCase())) {
            res.status(404).json({ error: 'not_found', message: nls.localize('theia/qaap/handoff/unknownConversation', 'Unknown conversation.') });
            return;
        }
        try {
            const body = (req.body ?? {}) as { start?: { message?: unknown }; force?: unknown; omitPaths?: unknown };
            // "Move without these files": validated repository-relative paths (anything else is dropped).
            const omitPaths = normalizeQaapHandoffOmitPaths(Array.isArray(body.omitPaths) ? body.omitPaths : undefined);
            if (route === 'move') {
                const message = typeof body.start?.message === 'string' ? body.start.message : undefined;
                const moved = await this.client.moveToCloud(id, { ...(message ? { start: { message } } : {}), ...(omitPaths.length ? { omitPaths } : {}) });
                this.endRemoteControl(id);
                res.json(moved);
            } else if (route === 'bring-back') {
                const returned = await this.client.bringBack(id, { force: body.force === true });
                this.endRemoteControl(id);
                res.json(returned);
            } else if (route === 'preview') {
                res.json(await this.client.preview(id, omitPaths.length ? { omitPaths } : {}));
            } else {
                res.json(await this.client.lease(id));
            }
        } catch (error) {
            if (error instanceof QaapHandoffError) {
                res.status(STATUS_BY_CODE[error.code] ?? 500).json({
                    ok: false, error: error.code, message: error.message, ...(error.details.paths?.length ? { paths: error.details.paths } : {}),
                    ...(error.details.files?.length ? { files: error.details.files } : {}),
                    ...(error.details.limitBytes ? { limitBytes: error.details.limitBytes } : {}),
                });
                return;
            }
            console.warn('[qaap-handoff] desktop transfer failed', error instanceof Error ? error.message : String(error));
            res.status(500).json({ ok: false, error: 'snapshot_failed', message: nls.localize('theia/qaap/handoff/failed', 'The transfer failed. Try again.') });
        }
    }
}
