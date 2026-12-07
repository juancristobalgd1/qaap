// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { ConfirmDialog } from '@theia/core/lib/browser/dialogs';
import {
    createLucideActivityIcon,
    createLucideFileTextIcon,
    createLucideListIcon,
    createLucideTargetIcon,
} from '@theia/qaap-adapters/lib/browser/qaap-lucide-icons';
import type { QaapWorkHubRoutine } from '@theia/qaap-shared-core/lib/common/qaap-work-hub-routine';
import {
    automationScheduleFromCron,
    automationScheduleToCron,
    automationWeekdayLabel,
    describeAutomationSchedule,
    describeRoutineSchedule,
    formatAutomationTime,
    nextRoutineRunAt,
    QAAP_AUTOMATION_DEFAULT_SCHEDULE,
    qaapAutomationTemplates,
    type QaapAutomationFrequency,
    type QaapAutomationSchedule,
    type QaapAutomationTemplate,
    type QaapAutomationTemplateIcon,
} from '../common/qaap-work-hub-automations';
import { QaapWorkHubAutomationsClient } from './qaap-work-hub-automations-client';
import type { QaapWorkHubSideChatModelOption } from './qaap-work-hub-aux-side-chat-view';
import type { QaapCreateAgentTaskQaiqModel } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import { QaapHarnessModelAvailability } from '@theia/qaap-shared-core/lib/common/qaap-harness-model-availability';
import { isUiHiddenVpsAgent } from '@theia/qaap-shared-core/lib/common/qaap-builtin-agents';
import { populateAgentToolbarButton } from '@theia/qaap-agents-ui/lib/browser/qaap-agent-ui';
import { disposeQaapComposerModelPicker, renderQaapComposerModelPicker, type QaapComposerModelPickerProps } from '@theia/qaap-composer/lib/browser/qaap-composer-model-picker';
import { placePickerAbove } from '@theia/qaap-composer/lib/browser/qaap-composer-picker-placement';
import { QaapComposerModelPickerModel, type QaapPickerModel, type QaapPickerState } from '@theia/qaap-composer/lib/common/qaap-composer-model-picker-model';
import { markStickyComposerPopoverAnchor, wireStickyComposerPopoverDismiss } from '@theia/qaap-transcript/lib/browser/qaap-sticky-composer-popover';

/** A project an automation can run in. */
export interface QaapWorkHubAutomationsProject {
    readonly label: string;
    readonly cwd: string;
}

export interface QaapWorkHubAutomationsPageOptions {
    /** The Work Hub's center column (where the chat shows); the page covers it while open. */
    resolveHost(): HTMLElement | undefined;
    /** The conversation tabs' slot in the Work Hub header: the breadcrumb takes its place while the page is open. */
    resolveHeaderTabsSlot?(): HTMLElement | undefined;
    listProjects(): readonly QaapWorkHubAutomationsProject[];
    currentProjectCwd(): string | undefined;
    onDidChangeVisibility?(visible: boolean): void;
    client?: QaapWorkHubAutomationsClient;
    confirm?(title: string, message: string, ok: string): Promise<boolean>;
    timezone?(): string;
    /** Harnesses and models of the composer's picker; without it the editor has no harness/model pill. */
    listModels?(): Promise<readonly QaapWorkHubSideChatModelOption[]>;
    /** Opens the harness sign-in the composer opens for the same agent. */
    startSignIn?(agentId: string): void;
    /** Closes Automations and opens a new chat prefilled to create a scheduled task with an agent. */
    createFromChat?(initialPrompt: string): void | Promise<void>;
}

/** Fields of the scheduled task editor. */
interface AutomationDraft {
    readonly id?: string;
    readonly title: string;
    readonly prompt: string;
    readonly cwd: string;
    readonly schedule: QaapAutomationSchedule | undefined;
    /** Kept when the routine uses a schedule the editor cannot show (a custom cron or an interval). */
    readonly customSchedule?: Pick<QaapWorkHubRoutine, 'trigger' | 'cronExpression' | 'intervalHours' | 'oneShot'>;
    /** Stored IANA timezone of an existing routine, preserved when editing from another browser timezone. */
    readonly timezone?: string;
    /** Run without permission prompts (the routines default) or ask before changes. */
    readonly autoApprove: boolean;
    /** The stored routine being edited, for its History tab. */
    readonly routine?: QaapWorkHubRoutine;
    /** Harness picked for the task; absent runs on the owner's default harness. */
    readonly agentId?: string;
    /** Model of {@link agentId}; absent runs on the harness default model. */
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
}

/** Filter tabs over the created tasks, by the state of their last run. */
type QaapAutomationsTaskFilter = 'all' | 'running' | 'completed' | 'failed';

export const QAAP_WORK_HUB_AUTOMATIONS_HOST_CLASS = 'theia-mod-has-work-hub-automations';
/** On the Work Hub root while Automations is open: the chat composer steps aside (the tab bar stays). */
export const QAAP_WORK_HUB_AUTOMATIONS_ACTIVE_CLASS = 'theia-mod-work-hub-automations-active';
const CUSTOM_FREQUENCY = 'custom';

/**
 * Automations: recurring agent tasks (Work Hub routines) shown in the Work Hub's center column. It lists the scheduled
 * tasks with their schedule and last run, offers templates, and edits a task in place (name, instructions, project,
 * schedule). Runs go through the routines API, whose backend scheduler starts each one on its project.
 */
export class QaapWorkHubAutomationsPage {

    /** Live pages: either Work Hub panel (main or IDE side chat) may receive "a chat was opened" and must close it. */
    protected static readonly instances = new Set<QaapWorkHubAutomationsPage>();

    /** Hides every open Automations page (a chat, a new task, Settings or Pull requests took the center column). */
    static hideAll(): void {
        for (const page of QaapWorkHubAutomationsPage.instances) {
            page.hide();
        }
    }

    readonly node: HTMLElement;
    /** Breadcrumb shown in the Work Hub header, where the conversation tabs are, while the page is open. */
    readonly headerCrumbs: HTMLElement;
    protected readonly inner: HTMLElement;
    protected readonly client: QaapWorkHubAutomationsClient;
    protected visible = false;
    protected view: 'overview' | 'editor' = 'overview';
    protected loadState: 'loading' | 'ready' | 'error' = 'loading';
    protected loadError = '';
    protected routines: QaapWorkHubRoutine[] = [];
    protected agentConfigured = true;
    protected busyIds = new Set<string>();
    protected draft: AutomationDraft | undefined;
    protected editorError = '';
    protected saving = false;
    protected editorTab: 'configuration' | 'history' = 'configuration';
    protected taskFilter: QaapAutomationsTaskFilter = 'all';
    protected defaultAgent: string | undefined;
    /** Composer picker catalog; `undefined` until the first load settles. */
    protected models: readonly QaapWorkHubSideChatModelOption[] | undefined;
    protected modelsLoad: Promise<void> | undefined;
    protected readEditorDraft: (() => AutomationDraft) | undefined;
    protected readonly pickerPanel: HTMLElement;
    protected readonly pickerHost: HTMLElement;
    protected pickerAnchor: HTMLButtonElement | undefined;
    protected pickerDetach: (() => void) | undefined;
    protected pickerQuery = '';
    protected pickerRail: string | undefined;
    protected createMenuClose: (() => void) | undefined;
    protected loadToken = 0;

