// *****************************************************************************
// Copyright (C) 2026 Qaap and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { BackendApplicationContribution } from '@theia/core/lib/node';
import type { Disposable } from '@theia/core/lib/common/disposable';
import { inject, injectable } from '@theia/core/shared/inversify';
import * as express from '@theia/core/shared/express';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import {
    QaapDeviceAppActionRequest,
    QaapDeviceConfigResponse,
    QaapDevicesEnablement,
    QAAP_DEVICE_ERROR_STATUS,
    QAAP_DEVICE_PANEL_CONVERSATION_ID,
    QAAP_USER_DEVICE_API_PATH,
    QAAP_USER_DEVICE_ROUTES,
    QaapDeviceCaller,
    QaapDeviceError,
    QaapDeviceErrorBody,
    QaapDeviceInputRequest,
    QaapDeviceInstallRequest,
    QaapDevicePlatform,
    QaapDeviceSshHostAddRequest
} from '../common/qaap-device-protocol';
import { isSafeAppId, isSafeDeviceHostId, isSafeDeviceId, isSafeDeviceUrl } from '../common/qaap-device-parsers';
import { QaapDeviceFrame, QaapDeviceService } from './qaap-device-service';

const BODY_LIMIT = '64kb';
const json = express.json;
const FRAME_BOUNDARY = 'qaaqframe';
/**
 * Browsers paint a `multipart/x-mixed-replace` part only once the next part starts. The native iOS stream sends a frame
 * only when the screen changes, so a still screen (or the last frame of an animation) would never be painted: the panel
 * stayed on "Starting screen…". After this quiet time the last frame is written once more so it shows.
 */
export const QAAP_DEVICE_FRAME_REPEAT_MS = 120;
const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const LOOPBACK_HOST_PATTERN = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i;

/** What the panel shows when the device plugin is off for the account. */
const DISABLED_DETAIL = 'The Qaaq Devices plugin is turned off for this account.';

/**
 * Routes the Device panel calls (signed-in user). Every route is same-origin only: a cross-site `Sec-Fetch-Site`, a
 * foreign `Origin`, or a non-loopback `Host` is refused before anything else happens. The one exception is `/config`
 * on a backend where devices are off (the web app): any `Host` may read that they are off.
 */
@injectable()
export class QaapUserDeviceEndpoint implements BackendApplicationContribution {

    @inject(QaapDeviceService)
    protected readonly devices: QaapDeviceService;

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(QaapDevicesEnablement)
    protected readonly enablement: QaapDevicesEnablement;

