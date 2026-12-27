// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { sortSessionsSidebarProjectsExtracted } from './mobile-projects-sessions-sidebar-ui-streaming';
import { MobileProjectsSessionsSidebarUi, type MobileProjectsSessionsSidebarHost } from './mobile-projects-sessions-sidebar-ui';
import type { MobileProjectsSessionsSidebarUiContext } from './mobile-projects-sessions-sidebar-ui-context';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';

disableImportJSDOM();

describe('sessions sidebar project sort', () => {
    const projects = Array.from({ length: 60 }, (_, i) => ({
        id: `p${i}`,
        name: `Project ${(i * 7) % 60}`,
        isCurrent: i === 41,
        lastActiveAt: new Date(2026, 0, 1 + (i % 9)).toISOString(),
    } as MobileProjectEntry));
    const index = (project: MobileProjectEntry): number => Number(project.id.slice(1));

    for (const mode of ['default', 'createdAt', 'lastMessage'] as const) {
        it(`asks each project for its ${mode} key once per sort, with the same order and fresh values on the next`, () => {
            let calls = 0;
            let round = 0;
            const read = (project: MobileProjectEntry): number => {
                calls++;
                return (index(project) + round) % 11 === 0 ? 1 : 0;
            };
            const ui = new MobileProjectsSessionsSidebarUi({
                agentsHubSelectedProjectId: 'p12',
                conversationIndexUi: { countRunningTasks: read },
            } as unknown as MobileProjectsSessionsSidebarHost);
            ui.getSessionsSidebarProjectSortMode = () => mode;
            ui.resolveSessionsSidebarProjectCreatedAt = read;
            ui.resolveSessionsSidebarProjectLastMessageAt = read;
            const ctx = ui as unknown as MobileProjectsSessionsSidebarUiContext;
            for (round = 0; round < 2; round++) {
                const expected = [...projects].sort((a, b) => ui.compareSessionsSidebarProjectOrder(a, b));
                calls = 0;
                const sorted = sortSessionsSidebarProjectsExtracted(ctx, projects);
                expect(sorted.map(p => p.id)).to.deep.equal(expected.map(p => p.id));
                expect(calls).to.equal(projects.length);
            }
        });
    }

    it('leaves no keys behind when a comparison throws, or when a sort starts inside another', () => {
        let calls = 0;
        let failAt = 0;
        let reenter = false;
        const ui = new MobileProjectsSessionsSidebarUi({
            conversationIndexUi: {
                countRunningTasks: (project: MobileProjectEntry): number => {
                    if (++calls === failAt) {
                        throw new Error('boom');
                    }
                    if (reenter) {
                        reenter = false;
                        sortSessionsSidebarProjectsExtracted(ctx, projects.slice(0, 5));
                    }
                    return index(project) % 2;
                },
            },
        } as unknown as MobileProjectsSessionsSidebarHost);
        ui.getSessionsSidebarProjectSortMode = () => 'default';
        const ctx = ui as unknown as MobileProjectsSessionsSidebarUiContext;
        const readsOfOneComparison = (): number => {
            calls = 0;
            ui.compareSessionsSidebarProjectOrder(projects[0], projects[1]);
            ui.compareSessionsSidebarProjectOrder(projects[0], projects[1]);
            return calls;
        };

        failAt = 10;
        expect(() => sortSessionsSidebarProjectsExtracted(ctx, projects)).to.throw('boom');
        failAt = 0;
        expect(readsOfOneComparison()).to.equal(4);

        calls = 0;
        reenter = true;
        sortSessionsSidebarProjectsExtracted(ctx, projects);
        // The inner sort reads its five projects once; the outer one still reads each of its own once.
        expect(calls).to.equal(projects.length + 5);
        expect(readsOfOneComparison()).to.equal(4);
    });
});
