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
    MobileWorkHubArchivedThread,
    MobileWorkHubProjectRow,
    MobileWorkHubProjectsSection,
    MobileWorkHubProjectsSource,
    dedupeProjectRows,
    formatProjectsSettingsAge,
    groupArchivedThreads,
    projectInitials,
} from './mobile-work-hub-projects-section';

disableImportJSDOM();

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;

const flush = async (): Promise<void> => {
    for (let round = 0; round < 5; round++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
};

const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const CHANGE_WAIT = 450;

const project = (key: string, name: string, extra: Partial<MobileWorkHubProjectRow> = {}): MobileWorkHubProjectRow => ({
    key, name, detail: key.replace('github:', ''), openThreads: 2, archivedThreads: 0, isCurrent: false, canRemove: true, ...extra,
});

const thread = (id: string, title: string, projectKey: string | undefined, projectName: string, extra: Partial<MobileWorkHubArchivedThread> = {}): MobileWorkHubArchivedThread => ({
    id, title, projectKey, projectName, createdAt: NOW - 26 * DAY, archivedAt: NOW - 22 * DAY, environment: 'device', ...extra,
});

describe('MobileWorkHubProjectsSection', () => {

    useSuiteJSDOM();

    interface Harness {
        section: MobileWorkHubProjectsSection;
        projects: MobileWorkHubProjectRow[];
        archived: MobileWorkHubArchivedThread[];
        calls: string[];
        confirms: string[];
        confirmAnswer: { value: boolean };
        fail: { message?: string };
        change: { fire?: () => void };
        loads: { count: number };
    }

    function create(projects: MobileWorkHubProjectRow[], archived: MobileWorkHubArchivedThread[]): Harness {
        const harness: Harness = {
            section: undefined as never, projects, archived, calls: [], confirms: [], confirmAnswer: { value: true }, fail: {}, change: {}, loads: { count: 0 },
        };
        const guard = (): void => {
            if (harness.fail.message) {
                throw new Error(harness.fail.message);
            }
        };
        const source: MobileWorkHubProjectsSource = {
            loadProjects: async () => { harness.loads.count++; return harness.projects; },
            loadArchivedThreads: async () => harness.archived,
            openProject: async key => { harness.calls.push(`open:${key}`); },
            removeProject: async key => { harness.calls.push(`remove:${key}`); harness.projects = harness.projects.filter(row => row.key !== key); },
            unarchiveThread: async id => { guard(); harness.calls.push(`unarchive:${id}`); harness.archived = harness.archived.filter(row => row.id !== id); },
            deleteThread: async id => { guard(); harness.calls.push(`delete:${id}`); harness.archived = harness.archived.filter(row => row.id !== id); },
            onDidChange: listener => { harness.change.fire = listener; return { dispose: () => { harness.change.fire = undefined; } }; },
        };
        harness.section = new MobileWorkHubProjectsSection({
            source,
            now: () => NOW,
            confirmDelete: async candidate => { harness.confirms.push(candidate.id); return harness.confirmAnswer.value; },
        });
        document.body.append(harness.section.node);
        return harness;
    }

    const q = <T extends Element>(h: Harness, selector: string): T | null => h.section.node.querySelector<T>(selector);
    const all = <T extends Element>(h: Harness, selector: string): T[] => Array.from(h.section.node.querySelectorAll<T>(selector));
    const click = async (element: Element | null): Promise<void> => {
        (element as HTMLElement).click();
        await flush();
    };
    const showArchived = async (h: Harness): Promise<void> => {
        await h.section.show();
        await click(q(h, '[data-tab="archived"]'));
    };

    afterEach(() => {
        document.body.replaceChildren();
    });

    it('shows the Open tab first, with an accessible tablist', async () => {
        const h = create([project('github:a/one', 'one')], []);
        await h.section.show();
        const tabs = all<HTMLButtonElement>(h, '[role="tab"]');
        expect(tabs.map(tab => tab.textContent)).to.deep.equal(['Open', 'Archived']);
        expect(tabs[0].getAttribute('aria-selected')).to.equal('true');
        expect(tabs[1].getAttribute('aria-selected')).to.equal('false');
        expect(q(h, '[role="tabpanel"]')).to.not.equal(null);
        await click(tabs[1]);
        expect(tabs[1].getAttribute('aria-selected')).to.equal('true');
        expect(tabs[0].getAttribute('aria-selected')).to.equal('false');
    });

    it('switches tabs with the arrow keys', async () => {
        const h = create([], []);
        await h.section.show();
        const [open, archived] = all<HTMLButtonElement>(h, '[role="tab"]');
        open.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        expect(archived.getAttribute('aria-selected')).to.equal('true');
        archived.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
        expect(open.getAttribute('aria-selected')).to.equal('true');
    });

    describe('Open', () => {

        it('lists one row per repository: a clone and a worktree row of one project collapse into one', async () => {
            const h = create([
                project('github:a/one', 'one', { openThreads: 3 }),
                project('github:a/one', 'one_1', { openThreads: 1 }),
                project('github:a/two', 'two'),
            ], []);
            await h.section.show();
            const rows = all<HTMLElement>(h, '.qaap-projects-settings-row');
            expect(rows.map(row => row.dataset.projectKey)).to.deep.equal(['github:a/one', 'github:a/two']);
            expect(rows[0].textContent).to.contain('3 open threads');
            expect(rows[0].textContent).to.contain('a/one');
            expect(rows[0].querySelector('.qaap-projects-settings-avatar')?.textContent).to.equal('ON');
        });

        it('dedupeProjectRows keeps the first row of a key', () => {
            const rows = dedupeProjectRows([project('k', 'first'), project('k', 'second'), project('j', 'third')]);
            expect(rows.map(row => row.name)).to.deep.equal(['first', 'third']);
        });

        it('opens a project and removes one, and the list updates after the removal', async () => {
            const h = create([project('github:a/one', 'one'), project('github:a/two', 'two')], []);
            await h.section.show();
            await click(q(h, '[data-project-key="github:a/one"] [data-action="open"]'));
            expect(h.calls).to.deep.equal(['open:github:a/one']);
            await click(q(h, '[data-project-key="github:a/one"] [data-action="remove"]'));
            expect(h.calls).to.deep.equal(['open:github:a/one', 'remove:github:a/one']);
            expect(all<HTMLElement>(h, '.qaap-projects-settings-row').map(row => row.dataset.projectKey)).to.deep.equal(['github:a/two']);
        });

        it('offers no Remove for a project that cannot be removed', async () => {
            const h = create([project('github:a/one', 'one', { canRemove: false })], []);
            await h.section.show();
            expect(q(h, '[data-action="remove"]')).to.equal(null);
        });

        it('shows an empty state without projects', async () => {
            const h = create([], []);
            await h.section.show();
            expect(h.section.node.textContent).to.contain('No open projects.');
        });

        it('inserts project names as text, never as markup', async () => {
            const h = create([project('github:a/x', '<img src=x onerror=alert(1)>')], []);
            await h.section.show();
            expect(q(h, 'img')).to.equal(null);
            expect(q(h, '.qaap-projects-settings-row-title')?.textContent).to.equal('<img src=x onerror=alert(1)>');
        });
    });

    describe('Archived', () => {

        const threads = (): MobileWorkHubArchivedThread[] => [
            thread('t1', 'Fix login', 'github:a/one', 'one'),
            thread('t2', 'Add search', 'github:a/one', 'one', { archivedAt: NOW - 2 * DAY }),
            thread('t3', 'Refactor api', 'github:a/two', 'two', { environment: 'cloud' }),
        ];

        it('groups threads by project, most recently archived first, with relative ages', async () => {
            const h = create([project('github:a/one', 'one'), project('github:a/two', 'two')], threads());
            await showArchived(h);
            const groups = all<HTMLElement>(h, '.qaap-projects-settings-group');
            expect(groups.map(group => group.querySelector('.qaap-projects-settings-group-title')?.textContent)).to.deep.equal(['one', 'two']);
            const rows = groups[0].querySelectorAll<HTMLElement>('.qaap-projects-settings-row');
            expect(Array.from(rows).map(row => row.dataset.threadId)).to.deep.equal(['t2', 't1']);
            expect(rows[1].textContent).to.contain('Archived 22 d ago · Created 26 d ago');
        });

        it('formats ages in minutes, hours and days', () => {
            expect(formatProjectsSettingsAge(NOW - 5 * 60 * 1000, NOW)).to.equal('5 min');
            expect(formatProjectsSettingsAge(NOW - 3 * 60 * 60 * 1000, NOW)).to.equal('3 h');
            expect(formatProjectsSettingsAge(NOW - 22 * DAY, NOW)).to.equal('22 d');
        });

        it('searches by thread title and by project name', async () => {
            const h = create([project('github:a/one', 'one'), project('github:a/two', 'two')], threads());
            await showArchived(h);
            const search = q<HTMLInputElement>(h, '.qaap-projects-settings-search')!;
            search.value = 'search';
            search.dispatchEvent(new window.Event('input', { bubbles: true }));
            expect(all<HTMLElement>(h, '.qaap-projects-settings-row').map(row => row.dataset.threadId)).to.deep.equal(['t2']);
            search.value = 'two';
            search.dispatchEvent(new window.Event('input', { bubbles: true }));
            expect(all<HTMLElement>(h, '.qaap-projects-settings-row').map(row => row.dataset.threadId)).to.deep.equal(['t3']);
            search.value = 'zzz';
            search.dispatchEvent(new window.Event('input', { bubbles: true }));
            expect(h.section.node.textContent).to.contain('No archived threads match.');
        });

        it('filters by project and by environment', async () => {
            const h = create([project('github:a/one', 'one'), project('github:a/two', 'two')], threads());
            await showArchived(h);
            const projectSelect = q<HTMLSelectElement>(h, '[data-filter="project"]')!;
            projectSelect.value = 'github:a/two';
            projectSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
            expect(all<HTMLElement>(h, '.qaap-projects-settings-row').map(row => row.dataset.threadId)).to.deep.equal(['t3']);
            projectSelect.value = 'all';
            projectSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
            const environmentSelect = q<HTMLSelectElement>(h, '[data-filter="environment"]')!;
            environmentSelect.value = 'device';
            environmentSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
            expect(all<HTMLElement>(h, '.qaap-projects-settings-row').map(row => row.dataset.threadId)).to.deep.equal(['t2', 't1']);
        });

        it('hides the environment selector when only one environment applies', async () => {
            const h = create([project('github:a/one', 'one')], [thread('t1', 'Fix login', 'github:a/one', 'one')]);
            await showArchived(h);
            expect(q(h, '[data-filter="environment"]')).to.equal(null);
            expect(q(h, '[data-filter="project"]')).to.not.equal(null);
        });

        it('groups threads of a project that has no card under their own heading', () => {
            const groups = groupArchivedThreads(
                [thread('t1', 'Orphan', undefined, ''), thread('t2', 'Fix', 'github:a/one', 'one')],
                { project: 'all', environment: 'all', search: '' });
            expect(groups.map(group => group.projectKey)).to.deep.equal([undefined, 'github:a/one']);
        });

        it('unarchives a thread and removes it from the list', async () => {
            const h = create([project('github:a/one', 'one'), project('github:a/two', 'two')], threads());
            await showArchived(h);
            await click(q(h, '[data-thread-id="t1"] [data-action="unarchive"]'));
            expect(h.calls).to.deep.equal(['unarchive:t1']);
            expect(q(h, '[data-thread-id="t1"]')).to.equal(null);
            expect(q(h, '[data-thread-id="t2"]')).to.not.equal(null);
        });

        it('deletes only after the confirmation, and never when it is declined', async () => {
            const h = create([project('github:a/one', 'one')], threads());
            await showArchived(h);
            h.confirmAnswer.value = false;
            await click(q(h, '[data-thread-id="t1"] [data-action="delete"]'));
            expect(h.confirms).to.deep.equal(['t1']);
            expect(h.calls).to.deep.equal([]);
            expect(q(h, '[data-thread-id="t1"]')).to.not.equal(null);
            h.confirmAnswer.value = true;
            await click(q(h, '[data-thread-id="t1"] [data-action="delete"]'));
            expect(h.calls).to.deep.equal(['delete:t1']);
            expect(q(h, '[data-thread-id="t1"]')).to.equal(null);
        });

        it('keeps the thread and shows the error when an action fails', async () => {
            const h = create([project('github:a/one', 'one')], threads());
            await showArchived(h);
            h.fail.message = 'boom';
            await click(q(h, '[data-thread-id="t1"] [data-action="unarchive"]'));
            expect(q(h, '[data-thread-id="t1"]')).to.not.equal(null);
            expect(q(h, '.qaap-projects-settings-status')?.textContent).to.contain('boom');
        });

        it('gives both icon buttons an accessible name', async () => {
            const h = create([], [thread('t1', 'Fix login', 'github:a/one', 'one')]);
            await showArchived(h);
            expect(q(h, '[data-action="unarchive"]')?.getAttribute('aria-label')).to.contain('Fix login');
            expect(q(h, '[data-action="delete"]')?.getAttribute('aria-label')).to.contain('Fix login');
        });

        it('shows an empty state when nothing is archived', async () => {
            const h = create([], []);
            await showArchived(h);
            expect(h.section.node.textContent).to.contain('No archived threads.');
        });

        it('updates live when the source reports a change', async () => {
            const h = create([project('github:a/one', 'one')], []);
            await showArchived(h);
            expect(h.section.node.textContent).to.contain('No archived threads.');
            h.archived = [thread('t9', 'Late', 'github:a/one', 'one')];
            h.change.fire?.();
            await wait(CHANGE_WAIT);
            expect(q(h, '[data-thread-id="t9"]')).to.not.equal(null);
        });

        it('keeps the search input (and its focus) while live updates re-render the list', async () => {
            const h = create([project('github:a/one', 'one')], [thread('t1', 'Alpha', 'github:a/one', 'one')]);
            await showArchived(h);
            const search = q<HTMLInputElement>(h, '.qaap-projects-settings-search')!;
            search.focus();
            search.value = 'al';
            search.dispatchEvent(new window.Event('input'));
            h.archived = [thread('t1', 'Alpha', 'github:a/one', 'one'), thread('t2', 'Alfred', 'github:a/one', 'one')];
            h.change.fire?.();
            await wait(CHANGE_WAIT);
            expect(q(h, '[data-thread-id="t2"]')).to.not.equal(null);
            expect(q<HTMLInputElement>(h, '.qaap-projects-settings-search')).to.equal(search);
            expect(search.value).to.equal('al');
            expect(document.activeElement).to.equal(search);
        });

        it('skips the render when a reload returns the same data', async () => {
            const h = create([project('github:a/one', 'one')], [thread('t1', 'Alpha', 'github:a/one', 'one')]);
            await showArchived(h);
            const row = q(h, '[data-thread-id="t1"]');
            h.archived = [thread('t1', 'Alpha', 'github:a/one', 'one')];
            h.change.fire?.();
            await wait(CHANGE_WAIT);
            expect(q(h, '[data-thread-id="t1"]')).to.equal(row);
        });

        it('coalesces a burst of change events into one reload', async () => {
            const h = create([project('github:a/one', 'one')], []);
            await h.section.show();
            const before = h.loads.count;
            for (let i = 0; i < 20; i++) {
                h.change.fire?.();
            }
            await wait(CHANGE_WAIT);
            expect(h.loads.count - before).to.equal(1);
        });

        it('stops following changes after suspend() and resumes on show()', async () => {
            const h = create([project('github:a/one', 'one')], []);
            await h.section.show();
            h.section.suspend();
            expect(h.change.fire).to.equal(undefined);
            await h.section.show();
            expect(h.change.fire).to.not.equal(undefined);
        });
    });

    it('computes avatar initials', () => {
        expect(projectInitials('qaap')).to.equal('QA');
        expect(projectInitials('my-cool-app')).to.equal('MC');
        expect(projectInitials('')).to.equal('?');
    });
});
