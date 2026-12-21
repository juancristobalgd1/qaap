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

    it('labels a backend entry with the project card name of the same folder', () => {
        const merged = mergeDefaultBranchSyncSettingsEntries(
            [entry('github:owner/dominiq', 'owner/dominiq', '/x/owner/DOMINIQ')],
            [project('p1', 'DOMINIQ', 'owner', 'dominiq', '/x/owner/DOMINIQ', false)],
        );
        expect(merged.map(row => row.label)).to.deep.equal(['DOMINIQ']);
    });

    it('labels a backend entry without a matching card by its folder name, not the owner/repo label', () => {
        const merged = mergeDefaultBranchSyncSettingsEntries(
            [entry('github:owner/dominiq', 'owner/dominiq', '/x/owner/DOMINIQ')],
            [],
        );
        expect(merged.map(row => row.label)).to.deep.equal(['DOMINIQ']);
    });
});

describe('MobileWorkHubDefaultBranchSection', () => {

    useSuiteJSDOM();

    it('lists projects with accessible switches and stores the toggle', async () => {
        const updates: QaapDefaultBranchSyncPreferenceUpdate[] = [];
        const section = new MobileWorkHubDefaultBranchSection({
            client: {
                listPreferences: async () => ({ projects: [entry('github:acme/app', 'acme/app', '/a', false)], autoSyncAll: true }),
                updatePreference: async update => { updates.push(update); },
                updateGlobal: async () => undefined,
            },
        });
        document.body.append(section.node);
        await section.show();
        const toggle = section.node.querySelector('.qaap-default-branch-settings-row button[role="switch"]') as HTMLButtonElement;
        expect(toggle.getAttribute('aria-checked')).to.equal('false');
        expect(section.node.querySelector(`#${toggle.getAttribute('aria-labelledby')}`)?.textContent).to.equal('a');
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
                listPreferences: async () => ({ projects: [entry('github:acme/app', 'acme/app', '/a')], autoSyncAll: false }),
                updatePreference: async () => { throw new Error('nope'); },
                updateGlobal: async () => undefined,
            },
        });
        document.body.append(section.node);
        await section.show();
        const toggle = section.node.querySelector('.qaap-default-branch-settings-row button[role="switch"]') as HTMLButtonElement;
        toggle.click();
        await flush();
        expect(toggle.getAttribute('aria-checked')).to.equal('false');
        expect(section.node.querySelector('[role="status"]')?.textContent).to.equal('nope');
        section.dispose();
    });

    it('shows an empty state without projects', async () => {
        const section = new MobileWorkHubDefaultBranchSection({
            client: { listPreferences: async () => ({ projects: [], autoSyncAll: true }), updatePreference: async () => undefined, updateGlobal: async () => undefined },
        });
        document.body.append(section.node);
        await section.show();
        expect(section.node.querySelector('.q-empty')).to.not.equal(null);
        section.dispose();
    });

    describe('global switch and overrides', () => {

        const create = (projects: QaapDefaultBranchSyncPreferenceEntry[], autoSyncAll: boolean | undefined = true, failGlobal = false): {
            section: MobileWorkHubDefaultBranchSection; updates: QaapDefaultBranchSyncPreferenceUpdate[]; globals: boolean[];
        } => {
            const updates: QaapDefaultBranchSyncPreferenceUpdate[] = [];
            const globals: boolean[] = [];
            const section = new MobileWorkHubDefaultBranchSection({
                client: {
                    listPreferences: async () => ({ projects, autoSyncAll: autoSyncAll as boolean }),
                    updatePreference: async update => { updates.push(update); },
                    updateGlobal: async value => {
                        if (failGlobal) {
                            throw new Error('global failed');
                        }
                        globals.push(value);
                    },
                },
            });
            document.body.append(section.node);
            return { section, updates, globals };
        };
        const globalSwitch = (section: MobileWorkHubDefaultBranchSection): HTMLButtonElement =>
            section.node.querySelector('.qaap-default-branch-settings-global button[role="switch"]') as HTMLButtonElement;
        const rowSwitch = (section: MobileWorkHubDefaultBranchSection): HTMLButtonElement =>
            section.node.querySelector('.qaap-default-branch-settings-row button[role="switch"]') as HTMLButtonElement;

        it('renders the global switch on by default with its hint', async () => {
            const { section } = create([], undefined);
            await section.show();
            expect(globalSwitch(section).getAttribute('aria-checked')).to.equal('true');
            expect(section.node.querySelector('.qaap-default-branch-settings-global')?.textContent)
                .to.contain('Keep all projects up to date').and.to.contain('Applies to every project unless you change it below.');
            section.dispose();
        });

        it('posts the global toggle and updates rows that follow it', async () => {
            const { section, globals, updates } = create([entry('github:acme/app', 'acme/app', '/a')]);
            await section.show();
            expect(rowSwitch(section).getAttribute('aria-checked')).to.equal('true');
            expect(section.node.querySelector('.qaap-default-branch-settings-default-caption')?.textContent).to.equal('Default');
            globalSwitch(section).click();
            await flush();
            expect(globals).to.deep.equal([false]);
            expect(globalSwitch(section).getAttribute('aria-checked')).to.equal('false');
            expect(rowSwitch(section).getAttribute('aria-checked')).to.equal('false');
            expect(updates).to.deep.equal([]);
            section.dispose();
        });

        it('rolls the global switch back when the request fails', async () => {
            const { section } = create([entry('github:acme/app', 'acme/app', '/a')], true, true);
            await section.show();
            globalSwitch(section).click();
            await flush();
            expect(globalSwitch(section).getAttribute('aria-checked')).to.equal('true');
            expect(rowSwitch(section).getAttribute('aria-checked')).to.equal('true');
            expect(section.node.querySelector('[role="status"]')?.textContent).to.equal('global failed');
            section.dispose();
        });

        it('shows the override over the global value and "Use default" sends resetAutoSync', async () => {
            const { section, updates } = create([entry('github:acme/app', 'acme/app', '/a', false)]);
            await section.show();
            expect(rowSwitch(section).getAttribute('aria-checked')).to.equal('false');
            expect(section.node.querySelector('.qaap-default-branch-settings-default-caption')).to.equal(null);
            (section.node.querySelector('.qaap-default-branch-settings-reset') as HTMLButtonElement).click();
            await flush();
            expect(updates).to.deep.equal([{ cwd: '/a', resetAutoSync: true }]);
            expect(rowSwitch(section).getAttribute('aria-checked')).to.equal('true');
            expect(section.node.querySelector('.qaap-default-branch-settings-reset')).to.equal(null);
            expect(section.node.querySelector('.qaap-default-branch-settings-default-caption')).to.not.equal(null);
            section.dispose();
        });

        it('toggling a row creates an explicit override with a "Use default" button', async () => {
            const { section, updates } = create([entry('github:acme/app', 'acme/app', '/a')]);
            await section.show();
            rowSwitch(section).click();
            await flush();
            expect(updates).to.deep.equal([{ cwd: '/a', autoSync: false }]);
            expect(section.node.querySelector('.qaap-default-branch-settings-reset')?.textContent).to.equal('Use default');
            section.dispose();
        });
    });
});
