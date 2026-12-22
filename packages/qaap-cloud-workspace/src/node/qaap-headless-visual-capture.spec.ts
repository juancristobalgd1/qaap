// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { chromium } from 'playwright-core';
import { normalizeQaapPreviewConversationId, resolveQaapPreviewIdentity } from '@theia/qaap-shared-core/lib/common/qaap-preview-identity';
import { QaapDevPreviewEndpoint } from '@theia/qaap-shared-core/lib/node/qaap-dev-preview-endpoint';
import { QaapDevPreviewPortRegistry, type QaapDevPreviewRecord } from '@theia/qaap-shared-core/lib/node/qaap-dev-preview-port-registry';
import {
    QaapHeadlessVisualCaptureService,
    applyQaapHeadlessRuntimeDiagnostics,
    type QaapHeadlessCaptureAppTarget,
    inspectQaapHeadlessPage,
    isQaapHeadlessNavigationTimeout,
    qaapHeadlessNavigationCommitted,
    isQaapBrowserImplicitResourceUrl,
    isQaapHeadlessMutatingRequestMethod,
    listQaapPreviewFilesChangedSince,
    qaapLivePreviewRunsStaleServerCode,
    resolveQaapCaptureTurnStartedAt,
    qaapHeadlessPublicPreviewLeaseMs,
    prepareHeadlessChromiumLaunchEnv,
    resolveHeadlessCaptureAppTarget,
    resolveHeadlessChromiumExecutable,
    resolveQaapHeadlessCaptureFailureMessage,
    resolveQaapStaticPreviewFile,
} from './qaap-headless-visual-capture';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';

describe('resolveQaapStaticPreviewFile', () => {
    let root: string;
    let sibling: string;

    beforeEach(() => {
        const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-static-preview-'));
        root = path.join(parent, 'app');
        sibling = path.join(parent, 'app-private');
        fs.mkdirSync(root);
        fs.mkdirSync(sibling);
        fs.writeFileSync(path.join(root, 'index.html'), '<h1>App</h1>');
        fs.writeFileSync(path.join(root, 'asset.js'), 'console.log("safe")');
        fs.writeFileSync(path.join(sibling, 'secret.txt'), 'secret');
    });

    afterEach(() => {
        fs.rmSync(path.dirname(root), { recursive: true, force: true });
    });

    it('serves contained files and preserves the SPA fallback', async () => {
        expect(await resolveQaapStaticPreviewFile(root, '/asset.js')).to.equal(await fs.promises.realpath(path.join(root, 'asset.js')));
        expect(await resolveQaapStaticPreviewFile(root, '/dashboard?tab=active')).to.equal(await fs.promises.realpath(path.join(root, 'index.html')));
    });

    it('rejects plain, encoded, prefix-sibling, and malformed traversal paths', async () => {
        expect(await resolveQaapStaticPreviewFile(root, '/../app-private/secret.txt')).to.equal(undefined);
        expect(await resolveQaapStaticPreviewFile(root, '/%2e%2e/app-private/secret.txt')).to.equal(undefined);
        expect(await resolveQaapStaticPreviewFile(root, '/../app-private')).to.equal(undefined);
        expect(await resolveQaapStaticPreviewFile(root, '/%E0%A4%A')).to.equal(undefined);
    });

    it('rejects a symlink that resolves outside the preview root', async function (): Promise<void> {
        try {
            fs.symlinkSync(path.join(sibling, 'secret.txt'), path.join(root, 'linked-secret.txt'));
        } catch {
            this.skip();
            return;
        }
        expect(await resolveQaapStaticPreviewFile(root, '/linked-secret.txt')).to.equal(undefined);
    });
});

describe('qaapHeadlessPublicPreviewLeaseMs', () => {
    it('defaults and clamps preview leases to a bounded duration', () => {
        expect(qaapHeadlessPublicPreviewLeaseMs(undefined)).to.equal(15 * 60_000);
        expect(qaapHeadlessPublicPreviewLeaseMs('1')).to.equal(60_000);
        expect(qaapHeadlessPublicPreviewLeaseMs(String(48 * 60 * 60_000))).to.equal(24 * 60 * 60_000);
    });
});

