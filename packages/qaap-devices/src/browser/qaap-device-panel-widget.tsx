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
import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import { codicon, Message, ReactWidget } from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common/command';
import { nls } from '@theia/core/lib/common/nls';
import {
    QAAP_WORK_HUB_ATTACH_COMPOSER_IMAGES_COMMAND,
    type QaapAttachComposerImageAttachment,
} from '@theia/qaap-shared-core/lib/common/qaap-preview-feedback-context';
import { QaapDeviceClient } from './qaap-device-client';
import { QaapDeviceFrameGeometry } from '../common/qaap-device-frame-geometry';
import { QaapDeviceFrameStartWatch } from '../common/qaap-device-frame-start-watch';
import { isSafeDeviceId } from '../common/qaap-device-parsers';
import {
    QAAP_DEVICE_LOCAL_HOST_ID,
    QAAP_DEVICE_PANEL_CONVERSATION_ID,
    QaapDevice,
    QaapDeviceAppAction,
    QaapDeviceAppInfo,
    QaapDeviceConfigResponse,
    QaapDeviceError,
    QaapDeviceHost,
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
/** How long a panel notice/error toast stays visible before auto-dismissing. */
const ERROR_TOAST_DURATION_MS = 4_500;
/** Minimum interval between live iOS touch-move messages (~60 Hz). */
const TOUCH_MOVE_INTERVAL_MS = 16;
/** Coalescing window for wheel-to-swipe gestures. */
const WHEEL_FLUSH_MS = 80;
/** Short coalescing window for direct keyboard typing so rapid keystrokes batch into one device input call. */
export const QAAP_DEVICE_DIRECT_TYPE_DEBOUNCE_MS = 85;
/** Flush a direct-typing burst once this many characters accumulate. */
const DIRECT_TYPE_FLUSH_CHARS = 64;
/** Maximum characters per `kind: 'text'` request (matches backend validation). */
const DIRECT_TEXT_MAX_CHUNK = 1000;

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

    @inject(CommandService) @optional()
    protected readonly commands?: CommandService;

    protected terminalRunner: ((title: string, command: string) => Promise<boolean>) | undefined;
    protected config: QaapDeviceConfigResponse | undefined;
    protected inventory: QaapDeviceListResponse | undefined;
    protected openSessions: readonly QaapDeviceSessionInfo[] = [];
    protected backendOpening: readonly QaapDeviceOpeningInfo[] = [];
    protected openingLocal: QaapDeviceOpeningInfo | undefined;
    protected closingDeviceName: string | undefined;
    protected stoppingDeviceId: string | undefined;
    protected stoppingDeviceName: string | undefined;
    protected installingAppName: string | undefined;
    protected refreshing = false;
    protected activeQuickBar: 'text' | 'url' | undefined;
    protected activeMenu: 'controls' | 'more' | 'apps' | undefined;
    protected quickBarValue = '';
    protected installedApps: readonly QaapDeviceAppInfo[] = [];
    protected installedAppsDeviceId: string | undefined;
    protected appsLoading = false;
    protected appsFilter = '';
    protected dragOverFrame = false;
    protected dragDepth = 0;
    protected screenshotSaved = false;
    protected screenshotFeedbackTimer: number | undefined;
    protected screenshotAttached = false;
    protected attachFeedbackTimer: number | undefined;
    protected errorToastTimer: number | undefined;
    protected directTextBuffer = '';
    protected directTextDeviceId: string | undefined;
    protected directTextTimer: number | undefined;
    protected directInputQueue: Promise<void> = Promise.resolve();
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
    protected sshFormOpen = false;
    protected sshLabelInput = '';
    protected sshTargetInput = '';
    protected sshPortInput = '';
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

    /** Registered by the frontend contribution so "View logs in Terminal" opens a Terminal tab without a DI cycle. */
    setTerminalRunner(runner: ((title: string, command: string) => Promise<boolean>) | undefined): void {
        this.terminalRunner = runner;
    }

    protected override onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        this.node.addEventListener('keydown', this.onNodeKeyDown);
        this.node.addEventListener('paste', this.onNodePaste);
        document.addEventListener('pointerdown', this.onDocumentPointerDown, true);
        this.startPolling();
        void this.runAction(() => this.loadConfigAndInventory());
    }

    protected override onBeforeDetach(msg: Message): void {
        this.node.removeEventListener('keydown', this.onNodeKeyDown);
        this.node.removeEventListener('paste', this.onNodePaste);
        document.removeEventListener('pointerdown', this.onDocumentPointerDown, true);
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
            <div className='qaap-device-panel-root'>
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
        if (this.installingAppName) {
            return nls.localize('theia/qaap-devices/installingApp', 'Installing {0}…', this.installingAppName);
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
                <button
                    type='button'
                    className='qaap-device-button'
                    disabled={this.busy}
                    title={nls.localize('theia/qaap-devices/rotateDevice', 'Rotate portrait / landscape')}
                    aria-label={nls.localize('theia/qaap-devices/rotateDevice', 'Rotate portrait / landscape')}
                    onClick={this.onRotate}
                >
                    <i className={codicon('sync')} aria-hidden='true' />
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
                <div className='qaap-device-menu-anchor' data-menu-open={this.activeMenu === 'controls' ? 'true' : undefined}>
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
                <button
                    type='button'
                    className='qaap-device-button'
                    disabled={this.busy}
                    title={nls.localize('theia/qaap-devices/attachToChat', 'Attach screenshot to chat')}
                    aria-label={nls.localize('theia/qaap-devices/attachToChat', 'Attach screenshot to chat')}
                    onClick={this.onAttachScreenshotToChat}
                >
                    <i className={codicon(this.screenshotAttached ? 'check' : 'comment')} aria-hidden='true' />
                </button>
                <div className='qaap-device-menu-anchor' data-menu-open={this.activeMenu === 'apps' ? 'true' : undefined}>
                    <button
                        type='button'
                        className={`qaap-device-button${this.activeMenu === 'apps' ? ' qaap-device-button-active' : ''}`}
                        disabled={this.busy}
                        aria-expanded={this.activeMenu === 'apps'}
                        aria-haspopup='menu'
                        title={nls.localize('theia/qaap-devices/appsMenu', 'Installed apps & logs')}
                        aria-label={nls.localize('theia/qaap-devices/appsMenu', 'Installed apps & logs')}
                        onClick={this.onToggleAppsMenu}
                    >
                        <i className={codicon('package')} aria-hidden='true' />
                    </button>
                    {this.activeMenu === 'apps' ? this.renderAppsMenu() : undefined}
                </div>
                <div className='qaap-device-menu-anchor' data-menu-open={this.activeMenu === 'more' ? 'true' : undefined}>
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

    protected renderAppsMenu(): React.ReactNode {
        const query = this.appsFilter.trim().toLowerCase();
        const filtered = query.length === 0
            ? this.installedApps
            : this.installedApps.filter(app =>
                app.name.toLowerCase().includes(query) || app.id.toLowerCase().includes(query)
            );
        return (
            <div className='qaap-device-menu qaap-device-apps-menu' role='menu'>
                <div className='qaap-device-apps-header'>
                    <input
                        type='search'
                        className='qaap-device-apps-search'
                        autoFocus
                        value={this.appsFilter}
                        placeholder={nls.localize('theia/qaap-devices/filterAppsPlaceholder', 'Filter apps…')}
                        aria-label={nls.localize('theia/qaap-devices/filterAppsPlaceholder', 'Filter apps…')}
                        onChange={this.onAppsFilterChange}
                    />
                    <button
                        type='button'
                        className='qaap-device-button'
                        disabled={this.appsLoading}
                        title={nls.localize('theia/qaap-devices/refreshApps', 'Refresh installed apps')}
                        aria-label={nls.localize('theia/qaap-devices/refreshApps', 'Refresh installed apps')}
                        onClick={this.onRefreshApps}
                    >
                        <i className={`${codicon('refresh')}${this.appsLoading ? ' codicon-modifier-spin' : ''}`} aria-hidden='true' />
                    </button>
                </div>
                <div className='qaap-device-apps-list'>
                    {this.appsLoading && this.installedApps.length === 0 ? (
                        <div className='qaap-device-apps-empty'>
                            {nls.localize('theia/qaap-devices/loadingApps', 'Loading installed apps…')}
                        </div>
                    ) : filtered.length === 0 ? (
                        <div className='qaap-device-apps-empty'>
                            {this.installedApps.length === 0
                                ? nls.localize('theia/qaap-devices/noInstalledApps', 'No user apps installed.')
                                : nls.localize('theia/qaap-devices/noMatchingApps', 'No matching apps.')}
                        </div>
                    ) : (
                        filtered.map(app => (
                            <div key={app.id} className='qaap-device-app-row'>
                                <button
                                    type='button'
                                    role='menuitem'
                                    className='qaap-device-app-launch'
                                    data-app-id={app.id}
                                    data-app-action='launch'
                                    title={app.id}
                                    onClick={this.onAppAction}
                                >
                                    <span className='qaap-device-app-name'>{app.name}</span>
                                    {app.name !== app.id ? <span className='qaap-device-app-id'>{app.id}</span> : undefined}
                                </button>
                                <div className='qaap-device-app-actions'>
                                    <button
                                        type='button'
                                        className='qaap-device-button qaap-device-app-icon-btn'
                                        data-app-id={app.id}
                                        data-app-action='relaunch'
                                        title={nls.localize('theia/qaap-devices/relaunchApp', 'Relaunch app')}
                                        aria-label={nls.localize('theia/qaap-devices/relaunchApp', 'Relaunch app')}
                                        onClick={this.onAppAction}
                                    >
                                        <i className={codicon('debug-restart')} aria-hidden='true' />
                                    </button>
                                    <button
                                        type='button'
                                        className='qaap-device-button qaap-device-app-icon-btn qaap-device-button-danger'
                                        data-app-id={app.id}
                                        data-app-action='terminate'
                                        title={nls.localize('theia/qaap-devices/terminateApp', 'Stop app')}
                                        aria-label={nls.localize('theia/qaap-devices/terminateApp', 'Stop app')}
                                        onClick={this.onAppAction}
                                    >
                                        <i className={codicon('debug-stop')} aria-hidden='true' />
                                    </button>
                                </div>
                            </div>
                        ))
                    )}
                </div>
                <div className='qaap-device-menu-sep' role='separator' />
                <button type='button' role='menuitem' className='qaap-device-menu-item' onClick={this.onViewLogsInTerminal}>
                    <i className={codicon('terminal')} aria-hidden='true' />
                    <span>{nls.localize('theia/qaap-devices/viewLogsInTerminal', 'View logs in Terminal')}</span>
                </button>
            </div>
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
        return (
            <div className='qaap-device-toast' role='status' aria-live='polite'>
                <i className={`${codicon('info')} qaap-device-toast-icon`} aria-hidden='true' />
                <span className='qaap-device-toast-text'>{this.errorMessage}</span>
                <button
                    type='button'
                    className='qaap-device-toast-close'
                    title={nls.localize('theia/qaap-devices/dismiss', 'Dismiss')}
                    aria-label={nls.localize('theia/qaap-devices/dismiss', 'Dismiss')}
                    onClick={this.onDismissError}
                >
                    <i className={codicon('close')} aria-hidden='true' />
                </button>
            </div>
        );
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
                <div
                    className={`qaap-device-frame${this.dragOverFrame ? ' qaap-device-frame-drag-over' : ''}`}
                    onDragEnter={this.onFrameDragEnter}
                    onDragOver={this.onFrameDragOver}
                    onDragLeave={this.onFrameDragLeave}
                    onDrop={this.onFrameDrop}
                >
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
                    {this.dragOverFrame ? (
                        <div className='qaap-device-drop-overlay' aria-hidden='true'>
                            <i className={codicon('package')} />
                            <span>
                                {session.platform === 'ios'
                                    ? nls.localize('theia/qaap-devices/dropAppIos', 'Drop .app to install')
                                    : nls.localize('theia/qaap-devices/dropApkAndroid', 'Drop .apk to install')}
                            </span>
                        </div>
                    ) : undefined}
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
                        {this.platformLabel(session.platform)}
                        {session.hostId && session.hostId !== QAAP_DEVICE_LOCAL_HOST_ID ? ` · ${this.hostLabel(session.hostId)}` : ''}
                        {' · '}
                        {this.originLabel(session)}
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
                            <span>
                                {host.id !== QAAP_DEVICE_LOCAL_HOST_ID ? `${host.label} · ` : ''}
                                {this.platformLabel(status.platform)}
                            </span>
                            <span className={status.available ? 'qaap-device-platform-ok' : 'qaap-device-platform-missing'}>
                                {status.available
                                    ? nls.localize('theia/qaap-devices/platformAvailable', 'Available')
                                    : status.detail ?? nls.localize('theia/qaap-devices/platformUnavailable', 'Unavailable')}
                            </span>
                        </div>
                    )))}
                </div>
                {PLATFORMS.map(platform => this.renderPlatformGroup(platform, inventory))}
                {this.renderSshHostsSection(inventory)}
            </div>
        );
    }

    protected renderSshHostsSection(inventory: QaapDeviceListResponse): React.ReactNode {
        const sshHosts = inventory.hosts.filter(host => host.kind === 'ssh' || host.id !== QAAP_DEVICE_LOCAL_HOST_ID);
        return (
            <section className='qaap-device-group qaap-device-ssh-hosts'>
                <div className='qaap-device-ssh-header'>
                    <h3 className='qaap-device-group-title'>{nls.localize('theia/qaap-devices/sshHosts', 'Remote SSH hosts')}</h3>
                    <button
                        type='button'
                        className='qaap-device-button qaap-device-button-text'
                        disabled={this.busy}
                        onClick={this.onToggleSshForm}
                    >
                        {this.sshFormOpen
                            ? nls.localizeByDefault('Cancel')
                            : nls.localize('theia/qaap-devices/addSshHost', 'Add SSH host')}
                    </button>
                </div>
                {this.sshFormOpen ? (
                    <form className='qaap-device-ssh-form' onSubmit={this.onSubmitSshHost}>
                        <input
                            type='text'
                            className='qaap-device-ssh-input'
                            placeholder={nls.localize('theia/qaap-devices/sshLabelPlaceholder', 'Label (e.g. Mac Studio)')}
                            value={this.sshLabelInput}
                            onChange={this.onSshLabelChange}
                            required
                        />
                        <input
                            type='text'
                            className='qaap-device-ssh-input'
                            placeholder={nls.localize('theia/qaap-devices/sshTargetPlaceholder', 'SSH target (e.g. user@mac-studio.local)')}
                            value={this.sshTargetInput}
                            onChange={this.onSshTargetChange}
                            required
                        />
                        <div className='qaap-device-ssh-form-row'>
                            <input
                                type='number'
                                min={1}
                                max={65535}
                                className='qaap-device-ssh-input qaap-device-ssh-port'
                                placeholder={nls.localize('theia/qaap-devices/sshPortPlaceholder', 'Port (22)')}
                                value={this.sshPortInput}
                                onChange={this.onSshPortChange}
                            />
                            <button type='submit' className='qaap-device-button qaap-device-button-text' disabled={this.busy}>
                                {nls.localize('theia/qaap-devices/connectSshHost', 'Connect')}
                            </button>
                        </div>
                    </form>
                ) : undefined}
                {sshHosts.length > 0 ? (
                    <ul className='qaap-device-list'>
                        {sshHosts.map(host => this.renderSshHostRow(host))}
                    </ul>
                ) : undefined}
            </section>
        );
    }

    protected renderSshHostRow(host: QaapDeviceHost): React.ReactNode {
        return (
            <li key={host.id} className='qaap-device-row'>
                <div className='qaap-device-row-text'>
                    <span className='qaap-device-row-name'>{host.label}</span>
                    {host.target ? <span className='qaap-device-row-detail'>{host.target}</span> : undefined}
                </div>
                <div className='qaap-device-row-actions'>
                    <button
                        type='button'
                        className='qaap-device-button qaap-device-button-text qaap-device-button-danger'
                        disabled={this.busy}
                        data-host-id={host.id}
                        onClick={this.onRemoveSshHost}
                    >
                        {nls.localizeByDefault('Remove')}
                    </button>
                </div>
            </li>
        );
    }

    protected hostLabel(hostId: string): string {
        return this.inventory?.hosts.find(host => host.id === hostId)?.label ?? hostId;
    }

    protected readonly onToggleSshForm = (): void => {
        this.sshFormOpen = !this.sshFormOpen;
        this.update();
    };

    protected readonly onSshLabelChange = (event: React.ChangeEvent<HTMLInputElement>): void => {
        this.sshLabelInput = event.target.value;
        this.update();
    };

    protected readonly onSshTargetChange = (event: React.ChangeEvent<HTMLInputElement>): void => {
        this.sshTargetInput = event.target.value;
        this.update();
    };

    protected readonly onSshPortChange = (event: React.ChangeEvent<HTMLInputElement>): void => {
        this.sshPortInput = event.target.value;
        this.update();
    };

    protected readonly onSubmitSshHost = (event: React.FormEvent<HTMLFormElement>): void => {
        event.preventDefault();
        const label = this.sshLabelInput.trim();
        const target = this.sshTargetInput.trim();
        const rawPort = this.sshPortInput.trim();
        const port = rawPort ? Number(rawPort) : undefined;
        if (!label || !target) {
            return;
        }
        void this.runAction(async () => {
            await this.client.addSshHost({
                label,
                target,
                ...(port !== undefined && Number.isInteger(port) ? { port } : {})
            });
            this.sshFormOpen = false;
            this.sshLabelInput = '';
            this.sshTargetInput = '';
            this.sshPortInput = '';
            await this.refreshInventory();
        });
    };

    protected readonly onRemoveSshHost = (event: React.MouseEvent<HTMLButtonElement>): void => {
        const hostId = event.currentTarget.dataset.hostId;
        if (!hostId) {
            return;
        }
        void this.runAction(async () => {
            await this.client.removeSshHost(hostId);
            await this.refreshInventory();
        });
    };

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
        const hostTag = device.hostId !== QAAP_DEVICE_LOCAL_HOST_ID ? this.hostLabel(device.hostId) : undefined;
        const detail = [hostTag, device.version, device.booted ? nls.localize('theia/qaap-devices/booted', 'Running') : undefined]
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
        this.clearDirectTextState();
        this.activeMenu = undefined;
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

    protected readonly onToggleAppsMenu = (): void => {
        const next = this.activeMenu === 'apps' ? undefined : 'apps';
        this.activeMenu = next;
        this.appsFilter = '';
        this.update();
        if (next === 'apps') {
            const session = this.selectedSession();
            if (session) {
                void this.loadInstalledApps(session.deviceId);
            }
        }
    };

    protected readonly onAppsFilterChange = (event: React.ChangeEvent<HTMLInputElement>): void => {
        this.appsFilter = event.currentTarget.value;
        this.update();
    };

    protected readonly onRefreshApps = (): void => {
        const session = this.selectedSession();
        if (session) {
            void this.loadInstalledApps(session.deviceId);
        }
    };

    protected async loadInstalledApps(deviceId: string): Promise<void> {
        if (this.installedAppsDeviceId !== deviceId) {
            this.installedApps = [];
            this.installedAppsDeviceId = deviceId;
        }
        this.appsLoading = true;
        this.clearErrorToast(false);
        this.update();
        try {
            const session = this.selectedSession();
            const response = await this.client.listApps(deviceId, session?.hostId);
            if (this.selectedDeviceId === deviceId) {
                this.installedApps = response.apps;
                this.installedAppsDeviceId = deviceId;
            }
        } catch (error) {
            this.showErrorToast(this.describeError(error));
        } finally {
            this.appsLoading = false;
            this.update();
        }
    }

    protected readonly onAppAction = (event: React.MouseEvent<HTMLButtonElement>): void => {
        const session = this.selectedSession();
        const appId = event.currentTarget.dataset.appId;
        const action = event.currentTarget.dataset.appAction as QaapDeviceAppAction | undefined;
        if (!session || !appId || (action !== 'launch' && action !== 'relaunch' && action !== 'terminate')) {
            return;
        }
        this.activeMenu = undefined;
        this.update();
        void this.runAction(async () => {
            await this.client.appAction({ hostId: session.hostId, deviceId: session.deviceId, appId, action });
        });
    };

    protected readonly onViewLogsInTerminal = (): void => {
        const session = this.selectedSession();
        if (!session) {
            return;
        }
        this.activeMenu = undefined;
        this.update();
        const fallbackSerial = this.inventory?.devices.find(device => device.id === session.deviceId && device.platform === session.platform)?.serial;
        const command = buildDeviceLogsCommand(session, fallbackSerial);
        if (!command) {
            this.showErrorToast(nls.localize('theia/qaap-devices/logsUnavailable', 'Could not determine the device identifier to stream logs.'));
            return;
        }
        const title = nls.localize('theia/qaap-devices/logsTabTitle', 'Logs · {0}', session.name);
        if (!this.terminalRunner) {
            this.showErrorToast(nls.localize('theia/qaap-devices/terminalUnavailable', 'Terminal is not available in this window.'));
            return;
        }
        const runner = this.terminalRunner;
        void this.runAction(async () => {
            const opened = await runner(title, command);
            if (!opened) {
                this.showErrorToast(nls.localize('theia/qaap-devices/terminalOpenFailed', 'Could not open a Terminal tab for device logs.'));
            }
        });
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

    protected readonly onAttachScreenshotToChat = (): void => {
        const session = this.selectedSession();
        if (!session) {
            return;
        }
        this.activeMenu = undefined;
        void this.runAction(async () => {
            const response = await this.client.screenshot({ hostId: session.hostId, deviceId: session.deviceId });
            const ext = response.image.mimeType === 'image/jpeg' ? 'jpg' : 'png';
            const slug = session.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'device';
            const attachment: QaapAttachComposerImageAttachment = {
                name: `${slug}-${Date.now()}.${ext}`,
                mimeType: response.image.mimeType,
                data: response.image.data
            };
            const attached = await this.commands?.executeCommand<boolean>(QAAP_WORK_HUB_ATTACH_COMPOSER_IMAGES_COMMAND, [attachment]);
            if (!attached) {
                this.showErrorToast(nls.localize('theia/qaap-devices/attachToChatUnavailable', 'Open a Work Hub chat to attach a screenshot.'));
                return;
            }
            this.screenshotAttached = true;
            if (this.attachFeedbackTimer !== undefined) {
                window.clearTimeout(this.attachFeedbackTimer);
            }
            this.attachFeedbackTimer = window.setTimeout(() => {
                this.attachFeedbackTimer = undefined;
                this.screenshotAttached = false;
                this.update();
            }, 1500);
        });
    };

    protected readonly onDocumentPointerDown = (event: PointerEvent): void => {
        if (this.activeMenu === undefined) {
            return;
        }
        const target = event.target;
        if (target instanceof Element && target.closest('.qaap-device-menu-anchor[data-menu-open="true"]')) {
            return;
        }
        this.activeMenu = undefined;
        this.update();
    };

    protected readonly onNodeKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Escape' && (this.activeMenu !== undefined || this.activeQuickBar !== undefined)) {
            this.activeMenu = undefined;
            this.activeQuickBar = undefined;
            this.update();
            return;
        }
        const session = this.selectedSession();
        if (!session || this.activeMenu !== undefined || this.activeQuickBar !== undefined) {
            return;
        }
        if (isEditableKeyboardTarget(event.target) || event.isComposing) {
            return;
        }
        if (event.metaKey || event.ctrlKey || event.altKey) {
            return;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            this.flushDirectText(session.deviceId, true);
            return;
        }
        if (event.key === 'Backspace') {
            event.preventDefault();
            if (this.directTextDeviceId === session.deviceId && this.directTextBuffer.length > 0) {
                this.directTextBuffer = this.directTextBuffer.slice(0, -1);
                if (this.directTextBuffer.length === 0) {
                    this.cancelDirectTextTimer();
                }
                return;
            }
            this.enqueueDirectInput({ deviceId: session.deviceId, kind: 'key', key: 'backspace' });
            return;
        }
        if (event.key.length === 1) {
            event.preventDefault();
            this.queueDirectCharacter(session.deviceId, event.key);
        }
    };

    protected readonly onNodePaste = (event: ClipboardEvent): void => {
        const session = this.selectedSession();
        if (!session || this.activeMenu !== undefined || this.activeQuickBar !== undefined) {
            return;
        }
        if (isEditableKeyboardTarget(event.target)) {
            return;
        }
        const text = event.clipboardData?.getData('text/plain');
        if (!text) {
            return;
        }
        event.preventDefault();
        this.flushDirectText(session.deviceId, false);
        for (let offset = 0; offset < text.length; offset += DIRECT_TEXT_MAX_CHUNK) {
            const chunk = text.slice(offset, offset + DIRECT_TEXT_MAX_CHUNK);
            if (chunk.length > 0) {
                this.enqueueDirectInput({ deviceId: session.deviceId, kind: 'text', text: chunk });
            }
        }
    };

    protected queueDirectCharacter(deviceId: string, char: string): void {
        if (this.directTextDeviceId !== undefined && this.directTextDeviceId !== deviceId) {
            this.flushDirectText(this.directTextDeviceId, false);
        }
        this.directTextDeviceId = deviceId;
        this.directTextBuffer += char;
        if (this.directTextBuffer.length >= DIRECT_TYPE_FLUSH_CHARS) {
            this.flushDirectText(deviceId, false);
            return;
        }
        this.cancelDirectTextTimer();
        this.directTextTimer = window.setTimeout(() => {
            this.directTextTimer = undefined;
            this.flushDirectText(deviceId, false);
        }, QAAP_DEVICE_DIRECT_TYPE_DEBOUNCE_MS);
    }

    protected flushDirectText(deviceId: string, submit: boolean): void {
        this.cancelDirectTextTimer();
        const text = this.directTextDeviceId === deviceId ? this.directTextBuffer : '';
        this.directTextBuffer = '';
        this.directTextDeviceId = undefined;
        if (text.length > 0) {
            this.enqueueDirectInput({ deviceId, kind: 'text', text, ...(submit ? { submit: true } : {}) });
        } else if (submit) {
            this.enqueueDirectInput({ deviceId, kind: 'key', key: 'enter' });
        }
    }

    protected enqueueDirectInput(request: QaapDeviceInputRequest): void {
        this.directInputQueue = this.directInputQueue.then(
            () => this.sendInput(request),
            () => this.sendInput(request)
        );
    }

    protected cancelDirectTextTimer(): void {
        if (this.directTextTimer !== undefined) {
            window.clearTimeout(this.directTextTimer);
            this.directTextTimer = undefined;
        }
    }

    protected clearDirectTextState(): void {
        this.cancelDirectTextTimer();
        this.directTextBuffer = '';
        this.directTextDeviceId = undefined;
    }

    protected readonly onFrameDragEnter = (event: React.DragEvent<HTMLDivElement>): void => {
        if (!this.selectedSession()) {
            return;
        }
        event.preventDefault();
        this.dragDepth++;
        if (!this.dragOverFrame) {
            this.dragOverFrame = true;
            this.update();
        }
    };

    protected readonly onFrameDragOver = (event: React.DragEvent<HTMLDivElement>): void => {
        if (!this.selectedSession()) {
            return;
        }
        event.preventDefault();
        if (event.dataTransfer) {
            event.dataTransfer.dropEffect = 'copy';
        }
    };

    protected readonly onFrameDragLeave = (): void => {
        this.dragDepth = Math.max(0, this.dragDepth - 1);
        if (this.dragDepth === 0 && this.dragOverFrame) {
            this.dragOverFrame = false;
            this.update();
        }
    };

    protected readonly onFrameDrop = (event: React.DragEvent<HTMLDivElement>): void => {
        event.preventDefault();
        this.dragDepth = 0;
        if (this.dragOverFrame) {
            this.dragOverFrame = false;
            this.update();
        }
        const session = this.selectedSession();
        if (!session) {
            return;
        }
        const electron = (window as unknown as { electronTheiaCore?: { getPathForFile(file: File): string } }).electronTheiaCore;
        const droppedPath = extractDroppedPackagePath(event.dataTransfer, electron ? file => electron.getPathForFile(file) : undefined);
        if (!droppedPath) {
            this.showErrorToast(session.platform === 'ios'
                ? nls.localize('theia/qaap-devices/dropNeedAppIos', 'Drop a local .app bundle to install on iOS Simulator.')
                : nls.localize('theia/qaap-devices/dropNeedApkAndroid', 'Drop a local .apk file to install on Android Emulator.'));
            return;
        }
        const expectedExt = session.platform === 'ios' ? '.app' : '.apk';
        const normalized = droppedPath.replace(/\/+$/, '');
        if (!normalized.toLowerCase().endsWith(expectedExt)) {
            this.showErrorToast(session.platform === 'ios'
                ? nls.localize('theia/qaap-devices/dropNeedAppIos', 'Drop a local .app bundle to install on iOS Simulator.')
                : nls.localize('theia/qaap-devices/dropNeedApkAndroid', 'Drop a local .apk file to install on Android Emulator.'));
            return;
        }
        const appName = normalized.split('/').pop() || normalized;
        this.installingAppName = appName;
        void this.runAction(async () => {
            try {
                await this.client.installApp({ deviceId: session.deviceId, path: normalized });
                if (this.installedAppsDeviceId === session.deviceId) {
                    void this.loadInstalledApps(session.deviceId);
                }
            } finally {
                this.installingAppName = undefined;
            }
        });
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
            this.node.focus({ preventScroll: true });
        } catch {
            this.node.focus();
        }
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
            this.showErrorToast(this.describeError(error));
        }
    }

    protected async sendInput(request: QaapDeviceInputRequest): Promise<void> {
        try {
            const session = this.selectedSession();
            const enriched: QaapDeviceInputRequest = session && session.deviceId === request.deviceId && session.hostId !== QAAP_DEVICE_LOCAL_HOST_ID
                ? { ...request, hostId: session.hostId }
                : request;
            await this.client.input(enriched);
        } catch (error) {
            this.showErrorToast(this.describeError(error));
        }
    }

    protected async runAction(action: () => Promise<void>): Promise<void> {
        this.busy = true;
        this.clearErrorToast(false);
        this.update();
        try {
            await action();
        } catch (error) {
            this.showErrorToast(this.describeError(error));
        } finally {
            this.busy = false;
            this.update();
        }
    }

    protected readonly onDismissError = (): void => {
        this.clearErrorToast(true);
    };

    protected showErrorToast(message: string): void {
        this.errorMessage = message;
        if (this.errorToastTimer !== undefined) {
            window.clearTimeout(this.errorToastTimer);
        }
        this.errorToastTimer = window.setTimeout(() => {
            this.errorToastTimer = undefined;
            this.errorMessage = undefined;
            this.update();
        }, ERROR_TOAST_DURATION_MS);
        this.update();
    }

    protected clearErrorToast(triggerUpdate: boolean): void {
        if (this.errorToastTimer !== undefined) {
            window.clearTimeout(this.errorToastTimer);
            this.errorToastTimer = undefined;
        }
        if (this.errorMessage !== undefined) {
            this.errorMessage = undefined;
            if (triggerUpdate) {
                this.update();
            }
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
        const url = this.client.streamUrl(session.deviceId, session.hostId);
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
        this.clearDirectTextState();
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
        if (this.attachFeedbackTimer !== undefined) {
            window.clearTimeout(this.attachFeedbackTimer);
            this.attachFeedbackTimer = undefined;
        }
        if (this.errorToastTimer !== undefined) {
            window.clearTimeout(this.errorToastTimer);
            this.errorToastTimer = undefined;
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
            image.setAttribute('src', `${this.client.streamUrl(session.deviceId, session.hostId)}&retry=${Date.now()}`);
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

/** True when `target` is a text editor or interactive control (button/tab/link/menu item) where direct device typing must not hijack keys. */
export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) {
        return false;
    }
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON' || tag === 'A') {
        return true;
    }
    if (target.isContentEditable || Boolean(target.closest('[contenteditable="true"]'))) {
        return true;
    }
    return Boolean(target.closest('button, a[href], [role="button"], [role="tab"], [role="menuitem"]'));
}

