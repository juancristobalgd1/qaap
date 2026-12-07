// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type {
    QaapCreateWorkHubRoutineBody,
    QaapUpdateWorkHubRoutineBody,
    QaapWorkHubRoutine,
    QaapWorkHubRoutineListResponse,
} from '@theia/qaap-shared-core/lib/common/qaap-work-hub-routine';
import { QaapWorkHubAutomationsClient } from './qaap-work-hub-automations-client';
import { QAAP_WORK_HUB_AUTOMATIONS_ACTIVE_CLASS, QAAP_WORK_HUB_AUTOMATIONS_HOST_CLASS, QaapWorkHubAutomationsPage } from './qaap-work-hub-automations-page';

disableImportJSDOM();

class FakeAutomationsClient extends QaapWorkHubAutomationsClient {
    routines: QaapWorkHubRoutine[] = [];
    created: QaapCreateWorkHubRoutineBody[] = [];
    updated: Array<{ id: string; body: QaapUpdateWorkHubRoutineBody }> = [];
    removed: string[] = [];
    ran: string[] = [];

    override async list(): Promise<QaapWorkHubRoutineListResponse> {
        return { routines: this.routines, agentConfigured: true };
    }

    override async create(body: QaapCreateWorkHubRoutineBody): Promise<QaapWorkHubRoutine> {
        this.created.push(body);
        const routine = makeRoutine({ id: `r${this.created.length}`, ...body } as Partial<QaapWorkHubRoutine>);
        this.routines = [routine, ...this.routines];
        return routine;
    }

    override async update(id: string, body: QaapUpdateWorkHubRoutineBody): Promise<QaapWorkHubRoutine> {
        this.updated.push({ id, body });
        const next = { ...this.routines.find(routine => routine.id === id)!, ...body } as QaapWorkHubRoutine;
        this.routines = this.routines.map(routine => routine.id === id ? next : routine);
        return next;
    }

    override async remove(id: string): Promise<void> {
        this.removed.push(id);
        this.routines = this.routines.filter(routine => routine.id !== id);
    }

    override async run(id: string): Promise<QaapWorkHubRoutine> {
        this.ran.push(id);
        return { ...this.routines.find(routine => routine.id === id)!, lastRunState: 'running', lastRunAt: Date.now() };
    }
}

function makeRoutine(overrides: Partial<QaapWorkHubRoutine>): QaapWorkHubRoutine {
    return {
        id: 'r1',
        title: 'Risk scan',
        prompt: 'Look for risks.',
        cwd: '/workspace/repos/users/me/acme/api',
        trigger: 'cron',
        intervalHours: 24,
        cronExpression: '0 10 * * *',
        timezone: 'Europe/Madrid',
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
        ...overrides,
    };
}

const flush = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) {
        await Promise.resolve();
    }
};