describe('prepareHeadlessChromiumLaunchEnv', () => {
    it('creates writable HOME, XDG_CONFIG_HOME, and XDG_CACHE_HOME directories and cleans them up', async () => {
        const launchEnv = await prepareHeadlessChromiumLaunchEnv({ PATH: '/usr/bin', HOME: '/home/theia' });
        try {
            expect(launchEnv.env.PATH).to.equal('/usr/bin');
            expect(launchEnv.env.HOME).not.to.equal('/home/theia');
            expect(fs.existsSync(launchEnv.env.HOME)).to.equal(true);
            expect(fs.existsSync(launchEnv.env.XDG_CONFIG_HOME)).to.equal(true);
            expect(fs.existsSync(launchEnv.env.XDG_CACHE_HOME)).to.equal(true);
        } finally {
            await launchEnv.cleanup();
        }
        expect(fs.existsSync(launchEnv.env.HOME)).to.equal(false);
    });
});

describe('QaapHeadlessVisualCaptureService failure presentation', () => {
    it('settles failed Chromium launches with a clean message and keeps argv out of the transcript', async () => {
        const conversation = {
            id: 'conversation-1',
            status: 'idle',
            messages: [{ id: 'agent-1', role: 'agent', content: 'Done. [QAAP capture: /]' }],
        } as unknown as QaapAgentConversation;
        let failureMessage = '';
        const service = Object.create(QaapHeadlessVisualCaptureService.prototype) as QaapHeadlessVisualCaptureService;
        Object.assign(service, {
            store: {
                get: () => conversation,
                recordVisualVerificationFailure: async (_conversationId: string, message: string) => {
                    failureMessage = message;
                    return undefined;
                },
            },
        });
        const recordFailure = (service as unknown as {
            recordHeadlessCaptureFailure(conversationId: string, error: unknown): Promise<void>;
        }).recordHeadlessCaptureFailure.bind(service);
        const launchError = new Error('browserType.launch: Failed to launch chromium with args: --no-sandbox --disable-gpu');

        await recordFailure(conversation.id, launchError);

        expect(failureMessage).to.equal(resolveQaapHeadlessCaptureFailureMessage(launchError));
        expect(failureMessage).to.equal('Vista previa no disponible');
        expect(failureMessage).not.to.contain('--no-sandbox');
    });
});

describe('QaapHeadlessVisualCaptureService handoff lease', () => {
    it('captures nothing for a conversation whose lease is held by the other side (no browser, no evidence written)', async () => {
        // Local side (no tenant, no hosted environment): a conversation that moved to the cloud is not ours to capture.
        const conversation = {
            id: 'conversation-1',
            ownerLogin: 'octo',
            status: 'idle',
            handoff: { state: 'cloud', epoch: 2 },
            messages: [{ id: 'agent-1', role: 'agent', content: 'Done. [QAAP capture: /]' }],
        } as unknown as QaapAgentConversation;
        const writes: string[] = [];
        const service = Object.create(QaapHeadlessVisualCaptureService.prototype) as QaapHeadlessVisualCaptureService;
        Object.assign(service, {
            store: {
                get: () => conversation,
                recordVisualVerificationFailure: async (conversationId: string) => {
                    writes.push(conversationId);
                    return undefined;
                },
            },
        });
        await (service as unknown as { captureConversation(conversationId: string): Promise<void> }).captureConversation(conversation.id);
        expect(writes).to.deep.equal([]);
    });
});

