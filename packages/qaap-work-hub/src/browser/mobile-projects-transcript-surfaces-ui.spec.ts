// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();
const browserGlobals = globalThis as unknown as { DragEvent?: unknown };
if (!browserGlobals.DragEvent) {
    browserGlobals.DragEvent = class DragEvent { };
}

import { expect } from 'chai';
import URI from '@theia/core/lib/common/uri';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { ExecutionSurfaceTabId } from '@theia/qaap-shared-core/lib/common/qaap-execution-surface-tabs';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import {
    MobileProjectsTranscriptSurfacesUi,
    type MobileProjectsTranscriptSurfacesHost,
} from './mobile-projects-transcript-surfaces-ui';
import type { MobileProjectsTranscriptHistoryUi } from '@theia/qaap-transcript/lib/browser/mobile-projects-transcript-history-ui';
import type { QaapMonorepoAppCandidate } from '@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-types';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import * as sinon from 'sinon';
import {
    fallBackFromSupersededTranscriptPreviewExtracted,
    handleUnavailableTranscriptPreviewExtracted,
    retireSupersededConversationPortHint,
    scheduleRestoredPreviewClaimPollExtracted,
    transcriptPreviewTabProbeModeExtracted,
} from './mobile-projects-transcript-surfaces-ui-timeline';
import {
    findTranscriptPreviewPortHint,
    resetTranscriptPreviewHintStateForTests,
} from '@theia/qaap-shared-core/lib/common/qaap-transcript-preview-offer';
import { resetTranscriptPreviewToEmptyExtracted, USER_NAVIGATED_PREVIEW_CLASS } from './mobile-projects-transcript-surfaces-ui-tool-pills';
import { TRANSCRIPT_PREVIEW_TAB_PROBE_MAX_MS, TRANSCRIPT_PREVIEW_TAB_PROBE_MS } from './mobile-projects-transcript-surfaces-ui-activity';
import { firstInPriorityOrder } from './mobile-projects-transcript-surfaces-ui-thought-brief';
import { TRANSCRIPT_PREVIEW_IDENTITY_WATCH_MAX_MS } from './mobile-projects-transcript-surfaces-ui-timeline';
import { TRANSCRIPT_PREVIEW_IDENTITY_WATCH_MS } from './mobile-projects-transcript-surfaces-ui';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

disableImportJSDOM();

const historyUiStub = {} as unknown as MobileProjectsTranscriptHistoryUi;

class TestTranscriptSurfacesUi extends MobileProjectsTranscriptSurfacesUi {
    pickApp(apps: readonly QaapMonorepoAppCandidate[]): Promise<QaapMonorepoAppCandidate | undefined> {
        return this.pickTranscriptPreviewApp(apps);
    }
}

class SwitchTrackingTranscriptSurfacesUi extends MobileProjectsTranscriptSurfacesUi {
    switchCalls = 0;

    override switchTranscriptPreviewApp(): Promise<void> {
        this.switchCalls += 1;
        return Promise.resolve();
    }
}

function sampleApps(): QaapMonorepoAppCandidate[] {
    return ['alpha', 'beta'].map((name, index) => ({
        rootUri: new URI(`file:///tmp/demo/apps/${name}`),
        relativePath: `apps/${name}`,
        name,
        kind: 'node-vite',
        devCommand: 'npm run dev',
        devCommandLabel: 'npm run dev',
        expectedPort: 5173 + index,
    }));
}

function sampleProject(): MobileProjectEntry {
    return {
        id: 'p1',
        name: 'Demo',
        color: '#8EB5DC',
        branch: 'main',
        status: 'idle',
        task: '',
        progress: 0,
        agents: [],
        lastActive: 'now',
        tokens: '0',
        cost: '$0',
        pinned: false,
        isCurrent: true,
    };
}

function sampleSummary(): QaapAgentConversationSummaryDTO {
    return {
        id: 'conv-1',
        cwd: '/tmp/demo',
        agentId: 'codex',
        title: 'Demo',
        status: 'streaming',
        createdAt: 1,
        updatedAt: 2,
        messageCount: 1,
    };
}

function buildSyncHeaderPreviewHost(options: {
    activeTab?: ExecutionSurfaceTabId;
    transcriptPreviewRequestPending?: boolean;
    transcriptPreviewRequestRunning?: boolean;
} = {}): {
    host: MobileProjectsTranscriptSurfacesHost;
    setExecutionSurfaceTabCalls: ExecutionSurfaceTabId[];
    showOnlyExecutionSurfaceTabCalls: ExecutionSurfaceTabId[];
} {
    let activeTab: ExecutionSurfaceTabId = options.activeTab ?? 'messages';
    const setExecutionSurfaceTabCalls: ExecutionSurfaceTabId[] = [];
    const showOnlyExecutionSurfaceTabCalls: ExecutionSurfaceTabId[] = [];
    const headerPreviewRunHost = document.createElement('div');
    headerPreviewRunHost.hidden = true;
    const host = {
        headerPreviewRunHost,
        headerFilesMoreHost: document.createElement('div'),
        headerViewModeSwitchHost: document.createElement('div'),
        root: document.createElement('div'),
        transcriptPreviewRequestPending: options.transcriptPreviewRequestPending ?? false,
        transcriptPreviewRequestRunning: options.transcriptPreviewRequestRunning ?? false,
        transcriptPreviewSuppressedByUser: false,
        transcriptOpenProject: sampleProject(),
        transcriptOpenSummary: sampleSummary(),
        executionSurfaceTabsUi: {
            executionSurfaceTabForProject: () => activeTab,
            activeExecutionTab: () => activeTab,
            setExecutionSurfaceTab: (_project: MobileProjectEntry, tab: ExecutionSurfaceTabId) => {
                setExecutionSurfaceTabCalls.push(tab);
                activeTab = tab;
            },
            showOnlyExecutionSurfaceTab: (tab: ExecutionSurfaceTabId) => {
                showOnlyExecutionSurfaceTabCalls.push(tab);
                activeTab = tab;
            },
        },
    } as unknown as MobileProjectsTranscriptSurfacesHost;
    return { host, setExecutionSurfaceTabCalls, showOnlyExecutionSurfaceTabCalls };
}

