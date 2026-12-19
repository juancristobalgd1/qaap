// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    buildDevPreviewWaitingHtml,
    buildQaapDevPreviewOpenUrl,
    buildQaapDevPreviewUrl,
    injectQaapPreviewViteEnvBootstrap,
    injectQaapPreviewDiagnostics,
    injectQaapPreviewHistoryBase,
    injectQaapPreviewDocumentScripts,
    isQaapDevPreviewServedResponse,
    QAAP_DEV_PREVIEW_WAITING_HEADER,
    parseQaapDevPreviewRequestPath,
    parseQaapDevPreviewPort,
    QAAP_DEV_PREVIEW_WAITING_MAX_MS,
    findQaapIdentityPreviewUrl,
    dropQaapPreviewUrlFromAnotherBackend,
    isQaapPreviewUrlFromAnotherBackend,
    parseQaapIsolatedPreviewUrl,
    parseQaapPreviewUrlIdentity,
} from './qaap-dev-preview';

const HOST_LABEL = '0123456789abcdef0123456789abcdef';
const APP_ORIGIN = 'https://app.qaap.example';

describe('qaap-dev-preview isolated origin', () => {
    it('parses an isolated preview URL into host label, origin and app route', () => {
        expect(parseQaapIsolatedPreviewUrl(`https://${HOST_LABEL}.previews.qaap.example/dash?tab=1#top`, APP_ORIGIN))
            .to.deep.equal({
                hostLabel: HOST_LABEL,
                origin: `https://${HOST_LABEL}.previews.qaap.example`,
                targetPath: '/dash?tab=1#top',
            });
        expect(parseQaapIsolatedPreviewUrl(`http://${HOST_LABEL}.p.localhost:8443/`)?.targetPath).to.equal('/');
    });

    it('rejects shapes that are not isolated previews', () => {
        // Too few labels after the host label.
        expect(parseQaapIsolatedPreviewUrl(`https://${HOST_LABEL}.example/`)).to.equal(undefined);
        // Canonical preview ids and short / non-hex labels are not host labels.
        expect(parseQaapIsolatedPreviewUrl('https://u-alice-w-ws-p-app-x-1-abcdefgh.previews.qaap.example/')).to.equal(undefined);
        expect(parseQaapIsolatedPreviewUrl(`https://${HOST_LABEL.slice(1)}.previews.qaap.example/`)).to.equal(undefined);
        expect(parseQaapIsolatedPreviewUrl(`https://${HOST_LABEL}0.previews.qaap.example/`)).to.equal(undefined);
        // Relative, non-http(s) and malformed inputs.
        expect(parseQaapIsolatedPreviewUrl(`/${HOST_LABEL}.previews.qaap.example/`)).to.equal(undefined);
        expect(parseQaapIsolatedPreviewUrl(`ftp://${HOST_LABEL}.previews.qaap.example/`)).to.equal(undefined);
        expect(parseQaapIsolatedPreviewUrl(undefined)).to.equal(undefined);
        // Never the Qaap app origin itself.
        const sameOrigin = `https://${HOST_LABEL}.previews.qaap.example`;
        expect(parseQaapIsolatedPreviewUrl(`${sameOrigin}/x`, `${sameOrigin}/`)).to.equal(undefined);
    });

    it('treats isolated URLs as identity-bearing with the host label as preview id', () => {
        expect(parseQaapPreviewUrlIdentity(`https://${HOST_LABEL}.previews.qaap.example/settings?a=1`, APP_ORIGIN))
            .to.deep.equal({
                previewId: HOST_LABEL,
                targetPath: '/settings',
                isolatedOrigin: `https://${HOST_LABEL}.previews.qaap.example`,
            });
        expect(parseQaapPreviewUrlIdentity('/qaap-preview/live-id/docs/', APP_ORIGIN))
            .to.deep.equal({ previewId: 'live-id', targetPath: '/docs/' });
        expect(parseQaapPreviewUrlIdentity(`${APP_ORIGIN}/qaap-dev/5173/`, APP_ORIGIN)).to.equal(undefined);
        expect(parseQaapPreviewUrlIdentity('http://localhost:5173/', APP_ORIGIN)).to.equal(undefined);
    });

    it('findQaapIdentityPreviewUrl accepts isolated URLs and still skips bare-port candidates', () => {
        const isolated = `https://${HOST_LABEL}.previews.qaap.example/`;
        expect(findQaapIdentityPreviewUrl(['http://localhost:5173/', undefined, isolated], APP_ORIGIN)).to.equal(isolated);
        expect(findQaapIdentityPreviewUrl([`${APP_ORIGIN}/qaap-dev/5173/`, '/qaap-preview/live-id/'], APP_ORIGIN))
            .to.equal('/qaap-preview/live-id/');
        expect(findQaapIdentityPreviewUrl(['http://localhost:5173/'], APP_ORIGIN)).to.equal(undefined);
    });
});

