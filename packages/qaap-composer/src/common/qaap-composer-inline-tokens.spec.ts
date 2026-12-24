// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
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

    it('lets the last mention choose the turn, typed or picked', () => {
        const draft = `${mentionText('GPT 5.6 Sol')} then @claude`;
        expect(toSentDraft(draft, new Set(['claude'])).mention?.agentId).to.equal('claude');
        expect(toSentDraft(draft).mention?.agentId).to.equal('codex');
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
});