describe('MobileProjectsTranscriptSurfacesUi — syncHeaderPreviewRunButton', () => {

    useSuiteJSDOM();

    afterEach(() => {
        document.body.replaceChildren();
    });

    it('does not switch to preview when pending and user is on messages tab', () => {
        const project = sampleProject();
        const summary = sampleSummary();
        const { host, setExecutionSurfaceTabCalls, showOnlyExecutionSurfaceTabCalls } = buildSyncHeaderPreviewHost({
            activeTab: 'messages',
            transcriptPreviewRequestPending: true,
        });
        const ui = new MobileProjectsTranscriptSurfacesUi(host, historyUiStub);

        ui.syncHeaderPreviewRunButton(project, summary);

        expect(setExecutionSurfaceTabCalls).to.not.include('preview');
        expect(showOnlyExecutionSurfaceTabCalls).to.not.include('preview');
        expect(host.executionSurfaceTabsUi.activeExecutionTab(project)).to.equal('messages');
        expect(host.headerPreviewRunHost.hidden).to.equal(true);
        expect(host.headerPreviewRunHost.querySelector('.theia-mobile-transcript-preview-run')).to.equal(null);
    });

    it('does not switch to preview when running and user is on messages tab', () => {
        const project = sampleProject();
        const summary = sampleSummary();
        const { host, setExecutionSurfaceTabCalls, showOnlyExecutionSurfaceTabCalls } = buildSyncHeaderPreviewHost({
            activeTab: 'messages',
            transcriptPreviewRequestRunning: true,
        });
        const ui = new MobileProjectsTranscriptSurfacesUi(host, historyUiStub);

        ui.syncHeaderPreviewRunButton(project, summary);

        expect(setExecutionSurfaceTabCalls).to.not.include('preview');
        expect(showOnlyExecutionSurfaceTabCalls).to.not.include('preview');
        expect(host.executionSurfaceTabsUi.activeExecutionTab(project)).to.equal('messages');
    });

    it('mounts the header play control when already on preview tab', () => {
        const project = sampleProject();
        const summary = sampleSummary();
        const { host, setExecutionSurfaceTabCalls, showOnlyExecutionSurfaceTabCalls } = buildSyncHeaderPreviewHost({
            activeTab: 'preview',
        });
        const ui = new MobileProjectsTranscriptSurfacesUi(host, historyUiStub);

        ui.syncHeaderPreviewRunButton(project, summary);

        expect(setExecutionSurfaceTabCalls).to.deep.equal([]);
        expect(showOnlyExecutionSurfaceTabCalls).to.deep.equal([]);
        expect(host.headerPreviewRunHost.hidden).to.equal(false);
        const previewButton = host.headerPreviewRunHost.querySelector<HTMLButtonElement>('.theia-mobile-transcript-preview-run');
        expect(previewButton).to.not.equal(null);
        expect(previewButton?.title).to.equal('Browser');
        expect(previewButton?.getAttribute('aria-label')).to.equal('Browser');
    });

    it('shows the selected monorepo app and exposes an explicit switch action', () => {
        const project = sampleProject();
        const summary = sampleSummary();
        const apps = sampleApps();
        const { host } = buildSyncHeaderPreviewHost({ activeTab: 'preview' });
        host.projectBootstrap = {
            getStateSnapshot: () => ({
                phase: 'running',
                descriptor: {
                    rootUri: new URI('file:///tmp/demo'),
                    name: 'demo',
                    kind: 'node-vite',
                    packageManager: 'npm',
                    installCommand: 'npm install',
                    nodeModulesPresent: true,
                    apps,
                },
                selectedApp: apps[0],
                previewUrl: 'http://localhost:5173',
            }),
        } as MobileProjectsTranscriptSurfacesHost['projectBootstrap'];
        const ui = new SwitchTrackingTranscriptSurfacesUi(host, historyUiStub);

        ui.syncHeaderPreviewRunButton(project, summary);

        const switchButton = host.headerPreviewRunHost.querySelector<HTMLButtonElement>(
            '.theia-mobile-transcript-preview-app-switch',
        );
        expect(switchButton?.textContent).to.contain('alpha');
        expect(switchButton?.getAttribute('aria-label')).to.contain('alpha');
        switchButton?.click();
        expect(ui.switchCalls).to.equal(1);
    });
});

describe('MobileProjectsTranscriptSurfacesUi — beginTranscriptDevPreviewRequest', () => {

    useSuiteJSDOM();

    afterEach(() => {
        document.body.replaceChildren();
    });

    it('clears a user Stop latch so Run app can remount Preview', () => {
        const project = sampleProject();
        const summary = sampleSummary();
        const { host } = buildSyncHeaderPreviewHost({ activeTab: 'preview' });
        (host as unknown as { projects: MobileProjectEntry[] }).projects = [project];
        host.transcriptPreviewSuppressedByUser = true;
        const ui = new MobileProjectsTranscriptSurfacesUi(host, historyUiStub);

        ui.beginTranscriptDevPreviewRequest(project, summary);

        expect(host.transcriptPreviewSuppressedByUser).to.equal(false);
        expect(host.transcriptPreviewRequestPending).to.equal(true);
        expect(host.transcriptPreviewRequestRunning).to.equal(true);
    });
});

describe('MobileProjectsTranscriptSurfacesUi — monorepo preview picker', () => {

    useSuiteJSDOM();

    afterEach(() => {
        document.body.replaceChildren();
    });

    it('shows every runnable app and resolves the selected one', async () => {
        const { host } = buildSyncHeaderPreviewHost();
        const ui = new TestTranscriptSurfacesUi(host, historyUiStub);
        const apps = sampleApps();

        const selectedPromise = ui.pickApp(apps);
        const items = document.querySelectorAll<HTMLButtonElement>('.theia-mobile-transcript-app-picker-item');
        expect(items).to.have.length(2);
        expect(items[0].textContent).to.contain('alpha');
        expect(items[1].textContent).to.contain('apps/beta');
        items[1].click();

        expect(await selectedPromise).to.equal(apps[1]);
        expect(document.querySelector('.theia-mobile-transcript-app-picker')).to.equal(null);
    });

    it('cancels without choosing an arbitrary app when Escape is pressed', async () => {
        const { host } = buildSyncHeaderPreviewHost();
        const ui = new TestTranscriptSurfacesUi(host, historyUiStub);
        const selectedPromise = ui.pickApp(sampleApps());

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

        expect(await selectedPromise).to.equal(undefined);
        expect(document.querySelector('.theia-mobile-transcript-app-picker')).to.equal(null);
    });
});

const PREVIEW_URL = 'http://localhost/qaap-dev/5173/';

function idleConversation(): QaapAgentConversationDTO {
    return { ...sampleSummary(), status: 'idle', messages: [] } as unknown as QaapAgentConversationDTO;
}

/** Preview-tab host after the agent finished: nothing mounted yet, the project knows its preview URL. */
function buildIdlePreviewHost(activeTab: ExecutionSurfaceTabId = 'preview'): MobileProjectsTranscriptSurfacesHost {
    const { host } = buildSyncHeaderPreviewHost({ activeTab });
    const transcriptPreviewHost = document.createElement('div');
    document.body.append(transcriptPreviewHost);
    Object.assign(host, {
        transcriptSheet: true,
        transcriptPreviewHost,
        transcriptOpenSummaryId: sampleSummary().id,
        transcriptLastConv: idleConversation(),
        projects: [{ ...sampleProject(), previewUrl: PREVIEW_URL }],
    });
    return host;
}

describe('MobileProjectsTranscriptSurfacesUi — preview disposal', () => {

    useSuiteJSDOM();

    afterEach(() => {
        document.body.replaceChildren();
    });

    it('disposes visible empty-preview chrome when only a stale conversation scope remains', () => {
        const host = buildIdlePreviewHost();
        const ui = new MobileProjectsTranscriptSurfacesUi(host, historyUiStub);
        const root = document.createElement('div');
        let disposeCount = 0;
        host.transcriptEmbeddedPreview = {
            root,
            dispose: () => { disposeCount += 1; },
        } as unknown as MobileProjectsTranscriptSurfacesHost['transcriptEmbeddedPreview'];
        ui.transcriptPreviewConversationScopeId = 'conv-1';

        ui.disposeTranscriptEmbeddedPreview();

        expect(disposeCount).to.equal(1);
        expect(host.transcriptEmbeddedPreview).to.equal(undefined);
        expect(ui.transcriptPreviewConversationScopeId).to.equal(undefined);
    });

    it('does not dispose the visible preview when removing a different conversation cache entry', () => {
        const host = buildIdlePreviewHost();
        const ui = new MobileProjectsTranscriptSurfacesUi(host, historyUiStub);
        const visibleRoot = document.createElement('div');
        const cachedRoot = document.createElement('div');
        let visibleDisposeCount = 0;
        let cachedDisposeCount = 0;
        const visible = {
            root: visibleRoot,
            dispose: () => { visibleDisposeCount += 1; },
        };
        ui.host.transcriptEmbeddedPreview = visible as unknown as MobileProjectsTranscriptSurfacesHost['transcriptEmbeddedPreview'];
        ui.transcriptPreviewConversationScopeId = 'conv-visible';
        ui.embeddedPreviewByConversationScopeId.set('conv-other', {
            root: cachedRoot,
            dispose: () => { cachedDisposeCount += 1; },
        } as unknown as NonNullable<MobileProjectsTranscriptSurfacesHost['transcriptEmbeddedPreview']>);

        ui.disposeTranscriptEmbeddedPreview('conv-other');

        expect(cachedDisposeCount).to.equal(1);
        expect(visibleDisposeCount).to.equal(0);
        expect(ui.host.transcriptEmbeddedPreview).to.equal(visible);
        expect(ui.transcriptPreviewConversationScopeId).to.equal('conv-visible');
    });
});

