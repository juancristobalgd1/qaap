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
        let offered: StickyComposerMentionAgent[];
        let loading: boolean;
        let loaded: () => void;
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
            offered = agents;
            loading = false;
            const inputWrap = document.createElement('div');
            input = document.createElement('textarea');
            inputWrap.append(input);
            document.body.append(inputWrap);
            const ui = attachStickyComposerMentionUi({
                inputWrap,
                input,
                getMentionOptions: () => buildStickyComposerMentionOptions(offered, undefined),
                isMentionLoading: () => loading,
                subscribeOptionsChanged: listener => {
                    loaded = listener;
                    return { dispose: () => undefined };
                },
                getVariableOptions: () => buildStickyComposerPullRequestOptions(
                    { kind: 'ready', pullRequests: [{ number: 872, title: 'Reconcile', state: 'merged' }] }, { owner: 'o', name: 'r' }),
                onDraftChange: () => undefined,
                mentionButtonTitle: 'Mention',
                onOpenPullRequest: pullRequest => { opened.push(pullRequest.number); },
            });
            dispose = () => { ui.dispose(); inputWrap.remove(); };
        });

        afterEach(() => dispose());

        const focused = (): string | null | undefined => document.querySelector('.theia-mod-focused .theia-mobile-projects-sticky-composer-mention-option-label')?.textContent;
        const key = (name: string): void => { input.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })); };

        it('shows every agent at a glance and unfolds the models of one, by click or by arrow', () => {
            type('@');
            expect(labels()).to.deep.equal(['Antigravity', 'Codex']);
            expect([...document.querySelectorAll('.theia-mobile-projects-sticky-composer-mention-models')].map(node => node.textContent)).to.deep.equal(['1 model', '6 models']);
            expect(focused(), 'what Enter picks').to.equal('Antigravity');
            press('.theia-mobile-projects-sticky-composer-mention-models');
            expect(labels()).to.deep.equal(['Antigravity', 'Gemini Neon', 'Codex']);
            key('ArrowLeft');
            expect(labels()).to.deep.equal(['Antigravity', 'Codex']);
            key('ArrowDown');
            key('ArrowRight');
            expect(labels()).to.have.length(8);
            expect(focused()).to.equal('Codex');
        });

        it('offers first who was mentioned last', () => {
            type('@neon');
            key('Enter');
            type('@');
            expect(labels()).to.deep.equal(['Gemini Neon', 'Antigravity', 'Codex']);
            expect([...document.querySelectorAll('.theia-mobile-projects-sticky-composer-mention-heading')].map(node => node.textContent)).to.deep.equal(['Recent', 'Agents']);
            key('Enter');
            expect(QaapComposerInlineTokens.toSentDraft(input.value).mention?.model?.modelId).to.equal('neon');
        });

        it('takes a name of several words, and lets go when it is no longer one', () => {
            type('ask @gemini n');
            expect(labels()).to.deep.equal(['Gemini Neon']);
            key('Enter');
            expect(input.value).to.equal(`ask ${QaapComposerInlineTokens.mentionText('Gemini Neon')} `);
            type('ask @gemini neon');
            expect(labels(), 'the whole name').to.deep.equal(['Gemini Neon']);
            type('ask @gemini to look');
            expect(document.querySelector<HTMLElement>('.theia-mobile-projects-sticky-composer-mention-popover')!.hidden).to.equal(true);
        });

        it('waits for a name whose harness has not answered yet, and Enter does not send half of it', () => {
            const popover = (): HTMLElement => document.querySelector<HTMLElement>('.theia-mobile-projects-sticky-composer-mention-popover')!;
            const enter = (): boolean => input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            offered = agents.map(agent => ({ ...agent, models: undefined }));
            loading = true;
            input.focus();
            type('ask @gemini');
            expect(popover().textContent).to.contain('Loading models');
            expect(enter(), 'held').to.equal(false);
            offered = agents;
            loaded();
            expect(labels()).to.deep.equal(['Gemini Neon']);
            key('Escape');
            loaded();
            expect(popover().hidden, 'closed by the user').to.equal(true);
            loading = false;
            type('ask @nobody');
            expect(popover().hidden).to.equal(true);
            expect(enter(), 'nothing to wait for').to.equal(true);
        });

        it('sends to a harness its first model when none was chosen for it', () => {
            type('@codex');
            key('Enter');
            expect(QaapComposerInlineTokens.toSentDraft(input.value).mention).to.deep.include({ agentId: 'codex', firstModel: { provider: 'openai', vendor: 'v', modelId: 'gpt-a' } });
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
