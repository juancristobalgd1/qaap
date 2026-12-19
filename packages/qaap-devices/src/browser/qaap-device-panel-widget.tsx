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

import * as React from '@theia/core/shared/react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { codicon, Message, ReactWidget } from '@theia/core/lib/browser';
import { nls } from '@theia/core/lib/common/nls';
import { QaapDeviceClient } from './qaap-device-client';
import { QaapDeviceFrameGeometry } from '../common/qaap-device-frame-geometry';
import {
    QAAP_DEVICE_PANEL_CONVERSATION_ID,
    QaapDeviceConfigResponse,
    QaapDeviceError,
    QaapDeviceInputRequest,
    QaapDeviceListResponse,
    QaapDevice,
    QaapDevicePlatform,
    QaapDeviceSessionInfo,
} from '../common/qaap-device-protocol';

/** Interval of the session poll that picks up devices opened by agents. */
export const QAAP_DEVICE_SESSION_POLL_MS = 4000;
/** While visible, a frame stream that failed or ended is opened again after this delay. */
export const QAAP_DEVICE_FRAME_RETRY_MS = 2000;

const PLATFORMS: readonly QaapDevicePlatform[] = ['ios', 'android'];

/**
 * Work Hub Device panel: live view of the devices Qaaq drives (iOS Simulator / Android Emulator), with tap, Home,
 * Close and an inventory of devices that can be opened by hand. The frame is an MJPEG-style stream bound to the
 * `<img>` only while the widget is visible, so a hidden panel costs no bandwidth.
 */
@injectable()
export class QaapDevicePanelWidget extends ReactWidget {

    static readonly ID = 'qaap-device-panel';

    @inject(QaapDeviceClient)
    protected readonly client: QaapDeviceClient;

    protected config: QaapDeviceConfigResponse | undefined;
    protected inventory: QaapDeviceListResponse | undefined;
    protected openSessions: readonly QaapDeviceSessionInfo[] = [];
    protected selectedDeviceId: string | undefined;
    protected errorMessage: string | undefined;
    protected busy = false;
    protected frameElement: HTMLImageElement | undefined;
    protected pollTimer: number | undefined;
    protected frameRetryTimer: number | undefined;

    @postConstruct()
    protected init(): void {
        this.id = QaapDevicePanelWidget.ID;
        this.title.label = nls.localize('theia/qaap-devices/panelTitle', 'Device');
        this.title.caption = this.title.label;
        this.title.iconClass = codicon('device-mobile');
        this.title.closable = true;
        this.addClass('qaap-device-panel');
        this.node.tabIndex = 0;
        this.update();
    }