class ProbeTrackingTranscriptSurfacesUi extends MobileProjectsTranscriptSurfacesUi {
    refreshCalls = 0;

    override async refreshTranscriptPreviewTabProbe(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): Promise<void> {
        this.refreshCalls += 1;
        this.scheduleTranscriptPreviewTabProbe(project, summary);
    }
}

describe('MobileProjectsTranscriptSurfacesUi — Preview tab probe after the turn', () => {

    useSuiteJSDOM();

    let delays: number[];
    let pending: (() => void) | undefined;
    let originalSetTimeout: typeof window.setTimeout;

    beforeEach(() => {
        delays = [];
        pending = undefined;
        originalSetTimeout = window.setTimeout;
        window.setTimeout = ((handler: () => void, delay?: number) => {
            delays.push(delay ?? 0);
            pending = handler;
            return delays.length;
        }) as typeof window.setTimeout;
    });

    afterEach(() => {
        window.setTimeout = originalSetTimeout;
        document.body.replaceChildren();
    });

    function tick(): void {
        const handler = pending;
        pending = undefined;
        handler?.();
    }

    it('keeps probing an empty visible Preview tab while a dev server is expected', () => {
        const host = buildIdlePreviewHost();
        const ui = new MobileProjectsTranscriptSurfacesUi(host, historyUiStub);

        expect(ui.shouldKeepTranscriptPreviewTabProbe(sampleProject(), sampleSummary(), idleConversation())).to.equal(true);
    });

    it('stops once the Preview tab is hidden, the preview is suppressed, or nothing is expected', () => {
        const project = sampleProject();
        const summary = sampleSummary();
        const hidden = new MobileProjectsTranscriptSurfacesUi(buildIdlePreviewHost('messages'), historyUiStub);
        expect(hidden.shouldKeepTranscriptPreviewTabProbe(project, summary, idleConversation())).to.equal(false);

        const suppressedHost = buildIdlePreviewHost();
        suppressedHost.transcriptPreviewSuppressedByUser = true;
        const suppressed = new MobileProjectsTranscriptSurfacesUi(suppressedHost, historyUiStub);
        expect(suppressed.shouldKeepTranscriptPreviewTabProbe(project, summary, idleConversation())).to.equal(false);

        const nothingHost = buildIdlePreviewHost();
        (nothingHost as unknown as { projects: MobileProjectEntry[] }).projects = [project];
        const nothing = new MobileProjectsTranscriptSurfacesUi(nothingHost, historyUiStub);
        expect(nothing.shouldKeepTranscriptPreviewTabProbe(project, summary, idleConversation())).to.equal(false);
    });

    it('backs the idle probe off up to the ceiling and restarts it for another conversation', () => {
        const host = buildIdlePreviewHost();
        const ui = new ProbeTrackingTranscriptSurfacesUi(host, historyUiStub);
        const project = sampleProject();
        const summary = sampleSummary();

        ui.scheduleTranscriptPreviewTabProbe(project, summary);
        for (let i = 0; i < 6; i++) {
            tick();
        }

        expect(delays[0]).to.equal(TRANSCRIPT_PREVIEW_TAB_PROBE_MS);
        expect(delays).to.deep.equal([...delays].sort((a, b) => a - b));
        expect(delays[delays.length - 1]).to.equal(TRANSCRIPT_PREVIEW_TAB_PROBE_MAX_MS);

        const otherSummary = { ...summary, id: 'conv-2' };
        host.transcriptOpenSummaryId = otherSummary.id;
        ui.scheduleTranscriptPreviewTabProbe(project, otherSummary);
        expect(delays[delays.length - 1]).to.equal(TRANSCRIPT_PREVIEW_TAB_PROBE_MS);
    });

    /** The QA task: the agent checked its own server on :3002; the claimed preview runs elsewhere. */
    function conversationNaming3002(status: QaapAgentConversationDTO['status']): QaapAgentConversationDTO {
        return {
            ...sampleSummary(),
            status,
            messages: [
                { id: 'u1', role: 'user', content: 'Change the main title to red', createdAt: 1 },
                { id: 'a1', role: 'agent', content: 'Todo app running on http://localhost:3002', createdAt: 2 },
            ],
        } as unknown as QaapAgentConversationDTO;
    }

    it('backs off instead of sweeping every 900 ms while a mounted page already shows the preview', () => {
        const host = buildIdlePreviewHost();
        const ui = new MobileProjectsTranscriptSurfacesUi(host, historyUiStub);
        const project = sampleProject();
        const summary = sampleSummary();
        const root = document.createElement('div');
        host.transcriptPreviewHost!.append(root);
        host.transcriptEmbeddedPreview = { root } as unknown as MobileProjectsTranscriptSurfacesHost['transcriptEmbeddedPreview'];
        const streaming = conversationNaming3002('streaming');
        host.transcriptLastConv = streaming;

        // Nothing mounted for the section yet: the turn may be bringing the server up.
        expect(transcriptPreviewTabProbeModeExtracted(ui, project, summary, streaming)).to.equal('fast');
        ui.setMountedPreviewUrl(ui.previewScopeId(summary), 'http://a414701d.localhost:3000/');
        expect(transcriptPreviewTabProbeModeExtracted(ui, project, summary, streaming)).to.equal('idle');
        // Turn over, page showing: nothing left to discover.
        expect(transcriptPreviewTabProbeModeExtracted(ui, project, summary, conversationNaming3002('idle'))).to.equal(undefined);
        // An explicit start still probes fast.
        host.transcriptPreviewRequestPending = true;
        expect(transcriptPreviewTabProbeModeExtracted(ui, project, summary, streaming)).to.equal('fast');
    });

    it('retires the conversation\'s stale named port once the live claim was adopted, ending the idle probe', () => {
        resetTranscriptPreviewHintStateForTests();
        const host = buildIdlePreviewHost();
        const ui = new MobileProjectsTranscriptSurfacesUi(host, historyUiStub);
        const conv = conversationNaming3002('idle');
        host.transcriptLastConv = conv;
        host.projects = [sampleProject()];
        expect(ui.shouldKeepTranscriptPreviewTabProbe(sampleProject(), sampleSummary(), conv)).to.equal(true);

        // A stale URL on another port leaves the hint alone.
        retireSupersededConversationPortHint(ui, 'http://localhost/qaap-dev/5173/');
        expect(findTranscriptPreviewPortHint(conv)).to.equal(3002);

        retireSupersededConversationPortHint(ui, 'http://localhost/qaap-dev/3002/');
        expect(findTranscriptPreviewPortHint(conv)).to.equal(undefined);
        expect(ui.shouldKeepTranscriptPreviewTabProbe(sampleProject(), sampleSummary(), conv)).to.equal(false);
        resetTranscriptPreviewHintStateForTests();
    });
});

class FallbackTrackingTranscriptSurfacesUi extends MobileProjectsTranscriptSurfacesUi {
    rediscoveries = 0;

    override disposeTranscriptEmbeddedPreview(): void {
        this.host.transcriptEmbeddedPreview = undefined;
    }

    override mountTranscriptEmptyPreview(host: HTMLElement): void {
        const root = document.createElement('div');
        root.classList.add('theia-mod-empty-preview');
        host.append(root);
        this.host.transcriptEmbeddedPreview = { root } as unknown as MobileProjectsTranscriptSurfacesHost['transcriptEmbeddedPreview'];
    }

    override async discoverAndMountTranscriptPreviewIfReady(): Promise<void> {
        this.rediscoveries += 1;
    }
}

