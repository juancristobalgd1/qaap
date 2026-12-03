// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { expect } from 'chai';
import { QaapWorkHubSidebarSection, QaapWorkHubSidebarSectionRegistry } from './qaap-work-hub-sidebar-sections';

const section = (id: string, order?: number): QaapWorkHubSidebarSection => ({ id, order, mount: () => Disposable.NULL });

describe('qaap work hub sidebar section registry', () => {

    it('lists sections by order, keeping registration order for ties', () => {
        const registry = new QaapWorkHubSidebarSectionRegistry();
        registry.register(section('late', 100));
        registry.register(section('first-default'));
        registry.register(section('early', -1));
        registry.register(section('second-default'));
        expect(registry.getSections().map(entry => entry.id)).to.deep.equal(['early', 'first-default', 'second-default', 'late']);
    });

    it('fires onDidChange on register and on dispose', () => {
        const registry = new QaapWorkHubSidebarSectionRegistry();
        let changes = 0;
        registry.onDidChange(() => { changes++; });
        const registration = registry.register(section('a'));
        expect(changes).to.equal(1);
        registration.dispose();
        expect(changes).to.equal(2);
        expect(registry.getSections()).to.deep.equal([]);
    });

    it('replaces a section registered again under the same id, and the old registration no longer removes it', () => {
        const registry = new QaapWorkHubSidebarSectionRegistry();
        const first = section('a');
        const second = section('a');
        const firstRegistration = registry.register(first);
        registry.register(second);
        expect(registry.getSections()).to.deep.equal([second]);
        firstRegistration.dispose();
        expect(registry.getSections()).to.deep.equal([second]);
    });
});
