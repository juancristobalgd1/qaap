// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QAAP_AGENT_DELEGATION_TOOLS } from '../common/qaap-agent-delegation-protocol';
import {
    QAAP_AGY_OWNER_PID_ENV,
    applyQaapAgyPreviewMcp,
    applyQaapAgyPreviewPermissions,
    isStaleQaapAgyServerEntry,
    qaapAgyAllowedToolNames,
    qaapAgyPreviewToolNames,
    releaseQaapDelegationMcpConfigFile,
    resolveQaapAgyPreviewPermissions,
} from './qaap-agent-delegation-launch';
import { quoteShellArg } from './qaap-agent-task-runner-utils';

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

    it('allows the tools that start other agents only to a turn that has them', () => {
        const delegate = Object.keys(QAAP_AGENT_DELEGATION_TOOLS);
        expect(qaapAgyAllowedToolNames(undefined), 'a turn with nothing else leaves its toolsets out').to.deep.equal(delegate);
        expect(qaapAgyAllowedToolNames(['delegate', 'preview-server'])).to.include.members(['preview_start', ...delegate]);
        expect(qaapAgyAllowedToolNames(['preview', 'office']).filter(tool => delegate.includes(tool))).to.deep.equal([]);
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

    it('leaves the command alone without tools to allow, with its own --settings, or for a quoted mention', () => {
        expect(applyQaapAgyPreviewPermissions('agy -p \'x\'', 't-agy', { mcpServerName: SERVER, toolsets: ['office'] },
            undefined, quote, { baseDir: tmp }, userSettings)).to.equal('agy -p \'x\'');
        expect(applyQaapAgyPreviewPermissions('agy --settings /a.json -p \'x\'', 't-agy', { mcpServerName: SERVER, toolsets: ['preview'] },
            undefined, quote, { baseDir: tmp }, userSettings)).to.equal('agy --settings /a.json -p \'x\'');
        const mention = applyQaapAgyPreviewPermissions('agy -p \'use --settings or agy\'', 't-agy', { mcpServerName: SERVER, toolsets: ['preview'] },
            undefined, quote, { baseDir: tmp }, userSettings)!;
        expect(mention).to.match(/^agy --settings '[^']+' -p 'use --settings or agy'$/);
    });

    it('injects after the executable for a real quoted prompt that mentions agy, --settings and apostrophes', () => {
        const prompt = "[QAAP task context]\nIt's the user's repo: don't run `agy --settings x.json` or \"agy -p\" yourself.\n"
            + "Juega una partida de dominó — l'équipe 'gagne'.\n---\n--settings agy antigravity";
        const command = `agy -p ${quoteShellArg(prompt)} --model gemini-4-carbon-low`;
        const outcome = resolveQaapAgyPreviewPermissions(command, 't-agy', { mcpServerName: SERVER, toolsets: ['preview-dive'] },
            undefined, quoteShellArg, { baseDir: tmp }, userSettings);
        expect(outcome.applied).to.equal(true);
        // The settings path and prompt use the platform's shell quoting (single quotes on POSIX, double on Windows).
        expect(outcome.command).to.match(/^agy --settings \S+ -p ['"]/);
        expect(outcome.command!.endsWith(`-p ${quoteShellArg(prompt)} --model gemini-4-carbon-low`), 'the prompt is untouched').to.equal(true);
        const executableOnly = resolveQaapAgyPreviewPermissions(`/opt/bin/agy -p ${quoteShellArg(prompt)}`, 't-agy', { mcpServerName: SERVER, toolsets: ['preview'] },
            undefined, quoteShellArg, { baseDir: tmp }, userSettings);
        expect(executableOnly.applied).to.equal(true);
        expect(executableOnly.command).to.match(/^\/opt\/bin\/agy --settings \S+ -p ['"]/);
        const notAgy = resolveQaapAgyPreviewPermissions(`gemini -p ${quoteShellArg(prompt)}`, 't-agy', { mcpServerName: SERVER, toolsets: ['preview'] },
            undefined, quoteShellArg, { baseDir: tmp }, userSettings);
        expect(notAgy).to.deep.include({ applied: false, reason: 'no-agy-executable' });
        const ownFlag = resolveQaapAgyPreviewPermissions(`agy --settings /a.json -p ${quoteShellArg(prompt)}`, 't-agy', { mcpServerName: SERVER, toolsets: ['preview'] },
            undefined, quoteShellArg, { baseDir: tmp }, userSettings);
        expect(ownFlag).to.deep.include({ applied: false, reason: 'settings-already-set' });
    });
});

describe('Antigravity MCP config: stale qaaq_* entries', () => {
    let tmp: string;

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-agy-stale-'));
    });

    afterEach(() => {
        releaseQaapDelegationMcpConfigFile('t-live');
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    const tokenFile = (name: string, ageMs: number = 0): string => {
        const file = path.join(tmp, `${name}.token`);
        fs.writeFileSync(file, 'x');
        if (ageMs) {
            const when = new Date(Date.now() - ageMs);
            fs.utimesSync(file, when, when);
        }
        return file;
    };
    const entry = (file: string, pid?: number): unknown => ({
        command: 'node',
        env: { QAAP_DELEGATION_TOKEN_FILE: file, ...(pid ? { [QAAP_AGY_OWNER_PID_ENV]: String(pid) } : {}) },
    });

    it('treats entries of dead backends, ended turns and pre-restart legacy turns as stale', () => {
        const uptimeMs = process.uptime() * 1000;
        expect(isStaleQaapAgyServerEntry('qaaq_a', entry(path.join(tmp, 'missing')))).to.equal(true);
        expect(isStaleQaapAgyServerEntry('qaaq_b', entry(tokenFile('b'), 2 ** 22 + 12345)), 'owner backend not running').to.equal(true);
        expect(isStaleQaapAgyServerEntry('qaaq_c', entry(tokenFile('c'), process.pid)), 'this backend, turn already ended').to.equal(true);
        expect(isStaleQaapAgyServerEntry('qaaq_d', entry(tokenFile('d'), process.ppid)), 'another running backend').to.equal(false);
        expect(isStaleQaapAgyServerEntry('qaaq_e', entry(tokenFile('e', uptimeMs + 60_000))), 'legacy entry from before this backend started').to.equal(true);
        expect(isStaleQaapAgyServerEntry('qaaq_f', entry(tokenFile('f'))), 'legacy entry written since').to.equal(false);
    });

    it('drops a crashed turn leftover server, keeps live ones and the user ones, and marks its own entry', () => {
        const config = path.join(tmp, 'mcp_config.json');
        fs.writeFileSync(config, JSON.stringify({ mcpServers: {
            notebooks: { command: 'keep' },
            qaaq_leftover00000000: entry(tokenFile('leftover', process.uptime() * 1000 + 60_000)),
            qaaq_otherbackend0000: entry(tokenFile('other'), process.ppid),
        } }));
        const wiring = { mcpServerName: 'qaaq_live000000000000', url: 'http://127.0.0.1:3000', token: 'tok', toolsets: ['preview-dive' as const] };
        const options = { nodeBin: 'node', shimPath: '/shim.mjs', electronRunAsNode: false };
        expect(applyQaapAgyPreviewMcp({}, 't-live', wiring, undefined, { options, baseDir: tmp }, config)).to.equal(true);
        const servers = JSON.parse(fs.readFileSync(config, 'utf8')).mcpServers;
        expect(Object.keys(servers).sort()).to.deep.equal(['notebooks', 'qaaq_live000000000000', 'qaaq_otherbackend0000']);
        expect(servers.qaaq_live000000000000.env[QAAP_AGY_OWNER_PID_ENV]).to.equal(String(process.pid));
        expect(isStaleQaapAgyServerEntry('qaaq_live000000000000', servers.qaaq_live000000000000), 'a running turn is never stale').to.equal(false);
        releaseQaapDelegationMcpConfigFile('t-live');
        expect(Object.keys(JSON.parse(fs.readFileSync(config, 'utf8')).mcpServers).sort()).to.deep.equal(['notebooks', 'qaaq_otherbackend0000']);
    });
});
