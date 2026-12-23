// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { selectFallbackHarnessForFailedTurn, type QaapFallbackHarnessCandidate } from './qaap-harness-handoff-fallback';

describe('selectFallbackHarnessForFailedTurn', () => {
    const baseCatalog: readonly QaapFallbackHarnessCandidate[] = [
        { id: 'claude', label: 'Claude Code', available: true, session: 'signed-in' },
        { id: 'codex', label: 'Codex', available: true, session: 'signed-in' },
        { id: 'antigravity', label: 'Antigravity', available: true, session: 'signed-in' },
        { id: 'shell', label: 'Terminal', available: true },
        { id: 'theia-coder', label: 'Coder', available: true },
    ];

    it('recommends Codex when Claude Code hits a limit', () => {
        expect(selectFallbackHarnessForFailedTurn({
            failedAgentId: 'claude',
            agents: baseCatalog,
        })).to.deep.equal({ agentId: 'codex', label: 'Codex' });
    });

    it('recommends Claude Code when Codex hits a limit', () => {
        expect(selectFallbackHarnessForFailedTurn({
            failedAgentId: 'codex',
            agents: baseCatalog,
        })).to.deep.equal({ agentId: 'claude', label: 'Claude Code' });
    });

    it('skips signed-out, disabled, unavailable, and non-coding harnesses', () => {
        const agents: readonly QaapFallbackHarnessCandidate[] = [
            { id: 'claude', label: 'Claude Code', available: true, session: 'signed-in' },
            { id: 'codex', label: 'Codex', available: true, session: 'signed-out' },
            { id: 'antigravity', label: 'Antigravity', available: false, session: 'signed-in' },
            { id: 'copilot', label: 'GitHub Copilot', available: true, session: 'signed-in' },
            { id: 'opencode', label: 'OpenCode', available: true, session: 'signed-in' },
            { id: 'shell', label: 'Terminal', available: true },
        ];
        expect(selectFallbackHarnessForFailedTurn({
            failedAgentId: 'claude',
            agents,
            disabledHarnessIds: new Set(['copilot']),
        })).to.deep.equal({ agentId: 'opencode', label: 'OpenCode' });
    });

    it('prefers a confirmed signed-in harness over an unprobed unknown-session harness', () => {
        const agents: readonly QaapFallbackHarnessCandidate[] = [
            { id: 'claude', label: 'Claude Code', available: true, session: 'signed-in' },
            { id: 'codex', label: 'Codex', available: true, session: 'unknown' },
            { id: 'opencode', label: 'OpenCode', available: true, session: 'signed-in' },
        ];
        expect(selectFallbackHarnessForFailedTurn({
            failedAgentId: 'claude',
            agents,
        })).to.deep.equal({ agentId: 'opencode', label: 'OpenCode' });
    });

    it('returns undefined when no other ready coding harness exists', () => {
        const agents: readonly QaapFallbackHarnessCandidate[] = [
            { id: 'claude', label: 'Claude Code', available: true, session: 'signed-in' },
            { id: 'codex', label: 'Codex', available: true, session: 'signed-out' },
            { id: 'shell', label: 'Terminal', available: true },
            { id: 'theia-coder', label: 'Coder', available: true },
        ];
        expect(selectFallbackHarnessForFailedTurn({
            failedAgentId: 'claude',
            agents,
        })).to.equal(undefined);
    });

    it('does not offer an agent that is out of quota too, until its reset', () => {
        const agents = [
            { id: 'claude', label: 'Claude Code' },
            { id: 'codex', label: 'Codex', session: 'signed-in' as const, limitResetAt: Date.now() + 60_000 },
            { id: 'opencode', label: 'OpenCode', session: 'signed-in' as const },
        ];
        expect(selectFallbackHarnessForFailedTurn({ failedAgentId: 'claude', agents })?.agentId).to.equal('opencode');
        const reset = agents.map(agent => ({ ...agent, limitResetAt: Date.now() - 1 }));
        expect(selectFallbackHarnessForFailedTurn({ failedAgentId: 'claude', agents: reset })?.agentId).to.equal('codex');
    });
});
