// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { StickyComposerChangedFileView } from '@theia/qaap-transcript/lib/browser/qaap-transcript-host-contracts';
import type { MobileProjectsTranscriptStickyComposerUiContext } from './mobile-projects-transcript-sticky-composer-ui-context';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

describe('runComposerGitFileActionExtracted bulk git action', () => {

    useSuiteJSDOM();

    let streamingModule: typeof import('./mobile-projects-transcript-sticky-composer-ui-streaming');
    let originalFetch: typeof fetch;
    let posts: Array<{ url: string; body: Record<string, unknown> }>;

    const project = { id: 'p1', name: 'App', uri: 'file:///workspace/app' } as unknown as MobileProjectEntry;
    const summary = { id: 'conv-1', cwd: '/workspace/app' } as unknown as QaapAgentConversationSummaryDTO;
    const changedFiles: StickyComposerChangedFileView[] = [
        { path: 'src/a.ts', kind: 'edited', added: 4, removed: 1 },
        { path: 'src/b.ts', kind: 'created', added: 10, removed: 0 },
        { path: 'README.md', kind: 'edited', added: 0, removed: 2 },
    ];

    function createCtx(root?: string): MobileProjectsTranscriptStickyComposerUiContext {
        return {
            resolveComposerWorkspaceRoot: () => root,
        } as unknown as MobileProjectsTranscriptStickyComposerUiContext;
    }

    before(() => {
        const globals = globalThis as unknown as { DragEvent?: unknown };
        if (!globals.DragEvent) {
            globals.DragEvent = class DragEvent { };
        }
        streamingModule = require('./mobile-projects-transcript-sticky-composer-ui-streaming');
    });

    beforeEach(() => {
        originalFetch = globalThis.fetch;
        posts = [];
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            posts.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) });
            return {
                ok: true,
                status: 200,
                json: async () => ({ ok: true }),
                text: async () => '{"ok":true}',
            } as Response;
        }) as typeof fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('sends a single bulk POST with files array for discard instead of N sequential requests', async () => {
        await streamingModule.runComposerGitFileActionExtracted(createCtx('/workspace/app'), project, summary, 'discard', changedFiles);
        expect(posts).to.have.length(1);
        expect(posts[0].url).to.match(/\/discard$/);
        expect(posts[0].body).to.deep.equal({
            root: '/workspace/app',
            files: ['src/a.ts', 'src/b.ts', 'README.md'],
        });
    });

    it('sends a single bulk POST with files array for stage', async () => {
        await streamingModule.runComposerGitFileActionExtracted(createCtx('/workspace/app'), project, summary, 'stage', changedFiles);
        expect(posts).to.have.length(1);
        expect(posts[0].url).to.match(/\/stage$/);
        expect(posts[0].body).to.deep.equal({
            root: '/workspace/app',
            files: ['src/a.ts', 'src/b.ts', 'README.md'],
        });
    });

    it('sends no request when the file list or workspace root is empty', async () => {
        await streamingModule.runComposerGitFileActionExtracted(createCtx('/workspace/app'), project, summary, 'discard', []);
        await streamingModule.runComposerGitFileActionExtracted(createCtx(undefined), project, summary, 'discard', changedFiles);
        expect(posts).to.have.length(0);
    });

    it('throws the server error when the bulk POST fails', async () => {
        globalThis.fetch = (async () => ({
            ok: false,
            status: 400,
            json: async () => ({ error: 'Invalid file path' }),
            text: async () => JSON.stringify({ error: 'Invalid file path' }),
        } as Response)) as typeof fetch;

        let caught: unknown;
        try {
            await streamingModule.runComposerGitFileActionExtracted(createCtx('/workspace/app'), project, summary, 'discard', changedFiles);
        } catch (error) {
            caught = error;
        }
        expect(caught).to.be.instanceOf(Error);
        expect((caught as Error).message).to.include('Invalid file path');
    });
});
