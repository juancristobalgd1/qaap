// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { writeStoredAgentModel } from '@theia/qaap-shared-core/lib/common/qaap-agent-model-selection';
import { QaapUserMcpAttachmentStore } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-attachment-store';
import { MobileProjectsBackgroundTaskUi } from './mobile-projects-background-task-ui';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { localizeMissingCodingAgentMessage } from '@theia/qaap-shared-core/lib/common/qaap-agent-failure-message';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { beginNewTaskStartup, requestStopNewTaskStartup } from '../common/qaap-new-task-startup';
import { clearRememberedDirtyWorkspaceChoice } from './mobile-projects-workspace-dirty-dialog';
import { isTurnUserDecisionPending } from '@theia/qaap-shared-core/lib/common/qaap-turn-user-decision-wait';

disableImportJSDOM();

describe('MobileProjectsBackgroundTaskUi', () => {

    useSuiteJSDOM();

    function withAgentSnapshot(snapshot: {
        agents: Array<{ id: string; label: string; available: boolean }>;
        agentConfigured: boolean;
        defaultAgent?: string;
        qaiqInstalled: boolean;
        qaiqModels: [];
    }): MobileProjectsBackgroundTaskUi {
        const ui = new MobileProjectsBackgroundTaskUi({
            projects: [],
            preparedCwdByProjectId: new Map(),
            justAddedTaskId: undefined,
            agentsHubShellActive: false,
            projectsService: {} as never,
            delegate: {},
            transcriptSheetUi: {} as never,
            transcriptLiveUi: {} as never,
            shouldUseAgentsHubLanding: () => false,
            renderSubtitle: () => undefined,
            renderList: () => undefined,
            seedTranscriptOptimisticSubmit: () => undefined,
            syncWorkHubProjectSkillRoots: () => undefined,
        });
        ui.loadBackendAgentSnapshot = async () => snapshot;
        return ui;
    }

    it('allows an explicit local Codex selection when QAIQ is unavailable', async () => {
        const ui = withAgentSnapshot({
            agents: [{ id: 'codex', label: 'Codex', available: true }],
            agentConfigured: true,
            defaultAgent: 'codex',
            qaiqInstalled: false,
            qaiqModels: [],
        });

        expect(await ui.selectBackendConversationAgent('/repo', 'fix it', 'codex')).to.equal('codex');
    });

    it('accepts an explicit shell selection without waiting for the VPS agent catalog', async () => {
        const ui = withAgentSnapshot({
            agents: [],
            agentConfigured: false,
            qaiqInstalled: false,
            qaiqModels: [],
        });
        let catalogRead = false;
        ui.loadBackendAgentSnapshot = async () => {
            catalogRead = true;
            throw new Error('catalog should not be needed for shell');
        };

        expect(await ui.selectBackendConversationAgent('/repo', 'printf ok', '@shell')).to.equal('shell');
        expect(catalogRead).to.equal(false);
    });

    it('accepts an explicit builtin harness without waiting for the VPS agent catalog', async () => {
        const ui = withAgentSnapshot({
            agents: [],
            agentConfigured: false,
            qaiqInstalled: false,
            qaiqModels: [],
        });
        let catalogRead = false;
        ui.loadBackendAgentSnapshot = async () => {
            catalogRead = true;
            throw new Error('catalog should not be needed for an explicit harness');
        };

        expect(await ui.selectBackendConversationAgent('/repo', 'fix it', '@codex')).to.equal('codex');
        expect(catalogRead).to.equal(false);
    });

    it('falls back to the missing-agent error when the stored default is the retired QAIQ', async () => {
        const ui = withAgentSnapshot({
            agents: [{ id: 'qaiq', label: 'QAIQ', available: true }],
            agentConfigured: true,
            defaultAgent: 'qaiq',
            qaiqInstalled: false,
            qaiqModels: [],
        });

        try {
            await ui.selectBackendConversationAgent('/repo', 'fix it');
            expect.fail('expected missing QAIQ error');
        } catch (error) {
            expect(error).to.be.an('error');
            expect((error as Error).message).to.equal(localizeMissingCodingAgentMessage());
        }
    });

    it('ensureInlineComposerCwd prefers open workspace when hub project differs (QA-001)', async () => {
        const mockup: MobileProjectEntry = {
            id: 'mockup',
            name: 'Mockup',
            color: '#000',
            branch: 'main',
            status: 'idle',
            task: '',
            progress: 0,
            agents: [],
            lastActive: '',
            tokens: '—',
            cost: '—',
            pinned: false,
            // This project IS the currently open workspace (the mock's
            // projectMatchesCurrentWorkspace only returns true when isCurrent === true).
            // ensureInlineComposerCwd must then prefer the live workspace cwd over the
            // project's stored getProjectCwd path.
            isCurrent: true,
        };
        const prepared = new Map<string, string>();
        const projectsService = {
            getCurrentWorkspaceCwd: () => '/tmp/qaap-ui-ws-empty',
            projectMatchesCurrentWorkspace: (project: MobileProjectEntry) => project.id === 'mockup' && project.isCurrent === true,
            getProjectCwd: () => '/Users/jc/.qaap/workspaces/u/Mockup',
            prepareProjectCwd: async () => undefined,
        };
        const ui = new MobileProjectsBackgroundTaskUi({
            projects: [],
            preparedCwdByProjectId: prepared,
            justAddedTaskId: undefined,
            agentsHubShellActive: false,
            projectsService: projectsService as never,
            delegate: {},
            transcriptSheetUi: {} as never,
            transcriptLiveUi: {} as never,
            shouldUseAgentsHubLanding: () => false,
            renderSubtitle: () => undefined,
            renderList: () => undefined,
            seedTranscriptOptimisticSubmit: () => undefined,
            syncWorkHubProjectSkillRoots: () => undefined,
        });

        const cwd = await ui.ensureInlineComposerCwd(mockup);
        expect(cwd).to.equal('/tmp/qaap-ui-ws-empty');
        expect(prepared.get('mockup')).to.equal('/tmp/qaap-ui-ws-empty');
    });

    it('clears the just-added flash in place after 1.4s instead of rebuilding the whole list', () => {
        const project: MobileProjectEntry = {
            id: 'p1', name: 'P1', color: '#000', branch: 'main', status: 'idle', task: '',
            progress: 0, agents: [], lastActive: '', tokens: '—', cost: '—', pinned: false,
            isCurrent: false,
        };
        const item = document.createElement('button');
        item.className = 'theia-mobile-projects-task-item theia-mod-flash';
        document.body.append(item);

        let renderListCalls = 0;
        const ui = new MobileProjectsBackgroundTaskUi({
            projects: [project],
            preparedCwdByProjectId: new Map(),
            justAddedTaskId: undefined,
            agentsHubShellActive: false,
            projectsService: { getProjectCwd: () => '/repo' } as never,
            delegate: { onProjectsChanged: () => undefined },
            transcriptSheetUi: {} as never,
            transcriptLiveUi: {} as never,
            shouldUseAgentsHubLanding: () => false,
            renderSubtitle: () => undefined,
            renderList: () => { renderListCalls++; },
            seedTranscriptOptimisticSubmit: () => undefined,
            syncWorkHubProjectSkillRoots: () => undefined,
        } as never);

        const realSetTimeout = window.setTimeout;
        let deferred: (() => void) | undefined;
        window.setTimeout = ((handler: TimerHandler) => {
            if (typeof handler === 'function') {
                deferred = handler as () => void;
            }
            return 1 as unknown as number;
        }) as typeof setTimeout;

        try {
            (ui as unknown as {
                applyTaskStartedToProject: (cwd: string, title: string, taskId: string) => void;
            }).applyTaskStartedToProject('/repo', 'New task', 'task-1');

            // Initial paint is a single full render; the flash is still on.
            expect(renderListCalls).to.equal(1);
            expect((ui as unknown as { host: { justAddedTaskId?: string } }).host.justAddedTaskId).to.equal('task-1');
            expect(item.classList.contains('theia-mod-flash')).to.equal(true);

            // The 1.4s cleanup strips the flash class WITHOUT a second full render.
            deferred?.();
            expect(item.classList.contains('theia-mod-flash')).to.equal(false);
            expect(renderListCalls).to.equal(1);
            expect((ui as unknown as { host: { justAddedTaskId?: string } }).host.justAddedTaskId).to.equal(undefined);
        } finally {
            window.setTimeout = realSetTimeout;
            item.remove();
        }
    });

    /** Runs createProjectChatSession against a stubbed create POST; returns the sent body and any snackbar text. */
    async function createSession(
        isolation: 'auto' | 'worktree' | undefined,
        worktreeBranch: string | undefined,
    ): Promise<{ body: Record<string, unknown>; snackbar: string | undefined }> {
        const ui = withAgentSnapshot({ agents: [], agentConfigured: false, qaiqInstalled: false, qaiqModels: [] });
        let body: Record<string, unknown> = {};
        const originalFetch = globalThis.fetch;
        globalThis.fetch = (async (_input: unknown, init?: { body?: unknown }) => {
            body = JSON.parse(String(init?.body));
            const conversation = { id: 'conv-1', cwd: '/repo', status: 'streaming', messages: [], createdAt: 1, updatedAt: 1, worktreeBranch };
            return { ok: true, status: 201, json: async () => conversation };
        }) as unknown as typeof globalThis.fetch;
        document.querySelectorAll('.theia-mobile-snackbar-message').forEach(node => node.remove());
        try {
            const project = { id: 'p', name: 'repo' } as MobileProjectEntry;
            await ui.createProjectChatSession(project, '/repo', 'fix it', { selectedAgentId: '@shell', ...(isolation ? { isolation } : {}) });
        } finally {
            globalThis.fetch = originalFetch;
        }
        return { body, snackbar: document.querySelector('.theia-mobile-snackbar-message')?.textContent ?? undefined };
    }

    describe('new task in the cloud ("This Mac | Cloud" chip set to Cloud)', () => {
        async function createForCloud(outcome: string): Promise<{
            created: unknown; requests: Array<{ url: string; method: string; body?: Record<string, unknown> }>; moves: unknown[]; rollbacks: number;
        }> {
            const ui = withAgentSnapshot({ agents: [], agentConfigured: false, qaiqInstalled: false, qaiqModels: [] });
            const moves: unknown[] = [];
            let rollbacks = 0;
            const host = (ui as unknown as { host: Record<string, unknown> }).host;
            host.cloudHandoff = { moveToCloud: async (request: unknown) => { moves.push(request); return outcome; } };
            host.rollbackTranscriptOptimisticSubmit = () => { rollbacks++; };
            const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
            const conversation = { id: 'conv-1', cwd: '/repo', status: 'idle', messages: [], createdAt: 1, updatedAt: 1, title: 'fix it', agentId: '@shell' };
            const originalFetch = globalThis.fetch;
            globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: unknown }) => {
                const method = init?.method ?? 'GET';
                requests.push({ url: String(input), method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
                const moved = { ...conversation, handoff: { state: 'cloud', epoch: 1 } };
                return { ok: true, status: method === 'POST' ? 201 : 200, json: async () => (method === 'GET' ? moved : conversation) };
            }) as unknown as typeof globalThis.fetch;
            try {
                const created = await ui.createWithDirtyWorkspaceDecision({ id: 'p', name: 'repo' } as MobileProjectEntry, '/repo', 'fix it',
                    { selectedAgentId: '@shell', runInCloud: true });
                return { created, requests, moves, rollbacks };
            } finally {
                globalThis.fetch = originalFetch;
            }
        }

        it('creates the conversation here without a message, then moves it with the first message', async () => {
            const { created, requests, moves } = await createForCloud('moved');
            const create = requests.find(request => request.method === 'POST')!;
            expect(create.body).to.not.have.property('message');
            expect(moves).to.deep.equal([{ conversationId: 'conv-1', projectKey: '/repo', start: 'fix it' }]);
            expect((created as { summary: { handoff?: unknown } }).summary.handoff).to.deep.equal({ state: 'cloud', epoch: 1 });
        });

        it('paints no local optimistic turn (no "Starting the agent…" or stall watchdog) for a task started in the cloud', async () => {
            const ui = withAgentSnapshot({ agents: [], agentConfigured: false, qaiqInstalled: false, qaiqModels: [] });
            const host = (ui as unknown as { host: Record<string, unknown> }).host;
            let seeded = 0;
            let opened = 0;
            host.seedTranscriptOptimisticSubmit = () => { seeded++; };
            host.transcriptSheetUi = { openTranscriptSheet: async () => { opened++; } };
            host.cloudHandoff = { moveToCloud: async () => 'moved' };
            const conversation = { id: 'conv-1', cwd: '/repo', status: 'idle', messages: [], createdAt: 1, updatedAt: 1, title: 'fix it', agentId: '@shell' };
            const originalFetch = globalThis.fetch;
            globalThis.fetch = (async (_input: unknown, init?: { method?: string }) => ({
                ok: true, status: init?.method === 'POST' ? 201 : 200,
                json: async () => (init?.method === 'POST' ? conversation : { ...conversation, handoff: { state: 'cloud', epoch: 1 } }),
            })) as unknown as typeof globalThis.fetch;
            try {
                const inner = (ui as unknown as {
                    submitBackgroundAgentTaskInner(project: MobileProjectEntry, draft: string, options: Record<string, unknown>, startup: unknown): Promise<unknown>;
                }).submitBackgroundAgentTaskInner.bind(ui);
                const started = await inner({ id: 'p', name: 'repo' } as MobileProjectEntry, 'fix it',
                    { selectedAgentId: '@shell', runInCloud: true, preparedCwd: '/repo' }, beginNewTaskStartup('p'));
                expect(started).to.include({ id: 'conv-1' });
                expect(seeded).to.equal(0);
                expect(opened).to.equal(1);
            } finally {
                globalThis.fetch = originalFetch;
            }
        });

        it('removes the empty conversation and restores the draft when the move is cancelled or fails', async () => {
            for (const outcome of ['cancelled', 'failed']) {
                const { created, requests, rollbacks } = await createForCloud(outcome);
                expect(created).to.equal(undefined);
                expect(requests.some(request => request.method === 'DELETE' && request.url.includes('conv-1'))).to.equal(true);
                expect(rollbacks).to.equal(1);
            }
        });
    });

    describe('new task on a linked computer ("Run in <computer>", web)', () => {
        async function createForDevice(options: { readonly startFails?: string; readonly draft?: string; readonly extra?: Record<string, unknown> }): Promise<{
            result?: unknown; error?: Error; requests: Array<{ url: string; method: string; body?: Record<string, unknown> }>; starts: unknown[]; rollbacks: number;
        }> {
            const ui = withAgentSnapshot({ agents: [], agentConfigured: false, qaiqInstalled: false, qaiqModels: [] });
            const starts: unknown[] = [];
            let rollbacks = 0;
            const host = (ui as unknown as { host: Record<string, unknown> }).host;
            host.cloudHandoff = {
                startOnDevice: async (conversationId: string, deviceId: string, message: string) => {
                    starts.push({ conversationId, deviceId, message });
                    if (options.startFails) {
                        throw new Error(options.startFails);
                    }
                },
            };
            host.rollbackTranscriptOptimisticSubmit = () => { rollbacks++; };
            const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
            const conversation = { id: 'conv-1', cwd: '/repo', status: 'idle', messages: [], createdAt: 1, updatedAt: 1, title: 'fix it', agentId: '@shell' };
            const originalFetch = globalThis.fetch;
            globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: unknown }) => {
                const method = init?.method ?? 'GET';
                requests.push({ url: String(input), method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
                return { ok: true, status: method === 'POST' ? 201 : 200, json: async () => conversation };
            }) as unknown as typeof globalThis.fetch;
            try {
                const result = await ui.createWithDirtyWorkspaceDecision({ id: 'p', name: 'repo' } as MobileProjectEntry, '/repo', options.draft ?? 'fix it',
                    { selectedAgentId: '@shell', runOnDeviceId: 'device-aaaa-1111', ...options.extra });
                return { result, requests, starts, rollbacks };
            } catch (error) {
                return { error: error as Error, requests, starts, rollbacks };
            } finally {
                globalThis.fetch = originalFetch;
            }
        }

        it('creates the conversation here without a message, in a worktree, then starts its first message on the computer', async () => {
            const { result, requests, starts } = await createForDevice({});
            const create = requests.find(request => request.method === 'POST')!;
            expect(create.body).to.not.have.property('message');
            expect(create.body).to.include({ isolation: 'worktree' });
            expect(starts).to.deep.equal([{ conversationId: 'conv-1', deviceId: 'device-aaaa-1111', message: 'fix it' }]);
            expect(requests.some(request => request.method === 'DELETE')).to.equal(false);
            expect(result).to.not.equal(undefined);
        });

        it('when the computer refuses, removes the empty conversation, shows the reason and keeps the draft (no result)', async () => {
            const { result, error, requests, rollbacks } = await createForDevice({ startFails: 'MacBook does not accept remote tasks' });
            expect(result).to.equal(undefined);
            expect(error?.message).to.equal('MacBook does not accept remote tasks');
            expect(requests.some(request => request.method === 'DELETE' && request.url.includes('conv-1'))).to.equal(true);
            expect(rollbacks).to.equal(0);
        });

        it('a device start that fails shows the reason in the hub snackbar, not the global message service, returns undefined and deletes the empty conversation', async () => {
            const project = { id: 'p-device', name: 'app', github: { owner: 'o', repo: 'app' } } as unknown as MobileProjectEntry;
            const globalErrors: string[] = [];
            const ui = new MobileProjectsBackgroundTaskUi({
                projects: [],
                preparedCwdByProjectId: new Map(),
                justAddedTaskId: undefined,
                agentsHubShellActive: false,
                projectsService: { getProjectCwd: () => '/repo/app' } as never,
                delegate: {},
                transcriptSheetUi: { openTranscriptSheet: async () => undefined } as never,
                transcriptLiveUi: {} as never,
                shouldUseAgentsHubLanding: () => false,
                renderSubtitle: () => undefined,
                renderList: () => undefined,
                seedTranscriptOptimisticSubmit: () => undefined,
                syncWorkHubProjectSkillRoots: () => undefined,
                messageService: { error: (message: string) => { globalErrors.push(message); } } as never,
            });
            ui['confirmPaidSend'] = async (): Promise<boolean> => true;
            ui['ensureInlineComposerCwd'] = async (): Promise<string | undefined> => '/repo/app';
            ui.loadBackendAgentSnapshot = async () => ({
                agents: [{ id: 'opencode', label: 'OpenCode', available: true }],
                defaultAgent: 'opencode',
                agentConfigured: true,
                qaiqInstalled: false,
                qaiqModels: [],
            });
            (ui as unknown as { host: Record<string, unknown> }).host.cloudHandoff = {
                startOnDevice: async () => { throw new Error('That computer is not online right now.'); },
            };
            const requests: string[] = [];
            const originalFetch = globalThis.fetch;
            globalThis.fetch = (async (input: unknown, init?: { method?: string }) => {
                const method = init?.method ?? 'GET';
                const url = String(input);
                requests.push(`${method} ${url}`);
                if (method === 'POST' && url.endsWith('/qaap/api/agent-conversations')) {
                    const conversation = { id: 'conv-dev', cwd: '/repo/app', agentId: 'opencode', status: 'idle', messages: [], createdAt: 1, updatedAt: 1 };
                    return { ok: true, status: 201, json: async () => conversation };
                }
                return { ok: true, status: url.includes('client-errors') ? 204 : 200, json: async () => ({}) };
            }) as unknown as typeof globalThis.fetch;
            document.querySelectorAll('.theia-mobile-snackbar-message').forEach(node => node.remove());
            let result: unknown;
            try {
                result = await ui.submitBackgroundAgentTask(project, 'fix it', { openConversation: false, selectedAgentId: 'opencode', runOnDeviceId: 'device-aaaa-1111' });
            } finally {
                globalThis.fetch = originalFetch;
            }
            expect(result).to.equal(undefined);
            expect(globalErrors).to.deep.equal([]);
            expect(requests.some(request => request.startsWith('DELETE') && request.includes('conv-dev'))).to.equal(true);
            const shown = [...document.querySelectorAll('.theia-mobile-snackbar-message')].map(node => node.textContent ?? '');
            expect(shown).to.include('That computer is not online right now.');
        });

        it('refuses a message whose UTF-8 request body is over the protocol maximum before anything is created', async () => {
            // 31,000 CJK characters are 93,000 bytes: fewer characters than the old limit, but over the byte limit.
            const { error, requests, starts } = await createForDevice({ draft: '中'.repeat(31_000) });
            expect(error?.message).to.contain('too long to start on your computer');
            expect(requests).to.deep.equal([]);
            expect(starts).to.deep.equal([]);
        });

        it('refuses "Until done" on a computer, clearly and before anything is created', async () => {
            const { error, requests } = await createForDevice({ extra: { untilDone: true } });
            expect(error?.message).to.contain('"Until done" cannot run on another computer');
            expect(requests).to.deep.equal([]);
        });
    });

    it('passes the requested isolation through and leaves the default to the server', async () => {
        expect((await createSession('worktree', 'qaap/worktree/a')).body.isolation).to.equal('worktree');
        expect((await createSession('auto', undefined)).body.isolation).to.equal('auto');
        const omitted = await createSession(undefined, undefined);
        expect(omitted.body).to.not.have.property('isolation');
        expect(omitted.body).to.not.have.property('worktree');
    });

    it('announces the isolated worktree only when the server auto-isolated the thread', async () => {
        expect((await createSession('auto', 'qaap/worktree/a')).snackbar).to.contain('isolated worktree');
        expect((await createSession('auto', undefined)).snackbar).to.equal(undefined);
        expect((await createSession('worktree', 'qaap/worktree/a')).snackbar).to.equal(undefined);
    });

    describe('user MCP servers attached before the conversation exists', () => {
        const SERVER = '11111111-2222-4333-8444-555555555555';

        beforeEach(() => localStorage.clear());
        afterEach(() => localStorage.clear());

        it('sends the switches of the project composer in the create and moves them to the new conversation', async () => {
            const store = QaapUserMcpAttachmentStore.shared;
            store.setAttached(QaapUserMcpAttachmentStore.projectScope('p'), SERVER, true);

            const { body } = await createSession(undefined, undefined);

            expect(body.userMcpServerIds).to.deep.equal([SERVER]);
            expect(store.idsFor(QaapUserMcpAttachmentStore.conversationScope('conv-1'))).to.deep.equal([SERVER]);
            expect(store.idsFor(QaapUserMcpAttachmentStore.projectScope('p'))).to.deep.equal([]);
        });

        it('sends nothing when no switch is on, and a second new conversation starts without them', async () => {
            expect((await createSession(undefined, undefined)).body).to.not.have.property('userMcpServerIds');
            QaapUserMcpAttachmentStore.shared.setAttached(QaapUserMcpAttachmentStore.projectScope('p'), SERVER, true);
            await createSession(undefined, undefined);
            expect((await createSession(undefined, undefined)).body).to.not.have.property('userMcpServerIds');
        });
    });

    describe('create idempotency key', () => {
        function uiWithIds(): { ui: { createRequestIdFor(cwd: string, draft: string): string; pendingCreate: unknown }; minted: string[] } {
            const minted: string[] = [];
            const ui = Object.create(MobileProjectsBackgroundTaskUi.prototype) as unknown as { createRequestIdFor(cwd: string, draft: string): string; pendingCreate: unknown; newClientRequestId: () => string };
            ui.newClientRequestId = () => {
                const id = `req-${minted.length + 1}`;
                minted.push(id);
                return id;
            };
            return { ui, minted };
        }

        it('reuses the key of an unfinished create for the same draft and project', () => {
            const { ui, minted } = uiWithIds();
            const first = ui.createRequestIdFor('/repo', 'Fix the login bug');
            expect(ui.createRequestIdFor('/repo', 'Fix the login bug')).to.equal(first);
            expect(minted).to.have.length(1);
        });

        it('mints a new key for another draft or another project', () => {
            const { ui } = uiWithIds();
            const first = ui.createRequestIdFor('/repo', 'Fix the login bug');
            expect(ui.createRequestIdFor('/repo', 'Write the release notes')).to.not.equal(first);
            expect(ui.createRequestIdFor('/other', 'Write the release notes')).to.not.equal(ui.createRequestIdFor('/repo', 'Fix the login bug'));
        });

        it('mints a new key once the create finished and the pending one is cleared', () => {
            const { ui } = uiWithIds();
            const first = ui.createRequestIdFor('/repo', 'Fix the login bug');
            ui.pendingCreate = undefined;
            expect(ui.createRequestIdFor('/repo', 'Fix the login bug')).to.not.equal(first);
        });
    });

    describe('dirty shared workspace on a new task', () => {
        afterEach(() => {
            clearRememberedDirtyWorkspaceChoice();
        });

        function dirtyResponse(): Response {
            const body = { code: 'dirty_workspace', files: ['README.md', 'hello.txt'], total: 2 };
            const response = { ok: false, status: 409, statusText: 'Conflict', json: async () => body, clone: () => response };
            return response as unknown as Response;
        }

        async function submitOnDirtyTree(choice: 'startClean' | 'continueHere' | undefined, stopWhileDialogOpen = false,
            branch?: 'clean' | 'editing' | 'manual'): Promise<{ bodies: Array<Record<string, unknown>>; result: unknown; rollbacks: number }> {
            const ui = withAgentSnapshot({ agents: [], agentConfigured: false, qaiqInstalled: false, qaiqModels: [] });
            Object.assign((ui as unknown as { host: object }).host, {
                hasEditorEdits: () => branch === 'editing',
                stickyComposerWorkspaceUi: { manualBranchProjects: new Set(branch === 'manual' ? ['p'] : []) },
            });
            let rollbacks = 0;
            (ui as unknown as { host: { rollbackTranscriptOptimisticSubmit?: () => void } }).host.rollbackTranscriptOptimisticSubmit = () => { rollbacks++; };
            const decision = ui as unknown as {
                askDirtyWorkspaceChoice: (files: readonly string[], total: number) => Promise<'startClean' | 'continueHere' | undefined>;
                createWithDirtyWorkspaceDecision: (project: MobileProjectEntry, cwd: string, draft: string, options: { selectedAgentId?: string }, startup?: { projectId: string; stopRequested: boolean }) => Promise<unknown>;
            };
            const startup = { projectId: 'p', stopRequested: false };
            decision.askDirtyWorkspaceChoice = async () => {
                if (stopWhileDialogOpen) {
                    startup.stopRequested = true;
                }
                return choice;
            };
            const bodies: Array<Record<string, unknown>> = [];
            const originalFetch = globalThis.fetch;
            globalThis.fetch = (async (_input: unknown, init?: { body?: unknown }) => {
                bodies.push(JSON.parse(String(init?.body)));
                if (bodies.length === 1) {
                    return dirtyResponse();
                }
                const conversation = { id: 'conv-1', cwd: '/repo', status: 'streaming', messages: [], createdAt: 1, updatedAt: 1 };
                return { ok: true, status: 201, json: async () => conversation };
            }) as unknown as typeof globalThis.fetch;
            try {
                const project = { id: 'p', name: 'repo' } as MobileProjectEntry;
                const result = await decision.createWithDirtyWorkspaceDecision(project, '/repo', 'fix it', { selectedAgentId: '@shell' }, startup);
                return { bodies, result, rollbacks };
            } finally {
                globalThis.fetch = originalFetch;
            }
        }

        it('announces the switched branch briefly without losing the offline warning', async () => {
            const ui = withAgentSnapshot({ agents: [], agentConfigured: false, qaiqInstalled: false, qaiqModels: [] });
            const originalFetch = globalThis.fetch;
            const show = MobileSnackbar.show;
            const notices: string[] = [];
            const record: typeof show = (message, options) => {
                notices.push(message);
                expect(options?.duration).to.equal(6000);
            };
            Object.assign(MobileSnackbar, { show: record });
            try {
                for (const branchOffline of [false, true]) {
                    const conversation = { id: 'conv-1', cwd: '/repo', messages: [], startedFrom: 'main', branchOffline };
                    globalThis.fetch = (async () => ({ ok: true, status: 201, json: async () => conversation })) as unknown as typeof globalThis.fetch;
                    const created = await ui.createWithDirtyWorkspaceDecision({ id: 'p', name: 'repo' } as MobileProjectEntry, '/repo', 'fix it', { selectedAgentId: '@shell' });
                    expect(created?.branchNotice).to.equal(true);
                }
                expect(notices).to.deep.equal(['Started from main', 'Started from main Could not refresh the remote. Using the local branch.']);
            } finally {
                Object.assign(MobileSnackbar, { show });
                globalThis.fetch = originalFetch;
            }
        });

        it('reports editor state only for automatic branches', async () => {
            for (const branch of ['clean', 'editing', 'manual'] as const) {
                const { bodies } = await submitOnDirtyTree(undefined, false, branch);
                expect(bodies[0].autoBranch).to.equal(branch === 'manual' ? undefined : branch);
            }
        });

        it('retries in a clean worktree when the user chooses Start clean', async () => {
            const { bodies, result } = await submitOnDirtyTree('startClean');
            expect(bodies).to.have.length(2);
            expect(bodies[0]).to.not.have.property('acceptDirty');
            expect(bodies[1].isolation).to.equal('worktree');
            expect(result).to.not.equal(undefined);
        });

        it('retries sharing the tree with acceptDirty when the user chooses Continue here', async () => {
            const { bodies, result } = await submitOnDirtyTree('continueHere');
            expect(bodies).to.have.length(2);
            expect(bodies[1].acceptDirty).to.equal(true);
            expect(bodies[1]).to.not.have.property('isolation');
            expect(result).to.not.equal(undefined);
        });

        it('re-seeds the stream progress clock before retrying after the dirty-workspace dialog', async () => {
            const ui = withAgentSnapshot({ agents: [], agentConfigured: false, qaiqInstalled: false, qaiqModels: [] });
            let seeded = 0;
            let pendingAtSeed: boolean | undefined;
            (ui as unknown as { host: { transcriptLiveUi?: { seedTranscriptSemanticProgressClock: () => void } } }).host.transcriptLiveUi = {
                seedTranscriptSemanticProgressClock: () => { seeded++; pendingAtSeed = isTurnUserDecisionPending(); },
            };
            const decision = ui as unknown as {
                askDirtyWorkspaceChoice: () => Promise<'continueHere'>;
                createWithDirtyWorkspaceDecision: (project: MobileProjectEntry, cwd: string, draft: string, options: { selectedAgentId?: string }) => Promise<unknown>;
            };
            let pendingWhileAsking: boolean | undefined;
            decision.askDirtyWorkspaceChoice = async () => { pendingWhileAsking = isTurnUserDecisionPending(); return 'continueHere'; };
            let calls = 0;
            const originalFetch = globalThis.fetch;
            globalThis.fetch = (async () => {
                calls++;
                if (calls === 1) {
                    return dirtyResponse();
                }
                return { ok: true, status: 201, json: async () => ({ id: 'conv-1', cwd: '/repo', status: 'streaming', messages: [], createdAt: 1, updatedAt: 1 }) };
            }) as unknown as typeof globalThis.fetch;
            try {
                await decision.createWithDirtyWorkspaceDecision({ id: 'p', name: 'repo' } as MobileProjectEntry, '/repo', 'fix it', { selectedAgentId: '@shell' });
            } finally {
                globalThis.fetch = originalFetch;
            }
            expect(seeded).to.equal(1);
            // The no-progress watchdog is held while the card is open, and runs again from the seeded clock once the agent starts.
            expect(pendingWhileAsking).to.equal(true);
            expect(pendingAtSeed).to.equal(false);
            expect(isTurnUserDecisionPending()).to.equal(false);
        });

        it('keeps the message for a reload while the dialog is open, and drops it once the user decided', async () => {
            const key = 'qaap.composerUnsentDraft.p';
            for (const choice of ['startClean', 'continueHere', undefined] as const) {
                const ui = withAgentSnapshot({ agents: [], agentConfigured: false, qaiqInstalled: false, qaiqModels: [] });
                let heldWhileAsking: string | null | undefined;
                (ui as unknown as { askDirtyWorkspaceChoice: () => Promise<typeof choice> }).askDirtyWorkspaceChoice = async () => {
                    heldWhileAsking = window.sessionStorage.getItem(key);
                    return choice;
                };
                let calls = 0;
                const originalFetch = globalThis.fetch;
                globalThis.fetch = (async () => ++calls === 1 ? dirtyResponse()
                    : { ok: true, status: 201, json: async () => ({ id: 'conv-1', cwd: '/repo', status: 'streaming', messages: [], createdAt: 1, updatedAt: 1 }) }
                ) as unknown as typeof globalThis.fetch;
                try {
                    await ui.createWithDirtyWorkspaceDecision({ id: 'p', name: 'repo' } as MobileProjectEntry, `/repo/held-${choice}`, 'fix it', { selectedAgentId: '@shell' });
                } finally {
                    globalThis.fetch = originalFetch;
                }
                expect(heldWhileAsking, String(choice)).to.equal('fix it');
                expect(window.sessionStorage.getItem(key), String(choice)).to.equal(null);
            }
        });

        it('does not leave the watchdog held after Cancel', async () => {
            const { result } = await submitOnDirtyTree(undefined);
            expect(result).to.equal(undefined);
            expect(isTurnUserDecisionPending()).to.equal(false);
        });

        it('creates no task when Stop is pressed while the dialog is open, even if the user then chooses Continue here', async () => {
            const { bodies, result, rollbacks } = await submitOnDirtyTree('continueHere', true);
            expect(bodies).to.have.length(1);
            expect(result).to.equal(undefined);
            expect(rollbacks).to.equal(1);
        });

        it('creates nothing and resolves undefined (draft restored by the caller) when the dialog is cancelled', async () => {
            const { bodies, result, rollbacks } = await submitOnDirtyTree(undefined);
            expect(bodies).to.have.length(1);
            expect(result).to.equal(undefined);
            expect(rollbacks).to.equal(1);
        });
    });

    describe('paid-send gate on a new task', () => {
        const project = { id: 'p1', name: 'app' } as unknown as MobileProjectEntry;
        const paidModel = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'openai/gpt-5' };
        const freeModel = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'google/gemma-4-31b-it:free' };

        // The routed agent's live catalog lists both models unlocked (signed in); other agents have no reachable catalog.
        let originalFetch: typeof fetch;
        beforeEach(() => {
            originalFetch = globalThis.fetch;
            globalThis.fetch = (async (input: RequestInfo | URL) => {
                if (!String(input).includes('agent=codex')) {
                    throw new TypeError('Failed to fetch');
                }
                return {
                    ok: true,
                    // The send catalog is cached per agent for the session, so it also lists the free pick later suites store.
                    json: async () => ({
                        models: [
                            { ...paidModel, label: 'GPT-5', available: true },
                            { ...freeModel, label: 'Gemma', available: true },
                            { provider: 'openai', vendor: 'codex', modelId: 'gpt-mini:free', label: 'Mini', available: true },
                        ],
                    }),
                };
            }) as unknown as typeof fetch;
        });
        afterEach(() => {
            globalThis.fetch = originalFetch;
        });

        function uiWithInner(): { ui: MobileProjectsBackgroundTaskUi; innerCalls: number[]; rollbacks: number[] } {
            const rollbacks: number[] = [];
            const ui = new MobileProjectsBackgroundTaskUi({
                projects: [],
                preparedCwdByProjectId: new Map(),
                justAddedTaskId: undefined,
                agentsHubShellActive: false,
                projectsService: { getProjectCwd: () => '/repo/app' } as never,
                delegate: {},
                transcriptSheetUi: {} as never,
                transcriptLiveUi: {} as never,
                shouldUseAgentsHubLanding: () => false,
                renderSubtitle: () => undefined,
                renderList: () => undefined,
                seedTranscriptOptimisticSubmit: () => undefined,
                rollbackTranscriptOptimisticSubmit: () => { rollbacks.push(1); },
                syncWorkHubProjectSkillRoots: () => undefined,
            });
            ui['routeSubmitAgent'] = async (): Promise<string> => 'codex';
            const innerCalls: number[] = [];
            ui['submitBackgroundAgentTaskInner'] = async (): Promise<undefined> => {
                innerCalls.push(1);
                return undefined;
            };
            return { ui, innerCalls, rollbacks };
        }

        it('aborts the submit when routing fails: rolls back optimistic paint, no gate and no send with a different agent', async () => {
            const { ui, innerCalls, rollbacks } = uiWithInner();
            ui['routeSubmitAgent'] = async (): Promise<string> => {
                throw new Error('catalog warming');
            };
            let gated = 0;
            ui['confirmPaidSend'] = async (): Promise<boolean> => {
                gated++;
                return true;
            };
            expect(await ui.submitBackgroundAgentTask(project, 'build it', { agentModel: paidModel })).to.be.undefined;
            expect(gated).to.equal(0);
            expect(innerCalls).to.be.empty;
            expect(rollbacks).to.have.length(1);
        });

        it('routes once: the gate and the send carry the same routing agent', async () => {
            const { ui } = uiWithInner();
            let gatedAgent: string | undefined;
            let sentOptions: { resolvedAgentId?: string } | undefined;
            ui['routeSubmitAgent'] = async (): Promise<string> => 'codex';
            ui['confirmPaidSend'] = async (_cwd: string, model: unknown): Promise<boolean> => {
                gatedAgent = (model as { vendor?: string } | undefined)?.vendor;
                return true;
            };
            ui['submitBackgroundAgentTaskInner'] = async (_p: unknown, _d: unknown, options: { resolvedAgentId?: string }): Promise<undefined> => {
                sentOptions = options;
                return undefined;
            };
            await ui.submitBackgroundAgentTask(project, 'build it', { agentModel: paidModel });
            expect(sentOptions?.resolvedAgentId).to.equal('codex');
            expect(gatedAgent).to.equal(paidModel.vendor);
        });

        it('blocks the send when a picker agent has no chosen model (fail closed)', async () => {
            const { ui, innerCalls } = uiWithInner();
            ui['routeSubmitAgent'] = async (): Promise<string> => 'grok';
            let gated = 0;
            ui['confirmPaidSend'] = async (): Promise<boolean> => {
                gated++;
                return true;
            };
            // No stored model and no catalog reachable: nothing can be sent without a choice.
            expect(await ui.submitBackgroundAgentTask(project, 'build it')).to.be.undefined;
            expect(innerCalls).to.be.empty;
            expect(gated).to.equal(0);
        });

        it('does not start a task with a paid model the user declines and rolls back the optimistic paint', async () => {
            const { ui, innerCalls, rollbacks } = uiWithInner();
            ui['confirmPaidSend'] = async (): Promise<boolean> => false;
            expect(await ui.submitBackgroundAgentTask(project, 'build it', { agentModel: paidModel })).to.be.undefined;
            expect(innerCalls).to.be.empty;
            expect(rollbacks).to.have.length(1);
        });

        it('holds a paid pick when its availability cannot be checked, without asking or sending', async function (): Promise<void> {
            this.timeout(10_000);
            const { ui, innerCalls } = uiWithInner();
            ui['routeSubmitAgent'] = async (): Promise<string> => 'cursor';
            let gated = 0;
            ui['confirmPaidSend'] = async (): Promise<boolean> => {
                gated++;
                return true;
            };
            const cursorPro = { provider: 'openai' as const, vendor: 'cursor', modelId: 'cursor/pro' };
            expect(await ui.submitBackgroundAgentTask(project, 'build it', { agentModel: cursorPro })).to.be.undefined;
            expect(innerCalls).to.be.empty;
            expect(gated).to.equal(0);
        });

        it('starts the task once the paid send is confirmed', async () => {
            const { ui, innerCalls } = uiWithInner();
            ui['confirmPaidSend'] = async (): Promise<boolean> => true;
            await ui.submitBackgroundAgentTask(project, 'build it', { agentModel: paidModel });
            expect(innerCalls).to.have.length(1);
        });

        it('consults the gate for a free model and still starts the task', async () => {
            const { ui, innerCalls } = uiWithInner();
            let asked = 0;
            ui['confirmPaidSend'] = async (): Promise<boolean> => {
                asked++;
                return true;
            };
            await ui.submitBackgroundAgentTask(project, 'build it', { agentModel: freeModel });
            expect(innerCalls).to.have.length(1);
            // The gate is consulted, but the real confirmation passes free models without a dialog.
            expect(asked).to.equal(1);
        });
    });
    describe('stop during new-task creation', () => {
        const project = { id: 'p1', name: 'app' } as unknown as MobileProjectEntry;

        interface StopHarness {
            ui: MobileProjectsBackgroundTaskUi;
            cancelled: string[];
            archived: string[];
            opened: string[];
            seeded: string[];
            rolledBack: number[];
            warnings: string[];
            errors: string[];
        }

        function uiCreating(options: {
            onCreate?: () => void;
            cancel?: () => Promise<void>;
            conversation?: () => Promise<{ messages: Array<{ role: 'user' | 'agent'; content: string; segments?: unknown[]; traceEvents?: unknown[] }> }>;
        } = {}): StopHarness {
            const harness: StopHarness = { ui: undefined as never, cancelled: [], archived: [], opened: [], seeded: [], rolledBack: [], warnings: [], errors: [] };
            const ui = new MobileProjectsBackgroundTaskUi({
                projects: [],
                preparedCwdByProjectId: new Map(),
                justAddedTaskId: undefined,
                agentsHubShellActive: false,
                projectsService: { getProjectCwd: () => '/repo/app' } as never,
                delegate: {},
                transcriptSheetUi: { openTranscriptSheet: async (_p: unknown, summary: { id: string }) => { harness.opened.push(summary.id); } } as never,
                transcriptLiveUi: {} as never,
                shouldUseAgentsHubLanding: () => false,
                renderSubtitle: () => undefined,
                renderList: () => undefined,
                seedTranscriptOptimisticSubmit: (summary: { id: string }) => { harness.seeded.push(summary.id); },
                syncWorkHubProjectSkillRoots: () => undefined,
                rollbackTranscriptOptimisticSubmit: () => { harness.rolledBack.push(1); },
                messageService: {
                    warn: (message: string) => { harness.warnings.push(message); },
                    error: (message: string) => { harness.errors.push(message); },
                } as never,
            });
            ui['confirmPaidSend'] = async (): Promise<boolean> => true;
            // Routing and the model are resolved before the gate: stub routing and store a free pick so no network runs.
            ui['routeSubmitAgent'] = async (): Promise<string> => 'codex';
            writeStoredAgentModel('/repo/app', 'codex', { provider: 'openai', vendor: 'codex', modelId: 'gpt-mini:free' });
            ui['ensureInlineComposerCwd'] = async (): Promise<string> => '/repo/app';
            ui['createProjectChatSession'] = async () => {
                options.onCreate?.();
                return { summary: { id: 'task-new', cwd: '/repo/app' }, outbound: 'build it' } as never;
            };
            ui['requestConversationCancel'] = async (id: string): Promise<void> => {
                harness.cancelled.push(id);
                await options.cancel?.();
            };
            ui['loadConversation'] = async () => (options.conversation
                ? options.conversation()
                : { messages: [{ role: 'user', content: 'build it' }] }) as never;
            ui['archiveConversation'] = async (id: string): Promise<void> => { harness.archived.push(id); };
            harness.ui = ui;
            return harness;
        }

        const stop = (): void => { requestStopNewTaskStartup('p1'); };

        it('archives a stopped task that produced no output, restores the draft and reports none', async () => {
            const h = uiCreating({ onCreate: stop });
            expect(await h.ui.submitBackgroundAgentTask(project, 'build it', {})).to.be.undefined;
            expect(h.cancelled).to.deep.equal(['task-new']);
            expect(h.archived).to.deep.equal(['task-new']);
            expect(h.rolledBack).to.have.length(1);
            expect(h.warnings).to.have.length(1);
            expect(h.opened).to.be.empty;
            expect(h.seeded).to.be.empty;
        });

        it('keeps a stopped task that produced agent output open as stopped and never restores', async () => {
            const h = uiCreating({
                onCreate: stop,
                conversation: async () => ({ messages: [
                    { role: 'user', content: 'build it' },
                    { role: 'agent', content: '', segments: [{ kind: 'tool' }] },
                ] }),
            });
            const result = await h.ui.submitBackgroundAgentTask(project, 'build it', {});
            expect(result?.id).to.equal('task-new');
            expect(h.archived).to.be.empty;
            expect(h.opened).to.deep.equal(['task-new']);
            expect(h.rolledBack).to.be.empty;
            expect(h.warnings).to.be.empty;
        });

        it('keeps the task open and reports the error when the cancel does not reach the server', async () => {
            const h = uiCreating({ onCreate: stop, cancel: async () => { throw new Error('network down'); } });
            const result = await h.ui.submitBackgroundAgentTask(project, 'build it', {});
            expect(result?.id).to.equal('task-new');
            expect(h.errors).to.have.length(1);
            expect(h.opened).to.deep.equal(['task-new']);
            expect(h.archived).to.be.empty;
            expect(h.rolledBack).to.be.empty;
            expect(h.warnings).to.be.empty;
        });

        it('keeps the task when its state cannot be read after the cancel (never restores blindly)', async () => {
            const h = uiCreating({ onCreate: stop, conversation: async () => { throw new Error('unreachable'); } });
            const result = await h.ui.submitBackgroundAgentTask(project, 'build it', {});
            expect(result?.id).to.equal('task-new');
            expect(h.archived).to.be.empty;
            expect(h.opened).to.deep.equal(['task-new']);
            expect(h.rolledBack).to.be.empty;
        });

        it('ignores a second submit for the same project while the first is still being confirmed', async () => {
            const h = uiCreating();
            let confirmations = 0;
            let release: (value: boolean) => void = () => undefined;
            h.ui['confirmPaidSend'] = (): Promise<boolean> => {
                confirmations++;
                return new Promise<boolean>(resolve => { release = resolve; });
            };
            const first = h.ui.submitBackgroundAgentTask(project, 'first', { openConversation: false });
            // Let the first submit reach the payment gate (routing and model resolution come first).
            await new Promise(resolve => setTimeout(resolve, 0));
            const second = await h.ui.submitBackgroundAgentTask(project, 'second', { openConversation: false });
            expect(second).to.be.undefined;
            expect(confirmations).to.equal(1);
            release(true);
            expect((await first)?.id).to.equal('task-new');
            // The first creation has ended: no startup is left in flight for the project.
            expect(requestStopNewTaskStartup('p1')).to.equal(false);
        });

        it('starts the task normally when nothing was stopped', async () => {
            const h = uiCreating();
            const created = await h.ui.submitBackgroundAgentTask(project, 'build it', { openConversation: false });
            expect(created?.id).to.equal('task-new');
            expect(h.cancelled).to.be.empty;
            expect(h.archived).to.be.empty;
        });
    });

    describe('new task uses the composer chip agent and model', () => {
        const project = { id: 'p-route', name: 'app', github: { owner: 'o', repo: 'app' } } as unknown as MobileProjectEntry;
        const cohere = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'openrouter/cohere/north-mini-code:free' };
        const beamFree = { provider: 'openai' as const, vendor: 'opencode', modelId: 'opencode/beam-free' };

        interface RoutingHarness {
            ui: MobileProjectsBackgroundTaskUi;
            bodies: Array<Record<string, unknown>>;
            routed: string[];
            prepared: number[];
            rolledBack: number[];
        }

        /** A submit that runs the real routing and create against a stubbed POST; `projectCwd` undefined = repo not prepared yet. */
        function uiRouting(options: { projectCwd?: string; prepare?: () => Promise<string | undefined> } = {}): RoutingHarness {
            const harness: RoutingHarness = { ui: undefined as never, bodies: [], routed: [], prepared: [], rolledBack: [] };
            const ui = new MobileProjectsBackgroundTaskUi({
                projects: [],
                preparedCwdByProjectId: new Map(),
                justAddedTaskId: undefined,
                agentsHubShellActive: false,
                projectsService: { getProjectCwd: () => options.projectCwd } as never,
                delegate: {},
                transcriptSheetUi: { openTranscriptSheet: async () => undefined } as never,
                transcriptLiveUi: {} as never,
                shouldUseAgentsHubLanding: () => false,
                renderSubtitle: () => undefined,
                renderList: () => undefined,
                seedTranscriptOptimisticSubmit: () => undefined,
                syncWorkHubProjectSkillRoots: () => undefined,
                rollbackTranscriptOptimisticSubmit: () => { harness.rolledBack.push(1); },
            });
            ui['confirmPaidSend'] = async (): Promise<boolean> => true;
            ui['ensureInlineComposerCwd'] = async (): Promise<string | undefined> => {
                harness.prepared.push(1);
                return options.prepare ? options.prepare() : '/repo/app';
            };
            const realSelect = ui.selectBackendConversationAgent.bind(ui);
            ui.selectBackendConversationAgent = async (cwd: string, prompt: string, selectedAgentId?: string): Promise<string> => {
                const agent = await realSelect(cwd, prompt, selectedAgentId);
                harness.routed.push(agent);
                return agent;
            };
            ui.loadBackendAgentSnapshot = async () => ({
                agents: [{ id: 'opencode', label: 'OpenCode', available: true }, { id: 'pi', label: 'Pi', available: true }],
                defaultAgent: 'opencode',
                agentConfigured: true,
                qaiqInstalled: false,
                qaiqModels: [],
            });
            harness.ui = ui;
            return harness;
        }

        async function withCreateStub<T>(harness: RoutingHarness, run: () => Promise<T>): Promise<T> {
            const originalFetch = globalThis.fetch;
            globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
                const body = JSON.parse(String(init?.body));
                if (String(input).includes('client-errors')) {
                    // The failure breadcrumb, not a create.
                    return { ok: true, status: 204, json: async () => ({}) };
                }
                harness.bodies.push(body);
                const conversation = { id: 'conv-route', cwd: body.cwd, agentId: body.agent, status: 'streaming', messages: [], createdAt: 1, updatedAt: 1 };
                return { ok: true, status: 201, json: async () => conversation };
            }) as unknown as typeof globalThis.fetch;
            try {
                return await run();
            } finally {
                globalThis.fetch = originalFetch;
            }
        }

        beforeEach(() => {
            window.localStorage.clear();
            document.querySelectorAll('.theia-mobile-snackbar-message').forEach(node => node.remove());
        });

        it('creates the task with the chip agent (Pi) and the chip model, never the default harness', async () => {
            const h = uiRouting({ projectCwd: '/repo/app' });
            // Another harness's pick is stored for the project: it must not leak into the Pi send.
            writeStoredAgentModel('/repo/app', 'opencode', beamFree);
            const created = await withCreateStub(h, () => h.ui.submitBackgroundAgentTask(project, 'build it', {
                openConversation: false,
                selectedAgentId: 'pi',
                agentModel: cohere,
                agentModelAgentId: 'pi',
            }));
            expect(created?.id).to.equal('conv-route');
            expect(h.bodies).to.have.length(1);
            expect(h.bodies[0].agent).to.equal('pi');
            expect(h.bodies[0].agentModel).to.deep.equal(cohere);
            expect(h.routed).to.deep.equal(['pi']);
        });

        it('without a cwd prepares it first and routes exactly once', async () => {
            const h = uiRouting({ projectCwd: undefined });
            await withCreateStub(h, () => h.ui.submitBackgroundAgentTask(project, 'build it', {
                openConversation: false,
                selectedAgentId: 'pi',
                agentModel: cohere,
                agentModelAgentId: 'pi',
            }));
            expect(h.prepared).to.have.length(1);
            expect(h.routed).to.deep.equal(['pi']);
            expect(h.bodies).to.have.length(1);
            expect(h.bodies[0].cwd).to.equal('/repo/app');
            expect(h.bodies[0].agent).to.equal('pi');
            expect(h.bodies[0].agentModel).to.deep.equal(cohere);
        });

        it('without a cwd that cannot be prepared sends nothing and says the project is being prepared', async () => {
            const h = uiRouting({
                projectCwd: undefined,
                prepare: async () => { throw new Error('Timed out after 90s while preparing the repository.'); },
            });
            const created = await withCreateStub(h, () => h.ui.submitBackgroundAgentTask(project, 'build it', {
                openConversation: false,
                selectedAgentId: 'pi',
                agentModel: cohere,
            }));
            expect(created).to.equal(undefined);
            expect(h.routed).to.be.empty;
            expect(h.bodies).to.be.empty;
            expect(h.rolledBack).to.have.length(1);
            expect(document.querySelector('.theia-mobile-snackbar-message')?.textContent).to.equal('Preparing the project…');
        });

        it('a model of another harness blocks the send and opens the model picker', async () => {
            const h = uiRouting({ projectCwd: '/repo/app' });
            let pickerOpened = 0;
            const created = await withCreateStub(h, () => h.ui.submitBackgroundAgentTask(project, 'build it', {
                openConversation: false,
                selectedAgentId: 'pi',
                agentModel: beamFree,
                agentModelAgentId: 'opencode',
                openModelPicker: () => { pickerOpened++; },
            }));
            expect(created).to.equal(undefined);
            expect(h.bodies).to.be.empty;
            expect(pickerOpened).to.equal(1);
            expect(h.rolledBack).to.have.length(1);
        });
    });
});
