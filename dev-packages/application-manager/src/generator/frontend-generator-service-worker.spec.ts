// *****************************************************************************
// Copyright (C) 2026 Qaap and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as vm from 'vm';
import { FrontendGenerator } from './frontend-generator';

class TestFrontendGenerator extends FrontendGenerator {
    serviceWorkerScript(): string {
        return this.compileServiceWorker();
    }
    registrationScript(): string {
        return this.compileServiceWorkerRegistration();
    }
}

/** Port stand-in for `MessageChannel`: `port2` is the worker side, a message posted to it reaches `port1.onmessage`. */
class FakeMessageChannel {
    readonly port1: { onmessage: ((event: { data: unknown }) => void) | undefined } = { onmessage: undefined };
    readonly port2: { postMessage: (data: unknown) => void };
    constructor() {
        const port1 = this.port1;
        this.port2 = { postMessage: (data: unknown) => port1.onmessage?.({ data }) };
    }
}

interface RegistrationPage {
    reloads: number;
    /** Makes the page's controller a worker and fires `controllerchange`. */
    controllerChange(): void;
    /** Worker-side ports of the `GET_VERSION` questions the page has asked, oldest first. */
    questions: Array<{ postMessage(data: unknown): void }>;
    /** Runs every timer the page scheduled and has not run yet (the no-answer timeout). */
    runTimers(): void;
}

interface RegistrationOptions {
    /** Whether the page is controlled by a worker before the first `controllerchange`. */
    controlled?: boolean;
    /** Whether the browser provides `MessageChannel`. */
    messageChannel?: boolean;
    /** Generator mode. Production by default. */
    mode?: 'production' | 'development';
    /** `BUILD_VERSION` env value used when generating the script. Defaults to `'build-a'`; pass `''` for unset. */
    buildVersion?: string;
    /** Query string on `window.location.search`. */
    search?: string;
    /** Whether `navigator.serviceWorker.controller` is present when `controllerchange` fires. */
    controllerOnChange?: boolean;
    /** Whether `controller.postMessage` throws when called. */
    postMessageThrows?: boolean;
}

function createGenerator(mode: 'production' | 'development' = 'production'): TestFrontendGenerator {
    const generator = Object.create(TestFrontendGenerator.prototype) as TestFrontendGenerator;
    const self = generator as unknown as { pck: unknown; options: unknown };
    self.pck = { pck: { version: '1.0.0' }, props: { frontend: { config: { applicationName: 'Qaap' } } } };
    self.options = { mode };
    return generator;
}

function loadRegistrationScript(options: RegistrationOptions = {}): RegistrationPage {
    const buildVersion = options.buildVersion === undefined ? 'build-a' : (options.buildVersion || undefined);
    let html = '';
    withBuildEnv({ BUILD_VERSION: buildVersion }, () => {
        const generator = createGenerator(options.mode);
        html = generator.registrationScript();
    });
    const js = html.replace(/^\s*<script[^>]*>/, '').replace(/<\/script>\s*$/, '');
    const listeners: Array<() => void> = [];
    const questions: Array<{ postMessage(data: unknown): void }> = [];
    const timers: Array<() => void> = [];
    const worker = {
        postMessage: (data: { type?: string }, ports?: Array<{ postMessage(data: unknown): void }>) => {
            if (options.postMessageThrows) {
                throw new Error('postMessage failed');
            }
            if (data.type === 'GET_VERSION' && ports) {
                questions.push(ports[0]);
            }
        }
    };
    const serviceWorker: { controller: object | undefined; register: () => Promise<unknown>; addEventListener: (type: string, listener: () => void) => void } = {
        controller: options.controlled === false ? undefined : {},
        register: () => new Promise(() => { /* registration stays pending */ }),
        addEventListener: (type: string, listener: () => void) => {
            if (type === 'controllerchange') {
                listeners.push(listener);
            }
        }
    };
    const page: RegistrationPage = {
        reloads: 0,
        questions,
        controllerChange: () => {
            serviceWorker.controller = options.controllerOnChange === false ? undefined : worker;
            listeners.forEach(listener => listener());
        },
        runTimers: () => {
            timers.splice(0).forEach(run => run());
        }
    };
    const context: Record<string, unknown> = {
        navigator: { serviceWorker },
        document: { readyState: 'complete', addEventListener: () => { } },
        window: { location: { search: options.search ?? '' } },
        location: { reload: () => { page.reloads++; } },
        setInterval: () => 0,
        setTimeout: (run: () => void) => { timers.push(run); return 0; }
    };
    if (options.messageChannel !== false) {
        context.MessageChannel = FakeMessageChannel;
    }
    vm.runInNewContext(js, context);
    return page;
}

