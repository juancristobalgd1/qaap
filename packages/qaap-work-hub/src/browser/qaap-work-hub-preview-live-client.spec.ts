// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { JSDOM } from 'jsdom';
import type { EmbeddedAgentPreviewChrome } from '@theia/qaap-adapters/lib/browser/qaap-agent-preview-chrome';
import type { QaapNativeBrowserBridge } from '@theia/qaap-adapters/lib/browser/qaap-native-browser-bridge';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { QaapAgentPreviewLiveResultPayload } from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import {
    QaapWorkHubPreviewLiveClient,
    type QaapWorkHubPreviewLiveHost,
} from './qaap-work-hub-preview-live-client';

disableImportJSDOM();

function installDom(): () => void {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:41234/' });
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevDocument = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).window = dom.window;
    (globalThis as Record<string, unknown>).document = dom.window.document;
    return () => {
        dom.window.close();
        (globalThis as Record<string, unknown>).window = prevWindow;
        (globalThis as Record<string, unknown>).document = prevDocument;
    };
}

describe('QaapWorkHubPreviewLiveClient', () => {
    let cleanupDom: () => void;

    const project = { id: 'proj-1', name: 'Demo', uri: 'file:///demo', isCurrent: true } as unknown as MobileProjectEntry;
    const summary = { id: 'conv-1', title: 'Test chat' } as unknown as QaapAgentConversationSummaryDTO;

    beforeEach(() => {
        cleanupDom = installDom();
    });

    afterEach(() => {
        cleanupDom();
    });

    it('auto-opens and mounts the right-side Browser panel on desktop ensure-open events', () => {
        const opened: Array<{ url: string; hardReload?: boolean }> = [];
        const activities: Array<string | undefined> = [];
        const root = document.createElement('div');
        document.body.append(root);
        let mountedChrome: EmbeddedAgentPreviewChrome | undefined;

        const host: QaapWorkHubPreviewLiveHost = {
            isVisible: () => true,
            getActiveTarget: () => ({ project, summary }),
            getActiveTab: () => 'messages',
            openAndMountPreview: (_target, url, options) => {
                opened.push({ url, hardReload: options?.hardReload });
                mountedChrome = {
                    root,
                    frame: document.createElement('iframe'),
                    controller: {} as EmbeddedAgentPreviewChrome['controller'],
                    setUrl: () => undefined,
                    setVersion: () => undefined,
                    getCurrentUrl: () => url,
                    hasUnsavedUrlDraft: () => false,
                    isFrameFocused: () => false,
                    navigate: () => undefined,
                    reload: () => undefined,
                    setAgentActivity: label => activities.push(label),
                    dispose: () => undefined,
                };
            },
            stagePreviewReady: () => undefined,
            getMountedPreviewChrome: () => mountedChrome,
        };

        const client = new QaapWorkHubPreviewLiveClient(host, {
            isAuxPanelLayout: () => true,
        });
        client.handleEvent({
            kind: 'ensure-open',
            conversationId: 'conv-1',
            previewId: 'prev-1',
            previewPath: '/qaap-preview/prev-1/',
            operation: 'start',
            actionLabel: 'Opening preview',
            timestamp: Date.now(),
        });

        expect(opened).to.deep.equal([{ url: 'http://127.0.0.1:41234/qaap-preview/prev-1/', hardReload: false }]);
        expect(activities[0]).to.contain('Opening preview');
        client.dispose();
    });

    it('stages preview without hijacking Chat on mobile narrow layout when on messages tab', () => {
        const opened: string[] = [];
        const staged: string[] = [];
        const host: QaapWorkHubPreviewLiveHost = {
            isVisible: () => true,
            getActiveTarget: () => ({ project, summary }),
            getActiveTab: () => 'messages',
            openAndMountPreview: (_target, url) => opened.push(url),
            stagePreviewReady: (_target, url) => staged.push(url),
            getMountedPreviewChrome: () => undefined,
        };

        const client = new QaapWorkHubPreviewLiveClient(host, {
            isAuxPanelLayout: () => false,
        });
        client.handleEvent({
            kind: 'ensure-open',
            conversationId: 'conv-1',
            previewId: 'prev-1',
            previewPath: '/qaap-preview/prev-1/',
            operation: 'start',
            timestamp: Date.now(),
        });

        expect(opened).to.deep.equal([]);
        expect(staged).to.deep.equal(['http://127.0.0.1:41234/qaap-preview/prev-1/']);
        client.dispose();
    });

    it('opens the right-side Browser and executes live interact commands via QaapNativeBrowserBridge', async () => {
        const root = document.createElement('div');
        document.body.append(root);
        let activeTab = 'messages';
        let mountedChrome: EmbeddedAgentPreviewChrome | undefined;
        const posted: Array<Record<string, unknown>> = [];
        const interactCalls: Array<{ viewId: string; action: string; text?: string }> = [];

        const nativeBridge = {
            agentInteract: async (viewId: string, req: { action: string; text?: string }) => {
                interactCalls.push({ viewId, action: req.action, text: req.text });
                return {
                    url: 'http://127.0.0.1:41234/qaap-preview/prev-1/',
                    title: 'Clicked!',
                    readiness: 'render_ready' as const,
                    summary: 'Page rendered.',
                    issues: [],
                    text: 'Counter: 1',
                    note: 'untrusted',
                };
            },
        } as unknown as QaapNativeBrowserBridge;

        const host: QaapWorkHubPreviewLiveHost = {
            isVisible: () => true,
            getActiveTarget: () => ({ project, summary }),
            getActiveTab: () => activeTab,
            openAndMountPreview: (_target, url) => {
                activeTab = 'preview';
                mountedChrome = {
                    root,
                    frame: document.createElement('iframe'),
                    controller: {} as EmbeddedAgentPreviewChrome['controller'],
                    setUrl: () => undefined,
                    setVersion: () => undefined,
                    getCurrentUrl: () => url,
                    hasUnsavedUrlDraft: () => false,
                    isFrameFocused: () => false,
                    navigate: () => undefined,
                    reload: () => undefined,
                    ensureNativeViewReady: async () => 'qaap-nb-42',
                    setAgentActivity: () => undefined,
                    dispose: () => undefined,
                };
            },
            stagePreviewReady: () => undefined,
            getMountedPreviewChrome: () => mountedChrome,
        };

        const client = new QaapWorkHubPreviewLiveClient(host, {
            isAuxPanelLayout: () => true,
            getNativeBridge: () => nativeBridge,
            fetchImpl: (async (_url: unknown, init?: RequestInit) => {
                posted.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
                return { ok: true } as Response;
            }) as typeof fetch,
        });

        client.handleEvent({
            kind: 'command',
            requestId: 'req-1',
            conversationId: 'conv-1',
            previewId: 'prev-1',
            previewPath: '/qaap-preview/prev-1/',
            operation: 'interact',
            request: { action: 'click', text: 'Play' },
            actionLabel: 'Clicking Play',
            timestamp: Date.now(),
        });

        await new Promise(resolve => setTimeout(resolve, 60));

        expect(activeTab).to.equal('preview');
        expect(interactCalls).to.deep.equal([{ viewId: 'qaap-nb-42', action: 'click', text: 'Play' }]);
        expect(posted).to.have.lengthOf(1);
        expect(posted[0].requestId).to.equal('req-1');
        expect(posted[0].handled).to.equal(true);
        expect(posted[0].ok).to.equal(true);
        expect((posted[0].result as { text: string }).text).to.equal('Counter: 1');
        client.dispose();
    });

    it('declines commands for another conversation immediately without opening the panel', async () => {
        const opened: string[] = [];
        const posted: Array<Record<string, unknown>> = [];
        const host: QaapWorkHubPreviewLiveHost = {
            isVisible: () => true,
            getActiveTarget: () => ({ project, summary }),
            getActiveTab: () => 'messages',
            openAndMountPreview: (_target, url) => opened.push(url),
            stagePreviewReady: () => undefined,
            getMountedPreviewChrome: () => undefined,
        };

        const client = new QaapWorkHubPreviewLiveClient(host, {
            isAuxPanelLayout: () => true,
            fetchImpl: (async (_url: unknown, init?: RequestInit) => {
                posted.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
                return { ok: true } as Response;
            }) as typeof fetch,
        });

        client.handleEvent({
            kind: 'command',
            requestId: 'req-other',
            conversationId: 'conv-other',
            previewId: 'prev-other',
            previewPath: '/qaap-preview/prev-other/',
            operation: 'snapshot',
            request: {},
            timestamp: Date.now(),
        });

        await new Promise(resolve => setTimeout(resolve, 30));

        expect(opened).to.deep.equal([]);
        expect(posted).to.deep.equal([{ requestId: 'req-other', handled: false }]);
        client.dispose();
    });

    it('reports a handled result that the endpoint refuses as a failure, instead of letting the command time out', async () => {
        class ExposedLiveClient extends QaapWorkHubPreviewLiveClient {
            send(payload: QaapAgentPreviewLiveResultPayload): Promise<void> {
                return this.postResult(payload);
            }
        }
        const host = {
            isVisible: () => true,
            getActiveTarget: () => undefined,
            getActiveTab: () => 'messages',
            openAndMountPreview: () => undefined,
            stagePreviewReady: () => undefined,
            getMountedPreviewChrome: () => undefined,
        } as unknown as QaapWorkHubPreviewLiveHost;
        const posted: Array<Record<string, unknown>> = [];
        const statuses = [413, 200];
        const client = new ExposedLiveClient(host, {
            fetchImpl: (async (_url: unknown, init?: RequestInit) => {
                posted.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
                const status = statuses.shift() ?? 200;
                return { ok: status < 300, status } as Response;
            }) as typeof fetch,
        });

        await client.send({ requestId: 'req-big', handled: true, ok: true, result: { tsv: 'x' } });

        expect(posted).to.have.lengthOf(2);
        expect(posted[0]).to.deep.include({ requestId: 'req-big', handled: true, ok: true });
        expect(posted[1]).to.deep.include({ requestId: 'req-big', handled: true, ok: false });
        expect(String(posted[1].error)).to.contain('too large');
        client.dispose();
    });

    it('auto-opens the right-side Terminal tab and attaches the agent terminal on desktop terminal-open events', () => {
        const attached: Array<{ terminalId: number; title?: string; cwd?: string }> = [];
        const host: QaapWorkHubPreviewLiveHost = {
            isVisible: () => true,
            getActiveTarget: () => ({ project, summary }),
            getActiveTab: () => 'messages',
            openAndMountPreview: () => undefined,
            stagePreviewReady: () => undefined,
            getMountedPreviewChrome: () => undefined,
            openAndAttachTerminal: (_target, terminalId, options) => {
                attached.push({ terminalId, title: options?.title, cwd: options?.cwd });
            },
        };

        const client = new QaapWorkHubPreviewLiveClient(host, {
            isAuxPanelLayout: () => true,
        });
        client.handleEvent({
            kind: 'terminal-open',
            conversationId: 'conv-1',
            terminalId: 800272424,
            title: 'workspace',
            cwd: '/Users/jc/.qaap/worktree',
            operation: 'create',
            timestamp: Date.now(),
        });
        client.handleEvent({
            kind: 'terminal-open',
            conversationId: 'conv-other',
            terminalId: 999,
            operation: 'create',
            timestamp: Date.now(),
        });

        expect(attached).to.deep.equal([
            { terminalId: 800272424, title: 'workspace', cwd: '/Users/jc/.qaap/worktree' },
        ]);
        client.dispose();
    });

    it('keeps the first flow in the visible frame while an isolated preview is being replaced', async () => {
        const url = 'http://127.0.0.1:41234/qaap-preview/prev-1/';
        const root = document.createElement('div');
        const frame = document.createElement('iframe');
        root.append(frame);
        document.body.append(root);
        let reads = 0;
        Object.defineProperty(frame, 'contentWindow', {
            get: () => {
                if (++reads === 1) {
                    throw new Error('Cross-origin navigation pending');
                }
                return { location: { href: url }, document: { readyState: 'complete', title: 'Visible preview' } };
            },
        });
        const navigations: string[] = [];
        const chrome = {
            root, frame,
            getCurrentUrl: () => 'http://isolated.localhost:41234/',
            hasUnsavedUrlDraft: () => false,
            setUrl: (target: string) => navigations.push(target),
            setAgentActivity: () => undefined,
        } as unknown as EmbeddedAgentPreviewChrome;
        const host: QaapWorkHubPreviewLiveHost = {
            isVisible: () => true,
            getActiveTarget: () => ({ project, summary }),
            getActiveTab: () => 'preview',
            openAndMountPreview: () => undefined,
            stagePreviewReady: () => undefined,
            getMountedPreviewChrome: () => chrome,
        };
        let resolveResult: (value: QaapAgentPreviewLiveResultPayload) => void;
        const posted = new Promise<QaapAgentPreviewLiveResultPayload>(resolve => { resolveResult = resolve; });
        const client = new QaapWorkHubPreviewLiveClient(host, {
            isAuxPanelLayout: () => true,
            fetchImpl: (async (_url: unknown, init?: RequestInit) => {
                resolveResult(JSON.parse(String(init?.body)));
                return { ok: true, status: 200 } as Response;
            }) as typeof fetch,
        });
        try {
            client.handleEvent({
                kind: 'command', requestId: 'live-flow', conversationId: 'conv-1',
                previewId: 'prev-1', previewPath: '/qaap-preview/prev-1/',
                operation: 'flow', request: { steps: [{ op: 'wait', waitMs: 1 }] }, timestamp: Date.now(),
            });
            const outcome = await posted;
            expect(navigations).to.deep.equal([url]);
            expect(outcome).to.deep.include({ handled: true, ok: true });
            expect(outcome.result).to.deep.include({ ok: true, url, completedSteps: 1 });
        } finally {
            client.dispose();
            root.remove();
        }
    });

    it('runs check/uncheck by row text in the visible frame and returns the refreshed controls', async () => {
        const url = 'http://127.0.0.1:41234/qaap-preview/prev-1/';
        const app = new JSDOM(
            `<!doctype html><html><head><title>Todos</title></head><body>
                <ul><li><input type="checkbox"><span>Comprar leche</span></li><li><input type="checkbox"><span>Probar QaaqDive</span></li></ul>
                <p id="count">Pendientes: 2</p>
            </body></html>`,
            { url, runScripts: 'outside-only' },
        );
        Object.defineProperty(app.window, 'matchMedia', { value: () => ({ matches: true }), configurable: true });
        const rect = { left: 10, top: 10, right: 50, bottom: 30, width: 40, height: 20, x: 10, y: 10, toJSON: () => ({}) };
        app.window.HTMLElement.prototype.getBoundingClientRect = () => rect as DOMRect;
        const boxes = Array.from(app.window.document.querySelectorAll('input')) as HTMLInputElement[];
        for (const box of boxes) {
            box.addEventListener('change', () => {
                app.window.document.getElementById('count')!.textContent = `Pendientes: ${boxes.filter(b => !b.checked).length}`;
            });
        }
        const root = document.createElement('div');
        const frame = document.createElement('iframe');
        root.append(frame);
        document.body.append(root);
        Object.defineProperty(frame, 'contentWindow', { get: () => app.window });
        const chrome = {
            root, frame,
            getCurrentUrl: () => url,
            hasUnsavedUrlDraft: () => false,
            setUrl: () => undefined,
            setAgentActivity: () => undefined,
        } as unknown as EmbeddedAgentPreviewChrome;
        const host: QaapWorkHubPreviewLiveHost = {
            isVisible: () => true,
            getActiveTarget: () => ({ project, summary }),
            getActiveTab: () => 'preview',
            openAndMountPreview: () => undefined,
            stagePreviewReady: () => undefined,
            getMountedPreviewChrome: () => chrome,
        };
        let resolveResult: (value: QaapAgentPreviewLiveResultPayload) => void;
        const posted = new Promise<QaapAgentPreviewLiveResultPayload>(resolve => { resolveResult = resolve; });
        const client = new QaapWorkHubPreviewLiveClient(host, {
            isAuxPanelLayout: () => true,
            fetchImpl: (async (_url: unknown, init?: RequestInit) => {
                resolveResult(JSON.parse(String(init?.body)));
                return { ok: true, status: 200 } as Response;
            }) as typeof fetch,
        });
        try {
            client.handleEvent({
                kind: 'command', requestId: 'live-check', conversationId: 'conv-1',
                previewId: 'prev-1', previewPath: '/qaap-preview/prev-1/',
                operation: 'flow', request: { fast: true, steps: [
                    { op: 'check', target: 'Comprar leche' },
                    { op: 'check', target: 'Comprar leche' },
                    { op: 'uncheck', target: 'Probar QaaqDive' },
                    { op: 'assert', text: 'Pendientes: 1' },
                ] }, timestamp: Date.now(),
            });
            const outcome = await posted;
            expect(outcome).to.deep.include({ handled: true, ok: true });
            const result = outcome.result as { ok: boolean; steps: Array<Record<string, unknown>>; elements?: Array<Record<string, unknown>> };
            expect(result.ok, JSON.stringify(result.steps)).to.equal(true);
            expect(result.steps.slice(0, 3).map(step => [step.checked, step.matched])).to.deep.equal([
                [true, 'Comprar leche'], [true, 'Comprar leche (already checked)'], [false, 'Probar QaaqDive (already unchecked)'],
            ]);
            expect(boxes.map(box => box.checked)).to.deep.equal([true, false]);
            expect(result.elements?.map(el => [el.text, el.checked])).to.deep.equal([['Comprar leche', true], ['Probar QaaqDive', false]]);
        } finally {
            client.dispose();
            root.remove();
            app.window.close();
        }
    });

    it('stops an active sequence and queued input, then accepts a fresh command on the same page', async () => {
        const url = 'http://127.0.0.1:41234/qaap-preview/prev-1/';
        const app = new JSDOM('<button>Play</button>', { url, runScripts: 'outside-only' });
        const frame = document.createElement('iframe');
        document.body.append(frame);
        Object.defineProperty(frame, 'contentWindow', { get: () => app.window });
        const chrome = { root: frame, frame, getCurrentUrl: () => url, setAgentActivity: () => undefined } as unknown as EmbeddedAgentPreviewChrome;
        const submitted: string[] = [];
        let started: () => void;
        const waiting = new Promise<void>(resolve => { started = resolve; });
        class Client extends QaapWorkHubPreviewLiveClient {
            protected override sleep(ms: number): Promise<void> {
                if (ms === 5000) {
                    started();
                }
                return super.sleep(ms);
            }
            protected override async postResult(payload: QaapAgentPreviewLiveResultPayload): Promise<void> {
                submitted.push(payload.requestId);
            }
            drain(): Promise<void> {
                return this.commandChain;
            }
        }
        const client = new Client({
            isVisible: () => true,
            getActiveTarget: () => ({ project, summary }),
            getActiveTab: () => 'preview',
            openAndMountPreview: () => undefined,
            stagePreviewReady: () => undefined,
            getMountedPreviewChrome: () => chrome,
        }, { isAuxPanelLayout: () => true });
        const command = {
            kind: 'command', conversationId: 'conv-1', previewId: 'prev-1', previewPath: '/qaap-preview/prev-1/', timestamp: Date.now(),
        } as const;
        try {
            client.handleEvent({ ...command, requestId: 'active', operation: 'flow', request: {
                steps: [{ op: 'wait', waitMs: 5000 }, { op: 'click', target: 'Play' }],
            } });
            client.handleEvent({ ...command, requestId: 'queued', operation: 'evaluate', request: { expression: 'document.title = "queued"' } });
            await waiting;
            for (const requestId of ['active', 'queued']) {
                client.handleEvent({ kind: 'cancel', requestId, timestamp: Date.now() });
            }
            client.handleEvent({ ...command, requestId: 'fresh', operation: 'flow', request: { steps: [{ op: 'wait', waitMs: 1 }] } });
            await client.drain();
            expect(submitted).to.deep.equal(['fresh']);
            expect(app.window.document.title).to.equal('');
        } finally {
            client.dispose();
            app.window.close();
        }
    });

    it('routes QaaqDive flow commands to the native browser bridge when available', async () => {
        const root = document.createElement('div');
        document.body.append(root);
        const flowRequests: unknown[] = [];
        const posted: Array<Record<string, unknown>> = [];
        const chrome: EmbeddedAgentPreviewChrome = {
            root,
            frame: document.createElement('iframe'),
            controller: {} as EmbeddedAgentPreviewChrome['controller'],
            setUrl: () => undefined,
            setVersion: () => undefined,
            getCurrentUrl: () => 'http://127.0.0.1:41234/qaap-preview/prev-1/',
            hasUnsavedUrlDraft: () => false,
            isFrameFocused: () => false,
            navigate: () => undefined,
            reload: () => undefined,
            ensureNativeViewReady: async () => 'view-1',
            dispose: () => undefined,
        };
        const bridge = {
            agentFlow: async (_viewId: string, req: unknown) => {
                flowRequests.push(req);
                return {
                    ok: true,
                    completedSteps: 2,
                    totalSteps: 2,
                    durationMs: 58,
                    url: 'http://127.0.0.1:41234/qaap-preview/prev-1/done',
                    readiness: 'render_ready' as const,
                    steps: [
                        { index: 0, op: 'fill' as const, ok: true, ms: 25, matched: 'Email' },
                        { index: 1, op: 'click' as const, ok: true, ms: 33, matched: 'Submit' },
                    ],
                    issues: [],
                    note: 'untrusted',
                };
            },
        } as unknown as QaapNativeBrowserBridge;
        const host: QaapWorkHubPreviewLiveHost = {
            isVisible: () => true,
            getActiveTarget: () => ({ project, summary }),
            getActiveTab: () => 'preview',
            openAndMountPreview: () => undefined,
            stagePreviewReady: () => undefined,
            getMountedPreviewChrome: () => chrome,
        };

        const client = new QaapWorkHubPreviewLiveClient(host, {
            isAuxPanelLayout: () => true,
            getNativeBridge: () => bridge,
            fetchImpl: (async (_url: unknown, init?: RequestInit) => {
                posted.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
                return { ok: true, status: 200 } as Response;
            }) as typeof fetch,
        });

        client.handleEvent({
            kind: 'command',
            requestId: 'req-flow-1',
            conversationId: 'conv-1',
            previewId: 'prev-1',
            previewPath: '/qaap-preview/prev-1/',
            operation: 'flow',
            request: {
                steps: [
                    { op: 'fill', target: 'Email', value: 'demo@qaap.dev' },
                    { op: 'click', target: 'Submit' },
                ],
                fast: true,
            },
            timestamp: Date.now(),
        });

        await new Promise(resolve => setTimeout(resolve, 40));

        expect(flowRequests).to.have.lengthOf(1);
        expect(posted).to.have.lengthOf(1);
        expect(posted[0]).to.deep.include({ requestId: 'req-flow-1', handled: true, ok: true });
        expect((posted[0].result as { durationMs: number; steps: unknown[] }).steps).to.have.lengthOf(2);
        client.dispose();
    });
});
