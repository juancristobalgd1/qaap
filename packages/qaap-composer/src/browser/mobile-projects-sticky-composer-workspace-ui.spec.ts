// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { QAAP_GIT_REVIEW_API_PATH } from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import { qaapAddProjectActions } from '@theia/qaap-shared-core/lib/browser/qaap-add-project-actions';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { MobileProjectsStickyComposerWorkspaceUi, type MobileProjectsStickyComposerWorkspaceHost } from './mobile-projects-sticky-composer-workspace-ui';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { COMPOSER_BRANCH_SHEET_ROW_SELECTOR } from './qaap-composer-branch-sheet-row';
import { useSuiteAnimationFrameStub, useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

disableImportJSDOM();

describe('MobileProjectsStickyComposerWorkspaceUi', () => {

    useSuiteJSDOM();
    useSuiteAnimationFrameStub();

    let originalFetch: typeof globalThis.fetch;

    beforeEach(() => {
        originalFetch = globalThis.fetch;
        // Node's AbortSignal is incompatible with jsdom addEventListener({ signal }).
        globalThis.AbortController = window.AbortController;
        document.body.replaceChildren();
        if (!HTMLElement.prototype.scrollTo) {
            HTMLElement.prototype.scrollTo = () => undefined;
        }
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        // Close any sheet a test left open, so its listeners stop scheduling new frames.
        document.body.replaceChildren();
    });

    function project(id: string, name: string, isCurrent = false): MobileProjectEntry {
        return {
            id,
            name,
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
            isCurrent,
        };
    }

    function createHost(projects: MobileProjectEntry[], options?: {
        readonly agentsHubInlineActive?: boolean;
        readonly transcriptOpenProject?: MobileProjectEntry;
        readonly conversationsByProjectId?: Map<string, QaapAgentConversationSummaryDTO[]>;
        readonly desktop?: boolean;
    }): MobileProjectsStickyComposerWorkspaceHost {
        const conversationsByProjectId = options?.conversationsByProjectId ?? new Map();
        return {
            composerWorkspaceBranchByProjectId: new Map(),
            preparedCwdByProjectId: new Map(),
            projects,
            agentsHubSelectedProjectId: undefined,
            agentsHubShellActive: true,
            agentsHubInlineActive: options?.agentsHubInlineActive ?? false,
            transcriptOpenProject: options?.transcriptOpenProject,
            stickyComposerWorkspaceSheet: undefined,
            transcriptComposerHost: undefined,
            transcriptComposerProject: undefined,
            transcriptComposerSummary: undefined,
            projectsService: {
                getProjectCwd: () => undefined,
                getCurrentWorkspaceBranch: () => 'main',
                prepareProjectCwd: async () => undefined,
                createGithubProject: async () => projects,
                isDesktop: () => options?.desktop ?? false,
                openLocalProject: async () => undefined,
            } as unknown as MobileProjectsStickyComposerWorkspaceHost['projectsService'],
            delegate: {},
            transcriptComposerUi: {
                closeTranscriptComposerSheets: () => undefined,
            } as unknown as MobileProjectsStickyComposerWorkspaceHost['transcriptComposerUi'],
            transcriptStickyComposerUi: {
                remountTranscriptStickyComposer: () => undefined,
            } as unknown as MobileProjectsStickyComposerWorkspaceHost['transcriptStickyComposerUi'],
            conversationIndexUi: {
                conversationsForProject: (project: MobileProjectEntry) =>
                    conversationsByProjectId.get(project.id) ?? [],
            } as unknown as MobileProjectsStickyComposerWorkspaceHost['conversationIndexUi'],
            render: () => undefined,
            renderAgentsHubExecutionShell: () => undefined,
            openProject: async () => undefined,
            openAgentsHubInlineTranscript: async () => undefined,
            onNewClick: async () => undefined,
            activateAgentsHubProject: async () => undefined,
            stickyComposerRenderUi: {
                renderStickyComposer: () => undefined,
            } as unknown as MobileProjectsStickyComposerWorkspaceHost['stickyComposerRenderUi'],
            stickyComposerSheetsUi: {
                closeStickyComposerSheets: () => undefined,
            } as unknown as MobileProjectsStickyComposerWorkspaceHost['stickyComposerSheetsUi'],
        };
    }

    it('shows create and add actions before repository choices in the project menu', () => {
        const projects = [project('current', 'Current', true), project('next', 'Next')];
        const host = createHost(projects);
        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);

        ui.openComposerWorkspaceProjectSheet(projects[0]);

        const labels = [...document.body.querySelectorAll<HTMLElement>('.theia-mobile-sticky-composer-sheet-option-label')]
            .map(label => label.textContent?.trim());
        expect(labels.slice(0, 5)).to.deep.equal([
            'New local project',
            'New GitHub repository',
            'Add repository',
            'Current',
            'Next',
        ]);
        const startNew = [...document.body.querySelectorAll<HTMLElement>('.theia-mobile-sticky-composer-sheet-option')]
            .find(option => option.textContent?.includes('New GitHub repository'));
        expect(startNew?.querySelector('.codicon-github')).to.not.equal(null);
    });

    it('offers Open local project next to New local project only in the desktop app', () => {
        const projects = [project('current', 'Current', true)];
        const readLabels = (): Array<string | undefined> => [...document.body.querySelectorAll<HTMLElement>('.theia-mobile-sticky-composer-sheet-option-label')]
            .map(label => label.textContent?.trim());

        const webHost = createHost(projects, { desktop: false });
        new MobileProjectsStickyComposerWorkspaceUi(webHost).openComposerWorkspaceProjectSheet(projects[0]);
        expect(readLabels()).to.not.include('Open local project');
        document.body.querySelectorAll('.theia-mobile-sticky-composer-sheet-option').forEach(option => option.remove());

        const desktopHost = createHost(projects, { desktop: true });
        new MobileProjectsStickyComposerWorkspaceUi(desktopHost).openComposerWorkspaceProjectSheet(projects[0]);
        expect(readLabels().slice(0, 3)).to.deep.equal(['New local project', 'Open local project', 'New GitHub repository']);
    });

    describe('actions other packages register (Open SSH server…)', () => {
        const readActionLabels = (): Array<string | undefined> =>
            [...document.body.querySelectorAll<HTMLElement>('.theia-mod-action .theia-mobile-sticky-composer-sheet-option-label')]
                .map(label => label.textContent?.trim());

        it('shows nothing extra when none is registered (the browser app)', () => {
            const projects = [project('current', 'Current', true)];
            new MobileProjectsStickyComposerWorkspaceUi(createHost(projects)).openComposerWorkspaceProjectSheet(projects[0]);
            expect(readActionLabels()).to.deep.equal(['New local project', 'New GitHub repository', 'Add repository']);
        });

        it('lists a registered action last in Add, with its icon, and runs it after closing the menu', async () => {
            const projects = [project('current', 'Current', true)];
            const calls: string[] = [];
            const registration = qaapAddProjectActions.register({
                id: 'test.ssh',
                label: 'Open SSH server…',
                iconClass: 'codicon-remote',
                run: () => { calls.push('run'); }
            });
            try {
                const host = createHost(projects);
                (host.stickyComposerSheetsUi as unknown as { closeStickyComposerSheets: () => void }).closeStickyComposerSheets = () => { calls.push('close'); };
                new MobileProjectsStickyComposerWorkspaceUi(host).openComposerWorkspaceProjectSheet(projects[0]);
                expect(readActionLabels()).to.deep.equal(['New local project', 'New GitHub repository', 'Add repository', 'Open SSH server…']);
                const entry = [...document.body.querySelectorAll<HTMLElement>('.theia-mod-action')].find(option => option.textContent?.includes('Open SSH server…'));
                expect(entry?.querySelector('.codicon-remote')).to.not.equal(null);
                calls.length = 0;
                entry!.click();
                await new Promise(resolve => setTimeout(resolve, 0));
                expect(calls).to.deep.equal(['close', 'run']);
            } finally {
                registration.dispose();
            }
        });
    });

    it('opens the project menu as a top popover when anchored to the Work Hub header control', () => {
        const projects = [project('current', 'Current', true)];
        const host = createHost(projects);
        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);
        const anchor = document.createElement('button');
        anchor.className = 'theia-mobile-projects-header-project';
        document.body.append(anchor);
        const matchMedia = window.matchMedia;
        window.matchMedia = ((query: string) => ({
            matches: String(query).includes('max-width'),
            media: query,
            onchange: null,
            addListener: () => undefined,
            removeListener: () => undefined,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            dispatchEvent: () => false,
        })) as typeof window.matchMedia;

        ui.openComposerWorkspaceProjectSheet(projects[0], false, anchor);

        expect(host.stickyComposerWorkspaceSheet?.classList.contains('qaap-sticky-composer-sheet-popover')).to.equal(true);
        window.matchMedia = matchMedia;
        anchor.remove();
    });

    it('renders Project, Branch, and Run in nav when opened from the Work Hub header', () => {
        const projects = [project('current', 'Current', true)];
        const host = createHost(projects);
        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);
        const anchor = document.createElement('button');
        anchor.className = 'theia-mobile-projects-header-project';
        document.body.append(anchor);
        const matchMedia = window.matchMedia;
        window.matchMedia = ((query: string) => ({
            matches: String(query).includes('max-width'),
            media: query,
            onchange: null,
            addListener: () => undefined,
            removeListener: () => undefined,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            dispatchEvent: () => false,
        })) as typeof window.matchMedia;

        ui.openComposerWorkspaceProjectSheet(projects[0], false, anchor);

        const nav = document.body.querySelector('.theia-mobile-composer-workspace-sheet-nav [role="group"]');
        expect(nav).to.not.equal(null);
        const labels = [...document.body.querySelectorAll<HTMLButtonElement>(
            '.theia-mobile-composer-workspace-sheet-nav .theia-qaap-segmented-option',
        )].map(btn => btn.textContent?.trim());
        expect(labels).to.deep.equal(['Project', 'Branch', 'Run in']);
        const projectBtn = document.body.querySelector<HTMLButtonElement>(
            '.theia-mobile-composer-workspace-sheet-nav .theia-qaap-segmented-option.theia-mod-selected',
        );
        expect(projectBtn?.textContent?.trim()).to.equal('Project');
        expect(projectBtn?.querySelector('.codicon-repo')).to.not.equal(null);
        expect(document.body.querySelector(
            '.theia-mobile-composer-workspace-sheet-nav .theia-qaap-segmented-option[aria-label="Branch"] .codicon-git-branch',
        )).to.not.equal(null);
        expect(document.body.querySelector(
            '.theia-mobile-composer-workspace-sheet-nav .theia-qaap-segmented-option[aria-label="Run in"] .codicon-repo',
        )).to.not.equal(null);
        expect(projectBtn?.getAttribute('aria-pressed')).to.equal('true');
        window.matchMedia = matchMedia;
        anchor.remove();
    });

    it('header nav Branch and Run in buttons invoke the same workspace sheet openers', () => {
        const projects = [project('current', 'Current', true)];
        const host = createHost(projects);
        host.stickyComposerSheetsUi = {
            closeStickyComposerSheets: () => {
                host.stickyComposerWorkspaceSheet?.remove();
                host.stickyComposerWorkspaceSheet = undefined;
            },
        } as unknown as MobileProjectsStickyComposerWorkspaceHost['stickyComposerSheetsUi'];
        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);
        const anchor = document.createElement('button');
        anchor.className = 'theia-mobile-projects-header-project';
        document.body.append(anchor);
        const matchMedia = window.matchMedia;
        window.matchMedia = ((query: string) => ({
            matches: String(query).includes('max-width'),
            media: query,
            onchange: null,
            addListener: () => undefined,
            removeListener: () => undefined,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            dispatchEvent: () => false,
        })) as typeof window.matchMedia;

        let openedBranch = 0;
        let openedDestination = 0;
        const originalOpenBranch = ui.openComposerWorkspaceBranchSheet.bind(ui);
        const originalOpenDestination = ui.openComposerWorkspaceDestinationSheet.bind(ui);
        ui.openComposerWorkspaceBranchSheet = (projectEntry, transcriptOverlay, sheetAnchor, intent) => {
            openedBranch += 1;
            expect(projectEntry.id).to.equal('current');
            expect(sheetAnchor).to.equal(anchor);
            expect(intent).to.equal('switch');
            originalOpenBranch(projectEntry, transcriptOverlay, sheetAnchor, intent);
        };
        ui.openComposerWorkspaceDestinationSheet = (projectEntry, transcriptOverlay, sheetAnchor, intent) => {
            openedDestination += 1;
            expect(projectEntry.id).to.equal('current');
            expect(sheetAnchor).to.equal(anchor);
            expect(intent).to.equal('switch');
            originalOpenDestination(projectEntry, transcriptOverlay, sheetAnchor, intent);
        };

        ui.openComposerWorkspaceProjectSheet(projects[0], false, anchor);
        document.body.querySelector<HTMLButtonElement>(
            '.theia-mobile-composer-workspace-sheet-nav .theia-qaap-segmented-option[aria-label="Branch"]',
        )?.click();
        document.body.querySelector<HTMLButtonElement>(
            '.theia-mobile-composer-workspace-sheet-nav .theia-qaap-segmented-option[aria-label="Run in"]',
        )?.click();

        expect(openedBranch).to.equal(1);
        expect(openedDestination).to.equal(1);
        const runInHeader = host.stickyComposerWorkspaceSheet?.querySelector('.theia-mobile-sticky-composer-sheet-header h2');
        expect(runInHeader?.querySelector('.theia-mobile-sticky-composer-sheet-header-label')?.textContent?.trim())
            .to.equal('Run in');
        expect(runInHeader?.querySelector('.theia-mobile-sticky-composer-sheet-header-value')?.textContent?.trim())
            .to.equal('Current workspace');
        window.matchMedia = matchMedia;
        anchor.remove();
    });

    it('shows the active selection name beside each workspace sheet header title', () => {
        const projects = [project('current', 'cloud-ws-demo', true)];
        projects[0].branch = 'feature/sheet-header';
        const host = createHost(projects);
        host.composerWorkspaceBranchByProjectId.set(projects[0].id, 'feature/sheet-header');
        host.stickyComposerSheetsUi = {
            closeStickyComposerSheets: () => {
                host.stickyComposerWorkspaceSheet?.remove();
                host.stickyComposerWorkspaceSheet = undefined;
            },
        } as unknown as MobileProjectsStickyComposerWorkspaceHost['stickyComposerSheetsUi'];
        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);

        ui.openComposerWorkspaceProjectSheet(projects[0]);
        let header = document.body.querySelector('.theia-mobile-sticky-composer-sheet-header h2');
        expect(header?.querySelector('.theia-mobile-sticky-composer-sheet-header-label')?.textContent?.trim())
            .to.equal('Project');
        expect(header?.querySelector('.theia-mobile-sticky-composer-sheet-header-value')?.textContent?.trim())
            .to.equal('cloud-ws-demo');
        expect(header?.getAttribute('aria-label')).to.equal('Project cloud-ws-demo');

        ui.openComposerWorkspaceBranchSheet(projects[0]);
        header = document.body.querySelector('.theia-mobile-sticky-composer-sheet-header h2');
        expect(header?.querySelector('.theia-mobile-sticky-composer-sheet-header-label')?.textContent?.trim())
            .to.equal('Branch');
        expect(header?.querySelector('.theia-mobile-sticky-composer-sheet-header-value')?.textContent?.trim())
            .to.equal('feature/sheet-header');
        expect(header?.getAttribute('aria-label')).to.equal('Branch feature/sheet-header');

        ui.openComposerWorkspaceDestinationSheet(projects[0]);
        header = document.body.querySelector('.theia-mobile-sticky-composer-sheet-header h2');
        expect(header?.querySelector('.theia-mobile-sticky-composer-sheet-header-label')?.textContent?.trim())
            .to.equal('Run in');
        expect(header?.querySelector('.theia-mobile-sticky-composer-sheet-header-value')?.textContent?.trim())
            .to.equal('Current workspace');
        expect(header?.getAttribute('aria-label')).to.equal('Run in Current workspace');
    });

    it('marks the selected Run in destination with a visible check', () => {
        const projects = [project('current', 'Current', true)];
        const host = createHost(projects);
        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);

        ui.openComposerWorkspaceDestinationSheet(projects[0]);

        const selected = document.body.querySelector<HTMLElement>(
            '.theia-mobile-sticky-composer-sheet-option.theia-mod-selected',
        );
        expect(selected?.querySelector('.theia-mobile-sticky-composer-sheet-option-label')?.textContent)
            .to.equal('Current workspace');
        expect(selected?.querySelector('.codicon-check')).to.not.equal(null);
    });

    it('groups Machine (Cloud / this computer) above a separator in the Run in menu when cloud handoff is available', async () => {
        const projects = [project('p1', 'Current', true)];
        let target: 'local' | 'cloud' = 'local';
        let linked = true;
        let syncCount = 0;
        const chooseCalls: Array<{ projectId: string; target: 'local' | 'cloud' }> = [];
        const host = createHost(projects);
        host.cloudHandoff = {
            isAvailable: () => true,
            deviceName: () => 'MacBook Pro de Juan',
            newTaskTarget: () => target,
            chooseNewTaskTarget: async (projectId: string, next: 'local' | 'cloud') => {
                chooseCalls.push({ projectId, target: next });
                if (next === 'cloud' && !linked) {
                    return 'local';
                }
                target = next;
                return next;
            },
        } as unknown as NonNullable<MobileProjectsStickyComposerWorkspaceHost['cloudHandoff']>;
        host.syncCloudHandoffNewTaskChip = () => { syncCount++; };

        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);
        ui.openComposerWorkspaceDestinationSheet(projects[0]);

        expect(document.body.querySelector('.theia-mobile-sticky-composer-sheet-section-heading')?.textContent)
            .to.equal('Machine');
        expect(document.body.querySelector('.theia-mobile-sticky-composer-sheet-divider[role="separator"]'))
            .to.not.equal(null);
        const labels = Array.from(
            document.body.querySelectorAll('.theia-mobile-sticky-composer-sheet-option-label'),
        ).map(el => el.textContent);
        expect(labels).to.deep.equal(['Cloud', 'MacBook Pro de Juan', 'Current workspace', 'New Worktree']);

        // Picking Cloud while unlinked keeps Current workspace.
        linked = false;
        const buttons = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-sheet-option'));
        buttons[0].click();
        await Promise.resolve();
        expect(ui.resolveComposerWorkspaceDestination(projects[0])).to.equal('local');
        expect(ui.resolveComposerWorkspaceDestinationIconClass(projects[0])).to.equal('codicon-repo');

        // Picking Cloud while linked switches to Cloud.
        linked = true;
        ui.openComposerWorkspaceDestinationSheet(projects[0]);
        Array.from(document.body.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-sheet-option'))[0].click();
        await Promise.resolve();
        expect(ui.resolveComposerWorkspaceDestination(projects[0])).to.equal('cloud');
        expect(ui.resolveComposerWorkspaceDestinationLabel(projects[0])).to.equal('Cloud');
        expect(ui.resolveComposerWorkspaceDestinationIconClass(projects[0])).to.equal('codicon-cloud');
        expect(syncCount).to.be.greaterThan(0);

        // Switching back to New Worktree resets the cloud target to local.
        ui.openComposerWorkspaceDestinationSheet(projects[0]);
        Array.from(document.body.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-sheet-option'))[3].click();
        await Promise.resolve();
        expect(ui.resolveComposerWorkspaceDestination(projects[0])).to.equal('worktree');

        // Switching to Cloud and then clicking This Mac restores the local New Worktree choice.
        ui.openComposerWorkspaceDestinationSheet(projects[0]);
        Array.from(document.body.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-sheet-option'))[0].click();
        await Promise.resolve();
        expect(ui.resolveComposerWorkspaceDestination(projects[0])).to.equal('cloud');
        ui.openComposerWorkspaceDestinationSheet(projects[0]);
        Array.from(document.body.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-sheet-option'))[1].click();
        await Promise.resolve();
        expect(ui.resolveComposerWorkspaceDestination(projects[0])).to.equal('worktree');
        expect(ui.resolveComposerWorkspaceDestination(projects[0])).to.equal('worktree');
        expect(ui.resolveComposerWorkspaceDestinationIconClass(projects[0])).to.equal('codicon-repo-forked');
        expect(chooseCalls[chooseCalls.length - 1]).to.deep.equal({ projectId: 'p1', target: 'local' });
    });

    describe('Machine on the web (the linked computers, "Run in <computer>")', () => {
        const computer = (id: string, deviceName: string, online: boolean): Record<string, unknown> =>
            ({ id, deviceName, createdAt: 1, scope: 'handoff', online, ...(online ? { lastSeenAt: 5 } : {}) });
        let devices: Array<Record<string, unknown>>;
        let cloudAnswered: boolean;

        function webHost(projects: MobileProjectEntry[]): ReturnType<typeof createHost> {
            const host = createHost(projects);
            host.cloudHandoff = {
                isAvailable: () => false,
                areDevicesAvailable: () => cloudAnswered,
                listDevices: () => devices,
                refreshDevices: async () => devices,
                onDidChange: () => ({ dispose: () => undefined }),
            } as unknown as NonNullable<MobileProjectsStickyComposerWorkspaceHost['cloudHandoff']>;
            host.syncCloudHandoffNewTaskChip = () => undefined;
            return host;
        }

        beforeEach(() => {
            devices = [computer('device-aaaa-1111', 'MacBook', true), computer('device-bbbb-2222', 'Desk', false)];
            cloudAnswered = true;
            window.localStorage.removeItem('qaap.handoff.runNewTasksOn');
            window.localStorage.removeItem('qaap.handoff.runInByProject');
        });

        afterEach(() => {
            window.localStorage.removeItem('qaap.handoff.runNewTasksOn');
            window.localStorage.removeItem('qaap.handoff.runInByProject');
        });

        it('lists Cloud (selected by default) and one row per computer, offline ones visible but disabled', () => {
            const projects = [project('p1', 'Current', true)];
            const ui = new MobileProjectsStickyComposerWorkspaceUi(webHost(projects));
            ui.openComposerWorkspaceDestinationSheet(projects[0]);
            expect(document.body.querySelector('.theia-mobile-sticky-composer-sheet-section-heading')?.textContent).to.equal('Machine');
            const rows = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-sheet-option'));
            expect(rows.map(row => row.querySelector('.theia-mobile-sticky-composer-sheet-option-label')?.textContent))
                .to.deep.equal(['Cloud', 'MacBook', 'Desk', 'Current workspace', 'New Worktree']);
            expect(rows[0].classList.contains('theia-mod-selected')).to.equal(true);
            expect(rows[1].querySelector('.theia-mobile-sticky-composer-sheet-option-meta')?.textContent).to.equal('Online');
            expect(rows[1].querySelector('.codicon-device-desktop')).to.not.equal(null);
            expect(rows[2].querySelector('.theia-mobile-sticky-composer-sheet-option-meta')?.textContent).to.equal('Offline');
            expect(rows[2].disabled).to.equal(true);
            expect(rows[2].getAttribute('aria-disabled')).to.equal('true');
            expect(rows[1].disabled).to.equal(false);
        });

        it('is not shown when no computer is linked', () => {
            devices = [];
            const projects = [project('p1', 'Current', true)];
            const ui = new MobileProjectsStickyComposerWorkspaceUi(webHost(projects));
            ui.openComposerWorkspaceDestinationSheet(projects[0]);
            expect(document.body.querySelector('.theia-mobile-sticky-composer-sheet-section-heading')).to.equal(null);
            expect(ui.resolveComposerWorkspaceDestinationLabel(projects[0])).to.equal('Current workspace');
        });

        it('choosing an online computer makes the pill show its name and icon; the pill falls back to Cloud when it goes offline; the submit reports it as lost', () => {
            const projects = [project('p1', 'Current', true)];
            const ui = new MobileProjectsStickyComposerWorkspaceUi(webHost(projects));
            ui.openComposerWorkspaceDestinationSheet(projects[0]);
            Array.from(document.body.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-sheet-option'))[1].click();
            expect(ui.resolveComposerWorkspaceDestination(projects[0])).to.equal('device');
            expect(ui.resolveComposerWorkspaceDestinationLabel(projects[0])).to.equal('MacBook');
            expect(ui.resolveComposerWorkspaceDestinationIconClass(projects[0])).to.equal('codicon-device-desktop');
            expect(ui.takeComposerWorkspaceDeviceForSubmit(projects[0])).to.equal('device-aaaa-1111');

            devices[0] = computer('device-aaaa-1111', 'MacBook', false);
            expect(ui.resolveComposerWorkspaceDestinationLabel(projects[0])).to.equal('Cloud');
            expect(ui.takeComposerWorkspaceDeviceForSubmit(projects[0])).to.equal('lost');
            // Never silently somewhere else: after the report the task goes to Cloud (the shown choice), not to the computer.
            expect(ui.takeComposerWorkspaceDeviceForSubmit(projects[0])).to.equal(undefined);
            expect(ui.resolveComposerWorkspaceDestination(projects[0])).to.equal('local');
        });

        it('starts from the browser default "Run new tasks on" until the project is given a choice of its own', () => {
            const projects = [project('p1', 'Current', true)];
            window.localStorage.setItem('qaap.handoff.runNewTasksOn', 'device-bbbb-2222');
            devices[1] = computer('device-bbbb-2222', 'Desk', true);
            const ui = new MobileProjectsStickyComposerWorkspaceUi(webHost(projects));
            expect(ui.resolveComposerWorkspaceDestinationLabel(projects[0])).to.equal('Desk');
            ui.openComposerWorkspaceDestinationSheet(projects[0]);
            Array.from(document.body.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-sheet-option'))[0].click();
            expect(ui.resolveComposerWorkspaceDestinationLabel(projects[0])).to.equal('Cloud');
            expect(ui.takeComposerWorkspaceDeviceForSubmit(projects[0])).to.equal(undefined);
        });

        it('keeps the computer picked for a project when the app is reopened', () => {
            const projects = [project('p1', 'Current', true)];
            const ui = new MobileProjectsStickyComposerWorkspaceUi(webHost(projects));
            ui.openComposerWorkspaceDestinationSheet(projects[0]);
            Array.from(document.body.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-sheet-option'))[1].click();
            expect(ui.resolveComposerWorkspaceDestinationLabel(projects[0])).to.equal('MacBook');

            const reopened = new MobileProjectsStickyComposerWorkspaceUi(webHost(projects));
            expect(reopened.resolveComposerWorkspaceDestinationLabel(projects[0])).to.equal('MacBook');
            expect(reopened.takeComposerWorkspaceDeviceForSubmit(projects[0])).to.equal('device-aaaa-1111');
        });

        it('an offline computer reads as Cloud after reopening, without a message, and is kept for when it is back', () => {
            window.localStorage.setItem('qaap.handoff.runInByProject', JSON.stringify({ p1: 'device-aaaa-1111' }));
            devices[0] = computer('device-aaaa-1111', 'MacBook', false);
            const projects = [project('p1', 'Current', true)];
            const ui = new MobileProjectsStickyComposerWorkspaceUi(webHost(projects));
            expect(ui.resolveComposerWorkspaceDestinationLabel(projects[0])).to.equal('Cloud');
            // The message comes at submit, when the lost computer is reported: the saved choice is still there.
            expect(ui.takeComposerWorkspaceDeviceForSubmit(projects[0])).to.equal('lost');
            expect(window.localStorage.getItem('qaap.handoff.runInByProject')).to.contain('device-aaaa-1111');
        });
    });

    it('does not render header workspace nav for bottom-sheet project picker', () => {
        const projects = [project('current', 'Current', true)];
        const host = createHost(projects);
        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);

        ui.openComposerWorkspaceProjectSheet(projects[0]);

        expect(document.body.querySelector('.theia-mobile-composer-workspace-sheet-nav')).to.equal(null);
    });

    it('selectComposerWorkspaceProject opens a clean New chat in the picked project, never one of its conversations', async () => {
        const current = project('mockup', 'Mockup', true);
        const other = project('other', 'Other');
        const otherSummary: QaapAgentConversationSummaryDTO = {
            id: 'conv-other',
            cwd: '/other',
            agentId: 'codex',
            title: 'Other task',
            status: 'idle',
            createdAt: 1,
            updatedAt: 2,
            messageCount: 3,
        };
        const conversationsByProjectId = new Map<string, QaapAgentConversationSummaryDTO[]>([
            [other.id, [otherSummary]],
        ]);
        const host = createHost([current, other], {
            agentsHubInlineActive: true,
            transcriptOpenProject: current,
            conversationsByProjectId,
        });
        let opened: string | undefined;
        host.openAgentsHubInlineTranscript = async (_projectEntry, summary) => {
            opened = summary.id;
        };
        let newChatIn: string | undefined;
        host.openEmptyMobileChatSheet = async projectEntry => {
            newChatIn = projectEntry.id;
        };
        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);

        await ui.selectComposerWorkspaceProject(other, current);

        expect(host.agentsHubSelectedProjectId).to.equal('other');
        expect(newChatIn).to.equal('other');
        expect(opened).to.equal(undefined);
    });

    it('selectComposerWorkspaceProject activates idle shell when the target project has no chats', async () => {
        const current = project('mockup', 'Mockup', true);
        const other = project('other', 'Other');
        const host = createHost([current, other], {
            agentsHubInlineActive: true,
            transcriptOpenProject: current,
        });
        let activated: string | undefined;
        host.activateAgentsHubProject = async projectEntry => {
            activated = projectEntry.id;
        };
        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);

        await ui.selectComposerWorkspaceProject(other, current);

        expect(activated).to.equal('other');
    });

    describe('inside the IDE (one project only; several is the Work Hub)', () => {
        // The IDE check is the protected seam, so no global surface state (body classes, session storage) leaks into
        // the popover wiring of later tests.
        class IdeWorkspaceUi extends MobileProjectsStickyComposerWorkspaceUi {
            protected override isProjectPickerLockedToIde(): boolean {
                return true;
            }
        }

        it('lists only the project the IDE has open, with no add/open actions', () => {
            const projects = [project('ide', 'Kalea', true), project('next', 'Next')];
            const ui = new IdeWorkspaceUi(createHost(projects));

            ui.openComposerWorkspaceProjectSheet(projects[0]);

            const labels = [...document.body.querySelectorAll<HTMLElement>('.theia-mobile-sticky-composer-sheet-option-label')]
                .map(label => label.textContent?.trim());
            expect(labels).to.deep.equal(['Kalea']);
            expect(document.body.querySelector('.theia-mobile-sticky-composer-sheet-hint')?.textContent).to.contain('Work Hub');
            expect(document.body.querySelector('button.theia-mobile-sticky-composer-sheet-option')).to.equal(null);
        });

        it('refuses to switch to another project', async () => {
            const current = project('ide', 'Kalea', true);
            const other = project('other', 'Other');
            const host = createHost([current, other], { agentsHubInlineActive: true, transcriptOpenProject: current });
            let opened: string | undefined;
            host.openEmptyMobileChatSheet = async entry => { opened = entry.id; };
            host.openProject = async entry => { opened = entry.id; };
            const ui = new IdeWorkspaceUi(host);

            await ui.selectComposerWorkspaceProject(other, current);

            expect(opened).to.equal(undefined);
            expect(host.agentsHubSelectedProjectId).to.not.equal('other');
        });
    });

    it('selectComposerWorkspaceProject ignores selecting the already active project', async () => {
        const current = project('mockup', 'Mockup', true);
        const host = createHost([current], {
            agentsHubInlineActive: true,
            transcriptOpenProject: current,
        });
        let opened = false;
        host.openAgentsHubInlineTranscript = async () => {
            opened = true;
        };
        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);

        await ui.selectComposerWorkspaceProject(current, current);

        expect(opened).to.equal(false);
    });

    it('removes a branch optimistically before delete completes', async () => {
        const current = project('repo', 'Repo', true);
        let finishDelete!: (response: Response) => void;
        const pendingDelete = new Promise<Response>(resolve => { finishDelete = resolve; });
        globalThis.fetch = (input, init) => {
            const url = String(input);
            if (url.includes('/delete-branch') && init?.method === 'POST') {
                return pendingDelete;
            }
            return Promise.reject(new Error(`unexpected fetch: ${url}`));
        };
        const host = createHost([current]);
        host.preparedCwdByProjectId.set(current.id, '/tmp/repo');
        host.projectsService = {
            getProjectCwd: () => '/tmp/repo',
            getCurrentWorkspaceBranch: () => 'main',
            prepareProjectCwd: async () => undefined,
            createGithubProject: async () => [current],
        } as unknown as MobileProjectsStickyComposerWorkspaceHost['projectsService'];
        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);
        const workspaceUi = ui as MobileProjectsStickyComposerWorkspaceUi & {
            appendComposerWorkspaceBranchRow: (
                project: MobileProjectEntry,
                list: HTMLElement,
                branch: string,
                current: string | undefined,
            ) => void;
        };
        const list = document.createElement('div');
        list.className = 'theia-mobile-sticky-composer-sheet-list';
        workspaceUi.appendComposerWorkspaceBranchRow(current, list, 'main', 'main');
        workspaceUi.appendComposerWorkspaceBranchRow(current, list, 'feature/old', 'main');
        document.body.append(list);

        const completion = ui.deleteComposerWorkspaceBranch(current, 'feature/old', list, 'main');

        expect(list.querySelectorAll(COMPOSER_BRANCH_SHEET_ROW_SELECTOR).length).to.equal(1);
        expect(list.querySelector('[data-branch-name="feature/old"]')).to.equal(null);
        finishDelete(new Response(JSON.stringify({ ok: true, branch: 'feature/old' }), { status: 200 }));
        await completion;
        expect(list.querySelectorAll(COMPOSER_BRANCH_SHEET_ROW_SELECTOR).length).to.equal(1);
        expect(list.querySelector('[data-branch-name="feature/old"]')).to.equal(null);
    });

    it('restores a branch row when optimistic delete fails', async () => {
        const current = project('repo', 'Repo', true);
        globalThis.fetch = (input, init) => {
            const url = String(input);
            if (url.includes('/delete-branch') && init?.method === 'POST') {
                return Promise.resolve(new Response(JSON.stringify({ error: 'branch is checked out' }), { status: 409 }));
            }
            return Promise.reject(new Error(`unexpected fetch: ${url}`));
        };
        const host = createHost([current]);
        host.preparedCwdByProjectId.set(current.id, '/tmp/repo');
        host.projectsService = {
            getProjectCwd: () => '/tmp/repo',
            getCurrentWorkspaceBranch: () => 'main',
            prepareProjectCwd: async () => undefined,
            createGithubProject: async () => [current],
        } as unknown as MobileProjectsStickyComposerWorkspaceHost['projectsService'];
        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);
        const workspaceUi = ui as MobileProjectsStickyComposerWorkspaceUi & {
            appendComposerWorkspaceBranchRow: (
                project: MobileProjectEntry,
                list: HTMLElement,
                branch: string,
                current: string | undefined,
            ) => void;
        };
        const list = document.createElement('div');
        list.className = 'theia-mobile-sticky-composer-sheet-list';
        workspaceUi.appendComposerWorkspaceBranchRow(current, list, 'main', 'main');
        workspaceUi.appendComposerWorkspaceBranchRow(current, list, 'feature/old', 'main');
        document.body.append(list);

        await ui.deleteComposerWorkspaceBranch(current, 'feature/old', list, 'main');

        const branches = [...list.querySelectorAll<HTMLElement>(COMPOSER_BRANCH_SHEET_ROW_SELECTOR)]
            .map(row => row.dataset.branchName);
        expect(branches).to.deep.equal(['main', 'feature/old']);
    });

    it('shows empty state when the last deletable branch is removed optimistically', async () => {
        const current = project('repo', 'Repo', true);
        globalThis.fetch = (input, init) => {
            const url = String(input);
            if (url.includes(`${QAAP_GIT_REVIEW_API_PATH}/delete-branch`) && init?.method === 'POST') {
                return Promise.resolve(new Response(JSON.stringify({ ok: true, branch: 'feature/only' }), { status: 200 }));
            }
            return Promise.reject(new Error(`unexpected fetch: ${url}`));
        };
        const host = createHost([current]);
        host.preparedCwdByProjectId.set(current.id, '/tmp/repo');
        host.projectsService = {
            getProjectCwd: () => '/tmp/repo',
            getCurrentWorkspaceBranch: () => 'main',
            prepareProjectCwd: async () => undefined,
            createGithubProject: async () => [current],
        } as unknown as MobileProjectsStickyComposerWorkspaceHost['projectsService'];
        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);
        const workspaceUi = ui as MobileProjectsStickyComposerWorkspaceUi & {
            appendComposerWorkspaceBranchRow: (
                project: MobileProjectEntry,
                list: HTMLElement,
                branch: string,
                current: string | undefined,
            ) => void;
        };
        const list = document.createElement('div');
        list.className = 'theia-mobile-sticky-composer-sheet-list';
        workspaceUi.appendComposerWorkspaceBranchRow(current, list, 'feature/only', 'main');
        document.body.append(list);

        await ui.deleteComposerWorkspaceBranch(current, 'feature/only', list, 'main');

        expect(list.querySelectorAll(COMPOSER_BRANCH_SHEET_ROW_SELECTOR).length).to.equal(0);
        expect(list.querySelector('.theia-mobile-sticky-composer-sheet-loading')?.textContent)
            .to.contain('No local branches found');
    });

    it('filters a deleted branch out of subsequent sheet loads in the same tab', async () => {
        const current = project('repo', 'Repo', true);
        globalThis.fetch = (input, init) => {
            const url = String(input);
            if (url.includes('/branches') && (!init?.method || init.method === 'GET')) {
                return Promise.resolve(new Response(JSON.stringify({
                    root: '/tmp/repo',
                    current: 'main',
                    branches: ['main', 'feature/stale'],
                }), { status: 200 }));
            }
            if (url.includes('/delete-branch') && init?.method === 'POST') {
                return Promise.resolve(new Response(JSON.stringify({ ok: true, branch: 'feature/stale' }), { status: 200 }));
            }
            return Promise.reject(new Error(`unexpected fetch: ${url}`));
        };
        const host = createHost([current]);
        host.preparedCwdByProjectId.set(current.id, '/tmp/repo');
        host.projectsService = {
            getProjectCwd: () => '/tmp/repo',
            getCurrentWorkspaceBranch: () => 'main',
            prepareProjectCwd: async () => undefined,
            createGithubProject: async () => [current],
        } as unknown as MobileProjectsStickyComposerWorkspaceHost['projectsService'];
        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);
        const workspaceUi = ui as MobileProjectsStickyComposerWorkspaceUi & {
            appendComposerWorkspaceBranchRow: (
                project: MobileProjectEntry,
                list: HTMLElement,
                branch: string,
                current: string | undefined,
            ) => void;
        };
        const list = document.createElement('div');
        list.className = 'theia-mobile-sticky-composer-sheet-list';
        workspaceUi.appendComposerWorkspaceBranchRow(current, list, 'main', 'main');
        workspaceUi.appendComposerWorkspaceBranchRow(current, list, 'feature/stale', 'main');
        document.body.append(list);

        await ui.deleteComposerWorkspaceBranch(current, 'feature/stale', list, 'main');
        await ui.loadComposerWorkspaceBranchSheet(current, list);

        const branches = [...list.querySelectorAll<HTMLElement>(COMPOSER_BRANCH_SHEET_ROW_SELECTOR)]
            .map(row => row.dataset.branchName);
        expect(branches).to.deep.equal(['main']);
    });

    it('shows the current branch uncommitted change count from the git changes response', async () => {
        const current = project('repo', 'Repo', true);
        globalThis.fetch = input => {
            const url = String(input);
            if (url.includes('/branches')) {
                return Promise.resolve(new Response(JSON.stringify({
                    root: '/tmp/repo',
                    current: 'feature/work',
                    branches: ['main', 'feature/work'],
                }), { status: 200 }));
            }
            if (url.includes('/changes')) {
                return Promise.resolve(new Response(JSON.stringify({
                    root: '/tmp/repo',
                    branch: 'feature/work',
                    files: [
                        { path: 'src/a.ts', status: 'M', adds: 1, dels: 0, staged: false },
                        { path: 'README.md', status: 'M', adds: 0, dels: 1, staged: true },
                    ],
                }), { status: 200 }));
            }
            return Promise.reject(new Error(`unexpected fetch: ${url}`));
        };
        const host = createHost([current]);
        host.preparedCwdByProjectId.set(current.id, '/tmp/repo');
        host.projectsService = {
            getProjectCwd: () => '/tmp/repo',
            getCurrentWorkspaceBranch: () => 'main',
            prepareProjectCwd: async () => undefined,
            createGithubProject: async () => [current],
        } as unknown as MobileProjectsStickyComposerWorkspaceHost['projectsService'];
        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);
        const list = document.createElement('div');
        list.className = 'theia-mobile-sticky-composer-sheet-list';
        document.body.append(list);
        host.stickyComposerWorkspaceSheet = list;

        await ui.loadComposerWorkspaceBranchSheet(current, list);
        await new Promise<void>(resolve => setTimeout(resolve, 0));

        const currentRow = list.querySelector<HTMLElement>(`${COMPOSER_BRANCH_SHEET_ROW_SELECTOR}[data-branch-name="feature/work"]`);
        expect(currentRow?.querySelector('.theia-mobile-sticky-composer-sheet-branch-changes')?.textContent).to.equal('2');
        expect(list.querySelector(`${COMPOSER_BRANCH_SHEET_ROW_SELECTOR}[data-branch-name="main"] .theia-mobile-sticky-composer-sheet-branch-changes`))
            .to.equal(null);
    });

    it('restores a branch row and shows a snackbar when cwd is unavailable', async () => {
        const current = project('repo', 'Repo', true);
        let fetchCalled = false;
        globalThis.fetch = () => {
            fetchCalled = true;
            return Promise.reject(new Error('fetch should not run'));
        };
        const host = createHost([current]);
        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);
        const workspaceUi = ui as MobileProjectsStickyComposerWorkspaceUi & {
            appendComposerWorkspaceBranchRow: (
                project: MobileProjectEntry,
                list: HTMLElement,
                branch: string,
                current: string | undefined,
            ) => void;
        };
        const list = document.createElement('div');
        list.className = 'theia-mobile-sticky-composer-sheet-list';
        workspaceUi.appendComposerWorkspaceBranchRow(current, list, 'main', 'main');
        workspaceUi.appendComposerWorkspaceBranchRow(current, list, 'feature/old', 'main');
        document.body.append(list);
        const snackbar = document.createElement('div');
        snackbar.className = 'theia-mobile-snackbar-host';
        document.body.append(snackbar);

        await ui.deleteComposerWorkspaceBranch(current, 'feature/old', list, 'main');

        expect(fetchCalled).to.equal(false);
        const branches = [...list.querySelectorAll<HTMLElement>(COMPOSER_BRANCH_SHEET_ROW_SELECTOR)]
            .map(row => row.dataset.branchName);
        expect(branches).to.deep.equal(['main', 'feature/old']);
        expect(document.body.textContent).to.contain('Could not delete branch');
    });

    it('shows a human message when branches API rejects an invalid root', async () => {
        const current = project('repo', 'Repo', true);
        globalThis.fetch = input => {
            const url = String(input);
            if (url.includes('/branches')) {
                return Promise.resolve(new Response(
                    JSON.stringify({ error: 'Missing or invalid "root" query parameter.' }),
                    { status: 400 },
                ));
            }
            return Promise.reject(new Error(`unexpected fetch: ${url}`));
        };
        const host = createHost([current]);
        host.preparedCwdByProjectId.set(current.id, '/tmp/missing-repo');
        host.projectsService = {
            getProjectCwd: () => '/tmp/missing-repo',
            getCurrentWorkspaceBranch: () => 'main',
            prepareProjectCwd: async () => undefined,
            createGithubProject: async () => [current],
        } as unknown as MobileProjectsStickyComposerWorkspaceHost['projectsService'];
        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);
        const list = document.createElement('div');
        list.className = 'theia-mobile-sticky-composer-sheet-list';
        document.body.append(list);
        host.stickyComposerWorkspaceSheet = list;

        await ui.loadComposerWorkspaceBranchSheet(current, list);

        expect(list.textContent).to.contain('Open this project in the workspace to switch branches');
        expect(list.textContent).to.not.contain('Missing or invalid');
        expect(host.preparedCwdByProjectId.has(current.id)).to.equal(false);
    });

    it('tries prepareProjectCwd before giving up when no cwd is cached', async () => {
        const current = project('repo', 'Repo', true);
        let prepared = false;
        globalThis.fetch = () => Promise.reject(new Error('fetch should not run'));
        const host = createHost([current]);
        host.projectsService = {
            getProjectCwd: () => undefined,
            getCurrentWorkspaceBranch: () => 'main',
            prepareProjectCwd: async () => {
                prepared = true;
                return undefined;
            },
            createGithubProject: async () => [current],
        } as unknown as MobileProjectsStickyComposerWorkspaceHost['projectsService'];
        const ui = new MobileProjectsStickyComposerWorkspaceUi(host);
        const list = document.createElement('div');
        document.body.append(list);
        host.stickyComposerWorkspaceSheet = list;

        await ui.loadComposerWorkspaceBranchSheet(current, list);

        expect(prepared).to.equal(true);
        expect(list.textContent).to.contain('Open this project in the workspace to switch branches');
    });
});
