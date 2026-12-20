// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    resolveQaapAgentTaskVisualStatus,
    type QaapAgentTaskVisualStatus,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-task-visual-status';
import {
    buildQaapControlTowerFingerprint,
    buildQaapControlTowerModel,
    classifyQaapControlTowerBucket,
    resolveActiveQaapControlTowerBucket,
    type QaapControlTowerCandidate,
} from './qaap-work-hub-control-tower';

function statusFor(state: string, extra?: Parameters<typeof resolveQaapAgentTaskVisualStatus>[1]): QaapAgentTaskVisualStatus {
    return resolveQaapAgentTaskVisualStatus({ state }, extra);
}

function candidate(
    id: string,
    state: string,
    options?: {
        projectId?: string;
        projectName?: string;
        title?: string;
        updatedAt?: number;
        unreadReply?: boolean;
        summary?: Parameters<typeof resolveQaapAgentTaskVisualStatus>[1];
    },
): QaapControlTowerCandidate<string, string> {
    return {
        conversationId: id,
        projectId: options?.projectId ?? 'proj-1',
        projectName: options?.projectName ?? 'qaap',
        title: options?.title ?? `Task ${id}`,
        updatedAt: options?.updatedAt ?? 1000,
        visualStatus: statusFor(state, options?.summary),
        unreadReply: options?.unreadReply ?? false,
        project: options?.projectId ?? 'proj-1',
        summary: id,
    };
}

describe('qaap-work-hub-control-tower', () => {
    it('classifies actionable visual statuses into needs-you, working, and ready buckets', () => {
        expect(classifyQaapControlTowerBucket('needs-you', false)).to.equal('needs-you');
        expect(classifyQaapControlTowerBucket('blocked', false)).to.equal('needs-you');
        expect(classifyQaapControlTowerBucket('failed', false)).to.equal('needs-you');
        expect(classifyQaapControlTowerBucket('interrupted', false)).to.equal('needs-you');
        expect(classifyQaapControlTowerBucket('pr-conflicts', false)).to.equal('needs-you');
        expect(classifyQaapControlTowerBucket('checks-failed', false)).to.equal('needs-you');
        expect(classifyQaapControlTowerBucket('warnings', false)).to.equal('needs-you');

        expect(classifyQaapControlTowerBucket('running', false)).to.equal('working');
        expect(classifyQaapControlTowerBucket('queued', false)).to.equal('working');
        expect(classifyQaapControlTowerBucket('background', false)).to.equal('working');
        expect(classifyQaapControlTowerBucket('checks-pending', false)).to.equal('working');

        expect(classifyQaapControlTowerBucket('pr-ready', false)).to.equal('ready');
        expect(classifyQaapControlTowerBucket('idle', true)).to.equal('ready');
        expect(classifyQaapControlTowerBucket('verified', true)).to.equal('ready');

        expect(classifyQaapControlTowerBucket('idle', false)).to.equal(undefined);
        expect(classifyQaapControlTowerBucket('verified', false)).to.equal(undefined);
        expect(classifyQaapControlTowerBucket('cancelled', false)).to.equal(undefined);
        expect(classifyQaapControlTowerBucket('pr-merged', false)).to.equal(undefined);
        expect(classifyQaapControlTowerBucket('changes', false)).to.equal(undefined);
    });

    it('orders items by urgency inside each bucket and deduplicates conversation ids', () => {
        const model = buildQaapControlTowerModel([
            candidate('fail-new', 'failed', { updatedAt: 5000 }),
            candidate('needs-old', 'needs-input', { updatedAt: 1000 }),
            candidate('blocked-mid', 'blocked', { updatedAt: 2000 }),
            candidate('needs-old', 'failed', { updatedAt: 9999 }), // duplicate id ignored
            candidate('queued-1', 'queued', { updatedAt: 4000 }),
            candidate('running-1', 'running', { updatedAt: 3000 }),
            candidate('unread-1', 'idle', { updatedAt: 6000, unreadReply: true }),
            candidate('pr-ready-1', 'idle', {
                updatedAt: 2000,
                summary: {
                    status: 'idle',
                    messageCount: 2,
                    linkedPullRequest: {
                        owner: 'org',
                        repo: 'qaap',
                        number: 763,
                        state: 'open',
                    },
                },
            }),
            candidate('plain-idle', 'idle', { updatedAt: 7000 }),
        ]);

        expect(model.counts).to.deep.equal({ 'needs-you': 3, working: 2, ready: 2, unread: 1 });
        expect(model.totalCount).to.equal(7);
        expect(model.buckets.unread.map(item => item.conversationId)).to.deep.equal(['unread-1']);
        expect(model.buckets['needs-you'].map(item => item.conversationId)).to.deep.equal([
            'needs-old',
            'blocked-mid',
            'fail-new',
        ]);
        expect(model.buckets.working.map(item => item.conversationId)).to.deep.equal([
            'running-1',
            'queued-1',
        ]);
        expect(model.buckets.ready.map(item => item.conversationId)).to.deep.equal([
            'pr-ready-1',
            'unread-1',
        ]);
    });

    it('stays inactive by default until a status filter bucket is explicitly chosen and clears when empty', () => {
        const onlyReady = buildQaapControlTowerModel([
            candidate('unread-1', 'idle', { unreadReply: true }),
        ]);
        expect(resolveActiveQaapControlTowerBucket(onlyReady, undefined)).to.equal(undefined);
        expect(resolveActiveQaapControlTowerBucket(onlyReady, 'none')).to.equal(undefined);
        expect(resolveActiveQaapControlTowerBucket(onlyReady, 'ready')).to.equal('ready');
        expect(resolveActiveQaapControlTowerBucket(onlyReady, 'needs-you')).to.equal(undefined);

        const urgentAndWorking = buildQaapControlTowerModel([
            candidate('run-1', 'running'),
            candidate('fail-1', 'failed'),
        ]);
        expect(resolveActiveQaapControlTowerBucket(urgentAndWorking, undefined)).to.equal(undefined);
        expect(resolveActiveQaapControlTowerBucket(urgentAndWorking, 'needs-you')).to.equal('needs-you');
        expect(resolveActiveQaapControlTowerBucket(urgentAndWorking, 'working')).to.equal('working');
        // Clears cleanly when a previously selected bucket empties.
        expect(resolveActiveQaapControlTowerBucket(urgentAndWorking, 'ready')).to.equal(undefined);
    });

    it('produces stable fingerprints that react to bucket, count, and active conversation changes', () => {
        const model = buildQaapControlTowerModel([
            candidate('fail-1', 'failed', { title: 'Fix build' }),
            candidate('run-1', 'running', { title: 'Streaming title' }),
        ]);
        const fpNeeds = buildQaapControlTowerFingerprint(model, 'needs-you', false, 'fail-1');
        const fpOtherCurrent = buildQaapControlTowerFingerprint(model, 'needs-you', false, 'other');
        const fpWorking = buildQaapControlTowerFingerprint(model, 'working', false, 'fail-1');
        expect(fpNeeds).to.not.equal(fpOtherCurrent);
        expect(fpNeeds).to.not.equal(fpWorking);
        // Streaming title changes (e.g. auto-summarized titles) refresh the Working tray row.
        const modelStreamingTitleChanged = buildQaapControlTowerModel([
            candidate('fail-1', 'failed', { title: 'Fix build' }),
            candidate('run-1', 'running', { title: 'Different streaming title' }),
        ]);
        expect(buildQaapControlTowerFingerprint(modelStreamingTitleChanged, 'working', false, 'fail-1'))
            .to.not.equal(fpWorking);
    });
});
