// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    isQaapAgentAutomationsToolCall,
    parseQaapAgentCreateScheduledTaskRequest,
    parseQaapAgentListScheduledTasksRequest,
    qaapAgentAutomationsMcpOperation,
} from './qaap-agent-automations-protocol';

const SERVER = 'qaaq_0123456789abcdef';

describe('qaap-agent-automations-protocol', () => {
    it('recognizes automations tool calls only for the task server', () => {
        for (const name of [
            `mcp__${SERVER}__qaaq_create_scheduled_task`,
            `mcp_${SERVER}_qaaq_create_scheduled_task`,
            `${SERVER}_qaaq_list_scheduled_tasks`,
            `${SERVER}-qaaq_create_scheduled_task`,
            `${SERVER}/qaaq_list_scheduled_tasks`,
        ]) {
            expect(isQaapAgentAutomationsToolCall(name, SERVER), name).to.equal(true);
        }
        expect(qaapAgentAutomationsMcpOperation(`mcp__${SERVER}__qaaq_create_scheduled_task`, SERVER)).to.equal('create');
        expect(qaapAgentAutomationsMcpOperation(`mcp__${SERVER}__qaaq_list_scheduled_tasks`, SERVER)).to.equal('list');
        expect(isQaapAgentAutomationsToolCall('mcp__qaaq_ffffffffffffffff__qaaq_create_scheduled_task', SERVER)).to.equal(false);
        expect(isQaapAgentAutomationsToolCall('qaaq_create_scheduled_task', SERVER)).to.equal(false);
        expect(isQaapAgentAutomationsToolCall(`mcp__${SERVER}__qaaq_create_scheduled_task`, undefined)).to.equal(false);
        expect(isQaapAgentAutomationsToolCall(`mcp__${SERVER}__preview_start`, SERVER)).to.equal(false);
    });

    it('parses valid cron, interval and manual create requests and rejects invalid or unknown fields', () => {
        const cron = parseQaapAgentCreateScheduledTaskRequest({
            title: 'Morning check',
            prompt: 'Inspect CI failures and summarize.',
            cronExpression: '0 9 * * 1-5',
            timezone: 'Europe/Madrid',
        });
        expect(cron).to.deep.equal({
            ok: true,
            value: {
                title: 'Morning check',
                prompt: 'Inspect CI failures and summarize.',
                trigger: 'cron',
                cronExpression: '0 9 * * 1-5',
                timezone: 'Europe/Madrid',
                oneShot: false,
                enabled: true,
                autoApprove: true,
            },
        });

        const interval = parseQaapAgentCreateScheduledTaskRequest({
            title: 'Hourly scan',
            prompt: 'Check status.',
            intervalHours: 2,
            autoApprove: false,
        });
        expect(interval).to.deep.equal({
            ok: true,
            value: {
                title: 'Hourly scan',
                prompt: 'Check status.',
                trigger: 'interval',
                intervalHours: 2,
                oneShot: false,
                enabled: true,
                autoApprove: false,
            },
        });

        const manual = parseQaapAgentCreateScheduledTaskRequest({
            title: 'On demand',
            prompt: 'Run release checklist.',
            trigger: 'manual',
        });
        expect(manual.ok).to.equal(true);

        expect(parseQaapAgentCreateScheduledTaskRequest({ title: 'x', prompt: 'y', cronExpression: '0 9 * * *', cwd: '/etc' }).ok).to.equal(false);
        expect(parseQaapAgentCreateScheduledTaskRequest({ title: 'x', prompt: 'y', cronExpression: 'bad cron' }).ok).to.equal(false);
        expect(parseQaapAgentCreateScheduledTaskRequest({ title: 'x', prompt: 'y', cronExpression: '0 0 9 * * *' }).ok).to.equal(false);
        expect(parseQaapAgentCreateScheduledTaskRequest({ title: 'x', prompt: 'y', cronExpression: '0 9 * * *', timezone: 'Mars/Olympus' }).ok).to.equal(false);
        expect(parseQaapAgentCreateScheduledTaskRequest({ title: 'x', prompt: 'y' }).ok).to.equal(false);
        expect(parseQaapAgentCreateScheduledTaskRequest({ title: '', prompt: 'y', trigger: 'manual' }).ok).to.equal(false);
    });

    it('validates list requests strictly', () => {
        expect(parseQaapAgentListScheduledTasksRequest({})).to.deep.equal({ ok: true, value: {} });
        expect(parseQaapAgentListScheduledTasksRequest(undefined)).to.deep.equal({ ok: true, value: {} });
        expect(parseQaapAgentListScheduledTasksRequest({ owner: 'bob' }).ok).to.equal(false);
    });
});