    protected override onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        this.startPolling();
        void this.runAction(() => this.loadConfigAndInventory());
    }

    protected override onBeforeDetach(msg: Message): void {
        this.stopPolling();
        this.clearFrameSource();
        super.onBeforeDetach(msg);
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        this.syncFrameSource();
    }

    protected override onAfterHide(msg: Message): void {
        this.clearFrameSource();
        super.onAfterHide(msg);
    }

    protected override onActivateRequest(msg: Message): void {
        super.onActivateRequest(msg);
        this.node.focus();
        this.syncFrameSource();
    }

    protected override render(): React.ReactNode {
        if (this.config === undefined) {
            return <div className='qaap-device-panel-root'>{this.renderErrorOrLoading()}</div>;
        }
        if (!this.config.enabled) {
            return (
                <div className='qaap-device-panel-root'>
                    <div className='qaap-device-panel-state'>
                        {nls.localize('theia/qaap-devices/disabled', 'Device support runs only in the Qaaq desktop app on a machine with Xcode or the Android SDK.')}
                    </div>
                </div>
            );
        }
        return (
            <div className='qaap-device-panel-root'>
                {this.renderToolbar()}
                {this.renderError()}
                {this.openSessions.length > 0 ? this.renderOpenDevices() : this.renderInventory()}
            </div>
        );
    }

    protected renderErrorOrLoading(): React.ReactNode {
        if (this.errorMessage) {
            return this.renderError();
        }
        return <div className='qaap-device-panel-state'>{nls.localize('theia/qaap-devices/loading', 'Loading devices…')}</div>;
    }

    protected renderToolbar(): React.ReactNode {
        return (
            <div className='qaap-device-panel-toolbar' role='toolbar' aria-label={nls.localize('theia/qaap-devices/toolbar', 'Device actions')}>
                <button
                    type='button'
                    className='qaap-device-button'
                    disabled={this.busy}
                    title={nls.localize('theia/qaap-devices/refresh', 'Refresh device list')}
                    aria-label={nls.localize('theia/qaap-devices/refresh', 'Refresh device list')}
                    onClick={this.onRefresh}
                >
                    <i className={codicon('refresh')} aria-hidden='true' />
                </button>
                {this.renderSessionActions()}
            </div>
        );
    }

    protected renderSessionActions(): React.ReactNode {
        const session = this.selectedSession();
        if (!session) {
            return undefined;
        }
        return (
            <>
                <button
                    type='button'
                    className='qaap-device-button'
                    disabled={this.busy}
                    title={nls.localize('theia/qaap-devices/home', 'Home')}
                    aria-label={nls.localize('theia/qaap-devices/home', 'Home')}
                    onClick={this.onHome}
                >
                    <i className={codicon('home')} aria-hidden='true' />
                </button>
                <button
                    type='button'
                    className='qaap-device-button'
                    disabled={this.busy}
                    title={nls.localize('theia/qaap-devices/closeDevice', 'Close device')}
                    aria-label={nls.localize('theia/qaap-devices/closeDevice', 'Close device')}
                    onClick={this.onClose}
                >
                    <i className={codicon('close')} aria-hidden='true' />
                </button>
            </>
        );
    }

    protected renderError(): React.ReactNode {
        if (!this.errorMessage) {
            return undefined;
        }
        return <div className='qaap-device-panel-error' role='status'>{this.errorMessage}</div>;
    }

    protected renderOpenDevices(): React.ReactNode {
        const session = this.selectedSession();
        if (!session) {
            return undefined;
        }
        return (
            <>
                {this.deviceSessions.length > 1 ? this.renderSessionTabs(session) : undefined}
                <div className='qaap-device-frame'>
                    <img
                        ref={this.setFrameElement}
                        className='qaap-device-frame-image'
                        alt={nls.localize('theia/qaap-devices/frameAlt', 'Live view of {0}', session.name)}
                        draggable={false}
                        onClick={this.onFrameClick}
                    />
                </div>
                <div className='qaap-device-meta'>
                    <span className='qaap-device-meta-name'>{session.name}</span>
                    <span className='qaap-device-meta-detail'>
                        {this.platformLabel(session.platform)} · {this.originLabel(session)}
                    </span>
                </div>
            </>
        );
    }

    /**
     * One entry per open device: the panel and agents can hold sessions on the same device. An agent's session wins,
     * so the caption says "Opened by agent".
     */
    protected get deviceSessions(): QaapDeviceSessionInfo[] {
        const byDevice = new Map<string, QaapDeviceSessionInfo>();
        for (const session of this.openSessions) {
            const current = byDevice.get(session.deviceId);
            if (!current || (current.conversationId === QAAP_DEVICE_PANEL_CONVERSATION_ID && session.conversationId !== QAAP_DEVICE_PANEL_CONVERSATION_ID)) {
                byDevice.set(session.deviceId, session);
            }
        }
        return [...byDevice.values()];
    }

    protected renderSessionTabs(selected: QaapDeviceSessionInfo): React.ReactNode {
        return (
            <div className='qaap-device-tabs' role='tablist'>
                {this.deviceSessions.map(session => (
                    <button
                        key={session.deviceId}
                        type='button'
                        role='tab'
                        className='qaap-device-tab'
                        aria-selected={session.deviceId === selected.deviceId}
                        data-device-id={session.deviceId}
                        onClick={this.onSelectSession}
                    >
                        {session.name}
                    </button>
                ))}
            </div>
        );
    }

    protected renderInventory(): React.ReactNode {
        const inventory = this.inventory;
        if (!inventory) {
            return <div className='qaap-device-panel-state'>{nls.localize('theia/qaap-devices/loading', 'Loading devices…')}</div>;
        }
        return (
            <div className='qaap-device-inventory'>
                <div className='qaap-device-panel-state'>
                    {nls.localize('theia/qaap-devices/noOpenDevice', 'No device is open. Open one, or let an agent open one.')}
                </div>
                <div className='qaap-device-platforms'>
                    {inventory.hosts.flatMap(host => host.platforms.map(status => (
                        <div key={`${host.id}-${status.platform}`} className='qaap-device-platform-status'>
                            <span>{this.platformLabel(status.platform)}</span>
                            <span className={status.available ? 'qaap-device-platform-ok' : 'qaap-device-platform-missing'}>
                                {status.available
                                    ? nls.localize('theia/qaap-devices/platformAvailable', 'Available')
                                    : status.detail ?? nls.localize('theia/qaap-devices/platformUnavailable', 'Unavailable')}
                            </span>
                        </div>
                    )))}
                </div>
                {PLATFORMS.map(platform => this.renderPlatformGroup(platform, inventory))}
            </div>
        );
    }

    protected renderPlatformGroup(platform: QaapDevicePlatform, inventory: QaapDeviceListResponse): React.ReactNode {
        const devices = inventory.devices.filter(device => device.platform === platform);
        if (devices.length === 0) {
            return undefined;
        }
        return (
            <section key={platform} className='qaap-device-group'>
                <h3 className='qaap-device-group-title'>{this.platformLabel(platform)}</h3>
                <ul className='qaap-device-list'>
                    {devices.map(device => this.renderDeviceRow(device))}
                </ul>
            </section>
        );
    }

    protected renderDeviceRow(device: QaapDevice): React.ReactNode {
        const detail = [device.version, device.booted ? nls.localize('theia/qaap-devices/booted', 'Running') : undefined]
            .filter((part): part is string => part !== undefined)
            .join(' · ');
        return (
            <li key={`${device.hostId}-${device.id}`} className='qaap-device-row'>
                <div className='qaap-device-row-text'>
                    <span className='qaap-device-row-name'>{device.name}</span>
                    {detail ? <span className='qaap-device-row-detail'>{detail}</span> : undefined}
                </div>
                <button
                    type='button'
                    className='qaap-device-button qaap-device-button-text'
                    disabled={this.busy}
                    data-host-id={device.hostId}
                    data-device-id={device.id}
                    onClick={this.onOpenDevice}
                >
                    {nls.localize('theia/qaap-devices/open', 'Open')}
                </button>
            </li>
        );
    }

    /** Ref callback: the `<img>` is recreated when the panel switches between states, so re-sync its source here. */
    protected readonly setFrameElement = (element: HTMLImageElement | null): void => {
        this.frameElement?.removeEventListener('error', this.onFrameError);
        this.frameElement = element ?? undefined;
        this.frameElement?.addEventListener('error', this.onFrameError);
        this.syncFrameSource();
    };

    /** The stream failed or the server ended it: open it again later, while the panel is visible. */
    protected readonly onFrameError = (): void => {
        this.scheduleFrameRetry();
    };

    protected readonly onRefresh = (): void => {
        void this.runAction(() => this.refreshInventory());
    };

    protected readonly onSelectSession = (event: React.MouseEvent<HTMLButtonElement>): void => {
        const deviceId = event.currentTarget.dataset.deviceId;
        if (!deviceId || deviceId === this.selectedDeviceId) {
            return;
        }
        this.selectedDeviceId = deviceId;
        this.syncFrameSource();
        this.update();
    };

    protected readonly onOpenDevice = (event: React.MouseEvent<HTMLButtonElement>): void => {
        const { hostId, deviceId } = event.currentTarget.dataset;
        if (!hostId || !deviceId) {
            return;
        }
        void this.runAction(async () => {
            const response = await this.client.open({ hostId, deviceId });
            this.selectedDeviceId = response.session.deviceId;
            await this.refreshInventory();
        });
    };

    protected readonly onClose = (): void => {
        const session = this.selectedSession();
        if (!session) {
            return;
        }
        void this.runAction(async () => {
            await this.client.close({ hostId: session.hostId, deviceId: session.deviceId });
            await this.refreshInventory();
        });
    };

    protected readonly onHome = (): void => {
        const deviceId = this.selectedDeviceId;
        if (deviceId) {
            void this.sendInput({ deviceId, kind: 'home' });
        }
    };

    protected readonly onFrameClick = (event: React.MouseEvent<HTMLImageElement>): void => {
        const deviceId = this.selectedDeviceId;
        if (!deviceId) {
            return;
        }
        const image = event.currentTarget;
        const box = image.getBoundingClientRect();
        const natural = image.naturalWidth > 0 && image.naturalHeight > 0
            ? { width: image.naturalWidth, height: image.naturalHeight }
            : undefined;
        const point = QaapDeviceFrameGeometry.normalizeTap(event.clientX, event.clientY, box, natural);
        if (point) {
            void this.sendInput({ deviceId, kind: 'tap', x: point.x, y: point.y });
        }
    };

    protected async loadConfigAndInventory(): Promise<void> {
        this.config = await this.client.config();
        if (this.config.enabled) {
            await this.refreshInventory();
        }
    }

    /** Full inventory (platform status, devices that can be opened) plus the open sessions. */
    protected async refreshInventory(): Promise<void> {
        const inventory = await this.client.list();
        this.inventory = inventory;
        this.openSessions = inventory.open;
        this.reconcileSelection();
    }

    /** Cheap poll of the open sessions only (agents may open devices at any time). */
    protected async pollSessions(): Promise<void> {
        if (!this.config?.enabled) {
            return;
        }
        try {
            const response = await this.client.list({ sessionsOnly: true });
            this.openSessions = response.open;
            this.reconcileSelection();
            this.update();
        } catch (error) {
            this.errorMessage = this.describeError(error);
            this.update();
        }
    }

    protected async sendInput(request: QaapDeviceInputRequest): Promise<void> {
        try {
            await this.client.input(request);
        } catch (error) {
            this.errorMessage = this.describeError(error);
            this.update();
        }
    }

    protected async runAction(action: () => Promise<void>): Promise<void> {
        this.busy = true;
        this.errorMessage = undefined;
        this.update();
        try {
            await action();
        } catch (error) {
            this.errorMessage = this.describeError(error);
        } finally {
            this.busy = false;
            this.update();
        }
    }

    protected startPolling(): void {
        if (this.pollTimer !== undefined) {
            return;
        }
        this.pollTimer = window.setInterval(() => { void this.pollSessions(); }, QAAP_DEVICE_SESSION_POLL_MS);
    }

    protected stopPolling(): void {
        if (this.pollTimer !== undefined) {
            window.clearInterval(this.pollTimer);
            this.pollTimer = undefined;
        }
    }

    protected selectedSession(): QaapDeviceSessionInfo | undefined {
        const sessions = this.deviceSessions;
        return sessions.find(session => session.deviceId === this.selectedDeviceId) ?? sessions[0];
    }

    protected reconcileSelection(): void {
        const selected = this.selectedSession();
        this.selectedDeviceId = selected?.deviceId;
        this.syncFrameSource();
    }

    /** Binds the stream only while visible and an open device is selected. */
    protected syncFrameSource(): void {
        const image = this.frameElement;
        if (!image) {
            return;
        }
        const session = this.selectedSession();
        if (!this.isVisible || !session) {
            this.clearFrameSource();
            return;
        }
        this.cancelFrameRetry();
        const url = this.client.streamUrl(session.deviceId);
        if (image.getAttribute('src') !== url) {
            image.setAttribute('src', url);
        }
    }

    protected clearFrameSource(): void {
        this.cancelFrameRetry();
        this.frameElement?.removeAttribute('src');
    }

    /**
     * Opens the stream again after `QAAP_DEVICE_FRAME_RETRY_MS`, with a changing query parameter so the browser does not
     * reuse the ended response. Only while the panel is visible and a device is selected.
     */
    protected scheduleFrameRetry(): void {
        if (this.frameRetryTimer !== undefined || !this.isVisible) {
            return;
        }
        this.frameRetryTimer = window.setTimeout(() => {
            this.frameRetryTimer = undefined;
            const image = this.frameElement;
            const session = this.selectedSession();
            if (!image || !session || !this.isVisible) {
                return;
            }
            image.setAttribute('src', `${this.client.streamUrl(session.deviceId)}&retry=${Date.now()}`);
        }, QAAP_DEVICE_FRAME_RETRY_MS);
    }

    protected cancelFrameRetry(): void {
        if (this.frameRetryTimer !== undefined) {
            window.clearTimeout(this.frameRetryTimer);
            this.frameRetryTimer = undefined;
        }
    }

    protected platformLabel(platform: QaapDevicePlatform): string {
        return platform === 'ios'
            ? nls.localize('theia/qaap-devices/platformIos', 'iOS Simulator')
            : nls.localize('theia/qaap-devices/platformAndroid', 'Android Emulator');
    }

    protected originLabel(session: QaapDeviceSessionInfo): string {
        return session.conversationId === QAAP_DEVICE_PANEL_CONVERSATION_ID
            ? nls.localize('theia/qaap-devices/openedByPanel', 'Opened from this panel')
            : nls.localize('theia/qaap-devices/openedByAgent', 'Opened by agent');
    }

    protected describeError(error: unknown): string {
        if (error instanceof QaapDeviceError) {
            return error.message;
        }
        return nls.localize('theia/qaap-devices/unknownError', 'The device service failed. Try again.');
    }
}