describe('QaapHeadlessVisualCaptureService preview port reservation', () => {
    const owner = 'alice';
    let mainRoot: string;
    let worktreeRoot: string;
    let registry: QaapDevPreviewPortRegistry;
    /** Ports that answer HTTP (sibling dev servers plus whatever the fake supervisor started). */
    let listening: Set<number>;
    let started: number[];

    interface CaptureHarness {
        reserveScriptPreview(conv: QaapAgentConversation, app: QaapHeadlessCaptureAppTarget, options?: { skipLivePreview?: boolean }): Promise<{ record: QaapDevPreviewRecord; registeredByCapture: boolean } | undefined>;
        ensureScriptServer(app: QaapHeadlessCaptureAppTarget, preview: unknown): Promise<{ ok: boolean; port?: number }>;
    }

    beforeEach(() => {
        mainRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-capture-main-')));
        worktreeRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-capture-worktree-')));
        registry = new QaapDevPreviewPortRegistry();
        listening = new Set();
        started = [];
    });

    afterEach(() => {
        fs.rmSync(mainRoot, { recursive: true, force: true });
        fs.rmSync(worktreeRoot, { recursive: true, force: true });
    });

    const makeService = (): CaptureHarness => {
        const endpoint = new QaapDevPreviewEndpoint();
        Object.assign(endpoint, {
            portRegistry: registry,
            probeLocalDevServer: async (port: number) => listening.has(port),
            isPortBindable: async (port: number) => !listening.has(port),
        });
        const service = Object.create(QaapHeadlessVisualCaptureService.prototype) as QaapHeadlessVisualCaptureService;
        Object.assign(service, {
            previewRegistry: registry,
            previewEndpoint: endpoint,
            supervisor: {
                start: async (_cwd: string, port: number) => {
                    started.push(port);
                    listening.add(port);
                    return 'running';
                },
                stop: () => false,
                describe: () => undefined,
            },
            probePort: async (port: number) => listening.has(port),
        });
        return service as unknown as CaptureHarness;
    };

    const conversation = (id: string, cwd: string): QaapAgentConversation =>
        ({ id, cwd, ownerLogin: owner } as unknown as QaapAgentConversation);
    const viteApp = (root: string): QaapHeadlessCaptureAppTarget => ({ root, kind: 'script', expectedPort: 5173 });

    const registerSibling = (conversationId: string, root: string, port: number): QaapDevPreviewRecord => {
        const record = registry.register({
            ...resolveQaapPreviewIdentity({
                userId: owner,
                workspaceId: root,
                projectId: root,
                conversationId,
                processId: `process-${conversationId}`,
            }),
            ownerLogin: owner,
            root,
            port,
        })!;
        listening.add(port);
        return record;
    };

    it('allocates its own port instead of capturing a sibling thread on the framework port', async () => {
        registerSibling('thread-a', mainRoot, 5173);
        const service = makeService();

        const preview = await service.reserveScriptPreview(conversation('thread-b', worktreeRoot), viteApp(worktreeRoot));
        const ready = await service.ensureScriptServer(viteApp(worktreeRoot), preview);

        expect(preview?.registeredByCapture).to.equal(true);
        expect(preview?.record.port).to.equal(5174);
        expect(preview?.record.root).to.equal(worktreeRoot);
        expect(normalizeQaapPreviewConversationId(preview?.record.conversationId)).to.equal('thread-b');
        expect(started).to.deep.equal([5174]);
        expect(ready).to.deep.include({ ok: true, port: 5174 });
    });

    it('reuses the live preview of the same conversation and root without starting a server', async () => {
        const own = registerSibling('thread-b', worktreeRoot, 5180);
        const service = makeService();

        const preview = await service.reserveScriptPreview(conversation('thread-b', worktreeRoot), viteApp(worktreeRoot));
        const ready = await service.ensureScriptServer(viteApp(worktreeRoot), preview);

        expect(preview?.registeredByCapture).to.equal(false);
        expect(preview?.record.previewId).to.equal(own.previewId);
        expect(ready).to.deep.include({ ok: true, port: 5180 });
        expect(started).to.deep.equal([]);
    });

    it('starts its own server instead of reusing a live preview that runs pre-turn server code', async () => {
        registerSibling('thread-b', worktreeRoot, 5180);
        const service = makeService();

        const preview = await service.reserveScriptPreview(
            conversation('thread-b', worktreeRoot),
            viteApp(worktreeRoot),
            { skipLivePreview: true },
        );
        const ready = await service.ensureScriptServer(viteApp(worktreeRoot), preview);

        expect(preview?.registeredByCapture).to.equal(true);
        expect(preview?.record.port).to.not.equal(5180);
        expect(started).to.have.length(1);
        expect(ready).to.deep.include({ ok: true });
    });

    it('reuses a sibling conversation preview of the same root but never a port of another root', async () => {
        registerSibling('thread-a', worktreeRoot, 5173); // same root: the project's shared dev server
        registerSibling('thread-b', mainRoot, 5174); // another root: never captured
        listening.add(5175); // unregistered listener: ownership is never inferred from liveness
        const service = makeService();

        const preview = await service.reserveScriptPreview(conversation('thread-c', worktreeRoot), viteApp(worktreeRoot));
        const ready = await service.ensureScriptServer(viteApp(worktreeRoot), preview);

        expect(preview?.registeredByCapture).to.equal(false);
        expect(preview?.record.port).to.equal(5173);
        expect(started).to.deep.equal([]);
        expect(ready).to.deep.include({ ok: true, port: 5173 });
    });
});

