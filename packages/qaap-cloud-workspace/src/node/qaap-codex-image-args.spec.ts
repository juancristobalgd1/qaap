// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { insertQaapCodexImageArgs } from './qaap-codex-image-args';
import { quoteShellArg } from './qaap-agent-task-runner-utils';

const CODEX_COMMAND = 'codex exec --json --skip-git-repo-check -c check_for_update_on_startup=false -m gpt-5.6-luna -';

describe('insertQaapCodexImageArgs', () => {
    let warnings: string[];
    let savedWarn: typeof console.warn;

    beforeEach(() => {
        warnings = [];
        savedWarn = console.warn;
        console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
    });

    afterEach(() => {
        console.warn = savedWarn;
    });

    it('inserts one --image per path right after `codex exec`, before the other flags', () => {
        const command = insertQaapCodexImageArgs(CODEX_COMMAND, true, ['/x/a.png', '/x/b.png'], quoteShellArg);
        expect(command).to.equal(
            `codex exec --image ${quoteShellArg('/x/a.png')} --image ${quoteShellArg('/x/b.png')} --json --skip-git-repo-check -c check_for_update_on_startup=false -m gpt-5.6-luna -`,
        );
    });

    it('keeps the stdin prompt marker `-` as the last token', () => {
        const command = insertQaapCodexImageArgs(CODEX_COMMAND, true, ['/x/a.png', '/x/b.png'], quoteShellArg);
        expect(command.split(' ').pop()).to.equal('-');
    });

    it('leaves the command unchanged when there are no image paths', () => {
        expect(insertQaapCodexImageArgs(CODEX_COMMAND, true, undefined, quoteShellArg)).to.equal(CODEX_COMMAND);
        expect(insertQaapCodexImageArgs(CODEX_COMMAND, true, [], quoteShellArg)).to.equal(CODEX_COMMAND);
    });

    it('leaves non-Codex harnesses unchanged, whatever their id', () => {
        const claude = 'claude -p --output-format json -';
        expect(insertQaapCodexImageArgs(claude, false, ['/x/a.png'], quoteShellArg)).to.equal(claude);
        expect(insertQaapCodexImageArgs(CODEX_COMMAND, false, ['/x/a.png'], quoteShellArg)).to.equal(CODEX_COMMAND);
    });

    it('leaves the legacy `codex -q` template unchanged', () => {
        const legacy = 'codex -q --json "prompt"';
        expect(insertQaapCodexImageArgs(legacy, true, ['/x/a.png'], quoteShellArg)).to.equal(legacy);
    });

    it('works with a bare binary path in front of `exec`', () => {
        const command = insertQaapCodexImageArgs('/usr/local/bin/codex exec --json -', true, ['/x/a.png'], quoteShellArg);
        expect(command).to.equal(`/usr/local/bin/codex exec --image ${quoteShellArg('/x/a.png')} --json -`);
    });

    it('works with a single-quoted binary override that contains a space', () => {
        const command = insertQaapCodexImageArgs("'/opt/my codex/bin/codex' exec --json -", true, ['/x/a.png'], quoteShellArg);
        expect(command).to.equal(`'/opt/my codex/bin/codex' exec --image ${quoteShellArg('/x/a.png')} --json -`);
    });

    it('works with a double-quoted binary override that contains a space', () => {
        const command = insertQaapCodexImageArgs('"/opt/my codex/bin/codex" exec --json -', true, ['/x/a.png'], quoteShellArg);
        expect(command).to.equal(`"/opt/my codex/bin/codex" exec --image ${quoteShellArg('/x/a.png')} --json -`);
    });

    it('accepts a harness instance whose binary is not named codex, when the harness is Codex', () => {
        const command = insertQaapCodexImageArgs('/opt/tools/cx exec --json -', true, ['/x/a.png'], quoteShellArg);
        expect(command).to.equal(`/opt/tools/cx exec --image ${quoteShellArg('/x/a.png')} --json -`);
    });

    it('quotes a path with a space and a quote', () => {
        const awkward = '/x/my pic\'s.png';
        const command = insertQaapCodexImageArgs(CODEX_COMMAND, true, [awkward], quoteShellArg);
        expect(command).to.contain(`--image ${quoteShellArg(awkward)} --json`);
        expect(command).to.contain('my pic');
        expect(command.split(' ').pop()).to.equal('-');
    });

    it('skips a path containing a comma with a warning and keeps the other images', () => {
        const command = insertQaapCodexImageArgs(CODEX_COMMAND, true, ['/x/a,b.png', '/x/c.png'], quoteShellArg);
        expect(command).to.equal(`codex exec --image ${quoteShellArg('/x/c.png')} --json --skip-git-repo-check -c check_for_update_on_startup=false -m gpt-5.6-luna -`);
        expect(command).to.not.contain('a,b.png');
        expect(warnings).to.have.length(1);
        expect(warnings[0]).to.contain('comma');
    });

    it('leaves the command unchanged, with one warning per comma path, when every image has a comma', () => {
        const command = insertQaapCodexImageArgs(CODEX_COMMAND, true, ['/x/a,b.png', '/x/c,d.png'], quoteShellArg);
        expect(command).to.equal(CODEX_COMMAND);
        expect(warnings).to.have.length(2);
    });
});
