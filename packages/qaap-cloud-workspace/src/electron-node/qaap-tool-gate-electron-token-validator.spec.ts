// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import { expect } from 'chai';
import { ElectronSecurityToken } from '@theia/core/lib/electron-common/electron-token';
import { QaapToolGateElectronTokenValidator } from './qaap-tool-gate-electron-token-validator';

class TestValidator extends QaapToolGateElectronTokenValidator {
    constructor() {
        super();
        this.electronSecurityToken = { value: 'window-token' };
    }
}

function request(method: string, url: string, cookie?: string): http.IncomingMessage {
    return { method, url, headers: cookie ? { cookie } : {} } as unknown as http.IncomingMessage;
}

const WINDOW_COOKIE = `${ElectronSecurityToken}=${encodeURIComponent(JSON.stringify({ value: 'window-token' }))}`;

describe('QaapToolGateElectronTokenValidator', () => {

    it('lets an agent process reach the tool gate without the window cookie (it was a 403 on desktop)', () => {
        const validator = new TestValidator();
        expect(validator.allowRequest(request('POST', '/qaap/api/tool-gate/evaluate'))).to.equal(true);
        expect(validator.allowRequest(request('POST', '/qaap/api/tool-gate/arm'))).to.equal(true);
        expect(validator.allowRequest(request('GET', '/qaap/api/tool-gate/health?x=1'))).to.equal(true);
    });

    it('lets the agent preview shim reach its token-authenticated routes, not the user preview routes', () => {
        // Desktop QA, 26 Nov 2026: every preview_* call from Pi answered 403 before reaching the endpoint.
        const validator = new TestValidator();
        expect(validator.allowRequest(request('POST', '/qaap/api/agent-preview/start'))).to.equal(true);
        expect(validator.allowRequest(request('POST', '/qaap/api/agent-preview/status'))).to.equal(true);
        expect(validator.allowRequest(request('POST', '/qaap/api/agent-preview/snapshot'))).to.equal(true);
        expect(validator.allowRequest(request('POST', '/qaap/api/preview/start'))).to.equal(false);
        expect(validator.allowRequest(request('POST', '/qaap/api/agent-preview/start/../../agent-tasks'))).to.equal(false);
    });

    it('lets the device shim reach its token-authenticated routes, not other paths under it', () => {
        const validator = new TestValidator();
        expect(validator.allowRequest(request('POST', '/qaap/api/agent-device/list'))).to.equal(true);
        expect(validator.allowRequest(request('POST', '/qaap/api/agent-device/run'))).to.equal(true);
        expect(validator.allowRequest(request('POST', '/qaap/api/agent-device/screenshot'))).to.equal(true);
        expect(validator.allowRequest(request('POST', '/qaap/api/agent-device/run/../../agent-tasks'))).to.equal(false);
        expect(validator.allowRequest(request('POST', '/qaap/api/agent-device/other'))).to.equal(false);
        expect(validator.allowRequest(request('POST', '/qaap/api/user-device/open'))).to.equal(false);
    });

    it('lets the user MCP shim reach its token-authenticated routes, not the user-session MCP API', () => {
const validator = new TestValidator();
        expect(validator.allowRequest(request('GET', '/qaap/api/agent-mcp/user/tools'))).to.equal(true);
        expect(validator.allowRequest(request('POST', '/qaap/api/agent-mcp/user/call'))).to.equal(true);
        expect(validator.allowRequest(request('POST', '/qaap/api/agent-mcp/user/call/../../agent-tasks'))).to.equal(false);
        expect(validator.allowRequest(request('POST', '/qaap/api/agent-mcp/user/other'))).to.equal(false);
        // The routes a signed-in user manages servers and attachments on keep the window's cookie.
        expect(validator.allowRequest(request('GET', '/qaap/api/user-mcp'))).to.equal(false);
        expect(validator.allowRequest(request('PUT', '/qaap/api/user-mcp/conversations/c1'))).to.equal(false);
    });

    it('keeps the cookie check for every other route, method or path trick', () => {
        const validator = new TestValidator();
        for (const [method, url] of [
            ['POST', '/qaap/api/agent-tasks'],
            ['GET', '/qaap/api/tool-gate'],
            ['GET', '/qaap/api/tool-gate/'],
            ['POST', '/qaap/api/tool-gate/evaluate/../../agent-tasks'],
            ['POST', '/qaap/api/tool-gate/%65valuate'],
            ['POST', '/qaap/api/tool-gate/evaluatex'],
            ['DELETE', '/qaap/api/tool-gate/evaluate'],
        ]) {
            expect(validator.allowRequest(request(method, url)), `${method} ${url}`).to.equal(false);
        }
        expect(validator.allowRequest(request('POST', '/qaap/api/agent-tasks', WINDOW_COOKIE))).to.equal(true);
    });

    it('admits only task-token POSTs and keeps workspace files behind the window cookie', () => {
        const validator = new TestValidator();
        for (const suffix of ['office/open', 'office/read', 'terminal/list', 'automations/list', 'threads/list', 'question/ask', 'secret/request']) {
            const url = `/qaap/api/agent-${suffix}`;
            expect(validator.allowRequest(request('POST', url)), url).to.equal(true);
            expect(validator.allowRequest(request('GET', url)), url).to.equal(false);
        }
        for (const path of ['file', 'file?path=a.xlsx', 'open/../file', '%6fpen', 'unknown']) {
            for (const method of ['GET', 'POST', 'PUT']) {
                expect(validator.allowRequest(request(method, `/qaap/api/agent-office/${path}`))).to.equal(false);
            }
        }
    });

    it('never exempts a WebSocket upgrade', () => {
        const validator = new TestValidator();
        expect(validator.allowWsUpgrade(request('GET', '/qaap/api/tool-gate/health'))).to.equal(false);
        expect(validator.allowWsUpgrade(request('GET', '/services', WINDOW_COOKIE))).to.equal(true);
    });
});
