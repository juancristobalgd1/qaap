// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';
import { QaapFrontendStaticServer, qaapIsImmutableHashedChunkPath, qaapIsMissingFrontendChunkRequest, resolveQaapLegalPagesDir } from './qaap-immutable-chunk-cache-contribution';

describe('qaap-immutable-chunk-cache-contribution patterns', () => {

    it('matches hashed chunk js/css assets, including .map and .gz suffixes', () => {
        const samples = [
            '/chunk-ABCD1234.js',
            '/chunk-ABCD1234.css',
            '/chunk-ABCD1234.js.map',
            '/chunk-ABCD1234.css.map',
            '/chunk-ABCD1234.js.gz',
            '/chunk-ABCD1234.css.gz',
            '/chunk-ABCD1234.js.map.gz',
            '/chunk-ABCD1234.js.br',
            '/chunk-ABCD1234.css.br',
            '/chunk-A1B2C3D4.js',
        ];
        for (const sample of samples) {
            expect(qaapIsImmutableHashedChunkPath(sample), sample).to.equal(true);
        }
    });

    it('does not match non-hashed frontend assets', () => {
        const samples = [
            '/bundle.js',
            '/bundle.js.map',
            '/index.html',
            '/worker.js',
            '/manifest.webmanifest',
            '/service-worker.js',
            '/bundle.js.br',
            '/service-worker.js.br',
            '/service-worker.js.gz',
            '/chunk-abcd1234.js', // lower-case hash is not the esbuild hash format
            // Note: nested paths are guarded at the server level (top-level dirname check);
            // the matcher itself is basename-scoped.
            '/chunk-ABCD1234.png',
        ];
        for (const sample of samples) {
            expect(qaapIsImmutableHashedChunkPath(sample), sample).to.equal(false);
        }
    });

    it('keeps immutable chunk bytes untouched in the frontend static sync', () => {
        // A query stamp written into a chunk after esbuild hashed it makes one immutable URL
        // carry different bytes per build and duplicates the module graph after a rebuild.
        const sync = fs.readFileSync(
            path.resolve(__dirname, '../../../../examples/browser/scripts/copy-frontend-static.mjs'),
            'utf8',
        );
        expect(sync).to.include('verifyFrontendChunkGraph();');
        expect(sync).to.not.match(/\$2\?qaap-build=/);
        expect(sync).to.not.include('patchFrontendChunkImports');
    });

    it('resolves packaged legal HTML from the qaap-product resources tree', () => {
        const legalDir = resolveQaapLegalPagesDir();
        expect(path.basename(legalDir)).to.equal('legal');
        expect(fs.existsSync(path.join(legalDir, 'terms.html'))).to.equal(true);
        expect(fs.existsSync(path.join(legalDir, 'privacy.html'))).to.equal(true);
        expect(fs.existsSync(path.join(legalDir, 'legal.css'))).to.equal(true);
    });

    describe('configure(app)', () => {

        interface RecordedRoute {
            path: string;
            handler: (req: unknown, res: unknown) => void;
        }

        const configureWithFakeApp = (): { disabled: string[], routes: RecordedRoute[] } => {
            const disabled: string[] = [];
            const routes: RecordedRoute[] = [];
            const fakeApp = {
                disable: (setting: string) => { disabled.push(setting); },
                get: (routePath: string, handler: RecordedRoute['handler']) => { routes.push({ path: routePath, handler }); },
                use: () => undefined,
            };
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            new QaapFrontendStaticServer().configure(fakeApp as any);
            return { disabled, routes };
        };

        it('disables the x-powered-by header', () => {
            expect(configureWithFakeApp().disabled).to.deep.equal(['x-powered-by']);
        });

        it('redirects /favicon.ico to the packaged logo with a one-day cache', () => {
            const { routes } = configureWithFakeApp();
            const favicon = routes.find(route => route.path === '/favicon.ico');
            expect(favicon, 'favicon route registered').to.not.equal(undefined);
            const headers: Record<string, string> = {};
            let redirected: [number, string] | undefined;
            const res = {
                setHeader: (name: string, value: string) => { headers[name] = value; },
                redirect: (status: number, location: string) => { redirected = [status, location]; },
            };
            favicon!.handler({}, res);
            expect(headers['Cache-Control']).to.equal('public, max-age=86400');
            expect(redirected).to.deep.equal([302, '/media/qaap-logo.svg']);
            expect(fs.existsSync(path.resolve(__dirname, '../../../../examples/browser/media/qaap-logo.svg'))).to.equal(true);
        });
    });

    describe('static headers for compressed companions', () => {

        const headersFor = (file: string): Record<string, string> => {
            const headers: Record<string, string> = {};
            const res = { setHeader: (name: string, value: string) => { headers[name] = value; } };
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (new QaapFrontendStaticServer() as any).setStaticHeaders(res, path.join('/srv/frontend', file), '/srv/frontend');
            return headers;
        };

        for (const suffix of ['.br', '.gz']) {
            it(`keeps the service worker headers for service-worker.js${suffix}`, () => {
                expect(headersFor('service-worker.js' + suffix)).to.deep.equal({
                    'Cache-Control': 'no-cache, no-store, must-revalidate',
                    'Service-Worker-Allowed': '/',
                    'Content-Type': 'application/javascript; charset=utf-8',
                });
            });
        }

        it('keeps revalidation for compressed manifest and index companions, immutable for hashed chunks', () => {
            expect(headersFor('manifest.webmanifest.br')['Cache-Control']).to.equal('no-cache');
            expect(headersFor('index.html.gz')['Cache-Control']).to.equal('no-cache');
            expect(headersFor('chunk-ABCD1234.js.br')['Cache-Control']).to.equal('public, max-age=31536000, immutable');
            expect(headersFor('bundle.js.br')).to.deep.equal({});
        });

        it('judges top-level against the normalized frontend dir, never a nested lookalike', () => {
            const cacheControlFor = (filePath: string, frontendDir: string): string | undefined => {
                const headers: Record<string, string> = {};
                const res = { setHeader: (name: string, value: string) => { headers[name] = value; } };
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                (new QaapFrontendStaticServer() as any).setStaticHeaders(res, filePath, frontendDir);
                return headers['Cache-Control'];
            };
            const chunk = path.join('/srv/frontend', 'chunk-ABCD1234.js');
            for (const frontendDir of ['/srv/frontend', '/srv/frontend/', '/srv/./frontend', '/srv/other/../frontend']) {
                expect(cacheControlFor(chunk, frontendDir), frontendDir).to.equal('public, max-age=31536000, immutable');
            }
            expect(cacheControlFor(path.join('/srv/frontend', 'nested', 'chunk-ABCD1234.js'), '/srv/frontend')).to.equal(undefined);
        });
    });

    describe('missing hashed chunks after a deploy', () => {

        it('claims only top-level hashed chunks on the Qaap host', () => {
            expect(qaapIsMissingFrontendChunkRequest('GET', '/chunk-ABC123.js', 'qaaq.dev', 'preview.qaaq.dev')).to.equal(true);
            expect(qaapIsMissingFrontendChunkRequest('HEAD', '/chunk-ABC123.css?v=1', 'qaaq.dev', 'preview.qaaq.dev')).to.equal(true);
            expect(qaapIsMissingFrontendChunkRequest('GET', '/chunk-ABC123.js.map', 'qaaq.dev', 'preview.qaaq.dev')).to.equal(true);
            expect(qaapIsMissingFrontendChunkRequest('POST', '/chunk-ABC123.js', 'qaaq.dev', 'preview.qaaq.dev')).to.equal(false);
            expect(qaapIsMissingFrontendChunkRequest('GET', '/bundle.js', 'qaaq.dev', 'preview.qaaq.dev')).to.equal(false);
            expect(qaapIsMissingFrontendChunkRequest('GET', '/', 'qaaq.dev', 'preview.qaaq.dev')).to.equal(false);
            expect(qaapIsMissingFrontendChunkRequest('GET', '/workspace', 'qaaq.dev', 'preview.qaaq.dev')).to.equal(false, 'app routes keep their handlers');
            expect(qaapIsMissingFrontendChunkRequest('GET', '/plugin/x/chunk-ABC123.js', 'qaaq.dev', 'preview.qaaq.dev')).to.equal(false, 'nested paths belong to other routes');
        });

        it('leaves isolated preview hosts to the previewed app', () => {
            expect(qaapIsMissingFrontendChunkRequest('GET', '/chunk-ABC123.js', `${'a'.repeat(32)}.preview.qaaq.dev`, 'preview.qaaq.dev')).to.equal(false);
        });

        const run = (url: string, host = 'qaaq.dev'): { status?: number; headers: Record<string, string>; body?: string; nexted: boolean } => {
            const result: { status?: number; headers: Record<string, string>; body?: string; nexted: boolean } = { headers: {}, nexted: false };
            const req = { method: 'GET', url, originalUrl: url, headers: { host } };
            const res = {
                status: (code: number) => { result.status = code; },
                setHeader: (name: string, value: string) => { result.headers[name] = value; },
                end: (body: string) => { result.body = body; },
            };
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (new QaapFrontendStaticServer() as any).rejectMissingFrontendChunk(req, res, () => { result.nexted = true; });
            return result;
        };

        it('answers an unknown chunk with an explicit, uncached 404 instead of falling through to HTML', () => {
            const result = run('/chunk-DEADBEEF.js');
            expect(result.nexted).to.equal(false);
            expect(result.status).to.equal(404);
            expect(result.headers['Content-Type']).to.equal('text/plain; charset=utf-8');
            expect(result.headers['Cache-Control']).to.equal('no-store');
            expect(result.headers['X-Content-Type-Options']).to.equal('nosniff');
        });

        it('passes every other request on', () => {
            expect(run('/workspace/repos').nexted).to.equal(true);
            expect(run('/qaap/api/auth/config').nexted).to.equal(true);
        });
    });
});