describe('qaap-dev-preview', () => {
    it('injectQaapPreviewDiagnostics before app scripts and remains idempotent', () => {
        const html = '<html><head><script src="/app.js"></script></head><body></body></html>';
        const once = injectQaapPreviewDiagnostics(html);
        expect(once).to.contain('data-qaap-preview-diagnostics');
        expect(once.indexOf('data-qaap-preview-diagnostics')).to.be.lessThan(once.indexOf('src="/app.js"'));
        expect(once).to.contain("addEventListener('unhandledrejection'");
        expect(once).to.contain('console.error=function()');
        expect(injectQaapPreviewDiagnostics(once)).to.equal(once);
    });

    it('buildQaapDevPreviewUrl works for VPS IP origins', () => {
        expect(buildQaapDevPreviewUrl('http://178.105.136.93:3000', 3001))
            .to.equal('http://178.105.136.93:3000/qaap-dev/3001/');
    });

    it('buildQaapDevPreviewOpenUrl uses the same-origin proxy on localhost too', () => {
        expect(buildQaapDevPreviewOpenUrl('http://localhost:3000', 5173))
            .to.equal('http://localhost:3000/qaap-dev/5173/');
        expect(buildQaapDevPreviewOpenUrl('http://127.0.0.1:3000', 5173))
            .to.equal('http://127.0.0.1:3000/qaap-dev/5173/');
    });

    it('buildQaapDevPreviewOpenUrl keeps the proxy for remote origins', () => {
        expect(buildQaapDevPreviewOpenUrl('http://178.105.136.93:3000', 5173))
            .to.equal('http://178.105.136.93:3000/qaap-dev/5173/');
    });

    it('parseQaapDevPreviewRequestPath extracts port and path', () => {
        expect(parseQaapDevPreviewRequestPath('/qaap-dev/5173/@vite/client')).to.deep.equal({
            port: 5173,
            targetPath: '/@vite/client',
        });
    });

    it('parseQaapDevPreviewPort rejects privileged ports', () => {
        expect(parseQaapDevPreviewPort('80')).to.equal(undefined);
        expect(parseQaapDevPreviewPort('3001')).to.equal(3001);
    });

    it('buildDevPreviewWaitingHtml embeds the port and auto-reload script', () => {
        const html = buildDevPreviewWaitingHtml(3001);
        expect(html).to.contain('3001');
        expect(html).to.contain('location.reload');
        expect(html).to.contain("method: 'HEAD'");
        expect(html).to.contain('Starting dev server');
    });

    it('injectQaapPreviewViteEnvBootstrap injects a prefix-aware /@vite/env import at head start', () => {
        const html = '<html><head><title>x</title><script type="module" async="">import("/qaap-preview/abc/entry")</script></head><body></body></html>';
        const injected = injectQaapPreviewViteEnvBootstrap(html, '/qaap-preview/abc');
        expect(injected).to.match(/<head><script>try\{var p=globalThis\.process/);
        expect(injected).to.contain('<script type="module" data-qaap-preview-vite-env>');
        expect(injected).to.contain('await import("/qaap-preview/abc/@vite/env")');
        expect(injected.indexOf('data-qaap-preview-vite-env')).to.be.lessThan(injected.indexOf('entry'));
    });

    it('injectQaapPreviewViteEnvBootstrap is idempotent and skips pages that already load @vite/client', () => {
        const once = injectQaapPreviewViteEnvBootstrap('<html><head><script type="module" src="/src/main.tsx"></script></head></html>', '/qaap-dev/5173');
        expect(injectQaapPreviewViteEnvBootstrap(once, '/qaap-dev/5173')).to.equal(once);
        const healthy = '<html><head><script type="module" src="/qaap-dev/5173/@vite/client"></script></head></html>';
        expect(injectQaapPreviewViteEnvBootstrap(healthy, '/qaap-dev/5173')).to.equal(healthy);
    });

    it('injectQaapPreviewViteEnvBootstrap handles isolated-host mode (empty prefix) and headless HTML', () => {
        expect(injectQaapPreviewViteEnvBootstrap('<html><body><script type="module" src="/src/main.ts"></script></body></html>', ''))
            .to.contain('await import("/@vite/env")');
        expect(injectQaapPreviewViteEnvBootstrap('<div>fragment</div><script type="module" src="/src/main.ts"></script>', ''))
            .to.match(/^<script type="module" data-qaap-preview-vite-env>/);
    });

    it('injectQaapPreviewViteEnvBootstrap injects nothing into a plain static page without module scripts', () => {
        const staticPage = '<!doctype html><html><head><title>site</title><script src="/app.js"></script></head><body>hi</body></html>';
        expect(injectQaapPreviewViteEnvBootstrap(staticPage, '/qaap-preview/abc')).to.equal(staticPage);
        expect(injectQaapPreviewViteEnvBootstrap('<html><body>x</body></html>', '')).to.equal('<html><body>x</body></html>');
        expect(injectQaapPreviewViteEnvBootstrap('<div>fragment</div>', '')).to.equal('<div>fragment</div>');
        expect(injectQaapPreviewViteEnvBootstrap('<html><body>x</body></html>', '/qaap-preview/abc'))
            .to.not.contain('data-qaap-preview-vite-env');
    });

    it('injectQaapPreviewViteEnvBootstrap recognises module scripts case-insensitively and with unquoted type', () => {
        expect(injectQaapPreviewViteEnvBootstrap('<html><head><SCRIPT TYPE=module src="/src/main.ts"></SCRIPT></head></html>', ''))
            .to.contain('data-qaap-preview-vite-env');
        expect(injectQaapPreviewViteEnvBootstrap('<html><head><script type=\'module\' src="/src/main.ts"></script></head></html>', ''))
            .to.contain('data-qaap-preview-vite-env');
    });

    it('injectQaapPreviewViteEnvBootstrap ignores a classic script whose type is not module', () => {
        const classic = '<html><head><script type="text/javascript">var moduleish = "type=module";</script></head></html>';
        expect(injectQaapPreviewViteEnvBootstrap(classic, '/qaap-preview/abc')).to.equal(classic);
    });

    it('injectQaapPreviewHistoryBase strips the proxy prefix from location.pathname', () => {
        const html = '<html><head><script type="module" src="/qaap-preview/abc/@vite/client"></script></head></html>';
        const injected = injectQaapPreviewHistoryBase(html, '/qaap-preview/abc/');
        expect(injected).to.contain('data-qaap-preview-history-base');
        expect(injected).to.contain('var x="/qaap-preview/abc"');
        expect(injected).to.contain('Location.prototype,"pathname"');
        expect(injected).to.contain('History.prototype.pushState');
        expect(injected).to.contain('globalThis.fetch=function(input,init)');
        expect(injected).to.contain('XMLHttpRequest.prototype.open=function(method,url)');
        expect(injected).to.contain('swProto.register=function(scriptURL,options)');
        expect(injected).to.contain('scoped.scope=scoped.scope?add(String(scoped.scope)):x+"/"');
        expect(injected).to.contain('new Request(new URL(rebased,location.href).href,input)');
        expect(injected.indexOf('data-qaap-preview-history-base'))
            .to.be.lessThan(injected.indexOf('@vite/client'));
        expect(injectQaapPreviewHistoryBase(injected, '/qaap-preview/abc/')).to.equal(injected);
        expect(injectQaapPreviewHistoryBase(html, '')).to.equal(html);
    });

    it('can inject the route bridge after the rendered document body for React hydration', () => {
        const html = '<html><head><title>app</title></head><body><main>SSR</main></body></html>';
        const withHistory = injectQaapPreviewHistoryBase(html, '/qaap-preview/abc', 'body-end');
        const withDiagnostics = injectQaapPreviewDiagnostics(withHistory, 'body-end');
        const headEnd = withDiagnostics.indexOf('</head>');
        const bodyStart = withDiagnostics.indexOf('<body>');
        const history = withDiagnostics.indexOf('data-qaap-preview-history-base');
        const diagnostics = withDiagnostics.indexOf('data-qaap-preview-diagnostics');
        expect(headEnd).to.be.lessThan(bodyStart);
        expect(bodyStart).to.be.lessThan(history);
        expect(history).to.be.lessThan(diagnostics);
        expect(diagnostics).to.be.lessThan(withDiagnostics.indexOf('</body>'));
    });

    it('injectQaapPreviewViteEnvBootstrap rebases TSS_ROUTER_BASEPATH onto the proxy prefix', () => {
        const injected = injectQaapPreviewViteEnvBootstrap('<html><head><script type="module" src="/src/main.tsx"></script></head></html>', '/qaap-preview/abc/');
        expect(injected).to.contain('var x="/qaap-preview/abc"');
        expect(injected).to.contain('Object.defineProperty(e,"TSS_ROUTER_BASEPATH"');
        // The pin is a classic script so it executes during parsing, before any (async) module.
        expect(injected.indexOf('Object.defineProperty(e,"TSS_ROUTER_BASEPATH"'))
            .to.be.lessThan(injected.indexOf('data-qaap-preview-vite-env'));
        // Isolated-host mode keeps the app at the origin root — no rebase script at all.
        expect(injectQaapPreviewViteEnvBootstrap('<html><head><script type="module" src="/src/main.tsx"></script></head></html>', ''))
            .to.not.contain('TSS_ROUTER_BASEPATH');
    });

    it('injectQaapPreviewHistoryBase rebases same-host HMR WebSockets under the proxy prefix', () => {
        const injected = injectQaapPreviewHistoryBase('<html><head></head></html>', '/qaap-preview/abc');
        const source = /<script data-qaap-preview-history-base>([\s\S]*?)<\/script>/.exec(injected)![1];
        const opened: Array<{ url: string; protocols?: string }> = [];
        class FakeWebSocket {
            static readonly OPEN = 1;
            constructor(url: string, protocols?: string) {
                opened.push(protocols === undefined ? { url } : { url, protocols });
            }
        }
        const sandbox: Record<string, unknown> = { WebSocket: FakeWebSocket };
        const location = { href: 'https://ide.test/qaap-preview/abc/page', host: 'ide.test', origin: 'https://ide.test' };
        // eslint-disable-next-line no-new-func
        new Function('globalThis', 'location', 'Location', 'History', 'navigator', source)(
            sandbox, location, class { }, class { pushState(): void { } replaceState(): void { } }, {});
        const Patched = sandbox.WebSocket as new (url: string, protocols?: string) => unknown;
        const socket = new Patched('wss://ide.test/_next/webpack-hmr');
        new Patched('ws://ide.test/ws', 'vite-hmr');
        new Patched('wss://ide.test/qaap-preview/abc/sockjs-node');
        new Patched('wss://other.test/socket');
        expect(opened).to.deep.equal([
            { url: 'wss://ide.test/qaap-preview/abc/_next/webpack-hmr' },
            { url: 'ws://ide.test/qaap-preview/abc/ws', protocols: 'vite-hmr' },
            { url: 'wss://ide.test/qaap-preview/abc/sockjs-node' },
            { url: 'wss://other.test/socket' },
        ]);
        expect(socket).to.be.instanceOf(FakeWebSocket);
        expect((Patched as unknown as { OPEN: number }).OPEN).to.equal(1);
    });

    it('buildDevPreviewWaitingHtml stops polling after the cap and offers a manual retry', () => {
        const html = buildDevPreviewWaitingHtml(3001);
        expect(html).to.contain(`var maxMs = ${QAAP_DEV_PREVIEW_WAITING_MAX_MS};`);
        expect(html).to.contain('Dev server still not reachable');
        expect(html).to.contain('id="qaap-wait-retry" hidden>Retry</button>');
        expect(html).to.contain("button.addEventListener('click', start)");
    });

    it('injectQaapPreviewDocumentScripts equals the individual injections in proxy order', () => {
        const documents = [
            '<html><head><title>x</title></head><body><main>app</main></body></html>',
            '<html lang="en"><body>no head</body></html>',
            '<main>fragment</main>',
            '<html><head></head><body><script type="module" src="/qaap-dev/5173/@vite/client"></script></body></html>',
        ];
        for (const prefix of ['/qaap-preview/abc', '/qaap-dev/5173', '']) {
            for (const html of documents) {
                expect(injectQaapPreviewDocumentScripts(html, prefix, 'head', true)).to.equal(injectQaapPreviewDiagnostics(
                    injectQaapPreviewHistoryBase(injectQaapPreviewViteEnvBootstrap(html, prefix), prefix, 'head'), 'head'));
                expect(injectQaapPreviewDocumentScripts(html, prefix, 'body-end', false)).to.equal(injectQaapPreviewDiagnostics(
                    injectQaapPreviewHistoryBase(html, prefix, 'body-end'), 'body-end'));
            }
        }
    });

    it('buildDevPreviewWaitingHtml only keeps polling on the proxy-marked 503', () => {
        const html = buildDevPreviewWaitingHtml(3001);
        expect(html).to.contain(`var marker = '${QAAP_DEV_PREVIEW_WAITING_HEADER}';`);
        expect(html).to.contain('if (served(r.status, r.headers.get(marker)))');
        const source = /var served = ([\s\S]*?\});\n/.exec(html)![1];
        // eslint-disable-next-line no-new-func
        const served = new Function(`return (${source});`)() as (status: number, marker: string | null) => boolean;
        for (const [status, marker] of [[200, null], [503, null], [404, null], [503, '1'], [0, null]] as const) {
            expect(served(status, marker), `${status}/${marker}`).to.equal(isQaapDevPreviewServedResponse(status, marker));
        }
        expect(isQaapDevPreviewServedResponse(503, null)).to.equal(true);
        expect(isQaapDevPreviewServedResponse(503, '1')).to.equal(false);
    });

    it('injectQaapPreviewDocumentScripts places the bridge loader in the same single insertion', () => {
        const bridge = '<script data-qaap-preview-bridge-loader></script>';
        const headHtml = '<html><head><title>t</title><script type="module" src="/src/main.tsx"></script></head><body></body></html>';
        const head = injectQaapPreviewDocumentScripts(headHtml, '/qaap-preview/abc', 'head', true, bridge);
        const order = ['data-qaap-preview-diagnostics', 'data-qaap-preview-history-base', 'data-qaap-preview-vite-env', 'data-qaap-preview-bridge-loader', '<title>']
            .map(marker => head.indexOf(marker));
        expect(order).to.deep.equal([...order].sort((a, b) => a - b));
        const body = injectQaapPreviewDocumentScripts('<html><head></head><body><main></main></body></html>', '/qaap-preview/abc', 'body-end', false, bridge);
        const bodyOrder = ['<main>', 'data-qaap-preview-bridge-loader', 'data-qaap-preview-history-base', 'data-qaap-preview-diagnostics', '</body>']
            .map(marker => body.indexOf(marker));
        expect(bodyOrder).to.deep.equal([...bodyOrder].sort((a, b) => a - b));
    });
});

