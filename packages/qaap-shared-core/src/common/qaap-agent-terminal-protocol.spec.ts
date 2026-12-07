// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    isQaapAgentTerminalToolCall,
    parseQaapTerminalCloseRequest,
    parseQaapTerminalCreateRequest,
    parseQaapTerminalListRequest,
    parseQaapTerminalReadRequest,
    parseQaapTerminalWriteRequest,
    qaapAgentTerminalMcpOperation,
} from './qaap-agent-terminal-protocol';

const SERVER = 'qaaq_0123456789abcdef';

describe('qaap-agent-terminal-protocol', () => {
    it('recognizes terminal MCP tool calls only for the task server', () => {
        for (const name of [
            `mcp__${SERVER}__terminal_list`,
            `mcp_${SERVER}_terminal_create`,
            `${SERVER}_terminal_write`,
            `${SERVER}-terminal_read`,
            `${SERVER}/terminal_close`,
        ]) {
            expect(isQaapAgentTerminalToolCall(name, SERVER), name).to.equal(true);
        }
        expect(qaapAgentTerminalMcpOperation(`mcp__${SERVER}__terminal_read`, SERVER)).to.equal('read');
        expect(isQaapAgentTerminalToolCall('mcp__qaaq_ffffffffffffffff__terminal_list', SERVER)).to.equal(false);
        expect(isQaapAgentTerminalToolCall('terminal_list', SERVER)).to.equal(false);
        expect(isQaapAgentTerminalToolCall(`mcp__${SERVER}__preview_start`, SERVER)).to.equal(false);
    });

    it('validates list, create, write, read, and close request payloads strictly', () => {
        expect(parseQaapTerminalListRequest({})).to.deep.equal({ ok: true, value: {} });
        expect(parseQaapTerminalListRequest({ extra: 1 }).ok).to.equal(false);

        expect(parseQaapTerminalCreateRequest({ cwd: 'apps/web', title: 'Dev', command: 'npm test', waitMs: 2000 })).to.deep.equal({
            ok: true,
            value: { cwd: 'apps/web', title: 'Dev', command: 'npm test', waitMs: 2000 },
        });
        expect(parseQaapTerminalCreateRequest({ cwd: 'bad\npath' }).ok).to.equal(false);
        expect(parseQaapTerminalCreateRequest({ waitMs: 99_999 }).ok).to.equal(false);

        expect(parseQaapTerminalWriteRequest({ terminalId: 4, input: 'ls -la', appendNewline: true, waitMs: 500 })).to.deep.equal({
            ok: true,
            value: { terminalId: 4, input: 'ls -la', appendNewline: true, waitMs: 500 },
        });
        expect(parseQaapTerminalWriteRequest({ terminalId: 4, signal: 'ctrl_c' })).to.deep.equal({
            ok: true,
            value: { terminalId: 4, signal: 'ctrl_c' },
        });
        expect(parseQaapTerminalWriteRequest({ terminalId: 4 }).ok).to.equal(false);
        expect(parseQaapTerminalWriteRequest({ terminalId: -1, input: 'hi' }).ok).to.equal(false);

        expect(parseQaapTerminalReadRequest({ terminalId: 4, lines: 80, raw: false, grep: 'PASS' })).to.deep.equal({
            ok: true,
            value: { terminalId: 4, lines: 80, raw: false, grep: 'PASS' },
        });
        expect(parseQaapTerminalReadRequest({ terminalId: 4, lines: 9999 }).ok).to.equal(false);

        expect(parseQaapTerminalCloseRequest({ terminalId: 4 })).to.deep.equal({ ok: true, value: { terminalId: 4 } });
        expect(parseQaapTerminalCloseRequest({ terminalId: '4' }).ok).to.equal(false);
    });
});