/** Runs `run` with the build-id environment variables removed or set, then restores them. */
function withBuildEnv(env: { BUILD_VERSION?: string; VERCEL_GIT_COMMIT_SHA?: string }, run: () => void): void {
    const saved = { BUILD_VERSION: process.env.BUILD_VERSION, VERCEL_GIT_COMMIT_SHA: process.env.VERCEL_GIT_COMMIT_SHA };
    try {
        for (const key of ['BUILD_VERSION', 'VERCEL_GIT_COMMIT_SHA'] as const) {
            if (env[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = env[key];
            }
        }
        run();
    } finally {
        for (const key of ['BUILD_VERSION', 'VERCEL_GIT_COMMIT_SHA'] as const) {
            if (saved[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = saved[key];
            }
        }
    }
}

describe('FrontendGenerator service worker registration', () => {

    it('hands the active worker the same-origin code the page loaded before it took control', async () => {
        const generator = createGenerator();
        const js = generator.registrationScript().replace(/^\s*<script[^>]*>/, '').replace(/<\/script>\s*$/, '');
        const posted: unknown[] = [];
        const active = { postMessage: (data: unknown) => { posted.push(data); } };
        const reg = { active, update: async () => { } };
        vm.runInNewContext(js, {
            URL,
            navigator: {
                serviceWorker: {
                    controller: undefined,
                    ready: Promise.resolve(reg),
                    register: () => Promise.resolve(reg),
                    addEventListener: () => { }
                }
            },
            performance: {
                getEntriesByType: () => [
                    { name: 'https://app.test/bundle.js' },
                    { name: 'https://app.test/chunk-ABC123XY.css' },
                    { name: 'https://app.test/media/logo.png' },
                    { name: 'https://cdn.other.test/lib.js' }
                ]
            },
            document: { readyState: 'complete', addEventListener: () => { } },
            window: { location: { search: '' } },
            location: { origin: 'https://app.test', reload: () => { } },
            setInterval: () => 0,
            setTimeout: () => 0
        });
        await new Promise(resolve => setImmediate(resolve));
        expect(posted).to.deep.equal([{ type: 'CACHE_URLS', urls: ['https://app.test/bundle.js', 'https://app.test/chunk-ABC123XY.css'] }]);
    });

    it('does not reload a page that no service worker controlled yet (first install claims it)', () => {
        // clients.claim() on the first install fires controllerchange. Reloading there starts the
        // frontend twice ("loading modules..." twice) on every fresh profile.
        const page = loadRegistrationScript({ controlled: false });
        page.controllerChange();
        expect(page.reloads).to.equal(0);
        expect(page.questions).to.have.length(0);
    });

    it('reloads once when a new service worker replaces the one that controlled the page', () => {
        const page = loadRegistrationScript();
        page.controllerChange();
        page.questions[0].postMessage({ version: 'another-build' });
        expect(page.reloads).to.equal(1);
    });

    it('does not reload when the new worker runs the same build as the page', () => {
        const page = loadRegistrationScript();
        page.controllerChange();
        page.questions[0].postMessage({ version: '1.0.0+build-a' });
        expect(page.reloads).to.equal(0);
    });

    it('reloads once when the new worker does not answer the version question within the timeout', () => {
        const page = loadRegistrationScript();
        page.controllerChange();
        expect(page.reloads).to.equal(0);
        page.runTimers();
        expect(page.reloads).to.equal(1);
    });

    it('reloads when the page has no build id to compare (versions can not identify the build)', () => {
        withBuildEnv({}, () => {
            const generator = createGenerator('production');
            const js = generator.registrationScript();
            expect(js).to.contain('var pageVersion="";');
            const page = loadRegistrationScript({ mode: 'production', buildVersion: '' });
            page.controllerChange();
            expect(page.questions).to.have.length(0);
            expect(page.reloads).to.equal(1);
        });
    });

    it('reloads when the browser has no MessageChannel', () => {
        const page = loadRegistrationScript({ messageChannel: false });
        page.controllerChange();
        expect(page.reloads).to.equal(1);
    });

    it('reloads when no controller is present or postMessage throws on controllerchange', () => {
        const noController = loadRegistrationScript({ controllerOnChange: false });
        noController.controllerChange();
        expect(noController.reloads).to.equal(1);

        const throwing = loadRegistrationScript({ postMessageThrows: true });
        throwing.controllerChange();
        expect(throwing.reloads).to.equal(1);
    });

    it('does not reload during OAuth callback navigation', () => {
        const page = loadRegistrationScript({ search: '?qaap_oauth=1' });
        page.controllerChange();
        expect(page.questions).to.have.length(0);
        expect(page.reloads).to.equal(0);
    });

    it('does not reload for a same-build worker, and still reloads for a later different build', () => {
        const page = loadRegistrationScript();
        page.controllerChange();
        page.questions[0].postMessage({ version: '1.0.0+build-a' });
        expect(page.reloads).to.equal(0);
        page.controllerChange();
        page.questions[1].postMessage({ version: '1.0.0+build-b' });
        expect(page.reloads).to.equal(1);
    });

    it('reloads at most once when controllerchange fires twice while a question is pending', () => {
        const page = loadRegistrationScript();
        page.controllerChange();
        page.controllerChange();
        page.questions[0].postMessage({ version: 'another-build' });
        page.questions[1].postMessage({ version: 'another-build' });
        page.runTimers();
        expect(page.reloads).to.equal(1);
    });

    it('lets the latest controllerchange decide: an answer to an older question is ignored', () => {
        const latestSame = loadRegistrationScript();
        latestSame.controllerChange();
        latestSame.controllerChange();
        // Older controller reports a different build, but a newer controller has already taken over.
        latestSame.questions[0].postMessage({ version: '1.0.0+old-build' });
        expect(latestSame.reloads).to.equal(0);
        latestSame.questions[1].postMessage({ version: '1.0.0+build-a' });
        expect(latestSame.reloads).to.equal(0);

        const latestDifferent = loadRegistrationScript();
        latestDifferent.controllerChange();
        latestDifferent.controllerChange();
        latestDifferent.questions[0].postMessage({ version: '1.0.0+build-a' });
        expect(latestDifferent.reloads).to.equal(0);
        latestDifferent.questions[1].postMessage({ version: '1.0.0+new-build' });
        expect(latestDifferent.reloads).to.equal(1);
    });

    it('embeds the same version in the page and in the worker, in development and in production', () => {
        withBuildEnv({ BUILD_VERSION: 'abc<123>' }, () => {
            const production = createGenerator('production');
            const pageScript = production.registrationScript();
            const workerScript = production.serviceWorkerScript();
            const pageVersion = /var pageVersion=("[^"]*");/.exec(pageScript)?.[1];
            const workerVersion = /const VERSION = ("[^"]*");/.exec(workerScript)?.[1];
            expect(pageVersion).to.equal('"1.0.0+abc\\u003c123>"');
            expect(JSON.parse(workerVersion!)).to.equal(JSON.parse(pageVersion!));
            expect(pageScript).to.not.contain('<123>');
        });
        withBuildEnv({}, () => {
            const development = createGenerator('development');
            const pageVersion = /var pageVersion=("[^"]*");/.exec(development.registrationScript())?.[1];
            const workerVersion = /const VERSION = ("[^"]*");/.exec(development.serviceWorkerScript())?.[1];
            expect(pageVersion).to.match(/^"1\.0\.0\+dev-\d+"$/);
            expect(workerVersion).to.equal(pageVersion);
        });
    });

    it('skips reload end-to-end when the generated worker matches the generated page, and reloads on mismatch', async () => {
        let sameSw!: SwHarness;
        let diffSw!: SwHarness;
        let pageHtml = '';
        withBuildEnv({ BUILD_VERSION: 'build-a' }, () => {
            const genA = createGenerator('production');
            pageHtml = genA.registrationScript();
            sameSw = loadServiceWorker(genA);
        });
        withBuildEnv({ BUILD_VERSION: 'build-b' }, () => {
            diffSw = loadServiceWorker(createGenerator('production'));
        });

        const listeners: Array<() => void> = [];
        let reloads = 0;
        let activeSw = sameSw;
        const serviceWorker: { controller: object | undefined; register: () => Promise<unknown>; addEventListener: (type: string, listener: () => void) => void } = {
            controller: {},
            register: () => new Promise(() => { /* pending */ }),
            addEventListener: (type: string, listener: () => void) => {
                if (type === 'controllerchange') {
                    listeners.push(listener);
                }
            }
        };
        const js = pageHtml.replace(/^\s*<script[^>]*>/, '').replace(/<\/script>\s*$/, '');
        vm.runInNewContext(js, {
            MessageChannel: FakeMessageChannel,
            navigator: { serviceWorker },
            document: { readyState: 'complete', addEventListener: () => { } },
            window: { location: { search: '' } },
            location: { reload: () => { reloads++; } },
            setInterval: () => 0,
            setTimeout: () => 0
        });

        const wireController = (sw: SwHarness): object => ({
            postMessage: (data: unknown, ports?: Array<{ postMessage(reply: unknown): void }>) => {
                sw.message(data, ports).catch(() => { /* ignored in harness */ });
            }
        });
        serviceWorker.controller = wireController(activeSw);
        listeners.forEach(listener => listener());
        await new Promise(resolve => setImmediate(resolve));
        expect(reloads).to.equal(0);

        activeSw = diffSw;
        serviceWorker.controller = wireController(activeSw);
        listeners.forEach(listener => listener());
        await new Promise(resolve => setImmediate(resolve));
        expect(reloads).to.equal(1);
    });
});

interface SwHarness {
    fetches: string[];
    /** Makes every network fetch fail, as when the device is offline. */
    goOffline(): void;
    /** Posts `data` to the worker and resolves once its `waitUntil` work settles. */
    message(data: unknown, ports?: Array<{ postMessage(data: unknown): void }>): Promise<void>;
    /** Dispatches a GET for `path`; returns the handled response body, or undefined when passed through. */
    request(path: string): Promise<string | undefined>;
    /** Dispatches a navigation whose preload resolves to `preload`; returns the answered body, or undefined when passed through. */
    navigate(path: string, preload: string | undefined): Promise<string | undefined>;
}

function loadServiceWorker(generator: TestFrontendGenerator = createGenerator('production')): SwHarness {
    const js = generator.serviceWorkerScript();
    const stores = new Map<string, Map<string, string>>();
    const fetches: string[] = [];
    let offline = false;
    const listeners: Record<string, (event: unknown) => void> = {};
    const makeResponse = (body: string, ok = true): object => ({ ok, type: 'basic', body, clone: () => makeResponse(body, ok) });
    const caches = {
        keys: async () => [...stores.keys()],
        delete: async (name: string) => stores.delete(name),
        open: async (name: string) => {
            const store = stores.get(name) ?? new Map<string, string>();
            stores.set(name, store);
            return {
                match: async (req: { url: string }) => store.has(req.url) ? makeResponse(store.get(req.url)!) : undefined,
                put: async (req: { url: string }, res: { body: string }) => { store.set(req.url, res.body); },
                add: async () => { }
            };
        }
    };
    const context = {
        URL, Request: class { constructor(public url: string) { } }, Response: class { constructor(public body: string, public init?: object) { } },
        console, caches,
        fetch: async (req: { url: string }) => {
            if (offline) {
                throw new TypeError('Failed to fetch');
            }
            fetches.push(req.url);
            return makeResponse('net:' + req.url);
        },
        self: {
            location: { origin: 'https://app.test', href: 'https://app.test/service-worker.js' },
            skipWaiting: () => { },
            addEventListener: (type: string, listener: (event: unknown) => void) => { listeners[type] = listener; }
        }
    };
    vm.runInNewContext(js, context);
    return {
        fetches,
        goOffline: () => { offline = true; },
        message: async (data: unknown, ports?: Array<{ postMessage(reply: unknown): void }>) => {
            let pending: Promise<unknown> = Promise.resolve();
            listeners['message']({ data, ports: ports ?? [], waitUntil: (p: Promise<unknown>) => { pending = p; } });
            await pending;
        },
        request: async (path: string) => {
            let handled: Promise<{ body: string }> | undefined;
            listeners['fetch']({
                request: { method: 'GET', url: 'https://app.test' + path, mode: 'no-cors', cache: 'default', destination: 'script', headers: { has: () => false, get: () => '' } },
                respondWith: (p: Promise<{ body: string }>) => { handled = p; }
            });
            return handled ? (await handled).body : undefined;
        },
        navigate: async (path: string, preload: string | undefined) => {
            let handled: Promise<{ body: string }> | undefined;
            listeners['fetch']({
                request: {
                    method: 'GET', url: 'https://app.test' + path, mode: 'navigate', cache: 'default', destination: 'document',
                    headers: { has: () => false, get: () => 'text/html' }
                },
                preloadResponse: Promise.resolve(preload === undefined ? undefined : makeResponse(preload)),
                respondWith: (p: Promise<{ body: string }>) => { handled = p; }
            });
            return handled ? (await handled).body : undefined;
        }
    };
}

describe('FrontendGenerator service worker caching strategy', () => {

    it('answers bypassed navigations (OAuth callback) with the preload so the server sees one request', async () => {
        const sw = loadServiceWorker();
        expect(await sw.navigate('/qaap/oauth/github/callback?code=c&state=s', 'preloaded')).to.equal('preloaded');
        expect(sw.fetches).to.have.length(0);
        expect(await sw.navigate('/qaap/oauth/github/start', undefined)).to.equal('net:https://app.test/qaap/oauth/github/start');
        expect(sw.fetches).to.have.length(1);
    });

    it('still passes bypassed non-navigation requests (API calls) straight through', async () => {
        const sw = loadServiceWorker();
        expect(await sw.request('/qaap/api/auth/session')).to.equal(undefined);
    });

    it('never caches or answers requests of a live app preview', async () => {
        const sw = loadServiceWorker();
        expect(await sw.request('/qaap-preview/u-alice-w-file-wor-p-file-wor-x-5b358924-0z0tq7v1lh7mh1/web/style.css?v=4')).to.equal(undefined);
        expect(await sw.request('/qaap-preview/u-alice-w-file-wor-p-file-wor-x-5b358924-0z0tq7v1lh7mh1/web/icon.png')).to.equal(undefined);
        expect(await sw.request('/qaap-dev/5173/src/main.js')).to.equal(undefined);
        expect(sw.fetches).to.have.length(0);
    });

    it('serves content-hashed chunks cache-first (second request does not hit the network)', async () => {
        const sw = loadServiceWorker();
        expect(await sw.request('/chunk-ABC123XY.js')).to.equal('net:https://app.test/chunk-ABC123XY.js');
        expect(await sw.request('/chunk-ABC123XY.js')).to.equal('net:https://app.test/chunk-ABC123XY.js');
        expect(sw.fetches).to.have.length(1);
    });

    it('keeps the bundle.js entry network-first', async () => {
        const sw = loadServiceWorker();
        await sw.request('/bundle.js');
        await sw.request('/bundle.js');
        expect(sw.fetches).to.have.length(2);
    });

    it('keeps the bundle-mobile.js entry network-first exactly like bundle.js', async () => {
        const sw = loadServiceWorker();
        expect(await sw.request('/bundle-mobile.js')).to.equal('net:https://app.test/bundle-mobile.js');
        await sw.request('/bundle-mobile.js');
        expect(sw.fetches).to.have.length(2);
    });

    it('evicts caches of other versions on activate', () => {
        const generator = Object.create(TestFrontendGenerator.prototype) as TestFrontendGenerator;
        (generator as unknown as { pck: unknown }).pck = { pck: { version: '1.0.0' }, props: { frontend: { config: { applicationName: 'Qaap' } } } };
        (generator as unknown as { options: unknown }).options = { mode: 'production' };
        const js = generator.serviceWorkerScript();
        expect(js).to.contain('name !== SHELL_CACHE && name !== RUNTIME_CACHE');
    });

    it('caches the code a first visit loaded before the worker controlled the page, so offline opens find it', async () => {
        const sw = loadServiceWorker();
        await sw.message({ type: 'CACHE_URLS', urls: ['https://app.test/bundle.js', 'https://app.test/bundle.css'] });
        sw.goOffline();
        expect(await sw.request('/bundle.js')).to.equal('net:https://app.test/bundle.js');
        expect(await sw.request('/bundle.css')).to.equal('net:https://app.test/bundle.css');
    });

    it('only warms same-origin code and static assets that the fetch rules would cache', async () => {
        const sw = loadServiceWorker();
        await sw.message({
            type: 'CACHE_URLS',
            urls: [
                'https://cdn.other.test/lib.js',
                'https://app.test/services/remote.js',
                'https://app.test/qaap/api/state.js',
                'https://app.test/bundle.js.map',
                'https://app.test/data.json',
                'not a url',
                'https://app.test/chunk-ABC123XY.css'
            ]
        });
        expect(sw.fetches).to.deep.equal(['https://app.test/chunk-ABC123XY.css']);
    });

    it('does not refetch URLs that are already cached', async () => {
        const sw = loadServiceWorker();
        await sw.request('/chunk-ABC123XY.js');
        await sw.message({ type: 'CACHE_URLS', urls: ['https://app.test/chunk-ABC123XY.js'] });
        expect(sw.fetches).to.have.length(1);
    });

    it('answers GET_VERSION on the MessageChannel port with its embedded build version', async () => {
        let sw!: SwHarness;
        withBuildEnv({ BUILD_VERSION: 'build-z' }, () => {
            sw = loadServiceWorker();
        });
        const replies: unknown[] = [];
        await sw.message({ type: 'GET_VERSION' }, [{ postMessage: data => replies.push(data) }]);
        expect(replies).to.deep.equal([{ version: '1.0.0+build-z' }]);
    });
});
