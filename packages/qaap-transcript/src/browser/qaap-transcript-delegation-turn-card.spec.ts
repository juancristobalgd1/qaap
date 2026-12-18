// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

// Turn-level helpers card: one `.theia-mobile-agent-delegation-turn` per agent message that delegated, placed
// right after that message's process accordion. Rendering and the streaming sync must keep exactly one.

import { expect } from 'chai';
import { Disposable } from '@theia/core/lib/common/disposable';
import * as markdownit from '@theia/core/shared/markdown-it';
import type { QaapAgentConversationDTO, QaapAgentMessageSegmentDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { MobileProjectsTranscriptMessagesArtifactsUi } from './mobile-projects-transcript-messages-artifacts-ui';
import { MobileProjectsTranscriptMessagesContentUi } from './mobile-projects-transcript-messages-content-ui';
import { MobileProjectsTranscriptMessagesResolversUi } from './mobile-projects-transcript-messages-resolvers-ui';
import { MobileProjectsTranscriptMessagesToolUi } from './mobile-projects-transcript-messages-tool-ui';
import type { MobileProjectsTranscriptMessagesHost } from './mobile-projects-transcript-messages-ui';
import { findMobileProcessAccordion } from './qaap-execution-event-timeline';

disableImportJSDOM();

describe('qaap transcript delegation turn card', () => {
    let disableJSDOM: (() => void) | undefined;
    before(() => { disableJSDOM = enableJSDOM(); });
    after(() => { disableJSDOM?.(); disableJSDOM = undefined; });

    const TURN_CARD = '.theia-mobile-agent-delegation-turn';

    function createArtifactsUi(): MobileProjectsTranscriptMessagesArtifactsUi {
        const host = {
            transcriptLastConv: undefined,
            transcriptUserScrollPinDispose: Disposable.NULL,
            transcriptLiveUi: {
                refreshTranscriptApprovals: async () => undefined,
                hasPendingTranscriptToolApproval: () => false,
            },
            projectRowsUi: { localizeActivityLabel: (label: string) => label },
            transcriptMarkdownIt: markdownit({ linkify: false }),
        } as unknown as MobileProjectsTranscriptMessagesHost;
        const contentUi = new MobileProjectsTranscriptMessagesContentUi(host as never);
        const resolversUi = new MobileProjectsTranscriptMessagesResolversUi(host as never, contentUi);
        const toolUi = new MobileProjectsTranscriptMessagesToolUi(host as never, contentUi, resolversUi);
        return new MobileProjectsTranscriptMessagesArtifactsUi(host, contentUi, resolversUi, toolUi);
    }

    function delegate(toolUseId: string, childId: string, state: string): QaapAgentMessageSegmentDTO {
        return {
            type: 'tool',
            toolUseId,
            name: 'mcp__qaaq_bb236f0a2c890ce7__qaaq_delegate',
            args: '{"prompt":"x"}',
            finished: true,
            result: JSON.stringify({ child: { childId, title: `Helper ${childId}`, state, agent: 'claude', model: 'sonnet' } }),
        } as unknown as QaapAgentMessageSegmentDTO;
    }

    const read = {
        type: 'tool', toolUseId: 'r1', name: 'Read', args: JSON.stringify({ path: 'a.ts' }), result: 'ok', finished: true,
    } as unknown as QaapAgentMessageSegmentDTO;
    const text = (content: string): QaapAgentMessageSegmentDTO => ({ type: 'text', content } as unknown as QaapAgentMessageSegmentDTO);

    const firstSegments: QaapAgentMessageSegmentDTO[] = [
        delegate('d1', 'c1', 'running'),
        delegate('d2', 'c2', 'queued'),
        read,
        text('Both helpers are on it.'),
    ];
    const secondSegments: QaapAgentMessageSegmentDTO[] = [
        read,
        delegate('d3', 'c3', 'completed'),
        text('Helper c3 finished.'),
    ];

    function conversation(): QaapAgentConversationDTO {
        return {
            id: 'conv1', cwd: '/tmp', agentId: 'claude', status: 'idle', updatedAt: Date.now(),
            messages: [
                { id: 'u1', role: 'user', content: 'Split the work' },
                { id: 'a1', role: 'agent', content: '', segments: firstSegments },
                { id: 'u2', role: 'user', content: 'Check the rest' },
                { id: 'a2', role: 'agent', content: '', segments: secondSegments },
            ],
        } as unknown as QaapAgentConversationDTO;
    }

    it('renders one turn card right after the accordion, listing only that turn\'s helpers', () => {
        const ui = createArtifactsUi();
        const conv = conversation();
        const row = ui.createTranscriptAgentSegmentsRow(firstSegments, undefined, conv, { streaming: false, message: conv.messages[1] });
        const segmentsBody = row.querySelector<HTMLElement>('.theia-mobile-agent-transcript-segments')!;
        const accordion = findMobileProcessAccordion(segmentsBody)!;
        const cards = row.querySelectorAll<HTMLElement>(TURN_CARD);
        expect(cards).to.have.length(1);
        expect(accordion.nextElementSibling).to.equal(cards[0]);
        expect(Array.from(cards[0].querySelectorAll<HTMLElement>('[data-child-id]')).map(chip => chip.dataset.childId))
            .to.deep.equal(['c1', 'c2']);
    });

    it('a later turn gets its own card with its own helpers only', () => {
        const ui = createArtifactsUi();
        const conv = conversation();
        const row = ui.createTranscriptAgentSegmentsRow(secondSegments, undefined, conv, { streaming: false, message: conv.messages[3] });
        const cards = row.querySelectorAll<HTMLElement>(TURN_CARD);
        expect(cards).to.have.length(1);
        expect(Array.from(cards[0].querySelectorAll<HTMLElement>('[data-child-id]')).map(chip => chip.dataset.childId))
            .to.deep.equal(['c3']);
    });

    it('a turn without delegation has no turn card', () => {
        const ui = createArtifactsUi();
        const conv = conversation();
        const plain: QaapAgentMessageSegmentDTO[] = [read, text('Done.')];
        const row = ui.createTranscriptAgentSegmentsRow(plain, undefined, conv, { streaming: false, message: conv.messages[1] });
        expect(row.querySelectorAll(TURN_CARD)).to.have.length(0);
    });

    it('the streaming sync keeps exactly one turn card however often it runs', () => {
        const ui = createArtifactsUi();
        const conv = conversation();
        const row = ui.createTranscriptAgentSegmentsRow(firstSegments, undefined, conv, { streaming: false, message: conv.messages[1] });
        ui.syncRowProcessAccordion(row, firstSegments, conv, true);
        ui.syncRowProcessAccordion(row, firstSegments, conv, true);
        const segmentsBody = row.querySelector<HTMLElement>('.theia-mobile-agent-transcript-segments')!;
        const accordion = findMobileProcessAccordion(segmentsBody)!;
        expect(row.querySelectorAll(TURN_CARD)).to.have.length(1);
        expect(accordion.nextElementSibling?.matches(TURN_CARD)).to.equal(true);
    });
});
