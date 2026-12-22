// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';
import * as sinon from 'sinon';
import { Disposable } from '@theia/core/lib/common/disposable';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapHandoffDeviceSummary } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import type { QaapRemoteControlHandoffView } from '@theia/qaap-shared-core/lib/common/qaap-remote-control-ui-model';
import { QaapCloudHandoffService } from '@theia/qaap-shared-core/lib/browser/qaap-cloud-handoff-service';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileProjectsTranscriptSheetUi, type MobileProjectsTranscriptSheetHost } from './mobile-projects-transcript-sheet-ui';
import { MobileProjectsOpenTranscriptWatch, type OpenTranscriptWatchState } from './mobile-projects-open-transcript-watch';
import type { WorkHubTranscriptBridge } from '@theia/qaap-transcript-overlay/lib/browser/work-hub-transcript-bridge';

disableImportJSDOM();

const ONLINE_PC = { id: 'pc-1', deviceName: 'Studio Mac', online: true, lastSeenAt: 1, remoteControl: true } as QaapHandoffDeviceSummary;
const MOVED_TO_PC: QaapRemoteControlHandoffView = { state: 'local', epoch: 3, movedToDevice: { deviceId: 'pc-1', at: 1 } };
const PENDING_PC: QaapRemoteControlHandoffView = { state: 'local', epoch: 2 };
const WATCH_PATH = /\/remote-command$/;

/** The real service on the web: no device polling, the device list and the handoff of each conversation set by the test. */
class WatchTestService extends QaapCloudHandoffService {
    protected override isDesktop(): boolean {
        return false;
    }

    protected override startDevicePolling(): void { }

    setDevices(devices: readonly QaapHandoffDeviceSummary[]): void {
        this.devices = devices;
        this.devicesAvailable = true;
    }
}

interface Sent {
    readonly url: string;
    readonly body: Record<string, unknown> | undefined;
}

