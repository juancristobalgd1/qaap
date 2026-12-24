// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { Emitter } from '@theia/core/lib/common/event';
import { Disposable } from '@theia/core/lib/common/disposable';
import { QaapUserMcpAttachmentStore } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-attachment-store';
import type { QaapUserMcpConnectionState, QaapUserMcpServerView } from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { renderMobileMcpAttachView } from './qaap-mobile-mcp-attach-menu';
import {
    filterUserMcpViews,
    MobileUserMcpAttachContext,
    renderMobileUserMcpAttachSection,
} from './qaap-mobile-user-mcp-attach-section';

disableImportJSDOM();

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SCOPE = QaapUserMcpAttachmentStore.conversationScope('c1');

const view = (n: number, state: QaapUserMcpConnectionState, name = `Server ${n}`, target = `https://mcp${n}.example.com/mcp`): QaapUserMcpServerView => ({
    server: {
        id: id(n), alias: `s${n}`, name, transport: 'http', target, headerNames: [], envNames: [],
        policy: 'ask', attachMode: 'conversation', enabled: true, createdAt: n, updatedAt: n,
    },
    status: { id: id(n), state, updatedAt: 1 },
});

const flush = async (): Promise<void> => {
    for (let round = 0; round < 4; round++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
};

describe('composer MCP menu: user MCP servers', () => {

    useSuiteJSDOM();

    function context(views: QaapUserMcpServerView[], options: { loadFailed?: boolean; outcome?: 'blocked' } = {}): MobileUserMcpAttachContext & { store: QaapUserMcpAttachmentStore; started: string[]; changes: Emitter<void> } {
        const store = new QaapUserMcpAttachmentStore();
        const started: string[] = [];
        const changes = new Emitter<void>();
        return {
            store,
            started,
            changes,
            service: {
                getViews: () => views,
                hasLoadFailed: () => options.loadFailed === true,
                ensureReady: async () => undefined,
                refresh: async () => undefined,
                retainLive: () => Disposable.NULL,
                onDidChange: changes.event,
            },
            attachments: store,
            connectFlow: {
                start: async (serverId: string) => {
                    started.push(serverId);
                    return options.outcome === 'blocked'
                        ? { kind: 'blocked', authorizationUrl: 'https://auth.example.com/authorize?state=s', status: views[0].status, expiresAt: 1 }
                        : { kind: 'opened', status: views[0].status, expiresAt: 1 };
                },
            },
            scope: SCOPE,
        };
    }

    const render = (views: QaapUserMcpServerView[], ctx: MobileUserMcpAttachContext): HTMLElement => {
        const container = document.createElement('div');
        const paint = (): void => {
            container.replaceChildren();
            renderMobileUserMcpAttachSection(container, filterUserMcpViews(views, ''), ctx, paint);
        };
        paint();
        document.body.append(container);
        return container;
    };

    beforeEach(() => {
        // The store keeps its switches in localStorage: one test's switches must not reach the next.
        localStorage.clear();
    });

    afterEach(() => {
        document.body.replaceChildren();
    });

    it('lists the servers under "Remote servers" with their state', () => {
        const ctx = context([view(1, 'connected'), view(2, 'error'), view(3, 'egress-blocked')]);
        const container = render([view(1, 'connected'), view(2, 'error'), view(3, 'egress-blocked')], ctx);
        expect(container.querySelector('.theia-mobile-mcp-attach-section-title')!.textContent).to.equal('Remote servers');
        const rows = Array.from(container.querySelectorAll('.theia-mobile-mcp-attach-remote-row'));
        expect(rows.map(row => row.querySelector('.theia-mobile-mcp-attach-server-name')!.textContent)).to.deep.equal(['Server 1', 'Server 2', 'Server 3']);
        expect(rows.map(row => row.querySelector('.theia-mobile-mcp-attach-server-hint')!.textContent)).to.deep.equal(['Connected', 'Error', 'Egress blocked']);
    });

    it('the switch attaches the server to this conversation and survives a repaint', () => {
        const views = [view(1, 'connected')];
        const ctx = context(views);
        const container = render(views, ctx);
        const toggle = container.querySelector<HTMLButtonElement>('button.theia-mobile-mcp-attach-remote-row')!;
        expect(toggle.getAttribute('aria-checked')).to.equal('false');

        toggle.click();

        expect(ctx.store.idsFor(SCOPE)).to.deep.equal([id(1)]);
        const repainted = container.querySelector<HTMLButtonElement>('button.theia-mobile-mcp-attach-remote-row')!;
        expect(repainted.getAttribute('aria-checked')).to.equal('true');
        repainted.click();
        expect(ctx.store.idsFor(SCOPE)).to.deep.equal([]);
    });

    it('tells the backend which servers the conversation uses after each switch', () => {
        const views = [view(1, 'connected')];
        const ctx = context(views);
        const synced: Array<[string, readonly string[]]> = [];
        const container = render(views, { ...ctx, syncAttachments: async (scope, ids) => { synced.push([scope, [...ids]]); } });
        container.querySelector<HTMLButtonElement>('button.theia-mobile-mcp-attach-remote-row')!.click();
        container.querySelector<HTMLButtonElement>('button.theia-mobile-mcp-attach-remote-row')!.click();
        expect(synced).to.deep.equal([[SCOPE, [id(1)]], [SCOPE, []]]);
    });

    it('puts the switch back when the backend refuses the change', async () => {
        const views = [view(1, 'connected')];
        const ctx = context(views);
        const container = render(views, { ...ctx, syncAttachments: async () => { throw new Error('refused'); } });
        container.querySelector<HTMLButtonElement>('button.theia-mobile-mcp-attach-remote-row')!.click();
        await flush();
        expect(ctx.store.idsFor(SCOPE)).to.deep.equal([]);
        expect(container.querySelector('button.theia-mobile-mcp-attach-remote-row')!.getAttribute('aria-checked')).to.equal('false');
    });

    it('has the mark of Settings, and offers to finish a sign-in that did not end', () => {
        const waiting = view(1, 'connecting', 'Notion', 'https://mcp.notion.com/mcp');
        const views = [{ ...waiting, status: { ...waiting.status, detail: 'awaiting-sign-in' } }, view(2, 'connecting')];
        const [notion, other] = Array.from(render(views, context(views)).querySelectorAll('.theia-mobile-mcp-attach-remote-row'));
        expect(notion.querySelector('.qaap-user-mcp-mark svg')).to.not.equal(null);
        expect(notion.querySelector('.theia-mobile-mcp-attach-server-hint')!.textContent).to.equal('Sign-in not finished');
        expect(notion.querySelector('.theia-mobile-mcp-attach-signin')!.textContent).to.equal('Sign in');
        expect(other.querySelector('.theia-mobile-mcp-attach-signin')).to.equal(null);
    });

    it('does not call a server that is signed in and idle unconnected', () => {
        const views = [view(1, 'disconnected')];
        const row = render(views, context(views)).querySelector<HTMLButtonElement>('button.theia-mobile-mcp-attach-remote-row')!;
        expect(row.disabled).to.equal(false);
        expect(row.querySelector('.theia-mobile-mcp-attach-server-hint')!.textContent).to.equal('Connects when used');
    });

    it('tells the composer of each switch, and of one the backend refused', async () => {
        const views = [view(1, 'connected')];
        const told: [string, boolean][] = [];
        let closed = 0;
        const container = render(views, {
            ...context(views), closeMenu: () => { closed++; }, onDidSwitch: (server, attached) => { told.push([server.name, attached]); }, syncAttachments: async () => { throw new Error('refused'); },
        });
        container.querySelector<HTMLButtonElement>('button.theia-mobile-mcp-attach-remote-row')!.click();
        await flush();
        expect(told).to.deep.equal([['Server 1', true], ['Server 1', false]]);
        expect(closed, 'one click is all it takes').to.equal(1);
    });

    it('takes the attachments the backend reports when the menu opens (the backend is the authority)', async () => {
        const ctx = context([view(1, 'connected')]);
        ctx.store.setAttached(SCOPE, id(7), true);
        const menuBody = document.createElement('div');
        document.body.append(menuBody);
        renderMobileMcpAttachView({
            menuBody,
            mcpOptions: { preferenceService: { get: () => ({}) } as never, userMcp: { ...ctx, loadAttachments: async () => [id(1)] } },
            onBack: () => undefined,
            onCloseMenu: () => undefined,
        });
        await flush();
        expect(ctx.store.idsFor(SCOPE)).to.deep.equal([id(1)]);
        expect(menuBody.querySelector('button.theia-mobile-mcp-attach-remote-row')!.getAttribute('aria-checked')).to.equal('true');
    });

    it('another conversation does not see the switch', () => {
        const views = [view(1, 'connected')];
        const ctx = context(views);
        ctx.store.setAttached(QaapUserMcpAttachmentStore.conversationScope('other'), id(1), true);
        const container = render(views, ctx);
        expect(container.querySelector('button.theia-mobile-mcp-attach-remote-row')!.getAttribute('aria-checked')).to.equal('false');
    });

    it('a server that is blocked, in error or in need of attention cannot be switched on', () => {
        const views = [view(1, 'error'), view(2, 'egress-blocked'), view(3, 'needs-attention'), view(4, 'disabled')];
        const container = render(views, context(views));
        for (const toggle of Array.from(container.querySelectorAll<HTMLButtonElement>('button.theia-mobile-mcp-attach-remote-row'))) {
            expect(toggle.disabled).to.equal(true);
        }
    });

    it('but an attached server can always be switched off, whatever its state', () => {
        const views = [view(1, 'error')];
        const ctx = context(views);
        ctx.store.setAttached(SCOPE, id(1), true);
        const toggle = render(views, ctx).querySelector<HTMLButtonElement>('button.theia-mobile-mcp-attach-remote-row')!;
        expect(toggle.disabled).to.equal(false);
        toggle.click();
        expect(ctx.store.idsFor(SCOPE)).to.deep.equal([]);
    });

    it('a server "always available" in Settings is on in every conversation: its row is checked, cannot be clicked and says so', () => {
        const base = view(1, 'connected');
        const views: QaapUserMcpServerView[] = [{ ...base, server: { ...base.server, attachMode: 'always' } }];
        const row = render(views, context(views)).querySelector<HTMLButtonElement>('button.theia-mobile-mcp-attach-remote-row')!;
        expect(row.getAttribute('aria-checked')).to.equal('true');
        expect(row.disabled).to.equal(true);
        const hints = Array.from(row.querySelectorAll('.theia-mobile-mcp-attach-server-hint')).map(hint => hint.textContent);
        expect(hints).to.include('Always on (Settings)');
    });

    it('a server that needs a sign-in offers Sign in instead of the switch; the click reaches the gateway', async () => {
        const views = [view(1, 'needs-sign-in')];
        const ctx = context(views);
        const container = render(views, ctx);
        expect(container.querySelector('button.theia-mobile-mcp-attach-remote-row')).to.equal(null);

        const button = container.querySelector<HTMLButtonElement>('.theia-mobile-mcp-attach-signin')!;
        expect(button.textContent).to.equal('Sign in');
        button.click();
        // Synchronous: the flow is started inside the click so it can reserve the window.
        expect(ctx.started).to.deep.equal([id(1)]);
        await flush();
    });

    it('shows the sign-in page as a link when the browser blocked the window (the button does not just vanish)', async () => {
        const views = [view(1, 'needs-sign-in')];
        const ctx = context(views, { outcome: 'blocked' });
        const container = render(views, ctx);

        container.querySelector<HTMLButtonElement>('.theia-mobile-mcp-attach-signin')!.click();
        await flush();

        const link = container.querySelector<HTMLAnchorElement>('a.theia-mobile-mcp-attach-signin')!;
        expect(link.getAttribute('href')).to.equal('https://auth.example.com/authorize?state=s');
        expect(link.rel).to.equal('noopener noreferrer');
        expect(link.target).to.equal('_blank');
        expect(link.textContent).to.equal('Open sign-in page');
        expect(container.querySelector('button.theia-mobile-mcp-attach-signin')).to.equal(null);
    });

    it('inserts server names as text, never as markup', () => {
        const views = [view(1, 'connected', '<img src=x onerror=alert(1)>')];
        const container = render(views, context(views));
        expect(container.querySelector('img')).to.equal(null);
        expect(container.querySelector('.theia-mobile-mcp-attach-server-name')!.textContent).to.equal('<img src=x onerror=alert(1)>');
    });

    it('filters by name or host', () => {
        const views = [view(1, 'connected', 'Fo', 'https://mcp.api.wajo.ai/fo'), view(2, 'connected', 'Linear', 'https://mcp.linear.app/mcp')];
        expect(filterUserMcpViews(views, 'wajo').map(item => item.server.name)).to.deep.equal(['Fo']);
        expect(filterUserMcpViews(views, 'LINEAR').map(item => item.server.name)).to.deep.equal(['Linear']);
        expect(filterUserMcpViews(views, '  ')).to.have.length(2);
    });

    it('renders nothing when there are no remote servers', () => {
        const container = render([], context([]));
        expect(container.children).to.have.length(0);
    });

    describe('inside the MCP menu', () => {
        it('shows the remote servers above the preference servers, and the empty text only when both are empty', async () => {
            const views = [view(1, 'connected')];
            const ctx = context(views);
            const menuBody = document.createElement('div');
            document.body.append(menuBody);
            renderMobileMcpAttachView({
                menuBody,
                mcpOptions: { preferenceService: { get: () => ({}) } as never, userMcp: ctx },
                onBack: () => undefined,
                onCloseMenu: () => undefined,
            });
            await flush();

            expect(menuBody.querySelector('.theia-mobile-mcp-attach-remote-row')).to.not.equal(null);
            expect(menuBody.querySelector('.theia-mobile-projects-sticky-composer-attach-menu-empty')).to.equal(null);
            expect(ctx.store.idsFor(SCOPE)).to.deep.equal([]);
        });

        it('says there are no servers when neither the gateway nor the preference has one', async () => {
            const ctx = context([]);
            const menuBody = document.createElement('div');
            document.body.append(menuBody);
            renderMobileMcpAttachView({
                menuBody,
                mcpOptions: { preferenceService: { get: () => ({}) } as never, userMcp: ctx },
                onBack: () => undefined,
                onCloseMenu: () => undefined,
            });
            await flush();
            expect(menuBody.querySelector('.theia-mobile-projects-sticky-composer-attach-menu-empty')!.textContent).to.equal('No MCP servers configured yet.');
        });

        it('keeps the saved attachments when the list of servers failed to load (no pruning against an empty list)', async () => {
            const ctx = context([], { loadFailed: true });
            ctx.store.setAttached(SCOPE, id(1), true);
            const menuBody = document.createElement('div');
            document.body.append(menuBody);
            renderMobileMcpAttachView({
                menuBody,
                mcpOptions: { preferenceService: { get: () => ({}) } as never, userMcp: ctx },
                onBack: () => undefined,
                onCloseMenu: () => undefined,
            });
            await flush();
            expect(ctx.store.idsFor(SCOPE)).to.deep.equal([id(1)]);
            // Persisted too: a new store reads the same saved switches.
            expect(new QaapUserMcpAttachmentStore().idsFor(SCOPE)).to.deep.equal([id(1)]);
        });

        it('forgets switches of servers that were removed', async () => {
            const ctx = context([view(1, 'connected')]);
            ctx.store.setAttached(SCOPE, id(1), true);
            ctx.store.setAttached(SCOPE, id(9), true);
            const menuBody = document.createElement('div');
            document.body.append(menuBody);
            renderMobileMcpAttachView({
                menuBody,
                mcpOptions: { preferenceService: { get: () => ({}) } as never, userMcp: ctx },
                onBack: () => undefined,
                onCloseMenu: () => undefined,
            });
            await flush();
            expect(ctx.store.idsFor(SCOPE)).to.deep.equal([id(1)]);
        });
    });
});
