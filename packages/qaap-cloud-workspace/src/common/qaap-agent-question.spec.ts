// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    agentQuestionTimeoutMessage,
    buildAgentQuestionUpdatedInput,
    parseAgentQuestionInput,
    sanitizeAgentQuestionText,
} from './qaap-agent-question';

const INPUT = {
    questions: [
        {
            header: 'Migración',
            question: '¿La aplico yo cuando esté lista?',
            multiSelect: false,
            options: [
                { label: 'Sí, aplícala y despliega (Recommended)', description: 'Aplico la migración y hago push.' },
                { label: 'Solo commit', description: 'Dejo la migración en commits locales.' },
            ],
        },
        {
            question: 'Which checks?',
            multiSelect: true,
            options: [{ label: 'Lint' }, { label: 'Tests' }, { label: 'Build' }],
        },
    ],
};

describe('qaap agent questions (AskUserQuestion)', () => {

    it('parses questions for display', () => {
        const parsed = parseAgentQuestionInput(INPUT);
        expect(parsed.ok).to.equal(true);
        if (parsed.ok) {
            expect(parsed.questions).to.have.length(2);
            expect(parsed.questions[0]).to.deep.include({ header: 'Migración', multiSelect: false });
            expect(parsed.questions[1].options.map(option => option.label)).to.deep.equal(['Lint', 'Tests', 'Build']);
        }
    });

    it('refuses malformed calls instead of showing them', () => {
        expect(parseAgentQuestionInput(undefined).ok).to.equal(false);
        expect(parseAgentQuestionInput({ questions: [] }).ok).to.equal(false);
        expect(parseAgentQuestionInput({ questions: [{ question: 'Q', options: [{ label: 'only one' }] }] }).ok).to.equal(false);
        expect(parseAgentQuestionInput({ questions: [{ question: 'Q', options: [{ label: 'a' }, { label: 'a' }] }] }).ok).to.equal(false);
        const five = Array.from({ length: 5 }, (_, index) => ({ question: `Q${index}`, options: [{ label: 'a' }, { label: 'b' }] }));
        expect(parseAgentQuestionInput({ questions: five }).ok).to.equal(false);
        expect(parseAgentQuestionInput({ questions: [{ question: 'Q', options: [{ label: 'a' }, { label: 'b' }] },
            { question: 'Q', options: [{ label: 'a' }, { label: 'b' }] }] }).ok).to.equal(false);
    });

    it('strips control, zero-width and bidi characters from display text', () => {
        expect(sanitizeAgentQuestionText('a‮b​c\u0007d', 50)).to.equal('abcd');
        expect(sanitizeAgentQuestionText('x'.repeat(20), 10)).to.have.length(10);
    });

    it('maps answers back to the exact question texts the harness sent', () => {
        const result = buildAgentQuestionUpdatedInput(INPUT, [
            { selected: ['Solo commit'] },
            { selected: ['Lint', 'Tests'], other: 'and e2e' },
        ]);
        expect(result.ok).to.equal(true);
        if (result.ok) {
            expect(result.updatedInput.questions).to.equal(INPUT.questions);
            expect(result.updatedInput.answers).to.deep.equal({
                '¿La aplico yo cuando esté lista?': 'Solo commit',
                'Which checks?': ['Lint', 'Tests', 'and e2e'],
            });
        }
    });

    it('accepts a free-text answer in place of an option', () => {
        const result = buildAgentQuestionUpdatedInput(INPUT, [{ selected: [], other: 'Aplícala pero no despliegues' }, { selected: ['Build'] }]);
        expect(result.ok && result.updatedInput.answers).to.deep.equal({
            '¿La aplico yo cuando esté lista?': 'Aplícala pero no despliegues',
            'Which checks?': ['Build'],
        });
    });

    it('rejects answers that were not offered, missing, or ambiguous', () => {
        expect(buildAgentQuestionUpdatedInput(INPUT, [{ selected: ['Drop the database'] }, { selected: ['Lint'] }]).ok).to.equal(false);
        expect(buildAgentQuestionUpdatedInput(INPUT, [{ selected: ['Solo commit'] }]).ok).to.equal(false);
        expect(buildAgentQuestionUpdatedInput(INPUT, [{ selected: [] }, { selected: ['Lint'] }]).ok).to.equal(false);
        expect(buildAgentQuestionUpdatedInput(INPUT, [{ selected: ['Solo commit'], other: 'both' }, { selected: ['Lint'] }]).ok).to.equal(false);
        expect(buildAgentQuestionUpdatedInput(INPUT, [{ selected: [42 as unknown as string] }, { selected: ['Lint'] }]).ok).to.equal(false);
        expect(buildAgentQuestionUpdatedInput(INPUT, undefined).ok).to.equal(false);
    });

    it('caps free-text answers', () => {
        const result = buildAgentQuestionUpdatedInput(INPUT, [{ selected: [], other: 'x'.repeat(5000) }, { selected: ['Lint'] }]);
        expect(result.ok).to.equal(false);
    });

    it('tells the agent nobody answered when the question times out', () => {
        expect(agentQuestionTimeoutMessage(15 * 60 * 1000)).to.match(/^No response after 15 min/);
    });
});
