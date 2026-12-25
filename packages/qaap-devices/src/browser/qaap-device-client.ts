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

import { injectable } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import {
    QAAP_USER_DEVICE_API_PATH,
    QAAP_USER_DEVICE_ROUTES,
    QaapDeviceAppActionRequest,
    QaapDeviceAppsResponse,
    QaapDeviceCloseRequest,
    QaapDeviceCloseResponse,
    QaapDeviceConfigResponse,
    QaapDeviceError,
    QaapDeviceErrorBody,
    QaapDeviceErrorCode,
    QaapDeviceInputRequest,
    QaapDeviceInstallRequest,
    QaapDeviceInstallResponse,
    QaapDeviceListRequest,
    QaapDeviceListResponse,
    QaapDeviceOpenRequest,
    QaapDeviceOpenResponse,
    QaapDeviceScreenshotRequest,
    QaapDeviceScreenshotResponse,
    QaapDeviceSshHostAddRequest,
    QaapDeviceSshHostAddResponse,
    QaapDeviceSshHostRemoveResponse,
} from '../common/qaap-device-protocol';

/**
 * Same-origin client for the user device routes (`QAAP_USER_DEVICE_API_PATH`) used by the Device panel.
 * Errors come back as `{ error: { code, message } }` and are thrown as {@link QaapDeviceError}.
 */
@injectable()
export class QaapDeviceClient {

    config(): Promise<QaapDeviceConfigResponse> {
        return this.send<QaapDeviceConfigResponse>('GET', QAAP_USER_DEVICE_ROUTES.config);
    }

    list(request: QaapDeviceListRequest = {}): Promise<QaapDeviceListResponse> {
        const query = new URLSearchParams();
        if (request.hostId) {
            query.set('hostId', request.hostId);
        }
        if (request.sessionsOnly) {
            query.set('sessionsOnly', '1');
        }
        const suffix = query.toString();
        return this.send<QaapDeviceListResponse>('GET', suffix ? `${QAAP_USER_DEVICE_ROUTES.list}?${suffix}` : QAAP_USER_DEVICE_ROUTES.list);
    }

    open(request: QaapDeviceOpenRequest): Promise<QaapDeviceOpenResponse> {
        return this.send<QaapDeviceOpenResponse>('POST', QAAP_USER_DEVICE_ROUTES.open, request);
    }

    close(request: QaapDeviceCloseRequest): Promise<QaapDeviceCloseResponse> {
        return this.send<QaapDeviceCloseResponse>('POST', QAAP_USER_DEVICE_ROUTES.close, request);
    }

    async input(request: QaapDeviceInputRequest): Promise<void> {
        await this.send<unknown>('POST', QAAP_USER_DEVICE_ROUTES.input, request);
    }

    screenshot(request: QaapDeviceScreenshotRequest): Promise<QaapDeviceScreenshotResponse> {
        return this.send<QaapDeviceScreenshotResponse>('POST', QAAP_USER_DEVICE_ROUTES.screenshot, request);
    }

    addSshHost(request: QaapDeviceSshHostAddRequest): Promise<QaapDeviceSshHostAddResponse> {
        return this.send<QaapDeviceSshHostAddResponse>('POST', QAAP_USER_DEVICE_ROUTES.hosts, request);
    }

    removeSshHost(hostId: string): Promise<QaapDeviceSshHostRemoveResponse> {
        return this.send<QaapDeviceSshHostRemoveResponse>('DELETE', `${QAAP_USER_DEVICE_ROUTES.hosts}/${encodeURIComponent(hostId)}`);
    }

    listApps(deviceId: string, hostId?: string): Promise<QaapDeviceAppsResponse> {
        const query = new URLSearchParams({ deviceId });
        if (hostId && hostId !== 'local') {
            query.set('hostId', hostId);
        }
        return this.send<QaapDeviceAppsResponse>('GET', `${QAAP_USER_DEVICE_ROUTES.apps}?${query.toString()}`);
    }

    async appAction(request: QaapDeviceAppActionRequest): Promise<void> {
        await this.send<unknown>('POST', QAAP_USER_DEVICE_ROUTES.appAction, request);
    }

    installApp(request: QaapDeviceInstallRequest): Promise<QaapDeviceInstallResponse> {
        return this.send<QaapDeviceInstallResponse>('POST', QAAP_USER_DEVICE_ROUTES.install, request);
    }

    /** URL of the live `multipart/x-mixed-replace` frame stream; usable directly as an `<img src>`. */
    streamUrl(deviceId: string, hostId?: string): string {
        const query = new URLSearchParams({ deviceId });
        if (hostId && hostId !== 'local') {
            query.set('hostId', hostId);
        }
        return `${QAAP_USER_DEVICE_API_PATH}${QAAP_USER_DEVICE_ROUTES.stream}?${query.toString()}`;
    }

    protected async send<T>(method: 'GET' | 'POST' | 'DELETE', route: string, body?: unknown): Promise<T> {
        const path = `${QAAP_USER_DEVICE_API_PATH}${route}`;
        const init: RequestInit = { method, credentials: 'same-origin' };
        if (body !== undefined) {
            init.headers = { 'Content-Type': 'application/json' };
            init.body = JSON.stringify(body);
        }
        let response: Response;
        try {
            response = await fetch(path, init);
        } catch {
            throw new QaapDeviceError('unavailable', nls.localize('theia/qaap-devices/networkError', 'The device service could not be reached.'));
        }
        const parsed = await this.parse(response);
        if (!response.ok) {
            throw this.toError(response.status, parsed);
        }
        return parsed as T;
    }

    protected async parse(response: Response): Promise<unknown> {
        const text = await response.text();
        if (!text) {
            return undefined;
        }
        try {
            return JSON.parse(text) as unknown;
        } catch {
            return undefined;
        }
    }

    protected toError(status: number, parsed: unknown): QaapDeviceError {
        if (this.isErrorBody(parsed)) {
            return new QaapDeviceError(parsed.error.code, parsed.error.message);
        }
        const code: QaapDeviceErrorCode = status === 404 ? 'not-found' : 'failed';
        return new QaapDeviceError(code, nls.localize('theia/qaap-devices/httpError', 'The device service returned HTTP {0}.', status));
    }

    protected isErrorBody(value: unknown): value is QaapDeviceErrorBody {
        if (typeof value !== 'object' || !value || !('error' in value)) {
            return false;
        }
        const error = (value as { error?: { code?: unknown; message?: unknown } }).error;
        return typeof error?.code === 'string' && typeof error.message === 'string';
    }
}
