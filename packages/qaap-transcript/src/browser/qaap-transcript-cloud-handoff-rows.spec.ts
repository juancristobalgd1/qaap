// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import type { QaapAgentMessageDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { qaapHandoffNoticeTraceIdPrefix } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';
import {
    appendTranscriptHandoffNotices,
    createTranscriptHandoffNoticeOnlyRow,
    isTranscriptHandoffNoticeOnlyMessage,
    syncTranscriptCloudExecutionBadge,
    TRANSCRIPT_CLOUD_EXECUTION_BADGE_CLASS,
    TRANSCRIPT_HANDOFF_NOTICE_CLASS,
} from './qaap-transcript-cloud-handoff-rows';
import { MOBILE_TURN_PROVENANCE_STANDALONE_CLASS } from './mobile-turn-provenance-badge';

disableImportJSDOM();

const moved = { type: 'error' as const, id: `${qaapHandoffNoticeTraceIdPrefix('moved')}1`, message: 'Moved to cloud · 3 files · 2 KB · 1 excluded', startedAt: 1 };
const back = { type: 'error' as const, id: `${qaapHandoffNoticeTraceIdPrefix('back')}2`, message: 'Back on this computer · 2 turns ran in the cloud · 1 files changed', startedAt: 2 };

describe('transcript handoff rows', () => {

    useSuiteJSDOM();

    it('draws "Moved to cloud" / "Back on this computer" as muted cloud rows', () => {
        const message = { id: 'a1', role: 'agent', content: '', createdAt: 1, traceEvents: [moved, back] } as QaapAgentMessageDTO;
        expect(isTranscriptHandoffNoticeOnlyMessage(message)).to.equal(true);
        const row = createTranscriptHandoffNoticeOnlyRow(message);
        const notices = Array.from(row.querySelectorAll<HTMLElement>(`.${TRANSCRIPT_HANDOFF_NOTICE_CLASS}`));
        expect(notices.map(notice => notice.textContent)).to.deep.equal([moved.message, back.message]);
        expect(notices[0].querySelector('.codicon-cloud-upload')).to.not.equal(null);
        expect(notices[1].querySelector('.codicon-cloud-download')).to.not.equal(null);
        expect(notices.map(notice => notice.getAttribute('role'))).to.deep.equal(['note', 'note']);
    });

    it('appends the notices under a turn with text, without duplicating them on a repaint', () => {
        const message = {
            id: 'a1', role: 'agent', content: 'Done.', createdAt: 1,
            traceEvents: [{ type: 'assistant_text', id: 'text-0', content: 'Done.', status: 'completed' }, moved],
        } as QaapAgentMessageDTO;
        expect(isTranscriptHandoffNoticeOnlyMessage(message)).to.equal(false);
        const row = document.createElement('div');
        appendTranscriptHandoffNotices(row, message);
        appendTranscriptHandoffNotices(row, message);
        expect(row.querySelectorAll(`.${TRANSCRIPT_HANDOFF_NOTICE_CLASS}`)).to.have.length(1);
    });

    it('marks a turn that ran in the cloud with a cloud badge inline right after the agent name', () => {
        const row = document.createElement('div');
        const body = document.createElement('div');
        body.className = 'theia-mobile-agent-transcript-segments';
        const provenance = document.createElement('span');
        provenance.className = `theia-qaap-agent-identity ${MOBILE_TURN_PROVENANCE_STANDALONE_CLASS}`;
        const avatar = document.createElement('span');
        avatar.className = 'theia-qaap-agent-identity-avatar';
        const name = document.createElement('span');
        name.className = 'theia-qaap-agent-identity-label';
        name.textContent = 'OpenCode';
        provenance.append(avatar, name);
        body.append(provenance, document.createElement('p'));
        row.append(body);
        syncTranscriptCloudExecutionBadge(row, { role: 'agent', executionLocation: 'cloud' });
        syncTranscriptCloudExecutionBadge(row, { role: 'agent', executionLocation: 'cloud' });
        const badges = row.querySelectorAll(`.${TRANSCRIPT_CLOUD_EXECUTION_BADGE_CLASS}`);
        expect(badges).to.have.length(1);
        // Inline in the agent header, right after the agent name: not a block between the header and the reply.
        expect(badges[0].parentElement).to.equal(provenance);
        expect(name.nextElementSibling).to.equal(badges[0]);
        expect(provenance.nextElementSibling?.tagName).to.equal('P');
        expect(badges[0].getAttribute('aria-label')).to.equal('Ran in Qaaq cloud');
        expect((badges[0] as HTMLElement).title).to.equal('Ran in Qaaq cloud');
        syncTranscriptCloudExecutionBadge(row, { role: 'agent', executionLocation: 'local' });
        expect(row.querySelector(`.${TRANSCRIPT_CLOUD_EXECUTION_BADGE_CLASS}`)).to.equal(null);
    });

    it('puts the badge at the top of a turn without an agent badge, and never on user rows or local turns', () => {
        const row = document.createElement('div');
        row.append(document.createElement('p'));
        syncTranscriptCloudExecutionBadge(row, { role: 'agent', executionLocation: 'cloud' });
        expect(row.firstElementChild?.classList.contains(TRANSCRIPT_CLOUD_EXECUTION_BADGE_CLASS)).to.equal(true);
        const user = document.createElement('div');
        syncTranscriptCloudExecutionBadge(user, { role: 'user', executionLocation: 'cloud' });
        const local = document.createElement('div');
        syncTranscriptCloudExecutionBadge(local, { role: 'agent' });
        expect(user.childElementCount + local.childElementCount).to.equal(0);
    });
});
