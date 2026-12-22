// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import type { QaapHandoffDeviceSummary } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import { QaapRunNewTasksOnDefault } from '@theia/qaap-shared-core/lib/browser/qaap-run-new-tasks-on-default';

/** What the section needs from the cloud handoff service (`QaapCloudHandoffService`). */
export interface MobileWorkHubLinkedDevicesSource {
    /** Refreshes and returns the linked desktops; `undefined` when the cloud has no device list (handoff off). */
    refresh(): Promise<readonly QaapHandoffDeviceSummary[] | undefined>;
    unlink(deviceId: string): Promise<boolean>;
}

/**
 * Settings → Remote on the web / phone (`doc/qaap-move-to-device-handoff.md`): the desktops linked to this account
 * with their online state ("Move to <device>" is offered for the online ones) and a way to unlink each.
 */
export class MobileWorkHubLinkedDevicesSection implements Disposable {

    readonly node: HTMLElement;
    protected readonly body: HTMLElement;
    protected devices: readonly QaapHandoffDeviceSummary[] | undefined;
    protected busy = new Set<string>();
    protected notice: string | undefined;
    protected disposed = false;
    protected timer: number | undefined;

    constructor(protected readonly source: MobileWorkHubLinkedDevicesSource) {
        this.node = document.createElement('section');
        this.node.className = 'qaap-user-mcp qaap-linked-devices';
        const header = document.createElement('div');
        header.className = 'qaap-user-mcp-header';
        const title = document.createElement('h3');
        title.className = 'qaap-user-mcp-title';
        title.textContent = nls.localize('qaap/handoff/devices/title', 'Linked computers');
        header.append(title);
        this.body = document.createElement('div');
        this.body.className = 'qaap-cloud-link-body';
        this.body.setAttribute('aria-live', 'polite');
        this.node.append(header, this.body);
    }

    /** Loads the list and keeps it fresh while the section is on screen (a desktop's online state changes within a minute). */
    async show(): Promise<void> {
        await this.refresh();
        const view = this.node.ownerDocument.defaultView;
        if (view && this.timer === undefined && !this.disposed) {
            this.timer = view.setInterval(() => { void this.refresh(); }, 20_000);
        }
    }

    async refresh(): Promise<void> {
        const devices = await this.source.refresh().catch(() => undefined);
        if (!this.disposed) {
            this.devices = devices;
            this.render();
        }
    }

    async unlink(deviceId: string): Promise<void> {
        if (this.busy.has(deviceId)) {
            return;
        }
        this.busy.add(deviceId);
        this.notice = undefined;
        this.render();
        const ok = await this.source.unlink(deviceId).catch(() => false);
        this.busy.delete(deviceId);
        this.notice = ok ? undefined : nls.localize('qaap/handoff/devices/unlinkFailed', 'Could not unlink this computer. Try again.');
        await this.refresh();
    }

    dispose(): void {
        this.disposed = true;
        if (this.timer !== undefined) {
            this.node.ownerDocument.defaultView?.clearInterval(this.timer);
            this.timer = undefined;
        }
    }

    protected render(): void {
        this.body.replaceChildren();
        if (!this.devices) {
            return;
        }
        if (this.devices.length === 0) {
            this.body.append(this.text(nls.localize('qaap/handoff/devices/none',
                'No computer is linked to your account yet. To link one:')));
            this.body.append(this.linkSteps());
            return;
        }
        this.body.append(this.text(nls.localize('qaap/handoff/devices/intro',
            'New tasks can run on any of these computers while it is online, and a task running here can move to one of them.')));
        this.body.append(this.runNewTasksOn());
        const list = document.createElement('ul');
        list.className = 'qaap-linked-devices-list';
        for (const device of this.devices) {
            list.append(this.row(device));
        }
        this.body.append(list);
        if (this.notice) {
            this.body.append(this.text(this.notice, 'qaap-cloud-link-error'));
        }
    }

    /** Short steps for linking a computer, shown while none is linked. */
    protected linkSteps(): HTMLElement {
        const steps = document.createElement('ol');
        steps.className = 'qaap-linked-devices-steps';
        for (const step of [
            nls.localize('qaap/handoff/devices/step1', 'Open Qaaq on the computer you want to use.'),
            nls.localize('qaap/handoff/devices/step2', 'Go to Settings → Remote.'),
            nls.localize('qaap/handoff/devices/step3', 'Choose Link. The computer then appears in this list.'),
        ]) {
            const item = document.createElement('li');
            item.textContent = step;
            steps.append(item);
        }
        return steps;
    }

    /** "Run new tasks on": Cloud or one of the computers, kept per browser; the "Run in" sheet starts from it. */
    protected runNewTasksOn(): HTMLElement {
        const row = document.createElement('div');
        row.className = 'qaap-linked-devices-default';
        const label = document.createElement('label');
        label.className = 'qaap-linked-devices-default-label';
        label.textContent = nls.localize('qaap/handoff/devices/runNewTasksOn', 'Run new tasks on');
        const select = document.createElement('select');
        select.className = 'qaap-linked-devices-default-select';
        const cloud = document.createElement('option');
        cloud.value = '';
        cloud.textContent = nls.localize('qaap/handoff/target/cloud', 'Cloud');
        select.append(cloud);
        for (const device of this.devices ?? []) {
            const option = document.createElement('option');
            option.value = device.id;
            option.textContent = device.online
                ? device.deviceName
                : nls.localize('qaap/handoff/devices/optionOffline', '{0} (offline)', device.deviceName);
            select.append(option);
        }
        select.value = QaapRunNewTasksOnDefault.read() ?? '';
        select.addEventListener('change', () => { QaapRunNewTasksOnDefault.write(select.value || undefined); });
        label.append(select);
        row.append(label);
        return row;
    }

    protected row(device: QaapHandoffDeviceSummary): HTMLElement {
        const item = document.createElement('li');
        item.className = 'qaap-linked-device';
        item.dataset.deviceId = device.id;
        const copy = document.createElement('div');
        const name = document.createElement('div');
        name.className = 'qaap-linked-device-name';
        name.textContent = device.deviceName;
        const state = document.createElement('div');
        state.className = `qaap-linked-device-state ${device.online ? 'qaap-mod-online' : 'qaap-mod-offline'}`;
        state.textContent = device.online
            ? nls.localizeByDefault('Online')
            : nls.localizeByDefault('Offline');
        copy.append(name, state);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'theia-button secondary qaap-linked-device-unlink';
        button.textContent = nls.localize('qaap/handoff/unlink', 'Unlink');
        button.disabled = this.busy.has(device.id);
        button.addEventListener('click', () => { void this.unlink(device.id); });
        item.append(copy, button);
        return item;
    }

    protected text(text: string, extraClass?: string): HTMLElement {
        const paragraph = document.createElement('p');
        paragraph.className = extraClass ? `qaap-cloud-link-text ${extraClass}` : 'qaap-cloud-link-text';
        paragraph.textContent = text;
        return paragraph;
    }
}
