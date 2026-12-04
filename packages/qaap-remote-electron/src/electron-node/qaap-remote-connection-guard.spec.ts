// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { expect } from 'chai';
import { QAAP_REMOTE_TOKEN_QUERY_PARAMETER } from '../common/qaap-remote-connection-token-protocol';
import { QAAP_REMOTE_TOKEN_FILE_ENV, QaapRemoteConnectionCredentials, QaapRemoteConnectionTokens } from './qaap-remote-connection-credentials';
import { QaapRemoteConnectionGuard } from './qaap-remote-connection-guard';
import { QaapRemoteConnectionTokenServiceImpl } from './qaap-remote-connection-token-service';

const credentials: QaapRemoteConnectionCredentials = { cookieName: 'qaap-remote-0123456789abcdef', token: 'a'.repeat(64) };
const wrongToken = 'b'.repeat(64);

interface FakeResponse {
    statusCode?: number;
    redirectedTo?: string;
    body?: string;
    cookies: Array<{ name: string; value: string; options: Record<string, unknown> }>;
    headers: Record<string, string>;
}

describe('QaapRemoteConnectionGuard (the backend started on an SSH server)', () => {

    let folder: string;
    let tokenFile: string;
    let savedEnv: string | undefined;
    let savedBackend: string | undefined;
    let logged: string[];

    beforeEach(() => {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-remote-guard-'));
        tokenFile = path.join(folder, credentials.cookieName);
        savedEnv = process.env[QAAP_REMOTE_TOKEN_FILE_ENV];
        savedBackend = process.env.QAAP_REMOTE_BACKEND;
        delete process.env.QAAP_REMOTE_BACKEND;
        logged = [];
    });

    afterEach(() => {
        fs.rmSync(folder, { recursive: true, force: true });
        restore(QAAP_REMOTE_TOKEN_FILE_ENV, savedEnv);
        restore('QAAP_REMOTE_BACKEND', savedBackend);
    });

    function restore(name: string, value: string | undefined): void {
        if (value === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = value;
        }
    }

    function writeCredentials(content: string = QaapRemoteConnectionCredentials.serialize(credentials)): void {
        fs.writeFileSync(tokenFile, content, { mode: 0o600 });
        process.env[QAAP_REMOTE_TOKEN_FILE_ENV] = tokenFile;
    }

    /** A guard as the backend creates it. `remote` is `--remote`; `toolGateRoutes` are the paths agents call with their own token. */
    function createGuard(options: { remote?: boolean; toolGateRoutes?: string[] } = {}): {
        guard: QaapRemoteConnectionGuard; handler: (req: unknown, res: unknown, next: () => void) => void;
    } {
        const handlers: Array<(req: never, res: never, next: () => void) => void> = [];
        const guard = new QaapRemoteConnectionGuard();
        Object.assign(guard, {
            backendRemoteService: { isRemoteServer: () => options.remote ?? true },
            earlyMiddleware: { handlers },
            tokenAuthenticatedRoutes: options.toolGateRoutes
                ? { isToolGateRequest: (incoming: http.IncomingMessage) => options.toolGateRoutes!.includes(incoming.url ?? '') }
                : undefined,
            logger: { warn: (message: string) => { logged.push(message); }, error: (message: string) => { logged.push(message); } }
        });
        guard.initialize();
        return { guard, handler: handlers[0] as never };
    }

    const cookieHeader = (name: string, value: string): string => `a=b; ${name}=${value}; theia-connection-token=whatever`;

    function request(overrides: { method?: string; url?: string; cookie?: string; query?: Record<string, string>; headers?: Record<string, string> } = {}): http.IncomingMessage {
        const url = overrides.url ?? '/';
        const query = overrides.query ?? Object.fromEntries(new URL(url, 'http://localhost').searchParams);
        return {
            method: overrides.method ?? 'GET', url, originalUrl: url, query,
            headers: { ...(overrides.cookie === undefined ? {} : { cookie: overrides.cookie }), ...overrides.headers }
        } as unknown as http.IncomingMessage;
    }

    function call(handler: (req: never, res: never, next: () => void) => void, req: http.IncomingMessage): { passed: boolean; response: FakeResponse } {
        const response: FakeResponse = { cookies: [], headers: {} };
        const res = {
            status: (code: number) => { response.statusCode = code; return res; },
            type: () => res,
            setHeader: (name: string, value: string) => { response.headers[name] = value; return res; },
            send: (body: string) => { response.body = body; return res; },
            cookie: (name: string, value: string, options: Record<string, unknown>) => { response.cookies.push({ name, value, options }); return res; },
            redirect: (code: number, location: string) => { response.statusCode = code; response.redirectedTo = location; return res; }
        };
        let passed = false;
        handler(req as never, res as never, () => { passed = true; });
        return { passed, response };
    }

    describe('reading the credentials', () => {

        it('reads the file, deletes it, and removes its path from the environment of the processes the backend starts', () => {
            writeCredentials();
            createGuard();
            expect(fs.existsSync(tokenFile), 'the file is deleted once read').to.equal(false);
            expect(process.env[QAAP_REMOTE_TOKEN_FILE_ENV]).to.equal(undefined);
        });

        for (const [what, content] of Object.entries({
            'is not JSON': 'not json',
            'has a token of the wrong shape': JSON.stringify({ cookieName: credentials.cookieName, token: 'short' }),
            'has a cookie name of the wrong shape': JSON.stringify({ cookieName: 'theia-connection-token', token: credentials.token }),
            'is empty': ''
        })) {
            it(`refuses everything, even a request with the right cookie, when the file ${what}`, () => {
                writeCredentials(content);
                const { guard, handler } = createGuard();
                expect(guard.allowWsUpgrade({ headers: { cookie: cookieHeader(credentials.cookieName, credentials.token) } } as http.IncomingMessage)).to.equal(false);
                expect(call(handler, request({ cookie: cookieHeader(credentials.cookieName, credentials.token) })).passed).to.equal(false);
                expect(logged.some(line => line.includes('missing or invalid'))).to.equal(true);
                expect(fs.existsSync(tokenFile), 'an invalid file is deleted as well').to.equal(false);
            });
        }

        it('refuses everything when there is no file at all', () => {
            delete process.env[QAAP_REMOTE_TOKEN_FILE_ENV];
            const { guard, handler } = createGuard();
            expect(guard.allowWsUpgrade({ headers: {} } as http.IncomingMessage)).to.equal(false);
            const { passed, response } = call(handler, request());
            expect(passed).to.equal(false);
            expect(response.statusCode).to.equal(401);
        });

        it('does nothing on a backend that was not started for an SSH connection', () => {
            const { guard, handler } = createGuard({ remote: false });
            expect(handler, 'no middleware is installed').to.equal(undefined);
            expect(guard.allowWsUpgrade({ headers: {} } as http.IncomingMessage)).to.equal(true);
        });

        it('also guards a backend that only carries Qaap\'s remote marker', () => {
            process.env.QAAP_REMOTE_BACKEND = '1';
            const { guard } = createGuard({ remote: false });
            expect(guard.allowWsUpgrade({ headers: {} } as http.IncomingMessage)).to.equal(false);
        });
    });

    describe('WebSocket upgrades', () => {

        it('accepts the connection\'s cookie and nothing else', () => {
            writeCredentials();
            const { guard } = createGuard();
            const ws = (cookie?: string): boolean => guard.allowWsUpgrade({ headers: cookie === undefined ? {} : { cookie } } as http.IncomingMessage);
            expect(ws(cookieHeader(credentials.cookieName, credentials.token))).to.equal(true);
            expect(ws()).to.equal(false);
            expect(ws('')).to.equal(false);
            expect(ws(cookieHeader(credentials.cookieName, wrongToken))).to.equal(false);
            expect(ws(cookieHeader(credentials.cookieName, credentials.token.slice(0, 63)))).to.equal(false);
            expect(ws(cookieHeader('qaap-remote-ffffffffffffffff', credentials.token)), 'the cookie of another connection').to.equal(false);
            expect(ws(`theia-connection-token=${credentials.token}`), 'Theia\'s own cookie is not enough').to.equal(false);
            expect(ws('%%%malformed;;==')).to.equal(false);
        });

        it('does not take the token from the query or the headers of an upgrade', () => {
            writeCredentials();
            const { guard } = createGuard();
            const upgrade = {
                url: `/socket.io/?${QAAP_REMOTE_TOKEN_QUERY_PARAMETER}=${credentials.token}`,
                headers: { authorization: `Bearer ${credentials.token}` }
            } as http.IncomingMessage;
            expect(guard.allowWsUpgrade(upgrade)).to.equal(false);
        });
    });

    describe('a page of ANOTHER server through another tunnel (cookies of localhost are shared by every port)', () => {
        const valid = cookieHeader(credentials.cookieName, credentials.token);
        const ownHost = 'localhost:49613';

        function upgrade(headers: Record<string, string>, guardOptions: { remote?: boolean } = {}): boolean {
            writeCredentials();
            const { guard } = createGuard(guardOptions);
            return guard.allowWsUpgrade({ headers: { cookie: valid, host: ownHost, ...headers } } as http.IncomingMessage);
        }

        function http_(overrides: Parameters<typeof request>[0] = {}): { passed: boolean; response: FakeResponse } {
            writeCredentials();
            const { handler } = createGuard();
            return call(handler, request({ cookie: valid, ...overrides, headers: { host: ownHost, ...overrides?.headers } }));
        }

        it('refuses a WebSocket whose Origin is another tunnel\'s page even though the browser attached the right cookie', () => {
            expect(upgrade({ origin: 'http://localhost:49999' })).to.equal(false);
            expect(upgrade({ origin: 'http://127.0.0.1:49613' }), 'the same port under another name is another origin').to.equal(false);
            expect(upgrade({ origin: 'null' })).to.equal(false);
            expect(upgrade({ origin: 'https://evil.example' })).to.equal(false);
            expect(upgrade({ origin: 'http://localhost:49613.evil.example' })).to.equal(false);
        });

        it('refuses a WebSocket the browser marks same-site (another port of localhost) or cross-site, with the cookie attached', () => {
            for (const site of ['same-site', 'cross-site', 'weird']) {
                expect(upgrade({ origin: `http://${ownHost}`, 'sec-fetch-site': site }), site).to.equal(false);
            }
        });

        it('accepts the window\'s own WebSocket: its Origin is its own address', () => {
            expect(upgrade({ origin: `http://${ownHost}`, 'sec-fetch-site': 'same-origin' })).to.equal(true);
            expect(upgrade({ origin: `http://${ownHost}` })).to.equal(true);
        });

        it('accepts a client that is not a browser (no Origin, no Sec-Fetch headers) with the cookie', () => {
            expect(upgrade({})).to.equal(true);
        });

        it('still refuses a page of its own origin without the cookie', () => {
            writeCredentials();
            const { guard } = createGuard();
            expect(guard.allowWsUpgrade({ headers: { host: ownHost, origin: `http://${ownHost}`, 'sec-fetch-site': 'same-origin' } } as http.IncomingMessage)).to.equal(false);
        });

        it('refuses a request that changes things when its Origin is not the backend\'s own, with the cookie attached', () => {
            for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
                const outcome = http_({ method, url: '/qaap/api/agent-tasks', headers: { origin: 'http://localhost:49999' } });
                expect(outcome.passed, method).to.equal(false);
                expect(outcome.response.statusCode, method).to.equal(403);
            }
            expect(http_({ method: 'POST', headers: { origin: 'null' } }).passed).to.equal(false);
        });

        it('refuses any request the browser marks same-site or cross-site, a plain GET navigation included', () => {
            for (const site of ['same-site', 'cross-site']) {
                for (const method of ['GET', 'HEAD', 'POST']) {
                    const outcome = http_({ method, headers: { 'sec-fetch-site': site } });
                    expect(outcome.passed, `${method} ${site}`).to.equal(false);
                    expect(outcome.response.statusCode, `${method} ${site}`).to.equal(403);
                }
            }
        });

        it('does not hand the cookie to a first request that another site sent, even with the right token in its query', () => {
            writeCredentials();
            const { handler } = createGuard();
            const outcome = call(handler, request({
                url: `/?${QAAP_REMOTE_TOKEN_QUERY_PARAMETER}=${credentials.token}`,
                headers: { host: ownHost, 'sec-fetch-site': 'cross-site' }
            }));
            expect(outcome.passed).to.equal(false);
            expect(outcome.response.cookies).to.deep.equal([]);
            expect(outcome.response.statusCode).to.equal(403);
        });

        it('lets the window\'s own requests through: the desktop opening the address, its scripts, its API calls and WebSockets', () => {
            expect(http_({ headers: { 'sec-fetch-site': 'none' } }).passed, 'navigation opened by the desktop').to.equal(true);
            expect(http_({ headers: { 'sec-fetch-site': 'same-origin' } }).passed, 'script').to.equal(true);
            expect(http_({ method: 'POST', headers: { origin: `http://${ownHost}`, 'sec-fetch-site': 'same-origin' } }).passed, 'API call').to.equal(true);
            expect(http_({ method: 'POST' }).passed, 'a client that sends neither header').to.equal(true);
        });

        it('hands the cookie to the first request the desktop itself opened (Sec-Fetch-Site: none)', () => {
            writeCredentials();
            const { handler } = createGuard();
            const outcome = call(handler, request({
                url: `/?port=49613&${QAAP_REMOTE_TOKEN_QUERY_PARAMETER}=${credentials.token}`,
                headers: { host: ownHost, 'sec-fetch-site': 'none' }
            }));
            expect(outcome.passed).to.equal(false);
            expect(outcome.response.cookies).to.have.length(1);
            expect(outcome.response.redirectedTo).to.equal('/?port=49613');
        });

        it('applies to the routes the agents call with their own token too: a browser page of another origin cannot use them', () => {
            writeCredentials();
            const { handler } = createGuard({ toolGateRoutes: ['/qaap/api/tool-gate/decide'] });
            const cross = call(handler, request({ method: 'POST', url: '/qaap/api/tool-gate/decide', headers: { host: ownHost, origin: 'http://localhost:49999' } }));
            expect(cross.passed).to.equal(false);
            const agent = call(handler, request({ method: 'POST', url: '/qaap/api/tool-gate/decide', headers: { host: ownHost } }));
            expect(agent.passed, 'the agent\'s own process sends no Origin').to.equal(true);
        });
    });

    describe('HTTP requests', () => {

        it('answers 401 to a request without the cookie, for the page and the API alike, with no detail', () => {
            writeCredentials();
            const { handler } = createGuard();
            for (const url of ['/', '/index.html', '/bundle.js', '/qaap/api/agent/tasks', '/mini-browser/home/u/.ssh/id_rsa', '/files/?uri=file:///etc/passwd']) {
                const { passed, response } = call(handler, request({ url }));
                expect(passed, url).to.equal(false);
                expect(response.statusCode, url).to.equal(401);
                expect(response.body).to.equal('Unauthorized');
                expect(response.headers['Cache-Control']).to.equal('no-store');
            }
            for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
                expect(call(handler, request({ method, url: '/qaap/api/agent/tasks' })).passed, method).to.equal(false);
            }
        });

        it('lets a request with the connection\'s cookie through', () => {
            writeCredentials();
            const { handler } = createGuard();
            const { passed, response } = call(handler, request({ url: '/qaap/api/agent/tasks', method: 'POST', cookie: cookieHeader(credentials.cookieName, credentials.token) }));
            expect(passed).to.equal(true);
            expect(response.statusCode).to.equal(undefined);
        });

        it('refuses a wrong cookie value and a cookie of the same name with another token', () => {
            writeCredentials();
            const { handler } = createGuard();
            expect(call(handler, request({ cookie: cookieHeader(credentials.cookieName, wrongToken) })).passed).to.equal(false);
            expect(call(handler, request({ cookie: cookieHeader(credentials.cookieName, '') })).passed).to.equal(false);
        });

        describe('the first request of a window (the token in the query)', () => {

            it('sets an HttpOnly, SameSite=Strict cookie and redirects to the same address without the token', () => {
                writeCredentials();
                const { handler } = createGuard();
                const url = `/?port=49613&localPort=3000&${QAAP_REMOTE_TOKEN_QUERY_PARAMETER}=${credentials.token}`;
                const { passed, response } = call(handler, request({ url }));
                expect(passed, 'the page is not served on this request').to.equal(false);
                expect(response.statusCode).to.equal(302);
                expect(response.redirectedTo).to.equal('/?port=49613&localPort=3000');
                expect(response.redirectedTo).to.not.contain(credentials.token);
                expect(response.cookies).to.deep.equal([{ name: credentials.cookieName, value: credentials.token, options: { httpOnly: true, sameSite: 'strict', path: '/' } }]);
                expect(response.headers['Cache-Control']).to.equal('no-store');
            });

            it('keeps the path and the other parameters, and works for HEAD as well', () => {
                writeCredentials();
                const { handler } = createGuard();
                const { response } = call(handler, request({ method: 'HEAD', url: `/some/path?a=1&${QAAP_REMOTE_TOKEN_QUERY_PARAMETER}=${credentials.token}&b=2` }));
                expect(response.redirectedTo).to.equal('/some/path?a=1&b=2');
            });

            it('never redirects to another site, whatever the path looks like', () => {
                writeCredentials();
                const { handler } = createGuard();
                const withToken = `${QAAP_REMOTE_TOKEN_QUERY_PARAMETER}=${credentials.token}`;
                for (const url of [`//evil.example/x?${withToken}`, `///evil.example?${withToken}`, `/\\evil.example?${withToken}`]) {
                    const { response } = call(handler, request({ url }));
                    expect(response.redirectedTo, url).to.match(/^\/(?!\/)/);
                }
            });

            it('refuses a wrong token, a token in the wrong place and a token on a request that changes things', () => {
                writeCredentials();
                const { handler } = createGuard();
                expect(call(handler, request({ url: `/?${QAAP_REMOTE_TOKEN_QUERY_PARAMETER}=${wrongToken}` })).passed).to.equal(false);
                expect(call(handler, request({ url: `/?${QAAP_REMOTE_TOKEN_QUERY_PARAMETER}=${wrongToken}` })).response.cookies).to.deep.equal([]);
                expect(call(handler, request({ url: `/?token=${credentials.token}` })).response.statusCode).to.equal(401);
                for (const method of ['POST', 'PUT', 'DELETE']) {
                    const { response } = call(handler, request({ method, url: `/x?${QAAP_REMOTE_TOKEN_QUERY_PARAMETER}=${credentials.token}` }));
                    expect(response.statusCode, method).to.equal(401);
                    expect(response.cookies, method).to.deep.equal([]);
                }
                // An array of values (`?t=a&t=b`) is not the token.
                const twice = { [QAAP_REMOTE_TOKEN_QUERY_PARAMETER]: [credentials.token, credentials.token] as never };
                expect(call(handler, request({ url: '/', query: twice })).passed).to.equal(false);
            });
        });

        describe('the routes agents call with their own token', () => {

            it('leaves those routes alone, and only those, when the desktop\'s validator knows them', () => {
                writeCredentials();
                const { handler } = createGuard({ toolGateRoutes: ['/qaap/api/tool-gate/evaluate'] });
                expect(call(handler, request({ method: 'POST', url: '/qaap/api/tool-gate/evaluate' })).passed).to.equal(true);
                expect(call(handler, request({ method: 'POST', url: '/qaap/api/tool-gate/other' })).passed).to.equal(false);
                expect(call(handler, request({ url: '/qaap/api/agent/tasks' })).passed).to.equal(false);
            });

            it('leaves nothing open when there is no such validator', () => {
                writeCredentials();
                const { handler } = createGuard();
                expect(call(handler, request({ method: 'POST', url: '/qaap/api/tool-gate/evaluate' })).passed).to.equal(false);
            });

            it('treats a validator that fails as "not one of those routes"', () => {
                writeCredentials();
                const { guard, handler } = createGuard();
                Object.assign(guard, { tokenAuthenticatedRoutes: { isToolGateRequest: () => { throw new Error('boom'); } } });
                expect(call(handler, request({ method: 'POST', url: '/qaap/api/tool-gate/evaluate' })).passed).to.equal(false);
            });
        });
    });

    it('does not flood the log: one line a minute for the refusals', () => {
        writeCredentials();
        const { handler } = createGuard();
        for (let i = 0; i < 50; i++) {
            call(handler, request());
        }
        expect(logged.filter(line => line.includes('Refused'))).to.have.length(1);
    });
});

