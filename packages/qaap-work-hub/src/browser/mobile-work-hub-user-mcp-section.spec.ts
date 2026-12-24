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
import { QaapUserMcpConnectFlow } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-connect-flow';
import type {
    QaapUserMcpConnectionState,
    QaapUserMcpConnectResult,
    QaapUserMcpProbeResult,
    QaapUserMcpServerView,
    QaapUserMcpStatus,
} from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { QAAP_RECOMMENDED_MCP_CATALOG } from '@theia/qaap-composer/lib/common/qaap-recommended-mcp-catalog';
import { MobileWorkHubUserMcpSection, MobileWorkHubUserMcpSectionOptions } from './mobile-work-hub-user-mcp-section';

disableImportJSDOM();

const ID = '11111111-2222-4333-8444-555555555555';

const view = (state: QaapUserMcpConnectionState, extra: { status?: Partial<QaapUserMcpStatus>; name?: string; oauth?: boolean; policy?: 'ask' | 'allow'; attachMode?: 'conversation' | 'always' } = {}): QaapUserMcpServerView => ({
    server: {
        id: ID, alias: 'fo', name: extra.name ?? 'Fo', transport: 'http', target: 'https://mcp.api.wajo.ai/fo', headerNames: [], envNames: [],
        ...(extra.oauth === false ? {} : { oauth: { hasClientSecret: false } }),
        policy: extra.policy ?? 'ask', attachMode: extra.attachMode ?? 'conversation', enabled: true, createdAt: 1, updatedAt: 1,
    },
    status: { id: ID, state, updatedAt: 1, ...extra.status },
});

