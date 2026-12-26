// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { QAAP_WORK_HUB_PERF_PROBE_SESSION_KEY } from '@theia/qaap-shared-core/lib/common/qaap-work-hub-perf-probe';
import { QAAP_PROBE_WORKSPACE_PROJECT_ID } from '@theia/qaap-shared-core/lib/browser/qaap-work-hub-perf-probe-host';
import type { MobileProjectsPanelContext } from './mobile-projects-panel-context';
import {
    QAAP_MOBILE_IDE_HEADER_VIEW_ACTIVATE,
    QAAP_MOBILE_OPEN_DESKTOP_IDE_COMMAND,
} from './qaap-workbench-account-menu';

disableImportJSDOM();

type OpenDesktopIde = typeof import('./mobile-projects-panel-render').openDesktopIdeFromAgentsHubExtracted;

interface OpenIdeHarness {
    readonly ctx: MobileProjectsPanelContext;
    readonly executed: Array<{ readonly id: string; readonly args: unknown[] }>;
    readonly hidden: () => number;
}

function harness(registered: readonly string[]): OpenIdeHarness {
    const executed: Array<{ id: string; args: unknown[] }> = [];
    let hideCount = 0;
    const ctx = {
        commands: {
            getCommand: (id: string) => registered.includes(id) ? { id } : undefined,
            isEnabled: (id: string) => registered.includes(id),
            executeCommand: async (id: string, ...args: unknown[]) => {
                executed.push({ id, args });
                return undefined;
            },
        },
        hide: () => {
            hideCount++;
        },
    } as unknown as MobileProjectsPanelContext;
    return { ctx, executed, hidden: () => hideCount };
}

describe('openDesktopIdeFromAgentsHubExtracted', () => {

    let disableJSDOM: (() => void) | undefined;
    let openDesktopIde: OpenDesktopIde;

    before(function (): void {
        // Loading the render module's import graph cold can exceed mocha's 2s default.
        this.timeout(30_000);
        // The render module pulls in Lumino, which touches `document` at load time.
        disableJSDOM = enableJSDOM();
        openDesktopIde = (require('./mobile-projects-panel-render') as typeof import('./mobile-projects-panel-render'))
            .openDesktopIdeFromAgentsHubExtracted;
    });

    after(() => {
        disableJSDOM?.();
    });

    it('switches the IDE header view to the editor when that command is available', async () => {
        const { ctx, executed, hidden } = harness([QAAP_MOBILE_IDE_HEADER_VIEW_ACTIVATE, QAAP_MOBILE_OPEN_DESKTOP_IDE_COMMAND]);
        await openDesktopIde(ctx);
        expect(executed).to.deep.equal([{ id: QAAP_MOBILE_IDE_HEADER_VIEW_ACTIVATE, args: ['editor'] }]);
        expect(hidden()).to.equal(1);
    });

    it('falls back to the open-desktop-IDE command', async () => {
        const { ctx, executed, hidden } = harness([QAAP_MOBILE_OPEN_DESKTOP_IDE_COMMAND]);
        await openDesktopIde(ctx);
        expect(executed).to.deep.equal([{ id: QAAP_MOBILE_OPEN_DESKTOP_IDE_COMMAND, args: [] }]);
        expect(hidden()).to.equal(1);
    });
});

describe('maybeInstallWorkHubPerfProbeExtracted', () => {

    const WORKSPACE_CWD = '/tmp/probe-workspace';
    let disableJSDOM: (() => void) | undefined;
    let installProbe: typeof import('./mobile-projects-panel-render').maybeInstallWorkHubPerfProbeExtracted;

    before(function (): void {
        this.timeout(30_000);
        disableJSDOM = enableJSDOM();
        installProbe = (require('./mobile-projects-panel-render') as typeof import('./mobile-projects-panel-render'))
            .maybeInstallWorkHubPerfProbeExtracted;
    });

    beforeEach(() => {
        window.sessionStorage.setItem(QAAP_WORK_HUB_PERF_PROBE_SESSION_KEY, '1');
        delete window.__qaapWorkHubPerfProbe;
    });

    after(() => {
        window.sessionStorage.removeItem(QAAP_WORK_HUB_PERF_PROBE_SESSION_KEY);
        delete window.__qaapWorkHubPerfProbe;
        disableJSDOM?.();
    });

    it('patches the team rows although the project load ended between the seed and the tick', () => {
        const ticked: string[] = [];
        const projectsAtPatch: string[][] = [];
        const scroll = document.createElement('div');
        const teamRoot = document.createElement('div');
        teamRoot.className = 'theia-mobile-hub-team-root theia-mod-embedded-in-tasks';
        scroll.append(teamRoot);
        const panel = {
            scroll,
            projects: [] as Array<{ id: string }>,
            preparedCwdByProjectId: new Map<string, string>(),
            projectsService: {
                getCurrentWorkspaceCwd: () => WORKSPACE_CWD,
                getCurrentWorkspaceName: () => 'probe-workspace',
                getProjectCwd: () => undefined,
            },
            conversations: {
                start: () => undefined,
                perfProbeSeedSummaries: () => undefined,
                perfProbeTickStreamingSummaries: (cwd: string) => { ticked.push(cwd); },
            },
            hubIncrementalUi: {
                tryPatchTeamSection: () => {
                    projectsAtPatch.push(panel.projects.map(project => project.id));
                    return true;
                },
            },
            renderList: () => undefined,
        };
        installProbe(panel as unknown as MobileProjectsPanelContext);

        window.__qaapWorkHubPerfProbe?.seedMultiAgentProbeConversations();
        panel.projects = [];
        window.__qaapWorkHubPerfProbe?.tickProbeStreamingConversations();

        expect(ticked).to.deep.equal([WORKSPACE_CWD]);
        expect(projectsAtPatch).to.deep.equal([[QAAP_PROBE_WORKSPACE_PROJECT_ID]]);
    });
});
