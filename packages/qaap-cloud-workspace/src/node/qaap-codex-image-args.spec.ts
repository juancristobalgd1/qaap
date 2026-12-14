// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { insertQaapCodexImageArgs } from './qaap-codex-image-args';
import { quoteShellArg } from './qaap-agent-task-runner-utils';

const CODEX_COMMAND = 'codex exec --json --skip-git-repo-check -c check_for_update_on_startup=false -m gpt-5.6-luna -';

describe('insertQaapCodexImageArgs', () => {
    it('inserts one --image per path right after `codex exec`, before the other flags', () => {
        const command = insertQaapCodexImageArgs(CODEX_COMMAND, 'codex', ['/x/a.png', '/x/b.png'], quoteShellArg);
        expect(command).to.equal(
            "codex exec --image '/x/a.png' --image '/x/b.png' --json --skip-git-repo-check -c check_for_update_on_startup=false -m gpt-5.6-luna -",
        );
    });

    it('keeps the stdin prompt marker `-` as the last token', () => {
        const command = insertQaapCodexImageArgs(CODEX_COMMAND, 'codex', ['/x/a.png', '/x/b.png'], quoteShellArg);
        expect(command.split(' ').pop()).to.equal('-');
    });

    it('leaves the command unchanged when there are no image paths', () => {
        expect(insertQaapCodexImageArgs(CODEX_COMMAND, 'codex', undefined, quoteShellArg)).to.equal(CODEX_COMMAND);
        expect(insertQaapCodexImageArgs(CODEX_COMMAND, 'codex', [], quoteShellArg)).to.equal(CODEX_COMMAND);
    });

    it('leaves non-Codex agents unchanged', () => {
        const claude = 'claude -p --output-format json -';
        expect(insertQaapCodexImageArgs(claude, 'claude', ['/x/a.png'], quoteShellArg)).to.equal(claude);
        expect(insertQaapCodexImageArgs(CODEX_COMMAND, undefined, ['/x/a.png'], quoteShellArg)).to.equal(CODEX_COMMAND);
    });

    it('leaves the legacy `codex -q` template unchanged', () => {
        const legacy = 'codex -q --json "prompt"';
        expect(insertQaapCodexImageArgs(legacy, 'codex', ['/x/a.png'], quoteShellArg)).to.equal(legacy);
    });

    it('works with a binary path in front of `exec`', () => {
        const command = insertQaapCodexImageArgs('/usr/local/bin/codex exec --json -', 'codex', ['/x/a.png'], quoteShellArg);
        expect(command).to.equal(`/usr/local/bin/codex exec --image ${quoteShellArg('/x/a.png')} --json -`);
    });

    it('quotes a path with a space and a quote', () => {
        const awkward = '/x/my pic\'s.png';
        const command = insertQaapCodexImageArgs(CODEX_COMMAND, 'codex', [awkward], quoteShellArg);
        expect(command).to.contain(`--image ${quoteShellArg(awkward)} --json`);
        expect(command).to.contain('my pic');
        expect(command.split(' ').pop()).to.equal('-');
    });
});