describe('MobileProjectsTranscriptSurfacesUi — superseded preview fallback', () => {

    useSuiteJSDOM();

    let snackbar: sinon.SinonStub;

    beforeEach(() => {
        snackbar = sinon.stub(MobileSnackbar, 'show');
    });

    afterEach(() => {
        snackbar.restore();
        document.body.replaceChildren();
    });

    function mountLiveRoot(ui: MobileProjectsTranscriptSurfacesUi, previewHost: HTMLElement, ...classes: string[]): HTMLElement {
        const root = document.createElement('div');
        root.classList.add(...classes);
        previewHost.append(root);
        ui.host.transcriptEmbeddedPreview = { root } as unknown as MobileProjectsTranscriptSurfacesHost['transcriptEmbeddedPreview'];
        return root;
    }

    it('blanks a superseded live page with a notice and rediscovers', () => {
        const host = buildIdlePreviewHost();
        const ui = new FallbackTrackingTranscriptSurfacesUi(host, historyUiStub);
        const previewHost = host.transcriptPreviewHost!;
        const live = mountLiveRoot(ui, previewHost);

        fallBackFromSupersededTranscriptPreviewExtracted(ui, previewHost, host.projects[0], sampleSummary(), PREVIEW_URL);

        expect(live.isConnected).to.equal(false);
        expect(host.transcriptEmbeddedPreview?.root.classList.contains('theia-mod-empty-preview')).to.equal(true);
        expect(host.projects[0].previewUrl).to.equal(undefined);
        expect(snackbar.calledOnce).to.equal(true);
        expect(snackbar.firstCall.args[1]).to.include({ kind: 'warning' });
        expect(ui.rediscoveries).to.equal(1);
    });

    it('releases its parked and visible previews with the panel, so no hidden frame keeps running the app', () => {
        const host = buildIdlePreviewHost();
        const ui = new FallbackTrackingTranscriptSurfacesUi(host, historyUiStub);
        const disposed: string[] = [];
        const chrome = (name: string) => ({ root: document.createElement('div'), dispose: () => { disposed.push(name); } }) as never;
        const offscreen = ui.getOrCreateOffscreenPreviewHost();
        offscreen.append(document.createElement('iframe'));
        ui.embeddedPreviewByConversationScopeId.set('conv-1', chrome('parked'));
        host.transcriptEmbeddedPreview = chrome('visible');

        ui.disposeEmbeddedPreviews();

        expect(disposed.sort()).to.deep.equal(['parked', 'visible']);
        expect(ui.embeddedPreviewByConversationScopeId.size).to.equal(0);
        expect(offscreen.isConnected).to.equal(false);
        expect(ui.getOrCreateOffscreenPreviewHost()).to.not.equal(offscreen);
    });

    it('stops rediscovering a stale candidate in a tight loop and hands over to the backed-off tab probe', () => {
        const host = buildIdlePreviewHost();
        const ui = new FallbackTrackingTranscriptSurfacesUi(host, historyUiStub);
        ui.transcriptPreviewProjectId = sampleProject().id;
        const probes: string[] = [];
        ui.scheduleTranscriptPreviewTabProbe = project => { probes.push(project.id); };
        const previewHost = host.transcriptPreviewHost!;

        // The agent's stale :3099 mention is rediscovered, fails the match and falls back again.
        for (let i = 0; i < 50; i++) {
            fallBackFromSupersededTranscriptPreviewExtracted(ui, previewHost, host.projects[0], sampleSummary(), 'http://localhost/qaap-dev/3099/');
        }

        expect(ui.rediscoveries).to.equal(3);
        expect(probes).to.have.length(47);
    });

    it('offers a Retry action that mounts the project\'s current preview', async () => {
        const host = buildIdlePreviewHost();
        const ui = new FallbackTrackingTranscriptSurfacesUi(host, historyUiStub);
        ui.transcriptPreviewProjectId = sampleProject().id;
        Object.assign(host, { projectsService: { recordProjectPreviewUrl: () => Promise.resolve() } });
        const mounted: string[] = [];
        ui.discoverProjectDevPreviewUrl = async () => 'http://localhost/qaap-dev/5174/';
        ui.tryMountProjectScopedPreview = async (_host, _project, _summary, _latest, url) => {
            mounted.push(url);
        };
        const previewHost = host.transcriptPreviewHost!;
        mountLiveRoot(ui, previewHost);

        fallBackFromSupersededTranscriptPreviewExtracted(ui, previewHost, host.projects[0], sampleSummary(), PREVIEW_URL);
        const options = snackbar.firstCall.args[1] as { actionLabel?: string; onAction?: () => void };
        expect(options.actionLabel).to.be.a('string').and.not.equal('');
        options.onAction?.();
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(mounted).to.deep.equal(['http://localhost/qaap-dev/5174/']);
        expect(host.projects[0].previewUrl).to.equal('http://localhost/qaap-dev/5174/');
    });

    it('aborts the scan of an earlier Retry when Retry is tapped again', async () => {
        const host = buildIdlePreviewHost();
        const ui = new FallbackTrackingTranscriptSurfacesUi(host, historyUiStub);
        ui.transcriptPreviewProjectId = sampleProject().id;
        const signals: AbortSignal[] = [];
        ui.discoverProjectDevPreviewUrl = async (_project, signal) => {
            signals.push(signal!);
            return undefined;
        };
        const previewHost = host.transcriptPreviewHost!;
        mountLiveRoot(ui, previewHost);

        fallBackFromSupersededTranscriptPreviewExtracted(ui, previewHost, host.projects[0], sampleSummary(), PREVIEW_URL);
        const retry = (snackbar.firstCall.args[1] as { onAction?: () => void }).onAction!;
        retry();
        retry();
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(signals).to.have.length(2);
        expect(signals[0].aborted).to.equal(true);
        expect(signals[1].aborted).to.equal(false);
    });

    it('offers to restart the dev server when Retry finds nothing running', async () => {
        const host = buildIdlePreviewHost();
        const ui = new FallbackTrackingTranscriptSurfacesUi(host, historyUiStub);
        ui.transcriptPreviewProjectId = sampleProject().id;
        const requests: Array<{ readonly allowAgentFallback?: boolean } | undefined> = [];
        ui.discoverProjectDevPreviewUrl = async () => undefined;
        ui.requestTranscriptPreview = async (_project, _summary, options) => {
            requests.push(options);
        };
        const previewHost = host.transcriptPreviewHost!;
        mountLiveRoot(ui, previewHost);

        fallBackFromSupersededTranscriptPreviewExtracted(ui, previewHost, host.projects[0], sampleSummary(), PREVIEW_URL);
        (snackbar.firstCall.args[1] as { onAction?: () => void }).onAction?.();
        await new Promise(resolve => setTimeout(resolve, 0));

        const restart = snackbar.secondCall.args[1] as { kind?: string; actionLabel?: string; onAction?: () => void };
        expect(restart.kind).to.equal('warning');
        expect(restart.actionLabel).to.be.a('string').and.not.equal('');
        restart.onAction?.();
        expect(requests).to.deep.equal([{ allowAgentFallback: false }]);
    });

    it('keeps a URL the user navigated to by hand, without a notice', () => {
        const host = buildIdlePreviewHost();
        const ui = new FallbackTrackingTranscriptSurfacesUi(host, historyUiStub);
        const previewHost = host.transcriptPreviewHost!;
        const live = mountLiveRoot(ui, previewHost, USER_NAVIGATED_PREVIEW_CLASS);

        fallBackFromSupersededTranscriptPreviewExtracted(ui, previewHost, host.projects[0], sampleSummary(), PREVIEW_URL);

        expect(host.transcriptEmbeddedPreview?.root).to.equal(live);
        expect(live.isConnected).to.equal(true);
        expect(snackbar.called).to.equal(false);
    });

    it('does not announce anything when only the empty state is replaced', () => {
        const host = buildIdlePreviewHost();
        const ui = new FallbackTrackingTranscriptSurfacesUi(host, historyUiStub);
        const previewHost = host.transcriptPreviewHost!;
        mountLiveRoot(ui, previewHost, 'theia-mod-empty-preview');

        fallBackFromSupersededTranscriptPreviewExtracted(ui, previewHost, host.projects[0], sampleSummary(), PREVIEW_URL);

        expect(snackbar.called).to.equal(false);
        expect(ui.rediscoveries).to.equal(1);
    });
});

class DiscoveryCountingTranscriptSurfacesUi extends MobileProjectsTranscriptSurfacesUi {
    discoveries = 0;

    override resolveTranscriptPreviewUrl(): string | undefined {
        return undefined;
    }

