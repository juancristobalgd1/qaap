// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    applyStickyComposerToken,
    buildStickyComposerMentionOptions,
    buildStickyComposerSkillOptions,
    buildStickyComposerVariableOptions,
    filterTokenOptions,
    findActiveComposerToken,
    findActiveTokenQuery,
    attachStickyComposerMentionUi,
    formatVariableInsertBody,
    type StickyComposerMentionAgent,
} from './qaap-sticky-composer-mention';
import { QaapComposerInlineTokens } from './qaap-composer-inline-tokens';
import { buildStickyComposerPullRequestOptions } from './qaap-sticky-composer-pull-request-options';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

describe('qaap-sticky-composer-mention', () => {

    it('findActiveTokenQuery detects @, #, and / fragments at caret', () => {
        expect(findActiveTokenQuery('hello @qai', 10, '@')).to.deep.equal({ start: 6, query: 'qai' });
        expect(findActiveTokenQuery('ctx #file', 9, '#')).to.deep.equal({ start: 4, query: 'file' });
        expect(findActiveTokenQuery('run /react-doc', 14, '/')).to.deep.equal({ start: 4, query: 'react-doc' });
        expect(findActiveTokenQuery('/', 1, '/')).to.deep.equal({ start: 0, query: '' });
        expect(findActiveComposerToken('/', 1)).to.deep.equal({ start: 0, query: '', trigger: '/' });
        expect(findActiveTokenQuery('foo@bar', 7, '@')).to.be.undefined;
        expect(findActiveTokenQuery('@codex run', 7, '@')).to.be.undefined;
        expect(findActiveTokenQuery('hello @qai, there', 11, '@')).to.be.undefined;
    });

    it('findActiveComposerToken prefers the rightmost active trigger', () => {
        expect(findActiveComposerToken('ask @qai #wor', 14)).to.deep.equal({
            start: 9,
            query: 'wor',
            trigger: '#',
        });
    });

    it('formatVariableInsertBody matches chat completion rules', () => {
        expect(formatVariableInsertBody({ id: 'x', name: 'workspace', description: '' }))
            .to.equal('workspace ');
        expect(formatVariableInsertBody({
            id: 'x',
            name: 'file',
            description: '',
            args: [{ name: 'path', description: 'path' }],
        })).to.equal('file:');
    });

    it('filterTokenOptions matches id, label, and body prefixes', () => {
        const agents = buildStickyComposerMentionOptions(
            [{ id: 'qaiq', label: 'QAIQ' }],
            { name: 'Coder' },
        );
        expect(filterTokenOptions(agents, 'qa').map(o => o.id)).to.deep.equal(['qaiq']);
        const vars = buildStickyComposerVariableOptions([
            { id: 'v1', name: 'workspace', description: 'Workspace files' },
        ]);
        expect(filterTokenOptions(vars, 'work').map(o => o.id)).to.deep.equal(['workspace']);
    });

    it('buildStickyComposerSkillOptions maps skills to slash tokens', () => {
        const skills = buildStickyComposerSkillOptions([
            { name: 'react-doctor', description: 'Scan React code' },
        ]);
        expect(skills).to.deep.equal([{
            id: 'react-doctor',
            label: 'react-doctor',
            trigger: '/',
            insertBody: 'react-doctor ',
            insertText: '/\u2007\u202f\u202f\u202freact-doctor ',
            description: 'Scan React code',
        }]);
    });

    it('applyStickyComposerToken replaces active fragment or inserts at caret', () => {
        const mention = { id: 'qaiq', label: 'QAIQ', trigger: '@' as const, insertBody: 'qaiq ' };
        expect(applyStickyComposerToken('fix @qa', 7, mention)).to.deep.equal({
            value: 'fix @qaiq ',
            caret: 10,
        });
        const variable = { id: 'workspace', label: 'Workspace', trigger: '#' as const, insertBody: 'workspace ' };
        expect(applyStickyComposerToken('see #wor', 8, variable)).to.deep.equal({
            value: 'see #workspace ',
            caret: 15,
        });
        const skill = { id: 'react-doctor', label: 'react-doctor', trigger: '/' as const, insertBody: 'react-doctor ' };
        expect(applyStickyComposerToken('run /rea', 8, skill)).to.deep.equal({
            value: 'run /react-doctor ',
            caret: 18,
        });
    });

    describe('menu', () => {
        useSuiteJSDOM();

        const model = (modelId: string, label: string, available?: boolean): NonNullable<StickyComposerMentionAgent['models']>[number] =>
            ({ provider: 'openai', vendor: 'v', modelId, label, available });
        const agents: StickyComposerMentionAgent[] = [
            { id: 'antigravity', label: 'Antigravity', models: [model('neon', 'Gemini Neon'), model('locked', 'Gemini Locked', false)] },
            { id: 'codex', label: 'Codex', models: ['a', 'b', 'c', 'd', 'e', 'f'].map(id => model(`gpt-${id}`, `GPT ${id}`)) },
        ];

        let input: HTMLTextAreaElement;
        let opened: number[];
        let dispose: () => void;

        const labels = (): string[] => [...document.querySelectorAll('.theia-mobile-projects-sticky-composer-mention-option-label')].map(node => node.textContent!);
        const type = (value: string): void => {
            input.value = value;
            input.setSelectionRange(value.length, value.length);
            input.dispatchEvent(new window.Event('input'));
        };
        const press = (selector: string): void => {
            document.querySelector<HTMLElement>(selector)!.click();
        };

        beforeEach(() => {
            QaapComposerInlineTokens.resetPicks();
            window.localStorage?.clear();
            opened = [];
            const inputWrap = document.createElement('div');
            input = document.createElement('textarea');
            inputWrap.append(input);
            document.body.append(inputWrap);
            const ui = attachStickyComposerMentionUi({
                inputWrap,
                input,
                getMentionOptions: () => buildStickyComposerMentionOptions(agents, undefined),
                getVariableOptions: () => buildStickyComposerPullRequestOptions(
                    { kind: 'ready', pullRequests: [{ number: 872, title: 'Reconcile', state: 'merged' }] }, { owner: 'o', name: 'r' }),
                onDraftChange: () => undefined,
                mentionButtonTitle: 'Mention',
                onOpenPullRequest: pullRequest => { opened.push(pullRequest.number); },
            });
            dispose = () => { ui.dispose(); inputWrap.remove(); };
        });

        afterEach(() => dispose());

        it('lists each harness with the models it can run, folding a long list', () => {
            type('@');
            expect(labels()).to.deep.equal(['Antigravity', 'Gemini Neon', 'Codex', 'GPT a', 'GPT b', 'GPT c', 'GPT d']);
            press('.theia-mobile-projects-sticky-composer-mention-more');
            expect(labels().slice(-2)).to.deep.equal(['GPT e', 'GPT f']);
        });

        it('finds a folded model, and every model of a harness by its name', () => {
            type('ask @gpt-f');
            expect(labels()).to.deep.equal(['GPT f']);
            type('ask @antig');
            expect(labels()).to.deep.equal(['Antigravity', 'Gemini Neon']);
        });

        it('mentions a model by its name and sends its harness and model', () => {
            type('ask @neon');
            press('.theia-mobile-projects-sticky-composer-mention-option');
            expect(input.value).to.equal(`ask ${QaapComposerInlineTokens.mentionText('Gemini Neon')} `);
            const sent = QaapComposerInlineTokens.toSentDraft(input.value);
            expect(sent.text).to.equal('ask @antigravity');
            expect(sent.mention?.model?.modelId).to.equal('neon');
        });

        it('mentions a pull request from its row and opens it, without mentioning it, from the side button', () => {
            type('see #87');
            press('.theia-mobile-projects-sticky-composer-mention-aside');
            expect(opened).to.deep.equal([872]);
            expect(input.value).to.equal('see #87');
            type('see #872');
            press('.theia-mobile-projects-sticky-composer-mention-option');
            expect(input.value).to.equal(`see ${QaapComposerInlineTokens.pullRequestText(872)} `);
            expect(opened).to.deep.equal([872]);
        });
    });
});
