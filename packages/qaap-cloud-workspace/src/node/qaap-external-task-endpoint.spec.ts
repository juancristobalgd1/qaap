// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapExternalTaskIntakeRequest, QaapRelayedExternalTaskTriggerEvent } from '../common/qaap-external-task';
import { QaapExternalTaskEndpoint } from './qaap-external-task-endpoint';

describe('QaapExternalTaskEndpoint intake filter', () => {
    const keys = ['QAAP_EXTERNAL_TASKS_GITHUB', 'QAAP_EXTERNAL_TASKS_LINEAR', 'QAAP_EXTERNAL_TASKS_SLACK'];
    const saved: Record<string, string | undefined> = {};
    const endpoint = new QaapExternalTaskEndpoint() as unknown as { isAcceptedEvent(request: QaapExternalTaskIntakeRequest): boolean };

    const linear = (overrides: Partial<QaapRelayedExternalTaskTriggerEvent> = {}): QaapExternalTaskIntakeRequest => ({
        kind: 'launch',
        requester: 'alice',
        event: {
            source: 'linear', trigger: 'mention', deliveryId: 'd', handle: 'A'.repeat(32), owner: 'acme', repo: 'demo', repositoryId: 99,
            requester: 'alice', subjectKey: 'linear:i', subjectLabel: 'ENG-1', linearIdentifier: 'ENG-1', title: 't', body: '', request: 'r', ...overrides,
        },
    });

    beforeEach(() => {
        for (const key of keys) {
            saved[key] = process.env[key];
            delete process.env[key];
        }
    });

    afterEach(() => {
        for (const key of keys) {
            if (saved[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = saved[key];
            }
        }
    });

    it('accepts only sources switched on in this backend', () => {
        expect(endpoint.isAcceptedEvent(linear())).to.equal(false);
        process.env.QAAP_EXTERNAL_TASKS_LINEAR = '1';
        expect(endpoint.isAcceptedEvent(linear())).to.equal(true);
        expect(endpoint.isAcceptedEvent({ ...linear(), event: { ...linear().event, source: 'jira' } } as unknown as QaapExternalTaskIntakeRequest)).to.equal(false);
        expect(endpoint.isAcceptedEvent({ ...linear(), event: { ...linear().event, source: 'slack' } } as QaapExternalTaskIntakeRequest)).to.equal(false);
    });

    it('refuses a relayed event that is not exactly what the control plane mints', () => {
        process.env.QAAP_EXTERNAL_TASKS_LINEAR = '1';
        expect(endpoint.isAcceptedEvent(linear({ handle: 'short' }))).to.equal(false);
        expect(endpoint.isAcceptedEvent(linear({ handle: '../../etc/passwd/xxxxxxxxxxxxxxxx' }))).to.equal(false);
        expect(endpoint.isAcceptedEvent(linear({ linearIdentifier: 'ENG-1\nFixes #2' }))).to.equal(false);
        expect(endpoint.isAcceptedEvent(linear({ trigger: 'label' as never }))).to.equal(false);
        expect(endpoint.isAcceptedEvent(linear({ repositoryId: 0 }))).to.equal(false);
        expect(endpoint.isAcceptedEvent(linear({ subjectKey: '' }))).to.equal(false);
        expect(endpoint.isAcceptedEvent(linear({ request: 'x'.repeat(20_000) }))).to.equal(false);
        expect(endpoint.isAcceptedEvent({ ...linear(), kind: 'refused', reason: 'failed' } as QaapExternalTaskIntakeRequest)).to.equal(false);
    });
});
