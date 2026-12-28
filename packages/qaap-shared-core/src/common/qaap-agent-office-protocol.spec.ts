// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QAAP_AGENT_OFFICE_READ_MAX_TSV_CHARS,
    QAAP_AGENT_OFFICE_TOOLS,
    isQaapAgentOfficeToolCall,
    isQaapAgentOfficeToolsEnabled,
    parseQaapOfficeGotoRequest,
    parseQaapOfficeFindRequest,
    parseQaapOfficeOpenRequest,
    parseQaapOfficeReadRequest,
    parseQaapOfficeResult,
    parseQaapOfficeStateRequest,
    parseQaapOfficeWorkspacePath,
    parseQaapWorkbookLink,
    qaapAgentOfficeAction,
    qaapAgentOfficeMcpOperation,
    qaapOfficeAppForPath,
    qaapWorkbookLink,
} from './qaap-agent-office-protocol';
import * as preview from './qaap-agent-preview-protocol';

const SERVER = 'qaaq_0123456789abcdef';

describe('qaap-agent-office-protocol', () => {

    describe('flag', () => {
        it('needs QAAP_PLUGINS on, and is on by default with it (QAAP_AGENT_OFFICE_TOOLS=0 turns it off)', () => {
            expect(isQaapAgentOfficeToolsEnabled({})).to.equal(false);
            expect(isQaapAgentOfficeToolsEnabled({ QAAP_PLUGINS: '0' })).to.equal(false);
            expect(isQaapAgentOfficeToolsEnabled({ QAAP_PLUGINS: '1' })).to.equal(true);
            expect(isQaapAgentOfficeToolsEnabled({ QAAP_PLUGINS: 'true' })).to.equal(true);
            expect(isQaapAgentOfficeToolsEnabled({ QAAP_PLUGINS: '1', QAAP_AGENT_OFFICE_TOOLS: '0' })).to.equal(false);
            expect(isQaapAgentOfficeToolsEnabled({ QAAP_PLUGINS: '1', QAAP_AGENT_OFFICE_TOOLS: '1' })).to.equal(true);
        });
    });

    describe('tools and MCP names', () => {
        it('maps exactly the office_* tools', () => {
            expect(QAAP_AGENT_OFFICE_TOOLS).to.deep.equal({
                'office_open': 'open', 'office_state': 'state', 'office_read': 'read', 'office_goto': 'goto', 'office_find': 'find',
                'office_create': 'create',
                'office_write_cells': 'write_cells',
                'office_format_cells': 'format_cells',
                'office_manage_sheets': 'manage_sheets',
                'office_add_chart': 'add_chart',
            });
        });

        it('recognises the tools of exactly the task\'s own server, in every harness spelling', () => {
            expect(qaapAgentOfficeMcpOperation(`mcp__${SERVER}__office_open`, SERVER)).to.equal('open');
            expect(qaapAgentOfficeMcpOperation(`mcp_${SERVER}_office_read`, SERVER)).to.equal('read');
            expect(qaapAgentOfficeMcpOperation(`${SERVER}-office_find`, SERVER)).to.equal('find');
            expect(qaapAgentOfficeMcpOperation('mcp__qaaq_ffffffffffffffff__office_open', SERVER)).to.equal(undefined);
            expect(qaapAgentOfficeMcpOperation('office_open', SERVER)).to.equal(undefined);
            expect(qaapAgentOfficeMcpOperation(`mcp__${SERVER}__office_delete`, SERVER)).to.equal(undefined);
            expect(isQaapAgentOfficeToolCall(`mcp__${SERVER}__office_goto`, SERVER)).to.equal(true);
            expect(isQaapAgentOfficeToolCall(`mcp__${SERVER}__preview_start`, SERVER)).to.equal(false);
        });

        it('does not overlap the preview toolset names', () => {
            for (const name of Object.keys(QAAP_AGENT_OFFICE_TOOLS)) {
                expect(Object.keys(preview.QAAP_AGENT_PREVIEW_TOOLS)).to.not.include(name);
            }
        });
    });

    describe('workspace path', () => {
        it('accepts a relative office file and reports its viewer app', () => {
            expect(parseQaapOfficeWorkspacePath('reports/q3.PDF')).to.deep.equal({ ok: true, value: { path: 'reports/q3.PDF', app: 'pdf' } });
            expect(parseQaapOfficeWorkspacePath('a.docx')).to.deep.equal({ ok: true, value: { path: 'a.docx', app: 'documents' } });
            expect(parseQaapOfficeWorkspacePath('data/Sheet.xlsx')).to.deep.include({ ok: true });
            expect(parseQaapOfficeWorkspacePath('deck.pptx')).to.deep.include({ ok: true });
        });

        it('refuses absolute paths, escapes, backslashes, control characters and other extensions', () => {
            for (const bad of ['/etc/passwd.pdf', '../secret.pdf', 'a/../../b.pdf', 'a//b.pdf', './a.pdf', 'C:/x.pdf',
                'a\\b.pdf', 'a\u0000.pdf', 'line\nbreak.pdf', 'notes.txt', 'archive.pdf.zip', '.pdf', '', 42, undefined]) {
                expect(parseQaapOfficeWorkspacePath(bad as unknown).ok, JSON.stringify(bad)).to.equal(false);
            }
        });

        it('qaapOfficeAppForPath maps only office extensions', () => {
            expect(qaapOfficeAppForPath('x/y.pptx')).to.equal('presentations');
            expect(qaapOfficeAppForPath('x/y.md')).to.equal(undefined);
        });
    });

    describe('request validators', () => {
        it('open takes path and an optional app that must match the file', () => {
            expect(parseQaapOfficeOpenRequest({ path: 'r.pdf' })).to.deep.equal({ ok: true, value: { path: 'r.pdf', app: 'pdf' } });
            expect(parseQaapOfficeOpenRequest({ path: 'r.pdf', app: 'pdf' }).ok).to.equal(true);
            expect(parseQaapOfficeOpenRequest({ path: 'r.pdf', app: 'documents' }).ok).to.equal(false);
            expect(parseQaapOfficeOpenRequest({ path: 'r.pdf', extra: 1 }).ok).to.equal(false);
            expect(parseQaapOfficeOpenRequest('r.pdf').ok).to.equal(false);
        });

        it('state takes no arguments', () => {
            expect(parseQaapOfficeStateRequest({}).ok).to.equal(true);
            expect(parseQaapOfficeStateRequest(undefined).ok).to.equal(true);
            expect(parseQaapOfficeStateRequest({ page: 1 }).ok).to.equal(false);
        });

        it('read takes an optional single-line range of at most 64 characters', () => {
            expect(parseQaapOfficeReadRequest({})).to.deep.equal({ ok: true, value: {} });
            expect(parseQaapOfficeReadRequest({ range: ' page 3 ' })).to.deep.equal({ ok: true, value: { range: 'page 3' } });
            expect(parseQaapOfficeReadRequest({ range: 'x'.repeat(65) }).ok).to.equal(false);
            expect(parseQaapOfficeReadRequest({ range: 'a\nb' }).ok).to.equal(false);
        });

        it('goto takes exactly one target: page, slide or sheet, or a cell alone or with a sheet', () => {
            expect(parseQaapOfficeGotoRequest({ page: 2 })).to.deep.equal({ ok: true, value: { page: 2 } });
            expect(parseQaapOfficeGotoRequest({ slide: 3 })).to.deep.equal({ ok: true, value: { slide: 3 } });
            expect(parseQaapOfficeGotoRequest({ sheet: 'Sheet1', cell: 'b20' })).to.deep.equal({ ok: true, value: { sheet: 'Sheet1', cell: 'B20' } });
            expect(parseQaapOfficeGotoRequest({ cell: 'C4' })).to.deep.equal({ ok: true, value: { cell: 'C4' } });
            expect(parseQaapOfficeGotoRequest({}).ok).to.equal(false);
            expect(parseQaapOfficeGotoRequest({ page: 2, slide: 3 }).ok).to.equal(false);
            expect(parseQaapOfficeGotoRequest({ page: 2, cell: 'A1' }).ok).to.equal(false);
            expect(parseQaapOfficeGotoRequest({ page: 0 }).ok).to.equal(false);
            expect(parseQaapOfficeGotoRequest({ cell: 'A1; drop' }).ok).to.equal(false);
            expect(parseQaapOfficeGotoRequest({ page: 1.5 }).ok).to.equal(false);
        });

        it('find takes a required query and an optional next flag', () => {
            expect(parseQaapOfficeFindRequest({ query: 'revenue' })).to.deep.equal({ ok: true, value: { query: 'revenue' } });
            expect(parseQaapOfficeFindRequest({ query: 'revenue', next: true })).to.deep.equal({ ok: true, value: { query: 'revenue', next: true } });
            expect(parseQaapOfficeFindRequest({ query: '' }).ok).to.equal(false);
            expect(parseQaapOfficeFindRequest({ next: true }).ok).to.equal(false);
            expect(parseQaapOfficeFindRequest({ query: 'x', next: 'yes' }).ok).to.equal(false);
        });
    });

    describe('action labels', () => {
        it('describes each operation as a structured action (kind and args, no English text)', () => {
            expect(qaapAgentOfficeAction('open', { path: 'reports/report.pdf' })).to.deep.equal({ kind: 'open', args: ['report.pdf'] });
            expect(qaapAgentOfficeAction('state')).to.deep.equal({ kind: 'inspect', args: [] });
            expect(qaapAgentOfficeAction('read', { range: 'page 3' })).to.deep.equal({ kind: 'read-range', args: ['page 3'] });
            expect(qaapAgentOfficeAction('read')).to.deep.equal({ kind: 'read-view', args: [] });
            expect(qaapAgentOfficeAction('goto', { sheet: 'Sheet1', cell: 'B20' })).to.deep.equal({ kind: 'goto-target', args: ['Sheet1!B20'] });
            expect(qaapAgentOfficeAction('goto', { page: 4 })).to.deep.equal({ kind: 'goto-page', args: ['4'] });
            expect(qaapAgentOfficeAction('goto', { slide: 2 })).to.deep.equal({ kind: 'goto-slide', args: ['2'] });
            expect(qaapAgentOfficeAction('find', { query: 'revenue' })).to.deep.equal({ kind: 'find', args: ['revenue'] });
        });

        it('clips long file names and queries', () => {
            expect(qaapAgentOfficeAction('open', { path: `${'n'.repeat(80)}.pdf` }).args[0].length).to.be.lessThan(50);
            expect(qaapAgentOfficeAction('find', { query: 'q'.repeat(200) }).args[0].length).to.be.lessThan(50);
        });
    });

    describe('size-bounded results', () => {
        const row = (cell: string): string => cell;

        it('cuts a TSV of 100 cells of 30,000 characters at a row boundary, under the character budget, and says so', () => {
            const cell = 'x'.repeat(30_000);
            const tsv = Array.from({ length: 100 }, () => row(cell)).join('\n');
            const parsed = parseQaapOfficeResult('read', { app: 'spreadsheets', tsv });
            expect(parsed.ok).to.equal(true);
            const value = (parsed as { ok: true; value: Record<string, unknown> }).value;
            expect(value.truncated).to.equal(true);
            const kept = String(value.tsv);
            expect(kept.length).to.be.at.most(QAAP_AGENT_OFFICE_READ_MAX_TSV_CHARS);
            // Whole rows only: every kept line is one complete cell.
            expect(kept.split('\n').every(line => line === cell)).to.equal(true);
            expect(kept.split('\n').length).to.equal(6);
            expect(String(value.note)).to.contain('cut to fit');
            expect(JSON.stringify(value).length).to.be.lessThan(2 * 1024 * 1024);
        });

        it('leaves a small TSV alone and does not set truncated', () => {
            const parsed = parseQaapOfficeResult('read', { app: 'spreadsheets', tsv: 'a\tb\n1\t2' });
            expect(parsed).to.deep.include({ ok: true });
            expect((parsed as { value: Record<string, unknown> }).value).to.deep.include({ tsv: 'a\tb\n1\t2', truncated: false });
        });

        it('validates openedBy and workspacePath on an open or state result', () => {
            expect(parseQaapOfficeResult('state', { app: 'pdf', file: 'b.pdf', openedBy: 'user' }))
                .to.deep.include({ ok: true });
            expect((parseQaapOfficeResult('state', { app: 'pdf', file: 'b.pdf', openedBy: 'user' }) as { value: Record<string, unknown> }).value)
                .to.not.have.property('workspacePath');
            expect(parseQaapOfficeResult('state', { app: 'pdf', file: 'b.pdf', openedBy: 'robot' }).ok).to.equal(false);
        });
    });

    describe('workbook links', () => {
        it('gives the agent a ready link that opens the same cell', () => {
            const result = parseQaapOfficeResult('write_cells', {
                app: 'spreadsheets', file: 'a b/SP(1).xlsx', workspacePath: 'a b/SP(1).xlsx', location: { sheet: "S&P 500's", cell: 'C10', label: "S&P 500's · C10" },
            }) as { value: Record<string, unknown> };
            expect(result.value.link).to.equal('a%20b/SP%281%29.xlsx#S%26P%20500%27s!C10');
            expect(parseQaapWorkbookLink(String(result.value.link))).to.deep.equal({ path: 'a b/SP(1).xlsx', sheet: "S&P 500's", cell: 'C10' });
            expect(qaapWorkbookLink('b.xlsx', 'Data', 'A1')).to.equal('b.xlsx#Data!A1');
        });

        it('reads the shorter links models write', () => {
            expect(parseQaapWorkbookLink('SP500.xlsx', 'SP500.xlsx · C10')).to.deep.equal({ path: 'SP500.xlsx', cell: 'C10' });
            expect(parseQaapWorkbookLink('SP500.xlsx', 'Informe Q3')).to.deep.equal({ path: 'SP500.xlsx' });
            expect(parseQaapWorkbookLink('SP500.xlsx#C10', 'total')).to.deep.equal({ path: 'SP500.xlsx', cell: 'C10' });
            expect(parseQaapWorkbookLink('SP500.xlsx#%27S%26P%20500%27!C10')).to.deep.equal({ path: 'SP500.xlsx', sheet: 'S&P 500', cell: 'C10' });
        });

        it('refuses paths outside the workspace and other addresses', () => {
            for (const href of ['../x.xlsx', '/etc/x.xlsx', 'https://a.com/x.xlsx', '%2e%2e/x.xlsx', 'x.xlsx#nonsense', 'x.pdf', '%E0%A4%A.xlsx']) {
                expect(parseQaapWorkbookLink(href), href).to.equal(undefined);
            }
        });
    });
});
