// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import type { QaapNotificationKind } from '@theia/qaap-shared-core/lib/common/qaap-notification-kinds';
import { MobileWorkHubNotificationsSection, type MobileWorkHubNotificationsSectionOptions } from './mobile-work-hub-notifications-section';

describe('MobileWorkHubNotificationsSection', () => {

    useSuiteJSDOM();

    const create = (options: Partial<MobileWorkHubNotificationsSectionOptions> = {}): {
        section: MobileWorkHubNotificationsSection; saved: Array<readonly QaapNotificationKind[]>; errors: string[];
        input(label: string): HTMLInputElement; flip(label: string): Promise<void>; off(): string[];
    } => {
        const saved: Array<readonly QaapNotificationKind[]> = [];
        const errors: string[] = [];
        const section = new MobileWorkHubNotificationsSection({
            knownDisabled: [],
            loadDisabled: async () => [],
            saveDisabled: async disabled => { saved.push(disabled); return disabled; },
            createRow: (title, description, control) => {
                const row = document.createElement('div');
                row.append(`${title}. ${description}`, control);
                return row;
            },
            createToggle: (checked, label, onChange) => {
                const wrapper = document.createElement('label');
                const input = document.createElement('input');
                input.type = 'checkbox';
                input.checked = checked;
                input.setAttribute('aria-label', label);
                input.addEventListener('change', () => onChange(input.checked));
                wrapper.append(input);
                return wrapper;
            },
            onError: message => errors.push(message),
            ...options,
        });
        // A checkbox outside the document fires no change event.
        document.body.replaceChildren(section.node);
        const input = (label: string): HTMLInputElement => section.node.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
        return {
            section, saved, errors, input,
            flip: async label => { input(label).click(); await new Promise(resolve => setTimeout(resolve, 0)); },
            off: () => Array.from(section.node.querySelectorAll('input')).filter(entry => !entry.checked).map(entry => entry.getAttribute('aria-label')!),
        };
    };

    it('has a switch per kind, takes the account\'s own answer and saves each change', async () => {
        const h = create({ loadDisabled: async () => ['pull-request'] });
        expect(h.section.node.querySelectorAll('input')).to.have.length(7);
        expect(h.off()).to.deep.equal([]);
        await h.section.load();
        expect(h.off()).to.deep.equal(['Pull requests']);
        await h.flip('Finished tasks');
        await h.flip('Pull requests');
        expect(h.saved).to.deep.equal([['finished', 'pull-request'], ['finished']]);
    });

    it('does not undo a switch moved while the account\'s answer was on its way', async () => {
        let answer!: (kinds: QaapNotificationKind[]) => void;
        const h = create({ loadDisabled: () => new Promise(resolve => { answer = resolve; }) });
        const loading = h.section.load();
        await h.flip('Automations');
        answer([]);
        await loading;
        expect(h.off()).to.deep.equal(['Automations']);
    });

    it('keeps the account\'s other switches when one is moved before the account answered', async () => {
        let answer!: (kinds: QaapNotificationKind[]) => void;
        const h = create({ loadDisabled: () => new Promise(resolve => { answer = resolve; }) });
        const loading = h.section.load();
        await h.flip('Automations');
        expect(h.saved).to.deep.equal([]);
        answer(['pull-request']);
        await loading;
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(h.saved).to.deep.equal([['automation', 'pull-request']]);
    });

    it('saves nothing when the account never answers', async () => {
        const h = create({ loadDisabled: async () => undefined });
        await h.section.load();
        await h.flip('Automations');
        expect(h.saved).to.deep.equal([]);
        expect(h.off()).to.deep.equal([]);
        expect(h.errors).to.have.length(1);
    });

    it('puts back every switch a failed save carried, not only the last one', async () => {
        let answer!: (kinds: QaapNotificationKind[]) => void;
        const h = create({ loadDisabled: () => new Promise(resolve => { answer = resolve; }), saveDisabled: async () => { throw new Error('offline'); } });
        const loading = h.section.load();
        await h.flip('Automations');
        await h.flip('Finished tasks');
        answer(['pull-request']);
        await loading;
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(h.off()).to.deep.equal(['Pull requests']);
        expect(h.errors).to.have.length(1);
    });

    it('puts the switch back and says so when it could not be saved', async () => {
        const h = create({ saveDisabled: async () => { throw new Error('offline'); } });
        await h.flip('Finished tasks');
        expect(h.off()).to.deep.equal([]);
        expect(h.errors).to.have.length(1);
    });

    it('disables the switches while this device shows no notifications, and offers only what the app can do', () => {
        const h = create({ kinds: ['finished'] });
        expect(h.section.node.querySelectorAll('input')).to.have.length(1);
        h.section.setEnabled(false);
        expect(h.input('Finished tasks').disabled).to.equal(true);
        h.section.setEnabled(true);
        expect(h.input('Finished tasks').disabled).to.equal(false);
    });
});