    constructor(protected readonly options: QaapWorkHubAutomationsPageOptions) {
        this.client = options.client ?? new QaapWorkHubAutomationsClient();
        this.node = document.createElement('section');
        this.node.className = 'qaap-work-hub-automations';
        this.node.setAttribute('aria-label', nls.localize('qaap/automations/title', 'Automations'));
        this.node.hidden = true;
        this.node.addEventListener('keydown', this.onKeyDown);
        this.inner = document.createElement('div');
        this.inner.className = 'qaap-work-hub-automations-inner';
        this.node.append(this.inner);
        this.headerCrumbs = document.createElement('nav');
        this.headerCrumbs.className = 'qaap-work-hub-automations-header-crumbs';
        this.headerCrumbs.setAttribute('aria-label', nls.localize('qaap/automations/breadcrumb', 'Breadcrumb'));
        // The composer's model picker popover: the same classes (size rules), mounted on document.body while open.
        this.pickerPanel = document.createElement('div');
        this.pickerPanel.className = 'qaap-sticky-composer-sheet-popover qaap-work-hub-automations-picker theia-mod-agent-picker theia-mod-model-picker';
        this.pickerPanel.setAttribute('role', 'dialog');
        this.pickerPanel.hidden = true;
        this.pickerHost = document.createElement('div');
        this.pickerHost.className = 'qaap-composer-model-picker-host';
        this.pickerPanel.append(this.pickerHost);
        QaapWorkHubAutomationsPage.instances.add(this);
    }

    isVisible(): boolean {
        return this.visible;
    }

    show(): void {
        const host = this.options.resolveHost();
        if (!host) {
            return;
        }
        if (this.node.parentElement !== host) {
            this.setHostClasses(false);
            host.append(this.node);
        }
        this.setHostClasses(true);
        const slot = this.options.resolveHeaderTabsSlot?.();
        if (slot && this.headerCrumbs.previousElementSibling !== slot) {
            slot.after(this.headerCrumbs);
        }
        const wasVisible = this.visible;
        this.visible = true;
        this.view = 'overview';
        this.draft = undefined;
        this.node.hidden = false;
        this.render();
        this.node.scrollTop = 0;
        void this.reload();
        if (!wasVisible) {
            this.options.onDidChangeVisibility?.(true);
        }
    }

    hide(): void {
        if (!this.visible) {
            return;
        }
        this.visible = false;
        this.closeCreateMenu();
        this.closePicker();
        this.node.hidden = true;
        this.setHostClasses(false);
        this.headerCrumbs.remove();
        this.view = 'overview';
        this.draft = undefined;
        this.options.onDidChangeVisibility?.(false);
    }

    protected setHostClasses(active: boolean): void {
        const host = this.node.parentElement;
        host?.classList.toggle(QAAP_WORK_HUB_AUTOMATIONS_HOST_CLASS, active);
        host?.closest('.theia-mobile-projects')?.classList.toggle(QAAP_WORK_HUB_AUTOMATIONS_ACTIVE_CLASS, active);
    }

    dispose(): void {
        QaapWorkHubAutomationsPage.instances.delete(this);
        this.hide();
        this.pickerPanel.remove();
        this.node.removeEventListener('keydown', this.onKeyDown);
        this.node.remove();
        this.headerCrumbs.remove();
    }

    /** Reloads the scheduled tasks from the backend and repaints. */
    async reload(): Promise<void> {
        const token = ++this.loadToken;
        if (this.routines.length === 0) {
            this.loadState = 'loading';
            this.renderIfOverview();
        }
        try {
            const response = await this.client.list();
            if (token !== this.loadToken) {
                return;
            }
            this.routines = [...response.routines].sort((a, b) => b.createdAt - a.createdAt);
            this.agentConfigured = response.agentConfigured;
            this.defaultAgent = response.defaultAgent;
            this.loadState = 'ready';
        } catch (error) {
            if (token !== this.loadToken) {
                return;
            }
            this.loadState = 'error';
            this.loadError = error instanceof Error ? error.message : String(error);
        }
        this.renderIfOverview();
    }

    protected readonly onKeyDown = (event: KeyboardEvent): void => {
        if (event.key !== 'Escape' || event.defaultPrevented) {
            return;
        }
        event.stopPropagation();
        if (this.view === 'editor') {
            this.closeEditor();
        } else {
            this.hide();
        }
    };

    protected renderIfOverview(): void {
        if (this.visible && this.view === 'overview') {
            this.render();
        }
    }

    protected render(): void {
        this.closeCreateMenu();
        this.renderHeaderCrumbs();
        this.inner.replaceChildren();
        this.node.classList.toggle('theia-mod-editor', this.view === 'editor');
        if (this.view === 'editor' && this.draft) {
            this.renderEditor(this.draft);
        } else {
            this.renderOverview();
        }
    }

    /** "Automations" on the list; "Automations › New task" (the first part goes back) in the editor. */
    protected renderHeaderCrumbs(): void {
        const automationsLabel = nls.localize('qaap/automations/title', 'Automations');
        this.headerCrumbs.replaceChildren();
        if (this.view !== 'editor' || !this.draft) {
            const current = document.createElement('span');
            current.className = 'qaap-work-hub-automations-crumb-current';
            current.setAttribute('aria-current', 'page');
            current.textContent = automationsLabel;
            this.headerCrumbs.append(current);
            return;
        }
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'qaap-work-hub-automations-crumb-link';
        back.textContent = automationsLabel;
        back.addEventListener('click', () => this.closeEditor());
        const separator = document.createElement('span');
        separator.className = 'qaap-work-hub-automations-crumb-separator codicon codicon-chevron-right';
        separator.setAttribute('aria-hidden', 'true');
        const current = document.createElement('span');
        current.className = 'qaap-work-hub-automations-crumb-current';
        current.setAttribute('aria-current', 'page');
        current.textContent = this.draft.id ? this.draft.title : nls.localize('qaap/automations/crumbNew', 'New task');
        this.headerCrumbs.append(back, separator, current);
    }

    // ------------------------------------------------------------------ overview

