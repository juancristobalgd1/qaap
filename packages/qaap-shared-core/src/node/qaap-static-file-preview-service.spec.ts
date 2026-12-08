// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as express from '@theia/core/shared/express';
import { FileUri } from '@theia/core/lib/node';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { QAAP_STATIC_FILE_PREVIEW_CLAIM_PATH } from '@theia/qaap-adapters/lib/common/qaap-static-file-preview';
import { QAAP_PREVIEW_ROUTE_HEADER } from '../common/qaap-preview-route';
import type { QaapGithubAuthContext, QaapGithubAuthGuard } from './qaap-github-auth-guard';
import { isRealPathUnder } from './qaap-realpath-guard';
import { QaapStaticFilePreviewService, resolveQaapStaticFilePreviewPath } from './qaap-static-file-preview-service';

interface HttpResult {
    readonly status: number;
    readonly headers: http.IncomingHttpHeaders;
    readonly body: string;
}

describe('QaapStaticFilePreviewService', () => {
    const ENV_KEYS = ['QAAP_PREVIEW_BASE_DOMAIN', 'QAAP_OAUTH_PUBLIC_URL', 'QAAP_TENANT_BACKEND_MODE', 'QAAP_DESKTOP'] as const;
    const savedEnv: Partial<Record<typeof ENV_KEYS[number], string>> = {};
    let tmp: string;
    let repo: string;
    let bobRepo: string;
    let service: QaapStaticFilePreviewService;
    let server: http.Server;
    let port: number;

    function write(file: string, content: string): void {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    }

    function fakeAuth(): QaapGithubAuthGuard {
        const userRoot = (login: string): string => path.join(tmp, 'users', login);
        return {
            authenticate: (req: { headers: http.IncomingHttpHeaders }): QaapGithubAuthContext => {
                const login = req.headers['x-test-user'];
                return typeof login === 'string'
                    ? { kind: 'authenticated', userLogin: login, sessionId: 's', session: {} } as unknown as QaapGithubAuthContext
                    : { kind: 'unauthorized' } as QaapGithubAuthContext;
            },
            ownsWorkspacePathStrictly: (ctx: QaapGithubAuthContext, target: string): boolean =>
                ctx.kind === 'authenticated' && isRealPathUnder(target, userRoot(ctx.userLogin)),
            resolveUserLogin: (ctx: QaapGithubAuthContext): string | undefined => ctx.kind === 'authenticated' ? ctx.userLogin : undefined,
            logSecurityEvent: (): void => undefined,
        } as unknown as QaapGithubAuthGuard;
    }

    function request(options: { method?: string; host: string; path: string; user?: string; body?: unknown }): Promise<HttpResult> {
        return new Promise((resolve, reject) => {
            const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
            const req = http.request({
                host: '127.0.0.1',
                port,
                method: options.method ?? 'GET',
                path: options.path,
                headers: {
                    host: options.host,
                    ...(options.user ? { 'x-test-user': options.user } : {}),
                    ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
                },
            }, res => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', chunk => body += chunk);
                res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
            });
            req.on('error', reject);
            req.end(payload);
        });
    }

    async function claim(file: string, user = 'alice'): Promise<HttpResult> {
        return request({ method: 'POST', host: 'qaap.example.test', path: QAAP_STATIC_FILE_PREVIEW_CLAIM_PATH, user, body: { uri: FileUri.create(file).toString() } });
    }

    function isolated(previewUrl: string): { host: string; path: string } {
        const url = new URL(previewUrl);
        return { host: url.host, path: `${url.pathname}${url.search}` };
    }

    before(async () => {
        for (const key of ENV_KEYS) {
            savedEnv[key] = process.env[key];
            delete process.env[key];
        }
        process.env.QAAP_PREVIEW_BASE_DOMAIN = 'preview.example.test';
        process.env.QAAP_OAUTH_PUBLIC_URL = 'https://qaap.example.test';
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-static-preview-')));
        repo = path.join(tmp, 'users', 'alice', 'o', 'r');
        bobRepo = path.join(tmp, 'users', 'bob', 'o', 'r');
        fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
        write(path.join(repo, '.git', 'config'), '[remote] url = https://token@github.com/o/r');
        write(path.join(repo, '.env'), 'SECRET=1');
        write(path.join(repo, 'docs', 'index.html'), '<link rel="stylesheet" href="../assets/site.css"><h1>Docs</h1>');
        write(path.join(repo, 'docs', 'guide', 'index.html'), '<p>guide</p>');
        write(path.join(repo, 'assets', 'site.css'), 'h1 { color: red; }');
        write(path.join(repo, 'assets', 'app.js'), 'console.log(1);');
        write(path.join(bobRepo, 'secret.html'), '<p>bob</p>');
        fs.symlinkSync(bobRepo, path.join(repo, 'escape'));
        fs.symlinkSync(path.join(repo, '.env'), path.join(repo, 'env.txt'));
        fs.symlinkSync(path.join(bobRepo, 'secret.html'), path.join(repo, 'bob.html'));

        service = new QaapStaticFilePreviewService();
        (service as unknown as { auth: QaapGithubAuthGuard }).auth = fakeAuth();
        const app = express();
        app.use((req, res, next) => {
            const label = (req.headers.host ?? '').split('.')[0];
            if (/^[0-9a-f]{32}$/.test(label)) {
                if (!service.serve(label, req, res)) {
                    res.status(404).send('unknown preview host');
                }
                return;
            }
            next();
        });
        service.configure(app);
        server = http.createServer(app);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as AddressInfo).port;
    });

    after(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(tmp, { recursive: true, force: true });
        for (const key of ENV_KEYS) {
            if (savedEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = savedEnv[key];
            }
        }
    });

    it('grants the repository of the file an isolated origin and serves the file with nosniff and a sandbox', async () => {
        const claimed = await claim(path.join(repo, 'docs', 'index.html'));
        expect(claimed.status).to.equal(200);
        const { previewId, previewUrl } = JSON.parse(claimed.body);
        expect(previewId).to.match(/^[0-9a-f]{32}$/);
        expect(previewUrl).to.equal(`http://${previewId}.preview.example.test/docs/index.html`);
        // Not a tenant backend: nothing is advertised to a control plane.
        expect(claimed.headers[QAAP_PREVIEW_ROUTE_HEADER]).to.equal(undefined);

        const page = await request(isolated(previewUrl));
        expect(page.status).to.equal(200);
        expect(page.body).to.contain('<h1>Docs</h1>');
        expect(page.headers['content-type']).to.match(/^text\/html/);
        expect(page.headers['x-content-type-options']).to.equal('nosniff');
        expect(page.headers['referrer-policy']).to.equal('no-referrer');
        expect(page.headers['set-cookie']).to.equal(undefined);
        expect(page.headers['content-security-policy']).to.contain('sandbox allow-scripts');
        expect(page.headers['content-security-policy']).to.not.contain('allow-top-navigation');
        expect(page.headers['content-security-policy']).to.contain('frame-ancestors https://qaap.example.test');

        // Relative assets of the page resolve inside the same repository.
        const css = await request({ host: isolated(previewUrl).host, path: '/assets/site.css' });
        expect(css.status).to.equal(200);
        expect(css.headers['content-type']).to.match(/^text\/css/);
        const js = await request({ host: isolated(previewUrl).host, path: '/assets/app.js' });
        expect(js.headers['content-type']).to.match(/javascript/);
        expect(js.headers['x-content-type-options']).to.equal('nosniff');

        // A second file of the same repository shares the origin.
        const again = JSON.parse((await claim(path.join(repo, 'assets', 'site.css'))).body);
        expect(again.previewId).to.equal(previewId);
    });

    it('requires the capability: unknown labels and the main host are never served', async () => {
        const unknown = await request({ host: `${'0'.repeat(32)}.preview.example.test`, path: '/docs/index.html' });
        expect(unknown.status).to.equal(404);
        expect(unknown.body).to.equal('unknown preview host');
        expect(service.serve('f'.repeat(32), {} as express.Request, {} as express.Response)).to.equal(false);
    });

    it('refuses traversal, hidden files and symlinks that leave the repository', async () => {
        const { previewUrl } = JSON.parse((await claim(path.join(repo, 'docs', 'index.html'))).body);
        const host = isolated(previewUrl).host;
        const expectations: Array<[string, number]> = [
            ['/docs/../../../bob/o/r/secret.html', 400],
            ['/%2e%2e/%2e%2e/bob/o/r/secret.html', 400],
            ['/docs%2f..%2f..%2fx', 400],
            ['/docs/%00index.html', 400],
            ['/.git/config', 404],
            ['/.env', 404],
            ['/%2egit/config', 404],
            ['/env.txt', 404],
            ['/escape/secret.html', 404],
            ['/bob.html', 404],
            ['/missing.html', 404],
            ['/', 404],
        ];
        for (const [requestPath, status] of expectations) {
            const result = await request({ host, path: requestPath });
            expect(result.status, requestPath).to.equal(status);
            expect(result.body, requestPath).to.not.contain('bob');
            expect(result.body, requestPath).to.not.contain('SECRET');
            expect(result.body, requestPath).to.not.contain('token@');
        }
        const post = await request({ method: 'POST', host, path: '/docs/index.html' });
        expect(post.status).to.equal(405);
    });

    it('serves a directory index behind a trailing slash only', async () => {
        const { previewUrl } = JSON.parse((await claim(path.join(repo, 'docs', 'index.html'))).body);
        const host = isolated(previewUrl).host;
        const redirect = await request({ host, path: '/docs/guide?x=1' });
        expect(redirect.status).to.equal(301);
        expect(redirect.headers.location).to.equal('/docs/guide/?x=1');
        const index = await request({ host, path: '/docs/guide/' });
        expect(index.status).to.equal(200);
        expect(index.body).to.contain('guide');
    });

    it('refuses claims without a session, for another user\'s files, and for hidden files', async () => {
        const anonymous = await request({
            method: 'POST', host: 'qaap.example.test', path: QAAP_STATIC_FILE_PREVIEW_CLAIM_PATH,
            body: { uri: FileUri.create(path.join(repo, 'docs', 'index.html')).toString() },
        });
        expect(anonymous.status).to.equal(401);
        expect((await claim(path.join(bobRepo, 'secret.html'))).status).to.equal(403);
        // A symlink inside alice's repository that points at bob's file is still bob's file.
        expect((await claim(path.join(repo, 'bob.html'))).status).to.equal(403);
        expect((await claim(path.join(repo, '.env'))).status).to.equal(404);
        const notFile = await request({
            method: 'POST', host: 'qaap.example.test', path: QAAP_STATIC_FILE_PREVIEW_CLAIM_PATH, user: 'alice',
            body: { uri: 'https://example.com/' },
        });
        expect(notFile.status).to.equal(400);
        // Bob's own grant never reaches alice's repository.
        const bob = JSON.parse((await claim(path.join(bobRepo, 'secret.html'), 'bob')).body);
        const viaBob = await request({ host: isolated(bob.previewUrl).host, path: '/docs/index.html' });
        expect(viaBob.status).to.equal(404);
    });

    it('answers 501 without an isolated origin, so the frontend keeps the upstream mapping', async () => {
        const saved = process.env.QAAP_OAUTH_PUBLIC_URL;
        delete process.env.QAAP_OAUTH_PUBLIC_URL;
        try {
            // `qaap.example.test` is not localhost, so no local isolation applies either.
            expect((await claim(path.join(repo, 'docs', 'index.html'))).status).to.equal(501);
        } finally {
            process.env.QAAP_OAUTH_PUBLIC_URL = saved;
        }
    });

    it('advertises the host label to the control plane from a tenant backend', async () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        try {
            const claimed = await claim(path.join(repo, 'docs', 'index.html'));
            const { previewId } = JSON.parse(claimed.body);
            expect(claimed.headers[QAAP_PREVIEW_ROUTE_HEADER]).to.equal(`preview:${previewId}`);
        } finally {
            delete process.env.QAAP_TENANT_BACKEND_MODE;
        }
    });

    it('resolves request paths only below the root', () => {
        expect(resolveQaapStaticFilePreviewPath(repo, '/docs/index.html')).to.deep.equal({ kind: 'file', filePath: path.join(repo, 'docs', 'index.html') });
        expect(resolveQaapStaticFilePreviewPath(repo, '/../x').kind).to.equal('bad-request');
        expect(resolveQaapStaticFilePreviewPath(repo, '/%E0%A4%A').kind).to.equal('bad-request');
        expect(resolveQaapStaticFilePreviewPath(repo, '/assets/').kind).to.equal('not-found');
    });
});