    override async discoverProjectDevPreviewUrl(): Promise<string | undefined> {
        this.discoveries += 1;
        return undefined;
    }
}

describe('MobileProjectsTranscriptSurfacesUi — idle preview discovery', () => {

    useSuiteJSDOM();

    afterEach(() => {
        document.body.replaceChildren();
    });

    it('reuses a recent discovery miss on idle probe ticks', async () => {
        const host = buildIdlePreviewHost();
        const ui = new DiscoveryCountingTranscriptSurfacesUi(host, historyUiStub);

        await ui.discoverAndMountTranscriptPreviewIfReady(sampleProject(), sampleSummary());
        await ui.discoverAndMountTranscriptPreviewIfReady(sampleProject(), sampleSummary());
        expect(ui.discoveries).to.equal(1);

        ui.transcriptPreviewIdleDiscovery.clear();
        await ui.discoverAndMountTranscriptPreviewIfReady(sampleProject(), sampleSummary());
        expect(ui.discoveries).to.equal(2);
    });

    it('always discovers afresh while a preview request is in flight', async () => {
        const host = buildIdlePreviewHost();
        host.transcriptPreviewRequestPending = true;
        const ui = new DiscoveryCountingTranscriptSurfacesUi(host, historyUiStub);

        await ui.discoverAndMountTranscriptPreviewIfReady(sampleProject(), sampleSummary());
        await ui.discoverAndMountTranscriptPreviewIfReady(sampleProject(), sampleSummary());
        expect(ui.discoveries).to.equal(2);
    });
});

describe('firstInPriorityOrder', () => {

    it('returns the earliest hit in list order even when a later item answers first', async () => {
        const delays = [30, 5, 1, 1];
        const result = await firstInPriorityOrder([0, 1, 2, 3], 4, async index => {
            await new Promise(resolve => setTimeout(resolve, delays[index]));
            return index >= 1 ? `hit-${index}` : undefined;
        });
        expect(result).to.equal('hit-1');
    });

    it('keeps at most `concurrency` probes in flight and stops launching after the answer', async () => {
        let inFlight = 0;
        let maxInFlight = 0;
        const started: number[] = [];
        const result = await firstInPriorityOrder(Array.from({ length: 12 }, (_, index) => index), 3, async index => {
            started.push(index);
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise(resolve => setTimeout(resolve, 1));
            inFlight -= 1;
            return index === 4 ? 'found' : undefined;
        });
        expect(result).to.equal('found');
        expect(maxInFlight).to.equal(3);
        expect(started.length).to.be.lessThan(12);
    });

    it('stops launching probes and resolves undefined once aborted', async () => {
        const controller = new AbortController();
        const started: number[] = [];
        const result = await firstInPriorityOrder(Array.from({ length: 10 }, (_, index) => index), 2, async index => {
            started.push(index);
            if (index === 1) {
                controller.abort();
            }
            await new Promise(resolve => setTimeout(resolve, 5));
            return index === 8 ? 'late-hit' : undefined;
        }, controller.signal);
        expect(result).to.equal(undefined);
        expect(started).to.deep.equal([0, 1]);
    });

    it('treats a rejected probe as a miss and resolves undefined when nothing hits', async () => {
        const result = await firstInPriorityOrder([1, 2, 3], 2, async index => {
            if (index === 2) {
                throw new Error('probe failed');
            }
            return undefined;
        });
        expect(result).to.equal(undefined);
    });
});

class VerifyCountingTranscriptSurfacesUi extends MobileProjectsTranscriptSurfacesUi {
    verifications = 0;

    override async verifyMountedTranscriptPreviewIdentity(): Promise<void> {
        this.verifications += 1;
    }
}

describe('MobileProjectsTranscriptSurfacesUi — preview identity watch backoff', () => {

    useSuiteJSDOM();

    let delays: number[];
    let originalSetTimeout: typeof window.setTimeout;

    beforeEach(() => {
        delays = [];
        originalSetTimeout = window.setTimeout;
        window.setTimeout = ((_handler: () => void, delay?: number) => {
            delays.push(delay ?? 0);
            return delays.length;
        }) as typeof window.setTimeout;
    });

    afterEach(() => {
        window.setTimeout = originalSetTimeout;
    });

    it('backs off while the mount stays healthy and resets on any other reschedule', () => {
        const ui = new MobileProjectsTranscriptSurfacesUi(buildIdlePreviewHost(), historyUiStub);
        const project = sampleProject();

        ui.scheduleTranscriptPreviewIdentityWatch(project);
        ui.scheduleTranscriptPreviewIdentityWatch(project, true);
        ui.scheduleTranscriptPreviewIdentityWatch(project, true);
        ui.scheduleTranscriptPreviewIdentityWatch(project, true);
        ui.scheduleTranscriptPreviewIdentityWatch(project);

        expect(delays).to.deep.equal([
            TRANSCRIPT_PREVIEW_IDENTITY_WATCH_MS,
            TRANSCRIPT_PREVIEW_IDENTITY_WATCH_MS * 2,
            TRANSCRIPT_PREVIEW_IDENTITY_WATCH_MAX_MS,
            TRANSCRIPT_PREVIEW_IDENTITY_WATCH_MAX_MS,
            TRANSCRIPT_PREVIEW_IDENTITY_WATCH_MS,
        ]);
        ui.stopTranscriptPreviewIdentityWatch();
    });

    it('checks right away and restarts the backoff when the tab becomes visible again', () => {
        const ui = new VerifyCountingTranscriptSurfacesUi(buildIdlePreviewHost(), historyUiStub);
        const project = sampleProject();
        ui.scheduleTranscriptPreviewIdentityWatch(project, true);
        ui.scheduleTranscriptPreviewIdentityWatch(project, true);
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        try {
            document.dispatchEvent(new window.Event('visibilitychange'));
        } finally {
            delete (document as unknown as { visibilityState?: string }).visibilityState;
        }

        expect(ui.verifications).to.equal(1);
        expect(ui.transcriptPreviewIdentityHealthyChecks).to.equal(0);
        expect(ui.transcriptPreviewIdentityWatchTimer).to.equal(undefined);
        // The listener went with the timer: a second visibility change does nothing.
        document.dispatchEvent(new window.Event('visibilitychange'));
        expect(ui.verifications).to.equal(1);
    });
});

class LossTrackingTranscriptSurfacesUi extends FallbackTrackingTranscriptSurfacesUi {
    tabProbes = 0;
    identityWatches = 0;
    mounted: string[] = [];
    restarts: Array<{ readonly allowAgentFallback?: boolean } | undefined> = [];

    override scheduleTranscriptPreviewTabProbe(): void {
        this.tabProbes += 1;
    }

    override scheduleTranscriptPreviewIdentityWatch(): void {
        this.identityWatches += 1;
    }

    override async tryMountProjectScopedPreview(_host: HTMLElement, _project: MobileProjectEntry, _summary: QaapAgentConversationSummaryDTO,
        _latest: MobileProjectEntry, url: string): Promise<void> {
        this.mounted.push(url);
    }

    override async requestTranscriptPreview(_project: MobileProjectEntry, _summary: QaapAgentConversationSummaryDTO,
        options?: { readonly allowAgentFallback?: boolean }): Promise<void> {
        this.restarts.push(options);
    }

    override bootstrapAppliesToProject(): boolean {
        return false;
    }
}