describe('resolveHeadlessCaptureAppTarget', () => {
    let root: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-headless-target-'));
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    const writeJson = (file: string, value: unknown): void => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(value));
    };

    it('picks the root project and infers the Vite port', () => {
        writeJson(path.join(root, 'package.json'), {
            scripts: { dev: 'vite' },
            devDependencies: { vite: '^5.0.0' },
        });
        const target = resolveHeadlessCaptureAppTarget(root);
        expect(target).to.deep.equal({ root, kind: 'script', expectedPort: 5173 });
    });

    it('uses the same explicit argv preview plan for a non-JavaScript app', () => {
        const app = path.join(root, 'services', 'docs');
        fs.mkdirSync(app, { recursive: true });
        writeJson(path.join(root, '.qaap', 'preview.json'), {
            version: 1,
            runtime: 'python',
            cwd: 'services/docs',
            command: 'python3',
            args: ['-m', 'http.server', '{{PORT}}'],
            port: 8000,
        });
        const target = resolveHeadlessCaptureAppTarget(root);
        expect(target?.root).to.equal(app);
        expect(target?.expectedPort).to.equal(8000);
        expect(target?.launch?.command).to.equal('python3');
        expect(target?.launch?.args).to.deep.equal(['-m', 'http.server', '{{PORT}}']);
    });

    it('finds a static site in web/ when package.json has no dev script, like Run app does', () => {
        // The DOMINIQ shape: build/test scripts only, the page under web/.
        writeJson(path.join(root, 'package.json'), { scripts: { build: 'tsc', test: 'node --test' } });
        fs.mkdirSync(path.join(root, 'web'), { recursive: true });
        fs.writeFileSync(path.join(root, 'web', 'index.html'), '<!doctype html><title>x</title>');
        const target = resolveHeadlessCaptureAppTarget(root);
        expect(target).to.deep.equal({ root: path.join(root, 'web'), kind: 'static', expectedPort: 0 });
    });

    it('still prefers a root index.html, and finds one in any first-level folder as a last resort', () => {
        fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html>');
        expect(resolveHeadlessCaptureAppTarget(root)?.root).to.equal(root);
        fs.rmSync(path.join(root, 'index.html'));
        fs.mkdirSync(path.join(root, 'game'), { recursive: true });
        fs.writeFileSync(path.join(root, 'game', 'index.html'), '<!doctype html>');
        expect(resolveHeadlessCaptureAppTarget(root)?.root).to.equal(path.join(root, 'game'));
    });

    it('keeps a native runtime ahead of HTML in child folders (Flask templates/ is not a static site)', () => {
        fs.writeFileSync(path.join(root, 'app.py'), 'from flask import Flask\napp = Flask(__name__)\n');
        fs.writeFileSync(path.join(root, 'requirements.txt'), 'flask\n');
        for (const dir of ['templates', 'static']) {
            fs.mkdirSync(path.join(root, dir), { recursive: true });
            fs.writeFileSync(path.join(root, dir, 'index.html'), '<!doctype html>{{ title }}');
        }
        const target = resolveHeadlessCaptureAppTarget(root);
        expect(target?.root).to.equal(root);
        expect(target?.kind).to.not.equal('static');
    });

    it('auto-detects Django without package.json', () => {
        fs.writeFileSync(path.join(root, 'manage.py'), '#!/usr/bin/env python3');
        const target = resolveHeadlessCaptureAppTarget(root);
        expect(target?.root).to.equal(root);
        expect(target?.expectedPort).to.equal(8000);
        expect(target?.launch?.args).to.deep.equal(['manage.py', 'runserver', '0.0.0.0:{{PORT}}']);
    });

    it('rejects an explicit preview cwd that escapes the workspace', () => {
        writeJson(path.join(root, '.qaap', 'preview.json'), {
            version: 1,
            runtime: 'custom',
            cwd: '..',
            command: 'python3',
            args: ['-m', 'http.server', '{{PORT}}'],
            port: 8000,
        });
        expect(resolveHeadlessCaptureAppTarget(root)).to.equal(undefined);
    });

    it('parses a port pinned in the dev script itself (static wrapper scripts)', () => {
        writeJson(path.join(root, 'package.json'), {
            scripts: { dev: 'http-server -p 8080 .' },
        });
        expect(resolveHeadlessCaptureAppTarget(root)?.expectedPort).to.equal(8080);
        writeJson(path.join(root, 'package.json'), {
            scripts: { dev: 'python3 -m http.server 5173' },
        });
        expect(resolveHeadlessCaptureAppTarget(root)?.expectedPort).to.equal(5173);
    });

    it('honors an explicit vite.config server.port', () => {
        writeJson(path.join(root, 'package.json'), {
            scripts: { dev: 'vite' },
            devDependencies: { vite: '^5.0.0' },
        });
        fs.writeFileSync(path.join(root, 'vite.config.ts'), 'export default { server: { port: 4444 } };');
        expect(resolveHeadlessCaptureAppTarget(root)?.expectedPort).to.equal(4444);
    });

    it('finds a runnable child project two levels down (artifacts/<app> layout)', () => {
        const app = path.join(root, 'artifacts', 'studio');
        writeJson(path.join(app, 'package.json'), {
            scripts: { dev: 'vite --config vite.config.ts' },
            dependencies: { vite: '^5.0.0' },
        });
        const target = resolveHeadlessCaptureAppTarget(root);
        expect(target?.root).to.equal(app);
        expect(target?.kind).to.equal('script');
    });

    it('falls back to a static index.html workspace', () => {
        fs.writeFileSync(path.join(root, 'index.html'), '<!DOCTYPE html><h1>Hi</h1>');
        expect(resolveHeadlessCaptureAppTarget(root)).to.deep.equal({ root, kind: 'static', expectedPort: 0 });
    });

    it('returns undefined for a workspace with nothing runnable', () => {
        fs.writeFileSync(path.join(root, 'README.md'), 'just docs');
        expect(resolveHeadlessCaptureAppTarget(root)).to.equal(undefined);
    });

    it('ignores package.json files without dev/start scripts', () => {
        writeJson(path.join(root, 'package.json'), { scripts: { test: 'mocha' } });
        fs.writeFileSync(path.join(root, 'index.html'), '<!DOCTYPE html><h1>Hi</h1>');
        expect(resolveHeadlessCaptureAppTarget(root)?.kind).to.equal('static');
    });
});

