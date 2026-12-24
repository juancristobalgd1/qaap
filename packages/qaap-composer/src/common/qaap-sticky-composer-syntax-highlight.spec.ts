// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { attachStickyComposerSyntaxHighlight } from './qaap-sticky-composer-syntax-highlight';
import { QaapComposerInlineTokens } from './qaap-composer-inline-tokens';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

describe('qaap-sticky-composer-syntax-highlight', () => {

    useSuiteJSDOM();

    it('highlights known /skill-name tokens in the mirror layer', () => {
        const inputEditor = document.createElement('div');
        const input = document.createElement('textarea');
        inputEditor.append(input);
        document.body.append(inputEditor);

        const ui = attachStickyComposerSyntaxHighlight({
            inputEditor,
            input,
            getSkillNames: () => ['react-doctor'],
        });

        input.value = 'please /react-doctor review this';
        ui.refresh();

        const highlight = inputEditor.querySelector('.theia-mobile-projects-sticky-composer-input-highlight');
        expect(highlight?.innerHTML).to.contain('theia-mod-token-skill');
        expect(highlight?.textContent).to.contain('/react-doctor');
    });

    it('highlights known slash commands in the mirror layer', () => {
        const inputEditor = document.createElement('div');
        const input = document.createElement('textarea');
        inputEditor.append(input);
        document.body.append(inputEditor);

        const ui = attachStickyComposerSyntaxHighlight({
            inputEditor,
            input,
            getSlashCommandNames: () => ['loop'],
        });

        input.value = '/loop run this until it passes';
        ui.refresh();

        const highlight = inputEditor.querySelector('.theia-mobile-projects-sticky-composer-input-highlight');
        expect(highlight?.innerHTML).to.contain('theia-mod-token-slash-command');
        expect(highlight?.textContent).to.contain('/loop');
    });

    it('prefers skill highlighting when a token is also listed as a slash command', () => {
        const inputEditor = document.createElement('div');
        const input = document.createElement('textarea');
        inputEditor.append(input);
        document.body.append(inputEditor);

        const ui = attachStickyComposerSyntaxHighlight({
            inputEditor,
            input,
            getSkillNames: () => ['karpathy-skills'],
            // Slash menu also lists skills; those must not steal the chip class.
            getSlashCommandNames: () => ['karpathy-skills', 'fork'],
        });

        input.value = '/karpathy-skills';
        ui.refresh();

        const highlight = inputEditor.querySelector('.theia-mobile-projects-sticky-composer-input-highlight');
        expect(highlight?.innerHTML).to.contain('theia-mod-token-skill');
        expect(highlight?.innerHTML).not.to.contain('theia-mod-token-slash-command');
    });

    it('clears the mirror layer when the textarea value is cleared programmatically', () => {
        const inputEditor = document.createElement('div');
        const input = document.createElement('textarea');
        inputEditor.append(input);
        document.body.append(inputEditor);

        const ui = attachStickyComposerSyntaxHighlight({
            inputEditor,
            input,
            getSkillNames: () => ['react-doctor'],
        });

        ui.syncInputValue('Interfaz cli terminal');
        const highlight = inputEditor.querySelector('.theia-mobile-projects-sticky-composer-input-highlight');
        expect(highlight?.textContent).to.contain('Interfaz cli terminal');

        ui.syncInputValue('');
        expect(input.value).to.equal('');
        expect(highlight?.textContent).to.equal('');
    });

    it('keeps the textarea caret-only and disables spellcheck while attached', () => {
        const inputEditor = document.createElement('div');
        const input = document.createElement('textarea');
        input.spellcheck = true;
        inputEditor.append(input);
        document.body.append(inputEditor);

        const ui = attachStickyComposerSyntaxHighlight({
            inputEditor,
            input,
            getSkillNames: () => ['karpathy-skills'],
        });

        expect(input.classList.contains('theia-mod-highlight-input')).to.equal(true);
        expect(input.spellcheck).to.equal(false);

        ui.dispose();
        expect(input.classList.contains('theia-mod-highlight-input')).to.equal(false);
        expect(input.spellcheck).to.equal(true);
    });

    it('paints mentions, pull requests and files with their icon and keeps the text of the textarea', () => {
        QaapComposerInlineTokens.rememberPick({ label: 'Gemini Neon', agentId: 'antigravity' });
        const inputEditor = document.createElement('div');
        const input = document.createElement('textarea');
        inputEditor.append(input);
        document.body.append(inputEditor);
        input.value = `${QaapComposerInlineTokens.mentionText('Gemini Neon')} see ${QaapComposerInlineTokens.pullRequestText(872)} and `
            + `${QaapComposerInlineTokens.fileText('image.png')} <b>`;
        const ui = attachStickyComposerSyntaxHighlight({
            inputEditor, input, getFileNames: () => ['image.png'], getPullRequestState: () => 'merged',
        });
        const highlight = inputEditor.querySelector('.theia-mobile-projects-sticky-composer-input-highlight')!;
        expect(highlight.textContent).to.equal(input.value);
        expect(highlight.querySelector('.theia-mod-token-agent .theia-qaap-agent-brand-icon')).to.not.equal(null);
        expect(highlight.querySelector('.theia-mod-token-pull-request.theia-mod-pr-merged .codicon-git-merge')).to.not.equal(null);
        expect(highlight.querySelector('.theia-mod-token-file .codicon-file-media')).to.not.equal(null);
        ui.dispose();
    });

    it('selects a whole mention on Backspace, and leaves ordinary text alone', () => {
        const inputEditor = document.createElement('div');
        const input = document.createElement('textarea');
        inputEditor.append(input);
        document.body.append(inputEditor);
        const token = QaapComposerInlineTokens.pullRequestText(872);
        input.value = `see ${token} ok`;
        const ui = attachStickyComposerSyntaxHighlight({ inputEditor, input });
        const backspaceAt = (caret: number): [number, number] => {
            input.setSelectionRange(caret, caret);
            input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Backspace' }));
            return [input.selectionStart, input.selectionEnd];
        };
        expect(backspaceAt(4 + token.length)).to.deep.equal([4, 4 + token.length]);
        expect(backspaceAt(input.value.length)).to.deep.equal([input.value.length, input.value.length]);
        ui.dispose();
    });

    it('paints a skill, a plugin and a server as an icon and a name, and one Backspace takes each out', () => {
        const inputEditor = document.createElement('div');
        const input = document.createElement('textarea');
        inputEditor.append(input);
        document.body.append(inputEditor);
        const { skillText, fileText } = QaapComposerInlineTokens;
        input.value = `do ${skillText('plugin-creator')} with ${fileText('Jupyter Notebook')} and ${fileText('Linear')} `;
        const ui = attachStickyComposerSyntaxHighlight({
            inputEditor, input, getMcpNames: () => ['Linear'],
            getPlugins: () => [{ name: 'Jupyter Notebook', iconUrl: '/icon.png' }],
            createPluginIcon: iconUrl => Object.assign(document.createElement('img'), { src: iconUrl }),
        });
        const highlight = inputEditor.querySelector('.theia-mobile-projects-sticky-composer-input-highlight')!;
        expect(highlight.textContent).to.equal(input.value);
        expect([...highlight.querySelectorAll('.theia-mod-token-skill')].map(token => token.lastChild!.textContent)).to.deep.equal(['plugin-creator', 'Jupyter Notebook', 'Linear']);
        expect(highlight.querySelector('.theia-mod-token-skill .codicon-book')).to.not.equal(null);
        expect(highlight.querySelector('.theia-mod-token-mcp .codicon-plug')).to.not.equal(null);
        const image = highlight.querySelector('.theia-mod-token-plugin img');
        expect(image?.getAttribute('src')).to.equal('/icon.png');
        ui.refresh();
        expect(highlight.querySelector('.theia-mod-token-plugin img')).to.equal(image);

        input.setSelectionRange(input.value.length, input.value.length);
        input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Backspace' }));
        expect(input.value.slice(input.selectionStart, input.selectionEnd)).to.equal(`${fileText('Linear')} `);
        ui.dispose();
    });
});
