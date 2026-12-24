// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
// Entering the shared-core <-> adapters import cycle from the adapters side (the order the app loads it in).
import '@theia/qaap-adapters/lib/browser/qaap-mini-browser-content';
import { onNavigateToConversationHandler } from './mobile-projects-panel-render';
import type { MobileProjectsPanelContext } from './mobile-projects-panel-context';

disableImportJSDOM();

describe('navigating to a conversation by its id', () => {

    const navigate = (conversationId: string | undefined): string[] => {
        const opened: string[] = [];
        onNavigateToConversationHandler({
            projects: [{ id: 'web' }],
            projectsService: { getProjectCwd: () => '/p/web' },
            preparedCwdByProjectId: new Map(),
            conversations: { threadStore: { getSummariesForCwd: () => [{ id: 'in-folder' }] } },
            openConversationSummary: async (project: { id: string }, summary: { id: string }) => { opened.push(`${project.id}:${summary.id}`); },
            openConversationOfAnyFolder: async (id: string) => { opened.push(`any:${id}`); },
        } as unknown as MobileProjectsPanelContext, { detail: { conversationId } } as unknown as Event);
        return opened;
    };

    it('opens one that works in the project folder, and one that has a copy of its own', () => {
        expect(navigate('in-folder')).to.deep.equal(['web:in-folder']);
        expect(navigate('in-a-copy')).to.deep.equal(['any:in-a-copy']);
        expect(navigate(undefined)).to.deep.equal([]);
    });
});