describe('inspectQaapHeadlessPage', () => {
    it('fails HTTP-200 fixtures that throw during render or remain blank', async function (): Promise<void> {
        const executablePath = resolveHeadlessChromiumExecutable();
        if (!executablePath) {
            this.skip();
            return;
        }
        const server = http.createServer((request, response) => {
            if (request.url === '/broken.js') {
                response.writeHead(503, { 'Content-Type': 'text/javascript' });
                response.end('/* fixture outage */');
                return;
            }
            response.writeHead(200, { 'Content-Type': 'text/html' });
            if (request.url === '/exception') {
                response.end('<!doctype html><h1>Fixture application</h1><p>This response is HTTP 200.</p>'
                    + '<script>Promise.reject(new Error("fixture rejected"));throw new Error("fixture boom")</script>');
                return;
            }
            if (request.url === '/network') {
                response.end('<!doctype html><h1>Fixture application</h1><p>This response is HTTP 200.</p>'
                    + '<script src="/broken.js"></script>'
                    + '<script>fetch("http://127.0.0.1:1/unreachable").catch(function(){})</script>');
                return;
            }
            response.end('<!doctype html><html><body><div id="root"></div></body></html>');
        });
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        const address = server.address();
        expect(address && typeof address === 'object').to.equal(true);
        const port = address && typeof address === 'object' ? address.port : 0;
        const browser = await chromium.launch({
            executablePath,
            headless: true,
            args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
        });
        try {
            const page = await browser.newPage();
            const exception = await inspectQaapHeadlessPage(page, `http://127.0.0.1:${port}/exception`, 50);
            expect(exception.status).to.equal('failed');
            expect(exception.readiness).to.equal('failed');
            expect(exception.issues.some(issue => issue.includes('fixture boom'))).to.equal(true);
            expect(exception.issues.some(issue => issue.includes('fixture rejected'))).to.equal(true);

            const network = await inspectQaapHeadlessPage(page, `http://127.0.0.1:${port}/network`, 50);
            expect(network.status).to.equal('failed');
            expect(network.issues.some(issue => issue.includes('http: 503'))).to.equal(true);
            expect(network.issues.some(issue => issue.includes('requestfailed'))).to.equal(true);

            const blank = await inspectQaapHeadlessPage(page, `http://127.0.0.1:${port}/blank`, 50);
            expect(blank.status).to.equal('failed');
            expect(blank.readiness).to.equal('failed');
            expect(blank.issues.some(issue => issue.includes('appears empty'))).to.equal(true);
        } finally {
            await browser.close();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    // Three sequential Chromium navigations can each use the production page-load
    // budget. Keep the test deadline above that aggregate budget on busy CI runners.
    }).timeout(120_000);

    it('calls minimal pages empty only when nothing visible is rendered', async function (): Promise<void> {
        const executablePath = resolveHeadlessChromiumExecutable();
        if (!executablePath) {
            this.skip();
            return;
        }
        const pages: Record<string, string> = {
            '/hola': '<!doctype html><html><body><h1>Hola</h1></body></html>',
            '/canvas': '<!doctype html><html><body><canvas width="100" height="50"></canvas></body></html>',
            '/hidden-image': '<!doctype html><html><body>   <img src="/missing.png" alt="" style="display:none">   </body></html>',
            '/transparent': '<!doctype html><html><body style="opacity:0"><h1>Hola</h1></body></html>',
        };
        const server = http.createServer((request, response) => {
            response.writeHead(200, { 'Content-Type': 'text/html' });
            response.end(pages[request.url ?? ''] ?? '<!doctype html><html><body></body></html>');
        });
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        const address = server.address();
        const port = address && typeof address === 'object' ? address.port : 0;
        const browser = await chromium.launch({
            executablePath,
            headless: true,
            args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
        });
        try {
            const page = await browser.newPage();
            for (const route of ['/hola', '/canvas']) {
                const result = await inspectQaapHeadlessPage(page, `http://127.0.0.1:${port}${route}`, 50);
                expect(result.issues.some(issue => issue.includes('appears empty')), route).to.equal(false);
            }
            const hidden = await inspectQaapHeadlessPage(page, `http://127.0.0.1:${port}/hidden-image`, 50);
            expect(hidden.status).to.equal('failed');
            expect(hidden.issues.some(issue => issue.includes('appears empty'))).to.equal(true);
            const transparent = await inspectQaapHeadlessPage(page, `http://127.0.0.1:${port}/transparent`, 50);
            expect(transparent.status).to.equal('failed');
            expect(transparent.issues.some(issue => issue.includes('appears empty'))).to.equal(true);
        } finally {
            await browser.close();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    }).timeout(120_000);

    it('turns request/runtime diagnostics into a failed non-ready result', () => {
        const result = applyQaapHeadlessRuntimeDiagnostics({
            status: 'passed',
            readiness: 'render_ready',
            summary: 'DOM passed.',
            issues: [],
        }, ['http: 503 http://localhost/api', 'requestfailed: net::ERR_FAILED']);
        expect(result.status).to.equal('failed');
        expect(result.readiness).to.equal('failed');
        expect(result.issues).to.have.length(2);
    });
});

describe('inspectQaapHeadlessPage browser-implicit resources and read-only capture', () => {
    it('classifies only browser-requested resources as implicit', () => {
        for (const url of [
            'http://127.0.0.1:3000/favicon.ico',
            'http://127.0.0.1:3000/favicon.ico?v=2',
            'http://127.0.0.1:3000/apple-touch-icon.png',
            'http://127.0.0.1:3000/apple-touch-icon-precomposed.png',
            'http://127.0.0.1:3000/apple-touch-icon-180x180.png',
            'http://127.0.0.1:3000/robots.txt',
            'http://127.0.0.1:3000/assets/app.js.map',
        ]) {
            expect(isQaapBrowserImplicitResourceUrl(url), url).to.equal(true);
        }
        for (const url of [
            'http://127.0.0.1:3000/app.js',
            'http://127.0.0.1:3000/api/todos',
            'http://127.0.0.1:3000/static/favicon.ico.js',
            'http://127.0.0.1:3000/missing.css',
            undefined,
        ]) {
            expect(isQaapBrowserImplicitResourceUrl(url), String(url)).to.equal(false);
        }
        expect(isQaapHeadlessMutatingRequestMethod('GET')).to.equal(false);
        expect(isQaapHeadlessMutatingRequestMethod('head')).to.equal(false);
        for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
            expect(isQaapHeadlessMutatingRequestMethod(method), method).to.equal(true);
        }
    });

    it('passes a working app whose favicon 404s, still fails app 404s, and never sends mutating requests', async function (): Promise<void> {
        const executablePath = resolveHeadlessChromiumExecutable();
        if (!executablePath) {
            this.skip();
            return;
        }
        const received: string[] = [];
        const server = http.createServer((request, response) => {
            received.push(`${request.method} ${request.url}`);
            if (request.url === '/' || request.url === '/broken') {
                response.writeHead(200, { 'Content-Type': 'text/html' });
                const extra = request.url === '/broken' ? '<link rel="stylesheet" href="/missing.css">' : '';
                response.end('<!doctype html><html><head><link rel="icon" href="/favicon.ico">'
                    + '<link rel="apple-touch-icon" href="/apple-touch-icon.png">' + extra + '</head>'
                    + '<body><h1>Tareas</h1><p>A small working to-do list fixture.</p>'
                    // Headless Chromium skips tab/home-screen icons, so request them the way a browser would.
                    + '<script>fetch("/apple-touch-icon.png");fetch("/robots.txt");fetch("/app.js.map");</script>'
                    + '<script>fetch("/api/todos", { method: "POST", body: JSON.stringify({ text: "probe" }) }).catch(function () {});</script>'
                    + '</body></html>');
                return;
            }
            response.writeHead(404).end();
        });
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        const address = server.address();
        const port = address && typeof address === 'object' ? address.port : 0;
        const browser = await chromium.launch({
            executablePath,
            headless: true,
            args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
        });
        try {
            const page = await browser.newPage();
            const working = await inspectQaapHeadlessPage(page, `http://127.0.0.1:${port}/`, 200);
            expect(working.issues.filter(issue => /console\.error|requestfailed|http:/.test(issue))).to.deep.equal([]);
            expect(working.readiness, working.issues.join(' / ')).to.equal('render_ready');
            expect(received.filter(line => !line.startsWith('GET '))).to.deep.equal([]);

            // The fixture really served the 404 that used to turn verification red.
            expect(received).to.include.members(['GET /apple-touch-icon.png', 'GET /robots.txt', 'GET /app.js.map']);

            const broken = await inspectQaapHeadlessPage(page, `http://127.0.0.1:${port}/broken`, 200);
            expect(broken.status).to.equal('failed');
            expect(broken.issues.some(issue => issue.includes('missing.css'))).to.equal(true);
            expect(broken.issues.some(issue => /apple-touch-icon|robots\.txt|\.map\b/.test(issue))).to.equal(false);
        } finally {
            await browser.close();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    }).timeout(120_000);
});

describe('stale live preview detection', () => {
    let root: string;
    const write = (relative: string, content: string, mtimeMs: number): void => {
        const file = path.join(root, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
        fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
    };

    beforeEach(() => {
        root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-stale-preview-')));
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    const old = Date.parse('2026-11-18T14:00:00Z');
    const turnStart = Date.parse('2026-11-18T14:08:30Z');
    const edited = Date.parse('2026-11-18T14:08:43Z');

    it('lists files changed since the turn start, skipping dependencies and VCS', async () => {
        write('package.json', '{"scripts":{"start":"node server.js"}}', old);
        write('server.js', 'old', edited);
        write('public/index.html', '<h1>x</h1>', edited);
        write('node_modules/dep/index.js', '', edited);
        write('.git/HEAD', '', edited);
        expect((await listQaapPreviewFilesChangedSince(root, turnStart)).sort()).to.deep.equal(['public/index.html', 'server.js']);
    });

    it('flags the reused server as stale when the turn edited server code (the favicon 204 fix)', async () => {
        write('package.json', '{"scripts":{"start":"node server.js"}}', old);
        write('server.js', 'if (pathname === "/favicon.ico") {}', edited);
        expect(await qaapLivePreviewRunsStaleServerCode({ root }, turnStart)).to.equal(true);
    });

    it('keeps reusing the live server for frontend-only edits, watchers and HMR servers', async () => {
        write('package.json', '{"scripts":{"start":"node server.js"}}', old);
        write('public/index.html', '<h1>x</h1>', edited);
        expect(await qaapLivePreviewRunsStaleServerCode({ root }, turnStart)).to.equal(false);

        write('package.json', '{"scripts":{"dev":"vite"}}', old);
        write('src/main.ts', 'export {}', edited);
        expect(await qaapLivePreviewRunsStaleServerCode({ root }, turnStart)).to.equal(false);

        write('package.json', '{"scripts":{"start":"nodemon server.js"}}', old);
        write('server.js', 'changed', edited);
        expect(await qaapLivePreviewRunsStaleServerCode({ root }, turnStart)).to.equal(false);
        expect(await qaapLivePreviewRunsStaleServerCode({ root }, undefined)).to.equal(false);
    });

    it('dates the turn from the user message that started it', () => {
        const conv = {
            messages: [
                { id: 'u1', role: 'user', createdAt: 10 },
                { id: 'a1', role: 'agent', createdAt: 20 },
                { id: 'u2', role: 'user', createdAt: 30 },
                { id: 'a2', role: 'agent', createdAt: 40 },
            ],
        } as unknown as QaapAgentConversation;
        expect(resolveQaapCaptureTurnStartedAt(conv, 'a2')).to.equal(30);
        expect(resolveQaapCaptureTurnStartedAt(conv, 'a1')).to.equal(10);
        expect(resolveQaapCaptureTurnStartedAt(conv, 'missing')).to.equal(undefined);
    });
});

describe('inspectQaapHeadlessPage when the load event is slow', () => {

    /** A Playwright-shaped page whose `goto` fails the way `navigate` asks, then renders `result`. */
    function fakePage(
        gotoError: Error | undefined,
        result: { status: string; readiness?: string; summary: string; issues: string[] },
        urls: { before?: string; after?: string } = { before: 'about:blank', after: 'http://127.0.0.1:1/' },
    ): unknown {
        let evaluations = 0;
        let current = urls.before ?? 'about:blank';
        return {
            url: () => current,
            on: () => undefined,
            off: () => undefined,
            route: async () => undefined,
            unroute: async () => undefined,
            addInitScript: async () => undefined,
            goto: async () => {
                if (urls.after !== undefined) {
                    current = urls.after;
                }
                if (gotoError) {
                    throw gotoError;
                }
            },
            waitForLoadState: async () => undefined,
            waitForTimeout: async () => undefined,
            evaluate: async () => (evaluations++ === 0 ? result : []),
        };
    }

    const timeout = (): Error => Object.assign(new Error('page.goto: Timeout 30000ms exceeded.'), { name: 'TimeoutError' });
    const clean = { status: 'passed', readiness: 'render_ready', summary: 'Rendered.', issues: [] };

    it('recognizes Playwright navigation timeouts only', () => {
        expect(isQaapHeadlessNavigationTimeout(timeout())).to.equal(true);
        expect(isQaapHeadlessNavigationTimeout(new Error('net::ERR_CONNECTION_REFUSED'))).to.equal(false);
        expect(isQaapHeadlessNavigationTimeout(undefined)).to.equal(false);
    });

    it('inspects what rendered instead of failing, and only drops a clean page to a warning', async () => {
        const result = await inspectQaapHeadlessPage(fakePage(timeout(), clean), 'http://127.0.0.1:1/', 0);
        expect(result.status).to.equal('warning');
        expect(result.readiness).to.equal(undefined);
        expect(result.issues.join(' ')).to.contain('did not finish loading');
    });

    it('still fails the step when the navigation never reached the server', async () => {
        let thrown: unknown;
        try {
            await inspectQaapHeadlessPage(fakePage(new Error('net::ERR_CONNECTION_REFUSED'), clean), 'http://127.0.0.1:1/', 0);
        } catch (error) {
            thrown = error;
        }
        expect(String(thrown)).to.contain('ERR_CONNECTION_REFUSED');
    });

    it('skips a timed-out route whose navigation never committed, instead of capturing the previous page', async () => {
        const previous = 'http://127.0.0.1:1/';
        let thrown: unknown;
        try {
            await inspectQaapHeadlessPage(fakePage(timeout(), clean, { before: previous, after: previous }), 'http://127.0.0.1:1/settings', 0);
        } catch (error) {
            thrown = error;
        }
        expect(String(thrown)).to.contain('Timeout');
        expect(qaapHeadlessNavigationCommitted('about:blank', 'about:blank')).to.equal(false);
        expect(qaapHeadlessNavigationCommitted('http://127.0.0.1:1/', 'http://127.0.0.1:1/settings')).to.equal(true);
    });

    it('keeps a fast clean page passed', async () => {
        const result = await inspectQaapHeadlessPage(fakePage(undefined, clean), 'http://127.0.0.1:1/', 0);
        expect(result.status).to.equal('passed');
    });
});
