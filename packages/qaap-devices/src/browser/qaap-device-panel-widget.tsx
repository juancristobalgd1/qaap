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
import { QaapDeviceFrameStartWatch } from '../common/qaap-device-frame-start-watch';
import {
    QAAP_DEVICE_PANEL_CONVERSATION_ID,
    QaapDevice,
    QaapDeviceConfigResponse,
    QaapDeviceError,
    QaapDeviceInputRequest,
    QaapDeviceListResponse,
    QaapDeviceOpeningInfo,
    QaapDevicePlatform,
    QaapDeviceSessionInfo,
} from '../common/qaap-device-protocol';

/** Interval of the session poll that picks up devices opened or booting from agents (pure in-memory endpoint). */
export const QAAP_DEVICE_SESSION_POLL_MS = 2000;
/** While visible, a frame stream that failed or ended is opened again after this delay. */
export const QAAP_DEVICE_FRAME_RETRY_MS = 1000;
/** A live view that has no first frame this long after it was bound shows an error with a Retry action. */
export const QAAP_DEVICE_FRAME_START_TIMEOUT_MS = 15_000;
/** Pointer movement below this distance (px) counts as a tap on Android; above it sends a swipe. */
const SWIPE_THRESHOLD_PX = 8;
/** Minimum interval between live iOS touch-move messages (~60 Hz). */
const TOUCH_MOVE_INTERVAL_MS = 16;
/** Coalescing window for wheel-to-swipe gestures. */
const WHEEL_FLUSH_MS = 80;

const PLATFORMS: readonly QaapDevicePlatform[] = ['ios', 'android'];

interface ActivePointerGesture {
    readonly pointerId: number;
    readonly deviceId: string;
    readonly platform: QaapDevicePlatform;
    readonly startClientX: number;
    readonly startClientY: number;
    readonly startX: number;
    readonly startY: number;
    readonly startedAt: number;
    lastX: number;
    lastY: number;
    lastMoveSentAt: number;
}

interface TouchRipple {
    readonly id: number;
    readonly xPercent: number;
    readonly yPercent: number;
}

/**
 * Work Hub Device panel: live 30 FPS view of the devices Qaaq drives (iOS Simulator / Android Emulator),
 * with low-latency tap/drag/swipe/scroll, Home, Close, a top loading bar whenever a device is opening or
 * connecting, and compact outline buttons. The frame stream binds only while visible.
 */
@injectable()
export class QaapDevicePanelWidget extends ReactWidget {

    static readonly ID = 'qaap-device-panel';

    @inject(QaapDeviceClient)
    protected readonly client: QaapDeviceClient;

