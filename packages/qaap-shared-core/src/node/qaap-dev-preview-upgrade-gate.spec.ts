// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'http';
import type * as net from 'net';
import { installPreviewUpgradeGateExtracted, routePreviewUpgradeExtracted } from './qaap-dev-preview-endpoint-streaming';
import type { QaapDevPreviewEndpointContext } from './qaap-dev-preview-endpoint-context';
import { QaapDevPreviewPortRegistry } from './qaap-dev-preview-port-registry';
import { buildQaapPreviewHostLabel, parseQaapPreviewHostLabel, resolveQaapPreviewBaseDomainForRequest } from './qaap-preview-host';

describe('qaap-dev-preview upgrade gate', () => {
    const record = { previewId: 'p1', ownerLogin: 'local', port: 3001 };

    function setup(): { server: http.Server; proxied: string[]; product: string[] } {
        const proxied: string[] = [];
        const product: string[] = [];
        const ctx = {
            previewHostLabel: (req: http.IncomingMessage) => req.headers.host?.startsWith('label.') ? 'label' : undefined,
            portRegistry: {
                getByHostLabel: (label: string) => label === 'label' ? record : undefined,
                get: (previewId: string) => previewId === record.previewId ? record : undefined,
            },
            handleWebSocketUpgrade: (req: http.IncomingMessage) => { proxied.push(`${req.headers.host}${req.url}`); },
            admitWebSocketUpgrade: async () => true,
        } as unknown as QaapDevPreviewEndpointContext;
        const server = http.createServer();
        // Registered before and after the gate: order must not matter.
        server.on('upgrade', (req: http.IncomingMessage) => { product.push(`${req.headers.host}${req.url}`); });
        installPreviewUpgradeGateExtracted(ctx, server);
        server.on('upgrade', (req: http.IncomingMessage) => { product.push(`late:${req.headers.host}${req.url}`); });
        return { server, proxied, product };
    }

    const upgrade = (server: http.Server, host: string, url: string): void => {
        server.emit('upgrade', { headers: { host }, url } as unknown as http.IncomingMessage, {} as net.Socket, Buffer.alloc(0));
    };

    it('sends a preview-origin agent socket only to the preview proxy', () => {
        const { server, proxied, product } = setup();
        upgrade(server, 'label.localhost:3107', '/qaap/api/agent-conversations/ws');
        upgrade(server, 'label.localhost:3107', '/socket.io/?EIO=4&transport=websocket');
        expect(proxied).to.deep.equal(['label.localhost:3107/qaap/api/agent-conversations/ws', 'label.localhost:3107/socket.io/?EIO=4&transport=websocket']);
        expect(product).to.deep.equal([]);
    });

    it('claims the real `<hostLabel>.localhost:<port>` form of a registered preview', () => {
        const registry = new QaapDevPreviewPortRegistry();
        const registered = registry.register({
            previewId: 'p-project-c-conv-r-run-abc1234', projectId: 'project', conversationId: 'conv', runId: 'run',
            ownerLogin: 'local', root: '/Users/jc/qaap', port: 3001,
        })!;
        const label = buildQaapPreviewHostLabel(registered.previewId, registered.accessToken);
        expect(label).to.match(/^[0-9a-f]{32}$/);
        const proxied: string[] = [];
        const product: string[] = [];
        const ctx = {
            previewHostLabel: (req: http.IncomingMessage) => parseQaapPreviewHostLabel(req.headers.host, resolveQaapPreviewBaseDomainForRequest(req.headers.host)),
            portRegistry: registry,
            handleWebSocketUpgrade: (req: http.IncomingMessage) => { proxied.push(String(req.url)); },
            admitWebSocketUpgrade: async () => true,
        } as unknown as QaapDevPreviewEndpointContext;
        const server = http.createServer();
        server.on('upgrade', (req: http.IncomingMessage) => { product.push(String(req.url)); });
        installPreviewUpgradeGateExtracted(ctx, server);
        upgrade(server, `${label}.localhost:3107`, '/qaap/api/agent-conversations/ws');
        upgrade(server, 'localhost:3107', '/qaap/api/agent-conversations/ws');
        expect(proxied).to.deep.equal(['/qaap/api/agent-conversations/ws']);
        expect(product).to.deep.equal(['/qaap/api/agent-conversations/ws']);
    });

    it('claims a known /qaap-preview/<id>/ socket exclusively', async () => {
        const { server, proxied, product } = setup();
        upgrade(server, 'localhost:3107', '/qaap-preview/p1/socket.io/?EIO=4');
        // The IDE origin's own socket waits for Theia's validators (see QaapRawWebSocketUpgradeGate), so it is proxied a moment later.
        await new Promise(resolve => setImmediate(resolve));
        expect(proxied).to.have.length(1);
        expect(product).to.deep.equal([]);
    });

    it('leaves the IDE\'s own sockets and unknown preview hosts to the listeners', () => {
        const { server, proxied, product } = setup();
        upgrade(server, 'localhost:3107', '/qaap/api/agent-conversations/ws');
        upgrade(server, 'other.localhost:3107', '/qaap/api/agent-tasks/ws');
        upgrade(server, 'localhost:3107', '/qaap-preview/unknown/ws');
        expect(proxied).to.deep.equal([]);
        expect(product).to.have.length(6);
    });

    describe('Socket.IO long-polling requests', () => {
        function setupRequests(): { server: http.Server; forwarded: string[]; product: string[] } {
            const forwarded: string[] = [];
            const product: string[] = [];
            const ctx = {
                previewHostLabel: (req: http.IncomingMessage) => req.headers.host?.startsWith('label.') ? 'label' : undefined,
                portRegistry: {
                    getByHostLabel: (label: string) => label === 'label' ? record : undefined,
                    touchPreview: () => undefined,
                },
                isIdeListenPort: () => false,
                forwardHttp: async (req: http.IncomingMessage, _res: http.ServerResponse, port: number, path: string) => {
                    forwarded.push(`${port}${path}`);
                },
            } as unknown as QaapDevPreviewEndpointContext;
            const server = http.createServer();
            // Stands in for engine.io, which answers every /socket.io/ request on the `request` event.
            server.on('request', (req: http.IncomingMessage) => { product.push(`${req.headers.host}${req.url}`); });
            installPreviewUpgradeGateExtracted(ctx, server);
            return { server, forwarded, product };
        }

        const request = (server: http.Server, host: string, url: string): void => {
            server.emit('request', { headers: { host }, url } as unknown as http.IncomingMessage, {} as http.ServerResponse);
        };

        it('forwards a preview host\'s /socket.io/ polling to the previewed app, never to this backend\'s Socket.IO', () => {
            const { server, forwarded, product } = setupRequests();
            request(server, 'label.qaaq-preview.example', '/socket.io/?EIO=4&transport=polling&t=x');
            expect(forwarded).to.deep.equal(['3001/socket.io/?EIO=4&transport=polling&t=x']);
            expect(product).to.deep.equal([]);
        });

        it('leaves other paths, the IDE\'s own Socket.IO and unknown preview hosts to the listeners', () => {
            const { server, forwarded, product } = setupRequests();
            request(server, 'label.qaaq-preview.example', '/app.html');
            request(server, 'qaaq.dev', '/socket.io/?EIO=4&transport=polling');
            request(server, 'other.qaaq-preview.example', '/socket.io/?EIO=4&transport=polling');
            expect(forwarded).to.deep.equal([]);
            expect(product).to.have.length(3);
        });
    });

    describe('Theia\'s WebSocket validators in front of the preview proxy', () => {
        function gateCtx(admit: boolean): { ctx: QaapDevPreviewEndpointContext; handled: string[]; admitted: string[] } {
            const handled: string[] = [];
            const admitted: string[] = [];
            const ctx = {
                previewHostLabel: (req: http.IncomingMessage) => req.headers.host?.startsWith('label.') ? 'label' : undefined,
                handleWebSocketUpgrade: (req: http.IncomingMessage) => { handled.push(String(req.url)); },
                admitWebSocketUpgrade: async (req: http.IncomingMessage) => { admitted.push(String(req.url)); return admit; },
            } as unknown as QaapDevPreviewEndpointContext;
            return { ctx, handled, admitted };
        }

        const route = async (ctx: QaapDevPreviewEndpointContext, host: string, url: string): Promise<void> => {
            routePreviewUpgradeExtracted(ctx, { headers: { host }, url } as unknown as http.IncomingMessage, { destroyed: false } as net.Socket, Buffer.alloc(0));
            await new Promise(resolve => setImmediate(resolve));
        };

        it('does not proxy to any port a socket of the IDE origin names when the validators refuse it (a local user, or a remote window\'s page)', async () => {
            const { ctx, handled, admitted } = gateCtx(false);
            await route(ctx, 'localhost:3107', '/qaap-dev/5432/anything');
            await route(ctx, 'localhost:3107', '/qaap-preview/p1/socket.io/?EIO=4');
            expect(admitted).to.have.length(2);
            expect(handled).to.deep.equal([]);
        });

        it('proxies them once the validators accept', async () => {
            const { ctx, handled } = gateCtx(true);
            await route(ctx, 'localhost:3107', '/qaap-dev/5432/anything');
            await route(ctx, 'localhost:3107', '/qaap-preview/p1/socket.io/?EIO=4');
            expect(handled).to.deep.equal(['/qaap-dev/5432/anything', '/qaap-preview/p1/socket.io/?EIO=4']);
        });

        it('leaves an isolated preview host to its own gate (the previewed app\'s origin has none of the IDE\'s cookies by design)', async () => {
            const { ctx, handled, admitted } = gateCtx(false);
            await route(ctx, 'label.localhost:3107', '/@vite/client');
            expect(admitted).to.deep.equal([]);
            expect(handled).to.deep.equal(['/@vite/client']);
        });

        it('does not ask about sockets that are not the preview\'s (Theia\'s own and the agent streams do that themselves)', async () => {
            const { ctx, handled, admitted } = gateCtx(false);
            await route(ctx, 'localhost:3107', '/socket.io/?EIO=4');
            await route(ctx, 'localhost:3107', '/qaap/api/agent-conversations/ws');
            expect(admitted).to.deep.equal([]);
            expect(handled).to.have.length(2);
        });
    });
});