    configure(app: Application): void {
        const base = QAAP_USER_DEVICE_API_PATH;
        app.get(`${base}${QAAP_USER_DEVICE_ROUTES.config}`, (req, res) => {
            // Not gated: the panel learns from `enabled:false` that the plugin is off for this account. The web app asks
            // too, from its public host: where devices never run there is nothing to protect, so it gets the same answer.
            this.respond(req, res, () => this.configFor(req), false, !this.devices.isEnabled());
        });
        app.get(`${base}${QAAP_USER_DEVICE_ROUTES.list}`, (req, res) => {
            this.respond(req, res, () => this.devices.list(this.panelCaller(), {
                hostId: queryString(req, 'hostId'),
                sessionsOnly: queryString(req, 'sessionsOnly') === '1'
            }));
        });
        app.post(`${base}${QAAP_USER_DEVICE_ROUTES.hosts}`, json({ limit: BODY_LIMIT }), (req, res) => {
            this.respond(req, res, () => this.devices.addSshHost(this.sshHostAddFrom(this.body(req))));
        });
        app.delete(`${base}${QAAP_USER_DEVICE_ROUTES.hosts}/:hostId`, (req, res) => {
            this.respond(req, res, () => {
                const hostId = typeof req.params.hostId === 'string' ? req.params.hostId : '';
                if (!isSafeDeviceHostId(hostId)) {
                    throw new QaapDeviceError('invalid', 'Invalid SSH host id.');
                }
                return this.devices.removeSshHost(hostId);
            });
        });
        app.get(`${base}${QAAP_USER_DEVICE_ROUTES.stream}`, (req, res) => {
            this.stream(req, res);
        });
        app.get(`${base}${QAAP_USER_DEVICE_ROUTES.screenshotFile}`, (req, res) => {
            void this.serveScreenshot(req, res);
        });
        app.post(`${base}${QAAP_USER_DEVICE_ROUTES.open}`, json({ limit: BODY_LIMIT }), (req, res) => {
            this.respond(req, res, () => {
                const body = this.body(req);
                return this.devices.open(this.callerFor(body), {
                    hostId: optionalString(body, 'hostId'),
                    deviceId: optionalString(body, 'deviceId'),
                    platform: optionalPlatform(body)
                });
            });
        });
        app.post(`${base}${QAAP_USER_DEVICE_ROUTES.close}`, json({ limit: BODY_LIMIT }), (req, res) => {
            // Not gated on the plugin switch: a device left open must still be closed after the plugin is turned off.
            this.respond(req, res, () => {
                const body = this.body(req);
                return this.devices.close(this.callerFor(body), {
                    hostId: optionalString(body, 'hostId'),
                    deviceId: optionalString(body, 'deviceId'),
                    shutdown: body.shutdown === true
                });
            }, false);
        });
        app.post(`${base}${QAAP_USER_DEVICE_ROUTES.screenshot}`, json({ limit: BODY_LIMIT }), (req, res) => {
            this.respond(req, res, () => {
                const body = this.body(req);
                return this.devices.screenshot(this.callerFor(body), {
                    hostId: optionalString(body, 'hostId'),
                    deviceId: optionalString(body, 'deviceId'),
                    maxEdge: typeof body.maxEdge === 'number' ? body.maxEdge : undefined
                });
            });
        });
        app.post(`${base}${QAAP_USER_DEVICE_ROUTES.input}`, json({ limit: BODY_LIMIT }), (req, res) => {
            this.respond(req, res, async () => {
                await this.devices.input(this.inputFrom(this.body(req)));
                return { ok: true };
            });
        });
        app.get(`${base}${QAAP_USER_DEVICE_ROUTES.apps}`, (req, res) => {
            this.respond(req, res, () => {
                const deviceId = queryString(req, 'deviceId');
                const hostId = queryString(req, 'hostId');
                if (deviceId === undefined || !isSafeDeviceId(deviceId)) {
                    throw new QaapDeviceError('invalid', 'deviceId is not a valid device id.');
                }
                return this.devices.listApps(deviceId, hostId);
            });
        });
        app.post(`${base}${QAAP_USER_DEVICE_ROUTES.appAction}`, json({ limit: BODY_LIMIT }), (req, res) => {
            this.respond(req, res, async () => {
                await this.devices.appAction(this.appActionFrom(this.body(req)));
                return { ok: true };
            });
        });
        app.post(`${base}${QAAP_USER_DEVICE_ROUTES.install}`, json({ limit: BODY_LIMIT }), (req, res) => {
            this.respond(req, res, () => this.devices.installApp(this.installFrom(this.body(req))));
        });
    }

    /** The panel config, with `enabled:false` (and no platform available) when the plugin is off for this account. */
    protected async configFor(req: Request): Promise<QaapDeviceConfigResponse> {
        const config = await this.devices.config();
        if (await this.enabledFor(req)) {
            return config;
        }
        return {
            enabled: false,
            platforms: config.platforms.map(platform => ({ ...platform, available: false, detail: DISABLED_DETAIL }))
        };
    }

    /** Whether the device plugin is on for the signed-in account of this request. */
    protected async enabledFor(req: Request): Promise<boolean> {
        const context = this.auth.authenticate(req);
        const owner = context.kind === 'unauthorized' ? undefined : context.userLogin;
        return this.enablement.isEnabledFor(owner);
    }

