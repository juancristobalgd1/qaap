// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapTeamMention } from '@theia/qaap-shared-core/lib/common/qaap-team-mention';
import { QAAP_COMPOSER_ICON_PAD, QaapComposerInlineTokens } from './qaap-composer-inline-tokens';

describe('qaap-composer-inline-tokens', () => {

    const { fileText, insertToken, markedTokenEndingAt, mentionText, parse, pullRequestText, rememberPick, removeFile, toSentDraft } = QaapComposerInlineTokens;
    const sol = { provider: 'openai', vendor: 'openai', modelId: 'gpt-5.6-sol' } as const;

    beforeEach(() => {
        QaapComposerInlineTokens.resetPicks();
        rememberPick({ label: 'GPT 5.6', agentId: 'opencode' });
        rememberPick({ label: 'GPT 5.6 Sol', agentId: 'codex', model: sol });
    });

    after(() => QaapComposerInlineTokens.resetPicks());

    it('gives the draft back when its segments are joined', () => {
        const draft = `${mentionText('GPT 5.6 Sol')} look at ${pullRequestText(872)}, #9 and ${fileText('a b.png')}\n\`/x\` /fix https://a.dev/fix @claude me@claude`;
        const segments = parse(draft, { agentIds: new Set(['claude']), fileNames: ['a b.png'], skillNames: new Set(['fix']) });
        expect(segments.map(segment => segment.text).join('')).to.equal(draft);
        expect(segments.filter(segment => segment.kind !== 'text').map(segment => segment.kind))
            .to.deep.equal(['agent', 'pull-request', 'pull-request', 'file', 'code', 'skill', 'link', 'agent']);
    });

    it('reads the longest label, so a model is never taken for a shorter one', () => {
        expect(toSentDraft(`${mentionText('GPT 5.6 Sol')} go`)).to.deep.include({ text: '@codex go', mention: { label: 'GPT 5.6 Sol', agentId: 'codex', model: sol } });
        expect(toSentDraft(`${mentionText('GPT 5.6')} go`).mention?.agentId).to.equal('opencode');
    });

    it('writes a second model of the same name with its harness, and leaves the first mention alone', () => {
        const first = mentionText('GPT 5.6 Sol');
        const other = { label: 'GPT 5.6 Sol', agentId: 'opencode', model: { ...sol, modelId: 'zen/sol' } };
        const second = rememberPick(other, 'OpenCode');
        expect(second.label).to.equal('GPT 5.6 Sol · OpenCode');
        expect(rememberPick(other, 'OpenCode').label).to.equal('GPT 5.6 Sol · OpenCode');
        expect(rememberPick({ ...other, model: { ...sol, modelId: 'go/sol' } }, 'OpenCode').label).to.equal('GPT 5.6 Sol · opencode/openai/go/sol');
        expect(toSentDraft(first).mention?.model?.modelId).to.equal('gpt-5.6-sol');
        expect(toSentDraft(mentionText(second.label)).mention?.model?.modelId).to.equal('zen/sol');
    });

    it('sends plain text without the marks, and keeps the draft for a send that fails', () => {
        const draft = `${fileText('image.png')} is wrong,see${pullRequestText(8)}`;
        expect(toSentDraft(draft)).to.deep.equal({ text: 'image.png is wrong,see #8', source: draft });
    });

    it('lets the first mention choose the turn, typed or picked', () => {
        const agentIds = new Set(['codex', 'claude']);
        expect(QaapComposerInlineTokens.toSentDraft('@codex plan it with @claude please', agentIds).mention?.agentId).to.equal('codex');
        expect(QaapComposerInlineTokens.toSentDraft('fix this @claude', agentIds).mention?.agentId).to.equal('claude');
    });

    it('sends an unknown mention as it reads', () => {
        expect(toSentDraft(`${mentionText('Gone Model')} go`)).to.deep.include({ text: '@Gone Model go' });
    });

    it('finds the picked token that ends at the caret', () => {
        const draft = `see ${pullRequestText(872)} #9`;
        const end = 4 + pullRequestText(872).length;
        expect(markedTokenEndingAt(draft, end, {})).to.deep.equal({ start: 4, end });
        expect(markedTokenEndingAt(draft, end - 1, {})).to.equal(undefined);
        expect(markedTokenEndingAt(draft, draft.length, {})).to.equal(undefined);
    });

    it('inserts a file name as a word of its own and removes it again', () => {
        const file = fileText('image.png');
        const inserted = insertToken('what is this', 4, file);
        expect(inserted.value).to.equal(`what ${file} is this`);
        expect(insertToken('', 0, file)).to.deep.equal({ value: `${file} `, caret: file.length + 1 });
        expect(removeFile(`${file} hi`, 'image.png')).to.equal('hi');
        expect(removeFile('image.png hi', 'image.png')).to.equal('image.png hi');
    });

    it('leaves no icon room behind', () => {
        expect(toSentDraft(`a${QAAP_COMPOSER_ICON_PAD}b`).text).to.equal('a b');
    });

    describe('a message to several agents', () => {
        const neon = { label: 'Gemini Neon (Low)', agentId: 'antigravity' };
        const astra = { label: 'GPT-6.3-Astra', agentId: 'codex', model: { provider: 'openai' as const, vendor: 'codex', modelId: 'gpt-6.3-astra' } };
        const link = '[GPT-6.3-Astra](qaaq-agent:codex/openai/codex/gpt-6.3-astra)';
        const { mentionText, rememberPick, toSentDraft, fromSent } = QaapComposerInlineTokens;
        beforeEach(() => { rememberPick(neon); rememberPick(astra); });

        it('goes to the one named first, and the others are its team', () => {
            const sent = toSentDraft(`${mentionText(neon.label)} pídele a ${mentionText(astra.label)} que revise`);
            expect(sent.mention).to.deep.equal(neon);
            expect(sent.text).to.equal(`@antigravity pídele a ${link} que revise`);
        });

        it('stays with the current agent when none is named first', () => {
            const sent = toSentDraft(`pídele a ${mentionText(astra.label)} que revise`);
            expect(sent.mention).to.equal(undefined);
            expect(sent.text).to.equal(`pídele a ${link} que revise`);
        });

        it('goes to the only one named, at the end', () => {
            expect(toSentDraft(`fix this ${mentionText(astra.label)} `)).to.deep.include({ text: 'fix this @codex', mention: astra });
        });

        it('can name the same agent for several parts', () => {
            const sent = toSentDraft(`${mentionText(astra.label)} the API, ${mentionText(astra.label)} the tests`);
            expect(sent.text).to.equal(`@codex the API, ${link} the tests`);
        });

        it('is a draft with mentions again when it comes back', () => {
            QaapComposerInlineTokens.resetPicks();
            const draft = fromSent(`ask ${link} to look`);
            expect(draft).to.equal(`ask ${mentionText(astra.label)} to look`);
            expect(toSentDraft(draft).text).to.equal(`ask ${link} to look`);
        });

        it('takes names written by hand or pasted, the longest one, and nothing that only looks like one', () => {
            const picks = [{ ...astra, label: 'GPT-6', model: { ...astra.model, modelId: 'gpt-6' } }, astra, neon];
            const sent = toSentDraft(QaapComposerInlineTokens.withTypedMentions('@gemini neon (low) ask @gpt-6.3-astra. Not @GPT-6.4, me@GPT-6 or `@GPT-6`', picks));
            expect(sent.mention).to.deep.equal(neon);
            expect(sent.text).to.equal(`@antigravity ask ${link}. Not @GPT-6.4, me@GPT-6 or \`@GPT-6\``);
        });

        it('leaves the names in a pasted code block alone, also in one left open', () => {
            const { withTypedMentions } = QaapComposerInlineTokens;
            const block = '```ts\nask(\n @GPT-6.3-Astra)\n```';
            expect(withTypedMentions(`@GPT-6.3-Astra fix\n${block}\nthen @GPT-6.3-Astra`, [astra])).to.equal(`${mentionText(astra.label)} fix\n${block}\nthen ${mentionText(astra.label)}`);
            expect(withTypedMentions('look\n~~~\n @GPT-6.3-Astra\nmore', [astra])).to.equal('look\n~~~\n @GPT-6.3-Astra\nmore');
        });

        it('comes back as the same agent when another one has its name in this browser', () => {
            QaapComposerInlineTokens.resetPicks();
            rememberPick({ ...astra, agentId: 'opencode' });
            const [back] = QaapTeamMention.parse(toSentDraft(fromSent(`ask ${link} to look`)).text);
            expect([back.agentId, back.model?.modelId]).to.deep.equal(['codex', 'gpt-6.3-astra']);
        });
    });
});
