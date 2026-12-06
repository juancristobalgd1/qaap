// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { nextCronFireAt, normalizeRoutineCronExpression } from '@theia/qaap-shared-core/lib/common/qaap-work-hub-cron';
import { normalizeRoutineIntervalHours, type QaapWorkHubRoutine } from '@theia/qaap-shared-core/lib/common/qaap-work-hub-routine';

/** How often an automation runs, as the editor offers it. Each one maps to a five-field cron expression. */
export type QaapAutomationFrequency = 'hourly' | 'daily' | 'weekdays' | 'weekly';

/** A schedule the Automations editor can show and edit: a frequency, a time of day and, for weekly runs, a weekday. */
export interface QaapAutomationSchedule {
    readonly frequency: QaapAutomationFrequency;
    /** Hour of the day, 0–23 (ignored for hourly runs). */
    readonly hour: number;
    /** Minute of the hour, 0–59. */
    readonly minute: number;
    /** Day of the week for weekly runs, 0 (Sunday) – 6 (Saturday). */
    readonly weekday: number;
}

export const QAAP_AUTOMATION_DEFAULT_SCHEDULE: QaapAutomationSchedule = { frequency: 'weekdays', hour: 9, minute: 0, weekday: 1 };

function clampInteger(value: number, min: number, max: number): number {
    return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : min;
}

/** Five-field cron expression for an editor schedule. */
export function automationScheduleToCron(schedule: QaapAutomationSchedule): string {
    const minute = clampInteger(schedule.minute, 0, 59);
    const hour = clampInteger(schedule.hour, 0, 23);
    switch (schedule.frequency) {
        case 'hourly':
            return `${minute} * * * *`;
        case 'weekdays':
            return `${minute} ${hour} * * 1-5`;
        case 'weekly':
            return `${minute} ${hour} * * ${clampInteger(schedule.weekday, 0, 6)}`;
        default:
            return `${minute} ${hour} * * *`;
    }
}

const CRON_NUMBER = /^\d{1,2}$/;

/** The editor schedule a cron expression stands for, or `undefined` when the editor cannot show it (a custom cron). */
export function automationScheduleFromCron(expression: string | undefined): QaapAutomationSchedule | undefined {
    const fields = (expression ?? '').trim().split(/\s+/);
    if (fields.length !== 5) {
        return undefined;
    }
    const [minuteField, hourField, dayOfMonth, month, dayOfWeek] = fields;
    if (!CRON_NUMBER.test(minuteField) || dayOfMonth !== '*' || month !== '*') {
        return undefined;
    }
    const minute = Number(minuteField);
    if (minute > 59) {
        return undefined;
    }
    if (hourField === '*') {
        return dayOfWeek === '*' ? { ...QAAP_AUTOMATION_DEFAULT_SCHEDULE, frequency: 'hourly', minute } : undefined;
    }
    if (!CRON_NUMBER.test(hourField) || Number(hourField) > 23) {
        return undefined;
    }
    const hour = Number(hourField);
    if (dayOfWeek === '*') {
        return { ...QAAP_AUTOMATION_DEFAULT_SCHEDULE, frequency: 'daily', hour, minute };
    }
    if (dayOfWeek === '1-5') {
        return { ...QAAP_AUTOMATION_DEFAULT_SCHEDULE, frequency: 'weekdays', hour, minute };
    }
    if (/^[0-7]$/.test(dayOfWeek)) {
        return { frequency: 'weekly', hour, minute, weekday: Number(dayOfWeek) % 7 };
    }
    return undefined;
}

/** `09:00`-style time of day. */
export function formatAutomationTime(hour: number, minute: number): string {
    return `${String(clampInteger(hour, 0, 23)).padStart(2, '0')}:${String(clampInteger(minute, 0, 59)).padStart(2, '0')}`;
}

/** Short weekday name (Sun … Sat) in the UI language. */
export function automationWeekdayLabel(weekday: number, style: 'short' | 'long' = 'short'): string {
    // 2023-01-01 was a Sunday: add the weekday to land on the right day.
    const date = new Date(Date.UTC(2023, 0, 1 + clampInteger(weekday, 0, 6), 12));
    try {
        return new Intl.DateTimeFormat(nls.locale ?? 'en', { weekday: style, timeZone: 'UTC' }).format(date);
    } catch {
        return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][clampInteger(weekday, 0, 6)];
    }
}

/** Human-readable summary of an editor schedule ("Every weekday at 09:00"). */
export function describeAutomationSchedule(schedule: QaapAutomationSchedule): string {
    const time = formatAutomationTime(schedule.hour, schedule.minute);
    switch (schedule.frequency) {
        case 'hourly':
            return schedule.minute === 0
                ? nls.localize('qaap/automations/schedule/hourly', 'Every hour')
                : nls.localize('qaap/automations/schedule/hourlyAt', 'Every hour at :{0}', String(schedule.minute).padStart(2, '0'));
        case 'weekdays':
            return nls.localize('qaap/automations/schedule/weekdays', 'Every weekday at {0}', time);
        case 'weekly':
            return nls.localize('qaap/automations/schedule/weekly', 'Weekly on {0} at {1}', automationWeekdayLabel(schedule.weekday), time);
        default:
            return nls.localize('qaap/automations/schedule/daily', 'Every day at {0}', time);
    }
}