describe('QaapRemoteConnectionCredentials', () => {

    it('makes 256 random bits and a cookie name of its own for every connection', () => {
        const first = QaapRemoteConnectionCredentials.create();
        const second = QaapRemoteConnectionCredentials.create();
        expect(first.token).to.match(/^[0-9a-f]{64}$/);
        expect(first.cookieName).to.match(/^qaap-remote-[0-9a-f]{16}$/);
        expect(first.token).to.not.equal(second.token);
        expect(first.cookieName).to.not.equal(second.cookieName);
    });

    it('round-trips through the file format, and parses nothing else', () => {
        const made = QaapRemoteConnectionCredentials.create();
        expect(QaapRemoteConnectionCredentials.parse(QaapRemoteConnectionCredentials.serialize(made))).to.deep.equal(made);
        for (const bad of ['', '{}', '[]', 'null', '"x"', '{"cookieName":1,"token":2}', JSON.stringify({ cookieName: made.cookieName, token: made.token.toUpperCase() }),
            JSON.stringify({ cookieName: `${made.cookieName}x`, token: made.token })]) {
            expect(QaapRemoteConnectionCredentials.parse(bad), bad).to.equal(undefined);
        }
    });

    it('compares tokens without accepting anything that is not the exact string', () => {
        const { token } = credentials;
        expect(QaapRemoteConnectionCredentials.tokenMatches(token, token)).to.equal(true);
        expect(QaapRemoteConnectionCredentials.tokenMatches(token, wrongToken)).to.equal(false);
        expect(QaapRemoteConnectionCredentials.tokenMatches(token, `${token}a`)).to.equal(false);
        expect(QaapRemoteConnectionCredentials.tokenMatches(token, undefined)).to.equal(false);
        expect(QaapRemoteConnectionCredentials.tokenMatches(token, [token])).to.equal(false);
    });
});

describe('QaapRemoteConnectionTokenServiceImpl', () => {

    it('hands a connection\'s token to the window that asks for its tunnel port, and nothing for any other port', async () => {
        const tokens = new QaapRemoteConnectionTokens();
        tokens.register(49613, credentials);
        const service = new QaapRemoteConnectionTokenServiceImpl();
        Object.assign(service, { tokens });
        expect(await service.getToken('49613')).to.equal(credentials.token);
        expect(await service.getToken('49614')).to.equal(undefined);
        expect(await service.getToken('not a port')).to.equal(undefined);
        expect(await service.getToken('')).to.equal(undefined);
        tokens.forget(49613);
        expect(await service.getToken('49613')).to.equal(undefined);
    });
});
