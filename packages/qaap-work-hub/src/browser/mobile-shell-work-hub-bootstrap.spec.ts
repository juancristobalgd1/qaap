// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import {
    clearPreferAgentsSurface,
    clearPreferDesktopIde,
    markPreferDesktopIde,
    QAAP_MOBILE_PREFER_AGENTS_SURFACE_KEY,
    shouldBootstrapMobileAgentsChat,
} from '@theia/qaap-shared-core/lib/browser/mobile-projects-open';
import type {
    MobileShellWorkHubBootstrapController as MobileShellWorkHubBootstrapControllerType,
    MobileShellWorkHubBootstrapHost,
} from './mobile-shell-work-hub-bootstrap';
import { MobileShellSessionState } from '@theia/qaap-shared-core/lib/browser/mobile-shell-session-state';
import type { MobileProjectsPanel } from './mobile-projects-panel';
import type { MobileProjectsService } from '@theia/qaap-shared-core/lib/browser/mobile-projects-service';
import type { WorkspaceService } from '@theia/workspace/lib/browser';

disableImportJSDOM();

describe('mobile-shell-work-hub-bootstrap', () => {

    let MobileShellWorkHubBootstrapController: typeof MobileShellWorkHubBootstrapControllerType;
    let disableJSDOM: (() => void) | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    beforeEach(() => {
        disableJSDOM?.();
        disableJSDOM = enableJSDOM();
        document.body.className = '';
        const storage = new Map<string, string>();
        const sessionStorage = {
            getItem: (key: string) => storage.get(key) ?? null,
            setItem: (key: string, value: string) => { storage.set(key, value); },
            removeItem: (key: string) => { storage.delete(key); },
            clear: () => { storage.clear(); },
            key: () => null,
            length: 0,
        };
        Object.defineProperty(window, 'sessionStorage', { value: sessionStorage, configurable: true });
        (global as unknown as { sessionStorage: Storage }).sessionStorage = sessionStorage as Storage;
        window.location.hash = '#/Users/jc/.qaap/workspaces/demo/Mockup';
        clearPreferDesktopIde();
        clearPreferAgentsSurface();
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        MobileShellWorkHubBootstrapController = require('./mobile-shell-work-hub-bootstrap').MobileShellWorkHubBootstrapController;
    });

    function createController(options: {
        host?: Partial<MobileShellWorkHubBootstrapHost>;
        workspaceOpened?: boolean;
        workspaceReady?: Promise<void>;
        sessionState?: MobileShellSessionState;
    } = {}): {
        controller: MobileShellWorkHubBootstrapControllerType;
        host: MobileShellWorkHubBootstrapHost & { calls: string[] };
        sessionState: MobileShellSessionState;
    } {
        const calls: string[] = [];
        let mobileActive = true;
        const sessionState = options.sessionState ?? new MobileShellSessionState();
        let projectsPanel: MobileProjectsPanel | undefined;
        const host: MobileShellWorkHubBootstrapHost & { calls: string[] } = {
            calls,
            isMobileActive: () => mobileActive,
            getProjectsPanel: () => projectsPanel,
            setProjectsPanel: panel => { projectsPanel = panel; },
            shouldActivateMobileLayout: () => true,
            enterMobileLayout: () => { calls.push('enterMobileLayout'); mobileActive = true; },
            onMediaChange: () => { calls.push('onMediaChange'); },
            scheduleSnapAndUiRefresh: () => { calls.push('scheduleSnapAndUiRefresh'); },
            collapseMobileSideSheets: async () => { calls.push('collapseMobileSideSheets'); },
            settleMobileSidePanelsCollapsed: () => { calls.push('settleMobileSidePanelsCollapsed'); },
            ensureWelcomeInMainArea: async () => { calls.push('ensureWelcomeInMainArea'); },
            ensureDesktopSidePanelSizes: async () => { calls.push('ensureDesktopSidePanelSizes'); },
            createProjectsPanel: homeMode => ({
                isHomeMode: () => homeMode,
                isVisible: () => false,
                show: async () => { calls.push('panel.show'); },
                hide: () => undefined,
                dispose: () => undefined,
                node: document.createElement('div'),
                getHubView: () => 'tasks',
                preferComposerSurface: () => undefined,
                isAgentsHubExecutionSurfaceReady: () => false,
                isAgentsHubShellActive: () => false,
                ensureAgentsHubExecutionShellRendered: () => undefined,
            }) as unknown as MobileProjectsPanel,
            appendProjectsPanelToShell: () => { calls.push('appendProjectsPanelToShell'); },
            disposeProjectsPanelForDesktopIde: () => { calls.push('disposeProjectsPanelForDesktopIde'); },
            syncMobileHubPrimaryBottomChrome: () => { calls.push('syncMobileHubPrimaryBottomChrome'); },
            refreshBottomBar: () => { calls.push('refreshBottomBar'); },
            refreshWorkbenchTopBar: () => { calls.push('refreshWorkbenchTopBar'); },
            ensureDesktopWorkHubSessionsSidebarOpen: () => { calls.push('ensureDesktopWorkHubSessionsSidebarOpen'); },
            syncWorkHubSessionsSidebarLayout: () => { calls.push('syncWorkHubSessionsSidebarLayout'); },
            applyLandingChrome: () => { calls.push('applyLandingChrome'); },
            releaseMobileWorkHubBootGuardWhenReady: async () => { calls.push('releaseMobileWorkHubBootGuardWhenReady'); },
            isProjectsLandingSession: () => false,
            hasPendingHubAction: () => false,
            applyMobileProjectsPanelDismissAfterReload: () => { calls.push('applyMobileProjectsPanelDismissAfterReload'); },
            refreshProjectBootstrapFromWorkspace: () => { calls.push('refreshProjectBootstrapFromWorkspace'); },
            ...options.host,
        };
        const shell = {
            mainPanel: { widgets: () => [] },
            getWidgets: () => [],
            closeWidget: async () => undefined,
        } as unknown as ApplicationShell;
        const workspaceService = {
            opened: options.workspaceOpened ?? true,
            ready: options.workspaceReady ?? Promise.resolve(),
        } as WorkspaceService;
        const controller = new MobileShellWorkHubBootstrapController({
            host,
            shell,
            workspaceService,
            sessionState,
            projectsService: {
                setHubView: () => undefined,
            } as unknown as MobileProjectsService,
        });
        return { controller, host, sessionState };
    }

    it('tryBootstrapMobileAgentsChat returns false when desktop IDE is preferred', () => {
        markPreferDesktopIde();
        const { controller } = createController();
        expect(controller.tryBootstrapMobileAgentsChat()).to.equal(false);
    });

    it('tryBootstrapMobileAgentsChat starts agents bootstrap for workspace routes', async () => {
        expect(shouldBootstrapMobileAgentsChat()).to.equal(true);
        const { controller, host, sessionState } = createController();
        expect(controller.tryBootstrapMobileAgentsChat()).to.equal(true);
        expect(sessionState.landingLeftThisSession).to.equal(true);
        await new Promise<void>(resolve => { setTimeout(resolve, 0); });
        expect(host.calls).to.include('collapseMobileSideSheets');
        expect(host.calls).to.include('settleMobileSidePanelsCollapsed');
        expect(host.calls).to.include('releaseMobileWorkHubBootGuardWhenReady');
        expect(host.calls).to.include('refreshProjectBootstrapFromWorkspace');
    });

    it('closes restored IDE preview widgets before revealing Work Hub', async () => {
        const previewNode = document.createElement('div');
        previewNode.classList.add('qaap-mini-browser-shell');
        const closed: string[] = [];
        const { controller } = createController();
        (controller as unknown as { shell: ApplicationShell }).shell = {
            mainPanel: { widgets: () => [] },
            getWidgets: (area: string) => area === 'main'
                ? [{ id: 'mini-browser:preview', node: previewNode }]
                : [],
            closeWidget: async (id: string) => { closed.push(id); },
        } as unknown as ApplicationShell;
        await (controller as unknown as { closeIdeOnlyWidgetsForWorkHub(): Promise<void> }).closeIdeOnlyWidgetsForWorkHub();
        expect(closed).to.deep.equal(['mini-browser:preview']);
    });

    it('tryBootstrapMobileAgentsChat restores when tasks panel is visible but shell is empty', () => {
        const panel = {
            isVisible: () => true,
            isHomeMode: () => true,
            getHubView: () => 'tasks' as const,
            isAgentsHubShellActive: () => false,
            isAgentsHubExecutionSurfaceReady: () => false,
            ensureAgentsHubExecutionShellRendered: () => undefined,
            node: document.createElement('div'),
        } as unknown as MobileProjectsPanel;
        const { controller, sessionState } = createController({
            host: {
                getProjectsPanel: () => panel,
            },
        });
        expect(controller.tryBootstrapMobileAgentsChat()).to.equal(true);
        expect(sessionState.agentsBootstrapStarted).to.equal(true);
    });

    it('tryBootstrapMobileAgentsChat restores when landing CSS is set but execution shell is empty', () => {
        const root = document.createElement('div');
        root.classList.add('theia-mod-agents-hub-landing');
        const panel = {
            isVisible: () => true,
            isHomeMode: () => true,
            getHubView: () => 'tasks' as const,
            isAgentsHubShellActive: () => false,
            isAgentsHubExecutionSurfaceReady: () => false,
            ensureAgentsHubExecutionShellRendered: () => undefined,
            node: root,
        } as unknown as MobileProjectsPanel;
        const { controller, sessionState } = createController({
            host: {
                getProjectsPanel: () => panel,
            },
        });
        expect(controller.tryBootstrapMobileAgentsChat()).to.equal(true);
        expect(sessionState.agentsBootstrapStarted).to.equal(true);
    });

    it('tryBootstrapMobileAgentsChat short-circuits when agents hub execution surface is ready', () => {
        const projectsPanel = {
            isVisible: () => true,
            isHomeMode: () => true,
            getHubView: () => 'tasks' as const,
            isAgentsHubShellActive: () => true,
            isAgentsHubExecutionSurfaceReady: () => true,
            ensureAgentsHubExecutionShellRendered: () => undefined,
            node: document.createElement('div'),
        } as unknown as MobileProjectsPanel;
        const { controller, sessionState } = createController({
            host: {
                getProjectsPanel: () => projectsPanel,
            },
        });
        expect(controller.tryBootstrapMobileAgentsChat()).to.equal(true);
        expect(sessionState.agentsBootstrapStarted).to.equal(false);
    });

    it('tryBootstrapMobileAgentsChat paints a visible empty agents panel synchronously', () => {
        let ready = false;
        const calls: string[] = [];
        const panel = {
            isVisible: () => true,
            isHomeMode: () => true,
            getHubView: () => 'tasks' as const,
            isAgentsHubShellActive: () => true,
            isAgentsHubExecutionSurfaceReady: () => ready,
            ensureAgentsHubExecutionShellRendered: () => {
                calls.push('ensureAgentsHubExecutionShellRendered');
                ready = true;
            },
            node: document.createElement('div'),
        } as unknown as MobileProjectsPanel;
        const sessionState = new MobileShellSessionState();
        sessionState.agentsBootstrapStarted = true;
        const { controller } = createController({
            sessionState,
            host: {
                getProjectsPanel: () => panel,
            },
        });
        expect(controller.tryBootstrapMobileAgentsChat()).to.equal(true);
        expect(calls).to.deep.equal(['ensureAgentsHubExecutionShellRendered']);
        expect(sessionState.agentsBootstrapStarted).to.equal(true);
    });

    it('cancelAgentsBootstrap prevents stale restore completion', async () => {
        const { controller, host } = createController();
        expect(controller.tryBootstrapMobileAgentsChat()).to.equal(true);
        controller.cancelAgentsBootstrap();
        await controller.restoreAgentsSurfaceAfterReload(0);
        expect(host.calls).to.not.include('releaseMobileWorkHubBootGuardWhenReady');
    });

    it('back from the desktop IDE, reopens the conversation that was open, once', async () => {
        const opened: string[] = [];
        const sessionState = new MobileShellSessionState();
        const target = { project: { id: 'p1' }, summary: { id: 'conv-1', status: 'settled' } };
        sessionState.conversationBeforeDesktopIde = target as unknown as MobileShellSessionState['conversationBeforeDesktopIde'];
        const panelFor = (homeMode: boolean): MobileProjectsPanel => ({
            isHomeMode: () => homeMode,
            isVisible: () => false,
            show: async () => undefined,
            hide: () => undefined,
            dispose: () => undefined,
            node: document.createElement('div'),
            getHubView: () => 'tasks',
            preferComposerSurface: () => undefined,
            isAgentsHubExecutionSurfaceReady: () => false,
            ensureAgentsHubExecutionShellRendered: () => { opened.push('idle-shell'); },
            openAgentsHubInlineTranscript: async (project: { id: string }, summary: { id: string }) => { opened.push(`${project.id}/${summary.id}`); },
            isWorkHubSessionsSidebarVisible: () => false,
            openWorkHubSessionsSidebar: () => { opened.push('sidebar'); },
        }) as unknown as MobileProjectsPanel;
        const { controller } = createController({ sessionState, host: { createProjectsPanel: panelFor } });
        await controller.restoreAgentsSurfaceAfterReload(0);
        // The conversation replaces the idle new-task shell the bootstrap paints first.
        expect(opened).to.deep.equal(['idle-shell', 'p1/conv-1']);
        expect(sessionState.conversationBeforeDesktopIde).to.equal(undefined);
        await controller.restoreAgentsSurfaceAfterReload(0);
        expect(opened.filter(entry => entry === 'p1/conv-1')).to.have.length(1);
    });

    it('back from the desktop IDE, reopens the sessions sidebar only when it was open before', async () => {
        const run = async (wasOpen: boolean | undefined): Promise<string[]> => {
            const calls: string[] = [];
            const sessionState = new MobileShellSessionState();
            sessionState.sessionsSidebarOpenBeforeDesktopIde = wasOpen;
            const panelFor = (homeMode: boolean): MobileProjectsPanel => ({
                isHomeMode: () => homeMode,
                isVisible: () => false,
                show: async () => undefined,
                hide: () => undefined,
                dispose: () => undefined,
                node: document.createElement('div'),
                getHubView: () => 'tasks',
                preferComposerSurface: () => undefined,
                isAgentsHubExecutionSurfaceReady: () => false,
                ensureAgentsHubExecutionShellRendered: () => undefined,
                isWorkHubSessionsSidebarVisible: () => false,
                openWorkHubSessionsSidebar: () => { calls.push('sidebar'); },
            }) as unknown as MobileProjectsPanel;
            const { controller } = createController({ sessionState, host: { createProjectsPanel: panelFor } });
            await controller.restoreAgentsSurfaceAfterReload(0);
            expect(sessionState.sessionsSidebarOpenBeforeDesktopIde).to.equal(undefined);
            return calls;
        };
        expect(await run(true)).to.deep.equal(['sidebar']);
        expect(await run(false)).to.deep.equal([]);
        expect(await run(undefined)).to.deep.equal([]);
    });

    it('persistAgentsSurfaceForActiveSession marks agents preference when composer header is active', () => {
        const storage = window.sessionStorage;
        storage.removeItem(QAAP_MOBILE_PREFER_AGENTS_SURFACE_KEY);
        document.body.classList.add('theia-mobile-mod-workhub-composer-header');
        const sessionState = new MobileShellSessionState();
        sessionState.landingLeftThisSession = true;
        const { controller, host } = createController({ sessionState });
        controller.persistAgentsSurfaceForActiveSession();
        expect(storage.getItem(QAAP_MOBILE_PREFER_AGENTS_SURFACE_KEY)).to.equal('1');
        expect(host.calls.length).to.equal(0);
    });

    it('ensureProjectsPanel creates and mounts a panel when none exists', () => {
        const { controller, host } = createController();
        controller.ensureProjectsPanel(true);
        expect(host.calls).to.include('appendProjectsPanelToShell');
        expect(host.getProjectsPanel()).to.not.equal(undefined);
    });

    describe('before the workspace restore resolves', () => {

        let resolveWorkspaceReady: () => void;
        let workspaceReady: Promise<void>;
        let originalMatchMedia: typeof window.matchMedia;

        function stubOneColumnLayout(matches: boolean): void {
            window.matchMedia = ((query: string) => ({
                matches,
                media: query,
                addEventListener: () => undefined,
                removeEventListener: () => undefined,
            })) as unknown as typeof window.matchMedia;
        }

        const flush = (): Promise<void> => new Promise<void>(resolve => { setTimeout(resolve, 0); });

        beforeEach(() => {
            workspaceReady = new Promise<void>(resolve => { resolveWorkspaceReady = resolve; });
            originalMatchMedia = window.matchMedia;
        });

        afterEach(() => {
            window.matchMedia = originalMatchMedia;
            resolveWorkspaceReady();
        });

        it('paints the restored Agents surface on the mobile layout and defers only the workspace follow-up', async () => {
            stubOneColumnLayout(true);
            const { controller, host } = createController({ workspaceReady });
            expect(controller.tryBootstrapMobileAgentsChat()).to.equal(true);
            await flush();
            expect(host.calls).to.include('panel.show');
            expect(host.calls).to.include('releaseMobileWorkHubBootGuardWhenReady');
            expect(host.calls).to.not.include('refreshProjectBootstrapFromWorkspace');
            resolveWorkspaceReady();
            await flush();
            expect(host.calls).to.include('refreshProjectBootstrapFromWorkspace');
            expect(host.calls.filter(call => call === 'panel.show')).to.have.length(1);
        });

        it('paints the restored Agents surface on desktop Work Hub too and defers only the workspace follow-up', async () => {
            stubOneColumnLayout(false);
            const { controller, host } = createController({ workspaceReady });
            expect(controller.tryBootstrapMobileAgentsChat()).to.equal(true);
            await flush();
            expect(host.calls).to.include('panel.show');
            expect(host.calls).to.include('releaseMobileWorkHubBootGuardWhenReady');
            expect(host.calls).to.not.include('refreshProjectBootstrapFromWorkspace');
            resolveWorkspaceReady();
            await flush();
            expect(host.calls).to.include('refreshProjectBootstrapFromWorkspace');
            expect(host.calls.filter(call => call === 'panel.show')).to.have.length(1);
        });

        it('does not bootstrap the Agents surface when the classic desktop IDE is preferred', async () => {
            stubOneColumnLayout(false);
            markPreferDesktopIde();
            const { controller, host } = createController({ workspaceReady });
            expect(controller.tryBootstrapMobileAgentsChat()).to.equal(false);
            await flush();
            expect(host.calls).to.not.include('panel.show');
            expect(host.calls).to.not.include('releaseMobileWorkHubBootGuardWhenReady');
        });

        it('shows the Work Hub landing from bootstrapWorkHubSurfaceAfterLayout without awaiting the workspace', async () => {
            stubOneColumnLayout(true);
            window.location.hash = '';
            const { controller, host } = createController({ workspaceReady });
            const bootstrap = controller.bootstrapWorkHubSurfaceAfterLayout();
            await flush();
            expect(host.calls).to.include('panel.show');
            expect(host.calls).to.include('applyLandingChrome');
            await bootstrap;
        });

        it('still awaits the workspace for the classic IDE Welcome check', async () => {
            stubOneColumnLayout(false);
            window.location.hash = '';
            const { controller, host } = createController({
                workspaceReady,
                workspaceOpened: false,
                host: { shouldActivateMobileLayout: () => false, isMobileActive: () => false },
            });
            const originalRaf = window.requestAnimationFrame;
            window.requestAnimationFrame = () => 0;
            try {
                const bootstrap = controller.bootstrapWorkHubSurfaceAfterLayout();
                await flush();
                expect(host.calls).to.not.include('ensureWelcomeInMainArea');
                resolveWorkspaceReady();
                await bootstrap;
                expect(host.calls).to.include('ensureWelcomeInMainArea');
            } finally {
                window.requestAnimationFrame = originalRaf;
            }
        });
    });

    it('showMobileProjectsHome applies landing chrome after show', async () => {
        const { controller, host } = createController({
            host: {
                getProjectsPanel: () => ({
                    isHomeMode: () => true,
                    isVisible: () => false,
                    show: async () => { host.calls.push('panel.show'); },
                    hide: () => undefined,
                    dispose: () => undefined,
                    node: document.createElement('div'),
                }) as unknown as MobileProjectsPanel,
            },
        });
        await controller.showMobileProjectsHome('tasks');
        expect(document.body.classList.contains('theia-mobile-mod-landing')).to.equal(true);
        expect(host.calls).to.include('applyLandingChrome');
        expect(host.calls).to.include('panel.show');
    });

});
