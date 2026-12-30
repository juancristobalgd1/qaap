// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapGitChangedFile, QaapGitFileDiffResponse } from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import { QaapDiffReviewWidget } from './qaap-diff-review-widget';
import { MAX_AUTO_EXPANDED_LINES } from './qaap-diff-review-select';

disableJSDOM();

interface ExpandProbe {
    rootFsPath: string | undefined;
    files: QaapGitChangedFile[];
    expandedAgentFiles: Set<string>;
    agentFileDiffs: Map<string, QaapGitFileDiffResponse>;
    agentFileDiffErrors: Map<string, { readonly detail: string; readonly stale: boolean }>;
    loadingAgentDiffPaths: Set<string>;
    agentFilesCollapsedByUser: boolean;
    agentExpandAllCapped: boolean;
    onExpandAllFiles: () => void;
    onCollapseAllFiles: () => void;
    onToggleAgentFile: (path: string) => void;
    seedAgentFileAccordionDefaults: () => void;
    loadAgentFileDiffs: (paths: readonly string[]) => Promise<void>;
    fetchFileDiff: (path: string) => Promise<QaapGitFileDiffResponse | undefined>;
    update: () => void;
    scheduleCoalescedUpdate: () => void;
    dispose: () => void;
}

function makeFiles(count: number, linesPerFile: number): QaapGitChangedFile[] {
    return Array.from({ length: count }, (_, i) => ({
        path: `src/file-${i}.ts`,
        status: 'M',
        adds: linesPerFile,
        dels: 0,
        staged: false,
    }));
}

async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 10; i++) {
        await new Promise<void>(resolve => setImmediate(resolve));
    }
}

function createProbe(files: QaapGitChangedFile[]): { probe: ExpandProbe; fetched: string[] } {
    const widget = new QaapDiffReviewWidget() as unknown as ExpandProbe;
    const fetched: string[] = [];
    Object.assign(widget, {
        rootFsPath: '/workspace/repo',
        files,
        update: () => { /* no DOM needed for state assertions */ },
        scheduleCoalescedUpdate: () => { /* no DOM needed for state assertions */ },
        fetchFileDiff: async (path: string): Promise<QaapGitFileDiffResponse> => {
            fetched.push(path);
            return { path, kind: 'text', binary: false, hunks: [] };
        },
    });
    return { probe: widget, fetched };
}

describe('QaapDiffReviewWidget expansion budget', () => {
    it('expands all files for a small diff without setting the cap flag', async () => {
        const { probe, fetched } = createProbe(makeFiles(3, 20));
        try {
            probe.seedAgentFileAccordionDefaults();
            expect([...probe.expandedAgentFiles]).to.deep.equal(['src/file-0.ts']);
            await probe.loadAgentFileDiffs([...probe.expandedAgentFiles]);
            expect(fetched).to.deep.equal(['src/file-0.ts']);

            probe.onExpandAllFiles();
            await flushMicrotasks();
            expect(probe.agentExpandAllCapped).to.equal(false);
            expect([...probe.expandedAgentFiles]).to.deep.equal(['src/file-0.ts', 'src/file-1.ts', 'src/file-2.ts']);
            expect(fetched).to.deep.equal(['src/file-0.ts', 'src/file-1.ts', 'src/file-2.ts']);
        } finally {
            probe.dispose();
        }
    });

    it('caps Expand all on 200x100L and loads collapsed files only on demand', async () => {
        const { probe, fetched } = createProbe(makeFiles(200, 100));
        const expectedCount = Math.floor(MAX_AUTO_EXPANDED_LINES / 100);
        try {
            probe.seedAgentFileAccordionDefaults();
            await probe.loadAgentFileDiffs([...probe.expandedAgentFiles]);
            expect(fetched).to.deep.equal(['src/file-0.ts']);

            probe.onExpandAllFiles();
            await flushMicrotasks();
            expect(probe.agentExpandAllCapped).to.equal(true);
            expect(probe.expandedAgentFiles.size).to.equal(expectedCount);
            expect(fetched).to.have.length(expectedCount);
            expect(probe.expandedAgentFiles.has('src/file-150.ts')).to.equal(false);
            expect(fetched).to.not.include('src/file-150.ts');

            probe.onToggleAgentFile('src/file-150.ts');
            await flushMicrotasks();
            expect(probe.expandedAgentFiles.has('src/file-150.ts')).to.equal(true);
            expect(fetched).to.include('src/file-150.ts');

            probe.onCollapseAllFiles();
            expect(probe.agentExpandAllCapped).to.equal(false);
            expect(probe.expandedAgentFiles.size).to.equal(0);
        } finally {
            probe.dispose();
        }
    });

    it('caps Expand all on 20x400L at the first file', async () => {
        const { probe, fetched } = createProbe(makeFiles(20, 400));
        try {
            probe.seedAgentFileAccordionDefaults();
            await probe.loadAgentFileDiffs([...probe.expandedAgentFiles]);
            probe.onExpandAllFiles();
            await flushMicrotasks();
            expect(probe.agentExpandAllCapped).to.equal(true);
            expect([...probe.expandedAgentFiles]).to.deep.equal(['src/file-0.ts']);
            expect(fetched).to.deep.equal(['src/file-0.ts']);
        } finally {
            probe.dispose();
        }
    });
});