/** Human-readable schedule of a stored routine, whatever its trigger. */
export function describeRoutineSchedule(routine: Pick<QaapWorkHubRoutine, 'trigger' | 'cronExpression' | 'intervalHours' | 'oneShot'>): string {
    if (routine.trigger === 'manual') {
        return nls.localize('qaap/automations/schedule/manual', 'Runs only when started');
    }
    if (routine.trigger === 'interval') {
        return routine.intervalHours === 1
            ? nls.localize('qaap/automations/schedule/hourly', 'Every hour')
            : nls.localize('qaap/automations/schedule/everyHours', 'Every {0} hours', String(routine.intervalHours));
    }
    const schedule = automationScheduleFromCron(routine.cronExpression);
    const summary = schedule
        ? describeAutomationSchedule(schedule)
        : nls.localize('qaap/automations/schedule/cron', 'Cron {0}', routine.cronExpression ?? '');
    return routine.oneShot ? nls.localize('qaap/automations/schedule/once', 'Once, {0}', summary.charAt(0).toLowerCase() + summary.slice(1)) : summary;
}

export type QaapAutomationTemplateIcon = 'target' | 'activity' | 'file-text' | 'list';

/** A ready-made automation the user can start from. */
export interface QaapAutomationTemplate {
    readonly id: string;
    readonly icon: QaapAutomationTemplateIcon;
    readonly title: string;
    /** The prompt the agent receives; the card shows its first lines. */
    readonly prompt: string;
    readonly schedule: QaapAutomationSchedule;
}

/** Templates shown under "Scheduled task templates". */
export function qaapAutomationTemplates(): readonly QaapAutomationTemplate[] {
    return [
        {
            id: 'morning-dev-brief',
            icon: 'target',
            title: nls.localize('qaap/automations/template/morningBrief/title', 'Morning dev brief'),
            prompt: nls.localize(
                'qaap/automations/template/morningBrief/prompt',
                'Summarize the commits, module changes, CI status and open follow-ups since the previous workday, then produce '
                + 'a short brief: what changed, what is blocked, and what needs attention today.'
            ),
            schedule: { frequency: 'weekdays', hour: 9, minute: 0, weekday: 1 },
        },
        {
            id: 'risk-scan',
            icon: 'activity',
            title: nls.localize('qaap/automations/template/riskScan/title', 'Risk scan'),
            prompt: nls.localize(
                'qaap/automations/template/riskScan/prompt',
                'Inspect the code changes from the last 24 hours for high-confidence risks involving runtime failures, data loss, '
                + 'security or performance regressions. Report only concrete findings, each with its file and line and how to fix it.'
            ),
            schedule: { frequency: 'daily', hour: 10, minute: 0, weekday: 1 },
        },
        {
            id: 'release-brief',
            icon: 'file-text',
            title: nls.localize('qaap/automations/template/releaseBrief/title', 'Release brief'),
            prompt: nls.localize(
                'qaap/automations/template/releaseBrief/prompt',
                'Organize the PRs and commits merged this week into Features, Fixes, Experience improvements and Internal changes, '
                + 'then write release notes a user can read.'
            ),
            schedule: { frequency: 'weekly', hour: 16, minute: 0, weekday: 5 },
        },
        {
            id: 'documentation-sync-check',
            icon: 'list',
            title: nls.localize('qaap/automations/template/docsSync/title', 'Documentation sync check'),
            prompt: nls.localize(
                'qaap/automations/template/docsSync/prompt',
                'Compare the code, configuration, API and documentation changes from the last seven days. Identify high-impact '
                + 'places where the documentation no longer matches the code and propose the exact edits.'
            ),
            schedule: { frequency: 'weekly', hour: 15, minute: 0, weekday: 3 },
        },
    ];
}

/** When an enabled routine runs next, or `undefined` for a paused, running-only-on-demand or unparsable one. */
export function nextRoutineRunAt(
    routine: Pick<QaapWorkHubRoutine, 'enabled' | 'trigger' | 'cronExpression' | 'timezone' | 'intervalHours' | 'lastRunAt' | 'scheduledFrom'>,
    now: number = Date.now(),
): number | undefined {
    if (!routine.enabled || routine.trigger === 'manual') {
        return undefined;
    }
    const since = Math.max(routine.lastRunAt ?? 0, routine.scheduledFrom ?? 0);
    if (routine.trigger === 'interval') {
        return Math.max(now, since + normalizeRoutineIntervalHours(routine.intervalHours) * 60 * 60 * 1000);
    }
    return nextCronFireAt(normalizeRoutineCronExpression(routine.cronExpression), routine.timezone ?? 'UTC', new Date(Math.max(now, since)))?.getTime();
}
