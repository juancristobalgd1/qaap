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
    QAAP_DEVICE_ERROR_STATUS,
    QAAP_DEVICE_PANEL_CONVERSATION_ID,
    QAAP_USER_DEVICE_API_PATH,
    QAAP_USER_DEVICE_ROUTES,
    QaapDeviceCaller,
    QaapDeviceError,
    QaapDeviceErrorBody,
    QaapDeviceInputRequest,
    QaapDevicePlatform
} from '../common/qaap-device-protocol';
import { isSafeDeviceId } from '../common/qaap-device-parsers';
import { QaapDeviceFrame, QaapDeviceService } from './qaap-device-service';

const BODY_LIMIT = '64kb';
const json = express.json;
const FRAME_BOUNDARY = 'qaaqframe';
const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const LOOPBACK_HOST_PATTERN = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i;

/**
 * Routes the Device panel calls (signed-in user). Every route is same-origin only: a cross-site `Sec-Fetch-Site`, a
 * foreign `Origin`, or a non-loopback `Host` is refused before anything else happens.
 */
@injectable()
export class QaapUserDeviceEndpoint implements BackendApplicationContribution {

    @inject(QaapDeviceService)
    protected readonly devices: QaapDeviceService;

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    configure(app: Application): void {
        const base = QAAP_USER_DEVICE_API_PATH;
        app.get(`${base}${QAAP_USER_DEVICE_ROUTES.config}`, (req, res) => {
            this.respond(req, res, () => this.devices.config());
        });
        app.get(`${base}${QAAP_USER_DEVICE_ROUTES.list}`, (req, res) => {
            this.respond(req, res, () => this.devices.list(this.panelCaller(), {
                hostId: queryString(req, 'hostId'),
                sessionsOnly: queryString(req, 'sessionsOnly') === '1'
            }));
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
            this.respond(req, res, () => {
                const body = this.body(req);
                return this.devices.close(this.callerFor(body), {
                    hostId: optionalString(body, 'hostId'),
                    deviceId: optionalString(body, 'deviceId'),
                    shutdown: body.shutdown === true
                });
            });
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
    }

    /** Authentication and same-origin checks, then the operation. Errors become `{error:{code,message}}`. */
    protected respond(req: Request, res: Response, operation: () => unknown | Promise<unknown>): void {
        if (!this.allow(req, res)) {
            return;
        }
        if (req.method === 'POST' && !req.is('application/json')) {
            this.fail(res, new QaapDeviceError('invalid', 'Content-Type must be application/json.'));
            return;
        }
        Promise.resolve()
            .then(operation)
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
        let subscription: Disposable;
        try {
            const deviceId = queryString(req, 'deviceId') ?? '';
            // When the frame loop gives up (the device stopped answering) the stream ends, and the panel re-subscribes.
            subscription = this.devices.subscribeFrames(deviceId, frame => this.writeFrame(res, frame), () => {
                if (!res.writableEnded) {
                    res.end();
                }
            });
        } catch (error) {
            this.fail(res, error);
            return;
        }
        res.on('close', () => subscription.dispose());
        res.writeHead(200, {
            'Content-Type': `multipart/x-mixed-replace; boundary=${FRAME_BOUNDARY}`,
            'Cache-Control': 'no-store',
            Connection: 'keep-alive'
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
    protected allow(req: Request, res: Response): boolean {
        const context = this.auth.authenticate(req);
        if (context.kind === 'unauthorized') {
            this.fail(res, new QaapDeviceError('unauthorized', 'Not signed in.'));
            return false;
        }
        if (!this.isSameOrigin(req)) {
            this.fail(res, new QaapDeviceError('forbidden', 'Device requests must come from the Qaaq window.'));
            return false;
        }
        return true;
    }

    protected isSameOrigin(req: Request): boolean {
        const fetchSite = headerValue(req, 'sec-fetch-site');
        if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
            return false;
        }
        const host = headerValue(req, 'host');
        if (host === undefined || !LOOPBACK_HOST_PATTERN.test(host)) {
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
        if (deviceId === undefined || !isSafeDeviceId(deviceId)) {
            throw new QaapDeviceError('invalid', 'deviceId is not a valid device id.');
        }
        if (body.kind === 'home') {
            return { deviceId, kind: 'home' };
        }
        if (body.kind === 'tap' && typeof body.x === 'number' && typeof body.y === 'number') {
            return { deviceId, kind: 'tap', x: body.x, y: body.y };
        }
        if (body.kind === 'touch'
            && (body.phase === 'down' || body.phase === 'move' || body.phase === 'up')
            && typeof body.x === 'number'
            && typeof body.y === 'number') {
            return { deviceId, kind: 'touch', phase: body.phase, x: body.x, y: body.y };
        }
        if (body.kind === 'swipe'
            && typeof body.x1 === 'number'
            && typeof body.y1 === 'number'
            && typeof body.x2 === 'number'
            && typeof body.y2 === 'number') {
            const durationMs = typeof body.durationMs === 'number' ? body.durationMs : undefined;
            return { deviceId, kind: 'swipe', x1: body.x1, y1: body.y1, x2: body.x2, y2: body.y2, ...(durationMs !== undefined ? { durationMs } : {}) };
        }
        throw new QaapDeviceError('invalid', 'Input must be a tap {x,y}, touch {phase,x,y}, swipe {x1,y1,x2,y2} or home.');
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