    /**
     * Authentication and same-origin checks, then the operation. Gated operations first check that the plugin is
     * on for the account. `anyHost` accepts a non-loopback `Host`. Errors become `{error:{code,message}}`.
     */
    protected respond(req: Request, res: Response, operation: () => unknown | Promise<unknown>, gated = true, anyHost = false): void {
        if (!this.allow(req, res, anyHost)) {
            return;
        }
        if (req.method === 'POST' && !req.is('application/json')) {
            this.fail(res, new QaapDeviceError('invalid', 'Content-Type must be application/json.'));
            return;
        }
        Promise.resolve()
            .then(async () => {
                if (gated && !(await this.enabledFor(req))) {
                    throw new QaapDeviceError('disabled', DISABLED_DETAIL);
                }
                return operation();
            })
            .then(result => {
                res.json(result);
            })
            .catch(error => this.fail(res, error));
    }

    /** A kept agent screenshot (the transcript's `device_screenshot` rows show it). */
    protected async serveScreenshot(req: Request, res: Response): Promise<void> {
        if (!this.allow(req, res)) {
            return;
        }
        try {
            const image = await this.devices.readScreenshot(queryString(req, 'id') ?? '');
            res.writeHead(200, { 'Content-Type': image.mimeType, 'Cache-Control': 'private, max-age=86400', 'Content-Length': image.data.length });
            res.end(image.data);
        } catch (error) {
            this.fail(res, error);
        }
    }

    /** Multipart MJPEG-style stream of one device's frames until the client disconnects. */
    protected stream(req: Request, res: Response): void {
        if (!this.allow(req, res)) {
            return;
        }
        this.enabledFor(req)
            .then(enabled => {
                if (enabled) {
                    this.startStream(req, res);
                } else {
                    this.fail(res, new QaapDeviceError('disabled', DISABLED_DETAIL));
                }
            })
            .catch(error => this.fail(res, error));
    }

    protected startStream(req: Request, res: Response): void {
        let subscription: Disposable;
        let repeatTimer: ReturnType<typeof setTimeout> | undefined;
        const clearRepeat = (): void => {
            if (repeatTimer !== undefined) {
                clearTimeout(repeatTimer);
                repeatTimer = undefined;
            }
        };
        const deviceId = queryString(req, 'deviceId') ?? '';
        const hostId = queryString(req, 'hostId');
        // Fail before any byte is sent (unknown device, plugin off), so the error keeps its JSON status.
        try {
            this.devices.checkStreamable(deviceId, hostId);
        } catch (error) {
            this.fail(res, error);
            return;
        }
        // Headers first: subscribeFrames hands the cached frame to the listener synchronously, and a write before
        // writeHead sent implicit headers without the multipart type, so the browser never showed a frame.
        res.writeHead(200, {
            'Content-Type': `multipart/x-mixed-replace; boundary=${FRAME_BOUNDARY}`,
            'Cache-Control': 'no-store',
            Connection: 'keep-alive'
        });
        try {
            // When the frame loop gives up (the device stopped answering) the stream ends, and the panel re-subscribes.
            subscription = this.devices.subscribeFrames(deviceId, frame => {
                clearRepeat();
                const written = this.writeFrame(res, frame);
                repeatTimer = setTimeout(() => {
                    repeatTimer = undefined;
                    void this.writeFrame(res, frame);
                }, QAAP_DEVICE_FRAME_REPEAT_MS);
                return written;
            }, () => {
                clearRepeat();
                if (!res.writableEnded) {
                    res.end();
                }
            }, hostId);
        } catch (error) {
            clearRepeat();
            res.end();
            console.warn('[qaap] Could not start the device frame stream:', error);
            return;
        }
        res.on('close', () => {
            clearRepeat();
            subscription.dispose();
        });
    }

    protected writeFrame(res: Response, frame: QaapDeviceFrame): Promise<void> {
        if (res.writableEnded || res.destroyed) {
            return Promise.resolve();
        }
        const head = Buffer.from(`--${FRAME_BOUNDARY}\r\nContent-Type: ${frame.mimeType}\r\nContent-Length: ${frame.data.length}\r\n\r\n`);
        const part = Buffer.concat([head, frame.data, Buffer.from('\r\n')]);
        if (res.write(part)) {
            return Promise.resolve();
        }
        return new Promise<void>(resolve => {
            res.once('drain', () => resolve());
            res.once('close', () => resolve());
        });
    }

