// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

// Loaded first: the preview surface registry and the content widget import each other.
import '@theia/qaap-adapters/lib/browser/qaap-mini-browser-content';
import { expect } from 'chai';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { QaapAgentDevPreviewAutopilotContribution } from './qaap-agent-dev-preview-autopilot-contribution';

disableImportJSDOM();

const VIDEO_REPLY = 'Done.\n\n[QAAP record]';
const SCREENSHOT_REPLY = 'Done.\n\n[QAAP capture]';

describe('qaap-agent-dev-preview-autopilot-contribution: conversation downloads', () => {

    let originalFetch: typeof globalThis.fetch;
    let downloads: string[];
    let summaries: QaapAgentConversationSummaryDTO[];
    let replies: Map<string, string>;
    let roots: string[];

    beforeEach(() => {
        originalFetch = globalThis.fetch;
        downloads = [];
        summaries = [];
        replies = new Map();
        roots = ['/work/current'];
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const id = decodeURIComponent(String(input).split('?')[0].split('/').pop()!);
            downloads.push(id);
            const found = summaries.find(item => item.id === id)!;
            const body = {
                ...found,
                messages: [
                    { id: 'u1', role: 'user', content: 'Change the heading.' },
                    { id: 'a1', role: 'agent', content: replies.get(id) ?? SCREENSHOT_REPLY },
                ],
            };
            return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as typeof globalThis.fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    function pending(id: string, cwd: string, extra: Partial<QaapAgentConversationSummaryDTO> = {}): QaapAgentConversationSummaryDTO {
        return {
            id, cwd, agentId: 'claude', title: id, status: 'idle', createdAt: 1, updatedAt: 2, messageCount: 2,
            visualVerificationPending: true, ...extra,
        };
    }

    function createContribution(): { scan(): Promise<void> } {
        const contribution = new QaapAgentDevPreviewAutopilotContribution();
        Object.assign(contribution, {
            conversations: { listAllSummaries: () => summaries },
            workspaceService: {
                get roots(): Promise<unknown[]> {
                    return Promise.resolve(roots.map(root => ({ resource: { path: { toString: () => root } } })));
                },
            },
            // Not booting, and every use past that check throws: reaching it is the proof that a capture was attempted.
            bootstrap: new Proxy({ getStateSnapshot: () => ({ phase: 'idle' }), descriptor: undefined }, {
                get: (target, property) => {
                    if (property in target) {
                        return Reflect.get(target, property);
                    }
                    throw new Error('bootstrap reached');
                },
            }),
        });
        const exposed = contribution as unknown as { scanConversationSettlements(): Promise<void> };
        return { scan: () => exposed.scanConversationSettlements() };
    }

    async function scanTimes(contribution: { scan(): Promise<void> }, times: number): Promise<number> {
        let reached = 0;
        for (let index = 0; index < times; index++) {
            await contribution.scan().catch(error => {
                expect((error as Error).message).to.equal('bootstrap reached');
                reached++;
            });
        }
        return reached;
    }

    it('never downloads a pending conversation of another project', async () => {
        summaries = Array.from({ length: 10 }, (_, index) => pending(`old-${index}`, '/work/other'));
        await scanTimes(createContribution(), 20);
        expect(downloads).to.deep.equal([]);
    });

    it('downloads it once its folder joins the workspace', async () => {
        summaries = [pending('old', '/work/other')];
        const contribution = createContribution();
        await scanTimes(contribution, 3);
        roots = ['/work/current', '/work/other'];
        expect(await scanTimes(contribution, 1)).to.equal(1);
        expect(downloads).to.deep.equal(['old']);
    });

    it('still attempts a pending capture of the current project, also from a subfolder or a parallel run', async () => {
        for (const summary of [
            pending('root', '/work/current'),
            pending('app', '/work/current/apps/web'),
            pending('variant', '/tmp/worktree', { parallelBaseCwd: '/work/current' }),
        ]) {
            summaries = [summary];
            downloads = [];
            // A fresh contribution, as after a reload; the capture budget of two attempts bounds the retries.
            expect(await scanTimes(createContribution(), 5), summary.id).to.equal(2);
            expect(downloads, summary.id).to.deep.equal([summary.id, summary.id]);
        }
    });

    it('asks a video turn once, then again for a new message or a flag raised anew', async () => {
        summaries = [pending('video', '/work/current')];
        replies.set('video', VIDEO_REPLY);
        const contribution = createContribution();
        await scanTimes(contribution, 10);
        expect(downloads).to.have.length(1);

        summaries = [pending('video', '/work/current', { messageCount: 4, updatedAt: 3 })];
        await scanTimes(contribution, 10);
        expect(downloads).to.have.length(2);

        summaries = [pending('video', '/work/current', { messageCount: 4, updatedAt: 3, visualVerificationPending: false })];
        await scanTimes(contribution, 1);
        summaries = [pending('video', '/work/current', { messageCount: 4, updatedAt: 3 })];
        await scanTimes(contribution, 10);
        expect(downloads).to.have.length(3);

        // The new reply wants screenshots: the remembered skip does not outlive the turn it was about.
        replies.set('video', SCREENSHOT_REPLY);
        summaries = [pending('video', '/work/current', { status: 'streaming', messageCount: 6, updatedAt: 4 })];
        await scanTimes(contribution, 1);
        summaries = [pending('video', '/work/current', { messageCount: 6, updatedAt: 5 })];
        expect(await scanTimes(contribution, 1)).to.equal(1);
    });
});