describe('MobileProjectsTranscriptSurfacesUi — unavailable preview causes', () => {

    useSuiteJSDOM();

    const STALE_URL = 'http://localhost/qaap-preview/p-old/';
    const globals = globalThis as unknown as { fetch: typeof fetch };
    let originalFetch: typeof fetch;
    let snackbar: sinon.SinonStub;

    beforeEach(() => {
        snackbar = sinon.stub(MobileSnackbar, 'show');
        originalFetch = globals.fetch;
    });

    afterEach(() => {
        snackbar.restore();
        globals.fetch = originalFetch;
        document.body.replaceChildren();
    });

    /** `/qaap-dev/api/current` answers with `body` (404 without one). */
    function answerCurrentClaim(body?: unknown): void {
        globals.fetch = (() => Promise.resolve(body === undefined
            ? new Response(JSON.stringify({ ready: false, previewUrl: '' }), { status: 404 })
            : new Response(JSON.stringify(body), { status: 200 }))) as typeof fetch;
    }

    function setup(options: { showingPage: boolean }): { ui: LossTrackingTranscriptSurfacesUi; previewHost: HTMLElement; live?: HTMLElement } {
        const host = buildIdlePreviewHost();
        Object.assign(host, {
            projects: [{ ...sampleProject(), previewUrl: STALE_URL }],
            projectsService: { getProjectCwd: () => undefined, recordProjectPreviewUrl: () => Promise.resolve() },
            preparedCwdByProjectId: new Map<string, string>(),
        });
        const ui = new LossTrackingTranscriptSurfacesUi(host, historyUiStub);
        ui.transcriptPreviewProjectId = sampleProject().id;
        const previewHost = host.transcriptPreviewHost!;
        let live: HTMLElement | undefined;
        if (options.showingPage) {
            live = document.createElement('div');
            previewHost.append(live);
            host.transcriptEmbeddedPreview = { root: live } as unknown as MobileProjectsTranscriptSurfacesHost['transcriptEmbeddedPreview'];
        }
        return { ui, previewHost, live };
    }

    function overlay(ui: MobileProjectsTranscriptSurfacesUi): HTMLElement | undefined {
        return ui.host.transcriptEmbeddedPreview?.root.querySelector<HTMLElement>('.theia-mobile-transcript-preview-empty-overlay') ?? undefined;
    }

    it('keeps a showing page when the backend is only unreachable', async () => {
        const { ui, previewHost, live } = setup({ showingPage: true });
        answerCurrentClaim();

        await handleUnavailableTranscriptPreviewExtracted(ui, previewHost, ui.host.projects[0], sampleSummary(), ui.host.projects[0], STALE_URL, 'unreachable');

        expect(live!.isConnected).to.equal(true);
        expect(ui.host.projects[0].previewUrl).to.equal(STALE_URL);
        expect(ui.identityWatches).to.equal(1);
        expect(snackbar.called).to.equal(false);
    });

    it('swaps silently to a newer live claim', async () => {
        const { ui, previewHost, live } = setup({ showingPage: true });
        answerCurrentClaim({ ready: true, previewUrl: 'http://localhost/qaap-preview/p-new/', previewId: 'p-new', conversationId: sampleSummary().id });

        await handleUnavailableTranscriptPreviewExtracted(ui, previewHost, ui.host.projects[0], sampleSummary(), ui.host.projects[0], STALE_URL, 'dead');

        expect(ui.mounted).to.deep.equal(['http://localhost/qaap-preview/p-new/']);
        expect(live!.isConnected).to.equal(true);
        expect(snackbar.called).to.equal(false);
    });

    it('explains a stopped dev server and offers to restart it instead of "replaced by a newer run"', async () => {
        const { ui, previewHost, live } = setup({ showingPage: true });
        answerCurrentClaim();

        await handleUnavailableTranscriptPreviewExtracted(ui, previewHost, ui.host.projects[0], sampleSummary(), ui.host.projects[0], STALE_URL, 'dead');

        expect(live!.isConnected).to.equal(false);
        expect(ui.host.projects[0].previewUrl).to.equal(undefined);
        expect(ui.rediscoveries).to.equal(0);
        expect(ui.tabProbes).to.equal(1);
        expect(snackbar.calledOnce).to.equal(true);
        expect(snackbar.firstCall.args[0]).to.equal('The dev server for this project stopped.');
        const notice = snackbar.firstCall.args[1] as { actionLabel?: string; onAction?: () => void };
        expect(notice.actionLabel).to.equal('Restart dev server');
        notice.onAction?.();
        const stopped = overlay(ui);
        expect(stopped?.classList.contains('theia-mod-preview-stopped')).to.equal(true);
        stopped?.querySelector<HTMLButtonElement>('button')?.click();
        expect(ui.restarts).to.deep.equal([{ allowAgentFallback: false }, { allowAgentFallback: false }]);
    });

    it('shows the stopped state with a restart action on an empty Preview tab, without a snackbar', async () => {
        const { ui, previewHost } = setup({ showingPage: false });
        answerCurrentClaim();

        await handleUnavailableTranscriptPreviewExtracted(ui, previewHost, ui.host.projects[0], sampleSummary(), ui.host.projects[0], STALE_URL, 'dead');

        expect(overlay(ui)?.classList.contains('theia-mod-preview-stopped')).to.equal(true);
        expect(overlay(ui)?.querySelector('button')?.textContent).to.equal('Restart dev server');
        expect(snackbar.called).to.equal(false);
    });

    it('shows the starting state and follows a successor claim that is still booting', async () => {
        const { ui, previewHost } = setup({ showingPage: false });
        answerCurrentClaim({ ready: false, previewUrl: 'http://localhost/qaap-preview/p-next/', previewId: 'p-next', conversationId: sampleSummary().id });

        await handleUnavailableTranscriptPreviewExtracted(ui, previewHost, ui.host.projects[0], sampleSummary(), ui.host.projects[0], STALE_URL, 'dead');

        expect(overlay(ui)?.classList.contains('theia-mod-preview-starting')).to.equal(true);
        expect(ui.host.projects[0].previewUrl).to.equal('http://localhost/qaap-preview/p-next/');
        expect(ui.tabProbes).to.equal(1);
        expect(snackbar.called).to.equal(false);
    });
});

describe('MobileProjectsTranscriptSurfacesUi — preview request without a start command', () => {

    useSuiteJSDOM();

    afterEach(() => {
        sinon.restore();
        document.body.replaceChildren();
    });

    function buildRequestHost(bootstrapSnapshot: { descriptor?: unknown; selectedApp?: unknown }): {
        host: MobileProjectsTranscriptSurfacesHost;
        ui: MobileProjectsTranscriptSurfacesUi;
    } {
        const project = sampleProject();
        const { host } = buildSyncHeaderPreviewHost({ activeTab: 'messages' });
        (host as unknown as { projects: MobileProjectEntry[] }).projects = [project];
        (host as unknown as { projectsService: unknown }).projectsService = { getProjectCwd: () => '/tmp/demo' };
        (host as unknown as { preparedCwdByProjectId: Map<string, string> }).preparedCwdByProjectId = new Map();
        (host as unknown as { projectBootstrap: unknown }).projectBootstrap = {
            refreshFromProjectRoot: async () => undefined,
            getStateSnapshot: () => bootstrapSnapshot,
        };
        const ui = new MobileProjectsTranscriptSurfacesUi(host, historyUiStub);
        sinon.stub(ui, 'resolveRunnableTranscriptProjectRoot').returns('/tmp/demo');
        return { host, ui };
    }

    it('shows the no-start-command notice and releases the chip when detection finds nothing', async () => {
        const snackbar = sinon.stub(MobileSnackbar, 'show');
        const bootstrapImport = await import('@theia/qaap-shared-core/lib/browser/qaap-transcript-preview-bootstrap.js');
        // The import namespace is immutable under CommonJS interop; `.default` is the real exports object the product calls through.
        const bootstrapModule = (bootstrapImport as unknown as { default?: typeof bootstrapImport }).default ?? bootstrapImport;
        sinon.stub(bootstrapModule, 'ensureTranscriptDevPreview').resolves(undefined);
        const { host, ui } = buildRequestHost({ descriptor: undefined, selectedApp: undefined });
        host.transcriptPreviewRequestPending = true;

        await ui.requestTranscriptPreview(sampleProject(), sampleSummary(), { allowAgentFallback: false });

        expect(host.transcriptPreviewRequestRunning).to.equal(false);
        expect(host.transcriptPreviewRequestPending).to.equal(false);
        const notices = snackbar.getCalls().map(call => String(call.args[0]));
        expect(notices.some(text => /No start command found/.test(text))).to.equal(true);
    });
});

