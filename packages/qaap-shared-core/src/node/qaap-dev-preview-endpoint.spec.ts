// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapPreviewPidLiveness } from './qaap-dev-preview-process-liveness';
import { expect } from 'chai';
import type { Request } from '@theia/core/shared/express';
import type { OutgoingHttpHeaders } from 'http';
import { FileUri } from '@theia/core/lib/common/file-uri';
import * as net from 'net';
import * as path from 'path';
import { QaapDevPreviewEndpoint, canonicalizeQaapPreviewRoot } from './qaap-dev-preview-endpoint';
import type { QaapGithubAuthContext, QaapGithubAuthGuard } from './qaap-github-auth-guard';
import type { QaapDevPreviewPortRegistry } from './qaap-dev-preview-port-registry';
import type { QaapDevPreviewRecord } from './qaap-dev-preview-port-registry';
import { resolveQaapPreviewIdentity } from '../common/qaap-preview-identity';
import { rewriteNextPreviewDocument } from './qaap-dev-preview-endpoint-timeline';
import { buildQaapPreviewHostLabel } from './qaap-preview-host';
import { isQaapDevPreviewPortBindable } from './qaap-dev-preview-port-bind-probe';

class TestQaapDevPreviewEndpoint extends QaapDevPreviewEndpoint {
    exposeRewriteDevPreviewBody(body: string, targetPort: number, publicPrefix?: string): string {
        return this.rewriteDevPreviewBody(body, targetPort, publicPrefix);
    }

    exposeRewriteDevPreviewLocation(location: string, targetPort: number): string {
        return this.rewriteDevPreviewLocation(location, targetPort);
    }

    exposeMayProxyPort(req: Request, port: number): boolean {
        return this.mayProxyPort(req, port);
    }

    exposePreviewForRequest(req: Request, previewId: string): QaapDevPreviewRecord | undefined {
        return this.previewForRequest(req, previewId);
    }

    exposeIdentityPreviewUrl(req: Request, record: QaapDevPreviewRecord): string {
        return this.buildIdentityPreviewUrl(req, record);
    }

    exposePreviewHostLabel(req: Request): string | undefined {
        return this.previewHostLabel(req);
    }

    exposeRewritePreviewCsp(raw: string | undefined, parentOrigin: string): string {
        return this.rewritePreviewCsp(raw, parentOrigin);
    }

    exposeRewritePreviewFrameHeaders(headers: OutgoingHttpHeaders, parentOrigin: string): void {
        this.rewritePreviewFrameHeaders(headers, parentOrigin);
    }

    async exposeHandleProbe(req: Request, res: unknown): Promise<void> {
        return this.handleProbe(req, res as never);
    }

    exposeHandleWebSocketUpgrade(req: unknown, socket: unknown): void {
        this.handleWebSocketUpgrade(req as never, socket as never, Buffer.alloc(0));
    }

    touchedPorts: number[] = [];

    setFakes(ctx: QaapGithubAuthContext, claimedOwner: string | undefined): void {
        const mutable = this as unknown as { auth: QaapGithubAuthGuard; portRegistry: QaapDevPreviewPortRegistry };
        mutable.auth = {
            authenticate: () => ctx,
            resolveUserLogin: (c: QaapGithubAuthContext) => (c.kind === 'authenticated' || c.kind === 'skip' ? c.userLogin : undefined),
        } as unknown as QaapGithubAuthGuard;
        mutable.portRegistry = {
            ownerOf: () => claimedOwner,
            touch: (port: number) => { this.touchedPorts.push(port); },
        } as unknown as QaapDevPreviewPortRegistry;
    }
}

