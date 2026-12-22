// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapHandoffDeviceSummary } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileWorkHubLinkedDevicesSection } from './mobile-work-hub-linked-devices-section';

disableImportJSDOM();

const device = (id: string, deviceName: string, online: boolean): QaapHandoffDeviceSummary =>
    ({ id, deviceName, createdAt: 1, scope: 'handoff', online, ...(online ? { lastSeenAt: 5 } : {}) });

const flush = async (): Promise<void> => {
    for (let round = 0; round < 5; round++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
};

describe('MobileWorkHubLinkedDevicesSection (Remote on the web)', () => {

    useSuiteJSDOM();

    function create(initial: QaapHandoffDeviceSummary[]): { section: MobileWorkHubLinkedDevicesSection; devices: QaapHandoffDeviceSummary[]; unlinked: string[]; unlinkOk: { value: boolean } } {
        const state = { devices: initial, unlinked: [] as string[], unlinkOk: { value: true } };
        const section = new MobileWorkHubLinkedDevicesSection({
            refresh: async () => state.devices,
            unlink: async (id: string) => {
                state.unlinked.push(id);
                if (state.unlinkOk.value) {
                    state.devices = state.devices.filter(candidate => candidate.id !== id);
                }
                return state.unlinkOk.value;
            },
        });
        document.body.append(section.node);
        return { section, get devices() { return state.devices; }, unlinked: state.unlinked, unlinkOk: state.unlinkOk };
    }

    it('lists every linked computer with whether it is online', async () => {
        const { section } = create([device('d1', 'MacBook', true), device('d2', 'Desk', false)]);
        await section.show();
        const rows = [...section.node.querySelectorAll<HTMLElement>('.qaap-linked-device')];
        expect(rows.map(row => row.querySelector('.qaap-linked-device-name')!.textContent)).to.deep.equal(['MacBook', 'Desk']);
        expect(rows.map(row => row.querySelector('.qaap-linked-device-state')!.textContent)).to.deep.equal(['Online', 'Offline']);
        expect(rows[0].querySelector('.qaap-linked-device-state')!.classList.contains('qaap-mod-online')).to.equal(true);
        section.dispose();
    });

    it('says how to link one when there is none: three steps, through Settings → Remote', async () => {
        const { section } = create([]);
        await section.show();
        expect(section.node.textContent).to.contain('No computer is linked');
        const steps = [...section.node.querySelectorAll('ol.qaap-linked-devices-steps > li')].map(item => item.textContent);
        expect(steps).to.have.length(3);
        expect(steps[1]).to.contain('Settings → Remote');
        expect(section.node.querySelector('.qaap-linked-devices-default-select')).to.equal(null);
        expect(section.node.querySelector('.qaap-linked-device')).to.equal(null);
        section.dispose();
    });

    it('offers "Run new tasks on" with Cloud and every computer, marks the offline ones, and keeps the choice per browser', async () => {
        window.localStorage.removeItem('qaap.handoff.runNewTasksOn');
        const { section } = create([device('device-aaaa-1111', 'MacBook', true), device('device-bbbb-2222', 'Desk', false)]);
        await section.show();
        const select = section.node.querySelector<HTMLSelectElement>('.qaap-linked-devices-default-select')!;
        expect([...select.options].map(option => [option.value, option.textContent])).to.deep.equal([
            ['', 'Cloud'], ['device-aaaa-1111', 'MacBook'], ['device-bbbb-2222', 'Desk (offline)'],
        ]);
        expect(select.value).to.equal('');
        select.value = 'device-aaaa-1111';
        select.dispatchEvent(new window.Event('change'));
        expect(window.localStorage.getItem('qaap.handoff.runNewTasksOn')).to.equal('device-aaaa-1111');
        // A new section in the same browser starts from the saved choice.
        section.dispose();
        const again = create([device('device-aaaa-1111', 'MacBook', true)]);
        await again.section.show();
        expect(again.section.node.querySelector<HTMLSelectElement>('.qaap-linked-devices-default-select')!.value).to.equal('device-aaaa-1111');
        again.section.dispose();
        window.localStorage.removeItem('qaap.handoff.runNewTasksOn');
    });

    it('unlinks a computer and shows the list without it; a failure says so and keeps it', async () => {
        const harness = create([device('d1', 'MacBook', true), device('d2', 'Desk', false)]);
        await harness.section.show();
        harness.section.node.querySelector<HTMLButtonElement>('[data-device-id="d2"] .qaap-linked-device-unlink')!.click();
        await flush();
        expect(harness.unlinked).to.deep.equal(['d2']);
        expect([...harness.section.node.querySelectorAll('.qaap-linked-device-name')].map(node => node.textContent)).to.deep.equal(['MacBook']);
        harness.unlinkOk.value = false;
        harness.section.node.querySelector<HTMLButtonElement>('[data-device-id="d1"] .qaap-linked-device-unlink')!.click();
        await flush();
        expect(harness.section.node.textContent).to.contain('Could not unlink this computer');
        expect(harness.section.node.querySelectorAll('.qaap-linked-device')).to.have.length(1);
        harness.section.dispose();
    });

    it('shows nothing while the list is unknown, and picks up a computer that comes online on the next refresh', async () => {
        const harness = create([device('d1', 'MacBook', false)]);
        expect(harness.section.node.querySelector('.qaap-linked-device')).to.equal(null);
        await harness.section.show();
        expect(harness.section.node.querySelector('.qaap-linked-device-state')!.textContent).to.equal('Offline');
        harness.devices.splice(0, 1, device('d1', 'MacBook', true));
        await harness.section.refresh();
        expect(harness.section.node.querySelector('.qaap-linked-device-state')!.textContent).to.equal('Online');
        harness.section.dispose();
    });
});