    protected renderOverview(): void {
        const header = document.createElement('header');
        header.className = 'qaap-work-hub-automations-header';
        const titles = document.createElement('div');
        titles.className = 'qaap-work-hub-automations-titles';
        const title = document.createElement('h1');
        title.className = 'qaap-work-hub-automations-title';
        title.textContent = nls.localize('qaap/automations/title', 'Automations');
        const subtitle = document.createElement('p');
        subtitle.className = 'qaap-work-hub-automations-subtitle';
        subtitle.textContent = nls.localize(
            'qaap/automations/subtitle',
            'Schedule recurring tasks that an agent runs on its own, on the project you choose.'
        );
        titles.append(title, subtitle);
        header.append(titles);
        this.inner.append(header);

        if (this.loadState === 'ready' && !this.agentConfigured) {
            const notice = document.createElement('div');
            notice.className = 'qaap-work-hub-automations-notice';
            notice.setAttribute('role', 'status');
            notice.textContent = nls.localize(
                'qaap/automations/noAgent',
                'No agent is set up yet. Set one up in Settings > Harness so your scheduled tasks can run.'
            );
            this.inner.append(notice);
        }

        this.inner.append(this.renderTaskList());
        if (this.routines.length > 0) {
            const divider = document.createElement('hr');
            divider.className = 'qaap-work-hub-automations-divider';
            this.inner.append(divider);
        }

        const templatesHeading = document.createElement('h2');
        templatesHeading.className = 'qaap-work-hub-automations-section-heading';
        templatesHeading.textContent = nls.localize('qaap/automations/templates', 'Scheduled task templates');
        const grid = document.createElement('div');
        grid.className = 'qaap-work-hub-automations-templates';
        for (const template of qaapAutomationTemplates()) {
            grid.append(this.createTemplateCard(template));
        }
        this.inner.append(templatesHeading, grid);
    }

    protected renderTaskList(): HTMLElement {
        const card = document.createElement('div');
        card.className = 'qaap-work-hub-automations-card';
        if (this.loadState === 'loading' && this.routines.length === 0) {
            card.classList.add('theia-mod-empty');
            const loading = document.createElement('p');
            loading.className = 'qaap-work-hub-automations-empty-text';
            loading.textContent = nls.localize('qaap/automations/loading', 'Loading scheduled tasks…');
            card.append(loading);
            return card;
        }
        if (this.loadState === 'error' && this.routines.length === 0) {
            card.classList.add('theia-mod-empty');
            const message = document.createElement('p');
            message.className = 'qaap-work-hub-automations-empty-text';
            message.textContent = nls.localize('qaap/automations/loadFailed', 'Scheduled tasks could not be loaded: {0}', this.loadError);
            card.append(message, this.createButton(nls.localizeByDefault('Retry'), 'secondary', () => { void this.reload(); }));
            return card;
        }
        if (this.routines.length === 0) {
            card.classList.add('theia-mod-empty');
            const message = document.createElement('p');
            message.className = 'qaap-work-hub-automations-empty-text';
            message.textContent = nls.localize('qaap/automations/empty', 'No scheduled tasks yet.');
            card.append(message, this.createNewTaskControl(
                nls.localize('qaap/automations/create', 'Create scheduled task'), 'primary',
            ));
            return card;
        }
        const section = document.createElement('section');
        section.className = 'qaap-work-hub-automations-created';
        const head = document.createElement('div');
        head.className = 'qaap-work-hub-automations-created-head';
        const heading = document.createElement('h2');
        heading.className = 'qaap-work-hub-automations-section-heading';
        heading.textContent = nls.localize('qaap/automations/createdTasks', 'Created tasks');
        head.append(heading, this.createNewTaskControl(
            nls.localize('qaap/automations/new', 'New scheduled task'), 'secondary', 'codicon-add',
        ));
        const filters = document.createElement('div');
        filters.className = 'qaap-work-hub-automations-filters';
        filters.setAttribute('role', 'tablist');
        filters.setAttribute('aria-label', nls.localize('qaap/automations/filterLabel', 'Filter tasks'));
        const filterLabels: ReadonlyArray<[QaapAutomationsTaskFilter, string]> = [
            ['all', nls.localize('qaap/automations/filter/all', 'All')],
            ['running', nls.localize('qaap/automations/filter/running', 'In progress')],
            ['completed', nls.localize('qaap/automations/filter/completed', 'Completed')],
            ['failed', nls.localize('qaap/automations/filter/failed', 'Failed')],
        ];
        for (const [id, label] of filterLabels) {
            const tab = document.createElement('button');
            tab.type = 'button';
            tab.className = 'qaap-work-hub-automations-filter';
            tab.setAttribute('role', 'tab');
            tab.dataset.filter = id;
            tab.textContent = label;
            const selected = this.taskFilter === id;
            tab.setAttribute('aria-selected', String(selected));
            tab.classList.toggle('theia-mod-selected', selected);
            tab.addEventListener('click', () => {
                if (this.taskFilter !== id) {
                    this.taskFilter = id;
                    this.render();
                }
            });
            filters.append(tab);
        }
        const visible = this.routines.filter(routine => this.taskFilter === 'all' || routine.lastRunState === this.taskFilter);
        section.append(head, filters);
        if (visible.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'qaap-work-hub-automations-empty-text qaap-work-hub-automations-filter-empty';
            empty.textContent = nls.localize('qaap/automations/filterEmpty', 'No tasks match this filter.');
            section.append(empty);
            return section;
        }
        const grid = document.createElement('div');
        grid.className = 'qaap-work-hub-automations-templates qaap-work-hub-automations-tasks';
        for (const routine of visible) {
            grid.append(this.createTaskCard(routine));
        }
        section.append(grid);
        return section;
    }

    /** A created task: title, instructions, its schedule with the next run, and how often it ran. Opens the editor. */
    protected createTaskCard(routine: QaapWorkHubRoutine): HTMLButtonElement {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'qaap-work-hub-automations-template qaap-work-hub-automations-task';
        card.dataset.routineId = routine.id;
        card.classList.toggle('theia-mod-paused', !routine.enabled);
        card.title = nls.localizeByDefault('Edit');
        const title = document.createElement('span');
        title.className = 'qaap-work-hub-automations-template-title';
        title.textContent = routine.title;
        const description = document.createElement('span');
        description.className = 'qaap-work-hub-automations-template-description';
        description.textContent = routine.prompt;
        const chips = document.createElement('span');
        chips.className = 'qaap-work-hub-automations-task-chips';
        const schedule = document.createElement('span');
        schedule.className = 'qaap-work-hub-automations-chip qaap-work-hub-automations-task-schedule';
        const clock = document.createElement('span');
        clock.className = 'codicon codicon-clock';
        clock.setAttribute('aria-hidden', 'true');
        const scheduleText = document.createElement('span');
        scheduleText.className = 'qaap-work-hub-automations-chip-text';
        scheduleText.textContent = this.scheduleChipLabel(routine);
        schedule.append(clock, scheduleText);
        schedule.classList.toggle('theia-mod-active', routine.enabled);
        schedule.title = scheduleText.textContent;
        const runs = document.createElement('span');
        runs.className = 'qaap-work-hub-automations-chip qaap-work-hub-automations-task-runs';
        const runsText = document.createElement('span');
        runsText.className = 'qaap-work-hub-automations-chip-text';
        runsText.textContent = this.runsChipLabel(routine);
        runs.title = runsText.textContent;
        runs.append(runsText);
        runs.classList.toggle('theia-mod-error', routine.lastRunState === 'failed');
        chips.append(schedule, runs);
        card.append(title, description, chips);
        card.addEventListener('click', () => this.openEditor(this.draftFromRoutine(routine)));
        return card;
    }

