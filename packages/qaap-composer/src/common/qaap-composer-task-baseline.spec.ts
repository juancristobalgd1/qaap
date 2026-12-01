// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    clearComposerTaskBaselines,
    rememberComposerTaskBaseline,
    resolveComposerTaskBaseline,
} from './qaap-composer-task-baseline';

describe('qaap-composer-task-baseline', () => {
    const original = 'f'.repeat(40);
    const advanced = 'a'.repeat(40);
    const summary = { id: 'task-1', baselineCommit: original };
    const conversation = {
        id: 'task-1',
        messages: [{ id: 'u1', role: 'user' }],
        checkpoints: [{ messageId: 'u1', commit: original, kind: 'pre-turn' as const }],
    };

    afterEach(() => clearComposerTaskBaselines());

    it('uses the summary baseline before any commit', () => {
        expect(resolveComposerTaskBaseline(summary, undefined)).to.equal(original);
        expect(resolveComposerTaskBaseline(summary, conversation)).to.equal(original);
    });

    it('sends the baseline the last commit answered, not the stale mount-time summary one', () => {
        rememberComposerTaskBaseline('task-1', advanced);
        expect(resolveComposerTaskBaseline(summary, conversation)).to.equal(advanced);
        expect(resolveComposerTaskBaseline({ id: 'task-2', baselineCommit: original }, undefined)).to.equal(original);
    });

    it('reads a baseline persisted on the loaded conversation (after a reload)', () => {
        expect(resolveComposerTaskBaseline(summary, { ...conversation, taskBaselineCommit: advanced })).to.equal(advanced);
        // A conversation of another task never decides this one's baseline.
        expect(resolveComposerTaskBaseline(summary, { ...conversation, id: 'task-2', taskBaselineCommit: advanced })).to.equal(original);
    });

    it('lets a newer persisted baseline (another tab committed) win over the remembered one', () => {
        const persistedBefore = 'c'.repeat(40);
        const otherTab = 'd'.repeat(40);
        rememberComposerTaskBaseline('task-1', advanced, persistedBefore);
        // Until the conversation changes, the remembered answer is the newest.
        expect(resolveComposerTaskBaseline(summary, { ...conversation, taskBaselineCommit: persistedBefore })).to.equal(advanced);
        // Another tab committed: the loaded conversation now carries its baseline.
        expect(resolveComposerTaskBaseline(summary, { ...conversation, taskBaselineCommit: otherTab })).to.equal(otherTab);
        // The stale remembered entry is retired, not resurrected when the conversation is not loaded.
        expect(resolveComposerTaskBaseline(summary, undefined)).to.equal(original);
    });

    it('ignores an answer that is not a commit id', () => {
        rememberComposerTaskBaseline('task-1', 'not-a-sha');
        rememberComposerTaskBaseline('task-1', undefined);
        expect(resolveComposerTaskBaseline(summary, undefined)).to.equal(original);
    });
});