describe('QaapDevPreviewEndpoint', () => {

    const endpoint = new TestQaapDevPreviewEndpoint();

    it('rewrites Vite absolute imports to the qaap-dev proxy prefix', () => {
        const body = [
            '<script type="module" src="/src/main.jsx"></script>',
            'import "/@vite/client";',
            'import React from "/node_modules/.vite/deps/react.js?v=123";',
            'export { value } from "/src/module.js";',
            'const worker = new URL("/src/worker.js", import.meta.url);',
            'const data = fetch("/api/items");',
            'const model = "/models/iphone16promax.glb";',
            '.hero { background: url(/assets/bg.png); }',
        ].join('\n');

        expect(endpoint.exposeRewriteDevPreviewBody(body, 5184)).to.equal([
            '<script type="module" src="/qaap-dev/5184/src/main.jsx"></script>',
            'import "/qaap-dev/5184/@vite/client";',
            'import React from "/qaap-dev/5184/node_modules/.vite/deps/react.js?v=123";',
            'export { value } from "/qaap-dev/5184/src/module.js";',
            'const worker = new URL("/qaap-dev/5184/src/worker.js", import.meta.url);',
            'const data = fetch("/qaap-dev/5184/api/items");',
            // Bare string literals are NOT URLs by construction — leave them alone.
            'const model = "/models/iphone16promax.glb";',
            '.hero { background: url(/qaap-dev/5184/assets/bg.png); }',
        ].join('\n'));
    });

    it('never rewrites client-side router route tables', () => {
        // Route paths are absolute-path string literals; prefixing them corrupts route ids
        // (parent+child concatenation compounds the prefix once per tree level) and every routed
        // SPA hydrates to a blank page. Regression for the live VPS failure.
        const routeTree = 'const route = createFileRoute("/_authenticated/")({ path: "/settings" });';
        expect(endpoint.exposeRewriteDevPreviewBody(routeTree, 5184)).to.equal(routeTree);
    });

    it('rewrites root-relative redirects through the qaap-dev proxy prefix', () => {
        expect(endpoint.exposeRewriteDevPreviewLocation('/login', 5184)).to.equal('/qaap-dev/5184/login');
        expect(endpoint.exposeRewriteDevPreviewLocation('/qaap-dev/5184/login', 5184)).to.equal('/qaap-dev/5184/login');
    });

    it('keeps Vite/HMR module paths inside an identity-scoped preview', () => {
        expect(endpoint.exposeRewriteDevPreviewBody(
            'import "/@vite/client"; const socketPath = "/hmr";',
            5184,
            '/qaap-preview/u-alice-w-site-p-site-x-run-abc1234',
        )).to.equal(
            'import "/qaap-preview/u-alice-w-site-p-site-x-run-abc1234/@vite/client"; '
            + 'const socketPath = "/hmr";',
        );
    });

    it('keeps Next.js Webpack chunk requests inside an identity-scoped preview', () => {
        const prefix = '/qaap-preview/u-alice-w-site-p-site-x-run-abc1234';
        expect(endpoint.exposeRewriteDevPreviewBody(
            'module.exports = __webpack_require__.p = "/_next/";',
            5184,
            prefix,
        )).to.equal(`module.exports = __webpack_require__.p = "${prefix}/_next/";`);
    });

    it('preserves Next SSR attributes for hydration while rebasing only Webpack public path', () => {
        const prefix = '/qaap-preview/u-alice-w-site-p-site-x-run-abc1234';
        const html = '<script src="/_next/static/chunks/app.js"></script>'
            + '<script>__webpack_require__.p = "/_next/";</script>'
            + '<script src="/register-sw.js"></script><a href="/panel">Panel</a>';
        expect(rewriteNextPreviewDocument(html, prefix)).to.equal(
            '<script src="/_next/static/chunks/app.js"></script>'
            + `<script>__webpack_require__.p = "${prefix}/_next/";</script>`
            + '<script src="/register-sw.js"></script><a href="/panel">Panel</a>',
        );
    });

    it('pins Vite BASE_URL to the identity prefix so vue-router matches the home route', () => {
        const prefix = '/qaap-preview/u-alice-w-site-p-site-x-run-abc1234';
        const moduleSource = 'import.meta.env = {"BASE_URL": "/", "DEV": true};'
            + 'const asset = "/models/iphone16promax.glb";';
        expect(endpoint.exposeRewriteDevPreviewBody(moduleSource, 5184, prefix)).to.equal(
            'import.meta.env = {"BASE_URL": "/qaap-preview/u-alice-w-site-p-site-x-run-abc1234/", "DEV": true};'
            + 'const asset = "/models/iphone16promax.glb";',
        );
        expect(endpoint.exposeRewriteDevPreviewBody(
            'import.meta.env = {"BASE_URL": "/qaap-preview/u-alice-w-site-p-site-x-run-abc1234/", "DEV": true};',
            5184,
            prefix,
        )).to.equal(
            'import.meta.env = {"BASE_URL": "/qaap-preview/u-alice-w-site-p-site-x-run-abc1234/", "DEV": true};',
        );
    });

    it('rebases the generated Vite HMR client onto the identity-scoped preview', () => {
        const viteClient = [
            'console.debug("[vite] connecting...");',
            'const importMetaUrl = new URL(import.meta.url);',
            'const hmrPort = null;',
            'const socketHost = `${null || importMetaUrl.hostname}:${hmrPort || importMetaUrl.port}${"/"}`;',
            'const base = "/" || "/";',
            'new WebSocket(`${socketProtocol}://${socketHost}`, "vite-hmr");',
            'console.info("[vite] Direct websocket connection fallback.");',
        ].join('\n');
        const prefix = '/qaap-preview/u-alice-w-site-p-site-x-run-abc1234';

        expect(endpoint.exposeRewriteDevPreviewBody(viteClient, 5184, prefix)).to.equal([
            'console.debug("[vite] connecting...");',
            'const importMetaUrl = new URL(import.meta.url);',
            'const hmrPort = null;',
            `const socketHost = importMetaUrl.host + "${prefix}/";`,
            `const base = "${prefix}/";`,
            'new WebSocket(`${socketProtocol}://${socketHost}`, "vite-hmr");',
            'console.info("[vite] Direct websocket connection fallback.");',
        ].join('\n'));
    });

    it('rebases Vite 5–7 served clients (base$1, single quotes, let) without the fallback marker', () => {
        const prefix = '/qaap-preview/u-alice-w-site-p-site-x-run-abc1234';
        const viteClient = [
            'const base$1 = "/" || "/";',
            'console.debug("[vite] connecting...");',
            'const importMetaUrl = new URL(import.meta.url);',
            'let socketHost = `${null || importMetaUrl.hostname}:${null || importMetaUrl.port}${\'/\'}`;',
            'const base = \'/\' || \'/\';',
            '\tconst base = nested;',
            'createConnection: () => new WebSocket(`${socketProtocol}://${socketHost}?token=${wsToken}`, "vite-hmr"),',
        ].join('\n');
        expect(endpoint.exposeRewriteDevPreviewBody(viteClient, 5184, prefix)).to.equal([
            `const base$1 = "${prefix}/";`,
            'console.debug("[vite] connecting...");',
            'const importMetaUrl = new URL(import.meta.url);',
            `let socketHost = importMetaUrl.host + "${prefix}/";`,
            `const base = "${prefix}/";`,
            '\tconst base = nested;',
            'createConnection: () => new WebSocket(`${socketProtocol}://${socketHost}?token=${wsToken}`, "vite-hmr"),',
        ].join('\n'));
    });

    it('falls back to import.meta.url when a Vite client no longer binds importMetaUrl', () => {
        const viteClient = 'console.debug("[vite] connecting...");\nconst socketHost = `${location.host}/`;\nnew WebSocket(u, "vite-hmr");';
        expect(endpoint.exposeRewriteDevPreviewBody(viteClient, 5184, '/qaap-preview/abc')).to.contain(
            'const socketHost = new URL(import.meta.url).host + "/qaap-preview/abc/";');
    });

    it('logs once when a Vite client socketHost declaration is not recognized', () => {
        const original = console.debug;
        const logged: unknown[] = [];
        console.debug = (...args: unknown[]) => { logged.push(args[0]); };
        try {
            const unknownClient = 'console.debug("[vite] connecting...");\nconnect({ host: importMetaUrl.host }, "vite-hmr");';
            expect(endpoint.exposeRewriteDevPreviewBody(unknownClient, 5184, '/qaap-preview/abc')).to.equal(unknownClient);
            endpoint.exposeRewriteDevPreviewBody(unknownClient, 5184, '/qaap-preview/abc');
        } finally {
            console.debug = original;
        }
        expect(logged.filter(message => String(message).includes('Vite HMR client detected'))).to.have.length(1);
    });

    it('rewrites long import clauses and stays linear on quote-poor bodies', () => {
        const names = Array.from({ length: 200 }, (_, index) => `icon${index}`).join(', ');
        expect(endpoint.exposeRewriteDevPreviewBody(`import { ${names} } from "/icons.js";`, 5184))
            .to.equal(`import { ${names} } from "/qaap-dev/5184/icons.js";`);
        expect(endpoint.exposeRewriteDevPreviewBody('import def, * as ns from "/m.js"; export * as all from "/n.js";', 5184))
            .to.equal('import def, * as ns from "/qaap-dev/5184/m.js"; export * as all from "/qaap-dev/5184/n.js";');
        const hostile = 'import export '.repeat(200_000);
        const startedAt = Date.now();
        expect(endpoint.exposeRewriteDevPreviewBody(hostile, 5184)).to.equal(hostile);
        expect(Date.now() - startedAt).to.be.lessThan(2000);
    });

    it('does not rewrite application socketHost or base variables as Vite internals', () => {
        const applicationSource = [
            'const importMetaUrl = new URL(import.meta.url);',
            'const socketHost = "example.test/ws";',
            'const base = "/app";',
            'new WebSocket(socketHost, "vite-hmr");',
        ].join('\n');

        expect(endpoint.exposeRewriteDevPreviewBody(applicationSource, 5184)).to.equal(applicationSource);
    });

    describe('isolated preview origin', () => {
        const priorBaseDomain = process.env.QAAP_PREVIEW_BASE_DOMAIN;
        const priorPublicUrl = process.env.QAAP_OAUTH_PUBLIC_URL;

        afterEach(() => {
            if (priorBaseDomain === undefined) {
                delete process.env.QAAP_PREVIEW_BASE_DOMAIN;
            } else {
                process.env.QAAP_PREVIEW_BASE_DOMAIN = priorBaseDomain;
            }
            if (priorPublicUrl === undefined) {
                delete process.env.QAAP_OAUTH_PUBLIC_URL;
            } else {
                process.env.QAAP_OAUTH_PUBLIC_URL = priorPublicUrl;
            }
        });

        it('uses an unguessable per-preview host label as the capability when the canonical parent is explicit', () => {
            process.env.QAAP_PREVIEW_BASE_DOMAIN = 'preview.qaap.example';
            process.env.QAAP_OAUTH_PUBLIC_URL = 'https://app.qaap.example';
            const previewId = 'p-project-c-conv-r-run-abc1234';
            const req = {
                headers: { 'x-forwarded-proto': 'https', host: 'app.qaap.example' },
                protocol: 'https',
                get: () => 'app.qaap.example',
            } as unknown as Request;
            const record = {
                previewId,
                accessToken: 'secret-token',
            } as QaapDevPreviewRecord;
            const hostLabel = buildQaapPreviewHostLabel(previewId, 'secret-token');
            expect(hostLabel).to.match(/^[0-9a-f]{32}$/);
            expect(hostLabel).to.not.equal(buildQaapPreviewHostLabel(previewId, 'rotated-token'));
            expect(endpoint.exposeIdentityPreviewUrl(req, record))
                .to.equal(`https://${hostLabel}.preview.qaap.example/`);
            expect(endpoint.exposePreviewHostLabel({
                headers: { host: `${hostLabel}.preview.qaap.example` },
            } as unknown as Request)).to.equal(hostLabel);
        });

        it('rewrites frame policy for the Qaap parent and permits the injected loader', () => {
            expect(endpoint.exposeRewritePreviewCsp(
                "default-src 'self'; frame-ancestors 'none'",
                'https://app.qaap.example',
            )).to.equal(
                "default-src 'self'; frame-ancestors https://app.qaap.example; script-src 'self' 'unsafe-inline'",
            );
        });

        it('removes upstream anti-frame headers from every proxied preview response', () => {
            const headers: OutgoingHttpHeaders = {
                'x-frame-options': 'DENY',
                'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
            };

            endpoint.exposeRewritePreviewFrameHeaders(headers, 'https://app.qaap.example');

            expect(headers['x-frame-options']).to.be.undefined;
            expect(headers['content-security-policy']).to.equal(
                "default-src 'self'; frame-ancestors https://app.qaap.example; script-src 'self' 'unsafe-inline'",
            );
        });
    });

    describe('mayProxyPort fails closed (H1)', () => {
        const req = {} as Request;
        const authed = (login: string): QaapGithubAuthContext =>
            ({ kind: 'authenticated', userLogin: login, session: {} as never, sessionId: 's' });

        it('allows skip-auth (single-user / local dev) regardless of claim', () => {
            const ep = new TestQaapDevPreviewEndpoint();
            ep.setFakes({ kind: 'skip', userLogin: '_dev' }, undefined);
            expect(ep.exposeMayProxyPort(req, 5173)).to.equal(true);
        });

        it('denies an unauthenticated caller', () => {
            const ep = new TestQaapDevPreviewEndpoint();
            ep.setFakes({ kind: 'unauthorized' }, 'alice');
            expect(ep.exposeMayProxyPort(req, 5173)).to.equal(false);
        });

        it('DENIES an authenticated user on an UNCLAIMED port (the H1 fix — no fail-open)', () => {
            const ep = new TestQaapDevPreviewEndpoint();
            ep.setFakes(authed('alice'), undefined);
            expect(ep.exposeMayProxyPort(req, 5173)).to.equal(false);
        });

        it('allows the user who claimed the port', () => {
            const ep = new TestQaapDevPreviewEndpoint();
            ep.setFakes(authed('alice'), 'alice');
            expect(ep.exposeMayProxyPort(req, 5173)).to.equal(true);
        });

        it('denies a user reaching a port claimed by another tenant', () => {
            const ep = new TestQaapDevPreviewEndpoint();
            ep.setFakes(authed('bob'), 'alice');
            expect(ep.exposeMayProxyPort(req, 5173)).to.equal(false);
        });

        it('refreshes the owner claim TTL on each authorized access (no mid-session expiry)', () => {
            const ep = new TestQaapDevPreviewEndpoint();
            ep.setFakes(authed('alice'), 'alice');
            expect(ep.exposeMayProxyPort(req, 5173)).to.equal(true);
            expect(ep.touchedPorts).to.deep.equal([5173]);
        });

        it('does not touch the claim on a denied access', () => {
            const ep = new TestQaapDevPreviewEndpoint();
            ep.setFakes(authed('bob'), 'alice');
            expect(ep.exposeMayProxyPort(req, 5173)).to.equal(false);
            expect(ep.touchedPorts).to.deep.equal([]);
        });
    });

    describe('identity preview lookup in skip-auth mode', () => {
        it('resolves and touches the registered preview without requiring a login resolver', () => {
            const ep = new TestQaapDevPreviewEndpoint();
            const previewId = 'p-project-c-conv-r-run-abc1234';
            const record = {
                previewId,
                ownerLogin: '_dev',
                root: '/tmp/rioja',
                port: 5173,
                claimedAt: 1,
                touchedAt: 1,
                accessToken: 'token',
            } as QaapDevPreviewRecord;
            const touched: Array<{ previewId: string; ownerLogin: string }> = [];
            const mutable = ep as unknown as { auth: unknown; portRegistry: unknown };
            mutable.auth = { authenticate: () => ({ kind: 'skip' }) };
            mutable.portRegistry = {
                get: (id: string) => id === previewId ? record : undefined,
                touchPreview: (id: string, ownerLogin: string) => touched.push({ previewId: id, ownerLogin }),
            };

            expect(ep.exposePreviewForRequest({} as Request, previewId)).to.equal(record);
            expect(touched).to.deep.equal([{ previewId, ownerLogin: '_dev' }]);
        });
    });

    describe('port registry claim semantics (non-stealing)', () => {
        it('reserves one immutable port record per preview identity', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const first = registry.register({
                previewId: 'p-project-c-conv-r-run-abc1234',
                projectId: 'project',
                conversationId: 'conv',
                runId: 'run',
                ownerLogin: 'alice',
                root: '/workspace/alice/project',
                port: 5173,
            });
            expect(first?.port).to.equal(5173);
            expect(first?.accessToken).to.be.a('string').and.not.empty;
            expect(registry.getForOwner(first!.previewId, 'alice')?.root).to.equal('/workspace/alice/project');
            expect(registry.getForOwner(first!.previewId, 'bob')).to.equal(undefined);

            const collision = registry.register({
                previewId: 'p-project-c-other-r-run-def5678',
                projectId: 'project',
                conversationId: 'other',
                runId: 'run',
                ownerLogin: 'alice',
                root: '/workspace/alice/project',
                port: 5173,
            });
            expect(collision).to.equal(undefined);
            expect(registry.attachProcess(first!.previewId, 'alice', 4242)).to.equal(true);
            expect(registry.get(first!.previewId)?.osProcessId).to.equal(4242);
        });

        it('does not implicitly replace an expired preview with different execution coordinates', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const first = registry.register({
                previewId: 'p-project-c-conv-r-run-abc1234',
                projectId: 'project',
                conversationId: 'conv',
                runId: 'run',
                ownerLogin: 'alice',
                root: '/workspace/alice/project',
                port: 4173,
            })!;
            const previews = (registry as unknown as { previews: Map<string, QaapDevPreviewRecord> }).previews;
            const claims = (registry as unknown as { claims: Map<number, { ownerLogin: string; at: number }> }).claims;
            previews.set(first.previewId, { ...first, touchedAt: Date.now() - 31 * 60_000 });
            claims.set(first.port, { ownerLogin: 'alice', at: Date.now() - 31 * 60_000 });

            const changed = {
                ...first,
                ownerLogin: 'bob',
                root: '/workspace/bob/project',
                port: 5173,
            };
            expect(registry.expiredRegistrationConflicts(changed).map(conflict => conflict.port)).to.deep.equal([4173]);
            expect(registry.register(changed)).to.equal(undefined);
            expect(registry.staleOwnerOf(4173)).to.equal('alice');
        });

        it('rotates the isolated-host capability when the same registration is renewed after expiry', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const registration = {
                previewId: 'p-project-c-conv-r-run-abc1234',
                projectId: 'project',
                conversationId: 'conv',
                runId: 'run',
                ownerLogin: 'alice',
                root: '/workspace/alice/project',
                port: 4173,
            };
            const first = registry.register(registration)!;
            const previews = (registry as unknown as { previews: Map<string, QaapDevPreviewRecord> }).previews;
            const claims = (registry as unknown as { claims: Map<number, { ownerLogin: string; at: number }> }).claims;
            previews.set(first.previewId, { ...first, touchedAt: Date.now() - 31 * 60_000 });
            claims.set(first.port, { ownerLogin: 'alice', at: Date.now() - 31 * 60_000 });

            const renewed = registry.register(registration)!;
            expect(renewed.accessToken).not.to.equal(first.accessToken);
            expect(registry.ownerOf(4173)).to.equal('alice');
        });

        it('first claim wins and the same login can refresh it', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            expect(registry.claim(5173, 'alice')).to.equal(true);
            expect(registry.claim(5173, 'alice')).to.equal(true);
            expect(registry.ownerOf(5173)).to.equal('alice');
        });

        it('refuses a takeover of a live claim by a different login', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            expect(registry.claim(5173, 'alice')).to.equal(true);
            expect(registry.claim(5173, 'bob')).to.equal(false);
            expect(registry.ownerOf(5173)).to.equal('alice');
        });

        it('allows re-claiming after the previous claim expired', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            registry.claim(5173, 'alice');
            const claims = (registry as unknown as { claims: Map<number, { ownerLogin: string; at: number }> }).claims;
            claims.set(5173, { ownerLogin: 'alice', at: Date.now() - 31 * 60_000 });
            expect(registry.ownerOf(5173)).to.equal(undefined);
            expect(registry.claim(5173, 'bob')).to.equal(true);
        });

        it('keeps the stale record after expiry: no proxying, but the previous owner is known', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            registry.claim(4173, 'alice');
            const claims = (registry as unknown as { claims: Map<number, { ownerLogin: string; at: number }> }).claims;
            claims.set(4173, { ownerLogin: 'alice', at: Date.now() - 31 * 60_000 });
            expect(registry.ownerOf(4173)).to.equal(undefined);
            expect(registry.staleOwnerOf(4173)).to.equal('alice');
        });

        it('touch refreshes only the owner and never rebinds the port', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            registry.claim(5173, 'alice');
            const claims = (registry as unknown as { claims: Map<number, { ownerLogin: string; at: number }> }).claims;
            const staleAt = Date.now() - 20 * 60_000;
            claims.set(5173, { ownerLogin: 'alice', at: staleAt });
            registry.touch(5173, 'bob');
            expect(claims.get(5173)?.at).to.equal(staleAt);
            expect(registry.ownerOf(5173)).to.equal('alice');
            registry.touch(5173, 'alice');
            expect(claims.get(5173)!.at).to.be.greaterThan(staleAt);
        });
    });

    describe('claim endpoint takeover rules', () => {
        class ClaimTestEndpoint extends TestQaapDevPreviewEndpoint {
            listening = false;
            readonly listeningPorts = new Set<number>();
            readonly probedPorts: number[] = [];

            async exposeHandleClaim(req: unknown, res: unknown): Promise<void> {
                return this.handleClaim(req as never, res as never);
            }

            exposeHandleRelease(req: unknown, res: unknown): void {
                this.handleRelease(req as never, res as never);
            }

            async exposeReapStoppedPreviews(): Promise<void> {
                await this.reapStoppedPreviews();
            }

            override probeLocalDevServer(port: number): Promise<boolean> {
                this.probedPorts.push(port);
                return Promise.resolve(this.listeningPorts.size > 0 ? this.listeningPorts.has(port) : this.listening);
            }

            /** Ports whose server accepts connections but is still compiling (`busy`). */
            readonly compilingPorts = new Set<number>();

            override async probeLocalDevServerState(port: number): Promise<'ready' | 'busy' | 'down'> {
                if (await this.probeLocalDevServer(port)) {
                    return 'ready';
                }
                return this.compilingPorts.has(port) ? 'busy' : 'down';
            }

            /** Ports held by a non-HTTP listener; `realBindProbe` exercises the production bind test. */
            readonly boundPorts = new Set<number>();
            realBindProbe = false;

            override isPortBindable(port: number, ownerLogin?: string, root?: string): Promise<boolean> {
                return this.realBindProbe ? super.isPortBindable(port, ownerLogin, root) : Promise.resolve(!this.boundPorts.has(port));
            }

            setClaimFakes(login: string, registry: unknown, authKind: 'authenticated' | 'skip' = 'authenticated'): void {
                const mutable = this as unknown as { auth: unknown; portRegistry: unknown };
                mutable.auth = {
                    authenticate: () => authKind === 'skip'
                        ? ({ kind: 'skip', userLogin: login })
                        : ({ kind: 'authenticated', userLogin: login, session: {}, sessionId: 's' }),
                    resolveUserLogin: () => login,
                    assertWorkspacePathOwned: () => true,
                };
                mutable.portRegistry = registry;
            }
        }

        const claimReq = (
            port: number,
            identity?: object,
            root = 'file:///workspace/repos/users/bob/site',
        ): unknown => ({
            body: { port, root, ...identity },
            headers: {},
            protocol: 'http',
            get: () => 'localhost:3000',
        });

        const makeRes = (): { record: { code: number; body?: unknown } } => {
            const record: { code: number; body?: unknown } = { code: 0 };
            const res = {
                record,
                status(code: number): unknown { record.code = code; return res; },
                sendStatus(code: number): void { record.code = code; },
                type(): unknown { return res; },
                send(): void { /* body ignored */ },
                json(body: unknown): void { record.body = body; },
            };
            return res;
        };

        const expirePreview = (registry: QaapDevPreviewPortRegistry, record: QaapDevPreviewRecord): void => {
            const previews = (registry as unknown as { previews: Map<string, QaapDevPreviewRecord> }).previews;
            const claims = (registry as unknown as { claims: Map<number, { ownerLogin: string; at: number }> }).claims;
            previews.set(record.previewId, { ...record, touchedAt: Date.now() - 31 * 60_000 });
            claims.set(record.port, { ownerLogin: record.ownerLogin, at: Date.now() - 31 * 60_000 });
        };

        describe('an agent preview of the conversation', () => {
            const project = FileUri.create(canonicalizeQaapPreviewRoot('/workspace/repos/users/bob/site')).toString();
            const root = canonicalizeQaapPreviewRoot(FileUri.fsPath(project));
            const frontendClaim = { workspaceId: project, projectId: project, processId: 'frontend-run', conversationId: 'conv-1' };

            const setup = async (osProcessId: number): Promise<{ ep: ClaimTestEndpoint; terminated: number[]; agentId: string; registry: QaapDevPreviewPortRegistry }> => {
                const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
                const registry = new Registry();
                const identity = resolveQaapPreviewIdentity({
                    userId: 'bob', workspaceId: project, projectId: project, conversationId: 'conv-1', processId: 'agent-dev',
                });
                registry.register({ ...identity, ownerLogin: 'bob', root, port: 4173, osProcessId });
                const ep = new ClaimTestEndpoint();
                ep.setClaimFakes('bob', registry);
                const terminated: number[] = [];
                ep.terminatePreviewProcess = record => { terminated.push(record.port!); };
                return { ep, terminated, agentId: identity.previewId, registry };
            };

            for (const processId of ['frontend-run', 'agent-dev']) {
                it(`is not terminated by an unasked ${processId} claim while it compiles`, async () => {
                    const { ep, terminated, agentId, registry } = await setup(process.pid);
                    const res = makeRes();
                    await ep.exposeHandleClaim(claimReq(8080, { ...frontendClaim, processId }, project), res);

                    expect(res.record.code).to.equal(409);
                    expect(terminated).to.deep.equal([]);
                    expect(registry.getForOwner(agentId, 'bob')?.port).to.equal(4173);
                });
            }

            it('is replaced by a claim the user asked for', async () => {
                const { ep, terminated } = await setup(process.pid);
                const res = makeRes();
                await ep.exposeHandleClaim(claimReq(8080, { ...frontendClaim, takeover: true }, project), res);

                expect(res.record.code).to.equal(200);
                expect(terminated).to.include(4173);
            });

            it('does not hold the conversation once its process is gone', async () => {
                const { ep } = await setup(2 ** 30);
                const res = makeRes();
                await ep.exposeHandleClaim(claimReq(8080, frontendClaim, project), res);

                expect(res.record.code).to.equal(200);
            });

            it('is handed back once it answers', async () => {
                const { ep, terminated, agentId } = await setup(process.pid);
                ep.listeningPorts.add(4173);
                const res = makeRes();
                await ep.exposeHandleClaim(claimReq(8080, frontendClaim, project), res);

                expect((res.record.body as { previewId: string }).previewId).to.equal(agentId);
                expect(terminated).to.deep.equal([]);
            });
        });

        it('refuses replacing an expired identity while its previous port still listens', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const identity = { projectId: 'project', conversationId: 'conv', runId: 'run' };
            const first = registry.register({
                ...resolveQaapPreviewIdentity(identity),
                ownerLogin: 'alice',
                root: '/workspace/repos/users/alice/site',
                port: 4173,
            })!;
            expirePreview(registry, first);

            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('bob', registry);
            ep.listening = true;
            const res = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, identity), res);

            expect(res.record.code).to.equal(409);
            expect(ep.probedPorts).to.deep.equal([4173]);
            expect(registry.staleOwnerOf(4173)).to.equal('alice');
            expect(registry.ownerOf(5173)).to.equal(undefined);
        });

        it('replaces an expired identity only after its previous port is free and rotates its capability', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const identity = { projectId: 'project', conversationId: 'conv', runId: 'run' };
            const resolved = resolveQaapPreviewIdentity(identity);
            const first = registry.register({
                ...resolved,
                ownerLogin: 'alice',
                root: '/workspace/repos/users/alice/site',
                port: 4173,
            })!;
            expirePreview(registry, first);

            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('bob', registry);
            const res = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, identity), res);

            expect(res.record.code).to.equal(200);
            expect(ep.probedPorts).to.deep.equal([4173]);
            const replacement = registry.getForOwner(resolved.previewId, 'bob')!;
            expect(replacement.port).to.equal(5173);
            expect(replacement.accessToken).not.to.equal(first.accessToken);
            expect(registry.ownerOf(4173)).to.equal(undefined);
        });

        it('refuses reassigning an EXPIRED claim while the previous tenant server still listens', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            registry.claim(4173, 'alice');
            const claims = (registry as unknown as { claims: Map<number, { ownerLogin: string; at: number }> }).claims;
            claims.set(4173, { ownerLogin: 'alice', at: Date.now() - 31 * 60_000 });

            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('bob', registry);
            ep.listening = true;
            const res = makeRes();
            await ep.exposeHandleClaim(claimReq(4173), res);

            expect(res.record.code).to.equal(409);
            expect(registry.ownerOf(4173)).to.equal(undefined);
            expect(registry.staleOwnerOf(4173)).to.equal('alice');
        });

        it('allows reassigning an expired claim once nothing listens on the port', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            registry.claim(4173, 'alice');
            const claims = (registry as unknown as { claims: Map<number, { ownerLogin: string; at: number }> }).claims;
            claims.set(4173, { ownerLogin: 'alice', at: Date.now() - 31 * 60_000 });

            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('bob', registry);
            ep.listening = false;
            const res = makeRes();
            await ep.exposeHandleClaim(claimReq(4173), res);

            expect(res.record.code).to.equal(204);
            expect(registry.ownerOf(4173)).to.equal('bob');
        });

        it('lets the SAME login refresh its own expired claim even while its server listens', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            registry.claim(4173, 'alice');
            const claims = (registry as unknown as { claims: Map<number, { ownerLogin: string; at: number }> }).claims;
            claims.set(4173, { ownerLogin: 'alice', at: Date.now() - 31 * 60_000 });

            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            ep.listening = true;
            const res = makeRes();
            await ep.exposeHandleClaim(claimReq(4173), res);

            expect(res.record.code).to.equal(204);
            expect(registry.ownerOf(4173)).to.equal('alice');
        });

        it('skips a preferred port held by a listener that does not answer HTTP (theia start on :3000)', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            ep.boundPorts.add(3000);
            const res = makeRes();
            // Docker/VPS: the IDE listens on 4873, so :3000 is not the IDE port and only a real
            // bind test notices the other Theia backend holding it.
            const previousPort = process.env.PORT;
            process.env.PORT = '4873';
            try {
                await ep.exposeHandleClaim(claimReq(3000, {
                    workspaceId: 'file:///workspace/alice/qaap',
                    projectId: 'qaap',
                    processId: 'process-theia',
                }, 'file:///workspace/alice/qaap'), res);
            } finally {
                if (previousPort === undefined) {
                    delete process.env.PORT;
                } else {
                    process.env.PORT = previousPort;
                }
            }

            expect(res.record.code).to.equal(200);
            expect((res.record.body as { port: number }).port).to.equal(3001);
        });

        it('allocates past a really bound port using the production bind test', async () => {
            const blocker = net.createServer();
            await new Promise<void>(resolve => blocker.listen({ port: 0, host: '127.0.0.1' }, resolve));
            const busyPort = (blocker.address() as net.AddressInfo).port;
            try {
                const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
                const registry = new Registry();
                const ep = new ClaimTestEndpoint();
                ep.realBindProbe = true;
                ep.setClaimFakes('alice', registry);
                const res = makeRes();

                await ep.exposeHandleClaim(claimReq(busyPort, {
                    workspaceId: 'file:///workspace/alice/qaap',
                    projectId: 'qaap',
                    processId: 'process-real-bind',
                }, 'file:///workspace/alice/qaap'), res);

                expect(res.record.code).to.equal(200);
                const allocated = (res.record.body as { port: number }).port;
                expect(allocated).to.not.equal(busyPort);
                expect(await isQaapDevPreviewPortBindable(allocated)).to.equal(true);
            } finally {
                await new Promise<void>(resolve => blocker.close(() => resolve()));
            }
        });

        describe('a port held by this backend\'s own sandbox forwarder', () => {
            const sandboxRoot = '/workspace/repos/users/alice/site';
            // The allocator passes the claim's canonical fs path (`C:\workspace\...` on Windows).
            const sandboxRoots = [sandboxRoot, canonicalizeQaapPreviewRoot(FileUri.fsPath(`file://${sandboxRoot}`))];
            const isInsideSandbox = (root: string | undefined): boolean => root !== undefined
                && sandboxRoots.some(base => root === base || root.startsWith(`${base}/`) || root.startsWith(`${base}${path.sep}`));
            let forwarder: net.Server;
            let forwardedPort: number;
            let forwardOwner: string | undefined;
            const askedRoots: Array<string | undefined> = [];
            const released: Array<[number, string]> = [];

            beforeEach(async () => {
                forwarder = net.createServer();
                await new Promise<void>(resolve => forwarder.listen({ port: 0, host: '127.0.0.1' }, resolve));
                forwardedPort = (forwarder.address() as net.AddressInfo).port;
                forwardOwner = 'Alice';
                askedRoots.length = 0;
                released.length = 0;
            });
            afterEach(async () => {
                await new Promise<void>(resolve => forwarder.close(() => resolve()));
            });

            const withForwarder = (ep: ClaimTestEndpoint): ClaimTestEndpoint => {
                (ep as unknown as { forwardedPorts: unknown }).forwardedPorts = {
                    ownerOf: (port: number, root?: string) => {
                        askedRoots.push(root);
                        return port === forwardedPort && isInsideSandbox(root) ? forwardOwner : undefined;
                    },
                    releasePreviewPort: (port: number, owner: string) => { released.push([port, owner]); },
                };
                ep.realBindProbe = true;
                return ep;
            };

            it('counts as free only for the owner and worktree the forwarder serves', async () => {
                const ep = withForwarder(new ClaimTestEndpoint());
                expect(await ep.isPortBindable(forwardedPort, 'alice', sandboxRoot)).to.equal(true);
                expect(await ep.isPortBindable(forwardedPort, ' ALICE ', `${sandboxRoot}/web`)).to.equal(true);
                expect(await ep.isPortBindable(forwardedPort, 'bob', sandboxRoot)).to.equal(false);
                expect(await ep.isPortBindable(forwardedPort, 'alice', '/workspace/repos/users/alice/other')).to.equal(false);
                expect(await ep.isPortBindable(forwardedPort, 'alice')).to.equal(false);
                expect(await ep.isPortBindable(forwardedPort, undefined, sandboxRoot)).to.equal(false);
                forwardOwner = undefined;
                expect(await ep.isPortBindable(forwardedPort, 'alice', sandboxRoot)).to.equal(false);
            });

            it('releases the forwarder of a terminated preview of a known owner', () => {
                const ep = withForwarder(new ClaimTestEndpoint());
                ep.terminatePreviewProcess({ port: forwardedPort, ownerLogin: 'alice' });
                ep.terminatePreviewProcess({ port: forwardedPort });
                ep.terminatePreviewProcess({ ownerLogin: 'alice' });
                expect(released).to.deep.equal([[forwardedPort, 'alice']]);
            });

            it('stays occupied when nothing forwards ports here', async () => {
                const ep = new ClaimTestEndpoint();
                ep.realBindProbe = true;
                expect(await ep.isPortBindable(forwardedPort, 'alice', sandboxRoot)).to.equal(false);
            });

            it('lets the owner\'s process claim reserve the forwarded port and sends everyone else past it', async () => {
                const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
                const root = `file://${sandboxRoot}`;
                const identity = { workspaceId: root, projectId: root, processId: 'process-forwarded' };

                const aliceRegistry = new Registry();
                const alice = withForwarder(new ClaimTestEndpoint());
                alice.setClaimFakes('alice', aliceRegistry);
                const aliceRes = makeRes();
                await alice.exposeHandleClaim(claimReq(forwardedPort, identity, root), aliceRes);
                expect(aliceRes.record.code).to.equal(200);
                expect((aliceRes.record.body as { port: number }).port).to.equal(forwardedPort);
                expect(askedRoots.some(isInsideSandbox)).to.equal(true);

                const bobRoot = 'file:///workspace/repos/users/bob/site';
                const bob = withForwarder(new ClaimTestEndpoint());
                bob.setClaimFakes('bob', new Registry());
                const bobRes = makeRes();
                await bob.exposeHandleClaim(claimReq(forwardedPort, { workspaceId: bobRoot, projectId: bobRoot, processId: 'process-bob' }, bobRoot), bobRes);
                expect(bobRes.record.code).to.equal(200);
                expect((bobRes.record.body as { port: number }).port).to.not.equal(forwardedPort);
            });
        });

        it('allocates distinct ports atomically for two projects of the same user', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            const firstRes = makeRes();
            const secondRes = makeRes();

            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: 'file:///workspace/alice/project-a',
                projectId: 'project-a',
                processId: 'process-a',
            }, 'file:///workspace/alice/project-a'), firstRes);
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: 'file:///workspace/alice/project-b',
                projectId: 'project-b',
                processId: 'process-b',
            }, 'file:///workspace/alice/project-b'), secondRes);

            expect(firstRes.record.code).to.equal(200);
            expect((firstRes.record.body as { port: number }).port).to.equal(5173);
            expect(secondRes.record.code).to.equal(200);
            expect((secondRes.record.body as { port: number }).port).to.equal(5174);
        });

        it('keeps two users in distinct preview identities and ports', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            const aliceRes = makeRes();
            ep.setClaimFakes('alice', registry);
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: 'file:///workspace/alice/site',
                projectId: 'site',
                processId: 'process-a',
            }, 'file:///workspace/alice/site'), aliceRes);
            const bobRes = makeRes();
            ep.setClaimFakes('bob', registry);
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: 'file:///workspace/bob/site',
                projectId: 'site',
                processId: 'process-b',
            }, 'file:///workspace/bob/site'), bobRes);

            const alice = aliceRes.record.body as { previewId: string; port: number };
            const bob = bobRes.record.body as { previewId: string; port: number };
            expect(bob.port).to.equal(5174);
            expect(bob.previewId).not.to.equal(alice.previewId);
            expect(registry.getForOwner(alice.previewId, 'bob')).to.equal(undefined);
            expect(registry.getForOwner(bob.previewId, 'alice')).to.equal(undefined);
        });

        it('hands a stale-root preview identity of the same owner to the current root instead of failing', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            const identity = {
                workspaceId: 'file:///workspace/alice/site',
                projectId: 'site',
                processId: 'process-a',
            };
            const firstRes = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, identity, 'file:///workspace/alice/site'), firstRes);
            const first = firstRes.record.body as { previewId: string };
            const previews = (registry as unknown as { previews: Map<string, QaapDevPreviewRecord> }).previews;
            const stored = previews.get(first.previewId)!;
            previews.set(first.previewId, { ...stored, root: '/legacy/non-canonical/site' });

            const secondRes = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, identity, 'file:///workspace/alice/site'), secondRes);

            expect(secondRes.record.code).to.equal(200);
            expect(registry.getForOwner(first.previewId, 'alice')?.root).to.equal(stored.root);
        });

        it('returns one stable preview when processId and conversation match', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            const identity = {
                workspaceId: 'file:///workspace/alice/project-a',
                projectId: 'ws:file:///workspace/alice/project-a',
                processId: 'process-a',
                conversationId: 'conversation-a',
            };
            const firstRes = makeRes();
            const secondRes = makeRes();
            const root = 'file:///workspace/alice/project-a';
            const canonicalProjectId = FileUri.create(path.resolve(FileUri.fsPath(root))).toString();
            await ep.exposeHandleClaim(claimReq(5173, identity, root), firstRes);
            ep.listeningPorts.add(5173);
            await ep.exposeHandleClaim(claimReq(5999, {
                ...identity,
                projectId: 'github:alice/project-a',
            }, root), secondRes);

            expect(secondRes.record.body).to.deep.equal(firstRes.record.body);
            expect(registry.records()).to.have.length(1);
            expect(registry.records()[0].projectId).to.equal(canonicalProjectId);
        });

        describe('re-claim while the dev server is still compiling', () => {
            const compileIdentity = (processId: string): Record<string, string> => ({
                workspaceId: 'file:///workspace/alice/project-c',
                projectId: 'file:///workspace/alice/project-c',
                processId,
                conversationId: 'conversation-c',
            });
            const compileRoot = 'file:///workspace/alice/project-c';
            /** Records terminations on this instance only; the real method (which signals) is not run. */
            const spyTerminate = (ep: ClaimTestEndpoint): number[] => {
                const terminated: number[] = [];
                ep.terminatePreviewProcess = (record: { readonly port?: number }): void => {
                    if (record.port !== undefined) {
                        terminated.push(record.port);
                    }
                };
                return terminated;
            };

            it('reattaches the same identity whose server is busy and does not terminate it', async () => {
                const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
                const registry = new Registry();
                const ep = new ClaimTestEndpoint();
                ep.setClaimFakes('alice', registry);
                const terminated = spyTerminate(ep);
                const first = makeRes();
                await ep.exposeHandleClaim(claimReq(5173, compileIdentity('process-c'), compileRoot), first);
                ep.compilingPorts.add(5173);
                const second = makeRes();
                await ep.exposeHandleClaim(claimReq(5173, compileIdentity('process-c'), compileRoot), second);

                expect(second.record.code).to.equal(200);
                expect((second.record.body as { previewId: string }).previewId)
                    .to.equal((first.record.body as { previewId: string }).previewId);
                expect(terminated).to.deep.equal([]);
            });

            it('reattaches a busy section preview instead of terminating it', async () => {
                const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
                const registry = new Registry();
                const ep = new ClaimTestEndpoint();
                ep.setClaimFakes('alice', registry);
                const terminated = spyTerminate(ep);
                const first = makeRes();
                await ep.exposeHandleClaim(claimReq(5173, compileIdentity('process-c'), compileRoot), first);
                ep.compilingPorts.add(5173);
                // Another process id in the same section: no identity match, so the section loop decides.
                const second = makeRes();
                await ep.exposeHandleClaim(claimReq(5999, compileIdentity('process-c2'), compileRoot), second);

                expect(second.record.code).to.equal(200);
                expect((second.record.body as { previewId: string }).previewId)
                    .to.equal((first.record.body as { previewId: string }).previewId);
                expect(terminated).to.not.include(5173);
            });

            it('terminates a section preview whose port is silent, as before', async () => {
                const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
                const registry = new Registry();
                const ep = new ClaimTestEndpoint();
                ep.setClaimFakes('alice', registry);
                const terminated = spyTerminate(ep);
                await ep.exposeHandleClaim(claimReq(5173, compileIdentity('process-c'), compileRoot), makeRes());
                await ep.exposeHandleClaim(claimReq(5999, compileIdentity('process-c2'), compileRoot), makeRes());

                expect(terminated).to.include(5173);
            });
        });

        it('persists a client-supplied osProcessId on a fresh process claim', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            const root = 'file:///workspace/alice/pid-project';
            const res = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: root,
                projectId: root,
                processId: 'process-pid',
                osProcessId: 4242,
            }, root), res);

            expect(res.record.code).to.equal(200);
            const previewId = (res.record.body as { previewId: string }).previewId;
            expect(registry.getForOwner(previewId, 'alice')?.osProcessId).to.equal(4242);
        });

        it('a reattach claim without osProcessId keeps the previously attached PID (merge, not clobber)', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            const root = 'file:///workspace/alice/pid-reattach';
            const identity = {
                workspaceId: root,
                projectId: root,
                processId: 'process-pid-reattach',
            };
            // process.pid is used instead of a fake number because isPreviewProcessDead() sends a
            // real `process.kill(pid, 0)` liveness probe — an arbitrary PID would read as dead.
            const firstRes = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, { ...identity, osProcessId: process.pid }, root), firstRes);
            expect(firstRes.record.code).to.equal(200);
            const previewId = (firstRes.record.body as { previewId: string }).previewId;
            expect(registry.getForOwner(previewId, 'alice')?.osProcessId).to.equal(process.pid);

            ep.listeningPorts.add(5173);
            const secondRes = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, identity, root), secondRes);

            expect(secondRes.record.code).to.equal(200);
            expect(registry.getForOwner(previewId, 'alice')?.osProcessId).to.equal(process.pid);
        });

        it('keeps independent previews for different conversations with different process ids', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            const root = 'file:///workspace/alice/project-a';
            const firstRes = makeRes();
            const secondRes = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: root,
                projectId: root,
                processId: 'process-a',
                conversationId: 'conversation-a',
            }, root), firstRes);
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: root,
                projectId: root,
                processId: 'process-b',
                conversationId: 'conversation-b',
            }, root), secondRes);

            const first = firstRes.record.body as { previewId: string; port: number };
            const second = secondRes.record.body as { previewId: string; port: number };
            expect(first.previewId).not.to.equal(second.previewId);
            expect(second.port).to.equal(5174);
            expect(registry.records()).to.have.length(2);
        });

        it('gives a worktree thread its own port and identity and names the owner on the bare-port probe', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            const mainRoot = 'file:///workspace/alice/project-a';
            const worktreeRoot = 'file:///tmp/qaap-worktrees/alice/e895ac21';
            const mainRes = makeRes();
            const worktreeRes = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: mainRoot,
                projectId: mainRoot,
                processId: 'process-main',
                conversationId: 'thread-a',
            }, mainRoot), mainRes);
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: worktreeRoot,
                projectId: worktreeRoot,
                processId: 'process-worktree',
                conversationId: 'thread-b',
            }, worktreeRoot), worktreeRes);

            const main = mainRes.record.body as { previewId: string; port: number };
            const worktree = worktreeRes.record.body as { previewId: string; port: number };
            expect(main.port).to.equal(5173);
            expect(worktree.port).to.equal(5174);
            expect(worktree.previewId).not.to.equal(main.previewId);

            ep.listening = true;
            const probeReq = (port: number): unknown => ({
                params: { port: String(port) },
                headers: {},
                protocol: 'http',
                get: () => 'localhost:3000',
            });
            const mainProbe = makeRes();
            const worktreeProbe = makeRes();
            await ep.exposeHandleProbe(probeReq(main.port) as Request, mainProbe);
            await ep.exposeHandleProbe(probeReq(worktree.port) as Request, worktreeProbe);
            expect(mainProbe.record.body).to.include({
                ready: true,
                previewId: main.previewId,
                conversationId: 'thread-a',
                root: path.resolve(FileUri.fsPath(mainRoot)),
            });
            expect(worktreeProbe.record.body).to.include({
                ready: true,
                previewId: worktree.previewId,
                conversationId: 'thread-b',
                root: path.resolve(FileUri.fsPath(worktreeRoot)),
            });
        });

        it('omits the section on the bare-port probe of a claim made without one', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            const root = 'file:///workspace/alice/project-a';
            const claimRes = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, { workspaceId: root, projectId: root, processId: 'process-a' }, root), claimRes);

            ep.listening = true;
            const probeRes = makeRes();
            await ep.exposeHandleProbe({
                params: { port: '5173' },
                headers: {},
                protocol: 'http',
                get: () => 'localhost:3000',
            } as unknown as Request, probeRes);
            const body = probeRes.record.body as { previewId?: string; conversationId?: string; root?: string };
            expect(body.previewId).to.equal((claimRes.record.body as { previewId: string }).previewId);
            expect(body.conversationId).to.equal(undefined);
            expect(body.root).to.equal(path.resolve(FileUri.fsPath(root)));
        });

        it('skips a previously occupied unregistered port instead of adopting another app', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            ep.listeningPorts.add(8080);
            const res = makeRes();
            await ep.exposeHandleClaim(claimReq(8080, {
                workspaceId: 'file:///workspace/alice/vamello',
                projectId: 'vamello',
                processId: 'process-vamello',
            }), res);

            expect(res.record.code).to.equal(200);
            expect((res.record.body as { port: number }).port).to.equal(8081);
            expect(ep.probedPorts).to.include(8080);
        });

        it('binds a process identity to a listener its own owner explicitly claimed instead of parking a copy', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('_dev', registry, 'skip');
            ep.listeningPorts.add(5173);
            const legacy = makeRes();
            await ep.exposeHandleClaim(claimReq(5173), legacy);
            expect(legacy.record.code).to.equal(204);

            const res = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: 'file:///workspace/dev/site',
                projectId: 'file:///workspace/dev/site',
                processId: 'process-external',
            }), res);

            expect(res.record.code).to.equal(200);
            expect((res.record.body as { port: number }).port).to.equal(5173);
            const previewId = (res.record.body as { previewId: string }).previewId;
            expect(registry.getByPort(5173)?.previewId).to.equal(previewId);
        });

        it('does not hold an adopted listener inside the start grace, so the reaper frees it once it stops', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('_dev', registry, 'skip');
            ep.listeningPorts.add(5173);
            await ep.exposeHandleClaim(claimReq(5173), makeRes());
            const res = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: 'file:///workspace/dev/site',
                projectId: 'file:///workspace/dev/site',
                processId: 'process-external',
            }), res);
            expect((res.record.body as { port: number }).port).to.equal(5173);

            // No pending start to protect: the reservation age is already past the grace window.
            const record = registry.getByPort(5173);
            expect(Date.now() - (record?.claimedAt ?? Date.now())).to.be.at.least(5 * 60_000 - 1000);
        });

        it('never binds a process identity to a listener claimed by a different owner', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            registry.claim(5173, 'bob');
            ep.setClaimFakes('alice', registry);
            ep.listeningPorts.add(5173);

            const res = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: 'file:///workspace/alice/site',
                projectId: 'file:///workspace/alice/site',
                processId: 'process-alice',
            }), res);

            expect((res.record.body as { port?: number }).port).to.not.equal(5173);
        });

        describe('process-less identity of another project on the claimed port', () => {
            const SITE_A = 'file:///workspace/dev/site-a';
            const SITE_B = 'file:///workspace/dev/site-b';

            class HandoverTestEndpoint extends ClaimTestEndpoint {
                readonly listenerCwds = new Map<number, string[]>();
                readonly terminated: number[] = [];

                override resolvePortListenerCwds(port: number): string[] {
                    return this.listenerCwds.get(port) ?? [];
                }

                override terminatePreviewProcess(record: { readonly port?: number }): void {
                    if (record.port !== undefined) {
                        this.terminated.push(record.port);
                    }
                }
            }

            /** Site A's external Vite on :5173, adopted by #292: a record with no OS process. */
            const adoptForSiteA = async (ep: HandoverTestEndpoint, login: string): Promise<string> => {
                ep.listeningPorts.add(5173);
                ep.listenerCwds.set(5173, ['/workspace/dev/site-a']);
                // Authenticated sessions refuse a bare claim of an unregistered listener; the owner's
                // port claim is what #292's adoption requires, so seed it directly.
                (ep as unknown as { portRegistry: QaapDevPreviewPortRegistry }).portRegistry.claim(5173, login);
                await ep.exposeHandleClaim(claimReq(5173, undefined, SITE_A), makeRes());
                const res = makeRes();
                await ep.exposeHandleClaim(claimReq(5173, {
                    workspaceId: SITE_A,
                    projectId: SITE_A,
                    processId: 'process-site-a',
                }, SITE_A), res);
                expect((res.record.body as { port: number }).port).to.equal(5173);
                return (res.record.body as { previewId: string }).previewId;
            };

            const claimForSiteB = async (ep: HandoverTestEndpoint): Promise<{ legacy: number; port?: number; previewId?: string }> => {
                const legacy = makeRes();
                await ep.exposeHandleClaim(claimReq(5173, undefined, SITE_B), legacy);
                const res = makeRes();
                await ep.exposeHandleClaim(claimReq(5173, {
                    workspaceId: SITE_B,
                    projectId: SITE_B,
                    processId: 'process-site-b',
                }, SITE_B), res);
                const body = res.record.body as { port?: number; previewId?: string } | undefined;
                return { legacy: legacy.record.code, port: body?.port, previewId: body?.previewId };
            };

            it('hands the port to the same owner\'s other project once its own server answers there', async () => {
                const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
                const registry = new Registry();
                const ep = new HandoverTestEndpoint();
                ep.setClaimFakes('_dev', registry, 'skip');
                const siteA = await adoptForSiteA(ep, '_dev');

                // Site A's server stopped; site B's external Vite now answers on :5173.
                ep.listenerCwds.set(5173, ['/workspace/dev/site-b']);
                const siteB = await claimForSiteB(ep);

                expect(siteB.legacy).to.equal(204);
                expect(siteB.port).to.equal(5173);
                expect(registry.getByPort(5173)?.previewId).to.equal(siteB.previewId);
                expect(registry.getForOwner(siteA, '_dev')).to.equal(undefined);
                // The listener is the server being handed over: never signalled.
                expect(ep.terminated).to.deep.equal([]);
            });

            it('keeps the identity while the server on the port still runs from its own project', async () => {
                const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
                const registry = new Registry();
                const ep = new HandoverTestEndpoint();
                ep.setClaimFakes('_dev', registry, 'skip');
                const siteA = await adoptForSiteA(ep, '_dev');

                const siteB = await claimForSiteB(ep);

                expect(siteB.port).to.not.equal(5173);
                expect(registry.getByPort(5173)?.previewId).to.equal(siteA);
            });

            it('keeps the identity when the listener cannot be inspected', async () => {
                const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
                const registry = new Registry();
                const ep = new HandoverTestEndpoint();
                ep.setClaimFakes('_dev', registry, 'skip');
                const siteA = await adoptForSiteA(ep, '_dev');

                ep.listenerCwds.delete(5173);
                const siteB = await claimForSiteB(ep);

                expect(siteB.port).to.not.equal(5173);
                expect(registry.getByPort(5173)?.previewId).to.equal(siteA);
            });

            it('never hands over another owner\'s identity, whatever runs on the port', async () => {
                const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
                const registry = new Registry();
                const ep = new HandoverTestEndpoint();
                ep.setClaimFakes('alice', registry);
                const alicePreview = await adoptForSiteA(ep, 'alice');

                ep.setClaimFakes('bob', registry);
                ep.listenerCwds.set(5173, ['/workspace/dev/site-b']);
                const bob = await claimForSiteB(ep);

                expect(bob.legacy).to.equal(409);
                expect(bob.port).to.not.equal(5173);
                expect(registry.getByPort(5173)?.previewId).to.equal(alicePreview);
                expect(registry.getByPort(5173)?.ownerLogin).to.equal('alice');
            });

            it('keeps another project\'s identity whose recorded process is still alive', async () => {
                const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
                const registry = new Registry();
                const ep = new HandoverTestEndpoint();
                ep.setClaimFakes('_dev', registry, 'skip');
                registry.claim(5173, '_dev');
                const managed = registry.register({
                    userId: '_dev',
                    workspaceId: SITE_A,
                    projectId: SITE_A,
                    conversationId: 'default',
                    processId: 'process-site-a',
                    previewId: 'u-dev-w-site-a-p-site-a-x-process-site-a',
                    ownerLogin: '_dev',
                    root: '/workspace/dev/site-a',
                    port: 5173,
                    osProcessId: process.pid,
                }, { claimedAt: Date.now() - 10 * 60_000 });
                expect(managed).to.not.equal(undefined);
                ep.listeningPorts.add(5173);
                ep.listenerCwds.set(5173, ['/workspace/dev/site-b']);

                const siteB = await claimForSiteB(ep);

                expect(siteB.port).to.not.equal(5173);
                expect(registry.getByPort(5173)?.previewId).to.equal(managed?.previewId);
            });

            it('keeps a process-less reservation inside its start grace', async () => {
                const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
                const registry = new Registry();
                const ep = new HandoverTestEndpoint();
                ep.setClaimFakes('_dev', registry, 'skip');
                registry.claim(5173, '_dev');
                const pending = registry.register({
                    userId: '_dev',
                    workspaceId: SITE_A,
                    projectId: SITE_A,
                    conversationId: 'default',
                    processId: 'process-site-a',
                    previewId: 'u-dev-w-site-a-p-site-a-x-process-site-a',
                    ownerLogin: '_dev',
                    root: '/workspace/dev/site-a',
                    port: 5173,
                });
                ep.listeningPorts.add(5173);
                ep.listenerCwds.set(5173, ['/workspace/dev/site-b']);

                const siteB = await claimForSiteB(ep);

                expect(siteB.port).to.not.equal(5173);
                expect(registry.getByPort(5173)?.previewId).to.equal(pending?.previewId);
            });
        });

        it('rebinds an empty process reservation onto the preferred port once it listens', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            const root = 'file:///workspace/alice/python-app';
            const claim = {
                workspaceId: root,
                projectId: root,
                processId: 'process-python',
            };
            const reserved = makeRes();
            await ep.exposeHandleClaim(claimReq(8124, claim, root), reserved);
            expect(reserved.record.code).to.equal(200);
            const previewId = (reserved.record.body as { previewId: string }).previewId;
            expect((reserved.record.body as { port: number }).port).to.equal(8124);

            ep.listeningPorts.add(8123);
            const healed = makeRes();
            await ep.exposeHandleClaim(claimReq(8123, claim, root), healed);
            expect(healed.record.code).to.equal(200);
            expect((healed.record.body as { previewId: string }).previewId).to.equal(previewId);
            expect((healed.record.body as { port: number }).port).to.equal(8123);
            expect(registry.getByPort(8124)).to.equal(undefined);
            expect(registry.getByPort(8123)?.previewId).to.equal(previewId);
        });

        it('refuses to adopt an unregistered listener through the legacy claim path', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            ep.listeningPorts.add(8080);
            const res = makeRes();
            await ep.exposeHandleClaim(claimReq(8080), res);
            expect(res.record.code).to.equal(409);
            expect(registry.ownerOf(8080)).to.equal(undefined);
        });

        it('allows local skip-auth to claim an unregistered listening preview port', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('_dev', registry, 'skip');
            ep.listeningPorts.add(8080);
            const res = makeRes();

            await ep.exposeHandleClaim(claimReq(8080), res);

            expect(res.record.code).to.equal(204);
            expect(registry.ownerOf(8080)).to.equal('_dev');
        });

        it('allows only the owner to release a process preview', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            const created = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: 'file:///workspace/alice/site',
                projectId: 'site',
                processId: 'process-a',
            }), created);
            const previewId = (created.record.body as { previewId: string }).previewId;

            ep.setClaimFakes('bob', registry);
            const denied = makeRes();
            ep.exposeHandleRelease({ body: { previewId } }, denied);
            expect(denied.record.code).to.equal(404);
            expect(registry.getForOwner(previewId, 'alice')).not.to.equal(undefined);

            ep.setClaimFakes('alice', registry);
            const released = makeRes();
            ep.exposeHandleRelease({ body: { previewId } }, released);
            expect(released.record.code).to.equal(204);
            expect(registry.get(previewId)).to.equal(undefined);
        });

        it('reaps a stopped durable process despite UI polling but retains a responding one', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            const stoppedRes = makeRes();
            const liveRes = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: 'file:///workspace/alice/stopped', projectId: 'stopped', processId: 'process-stopped',
            }, 'file:///workspace/alice/stopped'), stoppedRes);
            await ep.exposeHandleClaim(claimReq(5174, {
                workspaceId: 'file:///workspace/alice/live', projectId: 'live', processId: 'process-live',
            }, 'file:///workspace/alice/live'), liveRes);
            const stoppedId = (stoppedRes.record.body as { previewId: string }).previewId;
            const liveId = (liveRes.record.body as { previewId: string }).previewId;
            const previews = (registry as unknown as { previews: Map<string, QaapDevPreviewRecord> }).previews;
            const now = Date.now();
            previews.set(stoppedId, {
                ...previews.get(stoppedId)!,
                claimedAt: now - 6 * 60_000,
                touchedAt: now,
            });
            previews.set(liveId, {
                ...previews.get(liveId)!,
                claimedAt: now - 6 * 60_000,
                touchedAt: now,
            });
            ep.listeningPorts.add(5174);

            await ep.exposeReapStoppedPreviews();

            expect(registry.get(stoppedId)).to.equal(undefined);
            expect(registry.get(liveId)).not.to.equal(undefined);
        });

        it('supersedes the previous preview of the same conversation when its dev server is relaunched', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            const firstRes = makeRes();
            const secondRes = makeRes();
            const root = 'file:///workspace/alice/vamello';
            const conversationId = 'section-a';

            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: root,
                projectId: 'vamello',
                processId: 'process-run-1',
                conversationId,
            }, root), firstRes);
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: root,
                projectId: 'vamello',
                processId: 'process-run-2',
                conversationId,
            }, root), secondRes);

            const first = firstRes.record.body as { previewId: string };
            const second = secondRes.record.body as { previewId: string; port: number };
            expect(second.previewId).to.not.equal(first.previewId);
            expect(second.port).to.equal(5173);
            expect(registry.get(first.previewId)).to.equal(undefined);
            expect(registry.records()).to.have.length(1);
        });

        it('shares the live dev server of another conversation on the same root instead of spawning a second', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            const root = 'file:///workspace/alice/vamello';
            const firstRes = makeRes();
            const secondRes = makeRes();

            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: root,
                projectId: 'vamello',
                processId: 'process-section-a',
                conversationId: 'section-a',
            }, root), firstRes);
            const first = firstRes.record.body as { previewId: string; port: number };
            ep.listeningPorts.add(first.port);
            const allocatePreviewPort = ep.allocatePreviewPort.bind(ep);
            let allocations = 0;
            ep.allocatePreviewPort = (...args: Parameters<typeof allocatePreviewPort>) => {
                allocations += 1;
                return allocatePreviewPort(...args);
            };
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: root,
                projectId: 'vamello',
                processId: 'process-section-b',
                conversationId: 'section-b',
            }, root), secondRes);

            const second = secondRes.record.body as { previewId: string; port: number };
            expect(secondRes.record.code).to.equal(200);
            expect(second.previewId).to.equal(first.previewId);
            expect(second.port).to.equal(first.port);
            expect(allocations).to.equal(0);
            expect(registry.get(first.previewId)).not.to.equal(undefined);
            expect(registry.records()).to.have.length(1);
        });

        it('gives another root of the same project its own dev server while a sibling root is live', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            const root = 'file:///workspace/alice/vamello';
            const worktreeRoot = 'file:///workspace/alice/vamello-worktree';
            const firstRes = makeRes();
            const worktreeRes = makeRes();

            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: root,
                projectId: 'vamello',
                processId: 'process-section-a',
                conversationId: 'section-a',
            }, root), firstRes);
            const first = firstRes.record.body as { previewId: string; port: number };
            ep.listeningPorts.add(first.port);
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: worktreeRoot,
                projectId: 'vamello-worktree',
                processId: 'process-section-b',
                conversationId: 'section-b',
            }, worktreeRoot), worktreeRes);

            const worktree = worktreeRes.record.body as { previewId: string; port: number };
            expect(worktree.previewId).to.not.equal(first.previewId);
            expect(worktree.port).to.not.equal(first.port);
            expect(registry.get(first.previewId)).not.to.equal(undefined);
            expect(registry.records()).to.have.length(2);
        });

        it('allocatePreviewPort reserves a free port for a backend-started preview without touching sibling claims', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            const root = 'file:///workspace/alice/vamello';
            const siblingRes = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: root,
                projectId: 'vamello',
                processId: 'process-section-a',
                conversationId: 'section-a',
            }, root), siblingRes);
            const sibling = siblingRes.record.body as { previewId: string; port: number };
            ep.listeningPorts.add(sibling.port);
            const identity = resolveQaapPreviewIdentity({
                userId: 'alice',
                workspaceId: '/workspace/alice/vamello-worktree',
                projectId: '/workspace/alice/vamello-worktree',
                conversationId: 'section-b',
                processId: 'visual-section-b',
            });

            const record = await ep.allocatePreviewPort({
                ...identity,
                ownerLogin: 'alice',
                root: '/workspace/alice/vamello-worktree',
            }, 5173);

            expect(sibling.port).to.equal(5173);
            expect(record?.port).to.equal(5174);
            expect(record?.previewId).to.equal(identity.previewId);
            expect(registry.getByPort(5174)?.root).to.equal('/workspace/alice/vamello-worktree');
            expect(registry.get(sibling.previewId)?.port).to.equal(5173);
        });

        it('re-checks the per-owner preview cap right before registering an allocation', async () => {
            const previous = process.env.QAAP_PREVIEW_MAX_PER_OWNER;
            process.env.QAAP_PREVIEW_MAX_PER_OWNER = '1';
            try {
                const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
                const registry = new Registry();
                const ep = new ClaimTestEndpoint();
                ep.setClaimFakes('alice', registry);
                const one = resolveQaapPreviewIdentity({
                    userId: 'alice', workspaceId: '/workspace/alice/one', projectId: '/workspace/alice/one', conversationId: 'one', processId: 'one',
                });
                const two = resolveQaapPreviewIdentity({
                    userId: 'alice', workspaceId: '/workspace/alice/two', projectId: '/workspace/alice/two', conversationId: 'two', processId: 'two',
                });
                // Both concurrent claims passed the caller's check; the first allocation fills the cap.
                const first = await ep.allocatePreviewPort({ ...one, ownerLogin: 'alice', root: '/workspace/alice/one' }, 5173);
                const second = await ep.allocatePreviewPort({ ...two, ownerLogin: 'alice', root: '/workspace/alice/two' }, 5180);
                expect(first).to.not.equal(undefined);
                expect(second).to.equal(undefined);
                expect(registry.records().filter(record => record.ownerLogin === 'alice')).to.have.length(1);
            } finally {
                if (previous === undefined) {
                    delete process.env.QAAP_PREVIEW_MAX_PER_OWNER;
                } else {
                    process.env.QAAP_PREVIEW_MAX_PER_OWNER = previous;
                }
            }
        });

        it('reattaches a restored section to the live project process instead of allocating an unused port', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            const firstRes = makeRes();
            const restoredSectionRes = makeRes();

            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: 'file:///workspace/alice/vamello',
                projectId: 'vamello',
                processId: 'process-run-original',
            }, 'file:///workspace/alice/vamello'), firstRes);
            ep.listeningPorts.add(5173);
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: 'file:///workspace/alice/vamello',
                projectId: 'vamello',
                processId: 'stale-restored-terminal-id',
            }, 'file:///workspace/alice/vamello'), restoredSectionRes);

            expect(restoredSectionRes.record.code).to.equal(200);
            expect(restoredSectionRes.record.body).to.deep.include({
                previewId: (firstRes.record.body as { previewId: string }).previewId,
                port: 5173,
            });
            expect(registry.records()).to.have.length(1);
        });

        it('does not supersede a different project of the same user', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: 'file:///workspace/alice/project-a',
                projectId: 'project-a',
                processId: 'process-a',
            }, 'file:///workspace/alice/project-a'), makeRes());
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: 'file:///workspace/alice/project-b',
                projectId: 'project-b',
                processId: 'process-b',
            }, 'file:///workspace/alice/project-b'), makeRes());
            expect(registry.records()).to.have.length(2);
        });

        it('reaps a record whose OS process is dead even while its port still answers', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const { spawnSync } = await import('child_process');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            const res = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, {
                workspaceId: 'file:///workspace/alice/site', projectId: 'site', processId: 'process-a',
            }), res);
            const previewId = (res.record.body as { previewId: string }).previewId;
            // A pid that certainly exited: spawnSync completes before returning.
            const deadPid = spawnSync(process.execPath, ['-e', '0']).pid;
            registry.attachProcess(previewId, 'alice', deadPid);
            // Port still answers (recycled by another process) and the record is inside the grace
            // window — the dead pid must still trigger an immediate reap.
            ep.listeningPorts.add(5173);

            await ep.exposeReapStoppedPreviews();

            expect(registry.get(previewId)).to.equal(undefined);
        });

        describe('an adopted listener', () => {
            const adoptListener = async (osProcessId?: number): Promise<{ ep: ClaimTestEndpoint; registry: QaapDevPreviewPortRegistry; previewId: string }> => {
                const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
                const registry = new Registry();
                const ep = new ClaimTestEndpoint();
                ep.setClaimFakes('_dev', registry, 'skip');
                ep.listeningPorts.add(5173);
                await ep.exposeHandleClaim(claimReq(5173), makeRes());
                const res = makeRes();
                await ep.exposeHandleClaim(claimReq(5173, {
                    workspaceId: 'file:///workspace/dev/site',
                    projectId: 'file:///workspace/dev/site',
                    processId: 'process-external',
                    ...(osProcessId !== undefined ? { osProcessId } : {}),
                }), res);
                expect((res.record.body as { port: number }).port).to.equal(5173);
                return { ep, registry, previewId: (res.record.body as { previewId: string }).previewId };
            };

            it('never inherits the pid of the claim that adopted it, nor accepts one later', async () => {
                const { ep, registry, previewId } = await adoptListener(process.pid);
                const record = registry.getForOwner(previewId, '_dev')!;
                expect(record.adopted).to.equal(true);
                expect(record.osProcessId).to.equal(undefined);

                expect(registry.attachProcess(previewId, '_dev', process.pid)).to.equal(false);
                const reclaim = makeRes();
                await ep.exposeHandleClaim(claimReq(5173, {
                    workspaceId: 'file:///workspace/dev/site',
                    projectId: 'file:///workspace/dev/site',
                    processId: 'process-external',
                    osProcessId: process.pid,
                }), reclaim);
                expect((reclaim.record.body as { previewId: string }).previewId).to.equal(previewId);
                expect(registry.getForOwner(previewId, '_dev')?.osProcessId).to.equal(undefined);
            });

            it('is kept by the reaper while it answers, even with a dead foreign pid on record', async () => {
                const { spawnSync } = await import('child_process');
                const { ep, registry, previewId } = await adoptListener();
                // A record persisted before adoption stopped carrying pids: the pid is not the listener's.
                const previews = (registry as unknown as { previews: Map<string, QaapDevPreviewRecord> }).previews;
                const deadPid = spawnSync(process.execPath, ['-e', '0']).pid;
                previews.set(previewId, { ...previews.get(previewId)!, osProcessId: deadPid });

                await ep.exposeReapStoppedPreviews();
                expect(registry.get(previewId)?.previewId).to.equal(previewId);

                ep.listeningPorts.clear();
                ep.listening = false;
                await ep.exposeReapStoppedPreviews();
                expect(registry.get(previewId)).to.equal(undefined);
            });
        });

        it('reclaims the same processId when its registered port is dead instead of returning it as ready', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const ep = new ClaimTestEndpoint();
            ep.setClaimFakes('alice', registry);
            const root = 'file:///workspace/alice/vamello';
            const identity = {
                workspaceId: root,
                projectId: 'vamello',
                processId: 'process-run-1',
            };
            const firstRes = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, identity, root), firstRes);
            const first = firstRes.record.body as { previewId: string; port: number };
            expect(first.port).to.equal(5173);

            ep.listening = false;
            const reclaimRes = makeRes();
            await ep.exposeHandleClaim(claimReq(5173, identity, root), reclaimRes);

            expect(reclaimRes.record.code).to.equal(200);
            expect((reclaimRes.record.body as { port: number }).port).to.equal(5173);
            expect((reclaimRes.record.body as { previewId: string }).previewId).to.equal(first.previewId);
            expect(registry.records()).to.have.length(1);
        });

        describe('pid re-claim of a reservation inside its start grace', () => {
            /** Never signals anything: the claim paths under test call terminatePreviewProcess. A terminated pid is reported dead, as after a real SIGTERM. */
            class PidReclaimEndpoint extends ClaimTestEndpoint {
                readonly terminated: number[] = [];
                readonly exited = new Set<number>();
                override terminatePreviewProcess(record: { readonly port?: number; readonly osProcessId?: number }): void {
                    this.terminated.push(record.port ?? -1);
                    if (record.osProcessId !== undefined) {
                        this.exited.add(record.osProcessId);
                    }
                }
                override previewPidLiveness(record: { readonly osProcessId?: number; readonly osProcessFingerprint?: string; readonly port?: number; readonly ownerLogin?: string; readonly adopted?: true }): QaapPreviewPidLiveness {
                    return record.osProcessId !== undefined && this.exited.has(record.osProcessId) ? 'dead' : super.previewPidLiveness(record);
                }
                override isPreviewProcessDead(record: { readonly osProcessId?: number; readonly osProcessFingerprint?: string; readonly port?: number; readonly ownerLogin?: string; readonly adopted?: true }): boolean {
                    return (record.osProcessId !== undefined && this.exited.has(record.osProcessId)) || super.isPreviewProcessDead(record);
                }
            }
            const root = 'file:///workspace/alice/sandboxed-site';
            const identity = { workspaceId: root, projectId: root, processId: 'process-terminal' };
            const PORT = 47311;

            const reserve = async (): Promise<{ ep: PidReclaimEndpoint; registry: QaapDevPreviewPortRegistry; first: { previewId: string; previewUrl: string; port: number } }> => {
                const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
                const registry = new Registry();
                const ep = new PidReclaimEndpoint();
                ep.setClaimFakes('alice', registry);
                const res = makeRes();
                await ep.exposeHandleClaim(claimReq(PORT, identity, root), res);
                expect(res.record.code).to.equal(200);
                // The sandbox forwarder now holds the port on the backend: it is not bindable.
                ep.boundPorts.add(PORT);
                return { ep, registry, first: res.record.body as { previewId: string; previewUrl: string; port: number } };
            };

            it('keeps port, label and token when the terminal reports its pid before the server answers', async () => {
                const { ep, registry, first } = await reserve();
                const token = registry.getForOwner(first.previewId, 'alice')!.accessToken;

                const res = makeRes();
                await ep.exposeHandleClaim(claimReq(PORT, { ...identity, osProcessId: process.pid }, root), res);

                expect(res.record.code).to.equal(200);
                expect(res.record.body).to.deep.equal(first);
                const record = registry.getForOwner(first.previewId, 'alice')!;
                expect(record.port).to.equal(PORT);
                expect(record.accessToken).to.equal(token);
                expect(record.osProcessId).to.equal(process.pid);
                expect(registry.records()).to.have.length(1);
                expect(ep.terminated).to.deep.equal([]);
            });

            it('still terminates and reallocates outside the start grace', async () => {
                const { ep, registry, first } = await reserve();
                const previews = (registry as unknown as { previews: Map<string, QaapDevPreviewRecord> }).previews;
                const stored = previews.get(first.previewId)!;
                previews.set(first.previewId, { ...stored, claimedAt: Date.now() - 6 * 60_000 });

                const res = makeRes();
                await ep.exposeHandleClaim(claimReq(PORT, { ...identity, osProcessId: process.pid }, root), res);

                expect(res.record.code).to.equal(200);
                expect(ep.terminated).to.deep.equal([PORT]);
                expect((res.record.body as { port: number }).port).to.equal(PORT + 1);
            });

            it('still hands the identity over when the recorded root differs', async () => {
                const { ep, registry, first } = await reserve();
                const previews = (registry as unknown as { previews: Map<string, QaapDevPreviewRecord> }).previews;
                const stored = previews.get(first.previewId)!;
                previews.set(first.previewId, { ...stored, root: '/legacy/non-canonical/sandboxed-site' });

                const res = makeRes();
                await ep.exposeHandleClaim(claimReq(PORT, { ...identity, osProcessId: process.pid }, root), res);

                expect(res.record.code).to.equal(200);
                expect(ep.terminated).to.deep.equal([PORT]);
                expect(registry.getForOwner(first.previewId, 'alice')?.root).to.equal(stored.root);
            });

            it('does not keep the reservation for another port or a different recorded pid', async () => {
                const { ep, first } = await reserve();
                const otherPort = makeRes();
                await ep.exposeHandleClaim(claimReq(PORT + 7, { ...identity, osProcessId: process.pid }, root), otherPort);
                expect(ep.terminated).to.deep.equal([PORT]);

                const second = await reserve();
                const previews = (second.registry as unknown as { previews: Map<string, QaapDevPreviewRecord> }).previews;
                const stored = previews.get(second.first.previewId)!;
                previews.set(second.first.previewId, { ...stored, osProcessId: process.ppid });
                const otherPid = makeRes();
                await second.ep.exposeHandleClaim(claimReq(PORT, { ...identity, osProcessId: process.pid }, root), otherPid);
                expect(second.ep.terminated).to.deep.equal([PORT]);
                expect(first.port).to.equal(PORT);
            });
        });
    });

    describe('probe ownership (SEC-8)', () => {
        const probeReq = (port: string): Request => ({
            params: { port },
            headers: {},
            protocol: 'http',
            get: (name: string) => (name === 'host' ? 'localhost:4873' : undefined),
        }) as unknown as Request;

        it('403s an authenticated user on an unclaimed port — no liveness enumeration', async () => {
            const ep = new TestQaapDevPreviewEndpoint();
            ep.setFakes({ kind: 'authenticated', userLogin: 'alice', session: {} as never, sessionId: 's' }, undefined);
            let status = 0;
            const res = { status(code: number): unknown { status = code; return this; }, json(): unknown { return this; } };
            await ep.exposeHandleProbe(probeReq('5173'), res);
            expect(status).to.equal(403);
        });
    });

    describe('current project preview lookup (supersede reconciliation)', () => {
        class CurrentTestEndpoint extends TestQaapDevPreviewEndpoint {
            listening = true;

            async exposeHandleCurrent(req: unknown, res: unknown): Promise<void> {
                return this.handleCurrentProjectPreview(req as never, res as never);
            }

            override probeLocalDevServer(): Promise<boolean> {
                return Promise.resolve(this.listening);
            }

            override async probeLocalDevServerState(): Promise<'ready' | 'busy' | 'down'> {
                return await this.probeLocalDevServer() ? 'ready' : 'down';
            }

            setCurrentFakes(login: string, registry: unknown): void {
                const mutable = this as unknown as { auth: unknown; portRegistry: unknown };
                mutable.auth = {
                    authenticate: () => ({ kind: 'authenticated', userLogin: login, session: {}, sessionId: 's' }),
                    resolveUserLogin: () => login,
                };
                mutable.portRegistry = registry;
            }
        }

        const currentReq = (...projectIds: string[]): unknown => ({
            query: { projectId: projectIds.length === 1 ? projectIds[0] : projectIds },
            headers: {},
            protocol: 'http',
            get: () => 'localhost:3000',
        });

        const currentReqForConversation = (conversationId: string, ...projectIds: string[]): unknown => ({
            query: {
                projectId: projectIds.length === 1 ? projectIds[0] : projectIds,
                conversationId,
            },
            headers: {},
            protocol: 'http',
            get: () => 'localhost:3000',
        });

        const makeJsonRes = (): { record: { code: number; body?: {
            ready?: boolean; readiness?: string; previewId?: string; previewUrl?: string; port?: number;
            conversationId?: string;
        } } } => {
            const record: { code: number; body?: {
                ready?: boolean; readiness?: string; previewId?: string; previewUrl?: string; port?: number;
                conversationId?: string;
            } } = { code: 200 };
            const res = {
                record,
                status(code: number): unknown { record.code = code; return res; },
                json(body: never): void { record.body = body; },
            };
            return res;
        };

        const projectRoot = 'file:///workspace/repos/users/alice/site';

        const registerProcessPreview = (
            registry: QaapDevPreviewPortRegistry,
            processId: string,
            port: number,
            owner = 'alice',
            conversationId = 'default',
        ): QaapDevPreviewRecord => registry.register({
            ...resolveQaapPreviewIdentity({
                userId: owner,
                workspaceId: projectRoot,
                projectId: projectRoot,
                conversationId,
                processId,
            }),
            ownerLogin: owner,
            root: '/workspace/repos/users/alice/site',
            port,
        })!;

        it('returns the newest live claim for the project, honoring ws:-prefixed candidates', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const superseded = registerProcessPreview(registry, 'run-old', 4173);
            const newest = registerProcessPreview(registry, 'run-new', 4174);
            // Chained-run shape: the previous claim is strictly older than its successor.
            const previews = (registry as unknown as { previews: Map<string, QaapDevPreviewRecord> }).previews;
            previews.set(superseded.previewId, {
                ...superseded,
                claimedAt: superseded.claimedAt - 60_000,
                touchedAt: superseded.touchedAt - 60_000,
            });

            const ep = new CurrentTestEndpoint();
            ep.setCurrentFakes('alice', registry);
            const res = makeJsonRes();
            await ep.exposeHandleCurrent(currentReq(`ws:${projectRoot}`), res);

            expect(res.record.code).to.equal(200);
            expect(res.record.body?.previewId).to.equal(newest.previewId);
            expect(res.record.body?.ready).to.equal(true);
            expect(res.record.body?.readiness).to.equal('transport_ready');
            expect(res.record.body?.port).to.equal(4174);
            expect(res.record.body?.previewUrl).to.contain(`/qaap-preview/${newest.previewId}`);
        });

        it('finds a claim registered under the realpath when asked with a symlinked root (macOS /var worktree)', async () => {
            const fs = await import('fs');
            const os = await import('os');
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-current-realpath-'));
            try {
                const realRoot = path.join(sandbox, 'real-worktree');
                const linkedRoot = path.join(sandbox, 'linked-worktree');
                fs.mkdirSync(realRoot);
                fs.symlinkSync(realRoot, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir');
                // The claim handler stores the canonical (realpath) root as the project id.
                const canonicalRoot = canonicalizeQaapPreviewRoot(realRoot);
                const canonicalId = FileUri.create(canonicalRoot).toString();
                const registry = new Registry();
                const record = registry.register({
                    ...resolveQaapPreviewIdentity({
                        userId: 'alice', workspaceId: canonicalId, projectId: canonicalId, conversationId: 'default', processId: 'run-1',
                    }),
                    ownerLogin: 'alice',
                    root: canonicalRoot,
                    port: 4180,
                })!;
                const ep = new CurrentTestEndpoint();
                ep.setCurrentFakes('alice', registry);
                const res = makeJsonRes();
                // The frontend asks with the path it holds (the link), like `file:///var/folders/…`.
                await ep.exposeHandleCurrent(currentReq(`recent:${FileUri.create(linkedRoot).toString()}`), res);
                expect(res.record.body?.previewId).to.equal(record.previewId);
                expect(res.record.body?.ready).to.equal(true);
            } finally {
                fs.rmSync(sandbox, { recursive: true, force: true });
            }
        });

        it('adds the canonical file URI of a symlinked candidate and leaves other keys untouched', async () => {
            const { withCanonicalFileProjectIds } = await import('./qaap-dev-preview-endpoint-streaming.js');
            expect(withCanonicalFileProjectIds(['github:acme/site', 'ws:github:acme/site'])).to.deep.equal(['github:acme/site', 'ws:github:acme/site']);
            const missing = FileUri.create(path.resolve('/qaap-missing-root-for-spec')).toString();
            expect(withCanonicalFileProjectIds([missing])).to.deep.equal([missing]);
        });

        it('answers an empty claim (200, no previewId) when the project only has claims owned by another tenant', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            registerProcessPreview(registry, 'run-1', 4173);

            const ep = new CurrentTestEndpoint();
            ep.setCurrentFakes('mallory', registry);
            const res = makeJsonRes();
            await ep.exposeHandleCurrent(currentReq(projectRoot), res);

            expect(res.record.code).to.equal(200);
            expect(res.record.body?.previewId).to.equal(undefined);
        });

        it('400s without a projectId candidate', async () => {
            const ep = new CurrentTestEndpoint();
            ep.setCurrentFakes('alice', new (await import('./qaap-dev-preview-port-registry.js')).QaapDevPreviewPortRegistry());
            const res = makeJsonRes();
            await ep.exposeHandleCurrent({ query: {}, headers: {}, protocol: 'http', get: () => 'localhost:3000' }, res);
            expect(res.record.code).to.equal(400);
        });

        it('reports ready=false while the successor claim is still booting', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const record = registerProcessPreview(registry, 'run-boot', 4175);

            const ep = new CurrentTestEndpoint();
            ep.listening = false;
            ep.setCurrentFakes('alice', registry);
            const res = makeJsonRes();
            await ep.exposeHandleCurrent(currentReq(projectRoot), res);

            expect(res.record.code).to.equal(200);
            expect(res.record.body?.previewId).to.equal(record.previewId);
            expect(res.record.body?.ready).to.equal(false);
            expect(res.record.body?.previewUrl).to.contain(`/qaap-preview/${record.previewId}`);
        });

        it('answers an empty claim and releases a dead claim once the start grace expires', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const record = registerProcessPreview(registry, 'run-dead', 4176);
            const previews = (registry as unknown as { previews: Map<string, QaapDevPreviewRecord> }).previews;
            previews.set(record.previewId, {
                ...record,
                claimedAt: Date.now() - 6 * 60_000,
            });

            const ep = new CurrentTestEndpoint();
            ep.listening = false;
            ep.setCurrentFakes('alice', registry);
            const res = makeJsonRes();
            await ep.exposeHandleCurrent(currentReq(projectRoot), res);

            expect(res.record.code).to.equal(200);
            expect(res.record.body?.ready).to.equal(false);
            expect(res.record.body?.previewUrl).to.equal('');
            expect(registry.get(record.previewId)).to.equal(undefined);
        });

        it('returns the matching section when two conversations of the same project are live', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const sectionA = registerProcessPreview(registry, 'run-a', 4177, 'alice', 'conversation-a');
            const sectionB = registerProcessPreview(registry, 'run-b', 4178, 'alice', 'conversation-b');
            const previews = (registry as unknown as { previews: Map<string, QaapDevPreviewRecord> }).previews;
            previews.set(sectionA.previewId, {
                ...sectionA,
                claimedAt: sectionA.claimedAt - 60_000,
                touchedAt: sectionA.touchedAt - 60_000,
            });

            const ep = new CurrentTestEndpoint();
            ep.setCurrentFakes('alice', registry);

            const unscoped = makeJsonRes();
            await ep.exposeHandleCurrent(currentReq(projectRoot), unscoped);
            expect(unscoped.record.body?.previewId).to.equal(sectionB.previewId);
            expect(unscoped.record.body?.conversationId).to.equal('conversation-b');

            const scoped = makeJsonRes();
            await ep.exposeHandleCurrent(currentReqForConversation('conversation-a', projectRoot), scoped);
            expect(scoped.record.code).to.equal(200);
            expect(scoped.record.body?.previewId).to.equal(sectionA.previewId);
            expect(scoped.record.body?.conversationId).to.equal('conversation-a');
            expect(scoped.record.body?.previewUrl).to.contain(`/qaap-preview/${sectionA.previewId}`);
        });

        it('falls back to the live claim of a sibling section when the asked section has none', async () => {
            const { QaapDevPreviewPortRegistry: Registry } = await import('./qaap-dev-preview-port-registry.js');
            const registry = new Registry();
            const sectionA = registerProcessPreview(registry, 'run-a', 4177, 'alice', 'conversation-a');

            const ep = new CurrentTestEndpoint();
            ep.setCurrentFakes('alice', registry);
            const fallback = makeJsonRes();
            await ep.exposeHandleCurrent(currentReqForConversation('conversation-b', projectRoot), fallback);

            expect(fallback.record.code).to.equal(200);
            expect(fallback.record.body?.ready).to.equal(true);
            expect(fallback.record.body?.previewId).to.equal(sectionA.previewId);
            expect(fallback.record.body?.conversationId).to.equal('conversation-a');
        });
    });

    describe('identity WebSocket ownership', () => {
        const makeSocket = (): { writes: string[]; destroyed: boolean; write(value: string): void; destroy(): void } => ({
            writes: [],
            destroyed: false,
            write(value: string): void { this.writes.push(value); },
            destroy(): void { this.destroyed = true; },
        });

        it('rejects another authenticated user with an explicit 403 instead of hanging', () => {
            const ep = new TestQaapDevPreviewEndpoint();
            const mutable = ep as unknown as { auth: unknown; portRegistry: unknown };
            mutable.auth = {
                authenticate: () => ({ kind: 'authenticated', userLogin: 'bob', session: {}, sessionId: 's' }),
                resolveUserLogin: () => 'bob',
            };
            mutable.portRegistry = { getForOwner: () => undefined };
            const socket = makeSocket();
            ep.exposeHandleWebSocketUpgrade({
                url: '/qaap-preview/u-alice-w-site-p-site-x-run-abc1234/@vite/client',
                headers: {},
            }, socket);
            expect(socket.writes.join('')).to.contain('403 Forbidden');
            expect(socket.destroyed).to.equal(true);
        });

        it('rejects an anonymous identity WebSocket with 401', () => {
            const ep = new TestQaapDevPreviewEndpoint();
            ep.setFakes({ kind: 'unauthorized' }, undefined);
            const socket = makeSocket();
            ep.exposeHandleWebSocketUpgrade({
                url: '/qaap-preview/u-alice-w-site-p-site-x-run-abc1234/@vite/client',
                headers: {},
            }, socket);
            expect(socket.writes.join('')).to.contain('401 Unauthorized');
            expect(socket.destroyed).to.equal(true);
        });
    });
});