    /** Authenticated (signed-in) and same-origin. Writes the refusal itself and returns false otherwise. */
    protected allow(req: Request, res: Response, anyHost = false): boolean {
        const context = this.auth.authenticate(req);
        if (context.kind === 'unauthorized') {
            this.fail(res, new QaapDeviceError('unauthorized', 'Not signed in.'));
            return false;
        }
        if (!this.isSameOrigin(req, anyHost)) {
            this.fail(res, new QaapDeviceError('forbidden', 'Device requests must come from the Qaaq window.'));
            return false;
        }
        return true;
    }

    protected isSameOrigin(req: Request, anyHost = false): boolean {
        const fetchSite = headerValue(req, 'sec-fetch-site');
        if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
            return false;
        }
        const host = headerValue(req, 'host');
        if (host === undefined || (!anyHost && !LOOPBACK_HOST_PATTERN.test(host))) {
            return false;
        }
        const origin = headerValue(req, 'origin');
        return origin === undefined || origin === `${req.protocol}://${host}`;
    }

    protected fail(res: Response, error: unknown): void {
        if (res.headersSent) {
            res.end();
            return;
        }
        if (error instanceof QaapDeviceError) {
            res.status(QAAP_DEVICE_ERROR_STATUS[error.code]).json(this.errorBody(error.code, error.message));
            return;
        }
        console.warn('[qaap] Device request failed:', error);
        res.status(QAAP_DEVICE_ERROR_STATUS.failed).json(this.errorBody('failed', 'The device request failed.'));
    }

    protected errorBody(code: QaapDeviceError['code'], message: string): QaapDeviceErrorBody {
        return { error: { code, message } };
    }

    protected panelCaller(): QaapDeviceCaller {
        return { kind: 'user', conversationId: QAAP_DEVICE_PANEL_CONVERSATION_ID };
    }

    /** The panel acts for the conversation it names (or the panel itself). The body is never trusted for more. */
    protected callerFor(body: Record<string, unknown>): QaapDeviceCaller {
        const conversationId = optionalString(body, 'conversationId');
        if (conversationId === undefined) {
            return this.panelCaller();
        }
        if (!CONVERSATION_ID_PATTERN.test(conversationId)) {
            throw new QaapDeviceError('invalid', 'conversationId is not valid.');
        }
        return { kind: 'user', conversationId };
    }

    protected body(req: Request): Record<string, unknown> {
        const body: unknown = req.body;
        if (typeof body !== 'object' || !body || Array.isArray(body)) {
            throw new QaapDeviceError('invalid', 'The request body must be a JSON object.');
        }
        return body as Record<string, unknown>;
    }

    protected inputFrom(body: Record<string, unknown>): QaapDeviceInputRequest {
        const deviceId = optionalString(body, 'deviceId');
        const hostId = optionalString(body, 'hostId');
        const hostOpt = hostId !== undefined ? { hostId } : {};
        if (deviceId === undefined || !isSafeDeviceId(deviceId)) {
            throw new QaapDeviceError('invalid', 'deviceId is not a valid device id.');
        }
        if (body.kind === 'home' || body.kind === 'back' || body.kind === 'rotate' || body.kind === 'openSettings') {
            return { ...hostOpt, deviceId, kind: body.kind };
        }
        if (body.kind === 'text' && typeof body.text === 'string' && body.text.length > 0 && body.text.length <= 1000) {
            return { ...hostOpt, deviceId, kind: 'text', text: body.text, ...(body.submit === true ? { submit: true } : {}) };
        }
        if (body.kind === 'key' && (body.key === 'enter' || body.key === 'backspace' || body.key === 'wake' || body.key === 'lock')) {
            return { ...hostOpt, deviceId, kind: 'key', key: body.key };
        }
        if (body.kind === 'appearance' && (body.mode === 'toggle' || body.mode === 'light' || body.mode === 'dark')) {
            return { ...hostOpt, deviceId, kind: 'appearance', mode: body.mode };
        }
        if (body.kind === 'textSize' && (body.direction === 'increment' || body.direction === 'decrement')) {
            return { ...hostOpt, deviceId, kind: 'textSize', direction: body.direction };
        }
        if (body.kind === 'openUrl' && typeof body.url === 'string' && isSafeDeviceUrl(body.url)) {
            return { ...hostOpt, deviceId, kind: 'openUrl', url: body.url };
        }
        if (body.kind === 'tap' && typeof body.x === 'number' && typeof body.y === 'number') {
            return { ...hostOpt, deviceId, kind: 'tap', x: body.x, y: body.y };
        }
        if (body.kind === 'touch'
            && (body.phase === 'down' || body.phase === 'move' || body.phase === 'up')
            && typeof body.x === 'number'
            && typeof body.y === 'number') {
            return { ...hostOpt, deviceId, kind: 'touch', phase: body.phase, x: body.x, y: body.y };
        }
        if (body.kind === 'swipe'
            && typeof body.x1 === 'number'
            && typeof body.y1 === 'number'
            && typeof body.x2 === 'number'
            && typeof body.y2 === 'number') {
            const durationMs = typeof body.durationMs === 'number' ? body.durationMs : undefined;
            return { ...hostOpt, deviceId, kind: 'swipe', x1: body.x1, y1: body.y1, x2: body.x2, y2: body.y2, ...(durationMs !== undefined ? { durationMs } : {}) };
        }
        throw new QaapDeviceError('invalid', 'Unsupported device input payload.');
    }

    protected appActionFrom(body: Record<string, unknown>): QaapDeviceAppActionRequest {
        const deviceId = optionalString(body, 'deviceId');
        const hostId = optionalString(body, 'hostId');
        if (deviceId === undefined || !isSafeDeviceId(deviceId)) {
            throw new QaapDeviceError('invalid', 'deviceId is not a valid device id.');
        }
        const appId = optionalString(body, 'appId');
        if (appId === undefined || !isSafeAppId(appId)) {
            throw new QaapDeviceError('invalid', 'appId is not a valid app identifier.');
        }
        if (body.action !== 'launch' && body.action !== 'relaunch' && body.action !== 'terminate') {
            throw new QaapDeviceError('invalid', 'action must be "launch", "relaunch" or "terminate".');
        }
        return { ...(hostId !== undefined ? { hostId } : {}), deviceId, appId, action: body.action };
    }

    protected installFrom(body: Record<string, unknown>): QaapDeviceInstallRequest {
        const deviceId = optionalString(body, 'deviceId');
        const hostId = optionalString(body, 'hostId');
        if (deviceId === undefined || !isSafeDeviceId(deviceId)) {
            throw new QaapDeviceError('invalid', 'deviceId is not a valid device id.');
        }
        const targetPath = optionalString(body, 'path');
        if (targetPath === undefined || targetPath.length === 0 || targetPath.length > 4096) {
            throw new QaapDeviceError('invalid', 'path must be a non-empty local package path.');
        }
        return { ...(hostId !== undefined ? { hostId } : {}), deviceId, path: targetPath };
    }

    protected sshHostAddFrom(body: Record<string, unknown>): QaapDeviceSshHostAddRequest {
        const label = optionalString(body, 'label');
        const target = optionalString(body, 'target');
        if (!label || !target) {
            throw new QaapDeviceError('invalid', 'label and target are required.');
        }
        return {
            id: optionalString(body, 'id'),
            label,
            target,
            port: typeof body.port === 'number' ? body.port : undefined,
            identityFile: optionalString(body, 'identityFile'),
            androidSdkRoot: optionalString(body, 'androidSdkRoot')
        };
    }
}

function headerValue(req: Request, name: string): string | undefined {
    const value = req.headers[name];
    return typeof value === 'string' ? value : undefined;
}

function queryString(req: Request, name: string): string | undefined {
    const value = req.query[name];
    return typeof value === 'string' ? value : undefined;
}

function optionalString(body: Record<string, unknown>, name: string): string | undefined {
    const value = body[name];
    return typeof value === 'string' ? value : undefined;
}

function optionalPlatform(body: Record<string, unknown>): QaapDevicePlatform | undefined {
    const value = body.platform;
    if (value === undefined) {
        return undefined;
    }
    if (value === 'ios' || value === 'android') {
        return value;
    }
    throw new QaapDeviceError('invalid', 'platform must be "ios" or "android".');
}