    protected scheduleChipLabel(routine: QaapWorkHubRoutine): string {
        const schedule = describeRoutineSchedule(routine);
        if (routine.lastRunState === 'running') {
            return nls.localize('qaap/automations/runningChip', '{0} · Running now', schedule);
        }
        if (!routine.enabled) {
            return nls.localize('qaap/automations/pausedChip', 'Paused · {0}', schedule);
        }
        const next = nextRoutineRunAt(routine);
        if (next === undefined) {
            return schedule;
        }
        const timeZone = routine.timezone || this.timezone();
        let when: string;
        try {
            when = new Intl.DateTimeFormat(nls.locale ?? undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone })
                .format(new Date(next));
        } catch {
            when = new Intl.DateTimeFormat(nls.locale ?? undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
                .format(new Date(next));
        }
        return nls.localize('qaap/automations/nextRun', '{0} · Next {1}', schedule, when);
    }

    protected runsChipLabel(routine: QaapWorkHubRoutine): string {
        if (routine.lastRunState === 'failed') {
            return nls.localize('qaap/automations/lastRunFailedShort', 'Last run failed');
        }
        const count = routine.runCount ?? (routine.lastRunAt ? undefined : 0);
        if (count === undefined) {
            return this.lastRunLabel(routine);
        }
        return count === 1
            ? nls.localize('qaap/automations/ranOnce', 'Ran once')
            : nls.localize('qaap/automations/ranTimes', 'Ran {0} times', String(count));
    }

    protected createTemplateCard(template: QaapAutomationTemplate): HTMLButtonElement {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'qaap-work-hub-automations-template';
        card.dataset.templateId = template.id;
        const head = document.createElement('span');
        head.className = 'qaap-work-hub-automations-template-head';
        const icon = document.createElement('span');
        icon.className = 'qaap-work-hub-automations-template-icon';
        icon.append(this.createTemplateIcon(template.icon));
        const title = document.createElement('span');
        title.className = 'qaap-work-hub-automations-template-title';
        title.textContent = template.title;
        head.append(icon, title);
        const description = document.createElement('span');
        description.className = 'qaap-work-hub-automations-template-description';
        description.textContent = template.prompt;
        const schedule = document.createElement('span');
        schedule.className = 'qaap-work-hub-automations-template-schedule';
        schedule.textContent = describeRoutineSchedule({ trigger: 'cron', cronExpression: automationScheduleToCron(template.schedule), intervalHours: 24 });
        card.append(head, description, schedule);
        card.addEventListener('click', () => this.openEditor({
            ...this.blankDraft(),
            title: template.title,
            prompt: template.prompt,
            schedule: template.schedule,
        }));
        return card;
    }

    protected createTemplateIcon(icon: QaapAutomationTemplateIcon): SVGSVGElement {
        switch (icon) {
            case 'target':
                return createLucideTargetIcon();
            case 'activity':
                return createLucideActivityIcon();
            case 'file-text':
                return createLucideFileTextIcon();
            default:
                return createLucideListIcon();
        }
    }

    protected projectLabel(cwd: string): string {
        const project = this.options.listProjects().find(entry => normalizeCwd(entry.cwd) === normalizeCwd(cwd));
        if (project) {
            return project.label;
        }
        const segments = cwd.replace(/[\\/]+$/, '').split(/[\\/]/);
        return segments[segments.length - 1] ?? cwd;
    }

    protected lastRunLabel(routine: QaapWorkHubRoutine): string {
        if (routine.lastRunState === 'running') {
            return nls.localize('qaap/automations/running', 'Running now');
        }
        if (!routine.enabled) {
            return nls.localize('qaap/automations/paused', 'Paused');
        }
        if (!routine.lastRunAt) {
            return nls.localize('qaap/automations/neverRun', 'Not run yet');
        }
        const when = new Date(routine.lastRunAt).toLocaleString(nls.locale ?? undefined, { dateStyle: 'medium', timeStyle: 'short' });
        return routine.lastRunState === 'failed'
            ? nls.localize('qaap/automations/lastRunFailed', 'Last run failed {0}', when)
            : nls.localize('qaap/automations/lastRun', 'Last run {0}', when);
    }

    protected async setRoutineEnabled(routine: QaapWorkHubRoutine, enabled: boolean): Promise<void> {
        await this.withBusy(routine.id, async () => {
            const updated = await this.client.update(routine.id, { enabled });
            this.replaceRoutine(updated);
        });
    }

    protected async deleteRoutine(routine: QaapWorkHubRoutine): Promise<void> {
        const confirmed = await this.confirm(
            nls.localize('qaap/automations/deleteTitle', 'Delete scheduled task'),
            nls.localize('qaap/automations/deleteMessage', '"{0}" will stop running. This cannot be undone.', routine.title),
            nls.localizeByDefault('Delete'),
        );
        if (!confirmed) {
            return;
        }
        await this.withBusy(routine.id, async () => {
            await this.client.remove(routine.id);
            this.routines = this.routines.filter(entry => entry.id !== routine.id);
            if (this.draft?.id === routine.id) {
                this.view = 'overview';
                this.draft = undefined;
            }
        });
    }

    protected async withBusy(id: string, action: () => Promise<void>): Promise<void> {
        this.busyIds.add(id);
        this.editorError = '';
        this.renderIfVisible();
        try {
            await action();
        } catch (error) {
            this.editorError = error instanceof Error ? error.message : String(error);
        } finally {
            this.busyIds.delete(id);
        }
        this.renderIfVisible();
    }

    protected renderIfVisible(): void {
        if (this.visible) {
            this.render();
        }
    }

    protected replaceRoutine(updated: QaapWorkHubRoutine): void {
        this.routines = this.routines.map(entry => entry.id === updated.id ? updated : entry);
    }

    protected async confirm(title: string, message: string, ok: string): Promise<boolean> {
        if (this.options.confirm) {
            return this.options.confirm(title, message, ok);
        }
        return !!await new ConfirmDialog({ title, msg: message, ok }).open();
    }

    // ------------------------------------------------------------------ editor

    protected blankDraft(): AutomationDraft {
        const projects = this.options.listProjects();
        const current = this.options.currentProjectCwd();
        const cwd = projects.find(project => normalizeCwd(project.cwd) === normalizeCwd(current ?? ''))?.cwd ?? projects[0]?.cwd ?? '';
        return { title: '', prompt: '', cwd, schedule: QAAP_AUTOMATION_DEFAULT_SCHEDULE, autoApprove: true };
    }

    protected draftFromRoutine(routine: QaapWorkHubRoutine): AutomationDraft {
        const schedule = routine.trigger === 'cron' && !routine.oneShot ? automationScheduleFromCron(routine.cronExpression) : undefined;
        return {
            id: routine.id,
            title: routine.title,
            prompt: routine.prompt,
            cwd: routine.cwd,
            schedule,
            customSchedule: schedule ? undefined : routine,
            timezone: routine.timezone,
            autoApprove: routine.autoApprove !== false,
            routine,
            // A retired harness (e.g. an old `qaiq` pick) runs on the default one: the editor shows that, not the retired id.
            agentId: isUiHiddenVpsAgent(routine.agent) ? undefined : routine.agent,
            agentModel: isUiHiddenVpsAgent(routine.agent) ? undefined : routine.agentModel,
        };
    }

