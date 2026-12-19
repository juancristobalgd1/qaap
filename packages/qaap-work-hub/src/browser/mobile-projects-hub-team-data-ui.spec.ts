// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentApprovalRequestDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import type { WorkHubTeamMember } from '@theia/qaap-shared-core/lib/common/qaap-work-hub-team';
import { MobileProjectsHubTeamDataUi, type MobileProjectsHubTeamDataHost } from './mobile-projects-hub-team-data-ui';

const member = (conversationId: string, title: string): WorkHubTeamMember => ({
    id: `conversation:${conversationId}`,
    cwd: '/repo',
    agentId: 'claude',
    title,
    projectName: 'repo',
    state: 'streaming',
    kind: 'conversation',
    conversationId,
    childCount: 0,
    createdAt: 1,
    updatedAt: 1,
} as WorkHubTeamMember);

const approval = (partial: Partial<QaapAgentApprovalRequestDTO>): QaapAgentApprovalRequestDTO => ({
    id: 'a1',
    conversationId: 'child-1',
    cwd: '/repo',
    agentId: 'claude',
    conversationTitle: 'Helper',
    kind: 'secret',
    summary: 'Token',
    createdAt: 10,
    ...partial,
});

function teamUiWith(approvals: QaapAgentApprovalRequestDTO[]): MobileProjectsHubTeamDataUi {
    const host = { cachedAgentApprovals: approvals, projects: [] } as unknown as MobileProjectsHubTeamDataHost;
    return new MobileProjectsHubTeamDataUi(host);
}

describe('MobileProjectsHubTeamDataUi helper secret cards', () => {
    it('attributes a helper secret card to the parent row when the parent is listed', () => {
        const items = teamUiWith([approval({ parentConversationId: 'parent-1', secret: undefined })])
            .collectTeamApprovalItems([member('parent-1', 'Release'), member('child-1', 'Helper')]);
        expect(items).to.have.length(1);
        expect(items[0].member.conversationId).to.equal('parent-1');
        expect(items[0].question).to.equal(true);
        expect(items[0].summary).to.equal('Token');
    });

    it('keeps the helper row when the parent is not listed', () => {
        const items = teamUiWith([approval({ parentConversationId: 'parent-1' })])
            .collectTeamApprovalItems([member('child-1', 'Helper')]);
        expect(items).to.have.length(1);
        expect(items[0].member.conversationId).to.equal('child-1');
    });

    it('does not move a tool approval of a helper to the parent row', () => {
        const items = teamUiWith([approval({ kind: 'tool', id: 't1', parentConversationId: 'parent-1', toolName: 'Bash' })])
            .collectTeamApprovalItems([member('parent-1', 'Release'), member('child-1', 'Helper')]);
        expect(items).to.have.length(1);
        expect(items[0].member.conversationId).to.equal('child-1');
        expect(items[0].approvalId).to.equal('t1');
    });
});
