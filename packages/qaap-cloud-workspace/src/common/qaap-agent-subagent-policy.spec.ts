// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    buildAgentDirectExecutionPromptBlock,
    buildSubagentDeniedMessage,
    extractRequestedSkillName,
    extractRequestedSubagentType,
    isKnownUnavailableSkillName,
    isKnownUnavailableSubagentType,
} from './qaap-agent-subagent-policy';
import { buildQaiqAutoDeniedToolMessage } from './qaap-qaiq-control-auto-response';

describe('qaap-agent-subagent-policy', () => {

    it('extractRequestedSubagentType reads subagent_type from tool input', () => {
        expect(extractRequestedSubagentType({ subagent_type: 'web-dev' })).to.equal('web-dev');
        expect(extractRequestedSubagentType({ agentType: 'explore' })).to.equal('explore');
    });

    it('isKnownUnavailableSubagentType flags common hallucinated types', () => {
        expect(isKnownUnavailableSubagentType('web-dev')).to.equal(true);
        expect(isKnownUnavailableSubagentType('react-debug')).to.equal(true);
        expect(isKnownUnavailableSubagentType('explore')).to.equal(false);
    });

    it('buildSubagentDeniedMessage names unavailable subagent types explicitly', () => {
        const message = buildSubagentDeniedMessage('Agent', { subagent_type: 'web-dev' });
        expect(message).to.include('web-dev');
        expect(message).to.include('verification');
        expect(message).to.include('Do not retry Agent');
    });

    it('buildSubagentDeniedMessage allows Agent with verification subagent_type', () => {
        const message = buildSubagentDeniedMessage('Agent', { subagent_type: 'verification' });
        expect(message).to.equal('');
    });

    it('buildQaiqAutoDeniedToolMessage delegates to subagent policy', () => {
        expect(buildQaiqAutoDeniedToolMessage('Task', { subagent_type: 'react-debug' }))
            .to.include('react-debug');
    });

    it('buildSubagentDeniedMessage names unavailable Skill lookups explicitly', () => {
        const message = buildSubagentDeniedMessage('Skill', { skill: 'claude-code-guide' });
        expect(message).to.include('claude-code-guide');
        expect(message).to.include('do not retry Skill');
    });

    it('buildSubagentDeniedMessage blocks AskUserQuestion in VPS runs', () => {
        const message = buildSubagentDeniedMessage('AskUserQuestion', { questions: 'pick a color' });
        expect(message).to.include('AskUserQuestion');
        expect(message).to.include('do not retry AskUserQuestion');
    });

    it('buildSubagentDeniedMessage blocks Theia Coder tools', () => {
        const message = buildSubagentDeniedMessage('qaap_bootstrap_install');
        expect(message).to.include('Theia Coder');
        expect(message).to.include('qaap_bootstrap_install');
    });

    it('extractRequestedSkillName reads skill from tool input', () => {
        expect(extractRequestedSkillName({ skillName: 'react-doctor' })).to.equal('react-doctor');
        expect(isKnownUnavailableSkillName('claude-code-guide')).to.equal(true);
    });

    it('forbids AskUserQuestion unless the turn can show questions, and then sets its limits', () => {
        const closed = buildAgentDirectExecutionPromptBlock();
        expect(closed).to.include('Never call AskUserQuestion');
        const open = buildAgentDirectExecutionPromptBlock({ agentQuestions: true });
        expect(open).to.include('AskUserQuestion IS available in this turn');
        expect(open).to.include('Never ask for secrets');
        expect(open).not.to.include('Never call AskUserQuestion');
    });

});