    protected openEditor(draft: AutomationDraft): void {
        this.ensureModelsLoaded();
        this.draft = draft;
        this.editorTab = 'configuration';
        this.editorError = '';
        this.saving = false;
        this.view = 'editor';
        this.render();
        this.node.scrollTop = 0;
        this.inner.querySelector<HTMLInputElement>('.qaap-work-hub-automations-title-input')?.focus();
    }

    protected closeEditor(): void {
        this.closePicker();
        this.view = 'overview';
        this.draft = undefined;
        this.render();
    }

    protected renderEditor(draft: AutomationDraft): void {
        const form = document.createElement('form');
        form.className = 'qaap-work-hub-automations-form';
        form.noValidate = true;

        const header = document.createElement('header');
        header.className = 'qaap-work-hub-automations-editor-header';
        const title = document.createElement('h1');
        title.className = 'qaap-work-hub-automations-title';
        title.textContent = draft.id
            ? nls.localize('qaap/automations/editTitle', 'Edit scheduled task')
            : nls.localize('qaap/automations/newTitle', 'New scheduled task');
        const subtitle = document.createElement('p');
        subtitle.className = 'qaap-work-hub-automations-subtitle';
        subtitle.textContent = nls.localize('qaap/automations/editorSubtitle', 'Set when this task runs, what it does and how it works.');
        header.append(title, subtitle);

        const toolbar = document.createElement('div');
        toolbar.className = 'qaap-work-hub-automations-editor-toolbar';
        const tabs = document.createElement('div');
        tabs.className = 'qaap-work-hub-automations-tabs';
        tabs.setAttribute('role', 'tablist');
        const tabButton = (id: 'configuration' | 'history', label: string): HTMLButtonElement => {
            const tab = document.createElement('button');
            tab.type = 'button';
            tab.className = 'qaap-work-hub-automations-tab';
            tab.setAttribute('role', 'tab');
            tab.dataset.tab = id;
            tab.textContent = label;
            const selected = this.editorTab === id;
            tab.setAttribute('aria-selected', String(selected));
            tab.classList.toggle('theia-mod-selected', selected);
            tab.addEventListener('click', () => {
                if (this.editorTab !== id) {
                    this.draft = readDraft();
                    this.editorTab = id;
                    this.render();
                }
            });
            return tab;
        };
        tabs.append(
            tabButton('configuration', nls.localize('qaap/automations/tabConfiguration', 'Configuration')),
            tabButton('history', nls.localize('qaap/automations/tabHistory', 'History')),
        );
        const submit = this.createButton(
            draft.id ? nls.localize('qaap/automations/saveChanges', 'Save changes') : nls.localize('qaap/automations/createSubmit', 'Create scheduled task'),
            'primary',
        );
        submit.type = 'submit';
        submit.disabled = this.saving;
        const actions = document.createElement('div');
        actions.className = 'qaap-work-hub-automations-editor-actions';
        const stored = draft.id ? this.routines.find(entry => entry.id === draft.id) : undefined;
        if (stored) {
            const busy = this.busyIds.has(stored.id);
            const pause = this.createIconButton(
                stored.enabled ? 'codicon-debug-pause' : 'codicon-debug-start',
                stored.enabled ? nls.localize('qaap/automations/pauseTask', 'Pause') : nls.localize('qaap/automations/resumeTask', 'Resume'),
                () => {
                    this.draft = readDraft();
                    void this.setRoutineEnabled(stored, !stored.enabled);
                },
            );
            pause.classList.add('qaap-work-hub-automations-pause');
            pause.disabled = busy;
            const remove = this.createIconButton('codicon-trash', nls.localizeByDefault('Delete'), () => {
                this.draft = readDraft();
                void this.deleteRoutine(stored);
            });
            remove.disabled = busy;
            actions.append(pause, remove);
        }
        actions.append(submit);
        toolbar.append(tabs, actions);

        const error = document.createElement('p');
        error.className = 'qaap-work-hub-automations-error';
        error.setAttribute('role', 'alert');
        error.textContent = this.editorError;
        error.hidden = !this.editorError;

        // ---- configuration
        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.className = 'qaap-work-hub-automations-field-input qaap-work-hub-automations-title-input';
        nameInput.value = draft.title;
        nameInput.placeholder = nls.localize('qaap/automations/namePlaceholder', 'Morning dev brief');
        nameInput.maxLength = 120;

        const schedule = draft.schedule ?? QAAP_AUTOMATION_DEFAULT_SCHEDULE;
        const frequencySelect = this.createPillSelect('qaap-work-hub-automations-frequency', nls.localize('qaap/automations/repeat', 'Repeat'));
        const frequencies: ReadonlyArray<[QaapAutomationFrequency, string]> = [
            ['daily', nls.localize('qaap/automations/frequency/daily', 'Every day')],
            ['weekdays', nls.localize('qaap/automations/frequency/weekdays', 'Every weekday')],
            ['weekly', nls.localize('qaap/automations/frequency/weekly', 'Every week')],
            ['hourly', nls.localize('qaap/automations/frequency/hourly', 'Every hour')],
        ];
        for (const [value, label] of frequencies) {
            frequencySelect.append(new Option(label, value, false, draft.schedule?.frequency === value));
        }
        if (!draft.schedule && draft.customSchedule) {
            frequencySelect.append(new Option(describeRoutineSchedule(draft.customSchedule), CUSTOM_FREQUENCY, true, true));
        }
        const weekdaySelect = this.createPillSelect('qaap-work-hub-automations-weekday', nls.localize('qaap/automations/day', 'Day'));
        for (const weekday of [1, 2, 3, 4, 5, 6, 0]) {
            weekdaySelect.append(new Option(automationWeekdayLabel(weekday, 'long'), String(weekday), false, schedule.weekday === weekday));
        }
        const timeSelect = this.createPillSelect('qaap-work-hub-automations-time', nls.localize('qaap/automations/time', 'Time'));
        const currentTime = formatAutomationTime(schedule.hour, schedule.minute);
        const times = new Set<string>([currentTime]);
        for (let minutes = 0; minutes < 24 * 60; minutes += 30) {
            times.add(formatAutomationTime(Math.floor(minutes / 60), minutes % 60));
        }
        for (const time of [...times].sort()) {
            timeSelect.append(new Option(time, time, false, time === currentTime));
        }
        const onWord = document.createElement('span');
        onWord.className = 'qaap-work-hub-automations-schedule-word';
        onWord.textContent = nls.localize('qaap/automations/scheduleOn', 'on');
        const atWord = document.createElement('span');
        atWord.className = 'qaap-work-hub-automations-schedule-word';
        atWord.textContent = nls.localize('qaap/automations/scheduleAt', 'at');
        const zone = document.createElement('span');
        zone.className = 'qaap-work-hub-automations-schedule-zone';
        const effectiveTimezone = draft.timezone || this.timezone();
        zone.textContent = timezoneOffsetLabel(effectiveTimezone);
        zone.title = effectiveTimezone;
        const summary = document.createElement('span');
        summary.className = 'qaap-work-hub-automations-schedule-summary';

        const readSchedule = (): QaapAutomationSchedule | undefined => {
            if (frequencySelect.value === CUSTOM_FREQUENCY) {
                return undefined;
            }
            const [hour, minute] = timeSelect.value.split(':').map(part => Number(part));
            return {
                frequency: frequencySelect.value as QaapAutomationFrequency,
                hour: Number.isFinite(hour) ? hour : schedule.hour,
                minute: Number.isFinite(minute) ? minute : schedule.minute,
                weekday: Number(weekdaySelect.value),
            };
        };
        const syncSchedule = (): void => {
            const frequency = frequencySelect.value;
            onWord.hidden = weekdaySelect.hidden = frequency !== 'weekly';
            atWord.hidden = timeSelect.hidden = zone.hidden = frequency === 'hourly' || frequency === CUSTOM_FREQUENCY;
            const next = readSchedule();
            summary.textContent = next ? describeAutomationSchedule(next) : '';
        };
        for (const select of [frequencySelect, weekdaySelect, timeSelect]) {
            select.addEventListener('change', syncSchedule);
        }
        syncSchedule();
        const scheduleRow = document.createElement('div');
        scheduleRow.className = 'qaap-work-hub-automations-schedule';
        scheduleRow.append(frequencySelect, onWord, weekdaySelect, atWord, timeSelect, zone, summary);

        const promptInput = document.createElement('textarea');
        promptInput.className = 'qaap-work-hub-automations-prompt-input';
        promptInput.value = draft.prompt;
        promptInput.rows = 5;
        promptInput.placeholder = nls.localize('qaap/automations/promptPlaceholder', 'What should the agent do on each run?');
        promptInput.setAttribute('aria-label', nls.localize('qaap/automations/instructions', 'Instructions'));

        const projects = this.projectsWith(draft.cwd);
        const projectSelect = this.createPillSelect('qaap-work-hub-automations-project', nls.localize('qaap/automations/project', 'Project'));
        for (const project of projects) {
            projectSelect.append(new Option(project.label, project.cwd, false, normalizeCwd(project.cwd) === normalizeCwd(draft.cwd)));
        }
        if (projects.length === 0) {
            projectSelect.append(new Option(nls.localize('qaap/automations/noProjects', 'Add a repository first'), '', true, true));
        }
        projectSelect.disabled = projects.length === 0;
        const permissionSelect = this.createPillSelect('qaap-work-hub-automations-permission', nls.localize('qaap/automations/permissions', 'Permissions'));
        permissionSelect.append(
            new Option(nls.localize('qaap/automations/permission/auto', 'Make changes without asking'), 'auto', false, draft.autoApprove),
            new Option(nls.localize('qaap/automations/permission/ask', 'Ask before changes'), 'ask', false, !draft.autoApprove),
        );
        const composerBar = document.createElement('div');
        composerBar.className = 'qaap-work-hub-automations-prompt-bar';
        composerBar.append(
            this.withPillIcon(projectSelect, 'codicon-folder'),
            this.withPillIcon(permissionSelect, 'codicon-shield'),
        );
        if (this.options.listModels) {
            const modelButton = document.createElement('button');
            modelButton.type = 'button';
            modelButton.className = 'theia-mobile-projects-sticky-composer-agent qaap-work-hub-automations-model';
            modelButton.setAttribute('aria-haspopup', 'dialog');
            modelButton.addEventListener('click', () => this.togglePicker(modelButton));
            this.renderModelButton(modelButton, draft);
            composerBar.append(modelButton);
        }
        const promptBox = document.createElement('div');
        promptBox.className = 'qaap-work-hub-automations-prompt';
        promptBox.append(promptInput, composerBar);

        const readDraft = (): AutomationDraft => ({
            ...draft,
            title: nameInput.value,
            prompt: promptInput.value,
            cwd: projectSelect.value,
            schedule: readSchedule(),
            autoApprove: permissionSelect.value !== 'ask',
        });

        this.readEditorDraft = readDraft;
        const configuration = document.createElement('div');
        configuration.className = 'qaap-work-hub-automations-configuration';
        configuration.hidden = this.editorTab !== 'configuration';
        configuration.append(
            this.createSection(nls.localize('qaap/automations/taskTitle', 'Task title'), nameInput),
            this.createSection(nls.localize('qaap/automations/schedule', 'Schedule'), scheduleRow),
            this.createSection(nls.localize('qaap/automations/instructions', 'Instructions'), promptBox),
        );

        form.append(header, toolbar, error, configuration);
        if (this.editorTab === 'history') {
            form.append(this.renderHistory(draft));
        }
        form.addEventListener('submit', event => {
            event.preventDefault();
            void this.saveDraft(readDraft());
        });
        this.inner.append(form);
    }

