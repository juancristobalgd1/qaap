// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
try {
    FrontendApplicationConfigProvider.set({});
} catch {
    // Another spec of this run set it.
}
import { FileUri } from '@theia/core/lib/common/file-uri';
import { expect } from 'chai';
import { MobileProjectsPanel } from './mobile-projects-panel';
disableJSDOM();

describe('MobileProjectsPanel conversation tabs', () => {

    it('reopens a task after a reload while no project is loaded yet', async () => {
        const project = { id: 'ws:/work/shop', name: 'shop', uri: FileUri.create('/work/shop') };
        const summary = { id: 'c1', cwd: '/work/shop', title: 'Fix login' };
        const opened: unknown[] = [];
        const panel = Object.assign(Object.create(MobileProjectsPanel.prototype), {
            projects: [],
            conversationTabProjects: new Map(),
            sessionsSidebarUi: { collectSessionsSidebarConversationEntries: () => [] },
            findConversationSummaryById: () => summary,
            projectsService: { loadProjects: async () => [project], getProjectCwd: () => '/work/shop' },
            openConversationSummary: async (...args: unknown[]) => { opened.push(args); },
        });
        await panel.openConversationTab('c1');
        expect(opened).to.deep.equal([[project, summary]]);
    });
});
