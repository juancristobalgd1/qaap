// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    applyQaapAgyPreviewPermissions,
    qaapAgyPreviewToolNames,
    releaseQaapDelegationMcpConfigFile,
} from './qaap-agent-delegation-launch';

const SERVER = 'qaaq_0123456789abcdef';
const quote = (value: string): string => `'${value.split('\'').join('\'\\\'\'')}'`;

describe('applyQaapAgyPreviewPermissions', () => {
    let tmp: string;
    let userSettings: string;

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-agy-perm-'));
        userSettings = path.join(tmp, 'settings.json');
    });

    afterEach(() => {
        releaseQaapDelegationMcpConfigFile('t-agy');
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    const settingsPathOf = (command: string): string => /--settings '([^']+)'/.exec(command)![1];

    it('allows exactly this task\'s server and its QaaqDive preview tools through a per-task --settings file', () => {
        const command = applyQaapAgyPreviewPermissions('agy -p \'start the preview\'', 't-agy',
            { mcpServerName: SERVER, toolsets: ['preview-dive', 'office'] }, undefined, quote, { baseDir: tmp }, userSettings)!;
        expect(command).to.match(/^agy --settings '[^']+' -p 'start the preview'$/);
        const overlay = JSON.parse(fs.readFileSync(settingsPathOf(command), 'utf8'));
        expect(overlay.permissions.allow).to.deep.equal(qaapAgyPreviewToolNames(['preview-dive']).map(tool => `mcp(${SERVER}/${tool})`));
        expect(overlay.permissions.allow).to.include(`mcp(${SERVER}/preview_flow)`);
        expect(JSON.stringify(overlay)).to.not.contain('mcp(*)');
        expect(fs.existsSync(userSettings), 'never creates or writes the user settings file').to.equal(false);
    });

    it('keeps the user\'s own permissions in the overlay and leaves the user file byte-identical', () => {
        const original = JSON.stringify({ colorScheme: 'dark', permissions: { allow: ['read_file(*)'], deny: ['run_command(rm *)'], ask: ['write_file(*)'] } });
        fs.writeFileSync(userSettings, original);
        const command = applyQaapAgyPreviewPermissions('/home/u/.local/bin/agy --model m -p \'x\'', 't-agy',
            { mcpServerName: SERVER, toolsets: ['preview'] }, undefined, quote, { baseDir: tmp }, userSettings)!;
        const overlay = JSON.parse(fs.readFileSync(settingsPathOf(command), 'utf8'));
        expect(overlay.permissions.deny).to.deep.equal(['run_command(rm *)']);
        expect(overlay.permissions.ask).to.deep.equal(['write_file(*)']);
        expect(overlay.permissions.allow[0]).to.equal('read_file(*)');
        expect(overlay.permissions.allow).to.not.include(`mcp(${SERVER}/preview_flow)`);
        expect(overlay.colorScheme, 'only permissions are overlaid').to.equal(undefined);
        expect(fs.readFileSync(userSettings, 'utf8')).to.equal(original);
    });

    it('removes the overlay with the task\'s other delegation files', () => {
        const command = applyQaapAgyPreviewPermissions('agy -p \'x\'', 't-agy',
            { mcpServerName: SERVER, toolsets: ['preview-server'] }, undefined, quote, { baseDir: tmp }, userSettings)!;
        const file = settingsPathOf(command);
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).permissions.allow).to.have.length(5);
        releaseQaapDelegationMcpConfigFile('t-agy');
        expect(fs.existsSync(file)).to.equal(false);
    });

    it('leaves the command alone without preview tools, with its own --settings, or for a quoted mention', () => {
        expect(applyQaapAgyPreviewPermissions('agy -p \'x\'', 't-agy', { mcpServerName: SERVER, toolsets: ['delegate'] },
            undefined, quote, { baseDir: tmp }, userSettings)).to.equal('agy -p \'x\'');
        expect(applyQaapAgyPreviewPermissions('agy --settings /a.json -p \'x\'', 't-agy', { mcpServerName: SERVER, toolsets: ['preview'] },
            undefined, quote, { baseDir: tmp }, userSettings)).to.equal('agy --settings /a.json -p \'x\'');
        const mention = applyQaapAgyPreviewPermissions('agy -p \'use --settings or agy\'', 't-agy', { mcpServerName: SERVER, toolsets: ['preview'] },
            undefined, quote, { baseDir: tmp }, userSettings)!;
        expect(mention).to.match(/^agy --settings '[^']+' -p 'use --settings or agy'$/);
    });
});
