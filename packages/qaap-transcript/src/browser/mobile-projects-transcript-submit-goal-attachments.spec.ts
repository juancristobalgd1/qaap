// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { MobileProjectsTranscriptSubmitUi } from './mobile-projects-transcript-submit-ui';

type StartGoal = (
    conversationId: string,
    base: { status: string },
    draft: string,
    outbound: string,
    pluginIds?: readonly string[],
    attachments?: ReadonlyArray<{ readonly id: string }>,
) => Promise<unknown>;

const ID = '0123456789abcdef0123456789abcdef';

/** "Until done" on an existing thread: the first loop turn must carry the composer's attachment ids. */
describe('mobile-projects-transcript-submit-ui goal start attachments', () => {
    const originalFetch = globalThis.fetch;
    let bodies: Array<{ url: string; body: unknown }>;

    beforeEach(() => {
        bodies = [];
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
            const url = String(input);
            bodies.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
            const payload = url.endsWith('/goal-loop/start')
                ? { conversationId: 'conv-1' }
                : { id: 'conv-1', cwd: '/repo', title: 't', status: 'idle', messages: [], createdAt: 1, updatedAt: 1 };
            return new Response(JSON.stringify(payload), { status: url.endsWith('/goal-loop/start') ? 201 : 200, headers: { 'Content-Type': 'application/json' } });
        }) as typeof fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    const start = (ui: MobileProjectsTranscriptSubmitUi): StartGoal =>
        (ui as unknown as { startGoalLoopFromComposer: StartGoal }).startGoalLoopFromComposer.bind(ui);

    it('sends the attachment ids in the goal-loop start body', async () => {
        const ui = new MobileProjectsTranscriptSubmitUi({} as never);
        await start(ui)('conv-1', { status: 'idle' }, 'Fix it', 'Fix it', undefined, [{ id: ID }]);
        const goalStart = bodies.find(entry => entry.url.endsWith('/goal-loop/start'));
        expect(goalStart?.body).to.deep.include({ goal: 'Fix it', initialPrompt: 'Fix it', attachments: [{ id: ID }] });
    });

    it('omits the field when the composer has no attachments', async () => {
        const ui = new MobileProjectsTranscriptSubmitUi({} as never);
        await start(ui)('conv-1', { status: 'idle' }, 'Fix it', 'Fix it');
        const goalStart = bodies.find(entry => entry.url.endsWith('/goal-loop/start'));
        expect(goalStart?.body).to.not.have.property('attachments');
    });
});
