// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();

import { expect } from 'chai';
import URI from '@theia/core/lib/common/uri';
import type { MobileProjectsServiceContext } from './mobile-projects-service-context';
import type { MobileProjectEntry } from './mobile-projects-types';
import { cachedGithubSessionToEntryExtracted, collapseCurrentWorkspaceDuplicatesExtracted, loadProjectsExtracted } from './mobile-projects-service-streaming';
import { cwdFromFileUriExtracted, projectSessionKeyExtracted } from './mobile-projects-service-timeline';

disableJSDOM();

const CLONE = 'file:///workspace/repos/users/ana/ana/DOMINIQ';

describe('GitHub identity of a repository opened in the IDE', () => {

    // QA round 6 (production): DOMINIQ, opened in the IDE, was listed as `recent:` without `github`, so its tasks never
    // offered "Create PR". Its GitHub session names the same folder and is skipped before the cards are merged.
    it('keeps the recent card and gives it the identity of the skipped GitHub session', async () => {
        const ctx = {
            activeTasks: { start: () => undefined },
            loadSessionMap: async () => new Map([['github:ana/DOMINIQ', { repoKey: 'github:ana/DOMINIQ', workspaceUri: CLONE }]]),
            workspaceService: { ready: Promise.resolve(), workspace: undefined, recentWorkspaces: async () => [CLONE] },
            labelProvider: { getName: (uri: URI) => uri.path.base },
            readHiddenProjectIds: () => new Set<string>(),
            readPinnedProjectIds: () => new Set<string>(),
            readCustomProjects: () => [],
            resolveDisplayName: (_id: string, name: string) => name,
            isPinned: () => false,
            isBrowsableHubProject: () => true,
            applySessionToEntry: (entry: MobileProjectEntry) => entry,
            currentGithubRepositoryFullName: () => undefined,
            loadGithubProjects: async () => [],
            normalizeProjectName: (name: string) => name.toLowerCase(),
            projectActivityTime: () => 0,
            sortProjectsByRecent: (entries: MobileProjectEntry[]) => entries,
            overlayActiveTasks: (entries: MobileProjectEntry[]) => entries,
            cwdFromFileUri: (uri: URI | undefined) => cwdFromFileUriExtracted(undefined!, uri),
        } as unknown as MobileProjectsServiceContext;
        Object.assign(ctx, {
            cachedGithubSessionToEntry: (...args: [never, never, never]) => cachedGithubSessionToEntryExtracted(ctx, ...args),
            collapseCurrentWorkspaceDuplicates: (entries: MobileProjectEntry[], cards?: MobileProjectEntry[]) => collapseCurrentWorkspaceDuplicatesExtracted(ctx, entries, cards),
        });

        const projects = await loadProjectsExtracted(ctx);

        expect(projects.map(project => project.id)).to.deep.equal([`recent:${CLONE}`]);
        expect(projects[0].github?.fullName).to.equal('ana/DOMINIQ');
        // Its session (preview URL, activity) is still the one the card is read from.
        expect(projectSessionKeyExtracted(ctx, projects[0])).to.equal(`ws:${CLONE}`);
    });
});
