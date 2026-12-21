// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import type {
    QaapDefaultBranchSyncPreferenceEntry,
    QaapDefaultBranchSyncPreferenceUpdate,
} from '@theia/qaap-shared-core/lib/common/qaap-default-branch-sync';
import {
    MobileWorkHubDefaultBranchSection,
    mergeDefaultBranchSyncSettingsEntries,
    type MobileWorkHubDefaultBranchProject,
} from './mobile-work-hub-default-branch-section';

disableImportJSDOM();

const flush = async (): Promise<void> => {
    for (let round = 0; round < 5; round++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
};

const entry = (projectKey: string, label: string, cwd: string, autoSync?: boolean): QaapDefaultBranchSyncPreferenceEntry =>
    ({ projectKey, label, cwd, autoSync });

const project = (id: string, name: string, owner: string, repo: string, path: string, isCurrent = true): MobileWorkHubDefaultBranchProject => ({
    id,
    name,
    isCurrent,
    github: { owner, name: repo },
    uri: { toString: () => `file://${path}`, path: { toString: () => path } } as never,
});

describe('mergeDefaultBranchSyncSettingsEntries', () => {

    it('keeps one row per projectKey', () => {
        const merged = mergeDefaultBranchSyncSettingsEntries([
            entry('github:acme/app', 'acme/app', '/a'),
            entry('GITHUB:acme/app', 'acme/app', '/b'),
        ], []);
        expect(merged).to.have.length(1);
    });

    it('does not list the current project again when the backend already knows its repository', () => {
        const merged = mergeDefaultBranchSyncSettingsEntries(
            [entry('github:acme/app', 'acme/app', '/desktop/clone')],
            [project('p1', 'app', 'acme', 'app', '/some/task-worktree')],
        );
        expect(merged.map(row => row.projectKey)).to.deep.equal(['github:acme/app']);
    });

    it('adds the current project when it is missing', () => {
        const merged = mergeDefaultBranchSyncSettingsEntries(
            [entry('github:acme/other', 'acme/other', '/o')],
            [project('p1', 'app', 'acme', 'app', '/work/app')],
        );
        expect(merged.map(row => row.projectKey).sort()).to.deep.equal(['github:acme/app', 'github:acme/other']);
        expect(merged.find(row => row.projectKey === 'github:acme/app')?.cwd).to.equal('/work/app');
    });

    it('lists the current project from currentProjectCwd when its card has no cwd', () => {
        const noCwd: MobileWorkHubDefaultBranchProject = { id: 'p1', name: 'DOMINIQ', isCurrent: true };
        const cwd = '/Users/jc/.qaap/workspaces/users/_dev/acme/DOMINIQ';
        const merged = mergeDefaultBranchSyncSettingsEntries([], [noCwd], cwd);
        expect(merged).to.have.length(1);
        expect(merged[0].cwd).to.equal(cwd);
        expect(merged[0].label).to.equal('DOMINIQ');
    });

    it('does not duplicate currentProjectCwd already present in the backend entries', () => {
        const noCwd: MobileWorkHubDefaultBranchProject = { id: 'p1', name: 'DOMINIQ', isCurrent: true };
        const cwd = '/Users/jc/.qaap/workspaces/users/_dev/acme/DOMINIQ';
        const byCwd = mergeDefaultBranchSyncSettingsEntries([entry('path:/x', 'DOMINIQ', `${cwd}/`)], [noCwd], cwd);
        expect(byCwd).to.have.length(1);
        const byKey = mergeDefaultBranchSyncSettingsEntries(
            [entry('github:acme/dominiq', 'acme/dominiq', '/other/clone')], [noCwd], '/srv/repos/users/_dev/acme/DOMINIQ');
        expect(byKey).to.have.length(1);
    });

    it('labels a cwd without a matching card by its folder name', () => {
        const merged = mergeDefaultBranchSyncSettingsEntries([], [], '/work/my-repo/');
        expect(merged.map(row => [row.projectKey, row.label])).to.deep.equal([['path:/work/my-repo/', 'my-repo']]);
    });
});

describe('MobileWorkHubDefaultBranchSection', () => {

    useSuiteJSDOM();

    it('lists projects with accessible switches and stores the toggle', async () => {
        const updates: QaapDefaultBranchSyncPreferenceUpdate[] = [];
        const section = new MobileWorkHubDefaultBranchSection({
            client: {
                listPreferences: async () => ({ projects: [entry('github:acme/app', 'acme/app', '/a', false)] }),
                updatePreference: async update => { updates.push(update); },
            },
        });
        document.body.append(section.node);
        await section.show();
        const toggle = section.node.querySelector('button[role="switch"]') as HTMLButtonElement;
        expect(toggle.getAttribute('aria-checked')).to.equal('false');
        expect(section.node.querySelector(`#${toggle.getAttribute('aria-labelledby')}`)?.textContent).to.equal('acme/app');
        toggle.click();
        await flush();
        expect(toggle.getAttribute('aria-checked')).to.equal('true');
        toggle.click();
        await flush();
        expect(toggle.getAttribute('aria-checked')).to.equal('false');
        expect(updates).to.deep.equal([{ cwd: '/a', autoSync: true }, { cwd: '/a', autoSync: false }]);
        section.dispose();
    });

    it('reverts the switch and reports when the update fails', async () => {
        const section = new MobileWorkHubDefaultBranchSection({
            client: {
                listPreferences: async () => ({ projects: [entry('github:acme/app', 'acme/app', '/a')] }),
                updatePreference: async () => { throw new Error('nope'); },
            },
        });
        document.body.append(section.node);
        await section.show();
        const toggle = section.node.querySelector('button[role="switch"]') as HTMLButtonElement;
        toggle.click();
        await flush();
        expect(toggle.getAttribute('aria-checked')).to.equal('false');
        expect(section.node.querySelector('[role="status"]')?.textContent).to.equal('nope');
        section.dispose();
    });

    it('shows an empty state without projects', async () => {
        const section = new MobileWorkHubDefaultBranchSection({
            client: { listPreferences: async () => ({ projects: [] }), updatePreference: async () => undefined },
        });
        document.body.append(section.node);
        await section.show();
        expect(section.node.querySelector('.q-empty')).to.not.equal(null);
        section.dispose();
    });
});