describe('the open transcript drives the computer watch (real sheet UI, real service)', () => {
    useSuiteJSDOM();

    const realFetch = globalThis.fetch;
    let clock: sinon.SinonFakeTimers;
    let service: WatchTestService;
    let sent: Sent[];
    let handoffs: Map<string, QaapRemoteControlHandoffView>;
    let host: MobileProjectsTranscriptSheetHost;
    let state: OpenTranscriptWatchState;
    let watch: MobileProjectsOpenTranscriptWatch;
    let ui: MobileProjectsTranscriptSheetUi;
    const store = new Map<string, QaapAgentConversationSummaryDTO>();

    const watchPosts = (conversationId?: string): number => sent.filter(entry => WATCH_PATH.test(entry.url)
        && entry.body?.kind === 'watch'
        && (conversationId === undefined || entry.url.includes(conversationId))).length;

    function summary(id: string): QaapAgentConversationSummaryDTO {
        const found: QaapAgentConversationSummaryDTO = {
            id,
            cwd: '/workspace',
            agentId: 'codex',
            title: `Task ${id}`,
            status: 'streaming',
            createdAt: 1,
            updatedAt: 2,
            messageCount: 1,
            lastMessagePreview: 'Build the feature',
            lastMessageRole: 'user',
        };
        store.set(id, found);
        return found;
    }

    function project(): MobileProjectEntry {
        return { id: 'project-1', cwd: '/workspace', label: 'Workspace' } as unknown as MobileProjectEntry;
    }

    function setVisibility(value: 'visible' | 'hidden'): void {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
    }

    beforeEach(() => {
        clock = sinon.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        setVisibility('visible');
        handoffs = new Map();
        sent = [];
        globalThis.fetch = (async (url: string, init?: RequestInit) => {
            if (url.includes('/devices')) {
                return new Response(JSON.stringify({ devices: [ONLINE_PC] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            sent.push({ url, body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined });
            return new Response(undefined, { status: 204 });
        }) as typeof fetch;
        service = new WatchTestService();
        service.setDevices([ONLINE_PC]);
        service.attachRemoteControlSource(id => handoffs.get(id));

        host = createHost();
        state = { transcriptOpenSummaryId: undefined };
        watch = new MobileProjectsOpenTranscriptWatch(() => service);
        watch.install(host, state);
        ui = new MobileProjectsTranscriptSheetUi(host, createWorkHub());
    });

    afterEach(() => {
        watch.dispose();
        service.disposeRemoteControl();
        globalThis.fetch = realFetch;
        clock.restore();
        store.clear();
        document.body.replaceChildren();
        delete (document as unknown as Record<string, unknown>).visibilityState;
        sinon.restore();
    });

    it('opening a task that runs on a computer starts the watch at once, with no poll to wait for', async () => {
        handoffs.set('conv-1', MOVED_TO_PC);
        await ui.openTranscriptSheet(project(), summary('conv-1'));
        await clock.tickAsync(0);
        expect(watchPosts('conv-1')).to.equal(1);
    });

    it('closing the transcript stops the watch', async () => {
        handoffs.set('conv-1', MOVED_TO_PC);
        await ui.openTranscriptSheet(project(), summary('conv-1'));
        await clock.tickAsync(0);
        ui.closeTranscriptSheet();
        const afterClose = watchPosts();
        await clock.tickAsync(60_000);
        expect(watchPosts()).to.equal(afterClose);
    });

    it('opening another conversation moves the watch to it, and the previous one is no longer renewed', async () => {
        handoffs.set('conv-1', MOVED_TO_PC);
        handoffs.set('conv-2', MOVED_TO_PC);
        await ui.openTranscriptSheet(project(), summary('conv-1'));
        await clock.tickAsync(0);
        await ui.openTranscriptSheet(project(), summary('conv-2'));
        await clock.tickAsync(0);
        const conv1Before = watchPosts('conv-1');
        await clock.tickAsync(60_000);
        expect(watchPosts('conv-1')).to.equal(conv1Before);
        expect(watchPosts('conv-2')).to.be.greaterThan(0);
    });

    it('a hidden panel watches nothing, and watches the open task again when shown', async () => {
        handoffs.set('conv-1', MOVED_TO_PC);
        await ui.openTranscriptSheet(project(), summary('conv-1'));
        await clock.tickAsync(0);
        watch.setVisible(false);
        const afterHide = watchPosts();
        await clock.tickAsync(60_000);
        expect(watchPosts()).to.equal(afterHide);
        watch.setVisible(true);
        await clock.tickAsync(0);
        expect(watchPosts()).to.equal(afterHide + 1);
    });

    it('a disposed panel leaves no watch behind', async () => {
        handoffs.set('conv-1', MOVED_TO_PC);
        await ui.openTranscriptSheet(project(), summary('conv-1'));
        await clock.tickAsync(0);
        watch.dispose();
        const afterDispose = watchPosts();
        await clock.tickAsync(120_000);
        expect(watchPosts()).to.equal(afterDispose);
    });

    it('a task sent to the computer starts its watch as soon as the handoff is known, without the renewal poll', async () => {
        handoffs.set('conv-new', PENDING_PC);
        await ui.openTranscriptSheet(project(), summary('conv-new'));
        await clock.tickAsync(0);
        expect(watchPosts()).to.equal(0);
        handoffs.set('conv-new', MOVED_TO_PC);
        watch.refresh();
        await clock.tickAsync(0);
        expect(watchPosts('conv-new')).to.equal(1);
    });

    it('no code writes the open conversation without the accessor: the transcript state is never assigned directly', () => {
        // __dirname is <package>/lib/browser when compiled: three levels up is the packages folder.
        const packagesDir = path.join(__dirname, '..', '..', '..');
        const direct = /\bstate\.transcriptOpenSummaryId\s*=(?!=)/;
        const offenders: string[] = [];
        for (const pkg of ['qaap-work-hub', 'qaap-composer', 'qaap-transcript', 'qaap-shared-core', 'qaap-transcript-overlay']) {
            const srcDir = path.join(packagesDir, pkg, 'src');
            if (!fs.existsSync(srcDir)) {
                continue;
            }
            for (const file of walk(srcDir)) {
                // The setter itself is the one place allowed to assign the state.
                if (file.endsWith('.spec.ts') || file.endsWith('mobile-projects-open-transcript-watch.ts')) {
                    continue;
                }
                if (direct.test(fs.readFileSync(file, 'utf8'))) {
                    offenders.push(path.relative(packagesDir, file));
                }
            }
        }
        expect(offenders).to.deep.equal([]);
        const panelSource = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'browser', 'mobile-projects-panel.ts'), 'utf8');
        expect(panelSource).to.match(/openTranscriptWatch\.install\(\s*this\s*,\s*this\.transcriptController\.state\s*\)/);
    });

    function walk(dir: string): string[] {
        return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
            const full = path.join(dir, entry.name);
            return entry.isDirectory() ? walk(full) : entry.name.endsWith('.ts') ? [full] : [];
        });
    }

    function createWorkHub(): WorkHubTranscriptBridge {
        return {
            isAgentsHubLanding: () => false,
            isProjectDetailView: () => false,
            refreshHubChrome: () => undefined,
            refreshHubBottomBar: () => undefined,
            openInlineTranscript: async () => undefined,
            closeAgentsHubSession: () => undefined,
            teardownAgentsHubShell: () => undefined,
        } as unknown as WorkHubTranscriptBridge;
    }

    function createHost(): MobileProjectsTranscriptSheetHost {
        const calls: string[] = [];
        return {
            replacingTranscriptSheet: false,
            transcriptSheet: undefined,
            transcriptChatHost: undefined,
            transcriptChatInputHost: undefined,
            transcriptComposerSizeDispose: Disposable.NULL,
            transcriptTabStrip: undefined,
            transcriptReviewHost: undefined,
            transcriptPreviewHost: undefined,
            transcriptFilesHost: undefined,
            transcriptTerminalHost: undefined,
            transcriptTerminalToolbar: undefined,
            transcriptTerminalSlider: undefined,
            transcriptTerminalDots: undefined,
            verifyResults: [],
            verifyChecksCwd: undefined,
            verifyChecksLoading: false,
            verifyRunning: false,
            verifyAutoAttempts: 0,
            transcriptHistoryPanelOpen: false,
            transcriptHistoryCommits: [],
            transcriptHistoryBranch: undefined,
            transcriptHistoryError: undefined,
            transcriptHistoryQuery: '',
            transcriptHistoryAuthorFilter: undefined,
            transcriptHistoryBranchFilter: undefined,
            transcriptHistoryRoot: undefined,
            transcriptHistoryLoading: false,
            transcriptLastStatus: undefined,
            transcriptOpenSummaryId: undefined,
            transcriptOpenSummary: undefined,
            transcriptOpenProject: undefined,
            transcriptLastFingerprint: undefined,
            transcriptComposerPrefsConvId: undefined,
            transcriptComposerHost: undefined,
            transcriptComposerMountKey: undefined,
            transcriptComposerProject: undefined,
            transcriptComposerSummary: undefined,
            transcriptComposerContext: [],
            transcriptComposerPinnedAgentId: undefined,
            transcriptComposerAgentModel: undefined,
            transcriptComposerModeId: undefined,
            transcriptComposerApprovalPolicyId: undefined,
            transcriptComposerDraft: '',
            transcriptComposerDraftPersistTimer: undefined,
            transcriptComposerPrefsPersistTimer: undefined,
            transcriptFollowUpFlushInFlight: false,
            transcriptFollowUpQueue: { clear: () => undefined } as never,
            transcriptLastConv: undefined,
            transcriptLastSseDeltaAt: undefined,
            transcriptLastStreamProgressAt: undefined,
            transcriptHeaderSubtitle: undefined,
            transcriptPreviewRequestRunning: false,
            transcriptPreviewRequestPending: false,
            transcriptChatInputWidget: undefined,
            transcriptChatViewWidget: undefined,
            transcriptSheetDispose: Disposable.NULL,
            transcriptUserScrollPinDispose: Disposable.NULL,
            transcriptTheiaSessionByConversationId: new Map(),
            transcriptUi: { disposeList: () => undefined } as never,
            transcriptComposerUi: { closeTranscriptComposerSheets: () => undefined, refreshTranscriptComposerAgents: () => undefined } as never,
            transcriptStickyComposerUi: {
                flushTranscriptComposerDraft: () => undefined,
                flushTranscriptComposerPrefs: () => undefined,
                mountTranscriptStickyComposer: () => undefined,
            } as never,
            transcriptLiveUi: {
                scheduleTranscriptConversationRefresh: () => calls.push('schedule'),
                applyCachedTranscriptOnOpen: () => false,
                renderOpenTranscriptPlaceholder: () => calls.push('placeholder'),
                refreshOpenTranscriptConversation: () => Promise.resolve(),
                clearTranscriptSemanticProgressClock: () => undefined,
                stopTranscriptLiveWatch: () => undefined,
            } as never,
            transcriptHeaderUi: { resolveTranscriptHeaderTitle: () => 'Thread' } as never,
            executionSurfaceTabsUi: {
                syncHeaderExecutionTabStrip: () => calls.push('sync-tabs'),
                showOnlyExecutionSurfaceTab: () => calls.push('messages'),
                mountTranscriptSurfaceTab: () => calls.push('mount-messages'),
                closeExecutionTabOverflowMenu: () => undefined,
                navigateExecutionSurfaceBack: () => false,
                mountTranscriptExecutionHeader: () => ({ back: document.createElement('button'), tabStrip: document.createElement('div') }),
            } as never,
            agentsHubInlineActive: false,
            conversations: {
                prefetchDocument: () => calls.push('prefetch'),
            } as never,
            visible: true,
            delegate: { onEnterActiveTranscript: () => calls.push('enter') },
            closeExecutionTabOverflowMenu: () => undefined,
            closeParallelSheet: () => undefined,
            detachTranscriptReviewWidget: () => undefined,
            disposeTranscriptEmbeddedPreview: () => undefined,
            detachTranscriptWorkspaceSurfacesFromSheet: () => undefined,
        } as unknown as MobileProjectsTranscriptSheetHost;
    }
});
