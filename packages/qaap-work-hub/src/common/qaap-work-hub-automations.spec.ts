// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { isValidCronExpression } from '@theia/qaap-shared-core/lib/common/qaap-work-hub-cron';
import {
    automationScheduleFromCron,
    automationScheduleToCron,
    describeRoutineSchedule,
    qaapAutomationTemplates,
    type QaapAutomationSchedule,
} from './qaap-work-hub-automations';

describe('qaap-work-hub-automations', () => {

    it('maps every editor schedule to a valid cron expression and back', () => {
        const schedules: QaapAutomationSchedule[] = [
            { frequency: 'daily', hour: 10, minute: 0, weekday: 1 },
            { frequency: 'weekdays', hour: 9, minute: 30, weekday: 1 },
            { frequency: 'weekly', hour: 16, minute: 5, weekday: 5 },
            { frequency: 'weekly', hour: 7, minute: 0, weekday: 0 },
            { frequency: 'hourly', hour: 1, minute: 15, weekday: 1 },
        ];
        expect(schedules.map(automationScheduleToCron)).to.deep.equal(['0 10 * * *', '30 9 * * 1-5', '5 16 * * 5', '0 7 * * 0', '15 * * * *']);
        for (const schedule of schedules) {
            const cron = automationScheduleToCron(schedule);
            expect(isValidCronExpression(cron), cron).to.equal(true);
            const back = automationScheduleFromCron(cron)!;
            expect(back.frequency).to.equal(schedule.frequency);
            expect(back.minute).to.equal(schedule.minute);
            if (schedule.frequency !== 'hourly') {
                expect(back.hour).to.equal(schedule.hour);
            }
            if (schedule.frequency === 'weekly') {
                expect(back.weekday).to.equal(schedule.weekday);
            }
        }
    });

    it('clamps out-of-range times instead of writing an invalid cron', () => {
        expect(automationScheduleToCron({ frequency: 'daily', hour: 31, minute: -4, weekday: 9 })).to.equal('0 23 * * *');
        expect(automationScheduleToCron({ frequency: 'weekly', hour: 8, minute: 0, weekday: 9 })).to.equal('0 8 * * 6');
    });

    it('leaves cron expressions the editor cannot show to a custom schedule', () => {
        for (const cron of ['*/15 * * * *', '0 9 1 * *', '0 9 * * 1,3', '0 9-17 * * *', 'nonsense', undefined]) {
            expect(automationScheduleFromCron(cron), String(cron)).to.equal(undefined);
        }
        expect(automationScheduleFromCron('0 6 * * 7')).to.deep.equal({ frequency: 'weekly', hour: 6, minute: 0, weekday: 0 });
    });

    it('describes routines by trigger', () => {
        expect(describeRoutineSchedule({ trigger: 'cron', cronExpression: '0 9 * * 1-5', intervalHours: 24 })).to.equal('Every weekday at 09:00');
        expect(describeRoutineSchedule({ trigger: 'cron', cronExpression: '0 10 * * *', intervalHours: 24 })).to.equal('Every day at 10:00');
        expect(describeRoutineSchedule({ trigger: 'cron', cronExpression: '0 16 * * 5', intervalHours: 24 })).to.equal('Weekly on Fri at 16:00');
        expect(describeRoutineSchedule({ trigger: 'cron', cronExpression: '0 * * * *', intervalHours: 24 })).to.equal('Every hour');
        expect(describeRoutineSchedule({ trigger: 'cron', cronExpression: '*/15 * * * *', intervalHours: 24 })).to.equal('Cron */15 * * * *');
        expect(describeRoutineSchedule({ trigger: 'cron', cronExpression: '0 9 * * *', intervalHours: 24, oneShot: true })).to.equal('Once, every day at 09:00');
        expect(describeRoutineSchedule({ trigger: 'interval', intervalHours: 6 })).to.equal('Every 6 hours');
        expect(describeRoutineSchedule({ trigger: 'manual', intervalHours: 24 })).to.equal('Runs only when started');
    });

    it('offers the four templates with distinct ids and runnable schedules', () => {
        const templates = qaapAutomationTemplates();
        expect(templates.map(template => template.title)).to.deep.equal([
            'Morning dev brief', 'Risk scan', 'Release brief', 'Documentation sync check',
        ]);
        expect(new Set(templates.map(template => template.id)).size).to.equal(templates.length);
        expect(templates.map(template => describeRoutineSchedule({
            trigger: 'cron', cronExpression: automationScheduleToCron(template.schedule), intervalHours: 24,
        }))).to.deep.equal(['Every weekday at 09:00', 'Every day at 10:00', 'Weekly on Fri at 16:00', 'Weekly on Wed at 15:00']);
        for (const template of templates) {
            expect(template.prompt.length).to.be.greaterThan(40);
        }
    });
});
