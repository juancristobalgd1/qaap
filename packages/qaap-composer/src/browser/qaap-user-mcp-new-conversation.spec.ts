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
import { QaapUserMcpService } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-service';
import type { QaapUserMcpClient } from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-client';
import type {
    QaapUserMcpConnectionState,
    QaapUserMcpServerList,
    QaapUserMcpStatusEvent,
} from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileProjectsStickyComposerContextUi } from './mobile-projects-sticky-composer-context-ui';
import { renderMobileMcpAttachView } from './qaap-mobile-mcp-attach-menu';
import { createMobileUserMcpAttachContext } from './qaap-mobile-user-mcp-attach-section';

disableImportJSDOM();

const ID = '11111111-2222-4333-8444-555555555555';
const IDLE = '__qaap_agents_hub_idle__';

const flush = async (): Promise<void> => {
    for (let round = 0; round < 6; round++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
};

const listOf = (state: QaapUserMcpConnectionState, extra: { toolCount?: number } = {}): QaapUserMcpServerList => ({
    servers: [{
        server: {
            id: ID, alias: 'fo', name: 'Fo', transport: 'http', target: 'https://mcp.example.com/fo', headerNames: [], envNames: [],
            oauth: { hasClientSecret: false }, policy: 'ask', attachMode: 'conversation', enabled: true, createdAt: 1, updatedAt: 1,
        },
        status: { id: ID, state, ...extra, updatedAt: 1 },
    }],
});

describe('user MCP servers in a composer that has no conversation yet', () => {

    useSuiteJSDOM();

    beforeEach(() => {
        localStorage.clear();
    });

    afterEach(() => {
        document.body.replaceChildren();
    });

    function handlersFor(summaryId: string, projectId = 'p1'): { userMcpScope?: string } {
        const ui = new MobileProjectsStickyComposerContextUi({
            transcriptComposerSummary: { id: summaryId, cwd: '/repo' },
            transcriptComposerProject: { id: projectId },
        } as never);
        return ui.createTranscriptComposerAttachHandlers();
    }

    describe('the whole path: switch in the idle shell, no PUT, ids in the create', () => {
        it('the idle Agents shell keeps its switches in the project scope', () => {
            expect(handlersFor(IDLE).userMcpScope).to.equal('project:p1');
            expect(handlersFor('pending-new-chat-3').userMcpScope).to.equal('project:p1');
            expect(handlersFor('conv-7').userMcpScope).to.equal('conversation:conv-7');
        });

        it('flipping the switch there stores it locally and never calls the backend\'s conversation route', async () => {
            const puts: string[] = [];
            const gets: string[] = [];
            const store = new QaapUserMcpAttachmentStore();
            const client = {
                putAttachments: async (conversationId: string) => { puts.push(conversationId); return { serverIds: [] }; },
                getAttachments: async (conversationId: string) => { gets.push(conversationId); return { serverIds: [] }; },
            };
            const changes = new Emitter<void>();
            const views = listOf('connected').servers;
            const context = createMobileUserMcpAttachContext(
                handlersFor(IDLE).userMcpScope!,
                {
                    service: {
                        getViews: () => views, hasLoadFailed: () => false, ensureReady: async () => undefined, refresh: async () => undefined,
                        retainLive: () => Disposable.NULL, onDidChange: changes.event,
                    },
                    attachments: store,
                    connectFlow: { start: async () => ({ kind: 'connected', status: views[0].status }) },
                    client,
                },
            );
            expect(context.syncAttachments, 'no PUT before the conversation exists').to.equal(undefined);
            expect(context.loadAttachments).to.equal(undefined);

            const menuBody = document.createElement('div');
            document.body.append(menuBody);
            renderMobileMcpAttachView({
                menuBody,
                mcpOptions: { preferenceService: { get: () => ({}) } as never, userMcp: context },
                onBack: () => undefined,
                onCloseMenu: () => undefined,
            });
            await flush();
            menuBody.querySelector<HTMLButtonElement>('button.theia-mobile-mcp-attach-remote-row')!.click();
            await flush();

            // The switch stays on, in the project scope: this is what the create request reads.
            expect(menuBody.querySelector('button.theia-mobile-mcp-attach-remote-row')!.getAttribute('aria-checked')).to.equal('true');
            expect(store.idsFor('project:p1')).to.deep.equal([ID]);
            expect(puts).to.deep.equal([]);
            expect(gets).to.deep.equal([]);
        });

        it('an existing conversation does use the backend route, with the bare id (no scope prefix)', async () => {
            const puts: Array<[string, readonly string[]]> = [];
            const context = createMobileUserMcpAttachContext('conversation:conv-7', {
                service: { getViews: () => [], hasLoadFailed: () => false, ensureReady: async () => undefined, refresh: async () => undefined, retainLive: () => Disposable.NULL, onDidChange: new Emitter<void>().event },
                attachments: new QaapUserMcpAttachmentStore(),
                connectFlow: { start: async () => ({ kind: 'connected', status: listOf('connected').servers[0].status }) },
                client: {
                    putAttachments: async (conversationId, serverIds) => { puts.push([conversationId, serverIds]); return { serverIds: [...serverIds] }; },
                    getAttachments: async () => ({ serverIds: [ID] }),
                },
            });
            await context.syncAttachments!('conversation:conv-7', [ID]);
            expect(puts).to.deep.equal([['conv-7', [ID]]]);
            expect(await context.loadAttachments!('conversation:conv-7')).to.deep.equal([ID]);
        });
    });

    describe('the menu follows the sign-in without a reload', () => {
        function serviceWith(initial: QaapUserMcpConnectionState): {
            service: QaapUserMcpService;
            setState(state: QaapUserMcpConnectionState, toolCount?: number): void;
            emit(event: QaapUserMcpStatusEvent): void;
        } {
            let current = listOf(initial);
            const listeners: Array<(event: QaapUserMcpStatusEvent) => void> = [];
            const client = {
                migrate: async () => ({ imported: 0, alreadyImported: 0, kept: 0, failed: 0, movedNames: [] }),
                list: async () => current,
                subscribe: (listener: (event: QaapUserMcpStatusEvent) => void) => { listeners.push(listener); return { dispose: () => undefined }; },
            } as unknown as QaapUserMcpClient;
            return {
                service: new QaapUserMcpService(client),
                setState: (state, toolCount) => { current = listOf(state, { toolCount }); },
                emit: event => listeners.forEach(listener => listener(event)),
            };
        }

        const open = (service: QaapUserMcpService): HTMLElement => {
            const menuBody = document.createElement('div');
            document.body.append(menuBody);
            renderMobileMcpAttachView({
                menuBody,
                mcpOptions: {
                    preferenceService: { get: () => ({}) } as never,
                    userMcp: createMobileUserMcpAttachContext('project:p1', {
                        service,
                        attachments: new QaapUserMcpAttachmentStore(),
                        connectFlow: { start: async () => ({ kind: 'opened', status: listOf('connecting').servers[0].status, expiresAt: 1 }) },
                        client: { putAttachments: async () => ({ serverIds: [] }), getAttachments: async () => ({ serverIds: [] }) },
                    }),
                },
                onBack: () => undefined,
                onCloseMenu: () => undefined,
            });
            return menuBody;
        };
        const hint = (menuBody: HTMLElement): string | undefined => menuBody.querySelector('.theia-mobile-mcp-attach-remote-row .theia-mobile-mcp-attach-server-hint')?.textContent ?? undefined;

        it('an open menu turns "Needs sign-in" into "Connected" when the status event arrives', async () => {
            const harness = serviceWith('needs-sign-in');
            const menuBody = open(harness.service);
            await flush();
            expect(hint(menuBody)).to.equal('Needs sign-in');
            expect(menuBody.querySelector('.theia-mobile-mcp-attach-signin')).to.not.equal(null);

            harness.emit({ id: ID, status: { id: ID, state: 'connected', toolCount: 5, updatedAt: 2 } });

            expect(hint(menuBody)).to.equal('Connected');
            expect(menuBody.querySelector('.theia-mobile-mcp-attach-signin')).to.equal(null);
            expect(menuBody.querySelector('button.theia-mobile-mcp-attach-remote-row')).to.not.equal(null);
        });

        it('a menu opened AFTER the sign-in finished (no stream was open meanwhile) shows the new state', async () => {
            const harness = serviceWith('needs-sign-in');
            const first = open(harness.service);
            await flush();
            expect(hint(first)).to.equal('Needs sign-in');
            first.remove();

            harness.setState('connected', 5); // the callback completed while the menu was closed
            const second = open(harness.service);
            await flush();

            expect(hint(second)).to.equal('Connected');
        });
    });
});
