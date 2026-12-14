// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as path from 'path';
import { withOpencodeAttachmentDirectoryAllowed } from './qaap-opencode-attachment-permission';
import { QaapOpencodeHarnessAdapter } from './harness/legacy/qaap-opencode-harness-adapter';

const DIR = '/home/theia/.qaap/agent-attachments/alice';
const PLUGIN = 'file:///app/resources/qaap-tool-gate-opencode.mjs';

/**
 * OpenCode's decision for `external_directory`, as 1.19.6 makes it: the resource is the canonical target's directory
 * joined with `*`, and the LAST rule whose pattern matches wins (`*` matches any run of characters). The built-in
 * defaults come first (`* → ask`), config rules after them.
 */
function opencodeExternalDirectoryDecision(configContent: string | undefined, target: string): string {
    const config = configContent ? JSON.parse(configContent) as { permission?: { external_directory?: Record<string, string> | string } } : {};
    const configured = config.permission?.external_directory;
    const rules: Array<[string, string]> = [
        ['*', 'ask'],
        ...Object.entries(typeof configured === 'string' ? { '*': configured } : configured ?? {}),
    ];
    const resource = path.posix.join(path.posix.dirname(target), '*');
    const matches = (pattern: string): boolean =>
        new RegExp(`^${pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(resource);
    return [...rules].reverse().find(([pattern]) => matches(pattern))?.[1] ?? 'ask';
}

describe('withOpencodeAttachmentDirectoryAllowed', () => {
    it("allows exactly the owner's attachment directory and keeps the gate plugin and other rules", () => {
        const inherited = JSON.stringify({ plugin: [PLUGIN], permission: { edit: 'ask', bash: 'ask' } });
        const content = withOpencodeAttachmentDirectoryAllowed(inherited, DIR)!;
        expect(JSON.parse(content)).to.deep.equal({
            plugin: [PLUGIN],
            permission: { edit: 'ask', bash: 'ask', external_directory: { [`${DIR}/*`]: 'allow' } },
        });
    });

    it('allows a file inside the directory and leaves siblings, parents and other paths on the default ask', () => {
        const content = withOpencodeAttachmentDirectoryAllowed(undefined, DIR);
        expect(opencodeExternalDirectoryDecision(content, `${DIR}/0123456789abcdef0123456789abcdef.png`)).to.equal('allow');
        expect(opencodeExternalDirectoryDecision(content, '/home/theia/.qaap/agent-attachments/alice2/x.png')).to.equal('ask');
        expect(opencodeExternalDirectoryDecision(content, '/home/theia/.qaap/agent-attachments/bob/x.png')).to.equal('ask');
        expect(opencodeExternalDirectoryDecision(content, '/home/theia/.qaap/agent-attachments/x.png')).to.equal('ask');
        expect(opencodeExternalDirectoryDecision(content, '/home/theia/.qaap/secrets.json')).to.equal('ask');
        // A link inside the directory resolves (OpenCode canonicalises) to its real target, which stays on the default.
        expect(opencodeExternalDirectoryDecision(content, '/etc/passwd')).to.equal('ask');
    });

    it('keeps an inherited string rule as the catch-all and adds the directory after it', () => {
        const content = withOpencodeAttachmentDirectoryAllowed(JSON.stringify({ permission: { external_directory: 'deny' } }), `${DIR}/`)!;
        expect(JSON.parse(content).permission.external_directory).to.deep.equal({ '*': 'deny', [`${DIR}/*`]: 'allow' });
        expect(opencodeExternalDirectoryDecision(content, `${DIR}/a.png`)).to.equal('allow');
        expect(opencodeExternalDirectoryDecision(content, '/tmp/elsewhere/a.png')).to.equal('deny');
    });

    it('ignores a relative directory or one with glob characters, and drops unparseable inherited content', () => {
        expect(withOpencodeAttachmentDirectoryAllowed('{"plugin":[]}', 'relative/dir')).to.equal('{"plugin":[]}');
        expect(withOpencodeAttachmentDirectoryAllowed('{"plugin":[]}', '/home/*/agent-attachments')).to.equal('{"plugin":[]}');
        expect(JSON.parse(withOpencodeAttachmentDirectoryAllowed('not json', DIR)!)).to.deep.equal({
            permission: { external_directory: { [`${DIR}/*`]: 'allow' } },
        });
    });
});

describe('QaapOpencodeHarnessAdapter attachment permission', () => {
    const task = { agentId: 'opencode', command: 'opencode run', autoApprove: true, readOnlyWorkspace: false };

    it('adds the rule only for a turn with an attachment directory', () => {
        const adapter = new QaapOpencodeHarnessAdapter();
        const withAttachments: NodeJS.ProcessEnv = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugin: [PLUGIN] }) };
        adapter.applyPermissionEnv(withAttachments, { ...task, attachmentReadDirectory: DIR });
        expect(JSON.parse(withAttachments.OPENCODE_CONFIG_CONTENT!)).to.deep.equal({
            plugin: [PLUGIN],
            permission: { external_directory: { [`${DIR}/*`]: 'allow' } },
        });
        const without: NodeJS.ProcessEnv = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugin: [PLUGIN] }) };
        adapter.applyPermissionEnv(without, task);
        expect(without.OPENCODE_CONFIG_CONTENT).to.equal(JSON.stringify({ plugin: [PLUGIN] }));
    });
});