    protected renderHistory(draft: AutomationDraft): HTMLElement {
        const history = document.createElement('div');
        history.className = 'qaap-work-hub-automations-history';
        const routine = draft.routine ? this.routines.find(entry => entry.id === draft.routine?.id) ?? draft.routine : undefined;
        const message = document.createElement('p');
        message.className = 'qaap-work-hub-automations-empty-text';
        if (!routine?.lastRunAt) {
            message.textContent = draft.id
                ? nls.localize('qaap/automations/historyEmpty', 'This task has not run yet.')
                : nls.localize('qaap/automations/historyNew', 'Runs appear here once the task is created.');
            history.append(message);
            return history;
        }
        message.textContent = this.lastRunLabel(routine);
        history.append(message);
        return history;
    }

    protected createSection(label: string, control: HTMLElement): HTMLElement {
        const section = document.createElement('div');
        section.className = 'qaap-work-hub-automations-section';
        const caption = document.createElement('span');
        caption.className = 'qaap-work-hub-automations-section-label';
        caption.textContent = label;
        section.append(caption, control);
        return section;
    }

    protected createPillSelect(className: string, label: string): HTMLSelectElement {
        const select = document.createElement('select');
        select.className = `qaap-work-hub-automations-pill-select ${className}`;
        select.setAttribute('aria-label', label);
        select.title = label;
        return select;
    }

    protected withPillIcon(select: HTMLSelectElement, iconClass: string): HTMLElement {
        const wrapper = document.createElement('span');
        wrapper.className = 'qaap-work-hub-automations-pill-with-icon';
        const icon = document.createElement('span');
        icon.className = `codicon ${iconClass}`;
        icon.setAttribute('aria-hidden', 'true');
        wrapper.append(icon, select);
        return wrapper;
    }

    protected projectsWith(cwd: string): QaapWorkHubAutomationsProject[] {
        const projects = [...this.options.listProjects()];
        if (cwd && !projects.some(project => normalizeCwd(project.cwd) === normalizeCwd(cwd))) {
            projects.push({ label: this.projectLabel(cwd), cwd });
        }
        return projects;
    }

