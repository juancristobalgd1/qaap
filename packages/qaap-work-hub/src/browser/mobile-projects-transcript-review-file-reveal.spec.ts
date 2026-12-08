// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectsTranscriptSurfacesUiContext } from './mobile-projects-transcript-surfaces-ui-context';
import { revealTranscriptReviewFileExtracted } from './mobile-projects-transcript-surfaces-ui-tool-pills';

disableImportJSDOM();

describe('revealTranscriptReviewFileExtracted', () => {
    let disableJSDOM: (() => void) | undefined;
    before(() => { disableJSDOM = enableJSDOM(); });
    after(() => disableJSDOM?.());

    it('opens Changes and focuses the file without re-mounting the review widget elsewhere', async () => {
        const calls: string[] = [];
        const node = document.createElement('div');
        document.body.append(node);
        node.getClientRects = () => [{ width: 300, height: 200 }] as unknown as DOMRectList;
        const ctx = {
            host: {
                executionSurfaceTabsUi: {
                    selectTranscriptTab: (tab: string) => calls.push(`select:${tab}`),
                },
                diffReviewWidget: {
                    node,
                    focusTranscriptReviewFile: (file: string) => { calls.push(`focus:${file}`); return true; },
                },
            },
            mountTranscriptReviewWidget: async () => { calls.push('mount'); },
        } as unknown as MobileProjectsTranscriptSurfacesUiContext;

        await revealTranscriptReviewFileExtracted(ctx, { id: 'p' } as MobileProjectEntry,
            { id: 'c' } as QaapAgentConversationSummaryDTO, ' src/app.ts ');

        expect(calls).to.deep.equal(['select:review', 'focus:src/app.ts']);
        node.remove();
    });
});
