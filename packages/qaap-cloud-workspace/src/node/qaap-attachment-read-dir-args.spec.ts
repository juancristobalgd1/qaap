// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { attachmentReadDirectoryArgv, insertQaapAttachmentReadDirArgs } from './qaap-attachment-read-dir-args';
import { quoteShellArg } from './qaap-agent-task-runner-utils';

const DIR = '/home/tenant/.qaap/agent-attachments/alice';

describe('attachmentReadDirectoryArgv', () => {
    it('gives the exact argv per harness, verified against each CLI help', () => {
        expect(attachmentReadDirectoryArgv('antigravity', DIR)).to.deep.equal(['--add-dir', DIR]);
        expect(attachmentReadDirectoryArgv('claude', DIR)).to.deep.equal(['--add-dir', DIR]);
        expect(attachmentReadDirectoryArgv('copilot', DIR)).to.deep.equal(['--add-dir', DIR]);
        expect(attachmentReadDirectoryArgv('cursor', DIR)).to.deep.equal(['--add-dir', DIR]);
    });

    it('matches harness ids case-insensitively', () => {
        expect(attachmentReadDirectoryArgv('Claude', DIR)).to.deep.equal(['--add-dir', DIR]);
    });

    it('has no flag for gemini, opencode, codex or unknown harnesses', () => {
        expect(attachmentReadDirectoryArgv('gemini', DIR)).to.equal(undefined);
        expect(attachmentReadDirectoryArgv('opencode', DIR)).to.equal(undefined);
        expect(attachmentReadDirectoryArgv('codex', DIR)).to.equal(undefined);
        expect(attachmentReadDirectoryArgv('qaiq-gemini', DIR)).to.equal(undefined);
        expect(attachmentReadDirectoryArgv(undefined, DIR)).to.equal(undefined);
    });

    it('never returns a write-granting flag for the read directory', () => {
        for (const harness of ['antigravity', 'claude', 'copilot', 'cursor']) {
            const argv = attachmentReadDirectoryArgv(harness, DIR) ?? [];
            expect(argv).to.not.include('--allow-all-paths');
            expect(argv).to.not.include('--yolo');
            expect(argv).to.not.include('--dangerously-skip-permissions');
        }
    });
});

describe('insertQaapAttachmentReadDirArgs', () => {
    it('places the flag right after the binary, before the other flags and the stdin marker', () => {
        const command = insertQaapAttachmentReadDirArgs('claude -p --output-format json -', 'claude', DIR, quoteShellArg);
        expect(command).to.equal(`claude --add-dir ${quoteShellArg(DIR)} -p --output-format json -`);
        expect(command.split(' ').pop()).to.equal('-');
    });

    it('works with a quoted binary override that contains a space', () => {
        const command = insertQaapAttachmentReadDirArgs("'/opt/my tools/cursor-agent' -p -", 'cursor', DIR, quoteShellArg);
        expect(command).to.equal(`'/opt/my tools/cursor-agent' --add-dir ${quoteShellArg(DIR)} -p -`);
    });

    it('quotes a directory with a space', () => {
        const spaced = '/home/tenant/my attachments';
        const command = insertQaapAttachmentReadDirArgs('copilot -p x', 'copilot', spaced, quoteShellArg);
        expect(command).to.equal(`copilot --add-dir ${quoteShellArg(spaced)} -p x`);
    });

    it('leaves the command unchanged for a harness without the flag', () => {
        const command = 'opencode run --format json -';
        expect(insertQaapAttachmentReadDirArgs(command, 'opencode', DIR, quoteShellArg)).to.equal(command);
    });
});