    protected async saveDraft(draft: AutomationDraft): Promise<void> {
        const title = draft.title.trim();
        const prompt = draft.prompt.trim();
        if (!title || !prompt || !draft.cwd) {
            this.draft = draft;
            this.editorError = !draft.cwd
                ? nls.localize('qaap/automations/needsProject', 'Choose the project the task runs on.')
                : nls.localize('qaap/automations/needsFields', 'Give the task a name and instructions.');
            this.render();
            return;
        }
        const scheduleFields = draft.schedule
            ? { trigger: 'cron' as const, cronExpression: automationScheduleToCron(draft.schedule), timezone: draft.timezone || this.timezone(), oneShot: false }
            : {};
        this.saving = true;
        this.draft = draft;
        this.editorError = '';
        this.render();
        try {
            if (draft.id) {
                this.replaceRoutine(await this.client.update(draft.id, {
                    title, prompt, cwd: draft.cwd, autoApprove: draft.autoApprove, ...scheduleFields,
                    ...(draft.agentId ? { agent: draft.agentId, agentModel: draft.agentModel ?? null } : {}),
                }));
            } else {
                const created = await this.client.create({
                    title, prompt, cwd: draft.cwd, enabled: true, autoApprove: draft.autoApprove, ...scheduleFields,
                    ...(draft.agentId ? { agent: draft.agentId, ...(draft.agentModel ? { agentModel: draft.agentModel } : {}) } : {}),
                });
                this.routines = [created, ...this.routines];
            }
            this.loadState = 'ready';
            this.saving = false;
            this.closeEditor();
        } catch (error) {
            this.saving = false;
            this.editorError = error instanceof Error ? error.message : String(error);
            if (this.view === 'editor') {
                this.render();
            }
        }
    }

    protected timezone(): string {
        if (this.options.timezone) {
            return this.options.timezone();
        }
        try {
            return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
        } catch {
            return 'UTC';
        }
    }

    // ------------------------------------------------------------------ harness and model

    protected ensureModelsLoaded(): void {
        if (this.modelsLoad || !this.options.listModels) {
            return;
        }
        this.modelsLoad = this.options.listModels()
            .then(models => { this.models = models; })
            .catch(() => { this.models = []; })
            .then(() => {
                this.refreshModelButton();
                this.renderPicker();
            });
    }

    /** Harness and model the task runs on: the picked ones, else the owner's default harness. */
    protected draftSelection(draft: AutomationDraft): { agentId: string; agentModel?: QaapCreateAgentTaskQaiqModel; label: string } {
        const picked = draft.agentId && !isUiHiddenVpsAgent(draft.agentId) ? draft.agentId : undefined;
        const fallback = this.defaultAgent && !isUiHiddenVpsAgent(this.defaultAgent) ? this.defaultAgent : undefined;
        const agentId = picked ?? fallback ?? '';
        const option = draft.agentModel
            ? this.models?.find(candidate => candidate.agentId === agentId && candidate.agentModel?.modelId === draft.agentModel?.modelId)
            : undefined;
        return { agentId, agentModel: draft.agentModel, label: option?.modelLabel ?? draft.agentModel?.modelId ?? '' };
    }

    protected agentLabel(agentId: string): string {
        return this.models?.find(option => option.agentId === agentId)?.agentLabel ?? agentId;
    }

    protected renderModelButton(button: HTMLButtonElement, draft: AutomationDraft): void {
        const selection = this.draftSelection(draft);
        const harness = selection.agentId
            ? this.agentLabel(selection.agentId)
            : nls.localize('qaap/automations/defaultHarness', 'Default harness');
        populateAgentToolbarButton(button, {
            agentId: selection.agentId,
            label: harness,
            agentModel: selection.agentModel ? { ...selection.agentModel, label: selection.label } : undefined,
        });
        const title = selection.label ? `${harness} · ${selection.label}` : harness;
        button.title = title;
        button.setAttribute('aria-label', nls.localize('qaap/automations/harnessAndModel', 'Harness and model: {0}', title));
        button.setAttribute('aria-expanded', String(!this.pickerPanel.hidden));
    }

    protected refreshModelButton(): void {
        const button = this.inner.querySelector<HTMLButtonElement>('.qaap-work-hub-automations-model');
        if (button && this.draft) {
            this.renderModelButton(button, this.readEditorDraft?.() ?? this.draft);
        }
    }

    protected togglePicker(anchor: HTMLButtonElement): void {
        if (!this.pickerPanel.hidden) {
            this.closePicker();
            return;
        }
        this.ensureModelsLoaded();
        this.pickerAnchor = anchor;
        this.pickerPanel.hidden = false;
        const doc = this.node.ownerDocument;
        doc.body.append(this.pickerPanel);
        markStickyComposerPopoverAnchor(anchor, true);
        const dismiss = wireStickyComposerPopoverDismiss(this.pickerPanel, anchor, () => this.closePicker(), 'start');
        const win = doc.defaultView;
        const onResize = (): void => this.placePicker();
        const onEscape = (event: KeyboardEvent): void => {
            if (event.key === 'Escape' && !this.pickerPanel.hidden) {
                event.preventDefault();
                event.stopPropagation();
                this.closePicker();
            }
        };
        win?.addEventListener('resize', onResize);
        // Capture on the window: the page's own Escape (leave the editor) must not run while the picker is open.
        win?.addEventListener('keydown', onEscape, true);
        this.pickerDetach = (): void => {
            dismiss();
            win?.removeEventListener('resize', onResize);
            win?.removeEventListener('keydown', onEscape, true);
        };
        this.renderPicker();
        anchor.setAttribute('aria-expanded', 'true');
    }

    protected closePicker(): void {
        if (this.pickerPanel.hidden) {
            return;
        }
        this.pickerDetach?.();
        this.pickerDetach = undefined;
        disposeQaapComposerModelPicker(this.pickerHost);
        this.pickerHost.replaceChildren();
        this.pickerPanel.hidden = true;
        this.pickerPanel.remove();
        if (this.pickerAnchor) {
            markStickyComposerPopoverAnchor(this.pickerAnchor, false);
            this.pickerAnchor.setAttribute('aria-expanded', 'false');
        }
        this.pickerAnchor = undefined;
        this.pickerQuery = '';
        this.pickerRail = undefined;
    }

    protected renderPicker(): void {
        if (this.pickerPanel.hidden) {
            return;
        }
        renderQaapComposerModelPicker(this.pickerHost, this.pickerProps());
        this.placePicker();
    }

    protected placePicker(): void {
        if (!this.pickerPanel.hidden && this.pickerPanel.isConnected && this.pickerAnchor) {
            placePickerAbove(this.pickerPanel, this.pickerAnchor);
        }
    }

    protected pickerProps(): QaapComposerModelPickerProps {
        const models = this.models ?? [];
        const harnesses = new Map<string, string>();
        for (const option of models) {
            harnesses.set(option.agentId, option.agentLabel);
        }
        const draft = this.readEditorDraft?.() ?? this.draft;
        const selection = draft ? this.draftSelection(draft) : { agentId: this.defaultAgent ?? '', agentModel: undefined, label: '' };
        const state: QaapPickerState = {
            harnesses: Array.from(harnesses, ([id, label]) => ({ id, label })),
            models: models.map(option => this.toPickerModel(option)),
            favorites: QaapComposerModelPickerModel.readFavorites(this.storage()),
            railSelection: this.pickerRail ?? (selection.agentId || models[0]?.agentId || 'favorites'),
            query: this.pickerQuery,
            currentAgentId: selection.agentId,
            currentModelId: selection.agentModel?.modelId,
            loading: this.models === undefined,
        };
        return {
            state,
            effort: {},
            // The task's access is the Permissions pill next to this one: the picker omits its access block.
            onSelectModel: (agentId, modelId) => this.chooseModel(agentId, modelId),
            onSignIn: agentId => this.options.startSignIn?.(agentId),
            onSelectEffort: () => undefined,
            onSelectApproval: () => undefined,
            onToggleFavorite: key => {
                const storage = this.storage();
                QaapComposerModelPickerModel.writeFavorites(storage,
                    QaapComposerModelPickerModel.toggleFavorite(QaapComposerModelPickerModel.readFavorites(storage), key));
                this.renderPicker();
            },
            onQuery: query => { this.pickerQuery = query; this.renderPicker(); },
            onRail: rail => { this.pickerRail = rail; this.renderPicker(); },
            onClose: () => this.closePicker(),
        };
    }