describe('MobileProjectsTranscriptSurfacesUi — launch overlay across a project switch', () => {

    useSuiteJSDOM();

    afterEach(() => {
        document.body.replaceChildren();
    });

    it('drops a failure overlay drawn for the previous project', () => {
        const host = buildIdlePreviewHost();
        const ui = new MobileProjectsTranscriptSurfacesUi(host, historyUiStub);
        const root = document.createElement('div');
        const frameSlot = document.createElement('div');
        frameSlot.className = 'qaap-preview-frame-slot';
        root.append(frameSlot);
        host.transcriptEmbeddedPreview = { root } as unknown as MobileProjectsTranscriptSurfacesHost['transcriptEmbeddedPreview'];
        host.projectBootstrap = {
            getStateSnapshot: () => ({ phase: 'starting' }),
        } as unknown as MobileProjectsTranscriptSurfacesHost['projectBootstrap'];
        ui.transcriptPreviewProjectId = 'project-a';
        host.transcriptPreviewRequestRunning = true;
        ui.updateTranscriptPreviewLaunchStatus();
        expect(frameSlot.querySelector('.theia-mobile-transcript-preview-launch-overlay')).to.not.equal(null);

        host.transcriptPreviewRequestRunning = false;
        host.projectBootstrap = {
            getStateSnapshot: () => ({ phase: 'run-failed', error: 'boom' }),
            canBuildAndStartPreview: () => false,
        } as unknown as MobileProjectsTranscriptSurfacesHost['projectBootstrap'];
        ui.updateTranscriptPreviewLaunchStatus();
        expect(frameSlot.querySelector('.theia-mobile-transcript-preview-launch-title')?.textContent).to.equal('Preview could not start');

        ui.transcriptPreviewProjectId = 'project-b';
        ui.updateTranscriptPreviewLaunchStatus();
        expect(frameSlot.querySelector('.theia-mobile-transcript-preview-launch-overlay')).to.equal(null);
    });
});

describe('MobileProjectsTranscriptSurfacesUi — app picker dismissed without a choice', () => {

    useSuiteJSDOM();

    afterEach(() => {
        sinon.restore();
        document.body.replaceChildren();
    });

    function buildFrame(): { host: MobileProjectsTranscriptSurfacesHost; ui: MobileProjectsTranscriptSurfacesUi; frameSlot: HTMLElement } {
        const host = buildIdlePreviewHost();
        const ui = new MobileProjectsTranscriptSurfacesUi(host, historyUiStub);
        const root = document.createElement('div');
        const frameSlot = document.createElement('div');
        frameSlot.className = 'qaap-preview-frame-slot';
        root.append(frameSlot);
        host.transcriptEmbeddedPreview = { root } as unknown as MobileProjectsTranscriptSurfacesHost['transcriptEmbeddedPreview'];
        host.projectBootstrap = {
            getStateSnapshot: () => ({ phase: 'ready-to-run' }),
            canBuildAndStartPreview: () => false,
        } as unknown as MobileProjectsTranscriptSurfacesHost['projectBootstrap'];
        ui.transcriptPreviewProjectId = 'project-a';
        return { host, ui, frameSlot };
    }

    it('paints a "Choose an app" state with a button instead of a blank frame', () => {
        const { ui, frameSlot } = buildFrame();
        ui.transcriptPreviewAppPickerCancelledProjectId = 'project-a';

        ui.updateTranscriptPreviewLaunchStatus();

        const overlay = frameSlot.querySelector('.theia-mobile-transcript-preview-launch-overlay');
        expect(overlay).to.not.equal(null);
        expect(frameSlot.querySelector('.theia-mobile-transcript-preview-launch-title')?.textContent).to.equal('Choose an app to preview');
        expect(frameSlot.querySelector('.theia-mobile-transcript-preview-launch-detail')?.textContent)
            .to.equal('This repository has several apps. Pick the one Qaap should run.');
        expect(frameSlot.querySelector('.theia-mobile-transcript-preview-launch-spinner')).to.equal(null);
        expect(frameSlot.querySelector<HTMLButtonElement>('.theia-mobile-transcript-preview-launch-retry')?.textContent).to.equal('Choose app');
    });

    it('reopens the app picker from the Choose app button', () => {
        const { host, ui, frameSlot } = buildFrame();
        const project = sampleProject();
        const summary = sampleSummary();
        host.transcriptOpenProject = project;
        host.transcriptOpenSummary = summary;
        ui.transcriptPreviewAppPickerCancelledProjectId = 'project-a';
        const request = sinon.stub(ui, 'requestTranscriptPreview').resolves();
        ui.updateTranscriptPreviewLaunchStatus();

        frameSlot.querySelector<HTMLButtonElement>('.theia-mobile-transcript-preview-launch-retry')?.click();

        expect(request.calledOnce).to.equal(true);
        expect(request.firstCall.args[0]).to.equal(project);
        expect(request.firstCall.args[1]).to.equal(summary);
        expect(request.firstCall.args[2]).to.deep.equal({ revealPreviewTab: true, allowAgentFallback: false });
    });

    it('drops the state when a request is running again or the project changes', () => {
        const { host, ui, frameSlot } = buildFrame();
        ui.transcriptPreviewAppPickerCancelledProjectId = 'project-a';
        ui.updateTranscriptPreviewLaunchStatus();
        expect(frameSlot.querySelector('.theia-mobile-transcript-preview-launch-overlay')).to.not.equal(null);

        host.transcriptPreviewRequestRunning = true;
        ui.updateTranscriptPreviewLaunchStatus();
        expect(frameSlot.querySelector('.theia-mobile-transcript-preview-launch-title')?.textContent).to.equal('Preparing your preview…');

        host.transcriptPreviewRequestRunning = false;
        ui.transcriptPreviewProjectId = 'project-b';
        ui.updateTranscriptPreviewLaunchStatus();
        expect(frameSlot.querySelector('.theia-mobile-transcript-preview-launch-overlay')).to.equal(null);
    });

    it('is painted when the picker resolves without a choice during a preview request', async () => {
        const project = sampleProject();
        const summary = sampleSummary();
        const { host } = buildSyncHeaderPreviewHost({ activeTab: 'messages' });
        (host as unknown as { projects: MobileProjectEntry[] }).projects = [project];
        (host as unknown as { projectsService: unknown }).projectsService = { getProjectCwd: () => '/tmp/demo' };
        (host as unknown as { preparedCwdByProjectId: Map<string, string> }).preparedCwdByProjectId = new Map();
        const apps = sampleApps();
        (host as unknown as { projectBootstrap: unknown }).projectBootstrap = {
            refreshFromProjectRoot: async () => undefined,
            getStateSnapshot: () => ({ descriptor: { apps }, selectedApp: undefined, phase: 'ready-to-run' }),
            canBuildAndStartPreview: () => false,
        };
        const root = document.createElement('div');
        const frameSlot = document.createElement('div');
        frameSlot.className = 'qaap-preview-frame-slot';
        root.append(frameSlot);
        host.transcriptEmbeddedPreview = { root } as unknown as MobileProjectsTranscriptSurfacesHost['transcriptEmbeddedPreview'];
        const ui = new MobileProjectsTranscriptSurfacesUi(host, historyUiStub);
        sinon.stub(ui, 'resolveRunnableTranscriptProjectRoot').returns('/tmp/demo');
        sinon.stub(ui, 'pickTranscriptPreviewApp').resolves(undefined);
        ui.transcriptPreviewProjectId = project.id;

        await ui.requestTranscriptPreview(project, summary, { allowAgentFallback: false });

        expect(host.transcriptPreviewRequestPending).to.equal(false);
        expect(frameSlot.querySelector('.theia-mobile-transcript-preview-launch-title')?.textContent).to.equal('Choose an app to preview');
    });
});