/** Builds the shell command to stream live logs for the selected device in a Terminal tab. */
export function buildDeviceLogsCommand(
    session: Pick<QaapDeviceSessionInfo, 'platform' | 'deviceId' | 'serial'>,
    fallbackSerial?: string
): string | undefined {
    if (session.platform === 'ios') {
        if (!isSafeDeviceId(session.deviceId)) {
            return undefined;
        }
        return `xcrun simctl spawn ${session.deviceId} log stream --level=info`;
    }
    const serial = session.serial ?? fallbackSerial;
    if (!serial || !isSafeDeviceId(serial)) {
        return undefined;
    }
    return `adb -s ${serial} logcat`;
}

/** Resolves the local filesystem path of a dropped `.apk` or `.app` from a drag-and-drop DataTransfer. */
export function extractDroppedPackagePath(
    transfer: Pick<DataTransfer, 'files' | 'getData'> | null | undefined,
    getPathForFile?: (file: File) => string
): string | undefined {
    if (!transfer) {
        return undefined;
    }
    const file = transfer.files?.[0];
    if (file) {
        try {
            const resolved = getPathForFile?.(file);
            if (resolved) {
                return resolved;
            }
        } catch {
            // Fall through to legacy Electron file.path / text URI fallbacks.
        }
        const legacyPath = (file as File & { path?: unknown }).path;
        if (typeof legacyPath === 'string' && legacyPath.length > 0) {
            return legacyPath;
        }
    }
    const raw = (transfer.getData?.('text/uri-list') || transfer.getData?.('text/plain') || '').trim();
    if (!raw) {
        return undefined;
    }
    const firstLine = raw.split(/\r?\n/).find(line => line.trim().length > 0 && !line.trim().startsWith('#'))?.trim();
    if (!firstLine) {
        return undefined;
    }
    if (firstLine.startsWith('file://')) {
        try {
            return decodeURIComponent(new URL(firstLine).pathname);
        } catch {
            return undefined;
        }
    }
    return firstLine.startsWith('/') ? firstLine : undefined;
}