    protected config: QaapDeviceConfigResponse | undefined;
    protected inventory: QaapDeviceListResponse | undefined;
    protected openSessions: readonly QaapDeviceSessionInfo[] = [];
    protected backendOpening: readonly QaapDeviceOpeningInfo[] = [];
    protected openingLocal: QaapDeviceOpeningInfo | undefined;
    protected closingDeviceName: string | undefined;
    protected stoppingDeviceId: string | undefined;
    protected stoppingDeviceName: string | undefined;
    protected refreshing = false;
    protected activeQuickBar: 'text' | 'url' | undefined;
    protected activeMenu: 'controls' | 'more' | undefined;
    protected quickBarValue = '';
    protected screenshotSaved = false;
    protected screenshotFeedbackTimer: number | undefined;
    protected selectedDeviceId: string | undefined;
    protected errorMessage: string | undefined;
    protected busy = false;
    protected frameElement: HTMLImageElement | undefined;
    protected frameLoaded = false;
    /** True when the bound stream produced no first frame within `QAAP_DEVICE_FRAME_START_TIMEOUT_MS`. */
    protected frameTimedOut = false;
    protected readonly frameStartWatch = new QaapDeviceFrameStartWatch({
        setTimeout: (callback, ms) => window.setTimeout(callback, ms),
        clearTimeout: handle => window.clearTimeout(handle as number)
    });
    protected activeStreamDeviceId: string | undefined;
    protected pollTimer: number | undefined;
    protected frameRetryTimer: number | undefined;
    protected activeGesture: ActivePointerGesture | undefined;
    protected touchRipple: TouchRipple | undefined;
    protected rippleSeq = 0;
    protected rippleTimer: number | undefined;
    protected wheelTimer: number | undefined;
    protected wheelDeltaX = 0;
    protected wheelDeltaY = 0;
    protected wheelOrigin: { deviceId: string; x: number; y: number } | undefined;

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
        this.clearTransientTimers();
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
            return (
                <div className='qaap-device-panel-root'>
                    {this.renderTopLoader()}
                    {this.renderErrorOrLoading()}
                </div>
            );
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
            <div className='qaap-device-panel-root' onKeyDown={this.onPanelKeyDown}>
                {this.renderTopLoader()}
                {this.renderToolbar()}
                {this.renderQuickBar()}
                {this.renderError()}
                {this.openSessions.length > 0 ? this.renderOpenDevices() : this.renderInventory()}
            </div>
        );
    }

    /** Status message for the top loader bar, or `undefined` when idle and streaming. */
    protected activeLoadingMessage(): string | undefined {
        const opening = this.activeOpeningDevice();
        if (opening) {
            return nls.localize('theia/qaap-devices/openingDevice', 'Opening {0}…', opening.name);
        }
        if (this.stoppingDeviceName) {
            return nls.localize('theia/qaap-devices/stoppingDevice', 'Stopping {0}…', this.stoppingDeviceName);
        }
        if (this.closingDeviceName) {
            return nls.localize('theia/qaap-devices/closingDevice', 'Closing {0}…', this.closingDeviceName);
        }
        const session = this.selectedSession();
        if (session && !this.frameLoaded && !this.frameTimedOut) {
            return nls.localize('theia/qaap-devices/connectingDevice', 'Connecting to {0}…', session.name);
        }
        if (this.refreshing) {
            return nls.localize('theia/qaap-devices/refreshingDevices', 'Refreshing devices…');
        }
        if (this.config === undefined && !this.errorMessage) {
            return nls.localize('theia/qaap-devices/loading', 'Loading devices…');
        }
        return undefined;
    }

    protected activeOpeningDevice(): QaapDeviceOpeningInfo | undefined {
        return this.openingLocal ?? this.backendOpening[0];
    }

    /** Prominent top loader bar with indeterminate progress strip and spinner while a device is booting/connecting. */
    protected renderTopLoader(): React.ReactNode {
        const message = this.activeLoadingMessage();
        if (!message) {
            return undefined;
        }
        return (
            <div className='qaap-device-loader' role='status' aria-live='polite'>
                <div className='qaap-device-loader-bar' aria-hidden='true' />
                <div className='qaap-device-loader-content'>
                    <i className={`${codicon('loading')} codicon-modifier-spin qaap-device-loader-spinner`} aria-hidden='true' />
                    <span className='qaap-device-loader-label'>{message}</span>
                </div>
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
        const isAndroid = session.platform === 'android';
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
                    title={nls.localize('theia/qaap-devices/back', 'Back')}
                    aria-label={nls.localize('theia/qaap-devices/back', 'Back')}
                    onClick={this.onBack}
                >
                    <i className={codicon('arrow-left')} aria-hidden='true' />
                </button>
                <span className='qaap-device-toolbar-sep' aria-hidden='true' />
                <button
                    type='button'
                    className='qaap-device-button'
                    disabled={this.busy}
                    title={nls.localize('theia/qaap-devices/toggleAppearance', 'Toggle light / dark appearance')}
                    aria-label={nls.localize('theia/qaap-devices/toggleAppearance', 'Toggle light / dark appearance')}
                    onClick={this.onToggleAppearance}
                >
                    <i className={codicon('color-mode')} aria-hidden='true' />
                </button>
                <button
                    type='button'
                    className={`qaap-device-button${this.activeQuickBar === 'text' ? ' qaap-device-button-active' : ''}`}
                    disabled={this.busy}
                    aria-pressed={this.activeQuickBar === 'text'}
                    title={nls.localize('theia/qaap-devices/typeText', 'Type text on device')}
                    aria-label={nls.localize('theia/qaap-devices/typeText', 'Type text on device')}
                    onClick={this.onToggleTextBar}
                >
                    <span className='qaap-device-button-glyph' aria-hidden='true'>T</span>
                </button>
                <div className='qaap-device-menu-anchor'>
                    <button
                        type='button'
                        className={`qaap-device-button${this.activeMenu === 'controls' ? ' qaap-device-button-active' : ''}`}
                        disabled={this.busy}
                        aria-expanded={this.activeMenu === 'controls'}
                        aria-haspopup='menu'
                        title={nls.localize('theia/qaap-devices/deviceControls', 'Display & device controls')}
                        aria-label={nls.localize('theia/qaap-devices/deviceControls', 'Display & device controls')}
                        onClick={this.onToggleControlsMenu}
                    >
                        <i className={codicon('settings')} aria-hidden='true' />
                    </button>
                    {this.activeMenu === 'controls' ? (
                        <div className='qaap-device-menu' role='menu'>
                            <div className='qaap-device-menu-row'>
                                <span className='qaap-device-menu-label'>{nls.localize('theia/qaap-devices/textSize', 'Text size')}</span>
                                <div className='qaap-device-menu-stepper'>
                                    <button
                                        type='button'
                                        className='qaap-device-button'
                                        title={nls.localize('theia/qaap-devices/decreaseTextSize', 'Decrease text size')}
                                        aria-label={nls.localize('theia/qaap-devices/decreaseTextSize', 'Decrease text size')}
                                        onClick={this.onDecrementTextSize}
                                    >
                                        A−
                                    </button>
                                    <button
                                        type='button'
                                        className='qaap-device-button'
                                        title={nls.localize('theia/qaap-devices/increaseTextSize', 'Increase text size')}
                                        aria-label={nls.localize('theia/qaap-devices/increaseTextSize', 'Increase text size')}
                                        onClick={this.onIncrementTextSize}
                                    >
                                        A+
                                    </button>
                                </div>
                            </div>
                            {isAndroid ? (
                                <button type='button' role='menuitem' className='qaap-device-menu-item' onClick={this.onRotate}>
                                    <i className={codicon('sync')} aria-hidden='true' />
                                    <span>{nls.localize('theia/qaap-devices/rotateDevice', 'Rotate portrait / landscape')}</span>
                                </button>
                            ) : undefined}
                            {isAndroid ? (
                                <button type='button' role='menuitem' className='qaap-device-menu-item' onClick={this.onWake}>
                                    <i className={codicon('lightbulb')} aria-hidden='true' />
                                    <span>{nls.localize('theia/qaap-devices/wakeScreen', 'Wake screen')}</span>
                                </button>
                            ) : undefined}
                            <button type='button' role='menuitem' className='qaap-device-menu-item' onClick={this.onOpenSettings}>
                                <i className={codicon('settings-gear')} aria-hidden='true' />
                                <span>{nls.localize('theia/qaap-devices/openSettings', 'Open Settings app')}</span>
                            </button>
                        </div>
                    ) : undefined}
                </div>
                <button
                    type='button'
                    className='qaap-device-button'
                    disabled={this.busy}
                    title={nls.localize('theia/qaap-devices/takeScreenshot', 'Save screenshot')}
                    aria-label={nls.localize('theia/qaap-devices/takeScreenshot', 'Save screenshot')}
                    onClick={this.onScreenshot}
                >
                    <i className={codicon(this.screenshotSaved ? 'check' : 'device-camera')} aria-hidden='true' />
                </button>
                <div className='qaap-device-menu-anchor'>
                    <button
                        type='button'
                        className={`qaap-device-button${this.activeMenu === 'more' ? ' qaap-device-button-active' : ''}`}
                        disabled={this.busy}
                        aria-expanded={this.activeMenu === 'more'}
                        aria-haspopup='menu'
                        title={nls.localize('theia/qaap-devices/moreActions', 'More device actions')}
                        aria-label={nls.localize('theia/qaap-devices/moreActions', 'More device actions')}
                        onClick={this.onToggleMoreMenu}
                    >
                        <i className={codicon('ellipsis')} aria-hidden='true' />
                    </button>
                    {this.activeMenu === 'more' ? (
                        <div className='qaap-device-menu' role='menu'>
                            <button type='button' role='menuitem' className='qaap-device-menu-item' onClick={this.onOpenUrlBar}>
                                <i className={codicon('link-external')} aria-hidden='true' />
                                <span>{nls.localize('theia/qaap-devices/openUrl', 'Open URL / Deep link…')}</span>
                            </button>
                            <button type='button' role='menuitem' className='qaap-device-menu-item qaap-device-menu-item-danger' onClick={this.onStopCurrentDevice}>
                                <i className={codicon('debug-stop')} aria-hidden='true' />
                                <span>{nls.localize('theia/qaap-devices/stopDevice', 'Stop device')}</span>
                            </button>
                        </div>
                    ) : undefined}
                </div>
                <button
                    type='button'
                    className='qaap-device-button qaap-device-toolbar-close'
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

    protected renderQuickBar(): React.ReactNode {
        const session = this.selectedSession();
        if (!session || !this.activeQuickBar) {
            return undefined;
        }
        const isUrl = this.activeQuickBar === 'url';
        return (
            <form className='qaap-device-quick-bar' onSubmit={this.onSubmitQuickBar}>
                <input
                    type={isUrl ? 'url' : 'text'}
                    className='qaap-device-quick-input'
                    autoFocus
                    value={this.quickBarValue}
                    placeholder={isUrl
                        ? nls.localize('theia/qaap-devices/openUrlPlaceholder', 'https://… or myapp://…')
                        : nls.localize('theia/qaap-devices/typeTextPlaceholder', 'Type text to send to device…')}
                    onChange={this.onQuickBarChange}
                />
                <button type='submit' className='qaap-device-button qaap-device-button-text' disabled={this.busy || this.quickBarValue.trim().length === 0}>
                    {isUrl
                        ? nls.localize('theia/qaap-devices/open', 'Open')
                        : nls.localize('theia/qaap-devices/send', 'Send')}
                </button>
                {!isUrl ? (
                    <>
                        <button
                            type='button'
                            className='qaap-device-button'
                            disabled={this.busy}
                            title={nls.localize('theia/qaap-devices/keyEnter', 'Press Enter')}
                            aria-label={nls.localize('theia/qaap-devices/keyEnter', 'Press Enter')}
                            onClick={this.onKeyEnter}
                        >
                            ↵
                        </button>
                        <button
                            type='button'
                            className='qaap-device-button'
                            disabled={this.busy}
                            title={nls.localize('theia/qaap-devices/keyBackspace', 'Press Backspace')}
                            aria-label={nls.localize('theia/qaap-devices/keyBackspace', 'Press Backspace')}
                            onClick={this.onKeyBackspace}
                        >
                            ⌫
                        </button>
                    </>
                ) : undefined}
                <button
                    type='button'
                    className='qaap-device-button'
                    title={nls.localize('theia/qaap-devices/dismiss', 'Dismiss')}
                    aria-label={nls.localize('theia/qaap-devices/dismiss', 'Dismiss')}
                    onClick={this.onDismissQuickBar}
                >
                    <i className={codicon('close')} aria-hidden='true' />
                </button>
            </form>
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
        const ripple = this.touchRipple;
        return (
            <>
                {this.deviceSessions.length > 1 ? this.renderSessionTabs(session) : undefined}
                <div className='qaap-device-frame'>
                    <img
                        ref={this.setFrameElement}
                        className={`qaap-device-frame-image${this.frameLoaded ? '' : ' qaap-device-frame-image-loading'}`}
                        alt={nls.localize('theia/qaap-devices/frameAlt', 'Live view of {0}', session.name)}
                        draggable={false}
                        onLoad={this.onFrameLoad}
                        onPointerDown={this.onFramePointerDown}
                        onPointerMove={this.onFramePointerMove}
                        onPointerUp={this.onFramePointerUp}
                        onPointerCancel={this.onFramePointerCancel}
                        onWheel={this.onFrameWheel}
                    />
                    {this.frameTimedOut ? (
                        <div className='qaap-device-frame-timeout' role='alert'>
                            <span>{nls.localize('theia/qaap-devices/frameTimeout', 'The screen did not start. The device may still be booting.')}</span>
                            <button type='button' className='qaap-device-button qaap-device-button-text' onClick={this.onRetryFrame}>
                                {nls.localize('theia/qaap-devices/retry', 'Retry')}
                            </button>
                        </div>
                    ) : !this.frameLoaded ? (
                        <div className='qaap-device-frame-loading' aria-hidden='true'>
                            <i className={`${codicon('loading')} codicon-modifier-spin`} />
                            <span>{nls.localize('theia/qaap-devices/startingScreen', 'Starting screen…')}</span>
                        </div>
                    ) : undefined}
                    {ripple ? (
                        <span
                            key={ripple.id}
                            className='qaap-device-touch-ripple'
                            style={{ left: `${ripple.xPercent}%`, top: `${ripple.yPercent}%` }}
                            aria-hidden='true'
                        />
                    ) : undefined}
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
        const isOpeningThis = this.activeOpeningDevice()?.deviceId === device.id;
        const isStoppingThis = this.stoppingDeviceId === device.id;
        return (
            <li key={`${device.hostId}-${device.id}`} className='qaap-device-row'>
                <div className='qaap-device-row-text'>
                    <span className='qaap-device-row-name'>{device.name}</span>
                    {detail ? <span className='qaap-device-row-detail'>{detail}</span> : undefined}
                </div>
                <div className='qaap-device-row-actions'>
                    {device.booted ? (
                        <button
                            type='button'
                            className='qaap-device-button qaap-device-button-text qaap-device-button-danger'
                            disabled={this.busy || isOpeningThis || isStoppingThis}
                            data-host-id={device.hostId}
                            data-device-id={device.id}
                            title={nls.localize('theia/qaap-devices/stopDevice', 'Stop device')}
                            onClick={this.onStopDevice}
                        >
                            {isStoppingThis ? (
                                <>
                                    <i className={`${codicon('loading')} codicon-modifier-spin qaap-device-button-spinner`} aria-hidden='true' />
                                    <span>{nls.localize('theia/qaap-devices/stopping', 'Stopping…')}</span>
                                </>
                            ) : (
                                <>
                                    <i className={codicon('debug-stop')} aria-hidden='true' />
                                    <span>{nls.localize('theia/qaap-devices/stop', 'Stop')}</span>
                                </>
                            )}
                        </button>
                    ) : undefined}
                    <button
                        type='button'
                        className='qaap-device-button qaap-device-button-text'
                        disabled={this.busy || isOpeningThis || isStoppingThis}
                        data-host-id={device.hostId}
                        data-device-id={device.id}
                        onClick={this.onOpenDevice}
                    >
                        {isOpeningThis ? (
                            <>
                                <i className={`${codicon('loading')} codicon-modifier-spin qaap-device-button-spinner`} aria-hidden='true' />
                                <span>{nls.localize('theia/qaap-devices/opening', 'Opening…')}</span>
                            </>
                        ) : nls.localize('theia/qaap-devices/open', 'Open')}
                    </button>
                </div>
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

    protected readonly onFrameLoad = (): void => {
        this.frameStartWatch.cancel();
        if (!this.frameLoaded || this.frameTimedOut) {
            this.frameLoaded = true;
            this.frameTimedOut = false;
            this.update();
        }
    };

    /** The first frame did not arrive in time: show the error state with a Retry action. */
    protected readonly onFrameStartTimeout = (): void => {
        if (this.frameLoaded) {
            return;
        }
        this.frameTimedOut = true;
        this.update();
    };

    /** Re-opens the selected device and binds its stream again. */
    protected readonly onRetryFrame = (): void => {
        const session = this.selectedSession();
        if (!session) {
            return;
        }
        this.frameTimedOut = false;
        this.frameLoaded = false;
        this.update();
        void this.runAction(async () => {
            try {
                await this.client.open({ hostId: session.hostId, deviceId: session.deviceId });
            } finally {
                // Bind the stream again even when the open failed: the timer then reports the state again.
                this.activeStreamDeviceId = undefined;
                this.syncFrameSource();
            }
        });
    };

    /** The stream failed or the server ended it: open it again later, while the panel is visible. */
    protected readonly onFrameError = (): void => {
        this.scheduleFrameRetry();
    };

    protected readonly onRefresh = (): void => {
        this.refreshing = true;
        void this.runAction(async () => {
            try {
                await this.refreshInventory();
            } finally {
                this.refreshing = false;
            }
        });
    };

    protected readonly onSelectSession = (event: React.MouseEvent<HTMLButtonElement>): void => {
        const deviceId = event.currentTarget.dataset.deviceId;
        if (!deviceId || deviceId === this.selectedDeviceId) {
            return;
        }
        this.selectedDeviceId = deviceId;
        this.frameLoaded = false;
        this.syncFrameSource();
        this.update();
    };

    protected readonly onOpenDevice = (event: React.MouseEvent<HTMLButtonElement>): void => {
        const { hostId, deviceId } = event.currentTarget.dataset;
        if (!hostId || !deviceId) {
            return;
        }
        const candidate = this.inventory?.devices.find(device => device.id === deviceId && device.hostId === hostId);
        this.openingLocal = {
            hostId,
            deviceId,
            platform: candidate?.platform ?? 'ios',
            name: candidate?.name ?? deviceId,
            startedAt: Date.now()
        };
        void this.runAction(async () => {
            try {
                const response = await this.client.open({ hostId, deviceId });
                // Switch immediately to the live stream using the returned session without stalling on a full inventory re-scan.
                this.openSessions = [
                    ...this.openSessions.filter(session => session.sessionId !== response.session.sessionId),
                    response.session
                ];
                this.selectedDeviceId = response.session.deviceId;
                this.frameLoaded = false;
                this.reconcileSelection();
            } finally {
                this.openingLocal = undefined;
            }
        });
    };

    protected readonly onClose = (): void => {
        const session = this.selectedSession();
        if (!session) {
            return;
        }
        this.activeMenu = undefined;
        this.activeQuickBar = undefined;
        this.closingDeviceName = session.name;
        void this.runAction(async () => {
            try {
                await this.client.close({ hostId: session.hostId, deviceId: session.deviceId });
                await this.refreshInventory();
            } finally {
                this.closingDeviceName = undefined;
            }
        });
    };

    protected readonly onStopDevice = (event: React.MouseEvent<HTMLButtonElement>): void => {
        const { hostId, deviceId } = event.currentTarget.dataset;
        if (!hostId || !deviceId) {
            return;
        }
        const candidate = this.inventory?.devices.find(device => device.id === deviceId && device.hostId === hostId);
        this.stopDeviceById(hostId, deviceId, candidate?.name ?? deviceId);
    };

    protected readonly onStopCurrentDevice = (): void => {
        const session = this.selectedSession();
        if (!session) {
            return;
        }
        this.activeMenu = undefined;
        this.activeQuickBar = undefined;
        this.stopDeviceById(session.hostId, session.deviceId, session.name);
    };

    protected stopDeviceById(hostId: string, deviceId: string, name: string): void {
        this.stoppingDeviceId = deviceId;
        this.stoppingDeviceName = name;
        void this.runAction(async () => {
            try {
                await this.client.close({ hostId, deviceId, shutdown: true });
                await this.refreshInventory();
            } finally {
                this.stoppingDeviceId = undefined;
                this.stoppingDeviceName = undefined;
            }
        });
    }

    protected readonly onHome = (): void => {
        const deviceId = this.selectedDeviceId;
        if (deviceId) {
            this.activeMenu = undefined;
            void this.sendInput({ deviceId, kind: 'home' });
        }
    };

    protected readonly onBack = (): void => {
        const deviceId = this.selectedDeviceId;
        if (deviceId) {
            this.activeMenu = undefined;
            void this.sendInput({ deviceId, kind: 'back' });
        }
    };

    protected readonly onToggleAppearance = (): void => {
        const deviceId = this.selectedDeviceId;
        if (deviceId) {
            this.activeMenu = undefined;
            void this.sendInput({ deviceId, kind: 'appearance', mode: 'toggle' });
        }
    };

    protected readonly onToggleTextBar = (): void => {
        this.activeMenu = undefined;
        this.activeQuickBar = this.activeQuickBar === 'text' ? undefined : 'text';
        this.quickBarValue = '';
        this.update();
    };

    protected readonly onOpenUrlBar = (): void => {
        this.activeMenu = undefined;
        this.activeQuickBar = 'url';
        this.quickBarValue = '';
        this.update();
    };

    protected readonly onDismissQuickBar = (): void => {
        this.activeQuickBar = undefined;
        this.quickBarValue = '';
        this.update();
    };

    protected readonly onQuickBarChange = (event: React.ChangeEvent<HTMLInputElement>): void => {
        this.quickBarValue = event.currentTarget.value;
        this.update();
    };

    protected readonly onSubmitQuickBar = (event: React.FormEvent<HTMLFormElement>): void => {
        event.preventDefault();
        const deviceId = this.selectedDeviceId;
        const value = this.quickBarValue.trim();
        if (!deviceId || !value || !this.activeQuickBar) {
            return;
        }
        const kind = this.activeQuickBar;
        this.quickBarValue = '';
        this.update();
        if (kind === 'url') {
            this.activeQuickBar = undefined;
            void this.sendInput({ deviceId, kind: 'openUrl', url: value });
        } else {
            void this.sendInput({ deviceId, kind: 'text', text: value });
        }
    };

    protected readonly onKeyEnter = (): void => {
        if (this.selectedDeviceId) {
            void this.sendInput({ deviceId: this.selectedDeviceId, kind: 'key', key: 'enter' });
        }
    };

    protected readonly onKeyBackspace = (): void => {
        if (this.selectedDeviceId) {
            void this.sendInput({ deviceId: this.selectedDeviceId, kind: 'key', key: 'backspace' });
        }
    };

    protected readonly onToggleControlsMenu = (): void => {
        this.activeMenu = this.activeMenu === 'controls' ? undefined : 'controls';
        this.update();
    };

    protected readonly onToggleMoreMenu = (): void => {
        this.activeMenu = this.activeMenu === 'more' ? undefined : 'more';
        this.update();
    };

    protected readonly onIncrementTextSize = (): void => {
        if (this.selectedDeviceId) {
            void this.sendInput({ deviceId: this.selectedDeviceId, kind: 'textSize', direction: 'increment' });
        }
    };

    protected readonly onDecrementTextSize = (): void => {
        if (this.selectedDeviceId) {
            void this.sendInput({ deviceId: this.selectedDeviceId, kind: 'textSize', direction: 'decrement' });
        }
    };

    protected readonly onRotate = (): void => {
        if (this.selectedDeviceId) {
            this.activeMenu = undefined;
            this.update();
            void this.sendInput({ deviceId: this.selectedDeviceId, kind: 'rotate' });
        }
    };

    protected readonly onWake = (): void => {
        if (this.selectedDeviceId) {
            this.activeMenu = undefined;
            this.update();
            void this.sendInput({ deviceId: this.selectedDeviceId, kind: 'key', key: 'wake' });
        }
    };

    protected readonly onOpenSettings = (): void => {
        if (this.selectedDeviceId) {
            this.activeMenu = undefined;
            this.update();
            void this.sendInput({ deviceId: this.selectedDeviceId, kind: 'openSettings' });
        }
    };

    protected readonly onScreenshot = (): void => {
        const session = this.selectedSession();
        if (!session) {
            return;
        }
        this.activeMenu = undefined;
        void this.runAction(async () => {
            const response = await this.client.screenshot({ hostId: session.hostId, deviceId: session.deviceId });
            const binary = window.atob(response.image.data);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) {
                bytes[i] = binary.charCodeAt(i);
            }
            const blob = new Blob([bytes], { type: response.image.mimeType });
            const ext = response.image.mimeType === 'image/jpeg' ? 'jpg' : 'png';
            const slug = session.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'device';
            const url = URL.createObjectURL(blob);
            try {
                const anchor = document.createElement('a');
                anchor.href = url;
                anchor.download = `${slug}-${Date.now()}.${ext}`;
                anchor.click();
            } finally {
                window.setTimeout(() => URL.revokeObjectURL(url), 1000);
            }
            if (typeof navigator !== 'undefined' && navigator.clipboard?.write && typeof ClipboardItem !== 'undefined' && response.image.mimeType === 'image/png') {
                void navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]).catch(() => undefined);
            }
            this.screenshotSaved = true;
            if (this.screenshotFeedbackTimer !== undefined) {
                window.clearTimeout(this.screenshotFeedbackTimer);
            }
            this.screenshotFeedbackTimer = window.setTimeout(() => {
                this.screenshotFeedbackTimer = undefined;
                this.screenshotSaved = false;
                this.update();
            }, 1500);
        });
    };

    protected readonly onPanelKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
        if (event.key === 'Escape' && (this.activeMenu !== undefined || this.activeQuickBar !== undefined)) {
            this.activeMenu = undefined;
            this.activeQuickBar = undefined;
            this.update();
        }
    };

    protected readonly onFramePointerDown = (event: React.PointerEvent<HTMLImageElement>): void => {
        if (event.button !== 0) {
            return;
        }
        const session = this.selectedSession();
        if (!session) {
            return;
        }
        const image = event.currentTarget;
        const point = this.normalizePointer(event.clientX, event.clientY, image);
        if (!point) {
            return;
        }
        event.preventDefault();
        try {
            image.setPointerCapture(event.pointerId);
        } catch {
            // Pointer capture may fail in synthetic test environments.
        }
        this.showTouchRipple(event.clientX, event.clientY, image);
        const now = Date.now();
        this.activeGesture = {
            pointerId: event.pointerId,
            deviceId: session.deviceId,
            platform: session.platform,
            startClientX: event.clientX,
            startClientY: event.clientY,
            startX: point.x,
            startY: point.y,
            startedAt: now,
            lastX: point.x,
            lastY: point.y,
            lastMoveSentAt: now
        };
        if (session.platform === 'ios') {
            void this.sendInput({ deviceId: session.deviceId, kind: 'touch', phase: 'down', x: point.x, y: point.y });
        }
    };

    protected readonly onFramePointerMove = (event: React.PointerEvent<HTMLImageElement>): void => {
        const gesture = this.activeGesture;
        if (!gesture || gesture.pointerId !== event.pointerId) {
            return;
        }
        const point = this.normalizePointer(event.clientX, event.clientY, event.currentTarget);
        if (!point) {
            return;
        }
        gesture.lastX = point.x;
        gesture.lastY = point.y;
        if (gesture.platform === 'ios') {
            const now = Date.now();
            if (now - gesture.lastMoveSentAt >= TOUCH_MOVE_INTERVAL_MS) {
                gesture.lastMoveSentAt = now;
                void this.sendInput({ deviceId: gesture.deviceId, kind: 'touch', phase: 'move', x: point.x, y: point.y });
            }
        }
    };

    protected readonly onFramePointerUp = (event: React.PointerEvent<HTMLImageElement>): void => {
        const gesture = this.activeGesture;
        if (!gesture || gesture.pointerId !== event.pointerId) {
            return;
        }
        this.activeGesture = undefined;
        try {
            event.currentTarget.releasePointerCapture(event.pointerId);
        } catch {
            // Ignore when capture was not held.
        }
        const point = this.normalizePointer(event.clientX, event.clientY, event.currentTarget)
            ?? { x: gesture.lastX, y: gesture.lastY };
        if (gesture.platform === 'ios') {
            void this.sendInput({ deviceId: gesture.deviceId, kind: 'touch', phase: 'up', x: point.x, y: point.y });
            return;
        }
        const distance = Math.hypot(event.clientX - gesture.startClientX, event.clientY - gesture.startClientY);
        if (distance < SWIPE_THRESHOLD_PX) {
            void this.sendInput({ deviceId: gesture.deviceId, kind: 'tap', x: point.x, y: point.y });
        } else {
            const durationMs = Math.max(60, Math.min(1200, Date.now() - gesture.startedAt));
            void this.sendInput({
                deviceId: gesture.deviceId,
                kind: 'swipe',
                x1: gesture.startX,
                y1: gesture.startY,
                x2: point.x,
                y2: point.y,
                durationMs
            });
        }
    };

    protected readonly onFramePointerCancel = (event: React.PointerEvent<HTMLImageElement>): void => {
        const gesture = this.activeGesture;
        if (!gesture || gesture.pointerId !== event.pointerId) {
            return;
        }
        this.activeGesture = undefined;
        if (gesture.platform === 'ios') {
            void this.sendInput({ deviceId: gesture.deviceId, kind: 'touch', phase: 'up', x: gesture.lastX, y: gesture.lastY });
        }
    };

    protected readonly onFrameWheel = (event: React.WheelEvent<HTMLImageElement>): void => {
        const session = this.selectedSession();
        if (!session) {
            return;
        }
        const point = this.normalizePointer(event.clientX, event.clientY, event.currentTarget);
        if (!point) {
            return;
        }
        event.preventDefault();
        this.wheelOrigin = { deviceId: session.deviceId, x: point.x, y: point.y };
        this.wheelDeltaX += event.deltaX;
        this.wheelDeltaY += event.deltaY;
        if (this.wheelTimer === undefined) {
            this.wheelTimer = window.setTimeout(() => {
                this.wheelTimer = undefined;
                const origin = this.wheelOrigin;
                const dx = this.wheelDeltaX;
                const dy = this.wheelDeltaY;
                this.wheelDeltaX = 0;
                this.wheelDeltaY = 0;
                this.wheelOrigin = undefined;
                if (!origin || (Math.abs(dx) < 2 && Math.abs(dy) < 2)) {
                    return;
                }
                // Wheel down (positive deltaY) scrolls content down => finger swipes up (negative y delta).
                const clamp = (value: number): number => Math.max(0.05, Math.min(0.95, value));
                const shiftX = Math.max(-0.35, Math.min(0.35, -dx / 600));
                const shiftY = Math.max(-0.45, Math.min(0.45, -dy / 600));
                void this.sendInput({
                    deviceId: origin.deviceId,
                    kind: 'swipe',
                    x1: clamp(origin.x),
                    y1: clamp(origin.y),
                    x2: clamp(origin.x + shiftX),
                    y2: clamp(origin.y + shiftY),
                    durationMs: 140
                });
            }, WHEEL_FLUSH_MS);
        }
    };

    protected normalizePointer(clientX: number, clientY: number, image: HTMLImageElement): { x: number; y: number } | undefined {
        const box = image.getBoundingClientRect();
        const natural = image.naturalWidth > 0 && image.naturalHeight > 0
            ? { width: image.naturalWidth, height: image.naturalHeight }
            : undefined;
        return QaapDeviceFrameGeometry.normalizeTap(clientX, clientY, box, natural);
    }

    protected showTouchRipple(clientX: number, clientY: number, image: HTMLImageElement): void {
        const container = image.parentElement;
        if (!container) {
            return;
        }
        const rect = container.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) {
            return;
        }
        const xPercent = Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100));
        const yPercent = Math.max(0, Math.min(100, ((clientY - rect.top) / rect.height) * 100));
        this.touchRipple = { id: ++this.rippleSeq, xPercent, yPercent };
        if (this.rippleTimer !== undefined) {
            window.clearTimeout(this.rippleTimer);
        }
        this.rippleTimer = window.setTimeout(() => {
            this.rippleTimer = undefined;
            this.touchRipple = undefined;
            this.update();
        }, 280);
        this.update();
    }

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
        this.backendOpening = inventory.opening ?? [];
        this.reconcileSelection();
    }

    /** Cheap poll of the open sessions and currently booting devices (agents may open devices at any time). */
    protected async pollSessions(): Promise<void> {
        if (!this.config?.enabled) {
            return;
        }
        try {
            const response = await this.client.list({ sessionsOnly: true });
            this.openSessions = response.open;
            this.backendOpening = response.opening ?? [];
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
        if (selected?.deviceId !== this.selectedDeviceId) {
            this.frameLoaded = false;
        }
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
        if (this.activeStreamDeviceId !== session.deviceId || image.getAttribute('src') !== url) {
            this.activeStreamDeviceId = session.deviceId;
            this.frameLoaded = false;
            this.frameTimedOut = false;
            image.setAttribute('src', url);
            this.frameStartWatch.start(QAAP_DEVICE_FRAME_START_TIMEOUT_MS, this.onFrameStartTimeout);
            this.update();
        }
    }

    protected clearFrameSource(): void {
        this.cancelFrameRetry();
        this.frameStartWatch.cancel();
        this.activeStreamDeviceId = undefined;
        this.frameLoaded = false;
        this.frameTimedOut = false;
        this.frameElement?.removeAttribute('src');
    }

    protected clearTransientTimers(): void {
        if (this.rippleTimer !== undefined) {
            window.clearTimeout(this.rippleTimer);
            this.rippleTimer = undefined;
        }
        if (this.wheelTimer !== undefined) {
            window.clearTimeout(this.wheelTimer);
            this.wheelTimer = undefined;
        }
        if (this.screenshotFeedbackTimer !== undefined) {
            window.clearTimeout(this.screenshotFeedbackTimer);
            this.screenshotFeedbackTimer = undefined;
        }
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