    protected toPickerModel(option: QaapWorkHubSideChatModelOption): QaapPickerModel {
        const availability = QaapHarnessModelAvailability.availability({ harnessEnabled: true, session: option.session, tier: option.tier });
        return {
            agentId: option.agentId,
            modelId: option.agentModel?.modelId ?? option.modelLabel,
            label: option.modelLabel,
            available: availability.selectable,
            unavailableReason: availability.selectable ? undefined : availability.reason,
            tier: option.tier,
            signInRequired: availability.reason === 'sign-in-required',
        };
    }

    protected chooseModel(agentId: string, modelId: string): void {
        const option = (this.models ?? []).find(candidate => candidate.agentId === agentId
            && (candidate.agentModel?.modelId ?? candidate.modelLabel) === modelId);
        if (!option || !this.draft) {
            return;
        }
        const current = this.readEditorDraft?.() ?? this.draft;
        this.draft = { ...current, agentId: option.agentId, agentModel: option.agentModel };
        this.closePicker();
        this.render();
    }

    protected storage(): Storage | undefined {
        try {
            return this.node.ownerDocument.defaultView?.localStorage;
        } catch {
            return undefined;
        }
    }

    // ------------------------------------------------------------------ helpers

    /**
     * Button (or split button group with chevron-down dropdown when {@link QaapWorkHubAutomationsPageOptions.createFromChat}
     * is provided) for creating a scheduled task either in the editor or from chat.
     */
    protected createNewTaskControl(label: string, kind: 'primary' | 'secondary', iconClass?: string): HTMLElement {
        const primary = this.createButton(label, kind, () => this.openEditor(this.blankDraft()), iconClass);
        const createFromChat = this.options.createFromChat;
        if (!createFromChat) {
            return primary;
        }
        const group = document.createElement('div');
        group.className = `qaap-work-hub-automations-button-group theia-mod-${kind}`;

        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = `qaap-work-hub-automations-button-toggle theia-mod-${kind}`;
        const moreLabel = nls.localize('qaap/automations/moreCreateOptions', 'More options');
        toggle.title = moreLabel;
        toggle.setAttribute('aria-label', moreLabel);
        toggle.setAttribute('aria-haspopup', 'menu');
        toggle.setAttribute('aria-expanded', 'false');
        const chevron = document.createElement('span');
        chevron.className = 'codicon codicon-chevron-down';
        chevron.setAttribute('aria-hidden', 'true');
        toggle.append(chevron);

        const dropdown = document.createElement('div');
        dropdown.className = 'qaap-work-hub-automations-dropdown';
        dropdown.setAttribute('role', 'menu');
        dropdown.hidden = true;

        const fromChatItem = document.createElement('button');
        fromChatItem.type = 'button';
        fromChatItem.className = 'qaap-work-hub-automations-dropdown-item';
        fromChatItem.setAttribute('role', 'menuitem');
        fromChatItem.dataset.action = 'create-from-chat';
        const chatIcon = document.createElement('span');
        chatIcon.className = 'codicon codicon-comment-discussion';
        chatIcon.setAttribute('aria-hidden', 'true');
        fromChatItem.append(
            chatIcon,
            document.createTextNode(nls.localize('qaap/automations/createFromChat', 'Create from the chat')),
        );
        dropdown.append(fromChatItem);

        const doc = this.node.ownerDocument;
        const win = doc.defaultView;
        const close = (): void => {
            if (dropdown.hidden) {
                return;
            }
            dropdown.hidden = true;
            toggle.classList.remove('theia-mod-open');
            toggle.setAttribute('aria-expanded', 'false');
            doc.removeEventListener('pointerdown', onDocumentPointerDown, true);
            win?.removeEventListener('keydown', onEscape, true);
            if (this.createMenuClose === close) {
                this.createMenuClose = undefined;
            }
        };
        const onDocumentPointerDown = (event: Event): void => {
            const target = event.target;
            if (target instanceof Node && group.contains(target)) {
                return;
            }
            close();
        };
        const onEscape = (event: KeyboardEvent): void => {
            if (event.key === 'Escape' && !dropdown.hidden) {
                event.preventDefault();
                event.stopPropagation();
                close();
                toggle.focus();
            }
        };
        toggle.addEventListener('click', () => {
            if (!dropdown.hidden) {
                close();
                return;
            }
            this.closeCreateMenu();
            dropdown.hidden = false;
            toggle.classList.add('theia-mod-open');
            toggle.setAttribute('aria-expanded', 'true');
            doc.addEventListener('pointerdown', onDocumentPointerDown, true);
            win?.addEventListener('keydown', onEscape, true);
            this.createMenuClose = close;
        });
        fromChatItem.addEventListener('click', () => {
            close();
            const prompt = nls.localize(
                'qaap/automations/createFromChatPrompt',
                'Create a scheduled task for this project: ',
            );
            this.hide();
            void createFromChat(prompt);
        });

        group.append(primary, toggle, dropdown);
        return group;
    }

    protected closeCreateMenu(): void {
        this.createMenuClose?.();
        this.createMenuClose = undefined;
    }

    protected createButton(label: string, kind: 'primary' | 'secondary', onClick?: () => void, iconClass?: string): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `qaap-work-hub-automations-button theia-mod-${kind}`;
        if (iconClass) {
            const icon = document.createElement('span');
            icon.className = `codicon ${iconClass}`;
            icon.setAttribute('aria-hidden', 'true');
            button.append(icon);
        }
        button.append(document.createTextNode(label));
        if (onClick) {
            button.addEventListener('click', onClick);
        }
        return button;
    }

    protected createIconButton(iconClass: string, label: string, onClick: () => void): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `qaap-work-hub-automations-icon-button codicon ${iconClass}`;
        button.title = label;
        button.setAttribute('aria-label', label);
        button.addEventListener('click', onClick);
        return button;
    }
}

/** `GMT+1`-style offset of a time zone right now, or the zone name when the runtime cannot format it. */
function timezoneOffsetLabel(timeZone: string): string {
    try {
        const part = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortOffset' })
            .formatToParts(new Date())
            .find(entry => entry.type === 'timeZoneName');
        return part?.value || timeZone;
    } catch {
        return timeZone;
    }
}

function normalizeCwd(cwd: string): string {
    return cwd.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}
