// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import URI from '@theia/core/lib/common/uri';
import type { MobileProjectEntry } from './mobile-projects-types';
import type { MobileProjectsServiceContext } from './mobile-projects-service-context';
import { buildEphemeralCurrentWorkspaceEntryExtracted, resolveCurrentWorkspaceProjectExtracted } from './mobile-projects-service-timeline';
import { rememberQaapWorktreeOrigin } from '../common/qaap-worktree-workspace';

disableImportJSDOM();

const WORKTREE = '/tmp/qaap-worktrees/alice/1a2b3c4d';
const WEB = '/workspace/repos/users/alice/acme/web';

describe('one repository, one card: a task worktree open as the workspace', () => {

    let disableJSDOM: () => void;
    before(() => disableJSDOM = enableJSDOM());
    after(() => disableJSDOM());
    afterEach(() => window.sessionStorage.clear());

    const projects = [{ id: 'github:acme/web', uri: new URI(`file://${WEB}`) } as MobileProjectEntry];
    const context = {
        currentWorkspaceUri: () => new URI(`file://${WORKTREE}`),
        getCurrentWorkspaceCwd: () => WORKTREE,
        cwdFromFileUri: (uri: URI) => uri.path.toString(),
        getProjectCwd: (project: MobileProjectEntry) => project.uri?.path.toString(),
        projectMatchesCurrentWorkspace: () => false,
        isProjectContainerWorkspace: () => false,
        buildEphemeralCurrentWorkspaceEntry: (): MobileProjectEntry | undefined => buildEphemeralCurrentWorkspaceEntryExtracted(context),
    } as unknown as MobileProjectsServiceContext;

    it('makes no card for the worktree', () => {
        expect(buildEphemeralCurrentWorkspaceEntryExtracted(context)).to.equal(undefined);
        expect(resolveCurrentWorkspaceProjectExtracted(context, projects)).to.equal(undefined);
    });

    it('shows the source repository of a worktree this tab opened', () => {
        rememberQaapWorktreeOrigin(WORKTREE, WEB);
        expect(resolveCurrentWorkspaceProjectExtracted(context, projects)).to.equal(projects[0]);
    });
});
