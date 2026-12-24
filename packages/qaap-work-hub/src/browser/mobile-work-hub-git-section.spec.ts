// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import {
    applyQaapGitPreferencesPatch,
    type QaapGitPreferences,
    type QaapGitPreferencesCapabilities,
    type QaapGitPreferencesPatch,
    type QaapGitPreferencesResponse,
} from '@theia/qaap-shared-core/lib/common/qaap-git-preferences';
import { MobileWorkHubGitSection, checkQaapCommitAuthorPair, type MobileWorkHubGitPreferencesApi } from './mobile-work-hub-git-section';

disableImportJSDOM();

const flush = async (): Promise<void> => {
    for (let round = 0; round < 5; round++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
};

/** Events of the JSDOM window (the global `Event` belongs to Node and the elements reject it). */
const eventOf = (type: string): Event => new (document.defaultView!.Event)(type);

const ALL_ON: QaapGitPreferencesCapabilities = { autofix: true, taskPullRequests: true, worktreeRetentionDays: 7 };

const response = (preferences: QaapGitPreferences = {}, capabilities: Partial<QaapGitPreferencesCapabilities> = {}): QaapGitPreferencesResponse =>
    ({ preferences, capabilities: { ...ALL_ON, ...capabilities } });

const syncApi = {
    listPreferences: async () => ({ projects: [], autoSyncAll: true }),
    updatePreference: async () => undefined,
    updateGlobal: async () => undefined,
};

interface Harness {
    readonly section: MobileWorkHubGitSection;
    readonly updates: QaapGitPreferencesPatch[];
}

/** A section over a fake server: `answer` is the GET answer (or a thrown error), `refuse` makes POSTs fail. */
function create(answer: QaapGitPreferencesResponse | Error, refuse?: string): Harness {
    const updates: QaapGitPreferencesPatch[] = [];
    let stored: QaapGitPreferences = answer instanceof Error ? {} : answer.preferences;
    const client: MobileWorkHubGitPreferencesApi = {
        get: async () => {
            if (answer instanceof Error) {
                throw answer;
            }
            return answer;
        },
        update: async patch => {
            updates.push(patch);
            if (refuse !== undefined) {
                throw new Error(refuse);
            }
            stored = applyQaapGitPreferencesPatch(stored, patch);
            // The server keeps its own capabilities (its retention default does not change on a save).
            return { preferences: stored, capabilities: answer instanceof Error ? ALL_ON : answer.capabilities };
        },
    };
    const section = new MobileWorkHubGitSection({ client, sync: { client: syncApi } });
    document.body.append(section.node);
    return { section, updates };
}

const groupTitles = (section: MobileWorkHubGitSection): string[] =>
    Array.from(section.node.querySelectorAll('.qaap-git-settings-group-title')).map(title => title.textContent ?? '');

const group = (section: MobileWorkHubGitSection, heading: string): HTMLElement =>
    Array.from(section.node.querySelectorAll<HTMLElement>('.qaap-git-settings-group'))
        .find(candidate => candidate.querySelector('.qaap-git-settings-group-title')?.textContent === heading)!;

const select = (section: MobileWorkHubGitSection, id: string): HTMLSelectElement =>
    section.node.querySelector(`#${id}`) as HTMLSelectElement;

const input = (section: MobileWorkHubGitSection, id: string): HTMLInputElement =>
    section.node.querySelector(`#${id}`) as HTMLInputElement;

const autofixSwitch = (section: MobileWorkHubGitSection): HTMLButtonElement =>
    section.node.querySelector('.qaap-git-settings-row button[role="switch"]') as HTMLButtonElement;

describe('checkQaapCommitAuthorPair', () => {

    it('accepts both or neither', () => {
        expect(checkQaapCommitAuthorPair('', '')).to.equal(undefined);
        expect(checkQaapCommitAuthorPair('Ada', 'ada@example.com')).to.equal(undefined);
        expect(checkQaapCommitAuthorPair('Ada', '')).to.contain('Enter both');
        expect(checkQaapCommitAuthorPair('', 'ada@example.com')).to.contain('Enter both');
    });
});

describe('MobileWorkHubGitSection', () => {

    useSuiteJSDOM();

    it('lists the groups in order: Sync, Pull requests, Commits, Worktrees', async () => {
        const { section } = create(response());
        await section.show();
        expect(groupTitles(section)).to.deep.equal(['Sync', 'Pull requests', 'Commits', 'Worktrees']);
        expect(section.node.querySelector('.qaap-git-settings-title')?.textContent).to.equal('Git');
        expect(section.node.querySelector('.qaap-default-branch-settings-global')).to.not.equal(null);
        section.dispose();
    });

    it('offers one to ten attempts, three unless the server or the user says otherwise, while the fixes are on', async () => {
        const { section, updates } = create(response());
        await section.show();
        const attempts = select(section, 'qaap-git-settings-attempts');
        expect(attempts.options).to.have.length(10);
        expect(attempts.value).to.equal('3');
        attempts.value = '5';
        attempts.dispatchEvent(new window.Event('change'));
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(updates).to.deep.equal([{ autofixMaxAttempts: 5 }]);
        expect(attempts.value).to.equal('5');
        autofixSwitch(section).click();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(attempts.closest<HTMLElement>('.qaap-git-settings-row')!.hidden).to.equal(true);
        section.dispose();
    });

    it('shows the defaults when nothing is set: ready for review, autofix on, the server retention', async () => {
        const { section } = create(response({}, { worktreeRetentionDays: 7 }));
        await section.show();
        expect(select(section, 'qaap-git-settings-open-as').value).to.equal('auto');
        expect(autofixSwitch(section).getAttribute('aria-checked')).to.equal('true');
        expect(select(section, 'qaap-git-settings-retention').value).to.equal('7');
        const labels = Array.from(select(section, 'qaap-git-settings-retention').options).map(option => option.textContent);
        expect(labels).to.deep.equal(['7 days', '14 days', '30 days', 'Never']);
        section.dispose();
    });

    it('hides the pull request group when task pull requests are off, and the autofix row when autofix is off', async () => {
        const off = create(response({}, { taskPullRequests: false }));
        await off.section.show();
        expect(group(off.section, 'Pull requests').hidden).to.equal(true);
        off.section.dispose();

        const noAutofix = create(response({}, { autofix: false }));
        await noAutofix.section.show();
        expect(group(noAutofix.section, 'Pull requests').hidden).to.equal(false);
        expect((noAutofix.section.node.querySelector('#qaap-git-settings-autofix-label')?.parentElement as HTMLElement).hidden).to.equal(true);
        noAutofix.section.dispose();
    });

    it('hides the worktree group when the server GC is off', async () => {
        const { section } = create(response({}, { worktreeRetentionDays: 0 }));
        await section.show();
        expect(group(section, 'Worktrees').hidden).to.equal(true);
        section.dispose();
    });

    it('offers only the retention options at least as long as the server value, plus never', async () => {
        const { section } = create(response({}, { worktreeRetentionDays: 14 }));
        await section.show();
        expect(select(section, 'qaap-git-settings-retention').value).to.equal('14');
        const values = Array.from(select(section, 'qaap-git-settings-retention').options).map(option => option.value);
        expect(values).to.deep.equal(['14', '30', '0']);
        section.dispose();
    });

    it('sends a mode change at once and keeps it', async () => {
        const { section, updates } = create(response());
        await section.show();
        const mode = select(section, 'qaap-git-settings-open-as');
        mode.value = 'draft';
        mode.dispatchEvent(eventOf('change'));
        await flush();
        expect(updates).to.deep.equal([{ pullRequestMode: 'draft' }]);
        expect(mode.value).to.equal('draft');
        section.dispose();
    });

    it('reverts the mode and shows the server error when the change is refused', async () => {
        const { section } = create(response(), 'Could not save the Git preferences.');
        await section.show();
        const mode = select(section, 'qaap-git-settings-open-as');
        mode.value = 'draft';
        mode.dispatchEvent(eventOf('change'));
        await flush();
        expect(mode.value).to.equal('auto');
        const status = section.node.querySelector('.qaap-git-settings-status') as HTMLElement;
        expect(status.hidden).to.equal(false);
        expect(status.textContent).to.equal('Could not save the Git preferences.');
        section.dispose();
    });

    it('turns the autofix default off and back on, and shows the effective value when unset', async () => {
        const { section, updates } = create(response());
        await section.show();
        autofixSwitch(section).click();
        await flush();
        expect(updates).to.deep.equal([{ autofixByDefault: false }]);
        expect(autofixSwitch(section).getAttribute('aria-checked')).to.equal('false');
        autofixSwitch(section).click();
        await flush();
        expect(updates).to.deep.equal([{ autofixByDefault: false }, { autofixByDefault: true }]);
        expect(autofixSwitch(section).getAttribute('aria-checked')).to.equal('true');
        section.dispose();
    });

    it('sends a retention choice, including never, as a number', async () => {
        const { section, updates } = create(response());
        await section.show();
        const retention = select(section, 'qaap-git-settings-retention');
        retention.value = '0';
        retention.dispatchEvent(eventOf('change'));
        await flush();
        expect(updates).to.deep.equal([{ worktreeRetentionDays: 0 }]);
        section.dispose();
    });

    it('shows a nonstandard server retention (QAAP_WORKTREE_GC_DAYS=10) selected when nothing is set', async () => {
        const { section } = create(response({}, { worktreeRetentionDays: 10 }));
        await section.show();
        expect(select(section, 'qaap-git-settings-retention').value).to.equal('10');
        const values = Array.from(select(section, 'qaap-git-settings-retention').options).map(option => option.value);
        expect(values).to.deep.equal(['10', '14', '30', '0']);
        section.dispose();
    });

    it('choosing the server default clears the preference instead of sending a value the server refuses', async () => {
        const { section, updates } = create(response({}, { worktreeRetentionDays: 10 }));
        await section.show();
        const retention = select(section, 'qaap-git-settings-retention');
        retention.value = '14';
        retention.dispatchEvent(eventOf('change'));
        await flush();
        retention.value = '10';
        retention.dispatchEvent(eventOf('change'));
        await flush();
        expect(updates).to.deep.equal([{ worktreeRetentionDays: 14 }, { worktreeRetentionDays: null }]);
        expect(retention.value).to.equal('10');
        section.dispose();
    });

    it('saves the author on blur only when both fields are valid, and tells the user when only one is set', async () => {
        const { section, updates } = create(response());
        await section.show();
        const name = input(section, 'qaap-git-settings-author-name');
        const email = input(section, 'qaap-git-settings-author-email');
        const error = section.node.querySelector('.qaap-git-settings-field-error') as HTMLElement;

        name.value = 'Ada';
        name.dispatchEvent(eventOf('blur'));
        await flush();
        expect(updates).to.deep.equal([]);
        expect(error.hidden).to.equal(false);
        expect(error.textContent).to.contain('Enter both');

        email.value = 'ada@example.com';
        email.dispatchEvent(eventOf('blur'));
        await flush();
        expect(updates).to.deep.equal([{ commitAuthorName: 'Ada', commitAuthorEmail: 'ada@example.com' }]);
        expect(error.hidden).to.equal(true);
        expect(name.getAttribute('aria-invalid')).to.equal('false');
        section.dispose();
    });

    it('saves on Enter too', async () => {
        const { section, updates } = create(response());
        await section.show();
        input(section, 'qaap-git-settings-author-name').value = 'Ada';
        const email = input(section, 'qaap-git-settings-author-email');
        email.value = 'ada@example.com';
        email.dispatchEvent(new (document.defaultView!.KeyboardEvent)('keydown', { key: 'Enter' }));
        await flush();
        expect(updates).to.deep.equal([{ commitAuthorName: 'Ada', commitAuthorEmail: 'ada@example.com' }]);
        section.dispose();
    });

    it('shows the server refusal inline and restores the stored author', async () => {
        const { section } = create(response({ commitAuthorName: 'Ada', commitAuthorEmail: 'ada@example.com' }), 'Enter a valid author email (up to 254 characters).');
        await section.show();
        const email = input(section, 'qaap-git-settings-author-email');
        email.value = 'nope';
        email.dispatchEvent(eventOf('blur'));
        await flush();
        const error = section.node.querySelector('.qaap-git-settings-field-error') as HTMLElement;
        expect(error.textContent).to.equal('Enter a valid author email (up to 254 characters).');
        expect(email.value).to.equal('ada@example.com');
        expect(email.getAttribute('aria-invalid')).to.equal('true');
        section.dispose();
    });

    it('shows an error in the Git groups when the preferences cannot load, and the Sync group still works', async () => {
        const { section } = create(new Error('Not signed in'));
        await section.show();
        const alerts = Array.from(section.node.querySelectorAll('.qaap-git-settings-error'));
        expect(alerts).to.have.length(3);
        expect(alerts[0].textContent).to.equal('Could not load the Git settings: Not signed in');
        expect(section.node.querySelector('.qaap-default-branch-settings-global button[role="switch"]')).to.not.equal(null);
        section.dispose();
    });
});