describe('QaapWorkHubAutomationsPage', () => {

    let disableJSDOM: (() => void) | undefined;
    let nodeAbortController: typeof AbortController | undefined;
    before(() => {
        disableJSDOM = enableJSDOM();
        // The picker's dismiss wiring passes `{ signal }` to jsdom's addEventListener: Node's AbortSignal is rejected there.
        nodeAbortController = globalThis.AbortController;
        globalThis.AbortController = window.AbortController;
        // jsdom has no layout frames: run the popover's frame callbacks at once.
        window.requestAnimationFrame = (callback: FrameRequestCallback): number => {
            callback(0);
            return 0;
        };
        window.cancelAnimationFrame = (): void => undefined;
    });
    after(() => {
        if (nodeAbortController) {
            globalThis.AbortController = nodeAbortController;
        }
        disableJSDOM?.();
    });

    let root: HTMLElement;
    let host: HTMLElement;
    let client: FakeAutomationsClient;
    let visibility: boolean[];
    let confirmAnswer: boolean;
    let page: QaapWorkHubAutomationsPage;

    beforeEach(() => {
        root = document.createElement('div');
        root.className = 'theia-mobile-projects';
        host = document.createElement('div');
        host.className = 'theia-mobile-projects-scroll';
        root.append(host);
        document.body.append(root);
        client = new FakeAutomationsClient();
        visibility = [];
        confirmAnswer = true;
        page = new QaapWorkHubAutomationsPage({
            resolveHost: () => host,
            listProjects: () => [
                { label: 'acme/web', cwd: '/workspace/repos/users/me/acme/web' },
                { label: 'acme/api', cwd: '/workspace/repos/users/me/acme/api' },
            ],
            currentProjectCwd: () => '/workspace/repos/users/me/acme/api/',
            onDidChangeVisibility: visible => visibility.push(visible),
            client,
            confirm: async () => confirmAnswer,
            timezone: () => 'Europe/Madrid',
        });
    });

    afterEach(() => {
        page.dispose();
        root.remove();
    });

    const submitForm = (): void => {
        const view = page.node.ownerDocument.defaultView!;
        page.node.querySelector('form')!.dispatchEvent(new view.Event('submit', { cancelable: true }));
    };

    const text = (selector: string): string[] =>
        Array.from(page.node.querySelectorAll(selector)).map(node => node.textContent ?? '');

    it('covers the center column with the empty state and the four templates', async () => {
        page.show();
        await flush();
        expect(page.node.parentElement).to.equal(host);
        expect(host.classList.contains(QAAP_WORK_HUB_AUTOMATIONS_HOST_CLASS)).to.equal(true);
        expect(root.classList.contains(QAAP_WORK_HUB_AUTOMATIONS_ACTIVE_CLASS)).to.equal(true);
        expect(visibility).to.deep.equal([true]);
        expect(text('.qaap-work-hub-automations-title')).to.deep.equal(['Automations']);
        expect(text('.qaap-work-hub-automations-empty-text')).to.deep.equal(['No scheduled tasks yet.']);
        expect(text('.qaap-work-hub-automations-card .qaap-work-hub-automations-button')).to.deep.equal(['Create scheduled task']);
        expect(text('.qaap-work-hub-automations-template-title')).to.deep.equal([
            'Morning dev brief', 'Risk scan', 'Release brief', 'Documentation sync check',
        ]);
        expect(text('.qaap-work-hub-automations-template-schedule')).to.deep.equal([
            'Every weekday at 09:00', 'Every day at 10:00', 'Weekly on Fri at 16:00', 'Weekly on Wed at 15:00',
        ]);
        expect(page.node.querySelectorAll('.qaap-work-hub-automations-template-icon svg')).to.have.length(4);
    });

    it('creates a scheduled task from a template on the current project', async () => {
        const tabsSlot = document.createElement('div');
        tabsSlot.className = 'qaap-work-hub-header-conversation-tabs';
        root.prepend(tabsSlot);
        page.dispose();
        page = new QaapWorkHubAutomationsPage({
            resolveHost: () => host,
            resolveHeaderTabsSlot: () => tabsSlot,
            listProjects: () => [
                { label: 'acme/web', cwd: '/workspace/repos/users/me/acme/web' },
                { label: 'acme/api', cwd: '/workspace/repos/users/me/acme/api' },
            ],
            currentProjectCwd: () => '/workspace/repos/users/me/acme/api/',
            client,
            timezone: () => 'Europe/Madrid',
        });
        page.show();
        await flush();
        expect(tabsSlot.nextElementSibling).to.equal(page.headerCrumbs);
        expect(page.headerCrumbs.textContent).to.equal('Automations');
        page.node.querySelector<HTMLButtonElement>('[data-template-id="release-brief"]')!.click();
        expect(text('.qaap-work-hub-automations-title')).to.deep.equal(['New scheduled task']);
        expect(Array.from(page.headerCrumbs.children).map(node => node.textContent)).to.deep.equal(['Automations', '', 'New task']);
        expect(text('.qaap-work-hub-automations-tab')).to.deep.equal(['Configuration', 'History']);
        expect(text('.qaap-work-hub-automations-section-label')).to.deep.equal(['Task title', 'Schedule', 'Instructions']);
        const value = (selector: string): string => page.node.querySelector<HTMLInputElement>(selector)!.value;
        expect(value('.qaap-work-hub-automations-title-input')).to.equal('Release brief');
        expect(value('.qaap-work-hub-automations-prompt-input')).to.contain('merged this week');
        expect(value('.qaap-work-hub-automations-project')).to.equal('/workspace/repos/users/me/acme/api');
        expect(value('.qaap-work-hub-automations-frequency')).to.equal('weekly');
        expect(value('.qaap-work-hub-automations-weekday')).to.equal('5');
        expect(value('.qaap-work-hub-automations-time')).to.equal('16:00');
        expect(value('.qaap-work-hub-automations-permission')).to.equal('auto');
        expect(text('.qaap-work-hub-automations-schedule-summary')).to.deep.equal(['Weekly on Fri at 16:00']);
        expect(page.node.querySelector<HTMLElement>('.qaap-work-hub-automations-schedule-zone')!.title).to.equal('Europe/Madrid');

        const time = page.node.querySelector<HTMLSelectElement>('.qaap-work-hub-automations-time')!;
        time.value = '08:30';
        time.dispatchEvent(new (page.node.ownerDocument.defaultView!.Event)('change'));
        expect(text('.qaap-work-hub-automations-schedule-summary')).to.deep.equal(['Weekly on Fri at 08:30']);
        page.node.querySelector<HTMLSelectElement>('.qaap-work-hub-automations-permission')!.value = 'ask';

        page.node.querySelector<HTMLButtonElement>('[data-tab="history"]')!.click();
        expect(text('.qaap-work-hub-automations-history')).to.deep.equal(['Runs appear here once the task is created.']);
        page.node.querySelector<HTMLButtonElement>('[data-tab="configuration"]')!.click();
        expect(value('.qaap-work-hub-automations-time')).to.equal('08:30');

        const prompt = value('.qaap-work-hub-automations-prompt-input');
        submitForm();
        await flush();
        expect(client.created).to.deep.equal([{
            title: 'Release brief',
            prompt,
            cwd: '/workspace/repos/users/me/acme/api',
            enabled: true,
            autoApprove: false,
            trigger: 'cron',
            cronExpression: '30 8 * * 5',
            timezone: 'Europe/Madrid',
            oneShot: false,
        }]);
        expect(text('.qaap-work-hub-automations-title')).to.deep.equal(['Automations']);
        expect(page.headerCrumbs.textContent).to.equal('Automations');
        expect(text('.qaap-work-hub-automations-task .qaap-work-hub-automations-template-title')).to.deep.equal(['Release brief']);
        expect(text('.qaap-work-hub-automations-task-schedule')[0]).to.match(/^Weekly on Fri at 08:30 · Next Fri 08:30$/);
        expect(text('.qaap-work-hub-automations-task-runs')).to.deep.equal(['Ran 0 times']);
        expect(page.node.querySelector('.qaap-work-hub-automations-divider')).to.not.equal(null);
        page.hide();
        expect(page.headerCrumbs.isConnected).to.equal(false);
    });

    it('asks for a name and instructions before saving', async () => {
        page.show();
        await flush();
        page.node.querySelector<HTMLButtonElement>('.qaap-work-hub-automations-card .qaap-work-hub-automations-button')!.click();
        submitForm();
        await flush();
        expect(client.created).to.have.length(0);
        expect(text('.qaap-work-hub-automations-error')).to.deep.equal(['Give the task a name and instructions.']);
    });

    it('shows created tasks as cards; the editor pauses and deletes them, deleting only after confirmation', async () => {
        client.routines = [makeRoutine({ runCount: 3, lastRunAt: 5, lastRunState: 'completed' })];
        page.show();
        await flush();
        expect(text('.qaap-work-hub-automations-created .qaap-work-hub-automations-section-heading')).to.deep.equal(['Created tasks']);
        expect(text('.qaap-work-hub-automations-task-schedule')[0]).to.match(/^Every day at 10:00 · Next \w+ 10:00$/);
        expect(text('.qaap-work-hub-automations-task-runs')).to.deep.equal(['Ran 3 times']);
        page.node.querySelector<HTMLButtonElement>('.qaap-work-hub-automations-task')!.click();
        expect(text('.qaap-work-hub-automations-title')).to.deep.equal(['Edit scheduled task']);
        const action = (icon: string): HTMLButtonElement => page.node.querySelector<HTMLButtonElement>(`.qaap-work-hub-automations-editor-actions .${icon}`)!;

        expect(page.node.querySelector('.qaap-work-hub-automations-editor-actions .codicon-play')).to.equal(null);

        action('codicon-debug-pause').click();
        await flush();
        expect(client.updated).to.deep.equal([{ id: 'r1', body: { enabled: false } }]);
        expect(action('qaap-work-hub-automations-pause').classList.contains('codicon-debug-start')).to.equal(true);

        confirmAnswer = false;
        action('codicon-trash').click();
        await flush();
        expect(client.removed).to.deep.equal([]);
        confirmAnswer = true;
        action('codicon-trash').click();
        await flush();
        expect(client.removed).to.deep.equal(['r1']);
        expect(text('.qaap-work-hub-automations-title')).to.deep.equal(['Automations']);
        expect(text('.qaap-work-hub-automations-empty-text')).to.deep.equal(['No scheduled tasks yet.']);
    });

    it('labels paused, failed and never-run tasks', async () => {
        client.routines = [
            makeRoutine({ id: 'paused', enabled: false, createdAt: 3 }),
            makeRoutine({ id: 'failed', lastRunState: 'failed', lastRunAt: 5, runCount: 1, createdAt: 2 }),
        ];
        page.show();
        await flush();
        expect(text('.qaap-work-hub-automations-task-schedule')[0]).to.equal('Paused · Every day at 10:00');
        expect(text('.qaap-work-hub-automations-task-runs')).to.deep.equal(['Ran 0 times', 'Last run failed']);
    });

    it('filters the created tasks by the state of their last run', async () => {
        client.routines = [
            makeRoutine({ id: 'a', title: 'Never run', createdAt: 4 }),
            makeRoutine({ id: 'b', title: 'Running', lastRunState: 'running', lastRunAt: 9, createdAt: 3 }),
            makeRoutine({ id: 'c', title: 'Done', lastRunState: 'completed', lastRunAt: 8, createdAt: 2 }),
            makeRoutine({ id: 'd', title: 'Broken', lastRunState: 'failed', lastRunAt: 7, createdAt: 1 }),
        ];
        page.show();
        await flush();
        const titles = (): string[] => text('.qaap-work-hub-automations-task .qaap-work-hub-automations-template-title');
        expect(text('.qaap-work-hub-automations-filter')).to.deep.equal(['All', 'In progress', 'Completed', 'Failed']);
        expect(titles()).to.deep.equal(['Never run', 'Running', 'Done', 'Broken']);
        const choose = (filter: string): void => page.node.querySelector<HTMLButtonElement>(`[data-filter="${filter}"]`)!.click();
        choose('running');
        expect(titles()).to.deep.equal(['Running']);
        expect(page.node.querySelector('[data-filter="running"]')!.getAttribute('aria-selected')).to.equal('true');
        choose('completed');
        expect(titles()).to.deep.equal(['Done']);
        choose('failed');
        expect(titles()).to.deep.equal(['Broken']);
        client.routines = client.routines.filter(routine => routine.id !== 'd');
        await page.reload();
        expect(text('.qaap-work-hub-automations-filter-empty')).to.deep.equal(['No tasks match this filter.']);
        choose('all');
        expect(titles()).to.deep.equal(['Never run', 'Running', 'Done']);
    });

    it('picks the harness and model with the composer picker and saves them with the task', async () => {
        const opus = { provider: 'anthropic' as const, vendor: 'anthropic', modelId: 'claude-opus' };
        const gpt = { provider: 'openai' as const, vendor: 'openai', modelId: 'gpt-5' };
        page.dispose();
        page = new QaapWorkHubAutomationsPage({
            resolveHost: () => host,
            listProjects: () => [{ label: 'acme/api', cwd: '/workspace/repos/users/me/acme/api' }],
            currentProjectCwd: () => '/workspace/repos/users/me/acme/api',
            client,
            timezone: () => 'Europe/Madrid',
            listModels: async () => [
                { agentId: 'claude', agentLabel: 'Claude Code', modelLabel: 'Opus', agentModel: opus, tier: 'pro', session: 'signed-in' },
                { agentId: 'codex', agentLabel: 'Codex', modelLabel: 'GPT-5', agentModel: gpt, tier: 'pro', session: 'signed-in' },
            ],
        });
        page.show();
        await flush();
        page.node.querySelector<HTMLButtonElement>('[data-template-id="risk-scan"]')!.click();
        await flush();
        const pill = (): HTMLButtonElement => page.node.querySelector<HTMLButtonElement>('.qaap-work-hub-automations-model')!;
        expect(pill()).to.not.equal(null);
        expect(pill().title).to.equal('Default harness');
        // jsdom has no layout: give the pill a box, or the popover closes as if its anchor had gone.
        pill().getBoundingClientRect = (): DOMRect => ({ top: 600, bottom: 630, left: 700, right: 860, width: 160, height: 30, x: 700, y: 600, toJSON: () => ({}) }) as DOMRect;
        pill().click();
        const panel = document.body.querySelector<HTMLElement>('.qaap-work-hub-automations-picker')!;
        expect(panel.hidden).to.equal(false);
        // The Codex rail, then its model.
        const rail = Array.from(panel.querySelectorAll<HTMLButtonElement>('.qaap-model-picker-rail-item')).find(item => item.title === 'Codex')!;
        rail.click();
        const row = Array.from(panel.querySelectorAll<HTMLElement>('.qaap-model-picker-row')).find(item => item.textContent?.includes('GPT-5'))!;
        row.click();
        expect(panel.isConnected).to.equal(false);
        expect(pill().title).to.equal('Codex · GPT-5');
        expect(page.node.querySelector<HTMLInputElement>('.qaap-work-hub-automations-title-input')!.value).to.equal('Risk scan');
        submitForm();
        await flush();
        expect(client.created[0]).to.include({ agent: 'codex' });
        expect(client.created[0].agentModel).to.deep.equal(gpt);
    });

    it('never shows a retired harness: an old qaiq task edits on the default harness', async () => {
        client.routines = [makeRoutine({ agent: 'qaiq', agentModel: { provider: 'openai', vendor: 'openrouter', modelId: 'x' } })];
        page.dispose();
        page = new QaapWorkHubAutomationsPage({
            resolveHost: () => host,
            listProjects: () => [{ label: 'acme/api', cwd: '/workspace/repos/users/me/acme/api' }],
            currentProjectCwd: () => undefined,
            client,
            listModels: async () => [],
        });
        page.show();
        await flush();
        page.node.querySelector<HTMLButtonElement>('.qaap-work-hub-automations-task')!.click();
        await flush();
        const pill = page.node.querySelector<HTMLButtonElement>('.qaap-work-hub-automations-model')!;
        expect(pill.title).to.equal('Default harness');
        expect(pill.textContent).to.not.contain('qaiq');
    });

    it('keeps a schedule the editor cannot show when only the text changes', async () => {
        client.routines = [makeRoutine({ cronExpression: '*/15 * * * *' })];
        page.show();
        await flush();
        page.node.querySelector<HTMLButtonElement>('.qaap-work-hub-automations-task')!.click();
        expect(text('.qaap-work-hub-automations-title')).to.deep.equal(['Edit scheduled task']);
        const repeat = page.node.querySelector<HTMLSelectElement>('.qaap-work-hub-automations-frequency')!;
        expect(repeat.value).to.equal('custom');
        const name = page.node.querySelector<HTMLInputElement>('.qaap-work-hub-automations-title-input')!;
        name.value = 'Quarter-hour scan';
        submitForm();
        await flush();
        expect(client.updated).to.deep.equal([{
            id: 'r1',
            body: { title: 'Quarter-hour scan', prompt: 'Look for risks.', cwd: '/workspace/repos/users/me/acme/api', autoApprove: true },
        }]);
    });

    it('Escape leaves the editor first, then hides the page', async () => {
        page.show();
        await flush();
        page.node.querySelector<HTMLButtonElement>('[data-template-id="risk-scan"]')!.click();
        page.node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(text('.qaap-work-hub-automations-title')).to.deep.equal(['Automations']);
        page.node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(page.isVisible()).to.equal(false);
        expect(page.node.hidden).to.equal(true);
        expect(host.classList.contains(QAAP_WORK_HUB_AUTOMATIONS_HOST_CLASS)).to.equal(false);
        expect(root.classList.contains(QAAP_WORK_HUB_AUTOMATIONS_ACTIVE_CLASS)).to.equal(false);
        expect(visibility).to.deep.equal([true, false]);
    });

    it('shows a retry when the list cannot load', async () => {
        client.list = async () => { throw new Error('Not signed in'); };
        page.show();
        await flush();
        expect(text('.qaap-work-hub-automations-empty-text')).to.deep.equal(['Scheduled tasks could not be loaded: Not signed in']);
        expect(text('.qaap-work-hub-automations-card .qaap-work-hub-automations-button')).to.deep.equal(['Retry']);
    });

    it('renders a split button group with chevron-down dropdown offering Create from the chat', async () => {
        const prompts: string[] = [];
        client.routines = [makeRoutine({ id: 'r1' })];
        page.dispose();
        page = new QaapWorkHubAutomationsPage({
            resolveHost: () => host,
            listProjects: () => [{ label: 'acme/api', cwd: '/workspace/repos/users/me/acme/api' }],
            currentProjectCwd: () => '/workspace/repos/users/me/acme/api',
            client,
            createFromChat: prompt => { prompts.push(prompt); },
        });
        page.show();
        await flush();

        const group = page.node.querySelector<HTMLElement>('.qaap-work-hub-automations-created-head .qaap-work-hub-automations-button-group')!;
        expect(group).to.not.equal(null);
        const toggle = group.querySelector<HTMLButtonElement>('.qaap-work-hub-automations-button-toggle')!;
        expect(toggle.querySelector('.codicon-chevron-down')).to.not.equal(null);
        const dropdown = group.querySelector<HTMLElement>('.qaap-work-hub-automations-dropdown')!;
        expect(dropdown.hidden).to.equal(true);

        // Open and dismiss with Escape without closing Automations.
        toggle.click();
        expect(dropdown.hidden).to.equal(false);
        expect(toggle.getAttribute('aria-expanded')).to.equal('true');
        const view = page.node.ownerDocument.defaultView!;
        view.dispatchEvent(new view.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(dropdown.hidden).to.equal(true);
        expect(page.isVisible()).to.equal(true);

        // Open and pick "Create from the chat": hides Automations and forwards the prompt.
        toggle.click();
        const item = dropdown.querySelector<HTMLButtonElement>('[data-action="create-from-chat"]')!;
        expect(item.textContent).to.equal('Create from the chat');
        item.click();
        expect(page.isVisible()).to.equal(false);
        expect(prompts).to.deep.equal(['Create a scheduled task for this project: ']);
    });

    it('preserves the stored timezone when editing an existing automation from another timezone', async () => {
        client.routines = [makeRoutine({ id: 'utc-task', cronExpression: '0 9 * * 1-5', timezone: 'UTC' })];
        page.show();
        await flush();
        page.node.querySelector<HTMLButtonElement>('.qaap-work-hub-automations-task')!.click();
        expect(page.node.querySelector<HTMLElement>('.qaap-work-hub-automations-schedule-zone')!.title).to.equal('UTC');
        const name = page.node.querySelector<HTMLInputElement>('.qaap-work-hub-automations-title-input')!;
        name.value = 'Updated title';
        submitForm();
        await flush();
        expect(client.updated).to.deep.equal([{
            id: 'utc-task',
            body: {
                title: 'Updated title',
                prompt: 'Look for risks.',
                cwd: '/workspace/repos/users/me/acme/api',
                autoApprove: true,
                trigger: 'cron',
                cronExpression: '0 9 * * 1-5',
                timezone: 'UTC',
                oneShot: false,
            },
        }]);
    });
});