describe('isQaapPreviewUrlFromAnotherBackend', () => {
    const DESKTOP = 'http://localhost:54321';
    const DEV_SERVER = 'http://localhost:3000';
    const LABEL = 'a606d8ae45e8b7201554f37e2b7ad469';

    it('flags an isolated *.localhost preview host on another port', () => {
        expect(isQaapPreviewUrlFromAnotherBackend(`http://${LABEL}.localhost:3000/web/`, DESKTOP)).to.equal(true);
        expect(isQaapPreviewUrlFromAnotherBackend(`http://${LABEL}.localhost:54321/web/`, DESKTOP)).to.equal(false);
        expect(isQaapPreviewUrlFromAnotherBackend(`http://${LABEL}.localhost:3000/`, DEV_SERVER)).to.equal(false);
    });

    it('flags an isolated *.localhost preview host when this app is not on loopback', () => {
        expect(isQaapPreviewUrlFromAnotherBackend(`http://${LABEL}.localhost:3000/`, 'https://qaaq.dev')).to.equal(true);
        // A hosted isolated preview domain on the same (default) port belongs to the hosted backend.
        expect(isQaapPreviewUrlFromAnotherBackend(`https://${LABEL}.preview.qaaq.dev/`, 'https://qaaq.dev')).to.equal(false);
    });

    it('flags an identity path on another origin', () => {
        expect(isQaapPreviewUrlFromAnotherBackend(`${DEV_SERVER}/qaap-preview/u-alice-x-1/`, DESKTOP)).to.equal(true);
        expect(isQaapPreviewUrlFromAnotherBackend(`${DESKTOP}/qaap-preview/u-alice-x-1/app`, DESKTOP)).to.equal(false);
        expect(isQaapPreviewUrlFromAnotherBackend('https://staging.qaaq.dev/qaap-preview/u-alice-x-1/', 'https://qaaq.dev')).to.equal(true);
    });

    it('flags a legacy port path on another origin', () => {
        expect(isQaapPreviewUrlFromAnotherBackend(`${DEV_SERVER}/qaap-dev/5173/`, DESKTOP)).to.equal(true);
        expect(isQaapPreviewUrlFromAnotherBackend(`${DESKTOP}/qaap-dev/5173/`, DESKTOP)).to.equal(false);
    });

    it('treats loopback aliases on the same port as the same backend', () => {
        expect(isQaapPreviewUrlFromAnotherBackend('http://127.0.0.1:54321/qaap-dev/5173/', DESKTOP)).to.equal(false);
        expect(isQaapPreviewUrlFromAnotherBackend('http://127.0.0.1:3000/qaap-preview/u-alice-x-1/', DESKTOP)).to.equal(true);
    });

    it('never flags a URL that is not a Qaap preview', () => {
        expect(isQaapPreviewUrlFromAnotherBackend('http://localhost:5173/', DESKTOP)).to.equal(false);
        expect(isQaapPreviewUrlFromAnotherBackend('http://localhost:3000/', DESKTOP)).to.equal(false);
        expect(isQaapPreviewUrlFromAnotherBackend('https://example.com/qaap-docs', DESKTOP)).to.equal(false);
        expect(isQaapPreviewUrlFromAnotherBackend('/qaap-preview/u-alice-x-1/', DESKTOP)).to.equal(false);
        expect(isQaapPreviewUrlFromAnotherBackend(undefined, DESKTOP)).to.equal(false);
        expect(isQaapPreviewUrlFromAnotherBackend('not a url', DESKTOP)).to.equal(false);
    });

    it('drops only foreign preview URLs', () => {
        expect(dropQaapPreviewUrlFromAnotherBackend(`http://${LABEL}.localhost:3000/web/`, DESKTOP)).to.equal(undefined);
        expect(dropQaapPreviewUrlFromAnotherBackend(`${DESKTOP}/qaap-preview/u-alice-x-1/`, DESKTOP)).to.equal(`${DESKTOP}/qaap-preview/u-alice-x-1/`);
        expect(dropQaapPreviewUrlFromAnotherBackend('http://localhost:5173/', DESKTOP)).to.equal('http://localhost:5173/');
        expect(dropQaapPreviewUrlFromAnotherBackend(undefined, DESKTOP)).to.equal(undefined);
    });
});