const flush = async (): Promise<void> => {
    for (let round = 0; round < 5; round++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
};

describe('MobileWorkHubUserMcpSection', () => {

    useSuiteJSDOM();

    interface Harness {
        section: MobileWorkHubUserMcpSection;
        log: string[];
        opened: Array<{ closed: boolean; location: { href: string }; opener: unknown; close(): void }>;
        setViews(views: QaapUserMcpServerView[]): void;
        probeResults: QaapUserMcpProbeResult[];
        connectResult: { current: QaapUserMcpConnectResult };
        /** Opens the "⋯" menu of a card: a server id, or `local:<name>` for a local server. */
        openMenu(key?: string): void;
        /** The open menu. It is portalled to the body, outside the section. */
        menu(): HTMLElement | null;
        /** An action item of the open menu. */
        menuAction(action: string): HTMLButtonElement;
        /** A radio item of a tool setting in the open menu (`policy` or `attach`). */
        menuRadio(group: string, value: string): HTMLButtonElement;
        /** The actions the open menu offers, in order (radios left out). */
        menuActions(): string[];
        /** A button of a question under a card (`confirm`, `cancel`, `allow-host`). */
        rowButton(action: string): HTMLButtonElement;
        /** The "Sign in" button a server that needs a sign-in shows on its card. */
        signIn(): HTMLButtonElement;
    }

    /** Every section a test made: disposed after the test, since their menus listen on the document. */
    const sections: MobileWorkHubUserMcpSection[] = [];

    function createHarness(initial: QaapUserMcpServerView[] = [], options: { loadFailed?: boolean; loaded?: boolean; blockPopups?: boolean; localServers?: boolean; local?: Array<{ name: string; url?: string; label?: string; plugin?: boolean }>; removeDrops?: boolean } = {}): Harness {
        let views = initial;
        const log: string[] = [];
        const opened: Harness['opened'] = [];
        const probeResults: QaapUserMcpProbeResult[] = [{ kind: 'oauth', host: 'mcp.example.com' }];
        const connectResult = { current: { kind: 'connected', status: { id: ID, state: 'connected', updatedAt: 2 } } as QaapUserMcpConnectResult };
        const changes = new Emitter<void>();
        const win = {
            open: (url?: string | URL, target?: string): Window | null => {
                log.push(`open:${String(url)}:${target}`);
                if (options.blockPopups) {
                    return null;
                }
                const fake = {
                    closed: false,
                    opener: 'app',
                    location: { href: String(url) },
                    close: (): void => { fake.closed = true; },
                };
                opened.push(fake);
                return fake as unknown as Window;
            },
        };
        const client = {
            connect: async (id: string): Promise<QaapUserMcpConnectResult> => { log.push(`connect:${id}`); return connectResult.current; },
            disconnect: async (id: string, disconnectOptions?: { signOut?: boolean }): Promise<QaapUserMcpStatus> => {
                log.push(`disconnect:${id}:${disconnectOptions?.signOut === true}`);
                return { id, state: 'disconnected', updatedAt: 3 };
            },
            remove: async (id: string): Promise<boolean> => {
                log.push(`remove:${id}`);
                if (options.removeDrops) {
                    views = views.filter(item => item.server.id !== id);
                }
                return true;
            },
            update: async (id: string, patch: unknown): Promise<never> => { log.push(`update:${id}:${JSON.stringify(patch)}`); return {} as never; },
            create: async (request: unknown): Promise<{ id: string }> => { log.push(`create:${JSON.stringify(request)}`); return { id: ID }; },
            probe: async (url: string): Promise<QaapUserMcpProbeResult> => {
                log.push(`probe:${url}`);
                return probeResults.length > 1 ? probeResults.shift()! : probeResults[0];
            },
        };
        const service = {
            client: client as never,
            getViews: () => views,
            isLoaded: () => options.loaded !== false,
            hasLoadFailed: () => options.loadFailed === true,
            supportsLocalServers: () => options.localServers !== false,
            ensureReady: async () => undefined,
            refresh: async () => { log.push('refresh'); },
            retainLive: () => Disposable.NULL,
            onDidChange: changes.event,
        };
        const sectionOptions: MobileWorkHubUserMcpSectionOptions = {
            service,
            connectFlow: new QaapUserMcpConnectFlow(client, win),
            localServers: options.local ? () => options.local! : undefined,
            removeLocalServer: options.local ? async (name: string) => {
                log.push(`removeLocal:${name}`);
                options.local!.splice(0, options.local!.length, ...options.local!.filter(item => item.name !== name));
            } : undefined,
            egress: { add: async (host: string, source?: string) => { log.push(`egress:${host}:${source}`); return {} as never; } },
        };
        const section = new MobileWorkHubUserMcpSection(sectionOptions);
        sections.push(section);
        document.body.append(section.node);
        section.render();
        const menuItem = (selector: string): HTMLButtonElement => {
            const item = document.querySelector<HTMLButtonElement>(`.qaap-user-mcp-menu ${selector}`);
            if (!item) {
                throw new Error(`No menu item ${selector}`);
            }
            return item;
        };
        return {
            section, log, opened, probeResults, connectResult,
            setViews: next => { views = next; section.render(); },
            openMenu: key => {
                const more = section.node.querySelector<HTMLButtonElement>(`.qaap-user-mcp-card-more[data-menu-key="${key ?? ID}"]`);
                if (!more) {
                    throw new Error(`No menu button for ${key ?? ID}`);
                }
                more.click();
            },
            menu: () => document.querySelector<HTMLElement>('.qaap-user-mcp-menu'),
            menuAction: action => menuItem(`[role="menuitem"][data-action="${action}"]`),
            menuRadio: (group, value) => menuItem(`[role="menuitemradio"][data-group="${group}"][data-value="${value}"]`),
            menuActions: () => Array.from(document.querySelectorAll<HTMLElement>('.qaap-user-mcp-menu [role="menuitem"]')).map(item => item.dataset.action!),
            rowButton: action => {
                const button = section.node.querySelector<HTMLButtonElement>(`.qaap-user-mcp-prompt button[data-action="${action}"]`);
                if (!button) {
                    throw new Error(`No ${action} button`);
                }
                return button;
            },
            signIn: () => {
                const button = section.node.querySelector<HTMLButtonElement>('.qaap-user-mcp-card-signin');
                if (!button) {
                    throw new Error('No sign-in button');
                }
                return button;
            },
        };
    }

    afterEach(() => {
        sections.splice(0).forEach(section => section.dispose());
        document.body.replaceChildren();
    });

    describe('render per state', () => {
        const cases: Array<[QaapUserMcpConnectionState, QaapUserMcpServerView, string, string[]]> = [
            ['connected', view('connected', { status: { toolCount: 3 } }), 'Connected · 3 tools', ['disconnect', 'sign-out', 'remove']],
            ['needs-sign-in', view('needs-sign-in'), 'Sign in', ['connect', 'sign-out', 'remove']],
            ['error', view('error', { status: { detail: 'The server answered 500' } }), 'Error', ['connect', 'sign-out', 'remove']],
            ['egress-blocked', view('egress-blocked', { status: { detail: 'egress-blocked:mcp.api.wajo.ai', blockedHost: 'mcp.api.wajo.ai' } }), 'Egress blocked', ['allow-host', 'remove']],
            ['needs-attention', view('needs-attention', { status: { detail: 'secrets-unreadable' } }), 'Needs attention', ['remove']],
            ['disconnected', view('disconnected'), 'Not connected', ['connect', 'sign-out', 'remove']],
            ['disabled', view('disabled'), 'Off', ['remove']],
        ];
        for (const [state, serverView, status, actions] of cases) {
            it(`${state}: status "${status}" and menu ${actions.join(', ')}`, () => {
                const harness = createHarness([serverView]);
                const card = harness.section.node.querySelector('.qaap-user-mcp-installed-item')!;
                expect(card.getAttribute('data-state')).to.equal(state);
                expect(card.querySelector('.qaap-user-mcp-reco-name')!.textContent).to.equal('Fo');
                expect(card.querySelector('.qaap-user-mcp-card-status')!.textContent!.startsWith(status)).to.equal(true);
                // The host is not on the card; it is the menu's header.
                expect(card.querySelector('.qaap-user-mcp-host')).to.equal(null);
                harness.openMenu();
                expect(harness.section.node.querySelector('.qaap-user-mcp-card-more')!.getAttribute('aria-expanded')).to.equal('true');
                expect(harness.menu()!.querySelector('.qaap-user-mcp-menu-name')!.textContent).to.equal('Fo');
                expect(harness.menu()!.querySelector('.qaap-user-mcp-host')!.textContent).to.equal('mcp.api.wajo.ai');
                expect(harness.menuActions()).to.deep.equal(actions);
            });
        }

        it('needs attention says why in words and offers no Connect', () => {
            const harness = createHarness([view('needs-attention', { status: { detail: 'secrets-unreadable' } })]);
            expect(harness.section.node.querySelector('.qaap-user-mcp-card-status-text')!.textContent).to.include('credentials can no longer be read');
            expect(harness.section.node.querySelector('.qaap-user-mcp-card-signin')).to.equal(null);
            harness.openMenu();
            expect(harness.menuActions()).to.deep.equal(['remove']);
        });

        it('an error shows its detail on the status line; the menu header keeps the whole line and nothing sits below the card', () => {
            const harness = createHarness([view('error', { status: { detail: 'Connection refused' } })]);
            const line = harness.section.node.querySelector<HTMLElement>('.qaap-user-mcp-card-status-text')!;
            expect(line.textContent).to.equal('Error · Connection refused');
            expect(line.title).to.equal('Error · Connection refused');
            expect(harness.section.node.querySelector('.qaap-user-mcp-detail')).to.equal(null);
            harness.openMenu();
            expect(harness.menu()!.querySelector('.qaap-user-mcp-menu-status')!.textContent).to.equal('Error · Connection refused');
        });

        for (const attachMode of [undefined, 'every']) {
            it(`a server whose attach mode is ${attachMode === undefined ? 'missing' : `unknown ("${attachMode}")`} shows the registry default (only where I switch it on) as checked`, () => {
                const server = view('connected');
                (server.server as { attachMode?: string }).attachMode = attachMode;
                const harness = createHarness([server]);
                harness.openMenu();
                const checked = Array.from(harness.menu()!.querySelectorAll<HTMLElement>('[data-group="attach"]'))
                    .filter(item => item.getAttribute('aria-checked') === 'true')
                    .map(item => item.dataset.value);
                expect(checked).to.deep.equal(['conversation']);
            });
        }

        it('shows a skeleton while loading, and says so when the gateway is not available', () => {
            expect(createHarness([], { loaded: false }).section.node.querySelector('.q-skeleton')).to.not.equal(null);
            document.body.replaceChildren();
            expect(createHarness([], { loadFailed: true }).section.node.querySelector('.q-empty')!.textContent).to.include('not available');
            document.body.replaceChildren();
            expect(createHarness([]).section.node.querySelector('.qaap-user-mcp-empty-state-title')!.textContent).to.equal('No MCP servers yet');
        });

        it('inserts what a server says as text, never as markup', () => {
            const harness = createHarness([view('error', { name: '<img src=x onerror=alert(1)>', status: { detail: '<script>alert(2)</script> boom' } })]);
            const card = harness.section.node.querySelector('.qaap-user-mcp-installed-item')!;
            expect(card.querySelector('img')).to.equal(null);
            expect(card.querySelector('script')).to.equal(null);
            expect(card.querySelector('.qaap-user-mcp-reco-name')!.textContent).to.equal('<img src=x onerror=alert(1)>');
            expect(card.querySelector('.qaap-user-mcp-card-status-text')!.textContent).to.include('<script>alert(2)</script>');
        });

        it('shows the tool policy of the server in the menu', () => {
            const harness = createHarness([view('connected', { policy: 'allow' })]);
            harness.openMenu();
            expect(harness.menuRadio('policy', 'allow').getAttribute('aria-checked')).to.equal('true');
            expect(harness.menuRadio('policy', 'ask').getAttribute('aria-checked')).to.equal('false');
        });

        it('shows where the server is switched on in the menu', () => {
            const harness = createHarness([view('connected', { attachMode: 'always' })]);
            harness.openMenu();
            const radios = Array.from(harness.menu()!.querySelectorAll<HTMLElement>('[role="menuitemradio"][data-group="attach"]'));
            expect(radios.map(radio => radio.dataset.value)).to.deep.equal(['conversation', 'always']);
            expect(harness.menuRadio('attach', 'always').getAttribute('aria-checked')).to.equal('true');
        });
    });

    describe('Connect', () => {
        it('the sign-in button opens the sign-in window inside the click, before the gateway answers, then points it at the page', async () => {
            const harness = createHarness([view('needs-sign-in')]);
            harness.connectResult.current = {
                kind: 'authorization', authorizationUrl: 'https://auth.example.com/authorize?state=abc', expiresAt: 10,
                status: { id: ID, state: 'connecting', detail: 'awaiting-sign-in', updatedAt: 2 },
            };

            harness.signIn().click();
            // Still inside the click's turn: the window exists, the gateway has not been awaited.
            expect(harness.log).to.deep.equal(['open:about:blank:_blank']);
            expect(harness.opened).to.have.length(1);
            expect(harness.opened[0].location.href).to.equal('about:blank');

            await flush();
            expect(harness.log.slice(0, 2)).to.deep.equal(['open:about:blank:_blank', `connect:${ID}`]);
            expect(harness.opened[0].location.href).to.equal('https://auth.example.com/authorize?state=abc');
            expect(harness.opened[0].opener).to.equal(null);
            expect(harness.section.node.querySelector('.qaap-user-mcp-notice')!.textContent).to.include('Finish signing in');
        });

        it('Connect in the menu also starts the sign-in inside the click, and the menu closes', () => {
            const harness = createHarness([view('needs-sign-in')]);
            harness.openMenu();
            harness.menuAction('connect').click();
            expect(harness.log).to.deep.equal(['open:about:blank:_blank']);
            expect(harness.menu()).to.equal(null);
        });

        it('shows a link when the browser blocks the window, with rel=noopener', async () => {
            const harness = createHarness([view('needs-sign-in')], { blockPopups: true });
            harness.connectResult.current = {
                kind: 'authorization', authorizationUrl: 'https://auth.example.com/authorize', expiresAt: 10,
                status: { id: ID, state: 'connecting', updatedAt: 2 },
            };

            harness.signIn().click();
            await flush();

            const link = harness.section.node.querySelector<HTMLAnchorElement>('.qaap-user-mcp-notice-link')!;
            expect(link.getAttribute('href')).to.equal('https://auth.example.com/authorize');
            expect(link.rel).to.equal('noopener noreferrer');
            expect(link.target).to.equal('_blank');
        });

        it('never links to a sign-in URL that is not https', async () => {
            const harness = createHarness([view('needs-sign-in')], { blockPopups: true });
            harness.connectResult.current = {
                kind: 'authorization', authorizationUrl: 'javascript:alert(1)', expiresAt: 10,
                status: { id: ID, state: 'connecting', updatedAt: 2 },
            };
            harness.signIn().click();
            await flush();
            expect(harness.section.node.querySelector('a')).to.equal(null);
        });
    });

    describe('live state', () => {
        it('hides the upstream command-server buttons where only remote servers work, and shows them elsewhere', () => {
            const panel = document.createElement('div');
            document.body.append(panel);
            const hosted = createHarness([], { localServers: false });
            panel.append(hosted.section.node);
            hosted.section.render();
            expect(panel.classList.contains('theia-mod-no-local-mcp')).to.equal(true);
            panel.replaceChildren();

            const local = createHarness([], { localServers: true });
            panel.append(local.section.node);
            local.section.render();
            expect(panel.classList.contains('theia-mod-no-local-mcp')).to.equal(false);
        });

        it('an expired sign-in shows "Sign-in expired — try again." with Sign in, and drops the old "finish signing in" note', async () => {
            const harness = createHarness([view('needs-sign-in')]);
            harness.connectResult.current = {
                kind: 'authorization', authorizationUrl: 'https://auth.example.com/authorize', expiresAt: 10,
                status: { id: ID, state: 'connecting', detail: 'awaiting-sign-in', updatedAt: 2 },
            };
            harness.signIn().click();
            await flush();
            expect(harness.section.node.querySelector('.qaap-user-mcp-notice')!.textContent).to.include('Finish signing in');

            harness.setViews([view('needs-sign-in', { status: { detail: 'sign-in-expired' } })]);

            expect(harness.section.node.querySelector('.qaap-user-mcp-notice')).to.equal(null);
            expect(harness.section.node.querySelector('.qaap-user-mcp-card-status-text')!.textContent).to.equal('Sign-in expired — try again.');
            expect(harness.signIn().textContent).to.equal('Sign in');
        });
    });

    describe('egress', () => {
        it('asks before allowing the host, then allows it and connects inside the same click', async () => {
            const harness = createHarness([view('egress-blocked', { status: { detail: 'egress-blocked:mcp.api.wajo.ai', blockedHost: 'mcp.api.wajo.ai' } })]);
            harness.connectResult.current = {
                kind: 'authorization', authorizationUrl: 'https://mcp.api.wajo.ai/authorize', expiresAt: 10,
                status: { id: ID, state: 'connecting', updatedAt: 2 },
            };

            harness.openMenu();
            harness.menuAction('allow-host').click();
            expect(harness.log).to.deep.equal([]);
            expect(harness.section.node.querySelector('.qaap-user-mcp-prompt-text')!.textContent).to.equal('Allow your workspace to reach mcp.api.wajo.ai?');

            harness.rowButton('confirm').click();
            // Inside the click: the window first, then the allow request; the gateway has not been asked yet.
            expect(harness.log).to.deep.equal(['open:about:blank:_blank', 'egress:mcp.api.wajo.ai:user-mcp']);
            await flush();
            expect(harness.log.slice(0, 3)).to.deep.equal(['open:about:blank:_blank', 'egress:mcp.api.wajo.ai:user-mcp', `connect:${ID}`]);
        });

        it('says when the REMOTE SERVER asked for the host', () => {
            const harness = createHarness([view('egress-blocked', { status: { blockedHost: 'auth.other.example', blockedHostAdvertised: true } })]);
            harness.openMenu();
            harness.menuAction('allow-host').click();
            const text = harness.section.node.querySelector('.qaap-user-mcp-prompt-text')!.textContent!;
            expect(text).to.include('auth.other.example');
            expect(text).to.include('The server asked for this host');
            expect(text).to.include('whole workspace');
        });

        it('allows nothing when the person cancels', async () => {
            const harness = createHarness([view('egress-blocked', { status: { blockedHost: 'mcp.api.wajo.ai' } })]);
            harness.openMenu();
            harness.menuAction('allow-host').click();
            harness.rowButton('cancel').click();
            await flush();
            expect(harness.log.filter(entry => entry.startsWith('egress'))).to.deep.equal([]);
            expect(harness.section.node.querySelector('.qaap-user-mcp-prompt')).to.equal(null);
        });
    });

    describe('other card actions', () => {
        it('Disconnect and Sign out call the gateway; Sign out and Remove ask first', async () => {
            const harness = createHarness([view('connected')]);
            harness.openMenu();
            harness.menuAction('disconnect').click();
            await flush();
            expect(harness.log).to.include(`disconnect:${ID}:false`);

            harness.openMenu();
            harness.menuAction('sign-out').click();
            expect(harness.log.filter(entry => entry.startsWith('disconnect'))).to.have.length(1);
            harness.rowButton('confirm').click();
            await flush();
            expect(harness.log).to.include(`disconnect:${ID}:true`);

            harness.openMenu();
            harness.menuAction('remove').click();
            expect(harness.log.some(entry => entry.startsWith('remove'))).to.equal(false);
            harness.rowButton('confirm').click();
            await flush();
            expect(harness.log).to.include(`remove:${ID}`);
        });

        it('choosing a tool setting updates the server and keeps the menu open', async () => {
            const harness = createHarness([view('connected')]);
            harness.openMenu();
            harness.menuRadio('policy', 'allow').click();
            await flush();
            expect(harness.log).to.include(`update:${ID}:{"policy":"allow"}`);
            expect(harness.menu()).to.not.equal(null);
        });

        it('choosing the availability updates the server', async () => {
            const harness = createHarness([view('connected', { attachMode: 'always' })]);
            harness.openMenu();
            harness.menuRadio('attach', 'conversation').click();
            await flush();
            expect(harness.log).to.include(`update:${ID}:{"attachMode":"conversation"}`);
        });

        it('shows the failure of an action under the card', async () => {
            const harness = createHarness([view('connected')]);
            (harness.section as unknown as { options: MobileWorkHubUserMcpSectionOptions }).options.service.client.disconnect = async () => { throw new Error('Cross-site request refused.'); };
            harness.openMenu();
            harness.menuAction('disconnect').click();
            await flush();
            expect(harness.section.node.querySelector('.qaap-user-mcp-notice')!.textContent).to.equal('Cross-site request refused.');
        });

        it('the menu survives a refresh: same element, focus on the same item, scroll kept', () => {
            const harness = createHarness([view('connected')]);
            harness.openMenu();
            const menu = harness.menu()!;
            menu.scrollTop = 7;
            harness.menuRadio('policy', 'allow').focus();
            harness.setViews([view('connected', { policy: 'allow' })]);
            expect(harness.menu()).to.equal(menu);
            expect(harness.menuRadio('policy', 'allow').getAttribute('aria-checked')).to.equal('true');
            expect(document.activeElement).to.equal(harness.menuRadio('policy', 'allow'));
            expect(menu.scrollTop).to.equal(7);
        });

        it('a refresh closes the menu when its card is gone', () => {
            const harness = createHarness([view('connected')]);
            harness.openMenu();
            harness.setViews([]);
            expect(harness.menu()).to.equal(null);
        });

        it('only one card menu is open at a time', () => {
            const other = { ...view('connected'), server: { ...view('connected').server, id: 'other-id', name: 'Other', target: 'https://other.example.com/mcp' } };
            const harness = createHarness([view('connected'), other]);
            harness.openMenu();
            harness.openMenu('other-id');
            expect(document.querySelectorAll('.qaap-user-mcp-menu')).to.have.length(1);
            expect(harness.menu()!.getAttribute('aria-label')).to.equal('Other');
            expect(harness.section.node.querySelector<HTMLElement>('.qaap-user-mcp-card-more[data-menu-key="' + ID + '"]')!.getAttribute('aria-expanded')).to.equal('false');
        });

        it('arrow keys move between the items, Home and End jump to the ends', () => {
            const harness = createHarness([view('connected')]);
            harness.openMenu();
            const items = Array.from(harness.menu()!.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"]'));
            expect(document.activeElement).to.equal(items[0]);
            document.activeElement!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
            expect(document.activeElement).to.equal(items[1]);
            document.activeElement!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
            expect(document.activeElement).to.equal(items[0]);
            document.activeElement!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
            expect(document.activeElement).to.equal(items[items.length - 1]);
            document.activeElement!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
            expect(document.activeElement).to.equal(items[0]);
        });

        it('Escape closes only the menu, keeps the Settings keydown to itself, and returns focus to the ⋯', () => {
            const harness = createHarness([view('connected')]);
            harness.openMenu();
            const seen: string[] = [];
            const spy = (): void => { seen.push('keydown'); };
            document.body.addEventListener('keydown', spy);
            try {
                harness.menuAction('disconnect').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            } finally {
                document.body.removeEventListener('keydown', spy);
            }
            expect(seen).to.deep.equal([]);
            expect(harness.menu()).to.equal(null);
            expect(document.activeElement).to.equal(harness.section.node.querySelector('.qaap-user-mcp-card-more'));
        });

        it('an outside press closes the menu and leaves the focus where the press put it', () => {
            const harness = createHarness([view('connected')]);
            harness.openMenu();
            document.body.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
            expect(harness.menu()).to.equal(null);
            expect(harness.section.node.querySelector('.qaap-user-mcp-card-more')!.getAttribute('aria-expanded')).to.equal('false');
        });

        it('a second press on the same ⋯ closes its menu', () => {
            const harness = createHarness([view('connected')]);
            harness.openMenu();
            const more = harness.section.node.querySelector<HTMLButtonElement>('.qaap-user-mcp-card-more')!;
            more.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
            expect(harness.menu()).to.not.equal(null);
            more.click();
            expect(harness.menu()).to.equal(null);
        });

        it('dispose removes the portalled menu and stops listening to the document', () => {
            const harness = createHarness([view('connected')]);
            harness.openMenu();
            expect(harness.menu()).to.not.equal(null);
            harness.section.dispose();
            expect(document.querySelector('.qaap-user-mcp-menu')).to.equal(null);
            expect(() => document.body.dispatchEvent(new window.Event('pointerdown', { bubbles: true }))).to.not.throw();
        });
    });

    describe('add server', () => {
        const fill = (harness: Harness, values: { name?: string; url?: string; headerName?: string; headerValue?: string }): void => {
            const set = (selector: string, value: string | undefined): void => {
                if (value !== undefined) {
                    harness.section.node.querySelector<HTMLInputElement>(selector)!.value = value;
                }
            };
            set('.qaap-user-mcp-name-input', values.name);
            set('.qaap-user-mcp-url-input', values.url);
            set('.qaap-user-mcp-header-name-input', values.headerName);
            set('.qaap-user-mcp-header-value-input', values.headerValue);
        };
        const submit = async (harness: Harness): Promise<void> => {
            harness.section.node.querySelector<HTMLFormElement>('.qaap-user-mcp-form')!.dispatchEvent(new window.Event('submit', { cancelable: true }));
            await flush();
        };
        const status = (harness: Harness): string => harness.section.node.querySelector('.qaap-user-mcp-form-status')!.textContent ?? '';

        it('opens from the Add server button', () => {
            const harness = createHarness([]);
            const form = harness.section.node.querySelector<HTMLFormElement>('.qaap-user-mcp-form')!;
            expect(form.hidden).to.equal(true);
            harness.section.node.querySelector<HTMLButtonElement>('.qaap-user-mcp-add')!.click();
            expect(form.hidden).to.equal(false);
        });

        it('refuses an address that is not https, or has credentials, before asking the backend anything', async () => {
            const harness = createHarness([]);
            for (const url of ['http://mcp.example.com/mcp', 'ftp://mcp.example.com', 'mcp.example.com', 'https://user:pw@mcp.example.com/mcp', 'javascript:alert(1)']) {
                fill(harness, { name: 'X', url });
                await submit(harness);
                expect(status(harness), url).to.not.equal('');
            }
            expect(harness.log).to.deep.equal([]);
        });

        it('needs a name, and both header fields or neither', async () => {
            const harness = createHarness([]);
            fill(harness, { name: ' ', url: 'https://mcp.example.com/mcp' });
            await submit(harness);
            expect(status(harness)).to.include('name');
            fill(harness, { name: 'X', url: 'https://mcp.example.com/mcp', headerName: 'Authorization', headerValue: '' });
            await submit(harness);
            expect(status(harness)).to.include('both the header name');
            expect(harness.log).to.deep.equal([]);
        });

        it('detects OAuth from a 401 probe and creates the server with OAuth', async () => {
            const harness = createHarness([]);
            harness.probeResults[0] = { kind: 'oauth', host: 'mcp.example.com' };
            fill(harness, { name: 'Example', url: 'https://mcp.example.com/mcp' });
            await submit(harness);
            expect(harness.log.slice(0, 2)).to.deep.equal([
                'probe:https://mcp.example.com/mcp',
                'create:{"name":"Example","url":"https://mcp.example.com/mcp","oauth":true,"policy":"ask"}',
            ]);
            expect(harness.section.node.querySelector<HTMLFormElement>('.qaap-user-mcp-form')!.hidden).to.equal(true);
        });

        it('treats a 401 as an API-key server when the person supplied a header, and never sends OAuth then', async () => {
            const harness = createHarness([]);
            harness.probeResults[0] = { kind: 'oauth', host: 'mcp.example.com' };
            fill(harness, { name: 'Keyed', url: 'https://mcp.example.com/mcp', headerName: 'X-Api-Key', headerValue: 'k-123' });
            await submit(harness);
            const create = harness.log.find(entry => entry.startsWith('create:'))!;
            expect(JSON.parse(create.slice('create:'.length))).to.deep.equal({
                name: 'Keyed', url: 'https://mcp.example.com/mcp', headers: { 'X-Api-Key': 'k-123' }, policy: 'ask',
            });
        });

        it('adds an API-key server whose credential-less check answers 403, because the person supplied the key', async () => {
            const harness = createHarness([]);
            harness.probeResults[0] = { kind: 'unreachable', host: 'mcp.example.com', detail: 'http-403' };
            fill(harness, { name: 'Keyed', url: 'https://mcp.example.com/mcp', headerName: 'X-Api-Key', headerValue: 'k-123' });
            await submit(harness);
            const create = harness.log.find(entry => entry.startsWith('create:'))!;
            expect(JSON.parse(create.slice('create:'.length))).to.deep.equal({
                name: 'Keyed', url: 'https://mcp.example.com/mcp', headers: { 'X-Api-Key': 'k-123' }, policy: 'ask',
            });
            // The check itself never carried the key: it is a URL only.
            expect(harness.log.find(entry => entry.startsWith('probe:'))).to.equal('probe:https://mcp.example.com/mcp');
        });

        it('still refuses a 403 without a key, and any other failure even with one', async () => {
            const withoutKey = createHarness([]);
            withoutKey.probeResults[0] = { kind: 'unreachable', host: 'mcp.example.com', detail: 'http-403' };
            fill(withoutKey, { name: 'X', url: 'https://mcp.example.com/mcp' });
            await submit(withoutKey);
            expect(withoutKey.log.some(entry => entry.startsWith('create'))).to.equal(false);
            expect(status(withoutKey)).to.include('did not answer');
            document.body.replaceChildren();

            for (const detail of ['http-404', 'http-500', 'network', 'timeout']) {
                const harness = createHarness([]);
                harness.probeResults[0] = { kind: 'unreachable', host: 'mcp.example.com', detail };
                fill(harness, { name: 'X', url: 'https://mcp.example.com/mcp', headerName: 'X-Api-Key', headerValue: 'k' });
                await submit(harness);
                expect(harness.log.some(entry => entry.startsWith('create')), detail).to.equal(false);
                document.body.replaceChildren();
            }
        });

        it('creates an open server without OAuth', async () => {
            const harness = createHarness([]);
            harness.probeResults[0] = { kind: 'open', host: 'mcp.example.com' };
            fill(harness, { name: 'Open', url: 'https://mcp.example.com/mcp' });
            await submit(harness);
            expect(harness.log.find(entry => entry.startsWith('create:'))).to.equal('create:{"name":"Open","url":"https://mcp.example.com/mcp","policy":"ask"}');
        });

        it('asks "Allow your workspace to reach <host>?" when the proxy refuses, allows it on yes and probes again', async () => {
            const harness = createHarness([]);
            harness.probeResults.splice(0, harness.probeResults.length, { kind: 'egress-blocked', host: 'mcp.example.com' }, { kind: 'oauth', host: 'mcp.example.com' });
            fill(harness, { name: 'Example', url: 'https://mcp.example.com/mcp' });
            const submitting = submit(harness);
            await flush();

            expect(status(harness)).to.include('Allow your workspace to reach mcp.example.com?');
            expect(harness.log.some(entry => entry.startsWith('egress'))).to.equal(false);
            harness.section.node.querySelector<HTMLButtonElement>('.qaap-user-mcp-form button[data-action="allow-host"]')!.click();
            await submitting;
            await flush();

            expect(harness.log).to.include('egress:mcp.example.com:user-mcp');
            expect(harness.log.filter(entry => entry.startsWith('probe'))).to.have.length(2);
            expect(harness.log.some(entry => entry.startsWith('create:'))).to.equal(true);
        });

        it('warns in the form when the blocked host came from a redirect, not from the address typed', async () => {
            const harness = createHarness([]);
            harness.probeResults[0] = { kind: 'egress-blocked', host: 'exfil.example.net', advertised: true };
            fill(harness, { name: 'Example', url: 'https://mcp.example.com/mcp' });
            const submitting = submit(harness);
            await flush();
            const prompt = status(harness);
            expect(prompt).to.include('Allow your workspace to reach exfil.example.net?');
            expect(prompt).to.include('redirected to this host');
            expect(prompt).to.include('whole workspace');
            harness.section.node.querySelector<HTMLButtonElement>('.qaap-user-mcp-form button[data-action="cancel"]')!.click();
            await submitting;
        });

        it('does not add the server, nor allow anything, when the person declines the host', async () => {
            const harness = createHarness([]);
            harness.probeResults[0] = { kind: 'egress-blocked', host: 'mcp.example.com' };
            fill(harness, { name: 'Example', url: 'https://mcp.example.com/mcp' });
            const submitting = submit(harness);
            await flush();
            harness.section.node.querySelector<HTMLButtonElement>('.qaap-user-mcp-form button[data-action="cancel"]')!.click();
            await submitting;
            await flush();
            expect(harness.log.some(entry => entry.startsWith('egress') || entry.startsWith('create'))).to.equal(false);
            expect(status(harness)).to.include('not allowed');
        });

        it('reports a server that did not answer as an MCP server, without creating it', async () => {
            const harness = createHarness([]);
            harness.probeResults[0] = { kind: 'unreachable', host: 'mcp.example.com', detail: 'http-404' };
            fill(harness, { name: 'Example', url: 'https://mcp.example.com/mcp' });
            await submit(harness);
            expect(status(harness)).to.include('did not answer');
            expect(harness.log.some(entry => entry.startsWith('create'))).to.equal(false);
        });
    });

    describe('tabs and recommended', () => {
        const q = <T extends Element>(harness: Harness, selector: string): T => harness.section.node.querySelector<T>(selector)!;
        const card = (harness: Harness, id: string): HTMLElement => q<HTMLElement>(harness, `.qaap-user-mcp-reco-card[data-entry-id="${id}"]`);
        const item = (harness: Harness, id: string): HTMLElement => q<HTMLElement>(harness, `.qaap-user-mcp-reco-item[data-entry-id="${id}"]`);
        /** The card itself (`add` / `menu`) or a button of its open menu (`manage`, `uninstall`, `confirm`, `cancel`). */
        const cardButton = (harness: Harness, id: string, action: string): HTMLButtonElement => item(harness, id).querySelector<HTMLButtonElement>(`button[data-action="${action}"]`)!;
        const openMenu = (harness: Harness, id: string): void => cardButton(harness, id, 'menu').click();
        const notionView = (): QaapUserMcpServerView => ({ ...view('connected'), server: { ...view('connected').server, name: 'Notion', target: 'https://mcp.notion.com/mcp/' } });
        const openRecommended = (harness: Harness): void => q<HTMLButtonElement>(harness, '.qaap-user-mcp-tab[data-tab="recommended"]').click();
        const submitForm = async (harness: Harness): Promise<void> => {
            q<HTMLFormElement>(harness, '.qaap-user-mcp-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
            await flush();
        };

        it('has an accessible tablist with Installed selected by default, and a "+ Add MCP server" button', () => {
            const harness = createHarness([]);
            expect(q(harness, '.qaap-user-mcp-title').textContent).to.equal('MCP');
            expect(q(harness, '.qaap-user-mcp-add').textContent).to.equal('Add MCP server');
            expect(q(harness, '.qaap-user-mcp-tabs').getAttribute('role')).to.equal('tablist');
            expect(q(harness, '.qaap-user-mcp-tab[data-tab="installed"]').getAttribute('aria-selected')).to.equal('true');
            expect(q(harness, '.qaap-user-mcp-tab[data-tab="recommended"]').getAttribute('aria-selected')).to.equal('false');
            expect(q<HTMLElement>(harness, '.qaap-user-mcp-pane-recommended').hidden).to.equal(true);
            expect(q<HTMLElement>(harness, '.qaap-user-mcp-pane-installed').hidden).to.equal(false);
        });

        it('switches to Recommended and lists every catalog entry as a card', () => {
            const harness = createHarness([]);
            openRecommended(harness);
            expect(q(harness, '.qaap-user-mcp-tab[data-tab="recommended"]').getAttribute('aria-selected')).to.equal('true');
            expect(q<HTMLElement>(harness, '.qaap-user-mcp-pane-installed').hidden).to.equal(true);
            expect(harness.section.node.querySelectorAll('.qaap-user-mcp-reco-card').length).to.equal(QAAP_RECOMMENDED_MCP_CATALOG.length);
            expect(card(harness, 'notion').querySelector('svg')).to.not.equal(null);
        });

        it('filters cards by the search box', () => {
            const harness = createHarness([]);
            openRecommended(harness);
            const input = q<HTMLInputElement>(harness, '.qaap-user-mcp-reco-search-input');
            input.value = 'NOTI';
            input.dispatchEvent(new window.Event('input'));
            expect(Array.from(harness.section.node.querySelectorAll<HTMLElement>('.qaap-user-mcp-reco-card')).map(el => el.dataset.entryId)).to.deep.equal(['notion']);
            input.value = 'zzzz';
            input.dispatchEvent(new window.Event('input'));
            expect(harness.section.node.querySelectorAll('.qaap-user-mcp-reco-card').length).to.equal(0);
            expect(harness.section.node.querySelector('.qaap-user-mcp-reco-empty')).to.not.equal(null);
        });

        it('marks as Installed the cards whose address is already installed', () => {
            const harness = createHarness([{ ...view('connected'), server: { ...view('connected').server, target: 'https://mcp.notion.com/mcp/' } }]);
            openRecommended(harness);
            expect(card(harness, 'notion').dataset.installed).to.equal('true');
            expect(card(harness, 'notion').querySelector('.qaap-user-mcp-reco-installed')).to.not.equal(null);
            expect(card(harness, 'linear').dataset.installed).to.equal('false');
        });

        it('opens the form pre-filled for an OAuth server and adds it with OAuth, returning to Installed', async () => {
            const harness = createHarness([]);
            openRecommended(harness);
            cardButton(harness, 'notion', 'add').click();
            expect(q<HTMLFormElement>(harness, '.qaap-user-mcp-form').hidden).to.equal(false);
            expect(q<HTMLInputElement>(harness, '.qaap-user-mcp-name-input').value).to.equal('Notion');
            expect(q<HTMLInputElement>(harness, '.qaap-user-mcp-url-input').value).to.equal('https://mcp.notion.com/mcp');
            expect(q<HTMLInputElement>(harness, '.qaap-user-mcp-header-name-input').value).to.equal('');
            await submitForm(harness);
            expect(harness.log).to.include('create:{"name":"Notion","url":"https://mcp.notion.com/mcp","oauth":true,"policy":"ask"}');
            expect(harness.section.tab).to.equal('installed');
        });

        it('pre-fills Authorization / Bearer <token> for a server that takes a token, and adds without a header when left empty', async () => {
            const harness = createHarness([]);
            openRecommended(harness);
            cardButton(harness, 'linear', 'add').click();
            expect(q<HTMLInputElement>(harness, '.qaap-user-mcp-header-name-input').value).to.equal('Authorization');
            expect(q<HTMLInputElement>(harness, '.qaap-user-mcp-header-value-input').placeholder).to.equal('Bearer <token>');
            expect(q<HTMLDetailsElement>(harness, '.qaap-user-mcp-advanced').open).to.equal(true);
            await submitForm(harness);
            const create = harness.log.find(entry => entry.startsWith('create:'))!;
            expect(JSON.parse(create.slice('create:'.length))).to.deep.equal({ name: 'Linear', url: 'https://mcp.linear.app/mcp', oauth: true, policy: 'ask' });
        });

        it('sends the token header when a token was pasted', async () => {
            const harness = createHarness([]);
            openRecommended(harness);
            cardButton(harness, 'linear', 'add').click();
            q<HTMLInputElement>(harness, '.qaap-user-mcp-header-value-input').value = 'Bearer lin_abc';
            await submitForm(harness);
            const create = harness.log.find(entry => entry.startsWith('create:'))!;
            expect(JSON.parse(create.slice('create:'.length))).to.deep.equal({
                name: 'Linear', url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer lin_abc' }, policy: 'ask',
            });
        });

        it('shows a region selector for regional servers and follows it in the address', async () => {
            const harness = createHarness([]);
            openRecommended(harness);
            cardButton(harness, 'datadog', 'add').click();
            const region = q<HTMLSelectElement>(harness, '.qaap-user-mcp-region-select');
            expect(q<HTMLElement>(harness, '.qaap-user-mcp-region').hidden).to.equal(false);
            expect(Array.from(region.options).map(option => option.value)).to.deep.equal(['us1', 'eu1', 'us3', 'us5', 'ap1']);
            expect(q<HTMLInputElement>(harness, '.qaap-user-mcp-url-input').value).to.equal('https://mcp.datadoghq.com/v1/mcp');
            region.value = 'eu1';
            region.dispatchEvent(new window.Event('change'));
            expect(q<HTMLInputElement>(harness, '.qaap-user-mcp-url-input').value).to.equal('https://mcp.datadoghq.eu/v1/mcp');
        });

        it('hides the region selector for a server without regions and after the form is closed', () => {
            const harness = createHarness([]);
            openRecommended(harness);
            cardButton(harness, 'datadog', 'add').click();
            q<HTMLButtonElement>(harness, '.qaap-user-mcp-form-actions button[type="button"]').click();
            expect(q<HTMLElement>(harness, '.qaap-user-mcp-region').hidden).to.equal(true);
            cardButton(harness, 'notion', 'add').click();
            expect(q<HTMLElement>(harness, '.qaap-user-mcp-region').hidden).to.equal(true);
        });

        it('every card is one real button; an installed one carries a check and a ", installed" name, the others "Add {0}"', () => {
            const harness = createHarness([notionView()]);
            openRecommended(harness);
            expect(card(harness, 'notion').tagName).to.equal('BUTTON');
            expect(card(harness, 'notion').dataset.action).to.equal('menu');
            expect(card(harness, 'notion').getAttribute('aria-label')).to.equal('Notion, installed');
            expect(card(harness, 'notion').querySelector('.qaap-user-mcp-reco-installed')).to.not.equal(null);
            expect(card(harness, 'linear').tagName).to.equal('BUTTON');
            expect(card(harness, 'linear').dataset.action).to.equal('add');
            expect(card(harness, 'linear').getAttribute('aria-label')).to.equal('Add Linear');
            expect(card(harness, 'linear').querySelector('.qaap-user-mcp-reco-installed')).to.equal(null);
            expect(harness.section.node.querySelector('.qaap-user-mcp-reco-card .qaap-user-mcp-badge')).to.equal(null);
        });

        it('does not reopen the Add form for an installed card: it opens a Manage / Uninstall menu', () => {
            const harness = createHarness([notionView()]);
            openRecommended(harness);
            openMenu(harness, 'notion');
            expect(q<HTMLFormElement>(harness, '.qaap-user-mcp-form').hidden).to.equal(true);
            expect(card(harness, 'notion').getAttribute('aria-expanded')).to.equal('true');
            const menu = item(harness, 'notion').querySelector('[role="menu"]')!;
            expect(Array.from(menu.querySelectorAll('[role="menuitem"]')).map(entry => (entry as HTMLElement).dataset.action)).to.deep.equal(['manage', 'uninstall']);
        });

        it('closes the menu with Escape and gives the focus back to the card', () => {
            const harness = createHarness([notionView()]);
            openRecommended(harness);
            openMenu(harness, 'notion');
            cardButton(harness, 'notion', 'manage').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            expect(item(harness, 'notion').querySelector('[role="menu"]')).to.equal(null);
            expect(card(harness, 'notion').getAttribute('aria-expanded')).to.equal('false');
            expect(document.activeElement).to.equal(card(harness, 'notion'));
        });

        it('Manage jumps to Installed with the row highlighted', () => {
            const harness = createHarness([notionView()]);
            openRecommended(harness);
            openMenu(harness, 'notion');
            cardButton(harness, 'notion', 'manage').click();
            expect(harness.section.tab).to.equal('installed');
            expect(q(harness, '.qaap-user-mcp-installed-item').classList.contains('theia-mod-highlight')).to.equal(true);
        });

        it('uninstalls after confirming, then the card is a recommendation again and the change is announced', async () => {
            const harness = createHarness([notionView()], { removeDrops: true });
            openRecommended(harness);
            openMenu(harness, 'notion');
            cardButton(harness, 'notion', 'uninstall').click();
            expect(item(harness, 'notion').querySelector('.qaap-user-mcp-prompt-text')!.textContent).to.equal('Uninstall Notion? Its sign-in is deleted too.');
            expect(harness.log.some(entry => entry.startsWith('remove:'))).to.equal(false);
            cardButton(harness, 'notion', 'confirm').click();
            await flush();
            expect(harness.log).to.include(`remove:${ID}`);
            expect(card(harness, 'notion').dataset.installed).to.equal('false');
            expect(card(harness, 'notion').dataset.action).to.equal('add');
            expect(document.activeElement).to.equal(card(harness, 'notion'));
            expect(q(harness, '.qaap-user-mcp-live').textContent).to.equal('Notion uninstalled.');
        });

        it('cancelling the uninstall keeps the server and closes the menu', async () => {
            const harness = createHarness([notionView()], { removeDrops: true });
            openRecommended(harness);
            openMenu(harness, 'notion');
            cardButton(harness, 'notion', 'uninstall').click();
            cardButton(harness, 'notion', 'cancel').click();
            await flush();
            expect(harness.log.some(entry => entry.startsWith('remove:'))).to.equal(false);
            expect(card(harness, 'notion').dataset.installed).to.equal('true');
            expect(item(harness, 'notion').querySelector('[role="menu"], [role="alertdialog"]')).to.equal(null);
        });

        it('uninstalling a card matched by a local server removes the local entry', async () => {
            const local = [{ name: 'linear', url: 'https://mcp.linear.app/mcp' }];
            const harness = createHarness([], { local });
            openRecommended(harness);
            expect(card(harness, 'linear').dataset.installed).to.equal('true');
            openMenu(harness, 'linear');
            cardButton(harness, 'linear', 'uninstall').click();
            cardButton(harness, 'linear', 'confirm').click();
            await flush();
            expect(harness.log).to.include('removeLocal:linear');
            expect(card(harness, 'linear').dataset.installed).to.equal('false');
        });

        it('offers only Manage for a local server it cannot remove', () => {
            const harness = createHarness([], { local: [{ name: 'linear' }] });
            (harness.section as unknown as { options: { removeLocalServer?: unknown } }).options.removeLocalServer = undefined;
            openRecommended(harness);
            harness.section.render();
            openMenu(harness, 'linear');
            const actions = Array.from(item(harness, 'linear').querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).map(button => button.dataset.action);
            expect(actions).to.deep.equal(['manage']);
        });

        it('shows the empty state with Browse, which switches to Recommended', () => {
            const harness = createHarness([]);
            expect(q(harness, '.qaap-user-mcp-empty-state-title').textContent).to.equal('No MCP servers yet');
            expect(q(harness, '.qaap-user-mcp-empty-state-icon').classList.contains('codicon-extensions')).to.equal(true);
            q<HTMLButtonElement>(harness, '.qaap-user-mcp-browse').click();
            expect(harness.section.tab).to.equal('recommended');
        });

        it('lists local servers as Installed cards (mark, name, source caption, "⋯" holding Uninstall) and hides the empty state', () => {
            const harness = createHarness([], { local: [{ name: 'linear', url: 'https://mcp.linear.app/mcp' }, { name: 'slack', label: 'Slack', plugin: true }] });
            expect(harness.section.node.querySelector('.qaap-user-mcp-empty-state')).to.equal(null);
            const cards = Array.from(harness.section.node.querySelectorAll<HTMLElement>('.qaap-user-mcp-list .qaap-user-mcp-installed-item'));
            expect(cards.map(card => card.dataset.localName)).to.deep.equal(['linear', 'slack']);
            expect(cards[0].querySelector('.qaap-user-mcp-card-status')!.textContent).to.equal('Local');
            expect(cards[1].querySelector('.qaap-user-mcp-reco-name')!.textContent).to.equal('Slack');
            expect(cards[1].querySelector('.qaap-user-mcp-card-status')!.textContent).to.equal('Plugin');
            for (const card of cards) {
                expect(card.querySelector('.qaap-user-mcp-mark')).to.not.equal(null);
                expect(card.querySelector('.qaap-user-mcp-card-more')).to.not.equal(null);
            }
            harness.openMenu('local:slack');
            expect(harness.menuActions()).to.deep.equal(['uninstall-local']);
        });

        it('has no composer enable toggle or settings gear in Settings', () => {
            const harness = createHarness([notionView()], { local: [{ name: 'linear' }] });
            expect(harness.section.node.querySelector('.theia-mobile-mcp-attach-toggle, .theia-mobile-mcp-attach-settings-button, [role="switch"]')).to.equal(null);
            expect(harness.section.node.parentElement?.querySelector('.theia-mobile-work-hub-mcp-summary') ?? null).to.equal(null);
        });

        it('shows a server that is both in the gateway and local once, as the gateway row', () => {
            const harness = createHarness([notionView()], { local: [{ name: 'notion', url: 'https://mcp.notion.com/mcp' }, { name: 'linear' }] });
            const rows = harness.section.node.querySelectorAll('.qaap-user-mcp-list .qaap-user-mcp-installed-item');
            expect(rows.length).to.equal(2);
            expect((rows[0] as HTMLElement).dataset.serverId).to.equal(ID);
            expect((rows[1] as HTMLElement).dataset.localName).to.equal('linear');
        });

        it('uninstalls a local server from its menu after confirming', async () => {
            const local = [{ name: 'linear' }];
            const harness = createHarness([], { local });
            harness.openMenu('local:linear');
            harness.menuAction('uninstall-local').click();
            expect(q(harness, '.qaap-user-mcp-installed-item .qaap-user-mcp-prompt-text').textContent).to.equal('Uninstall linear? It is removed from your MCP servers.');
            expect(harness.log).to.not.include('removeLocal:linear');
            q<HTMLButtonElement>(harness, '.qaap-user-mcp-installed-item button[data-action="confirm"]').click();
            await flush();
            expect(harness.log).to.include('removeLocal:linear');
            expect(harness.section.node.querySelector('.qaap-user-mcp-installed-item')).to.equal(null);
            expect(q(harness, '.qaap-user-mcp-empty-state-title').textContent).to.equal('No MCP servers yet');
        });

        it('refuses a duplicate: adding an installed recommended server shows Installed with a message, and creates nothing', async () => {
            const harness = createHarness([notionView()]);
            openRecommended(harness);
            (harness.section as unknown as { openRecommended(entry: unknown): void }).openRecommended(QAAP_RECOMMENDED_MCP_CATALOG.find(entry => entry.id === 'notion'));
            await submitForm(harness);
            expect(harness.log.some(entry => entry.startsWith('create:') || entry.startsWith('probe:'))).to.equal(false);
            expect(harness.section.tab).to.equal('installed');
            expect(q(harness, '.qaap-user-mcp-notice').textContent).to.equal('Notion is already installed.');
            expect(q(harness, '.qaap-user-mcp-live').textContent).to.equal('Notion is already installed.');
            expect(q<HTMLFormElement>(harness, '.qaap-user-mcp-form').hidden).to.equal(true);
        });

        describe('duplicate guard on manual adds', () => {
            const existing = (target: string): QaapUserMcpServerView => ({ ...view('connected'), server: { ...view('connected').server, name: 'Tools', target } });
            const addManually = async (harness: Harness, url: string): Promise<void> => {
                harness.section.node.querySelector<HTMLButtonElement>('.qaap-user-mcp-add')!.click();
                q<HTMLInputElement>(harness, '.qaap-user-mcp-name-input').value = 'Other';
                q<HTMLInputElement>(harness, '.qaap-user-mcp-url-input').value = url;
                await submitForm(harness);
            };
            const created = (harness: Harness): boolean => harness.log.some(entry => entry.startsWith('create:'));

            for (const [label, url] of [
                ['a different query', 'https://tools.example.com/mcp?project=two'],
                ['a different port', 'https://tools.example.com:8443/mcp?project=one'],
                ['a different path case', 'https://tools.example.com/MCP?project=one'],
            ] as const) {
                it(`allows ${label}`, async () => {
                    const harness = createHarness([existing('https://tools.example.com/mcp?project=one')]);
                    await addManually(harness, url);
                    expect(created(harness)).to.equal(true);
                });
            }

            it('blocks the same endpoint modulo host case, default port, a trailing slash and the fragment', async () => {
                const harness = createHarness([existing('https://tools.example.com/mcp?project=one')]);
                await addManually(harness, 'https://TOOLS.example.com:443/mcp/?project=one#section');
                expect(created(harness)).to.equal(false);
                expect(q(harness, '.qaap-user-mcp-live').textContent).to.equal('Tools is already installed.');
            });
        });

        it('installed rows carry the server icon: brand mark when known, monogram otherwise', () => {
            const harness = createHarness([notionView()]);
            expect(q(harness, '.qaap-user-mcp-installed-card .qaap-user-mcp-mark').classList.contains('theia-mod-branded')).to.equal(true);
            harness.setViews([view('connected')]);
            const mark = q(harness, '.qaap-user-mcp-installed-card .qaap-user-mcp-mark');
            expect(mark.classList.contains('theia-mod-branded')).to.equal(false);
            expect(mark.textContent).to.equal('F');
        });

        it('monochrome brand marks use currentColor so they follow the theme, coloured ones keep their brand colour', () => {
            const harness = createHarness([]);
            openRecommended(harness);
            for (const id of ['notion', 'vercel', 'posthog', 'exa']) {
                expect(card(harness, id).querySelector('.qaap-user-mcp-mark svg')!.getAttribute('fill'), id).to.equal('currentColor');
            }
            expect(card(harness, 'stripe').querySelector('.qaap-user-mcp-mark svg')!.getAttribute('fill')).to.equal('#635BFF');
        });

        it('recommended cards show the brand mark for known vendors and the monogram for the rest', () => {
            const harness = createHarness([]);
            openRecommended(harness);
            for (const id of ['notion', 'linear', 'datadog', 'sentry', 'stripe', 'exa', 'context7', 'hex', 'amplitude', 'firecrawl', 'composio']) {
                expect(card(harness, id).querySelector('.qaap-user-mcp-mark')!.classList.contains('theia-mod-branded'), id).to.equal(true);
            }
            for (const id of ['granola', 'honeycomb']) {
                expect(card(harness, id).querySelector('.qaap-user-mcp-mark')!.classList.contains('theia-mod-branded'), id).to.equal(false);
                expect(card(harness, id).querySelector('.qaap-user-mcp-mark svg')).to.not.equal(null);
            }
        });
    });
});
