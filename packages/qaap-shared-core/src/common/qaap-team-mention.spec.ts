// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapTeamMention } from './qaap-team-mention';
import { resolveMessagePreviewText } from './qaap-agent-message-content';

describe('QaapTeamMention', () => {
    const neon = { label: 'Gemini Neon (Low)', agentId: 'antigravity', model: { provider: 'gemini' as const, vendor: 'google/x', modelId: 'neon (low)/1' } };

    it('carries a teammate in the text of the message and gives it back', () => {
        const text = `ask ${QaapTeamMention.format(neon)} and ${QaapTeamMention.format({ label: 'Codex', agentId: 'codex' })} to look`;
        expect(QaapTeamMention.parse(text)).to.deep.equal([neon, { label: 'Codex', agentId: 'codex' }]);
        expect(QaapTeamMention.plain(text)).to.equal('ask @\u2060Gemini Neon (Low) and @\u2060Codex to look');
    });

    it('is a name wherever a message of the user is shown, and other links are left alone', () => {
        const content = `ask ${QaapTeamMention.format(neon)}, see [docs](https://example.com)`;
        expect(resolveMessagePreviewText({ role: 'user', content })).to.equal('ask @\u2060Gemini Neon (Low), see [docs](https://example.com)');
        expect(QaapTeamMention.parse('[docs](https://example.com)')).to.deep.equal([]);
    });
});
