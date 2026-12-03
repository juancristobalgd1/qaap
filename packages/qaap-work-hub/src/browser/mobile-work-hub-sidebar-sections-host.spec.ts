// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { Disposable } from '@theia/core/lib/common/disposable';
import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { QaapWorkHubSidebarSectionRegistry } from '@theia/qaap-shared-core/lib/browser/qaap-work-hub-sidebar-sections';
import { MobileWorkHubSidebarSectionsHost } from './mobile-work-hub-sidebar-sections-host';

disableImportJSDOM();

describe('work hub sidebar sections host', () => {

    useSuiteJSDOM();

    it('mounts every registered section into its own host, in order', () => {
        const registry = new QaapWorkHubSidebarSectionRegistry();
        registry.register({ id: 'b', order: 2, mount: host => { host.textContent = 'B'; return Disposable.NULL; } });
        registry.register({ id: 'a', order: 1, mount: host => { host.textContent = 'A'; return Disposable.NULL; } });
        const sections = new MobileWorkHubSidebarSectionsHost(registry);
        const hosts = Array.from(sections.element.children) as HTMLElement[];
        expect(hosts.map(host => host.dataset.qaapSidebarSection)).to.deep.equal(['a', 'b']);
        expect(hosts.map(host => host.textContent)).to.deep.equal(['A', 'B']);
        sections.dispose();
    });

    it('leaves a section that renders nothing as an empty host (CSS collapses it)', () => {
        const registry = new QaapWorkHubSidebarSectionRegistry();
        registry.register({ id: 'quiet', mount: () => Disposable.NULL });
        const sections = new MobileWorkHubSidebarSectionsHost(registry);
        expect(sections.element.firstElementChild?.childNodes.length).to.equal(0);
        sections.dispose();
    });

    it('rebuilds when the registry changes and disposes the previous mounts', () => {
        const registry = new QaapWorkHubSidebarSectionRegistry();
        let mounts = 0;
        let disposals = 0;
        registry.register({ id: 'a', mount: () => { mounts++; return Disposable.create(() => { disposals++; }); } });
        const sections = new MobileWorkHubSidebarSectionsHost(registry);
        expect(mounts).to.equal(1);
        const registration = registry.register({ id: 'b', mount: () => Disposable.NULL });
        expect(mounts).to.equal(2);
        expect(disposals).to.equal(1);
        expect(sections.element.children).to.have.length(2);
        registration.dispose();
        expect(sections.element.children).to.have.length(1);
        sections.dispose();
        expect(disposals).to.equal(mounts);
    });

    it('survives a section whose mount throws', () => {
        const registry = new QaapWorkHubSidebarSectionRegistry();
        registry.register({ id: 'broken', mount: () => { throw new Error('boom'); } });
        registry.register({ id: 'fine', mount: host => { host.textContent = 'ok'; return Disposable.NULL; } });
        const error = console.error;
        console.error = () => undefined;
        try {
            const sections = new MobileWorkHubSidebarSectionsHost(registry);
            const hosts = Array.from(sections.element.children) as HTMLElement[];
            expect(hosts.map(host => host.textContent)).to.deep.equal(['', 'ok']);
            sections.dispose();
        } finally {
            console.error = error;
        }
    });

    it('stops listening to the registry once disposed', () => {
        const registry = new QaapWorkHubSidebarSectionRegistry();
        const sections = new MobileWorkHubSidebarSectionsHost(registry);
        sections.dispose();
        let mounted = false;
        registry.register({ id: 'late', mount: () => { mounted = true; return Disposable.NULL; } });
        expect(mounted).to.equal(false);
    });
});