describe('MobileProjectsTranscriptSurfacesUi — execution host resolution with docked sidebar', () => {

    useSuiteJSDOM();

    afterEach(() => {
        document.body.replaceChildren();
    });

    it('prefers the connected docked sidebar preview host even when transcriptPreviewHost is unset or stale', () => {
        const dockedHost = document.createElement('div');
        dockedHost.className = 'theia-mobile-transcript-preview';
        document.body.append(dockedHost);
        const staleInlineHost = document.createElement('div');
        const { host } = buildSyncHeaderPreviewHost({ activeTab: 'preview' });
        host.agentsHubShellActive = true;
        host.transcriptPreviewHost = undefined;
        (host as unknown as { executionSurfaceSidebar?: { activeTab?: string; activeHost?: HTMLElement } }).executionSurfaceSidebar = {
            activeTab: 'preview',
            activeHost: dockedHost,
        };
        const ui = new MobileProjectsTranscriptSurfacesUi(host, historyUiStub);

        // The preview mounts into the project-preview tab panel of the docked Browser surface.
        const primary = ui.executionPreviewHost();
        expect(primary?.parentElement).to.equal(dockedHost);
        expect(primary?.classList.contains('theia-mod-primary-browser-tab')).to.equal(true);

        host.transcriptPreviewHost = staleInlineHost;
        expect(ui.executionPreviewHost()).to.equal(primary);
        expect(staleInlineHost.children).to.have.length(0);
    });

    it('prefers the connected docked sidebar terminal host when terminal sidebar is open', () => {
        const dockedHost = document.createElement('div');
        dockedHost.className = 'theia-mobile-transcript-terminal-host';
        document.body.append(dockedHost);
        const { host } = buildSyncHeaderPreviewHost({ activeTab: 'terminal' });
        host.agentsHubShellActive = true;
        host.transcriptTerminalHost = undefined;
        (host as unknown as { executionSurfaceSidebar?: { activeTab?: string; activeHost?: HTMLElement } }).executionSurfaceSidebar = {
            activeTab: 'terminal',
            activeHost: dockedHost,
        };
        const ui = new MobileProjectsTranscriptSurfacesUi(host, historyUiStub);

        expect(ui.executionTerminalHost()).to.equal(dockedHost);
    });
});

describe('MobileProjectsTranscriptSurfacesUi — browser input persistence across re-renders', () => {

    useSuiteJSDOM();

    afterEach(() => {
        document.body.replaceChildren();
    });

    it('keeps an uncommitted URL draft even after blur and never tears down the empty toolbar DOM', () => {
        const host = buildIdlePreviewHost();
        const ui = new FallbackTrackingTranscriptSurfacesUi(host, historyUiStub);
        const previewHost = host.transcriptPreviewHost!;
        const root = document.createElement('div');
        root.className = 'qaap-agent-preview-embedded theia-mod-empty-preview';
        const urlField = document.createElement('div');
        urlField.className = 'theia-mini-browser-url-field';
        const input = document.createElement('input');
        input.value = 'http://localhost:5173/login';
        urlField.append(input);
        const frame = document.createElement('iframe');
        root.append(urlField, frame);
        previewHost.append(root);
        let dirty = true;
        host.transcriptEmbeddedPreview = {
            root,
            frame,
            hasUnsavedUrlDraft: () => dirty,
            dispose: () => root.remove(),
        } as unknown as MobileProjectsTranscriptSurfacesHost['transcriptEmbeddedPreview'];

        // Even unfocused (document.activeElement === document.body), uncommitted draft blocks reset.
        expect(ui.isTranscriptPreviewUrlFieldActive()).to.equal(true);
        expect(resetTranscriptPreviewToEmptyExtracted(ui, previewHost, host.projects[0], sampleSummary())).to.equal(false);
        expect(previewHost.contains(input)).to.equal(true);
        expect(input.value).to.equal('http://localhost:5173/login');

        // Even when draft is cleared and empty, resetting an already-empty preview updates in place
        // instead of destroying and recreating the <input> node.
        dirty = false;
        input.value = '';
        expect(resetTranscriptPreviewToEmptyExtracted(ui, previewHost, host.projects[0], sampleSummary())).to.equal(true);
        expect(previewHost.contains(input)).to.equal(true);
    });

    it('refuses to reset the preview while the user is typing inside the iframe', () => {
        const host = buildIdlePreviewHost();
        const ui = new FallbackTrackingTranscriptSurfacesUi(host, historyUiStub);
        const previewHost = host.transcriptPreviewHost!;
        const root = document.createElement('div');
        root.className = 'qaap-agent-preview-embedded';
        const frame = document.createElement('iframe');
        frame.tabIndex = 0;
        root.append(frame);
        previewHost.append(root);
        host.transcriptEmbeddedPreview = {
            root,
            frame,
            hasUnsavedUrlDraft: () => false,
            dispose: () => root.remove(),
        } as unknown as MobileProjectsTranscriptSurfacesHost['transcriptEmbeddedPreview'];

        frame.focus();
        expect(ui.isTranscriptPreviewFrameActive()).to.equal(true);
        expect(resetTranscriptPreviewToEmptyExtracted(ui, previewHost, host.projects[0], sampleSummary())).to.equal(false);
        expect(previewHost.contains(frame)).to.equal(true);
    });
});

describe('scheduleRestoredPreviewClaimPollExtracted (desktop restart preview auto-mount)', () => {

    useSuiteJSDOM();

    afterEach(() => {
        sinon.restore();
        document.body.replaceChildren();
    });

    it('polls /api/current while a restored preview is booting on idle desktop startup and mounts once ready', async () => {
        const host = buildIdlePreviewHost();
        const ui = new MobileProjectsTranscriptSurfacesUi(host, historyUiStub);
        const project = host.projects[0];
        const summary = sampleSummary();
        ui.transcriptPreviewProjectId = project.id;
        host.executionSurfaceTabsUi = { activeExecutionTab: () => 'preview' } as unknown as MobileProjectsTranscriptSurfacesHost['executionSurfaceTabsUi'];
        const mounted: string[] = [];
        sinon.stub(ui, 'adoptReconciledProjectPreviewUrl').callsFake((p, url) => ({ ...p, previewUrl: url }));
        sinon.stub(ui, 'tryMountProjectScopedPreview').callsFake(async (_h, _p, _s, _lp, url) => {
            mounted.push(url);
        });

        const answers = [
            {},
            { bootingUrl: 'http://aaaa.localhost:53784/' },
            { url: 'http://aaaa.localhost:53784/' },
        ];
        let calls = 0;
        scheduleRestoredPreviewClaimPollExtracted(ui, project, summary, {
            fetchClaimState: async () => answers[Math.min(calls++, answers.length - 1)],
            intervalMs: 10,
            deadlineMs: Date.now() + 2000,
            forceDesktopWindow: true,
        });

        const waitUntil = async (done: () => boolean): Promise<void> => {
            const end = Date.now() + 1000;
            while (!done() && Date.now() < end) {
                await new Promise(resolve => setTimeout(resolve, 10));
            }
        };
        await waitUntil(() => mounted.length > 0);
        ui.stopTranscriptPreviewTabProbe();

        expect(calls).to.equal(3);
        expect(mounted).to.deep.equal(['http://aaaa.localhost:53784/']);
    });

    it('stops polling immediately when the user switches away from Browser', async () => {
        const host = buildIdlePreviewHost();
        const ui = new MobileProjectsTranscriptSurfacesUi(host, historyUiStub);
        const project = host.projects[0];
        const summary = sampleSummary();
        ui.transcriptPreviewProjectId = project.id;
        let activeTab: 'preview' | 'messages' = 'preview';
        host.executionSurfaceTabsUi = { activeExecutionTab: () => activeTab } as unknown as MobileProjectsTranscriptSurfacesHost['executionSurfaceTabsUi'];

        let calls = 0;
        scheduleRestoredPreviewClaimPollExtracted(ui, project, summary, {
            fetchClaimState: async () => {
                calls++;
                activeTab = 'messages';
                return { bootingUrl: 'http://aaaa.localhost:53784/' };
            },
            intervalMs: 10,
            deadlineMs: Date.now() + 2000,
            forceDesktopWindow: true,
        });

        await new Promise(resolve => setTimeout(resolve, 50));
        ui.stopTranscriptPreviewTabProbe();
        expect(calls).to.equal(1);
    });
});