describe('QaapDevPreviewEndpoint identity probe state', () => {
    class IdentityProbeEndpoint extends TestQaapDevPreviewEndpoint {
        listening = false;

        override probeLocalDevServer(): Promise<boolean> {
            return Promise.resolve(this.listening);
        }

        override async probeLocalDevServerState(): Promise<'ready' | 'busy' | 'down'> {
            return await this.probeLocalDevServer() ? 'ready' : 'down';
        }
    }

    const previewId = 'p-project-c-conv-r-run-abc1234';

    const setup = (record: QaapDevPreviewRecord | undefined): IdentityProbeEndpoint => {
        const ep = new IdentityProbeEndpoint();
        const mutable = ep as unknown as { auth: unknown; portRegistry: unknown };
        mutable.auth = {
            authenticate: () => ({ kind: 'authenticated', userLogin: 'alice', session: {}, sessionId: 's' }),
            resolveUserLogin: () => 'alice',
        };
        mutable.portRegistry = {
            getForOwner: (id: string, login: string) => id === previewId && login === 'alice' ? record : undefined,
            touchPreview: () => undefined,
        };
        return ep;
    };

    const probe = async (ep: IdentityProbeEndpoint): Promise<{ code: number; body?: { ready?: boolean; state?: string } }> => {
        const result: { code: number; body?: { ready?: boolean; state?: string } } = { code: 200 };
        const res = {
            status(code: number): unknown { result.code = code; return res; },
            json(body: never): void { result.body = body; },
        };
        const req = { params: { previewId }, headers: {}, protocol: 'http', get: () => 'localhost:3000' };
        await ep.handleIdentityProbe(req as never, res as never);
        return result;
    };

    const record = (claimedAt: number): QaapDevPreviewRecord => ({
        previewId,
        ownerLogin: 'alice',
        root: '/tmp/site',
        port: 5173,
        claimedAt,
        touchedAt: claimedAt,
        accessToken: 'token',
    } as QaapDevPreviewRecord);

    it('reports gone for a claim this user does not have', async () => {
        const result = await probe(setup(undefined));
        expect(result.code).to.equal(403);
        expect(result.body).to.include({ ready: false, state: 'gone' });
    });

    it('tells a booting claim from a stopped one and keeps `ready` for older clients', async () => {
        const booting = await probe(setup(record(Date.now())));
        expect(booting.body).to.include({ ready: false, state: 'booting' });

        const stopped = await probe(setup(record(Date.now() - 60 * 60_000)));
        expect(stopped.body).to.include({ ready: false, state: 'stopped' });

        const live = setup(record(Date.now() - 60 * 60_000));
        live.listening = true;
        expect((await probe(live)).body).to.include({ ready: true, state: 'ready' });
    });
});
