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

import { inject, injectable } from '@theia/core/shared/inversify';
import { ApplicationShell, FrontendApplicationContribution, Widget, WidgetManager } from '@theia/core/lib/browser';
import { MessageService } from '@theia/core/lib/common/message-service';
import { matchesMobileNarrowViewport } from '@theia/core/lib/browser/shell/mobile-layout-state';
import { Command, CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { nls } from '@theia/core/lib/common/nls';
import { QAAP_DEVICE_OPEN_PANEL_EVENT } from '../common/qaap-device-protocol';
import { QaapDevicePollPace } from './qaap-device-poll-pace';
import { QaapDeviceClient } from './qaap-device-client';
import { QaapDevicePanelWidget, QAAP_DEVICE_SESSION_POLL_MS } from './qaap-device-panel-widget';

export const QAAP_DEVICES_TOGGLE_COMMAND: Command = Command.toLocalizedCommand({
    id: 'qaap.devices.toggle',
    label: 'Devices',
    category: nls.localize('theia/qaap-devices/category', 'Qaaq'),
}, 'theia/qaap-devices/toggleCommand');

/**
 * Where the Work Hub can show the Device panel (its right panel's "Device" view). Registered by `@theia/qaap-work-hub`
 * through `setPanelHost`; absent in apps without the Work Hub. `reveal()` returns `false` when the Work Hub is not on screen (e.g. the IDE).
 */
export interface QaapDevicePanelHost {
    reveal(): boolean;
    /** Opens a Terminal tab and runs `command` (e.g. `adb -s <serial> logcat` or `xcrun simctl spawn … log stream`). */
    openTerminalCommand?(title: string, command: string): Promise<boolean>;
}

/**
 * Opens the Device panel (command palette and auto-reveal) and watches for sessions opened by agents.
 * Desktop Work Hub: the right panel's "Device" view (through {@link QaapDevicePanelHost}). IDE: Theia's right area.
 * Narrow viewport: a full-screen overlay with a Back button; an agent opening a device shows a notification instead
 * of covering the chat.
 */
@injectable()
export class QaapDevicesFrontendContribution implements CommandContribution, FrontendApplicationContribution {

    @inject(ApplicationShell)
    protected readonly shell: ApplicationShell;

    @inject(WidgetManager)
    protected readonly widgetManager: WidgetManager;

    @inject(QaapDeviceClient)
    protected readonly client: QaapDeviceClient;

    @inject(MessageService)
    protected readonly messages: MessageService;

    /** Set by the Work Hub (see {@link setPanelHost}); a registration rather than an injection, to avoid a DI cycle. */
    protected panelHost: QaapDevicePanelHost | undefined;

    protected widget: QaapDevicePanelWidget | undefined;
    protected overlay: HTMLElement | undefined;

    protected enabled = false;
    /** Session ids seen on the last poll. A session id absent here is "new" and reveals the panel. */
    protected knownSessionIds = new Set<string>();
    /** Device ids currently opening that already revealed the panel. */
    protected knownOpeningIds = new Set<string>();
    protected seeded = false;
    protected pollTimer: number | undefined;
    protected readonly pollPace = new QaapDevicePollPace();

    onStart(): void {
        // Never block the frontend start on the backend round-trip.
        void this.startWatching();
        window.addEventListener(QAAP_DEVICE_OPEN_PANEL_EVENT, this.onOpenPanelRequest);
    }

    /** The transcript's "Watch live" (or a click on a device screenshot) asks for the panel. */
    protected readonly onOpenPanelRequest = (): void => {
        void this.show();
    };

    /** Opens the panel for the user: overlay on a narrow viewport, the Work Hub right panel, else Theia's right area. */
    protected async show(): Promise<void> {
        this.pollPace.reset();
        if (!(await this.refreshEnabled())) {
            return;
        }
        const widget = this.widget;
        if (!widget) {
            return;
        }
        if (matchesMobileNarrowViewport()) {
            if (!this.overlay) {
                this.openOverlay(widget);
            }
            return;
        }
        if (this.panelHost?.reveal()) {
            return;
        }
        await this.attachToShell(widget);
        await this.shell.activateWidget(QaapDevicePanelWidget.ID);
    }

    /**
     * Re-reads whether the plugin is on for this account: it can be turned off or on after startup. Turning it off
     * stops the panel and its polling; turning it on starts them. Returns whether the panel may be shown now.
     */
    protected async refreshEnabled(): Promise<boolean> {
        let on: boolean;
        try {
            on = (await this.client.config()).enabled;
        } catch {
            on = false;
        }
        if (on === this.enabled) {
            return on;
        }
        if (!on) {
            this.enabled = false;
            this.stopWatching();
            return false;
        }
        await this.startWatching();
        return this.enabled;
    }

    /** Stops polling, removes the visibility listener and unmounts the panel. */
    protected stopWatching(): void {
        if (this.pollTimer !== undefined) {
            window.clearInterval(this.pollTimer);
            this.pollTimer = undefined;
        }
        document.removeEventListener('visibilitychange', this.onVisibilityChange);
        this.closeOverlay();
        if (this.widget?.isAttached) {
            this.release(this.widget);
        }
    }

    protected async startWatching(): Promise<void> {
        try {
            this.enabled = (await this.client.config()).enabled;
        } catch {
            this.enabled = false;
        }
        if (!this.enabled) {
            return;
        }
        this.widget = await this.widgetManager.getOrCreateWidget<QaapDevicePanelWidget>(QaapDevicePanelWidget.ID);
        this.widget.setTerminalRunner((title, command) => this.openTerminalCommand(title, command));
        // The first poll only records what is already open, so a restart does not pop the panel open.
        await this.pollSessions();
        this.pollTimer = window.setInterval(() => {
            if (document.visibilityState === 'visible' && this.pollPace.tick()) {
                void this.pollSessions();
            }
        }, QAAP_DEVICE_SESSION_POLL_MS);
        document.addEventListener('visibilitychange', this.onVisibilityChange);
    }

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(QAAP_DEVICES_TOGGLE_COMMAND, {
            execute: () => this.toggle(),
            isEnabled: () => this.enabled,
            isVisible: () => this.enabled,
        });
    }

    /** The Work Hub registers where it shows the panel on desktop. */
    setPanelHost(host: QaapDevicePanelHost | undefined): void {
        this.panelHost = host;
    }

    /** Opens a Terminal tab running `command` via the registered host (Work Hub Terminal or IDE terminal). */
    async openTerminalCommand(title: string, command: string): Promise<boolean> {
        if (!this.panelHost?.openTerminalCommand) {
            return false;
        }
        return this.panelHost.openTerminalCommand(title, command);
    }

    /** `true` once the backend said device support runs here (desktop with Xcode or the Android SDK). */
    isEnabled(): boolean {
        return this.enabled && this.widget !== undefined;
    }

    /** Mounts the panel widget into a host element (the Work Hub right panel). No-op when it is already there. */
    attachTo(container: HTMLElement): void {
        const widget = this.widget;
        if (!widget || widget.node.parentElement === container) {
            return;
        }
        this.pollPace.reset();
        this.release(widget);
        Widget.attach(widget, container);
    }

    /** Unmounts the panel widget when it is mounted in `container`. */
    detachFrom(container: HTMLElement): void {
        const widget = this.widget;
        if (widget && widget.isAttached && !widget.parent && widget.node.parentElement === container) {
            Widget.detach(widget);
        }
    }

    /** Re-polls when the document becomes visible again, so a session opened while hidden is noticed at once. */
    protected readonly onVisibilityChange = (): void => {
        if (document.visibilityState === 'visible' && this.enabled) {
            this.pollPace.reset();
            void this.pollSessions();
        }
    };

    protected async toggle(): Promise<void> {
        this.pollPace.reset();
        if (!(await this.refreshEnabled())) {
            return;
        }
        const widget = this.widget;
        if (!widget) {
            return;
        }
        if (this.overlay) {
            this.closeOverlay();
            return;
        }
        if (matchesMobileNarrowViewport()) {
            this.openOverlay(widget);
            return;
        }
        if (this.panelHost?.reveal()) {
            return;
        }
        if (widget.parent && widget.isVisible) {
            await this.shell.closeWidget(QaapDevicePanelWidget.ID);
            return;
        }
        await this.attachToShell(widget);
        await this.shell.activateWidget(QaapDevicePanelWidget.ID);
    }

    protected async pollSessions(): Promise<void> {
        let ids: string[];
        let openingIds: string[];
        try {
            const response = await this.client.list({ sessionsOnly: true });
            ids = response.open.map(session => session.sessionId);
            openingIds = (response.opening ?? []).map(entry => entry.deviceId);
        } catch {
            this.pollPace.record(false);
            return;
        }
        this.pollPace.record(ids.length > 0 || openingIds.length > 0 || !!this.widget?.isVisible || !!this.overlay);
        const fresh = ids.filter(id => !this.knownSessionIds.has(id));
        const freshOpening = openingIds.filter(id => !this.knownOpeningIds.has(id));
        this.knownSessionIds = new Set(ids);
        this.knownOpeningIds = new Set(openingIds);
        if (!this.seeded) {
            this.seeded = true;
            return;
        }
        if (fresh.length > 0 || freshOpening.length > 0) {
            await this.reveal();
        }
    }

    /** An agent opened a device: show it without taking focus from the composer. */
    protected async reveal(): Promise<void> {
        const widget = this.widget;
        if (!widget) {
            return;
        }
        if (matchesMobileNarrowViewport()) {
            if (this.overlay) {
                return;
            }
            const watch = nls.localize('theia/qaap-devices/watch', 'Watch');
            const choice = await this.messages.info(nls.localize('theia/qaap-devices/agentOpenedDevice', 'An agent opened a device.'), watch);
            if (choice === watch) {
                this.openOverlay(widget);
            }
            return;
        }
        if (this.panelHost?.reveal()) {
            return;
        }
        await this.attachToShell(widget);
        await this.shell.revealWidget(QaapDevicePanelWidget.ID);
    }

    protected async attachToShell(widget: QaapDevicePanelWidget): Promise<void> {
        if (widget.parent) {
            return;
        }
        this.release(widget);
        await this.shell.addWidget(widget, { area: 'right' });
    }

    /** Takes the widget out of wherever it is mounted (shell area, Work Hub panel, overlay) without disposing it. */
    protected release(widget: QaapDevicePanelWidget): void {
        if (widget.parent) {
            widget.parent = null;
        } else if (widget.isAttached) {
            Widget.detach(widget);
        }
        if (this.overlay && !this.overlay.contains(widget.node)) {
            this.overlay.remove();
            this.overlay = undefined;
        }
    }

    /** Narrow viewport: the panel full screen above the Work Hub, with a Back button. */
    protected openOverlay(widget: QaapDevicePanelWidget): void {
        this.release(widget);
        const overlay = document.createElement('div');
        overlay.className = 'qaap-device-overlay';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-label', widget.title.label);
        const header = document.createElement('div');
        header.className = 'qaap-device-overlay-header';
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'qaap-device-overlay-back';
        back.setAttribute('aria-label', nls.localizeByDefault('Back'));
        const icon = document.createElement('span');
        icon.className = 'codicon codicon-arrow-left';
        icon.setAttribute('aria-hidden', 'true');
        back.append(icon);
        back.addEventListener('click', () => this.closeOverlay());
        const title = document.createElement('span');
        title.className = 'qaap-device-overlay-title';
        title.textContent = widget.title.label;
        header.append(back, title);
        const body = document.createElement('div');
        body.className = 'qaap-device-overlay-body';
        overlay.append(header, body);
        document.body.append(overlay);
        this.overlay = overlay;
        Widget.attach(widget, body);
    }

    protected closeOverlay(): void {
        const widget = this.widget;
        if (widget && widget.isAttached && !widget.parent && this.overlay?.contains(widget.node)) {
            Widget.detach(widget);
        }
        this.overlay?.remove();
        this.overlay = undefined;
    }
}
