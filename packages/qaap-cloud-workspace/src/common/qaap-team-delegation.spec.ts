// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { appendTeamDelegationToPrompt, buildNamedTeamPromptBlock, buildTeamDelegationPromptBlock } from './qaap-team-delegation';

describe('buildTeamDelegationPromptBlock', () => {
    it('lists available agents except shell', () => {
        const block = buildTeamDelegationPromptBlock(['qaiq', 'codex', 'shell']);
        expect(block).to.include('qaap-task');
        expect(block).to.include('qaiq, codex');
        expect(block).to.include('2-4 disjoint READ-ONLY sub-tasks');
        expect(block).to.include('automatically starts a synthesis turn');
        expect(block).not.to.include('shell');
    });

    it('omits agent hint when only shell is available', () => {
        const block = buildTeamDelegationPromptBlock(['shell']);
        expect(block).to.include('qaap-task');
        expect(block).not.to.include('--agent values');
    });
});

describe('appendTeamDelegationToPrompt', () => {
    it('prepends delegation instructions for agent prompts', () => {
        const result = appendTeamDelegationToPrompt('Fix the bug', 'qaiq', ['qaiq']);
        expect(result).to.include('[Team delegation — qaap-task]');
        expect(result).to.include('Fix the bug');
    });

    it('leaves shell commands unchanged', () => {
        expect(appendTeamDelegationToPrompt('npm test', 'shell', ['qaiq'])).to.equal('npm test');
    });
});

describe('buildNamedTeamPromptBlock', () => {
    const astra = { label: 'GPT-6.3-Astra', agentId: 'codex', model: { provider: 'openai' as const, vendor: 'codex', modelId: 'gpt-6.3-astra' } };

    it('names each agent once, with what qaaq_delegate needs', () => {
        const block = buildNamedTeamPromptBlock([astra, { label: 'Claude Code', agentId: 'claude' }, astra]);
        expect(block.match(/^- .*$/gm)).to.deep.equal(['- "GPT-6.3-Astra": agent "codex", model "gpt-6.3-astra"', '- "Claude Code": agent "claude"']);
    });

    it('has the agent say so when it cannot start them', () => {
        const block = buildNamedTeamPromptBlock([astra], false);
        expect(block).to.contain('GPT-6.3-Astra').and.contain('Say so first').and.not.contain('qaaq_delegate');
    });
});
