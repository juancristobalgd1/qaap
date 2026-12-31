// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { Emitter } from '@theia/core/lib/common/event';
import { setQaapPluginsMarketplaceEntry } from '@theia/qaap-composer/lib/common/qaap-plugins-marketplace-entry';
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
import {
    MobileWorkHubSessionsSidebar,
    type MobileWorkHubSettingsSidebarOptions,
    QAAP_DESKTOP_SESSIONS_SIDEBAR_MEDIA_QUERY,
    QAAP_MOBILE_SESSIONS_SIDEBAR_BODY_CLASS,
    QAAP_SESSIONS_SIDEBAR_DISMISS_HINT_KEY,
    hasSeenSessionsSidebarDismissHint,
    markSessionsSidebarDismissHintSeen,
    isDesktopSessionsSidebarLayout,
    shouldKeepSessionsSidebarOpenAfterNavigation,
} from './mobile-work-hub-sessions-sidebar';
import { ensureWorkHubSessionsSidebarExtracted } from './mobile-projects-sessions-sidebar-ui-render';
import { MobileProjectsPullRequestsSidebarUi } from './mobile-projects-pull-requests-sidebar-ui';
import type { MobileProjectsSessionsSidebarUiContext } from './mobile-projects-sessions-sidebar-ui-context';

disableImportJSDOM();

describe('mobile-work-hub-sessions-sidebar', () => {
    let disableJSDOM: (() => void) | undefined;
    let jsdomWindow: Window | undefined;
    const storage = new Map<string, string>();

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    beforeEach(() => {
        storage.clear();
        jsdomWindow = window;
        (global as { window?: Window }).window = {
            localStorage: {
                getItem: (key: string) => storage.get(key) ?? null,
                setItem: (key: string, value: string) => { storage.set(key, value); },
                removeItem: (key: string) => { storage.delete(key); },
                clear: () => { storage.clear(); },
                key: () => null,
                length: 0,
            },
            requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0) as unknown as number,
            cancelAnimationFrame: (id: number) => {
                clearTimeout(id);
            },
        } as unknown as Window;
        document.body.innerHTML = '';
        FrontendApplicationConfigProvider.set({ applicationName: 'Qaap' });
    });

    afterEach(() => {
        (global as { window?: Window }).window = jsdomWindow;
        jsdomWindow = undefined;
    });

    it('shows dismiss hint only until marked seen', () => {
        expect(hasSeenSessionsSidebarDismissHint()).to.equal(false);
        markSessionsSidebarDismissHintSeen();
        expect(storage.get(QAAP_SESSIONS_SIDEBAR_DISMISS_HINT_KEY)).to.equal('1');
        expect(hasSeenSessionsSidebarDismissHint()).to.equal(true);
    });

    it('keeps a wide coarse-pointer viewport in the mobile sheet layout', () => {
        const currentWindow = (global as { window?: Window }).window;
        (global as { window?: Window }).window = {
            ...currentWindow,
            matchMedia: (query: string) => ({
                matches: query === '(min-width: 768px)' ? true : false,
                media: query,
                onchange: null,
                addListener: () => undefined,
                removeListener: () => undefined,
                addEventListener: () => undefined,
                removeEventListener: () => undefined,
                dispatchEvent: () => false,
            }),
        } as unknown as Window;

        expect(QAAP_DESKTOP_SESSIONS_SIDEBAR_MEDIA_QUERY).to.equal('(min-width: 768px) and (pointer: fine)');
        expect(isDesktopSessionsSidebarLayout()).to.equal(false);
    });

    it('uses the persistent sidebar only for a wide precise-pointer viewport', () => {
        const currentWindow = (global as { window?: Window }).window;
        (global as { window?: Window }).window = {
            ...currentWindow,
            matchMedia: (query: string) => ({
                matches: query === QAAP_DESKTOP_SESSIONS_SIDEBAR_MEDIA_QUERY,
                media: query,
                onchange: null,
                addListener: () => undefined,
                removeListener: () => undefined,
                addEventListener: () => undefined,
                removeEventListener: () => undefined,
                dispatchEvent: () => false,
            }),
        } as unknown as Window;

        expect(isDesktopSessionsSidebarLayout()).to.equal(true);
    });

    it('keeps the appearance mode switch out of the sidebar footer', () => {
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        expect(sidebar.node.querySelector('.theia-qaap-appearance-mode-switch')).to.equal(null);
        expect(sidebar.node.querySelector('.theia-mobile-work-hub-sessions-sidebar-foot .theia-workbench-account-btn')).to.not.equal(null);
    });

    it('lists Automations right under New task only when the host offers it, and marks it while open', () => {
        const plain = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        expect(plain.node.querySelector('.theia-mod-automations')).to.equal(null);

        let opened = 0;
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            onNewChat: () => undefined,
            onClose: () => undefined,
            onAutomations: () => { opened++; },
        });
        document.body.append(sidebar.node);
        const labels = Array.from(sidebar.node.querySelectorAll('.theia-mobile-work-hub-sessions-sidebar-nav-item')).map(item => item.textContent);
        expect(labels).to.deep.equal(['New task', 'Automations']);
        const entry = sidebar.node.querySelector<HTMLButtonElement>('.theia-mod-automations')!;
        expect(entry.querySelector('.qaap-automations-nav-icon svg')).to.not.equal(null);
        entry.click();
        expect(opened).to.equal(1);
        sidebar.setAutomationsActive(true);
        expect(entry.classList.contains('theia-mod-active')).to.equal(true);
        expect(entry.getAttribute('aria-current')).to.equal('page');
        sidebar.setAutomationsActive(false);
        expect(entry.classList.contains('theia-mod-active')).to.equal(false);
        expect(entry.hasAttribute('aria-current')).to.equal(false);
        sidebar.node.remove();
    });

    it('lists Plugins under Automations only while the plugin API is on, and opens its page', () => {
        let enabled = false;
        setQaapPluginsMarketplaceEntry({ isEnabled: () => enabled, open: () => undefined });
        try {
            let opened = 0;
            const sidebar = new MobileWorkHubSessionsSidebar({
                renderSessionList: () => undefined,
                onNewChat: () => undefined,
                onClose: () => undefined,
                onAutomations: () => undefined,
                onPlugins: () => { opened++; },
            });
            document.body.append(sidebar.node);
            const labels = Array.from(sidebar.node.querySelectorAll('.theia-mobile-work-hub-sessions-sidebar-nav-item')).map(item => item.textContent);
            expect(labels).to.deep.equal(['New task', 'Automations', 'Plugins']);
            const entry = sidebar.node.querySelector<HTMLButtonElement>('.theia-mod-plugins')!;
            expect(entry.hidden).to.equal(true);
            expect(entry.querySelector('.codicon-extensions')).to.not.equal(null);

            enabled = true;
            MobileWorkHubSessionsSidebar.setPluginsAvailableIn(document, true);
            expect(entry.hidden).to.equal(false);
            entry.click();
            expect(opened).to.equal(1);

            MobileWorkHubSessionsSidebar.setPluginsActiveIn(document, true);
            expect(entry.classList.contains('theia-mod-active')).to.equal(true);
            expect(entry.getAttribute('aria-current')).to.equal('page');
            MobileWorkHubSessionsSidebar.setPluginsActiveIn(document, false);
            expect(entry.hasAttribute('aria-current')).to.equal(false);

            MobileWorkHubSessionsSidebar.setPluginsAvailableIn(document, false);
            expect(entry.hidden).to.equal(true);
            sidebar.node.remove();
        } finally {
            setQaapPluginsMarketplaceEntry(undefined);
        }
    });

    it('places the Issues and Pull requests icon buttons in the footer immediately left of Usage and toggles footer Back to app while Issues is active', () => {
        let issuesOpened = 0;
        let issuesClosed = 0;
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            renderPullRequestList: host => { host.textContent = 'Pull requests'; },
            onNewChat: () => undefined,
            onClose: () => undefined,
            onIssues: () => { issuesOpened++; },
            onIssuesBack: () => { issuesClosed++; },
        });
        document.body.append(sidebar.node);

        const footer = sidebar.node.querySelector('.theia-mobile-work-hub-sessions-sidebar-foot') as HTMLElement;
        const footBack = footer.querySelector('.theia-mobile-work-hub-sessions-sidebar-foot-back') as HTMLButtonElement;
        const children = Array.from(footer.children).map(child => child.className);
        const issuesIndex = children.findIndex(name => name.includes('theia-mobile-work-hub-sessions-sidebar-issues-button'));
        const prIndex = children.findIndex(name => name.includes('theia-mobile-work-hub-sessions-sidebar-pull-requests-button'));
        const usageIndex = children.findIndex(name => name.includes('theia-mobile-work-hub-sessions-sidebar-usage-button'));
        expect(issuesIndex).to.be.greaterThan(-1);
        expect(issuesIndex).to.equal(prIndex - 1);
        expect(prIndex).to.equal(usageIndex - 1);

        const issuesButton = footer.querySelector('.theia-mobile-work-hub-sessions-sidebar-issues-button') as HTMLButtonElement;
        expect(issuesButton.textContent).to.equal('');
        expect(issuesButton.classList.contains('codicon-issues')).to.equal(true);
        expect(issuesButton.getAttribute('aria-label')).to.equal('Issues');
        issuesButton.click();
        expect(issuesOpened).to.equal(1);

        sidebar.setIssuesActive(true);
        expect(sidebar.node.classList.contains('theia-mod-issues')).to.equal(true);
        expect(issuesButton.classList.contains('theia-mod-active')).to.equal(true);
        expect(issuesButton.getAttribute('aria-current')).to.equal('page');
        expect(footBack.hidden).to.equal(false);
        footBack.click();
        expect(issuesClosed).to.equal(1);

        sidebar.setIssuesActive(false);
        expect(sidebar.node.classList.contains('theia-mod-issues')).to.equal(false);
        expect(issuesButton.classList.contains('theia-mod-active')).to.equal(false);
        expect(issuesButton.hasAttribute('aria-current')).to.equal(false);
        expect(footBack.hidden).to.equal(true);

        const prButton = footer.querySelector('.theia-mobile-work-hub-sessions-sidebar-pull-requests-button') as HTMLButtonElement;
        expect(prButton.textContent).to.equal('');
        expect(prButton.classList.contains('codicon-git-pull-request')).to.equal(true);
        expect(prButton.getAttribute('aria-label')).to.equal('Pull requests');
        prButton.click();
        expect(sidebar.isPullRequestsModeActive()).to.equal(true);
        sidebar.node.remove();
    });

    describe('backend update chip', () => {
        const originalFetch = (global as { fetch?: unknown }).fetch;

        afterEach(() => {
            (global as { fetch?: unknown }).fetch = originalFetch;
        });

        function renderWithRuntimeStatus(update: object): Promise<void> {
            (global as { fetch?: unknown }).fetch = async (input: string) => ({
                ok: true,
                json: async () => (String(input).includes('runtime/status') ? { runtime: {}, update } : { build: 'abc1234' }),
            });
            return Promise.resolve();
        }

        async function openSidebarWithUpdate(update: object): Promise<{ sidebar: MobileWorkHubSessionsSidebar; chip: HTMLButtonElement | null }> {
            await renderWithRuntimeStatus(update);
            const sidebar = new MobileWorkHubSessionsSidebar({
                renderSessionList: () => undefined,
                onNewChat: () => undefined,
                onClose: () => undefined,
            });
            document.body.append(sidebar.node);
            await (sidebar as unknown as { loadBackendUpdateStatus(): Promise<void> }).loadBackendUpdateStatus();
            return { sidebar, chip: sidebar.node.querySelector<HTMLButtonElement>('.theia-mobile-work-hub-sessions-sidebar-update') };
        }

        /** Replaces the update service with a double that records the turns it was asked about. */
        function stubUpdateService(sidebar: MobileWorkHubSessionsSidebar, behaviour: {
            update?: object;
            outcome?: (runningTasks: number) => Promise<string>;
            /** The user declined the interruption: the service never reports that the request started. */
            declined?: boolean;
        }): { asked: number[]; readCount(): number } {
            const emitter = new Emitter<void>();
            const asked: number[] = [];
            let reads = 0;
            (sidebar as unknown as { tenantUpdate: unknown }).tenantUpdate = {
                onDidStartApplying: emitter.event,
                readBackendUpdate: async () => {
                    reads += 1;
                    return behaviour.update;
                },
                updateNow: async (runningTasks: number) => {
                    asked.push(runningTasks);
                    if (!behaviour.declined) {
                        emitter.fire();
                    }
                    return behaviour.outcome ? behaviour.outcome(runningTasks) : 'applied';
                },
            };
            return { asked, readCount: () => reads };
        }

        it('shows a button outside the account button, with the reason and the builds in its tooltip', async () => {
            const { sidebar, chip } = await openSidebarWithUpdate({
                backendBuild: 'old5678',
                controlPlaneBuild: 'abc1234',
                updatePending: true,
                reason: 'agent-turns-running',
                runningTasks: 0,
            });
            expect(chip).to.not.equal(null);
            expect(chip?.tagName).to.equal('BUTTON');
            expect(chip?.textContent).to.equal('');
            expect(chip?.querySelector('.theia-mobile-work-hub-sessions-sidebar-update-icon.codicon-sync')).to.not.equal(null);
            expect(chip?.querySelector<HTMLElement>('.theia-mobile-work-hub-sessions-sidebar-update-badge.codicon-check')?.hidden).to.equal(false);
            expect(chip?.getAttribute('aria-label')).to.equal('Update Qaap now');
            expect(chip?.hidden).to.equal(false);
            expect(chip?.title).to.contain('Update ready — applies when your running tasks finish');
            expect(chip?.title).to.contain('Running build old5678; new build abc1234');
            expect(sidebar.node.querySelector('.theia-workbench-account-btn')?.contains(chip ?? null)).to.equal(false);
        });

        it('explains the next-session timing when no turn blocks the update', async () => {
            const { chip } = await openSidebarWithUpdate({ backendBuild: 'old5678', controlPlaneBuild: 'abc1234', updatePending: true, runningTasks: 0 });
            expect(chip?.title).to.contain('Update ready — applies on your next session');
        });

        it('shows no chip when the backend already runs the deployed build', async () => {
            const { chip } = await openSidebarWithUpdate({ backendBuild: 'abc1234', controlPlaneBuild: 'abc1234', updatePending: false, runningTasks: 0 });
            expect(chip?.hidden).to.not.equal(false);
        });

        it('applies the update on click, passing the running turns the status reported', async () => {
            const update = { backendBuild: 'old5678', controlPlaneBuild: 'abc1234', updatePending: true, runningTasks: 2 };
            const { sidebar, chip } = await openSidebarWithUpdate(update);
            const stub = stubUpdateService(sidebar, { update, outcome: async () => 'applied' });
            await (sidebar as unknown as { loadBackendUpdateStatus(): Promise<void> }).loadBackendUpdateStatus();
            chip?.click();
            await flushAsync();
            expect(stub.asked).to.deep.equal([2]);
        });

        it('shows "Updating…" disabled while the update is sent, and keeps it until the page reloads', async () => {
            const update = { backendBuild: 'old5678', controlPlaneBuild: 'abc1234', updatePending: true, runningTasks: 0 };
            const { sidebar, chip } = await openSidebarWithUpdate(update);
            let finish: (outcome: string) => void = () => undefined;
            stubUpdateService(sidebar, { update, outcome: () => new Promise<string>(resolve => { finish = resolve; }) });
            await (sidebar as unknown as { loadBackendUpdateStatus(): Promise<void> }).loadBackendUpdateStatus();
            chip?.click();
            await flushAsync();
            expect(chip?.getAttribute('aria-label')).to.equal('Updating Qaap');
            expect(chip?.disabled).to.equal(true);
            expect(chip?.getAttribute('aria-busy')).to.equal('true');
            expect(chip?.querySelector('.theia-mobile-work-hub-sessions-sidebar-update-icon.theia-mod-spin')).to.not.equal(null);
            finish('applied');
            await flushAsync();
            expect(chip?.getAttribute('aria-label')).to.equal('Updating Qaap');
            expect(chip?.disabled).to.equal(true);
        });

        it('restores the chip and says so when the update fails', async () => {
            const update = { backendBuild: 'old5678', controlPlaneBuild: 'abc1234', updatePending: true, runningTasks: 0 };
            const { sidebar, chip } = await openSidebarWithUpdate(update);
            stubUpdateService(sidebar, { update, outcome: async () => 'failed' });
            await (sidebar as unknown as { loadBackendUpdateStatus(): Promise<void> }).loadBackendUpdateStatus();
            chip?.click();
            await flushAsync();
            expect(chip?.getAttribute('aria-label')).to.equal('Update Qaap now');
            expect(chip?.disabled).to.equal(false);
            expect(chip?.getAttribute('aria-busy')).to.equal('false');
            expect(chip?.querySelector('.theia-mod-spin')).to.equal(null);
            expect(document.body.textContent).to.contain('Could not update Qaap. Check your connection and try again.');
        });

        it('leaves the chip as it was when the user declines the interruption', async () => {
            const update = { backendBuild: 'old5678', controlPlaneBuild: 'abc1234', updatePending: true, runningTasks: 1 };
            const { sidebar, chip } = await openSidebarWithUpdate(update);
            stubUpdateService(sidebar, { update, outcome: async () => 'cancelled', declined: true });
            await (sidebar as unknown as { loadBackendUpdateStatus(): Promise<void> }).loadBackendUpdateStatus();
            chip?.click();
            await flushAsync();
            expect(chip?.getAttribute('aria-label')).to.equal('Update Qaap now');
            expect(chip?.disabled).to.equal(false);
        });

        it('re-reads the status when the control plane had nothing to apply', async () => {
            const update = { backendBuild: 'old5678', controlPlaneBuild: 'abc1234', updatePending: true, runningTasks: 0 };
            const { sidebar, chip } = await openSidebarWithUpdate(update);
            const stub = stubUpdateService(sidebar, { update, outcome: async () => 'nothing' });
            chip?.click();
            await flushAsync();
            expect(stub.readCount()).to.equal(1);
            expect(chip?.getAttribute('aria-label')).to.equal('Update Qaap now');
        });

        it('dev preview: shows a fake update from localStorage and never applies it', async () => {
            const globals = global as { localStorage?: unknown };
            const originalStorage = globals.localStorage;
            globals.localStorage = { getItem: (key: string) => (key === 'qaap.devPreviewBackendUpdate' ? '1' : undefined) };
            try {
                const { sidebar, chip } = await openSidebarWithUpdate({ updatePending: false, runningTasks: 0 });
                expect(chip?.hidden).to.equal(false);
                expect(chip?.title).to.contain('abc1234');
                const stub = stubUpdateService(sidebar, { update: { updatePending: false, runningTasks: 0 } });
                const originalInfo = console.info;
                console.info = () => undefined;
                try {
                    chip?.click();
                    await flushAsync();
                } finally {
                    console.info = originalInfo;
                }
                expect(stub.asked).to.deep.equal([]);
                expect(chip?.disabled).to.equal(false);
            } finally {
                globals.localStorage = originalStorage;
            }
        });
    });

    it('keeps the deployed build out of the footer and exposes it in the account tooltip', () => {
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        (sidebar as unknown as { deployedBuildSha: string | undefined }).deployedBuildSha = 'b72a749af00e';
        sidebar.updateAccountAvatar();
        expect(sidebar.node.querySelector('.theia-mobile-work-hub-sessions-sidebar-build')).to.equal(null);
        expect(sidebar.node.textContent).to.not.contain('b72a749af00e');
        const label = sidebar.node.querySelector<HTMLElement>('.theia-mobile-work-hub-sessions-sidebar-account-label');
        expect(label?.title).to.contain('b72a749af00e');
    });

    it('restores the normal sidebar controls when Settings is hidden', () => {
        const currentWindow = (global as { window?: Window }).window;
        (global as { window?: Window }).window = {
            ...currentWindow,
            setTimeout: (callback: (...args: unknown[]) => void, delayMs?: number) =>
                setTimeout(callback, delayMs ?? 0) as unknown as number,
            clearTimeout: (id: number) => clearTimeout(id),
        } as unknown as Window;
        const options: MobileWorkHubSettingsSidebarOptions = {
            sections: [{ id: 'general', label: 'General', icon: 'settings-gear' }],
            activeSectionId: () => 'general',
            onBack: () => undefined,
            onClose: () => undefined,
            onSectionSelected: () => undefined,
            onSearch: () => undefined,
        };
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);

        sidebar.showSettings(options);
        expect((sidebar.node.querySelector('.theia-mobile-work-hub-sessions-sidebar-settings') as HTMLElement).hidden).to.equal(false);

        sidebar.showSessions();

        const settingsHost = sidebar.node.querySelector('.theia-mobile-work-hub-sessions-sidebar-settings') as HTMLElement;
        expect(settingsHost.hidden).to.equal(true);
        expect((sidebar.node.querySelector('.theia-mobile-work-hub-sessions-sidebar-nav') as HTMLElement).hidden).to.equal(false);
        sidebar.hide();
    });

    it('moves the Settings selection when the owner selects another section', () => {
        const currentWindow = (global as { window?: Window }).window;
        (global as { window?: Window }).window = {
            ...currentWindow,
            setTimeout: (callback: (...args: unknown[]) => void, delayMs?: number) =>
                setTimeout(callback, delayMs ?? 0) as unknown as number,
            clearTimeout: (id: number) => clearTimeout(id),
        } as unknown as Window;
        let active = 'general';
        const options: MobileWorkHubSettingsSidebarOptions = {
            sections: [
                { id: 'general', label: 'General', icon: 'settings-gear' },
                { id: 'harness', label: 'Harness', icon: 'tools' },
            ],
            activeSectionId: () => active,
            onBack: () => undefined,
            onClose: () => undefined,
            onSectionSelected: sectionId => {
                active = sectionId;
                sidebar.refreshSettingsNavigation();
            },
            onSearch: () => undefined,
        };
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        sidebar.showSettings(options);

        const item = (id: string): HTMLElement => sidebar.node.querySelector(`[data-qaap-settings-section="${id}"]`) as HTMLElement;
        const harness = item('harness');
        harness.click();

        expect(item('harness')).to.equal(harness, 'items are updated in place');
        expect(harness.classList.contains('theia-mod-selected')).to.equal(true);
        expect(harness.getAttribute('aria-current')).to.equal('page');
        expect(item('general').classList.contains('theia-mod-selected')).to.equal(false);
        expect(item('general').getAttribute('aria-current')).to.equal('false');
        sidebar.hide();
    });

    it('draws a Settings section that appears after the menu rendered (a late probe)', () => {
        const currentWindow = (global as { window?: Window }).window;
        (global as { window?: Window }).window = {
            ...currentWindow,
            setTimeout: (callback: (...args: unknown[]) => void, delayMs?: number) =>
                setTimeout(callback, delayMs ?? 0) as unknown as number,
            clearTimeout: (id: number) => clearTimeout(id),
        } as unknown as Window;
        const sections = [{ id: 'general', label: 'General', icon: 'settings-gear' }];
        const options: MobileWorkHubSettingsSidebarOptions = {
            get sections() { return sections; },
            activeSectionId: () => 'general',
            onBack: () => undefined,
            onClose: () => undefined,
            onSectionSelected: () => undefined,
            onSearch: () => undefined,
        };
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        sidebar.showSettings(options);
        expect(sidebar.node.querySelector('[data-qaap-settings-section="cloud-devices"]')).to.equal(null);

        sections.push({ id: 'cloud-devices', label: 'Cloud & devices', icon: 'cloud' });
        sidebar.refreshSettingsSections();

        expect(sidebar.node.querySelector('[data-qaap-settings-section="cloud-devices"]')).to.not.equal(null);
        sidebar.hide();
    });

    it('places the Settings close control at the trailing edge', () => {
        const currentWindow = (global as { window?: Window }).window;
        (global as { window?: Window }).window = {
            ...currentWindow,
            setTimeout: (callback: (...args: unknown[]) => void, delayMs?: number) =>
                setTimeout(callback, delayMs ?? 0) as unknown as number,
            clearTimeout: (id: number) => clearTimeout(id),
        } as unknown as Window;
        const options: MobileWorkHubSettingsSidebarOptions = {
            sections: [],
            activeSectionId: () => 'general',
            onBack: () => undefined,
            onClose: () => undefined,
            onSectionSelected: () => undefined,
            onSearch: () => undefined,
        };
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);

        sidebar.showSettings(options);

        const closeButton = sidebar.node.querySelector('.theia-mobile-work-hub-sessions-sidebar-close') as HTMLElement;
        expect(closeButton.parentElement?.classList.contains('theia-mobile-work-hub-sessions-sidebar-head')).to.equal(true);
        expect(sidebar.node.classList.contains('theia-mod-settings')).to.equal(true);
        sidebar.hide();
    });

    it('puts the Settings back control in the footer, not the header', () => {
        const currentWindow = (global as { window?: Window }).window;
        (global as { window?: Window }).window = {
            ...currentWindow,
            setTimeout: (callback: (...args: unknown[]) => void, delayMs?: number) =>
                setTimeout(callback, delayMs ?? 0) as unknown as number,
            clearTimeout: (id: number) => clearTimeout(id),
        } as unknown as Window;
        let backs = 0;
        const options: MobileWorkHubSettingsSidebarOptions = {
            sections: [],
            activeSectionId: () => 'general',
            onBack: () => { backs++; },
            onClose: () => undefined,
            onSectionSelected: () => undefined,
            onSearch: () => undefined,
        };
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);

        sidebar.showSettings(options);

        const headBack = sidebar.node.querySelector('.theia-mobile-work-hub-sessions-sidebar-back') as HTMLButtonElement;
        const footBack = sidebar.node.querySelector('.theia-mobile-work-hub-sessions-sidebar-foot-back') as HTMLButtonElement;
        expect(headBack.hidden).to.equal(true);
        expect(footBack.hidden).to.equal(false);
        expect(footBack.parentElement?.classList.contains('theia-mobile-work-hub-sessions-sidebar-foot')).to.equal(true);
        expect(footBack.textContent).to.equal('Back to app');
        footBack.click();
        expect(backs).to.equal(1);

        sidebar.showSessions();
        expect(footBack.hidden).to.equal(true);
        sidebar.hide();
    });

    it('puts the Pull requests back control in the footer too, and it returns to the sessions', () => {
        const currentWindow = (global as { window?: Window }).window;
        (global as { window?: Window }).window = {
            ...currentWindow,
            setTimeout: (callback: (...args: unknown[]) => void, delayMs?: number) =>
                setTimeout(callback, delayMs ?? 0) as unknown as number,
            clearTimeout: (id: number) => clearTimeout(id),
        } as unknown as Window;
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            renderPullRequestList: host => { host.textContent = 'Pull requests'; },
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);

        sidebar.showPullRequests();

        const headBack = sidebar.node.querySelector('.theia-mobile-work-hub-sessions-sidebar-back') as HTMLButtonElement;
        const footBack = sidebar.node.querySelector('.theia-mobile-work-hub-sessions-sidebar-foot-back') as HTMLButtonElement;
        expect(headBack.hidden).to.equal(true);
        expect(footBack.hidden).to.equal(false);
        footBack.click();
        expect(sidebar.node.classList.contains('theia-mod-pull-requests')).to.equal(false);
        expect(footBack.hidden).to.equal(true);
        sidebar.hide();
    });

    it('keeps Pull requests active while the sidebar is collapsed', () => {
        const currentWindow = (global as { window?: Window }).window;
        (global as { window?: Window }).window = {
            ...currentWindow,
            setTimeout: (callback: (...args: unknown[]) => void, delayMs?: number) =>
                setTimeout(callback, delayMs ?? 0) as unknown as number,
            clearTimeout: (id: number) => clearTimeout(id),
        } as unknown as Window;
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            renderPullRequestList: host => { host.textContent = 'Pull requests'; },
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);

        sidebar.showPullRequests();
        sidebar.show();
        sidebar.hide();

        expect(sidebar.isPullRequestsModeActive()).to.equal(true);
        expect(sidebar.isPullRequestsVisible()).to.equal(false);

        sidebar.show();
        expect(sidebar.isPullRequestsModeActive()).to.equal(true);
        expect(sidebar.isPullRequestsVisible()).to.equal(true);
        expect(sidebar.node.classList.contains('theia-mod-pull-requests')).to.equal(true);
        sidebar.hide();
    });

    it('does not rebuild the pull request list under a touch scroll, only once it settles', async () => {
        const currentWindow = (global as { window?: Window }).window;
        (global as { window?: Window }).window = {
            ...currentWindow,
            setTimeout: (callback: (...args: unknown[]) => void, delayMs?: number) =>
                setTimeout(callback, delayMs ?? 0) as unknown as number,
            clearTimeout: (id: number) => clearTimeout(id),
        } as unknown as Window;
        let renders = 0;
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            renderPullRequestList: host => {
                renders++;
                const results = document.createElement('div');
                results.className = 'theia-mobile-work-hub-pull-requests-results';
                host.replaceChildren(results);
            },
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        try {
            sidebar.showPullRequests();
            sidebar.show();
            const rendersBeforeGesture = renders;
            const touched = sidebar.node.querySelector('.theia-mobile-work-hub-pull-requests-results')!;
            // `window` is stubbed in these tests: take the Event constructor from the jsdom document.
            const DomEvent = touched.ownerDocument.defaultView!.Event;

            touched.dispatchEvent(new DomEvent('touchstart'));
            // Inbox polling and search pages always force the refresh.
            sidebar.refreshList({ force: true });
            expect(renders, 'rebuilt under the finger').to.equal(rendersBeforeGesture);

            touched.dispatchEvent(new DomEvent('touchend'));
            touched.dispatchEvent(new DomEvent('scroll'));
            sidebar.refreshList({ force: true });
            expect(renders, 'rebuilt during momentum').to.equal(rendersBeforeGesture);

            await new Promise(resolve => setTimeout(resolve, 900));
            expect(renders, 'deferred refresh never ran').to.equal(rendersBeforeGesture + 1);
        } finally {
            sidebar.hide();
            sidebar.node.remove();
        }
    });

    it('syncs the embedded state when the viewport layout changes while open', () => {
        const currentWindow = (global as { window?: Window }).window;
        (global as { window?: Window }).window = {
            ...currentWindow,
            setTimeout: (callback: (...args: unknown[]) => void, delayMs?: number) =>
                setTimeout(callback, delayMs ?? 0) as unknown as number,
            clearTimeout: (id: number) => clearTimeout(id),
        } as unknown as Window;
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);

        sidebar.show();
        expect(document.body.classList.contains(QAAP_MOBILE_SESSIONS_SIDEBAR_BODY_CLASS)).to.equal(true);

        sidebar.syncEmbeddedState(true);
        expect(sidebar.node.classList.contains('theia-mod-embedded')).to.equal(true);
        expect(document.body.classList.contains(QAAP_MOBILE_SESSIONS_SIDEBAR_BODY_CLASS)).to.equal(false);

        sidebar.syncEmbeddedState(false);
        expect(sidebar.node.classList.contains('theia-mod-embedded')).to.equal(false);
        expect(document.body.classList.contains(QAAP_MOBILE_SESSIONS_SIDEBAR_BODY_CLASS)).to.equal(true);

        sidebar.hide();
    });

    it('removes orphan sidebar nodes when reconciling the current panel mount', () => {
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        const orphan = document.createElement('aside');
        orphan.className = 'theia-mobile-work-hub-sessions-sidebar';
        document.body.append(orphan, sidebar.node);

        ensureWorkHubSessionsSidebarExtracted({
            host: {
                sessionsSidebar: sidebar,
                sessionsSidebarContainer: () => undefined,
            },
        } as unknown as MobileProjectsSessionsSidebarUiContext);

        expect(document.querySelectorAll('.theia-mobile-work-hub-sessions-sidebar')).to.have.length(1);
        expect(document.body.contains(sidebar.node)).to.equal(true);
    });

    it('scheduleRefreshList coalesces multiple refresh requests into one render pass', async () => {
        let renderCalls = 0;
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: host => {
                renderCalls++;
                host.append(document.createElement('div'));
            },
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);

        sidebar.scheduleRefreshList();
        sidebar.scheduleRefreshList();
        sidebar.scheduleRefreshList();
        await new Promise<void>(resolve => setTimeout(resolve, 20));

        expect(renderCalls).to.equal(1);
    });

    it('skips DOM rebuild when delegate reports unchanged sidebar fingerprint', () => {
        let renderCalls = 0;
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: host => {
                renderCalls++;
                host.append(document.createElement('div'));
            },
            shouldSkipSessionListRefresh: () => renderCalls > 0,
            rememberSessionListFingerprint: () => undefined,
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        sidebar.refreshList();
        sidebar.refreshList();
        expect(renderCalls).to.equal(1);
    });

    it('force refresh bypasses sidebar fingerprint short-circuit', () => {
        let renderCalls = 0;
        let skipEnabled = false;
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: host => {
                renderCalls++;
                host.append(document.createElement('div'));
            },
            shouldSkipSessionListRefresh: () => skipEnabled,
            rememberSessionListFingerprint: () => undefined,
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        sidebar.refreshList();
        skipEnabled = true;
        sidebar.refreshList();
        sidebar.refreshList({ force: true });
        expect(renderCalls).to.equal(2);
    });

    it('preserves scroll and focused conversation across list refresh', () => {
        let label = 'First';
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: host => {
                const spacer = document.createElement('div');
                spacer.style.height = '400px';
                const row = document.createElement('div');
                row.dataset.qaapConversationId = 'conv-1';
                const button = document.createElement('button');
                button.textContent = label;
                row.append(button);
                host.append(spacer, row);
            },
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        // The root starts `hidden`; jsdom 31 (like browsers) refuses focus under a hidden subtree, so show it first.
        // show() schedules timers on `window`, which this spec's stub lacks; the stub also carries the app config.
        Object.assign(window, { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout });
        sidebar.show();
        sidebar.refreshList();
        sidebar.getScrollElement().scrollTop = 120;
        sidebar.node.querySelector<HTMLButtonElement>('[data-qaap-conversation-id="conv-1"] button')?.focus();

        label = 'Updated';
        sidebar.refreshList({ force: true });

        expect(sidebar.getScrollElement().scrollTop).to.equal(120);
        expect(document.activeElement?.textContent).to.equal('Updated');
    });

    it('does not re-focus a conversation the pointer selected when the list refreshes', () => {
        // A script focus after the swap matches :focus-visible, which runs the hover marquee on
        // the selected row (title clipped and shifted left, no ellipsis, fade block at the end).
        let label = 'First';
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: host => {
                const row = document.createElement('div');
                row.dataset.qaapConversationId = 'conv-1';
                const button = document.createElement('button');
                button.textContent = label;
                row.append(button);
                host.append(row);
            },
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        sidebar.refreshList();
        const clicked = sidebar.node.querySelector<HTMLButtonElement>('[data-qaap-conversation-id="conv-1"] button')!;
        const matches = clicked.matches.bind(clicked);
        Object.defineProperty(clicked, 'matches', {
            value: (selector: string): boolean => selector === ':focus-visible' ? false : matches(selector),
        });
        clicked.focus();

        label = 'Updated';
        sidebar.refreshList({ force: true });

        expect(sidebar.node.querySelector('[data-qaap-conversation-id="conv-1"] button')?.textContent).to.equal('Updated');
        expect(document.activeElement).to.equal(document.body);
    });

    it('keeps the live list when only the title marquee measurement differs', () => {
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: host => {
                const row = document.createElement('div');
                row.dataset.qaapConversationId = 'conv-1';
                const title = document.createElement('span');
                title.className = 'theia-mobile-projects-task-title';
                title.textContent = 'Count the number of files in the repo root';
                row.append(title);
                host.append(row);
            },
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        sidebar.refreshList();
        const liveRow = sidebar.node.querySelector('[data-qaap-conversation-id="conv-1"]');
        const liveTitle = liveRow!.querySelector<HTMLElement>('.theia-mobile-projects-task-title')!;
        // What the marquee measurement leaves on the live (laid out) title only.
        liveTitle.classList.add('theia-mod-title-overflow');
        liveTitle.style.setProperty('--qaap-task-title-overflow', '42px');

        sidebar.refreshList();

        expect(sidebar.node.querySelector('[data-qaap-conversation-id="conv-1"]')).to.equal(liveRow);
    });

    it('keeps the live list when only stamped fingerprints, the heading tooltip or icon ids differ', () => {
        let render = 0;
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: host => {
                render++;
                const label = document.createElement('span');
                label.className = 'theia-mobile-tasks-inbox-section-label';
                label.textContent = 'Projects';
                const row = document.createElement('div');
                row.dataset.qaapConversationId = 'conv-1';
                // Agent icons get a fresh gradient id suffix on every render (uniquifySvgIds).
                row.innerHTML = `<svg><linearGradient id="qaiq__ear-gradient-${render}"></linearGradient><path fill="url(#qaiq__ear-gradient-${render})"></path></svg>`;
                host.append(label, row);
            },
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        sidebar.refreshList();
        const liveRow = sidebar.node.querySelector<HTMLElement>('[data-qaap-conversation-id="conv-1"]')!;
        // Written on the live list only, after it is painted.
        liveRow.setAttribute('data-qaap-sessions-sidebar-row-fp', 'fp-1');
        liveRow.setAttribute('data-qaap-inbox-row-fp', 'fp-2');
        sidebar.node.querySelector<HTMLElement>('.theia-mobile-tasks-inbox-section-label')!.title = 'Projects';

        sidebar.refreshList();

        expect(render).to.equal(2);
        expect(sidebar.node.querySelector('[data-qaap-conversation-id="conv-1"]')).to.equal(liveRow);
    });

    it('replaces the list when only a conversation id suffix differs (not an icon id)', () => {
        let render = 0;
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: host => {
                render++;
                const row = document.createElement('div');
                // Ids ending in `-<digits>` look like the per-render icon suffix, but are real data.
                row.dataset.qaapConversationId = `conv-${render}`;
                host.append(row);
            },
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        sidebar.refreshList();

        sidebar.refreshList();

        expect(sidebar.node.querySelector('[data-qaap-conversation-id="conv-2"]')).to.not.equal(null);
    });

    it('does not touch DOM when refreshed markup is unchanged', () => {
        let renderCalls = 0;
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: host => {
                renderCalls++;
                const row = document.createElement('div');
                row.dataset.qaapConversationId = 'conv-1';
                row.textContent = 'Stable';
                host.append(row);
            },
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        sidebar.refreshList();
        const firstRow = sidebar.node.querySelector('[data-qaap-conversation-id="conv-1"]');
        sidebar.refreshList();
        const secondRow = sidebar.node.querySelector('[data-qaap-conversation-id="conv-1"]');

        expect(renderCalls).to.equal(2);
        expect(secondRow).to.equal(firstRow);
    });

    it('renders pull requests into the live list host so async results stay visible', () => {
        const hosts: HTMLElement[] = [];
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            renderPullRequestList: host => {
                hosts.push(host);
                host.replaceChildren();
                const results = document.createElement('div');
                results.className = 'results';
                results.textContent = 'Loading…';
                host.append(results);
            },
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        sidebar.showPullRequests();
        sidebar.refreshList();
        sidebar.refreshList();

        const lastHost = hosts[hosts.length - 1];
        expect(lastHost.isConnected).to.equal(true);
        // A late GitHub answer paints into the node the UI rendered into last.
        lastHost.querySelector('.results')!.textContent = 'No pull requests';
        expect(sidebar.node.textContent).to.contain('No pull requests');
        sidebar.hide();
    });

    it('keeps an embedded pull-request sidebar open when a view tab or state chip is pressed', () => {
        const currentWindow = (global as { window?: Window }).window;
        (global as { window?: Window }).window = {
            ...currentWindow,
            setTimeout: (callback: (...args: unknown[]) => void, delayMs?: number) =>
                setTimeout(callback, delayMs ?? 0) as unknown as number,
            clearTimeout: (id: number) => clearTimeout(id),
        } as unknown as Window;
        const pullRequestsUi = new MobileProjectsPullRequestsSidebarUi({
            inboxPullRequests: [],
            inboxPullRequestsLoading: false,
            inboxPullRequestsLoaded: true,
            inboxGithubSignedIn: true,
            refreshInboxPullRequests: async () => undefined,
            openPullRequestDetail: () => undefined,
            searchPullRequests: async request => ({ pullRequests: [], page: request.page ?? 1, hasMore: false, signedIn: true }),
        });
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            renderPullRequestList: host => pullRequestsUi.render(host),
            onNewChat: () => undefined,
            onClose: () => undefined,
            isEmbedded: () => true,
        });
        document.body.append(sidebar.node);
        sidebar.showPullRequests();
        sidebar.show();
        expect(sidebar.isPullRequestsVisible()).to.equal(true);

        // Pressing a control re-renders the list, detaching the pressed node before the document click handler runs.
        sidebar.node.querySelector<HTMLButtonElement>('.theia-mobile-work-hub-pull-requests-tab[data-view="reviewing"]')!.click();
        expect(pullRequestsUi.currentStateFilter).to.equal('all');
        expect(sidebar.isPullRequestsVisible()).to.equal(true);
        expect(sidebar.node.querySelector('.theia-mobile-work-hub-pull-requests-tab[data-view="reviewing"]')!.getAttribute('aria-selected')).to.equal('true');

        sidebar.node.querySelector<HTMLButtonElement>('.theia-mobile-work-hub-pull-requests-state-chip[data-state="open"]')!.click();
        expect(pullRequestsUi.currentStateFilter).to.equal('open');
        expect(sidebar.isPullRequestsVisible()).to.equal(true);
        expect(sidebar.node.querySelector('.theia-mobile-work-hub-pull-requests-state-chip[data-state="open"]')!.getAttribute('aria-pressed')).to.equal('true');
        sidebar.hide();
    });

    it('runs tryPatch before shouldSkip so live progress can update without full rebuild', () => {
        let renderCalls = 0;
        let patchCalls = 0;
        let allowPatch = false;
        let skipAfterInitialRender = false;
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: host => {
                renderCalls++;
                skipAfterInitialRender = true;
                host.append(document.createElement('div'));
            },
            shouldSkipSessionListRefresh: () => skipAfterInitialRender,
            tryPatchSessionList: () => {
                patchCalls++;
                return allowPatch;
            },
            rememberSessionListFingerprint: () => {
                allowPatch = true;
            },
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        sidebar.refreshList();
        sidebar.refreshList();
        expect(renderCalls).to.equal(1);
        expect(patchCalls).to.equal(2);
    });

    it('patches rows in place when tryPatch succeeds', () => {
        let renderCalls = 0;
        let patchCalls = 0;
        let allowPatch = false;
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: host => {
                renderCalls++;
                const row = document.createElement('div');
                row.className = 'theia-mobile-projects-task-row';
                row.dataset.qaapConversationId = 'conv-1';
                row.textContent = 'Initial';
                host.append(row);
            },
            tryPatchSessionList: () => {
                patchCalls++;
                return allowPatch;
            },
            rememberSessionListFingerprint: () => {
                allowPatch = true;
            },
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        sidebar.refreshList();
        sidebar.refreshList();
        expect(renderCalls).to.equal(1);
        expect(patchCalls).to.equal(2);
    });

    it('does not collapse the docked desktop sidebar on Escape but closes the narrow sheet', () => {
        const setViewport = (desktop: boolean): void => {
            (global as { window?: Window }).window = {
                ...(global as { window?: Window }).window,
                matchMedia: (query: string) => ({
                    matches: desktop && query === QAAP_DESKTOP_SESSIONS_SIDEBAR_MEDIA_QUERY,
                    media: query,
                    onchange: null,
                    addListener: () => undefined,
                    removeListener: () => undefined,
                    addEventListener: () => undefined,
                    removeEventListener: () => undefined,
                    dispatchEvent: () => false,
                }),
                setTimeout: (callback: (...args: unknown[]) => void, delayMs?: number) =>
                    setTimeout(callback, delayMs ?? 0) as unknown as number,
                clearTimeout: (id: number) => clearTimeout(id),
            } as unknown as Window;
        };
        const escape = (): void => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        };
        setViewport(true);
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: host => { host.append(document.createElement('div')); },
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        sidebar.show();
        escape();
        expect(sidebar.isVisible()).to.equal(true);
        sidebar.hide();

        setViewport(false);
        sidebar.show();
        escape();
        expect(sidebar.isVisible()).to.equal(false);
    });

    it('keeps the sidebar open when navigation happens on desktop layout', () => {
        const matchMedia = (query: string): MediaQueryList => ({
            matches: query === QAAP_DESKTOP_SESSIONS_SIDEBAR_MEDIA_QUERY
                || query === '(max-width: 767px)' && false,
            media: query,
            onchange: null,
            addListener: () => undefined,
            removeListener: () => undefined,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            dispatchEvent: () => false,
        });
        (global as { window?: Window }).window = {
            ...(global as { window?: Window }).window,
            matchMedia,
            setTimeout: (callback: (...args: unknown[]) => void, delayMs?: number) =>
                setTimeout(callback, delayMs ?? 0) as unknown as number,
            clearTimeout: (id: number) => clearTimeout(id),
        } as unknown as Window;

        expect(shouldKeepSessionsSidebarOpenAfterNavigation()).to.equal(true);

        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: host => { host.append(document.createElement('div')); },
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        sidebar.show();
        expect(sidebar.isVisible()).to.equal(true);

        sidebar.hideForMobileOverlay();

        expect(sidebar.isVisible()).to.equal(true);
        expect(sidebar.node.classList.contains('theia-mod-visible')).to.equal(true);
        sidebar.hide();
    });

    it('keeps the sidebar open on wide coarse-pointer viewports after task navigation', () => {
        const matchMedia = (query: string): MediaQueryList => ({
            // Wide enough, but not the fine-pointer desktop sidebar layout.
            matches: query === '(max-width: 767px)' ? false : false,
            media: query,
            onchange: null,
            addListener: () => undefined,
            removeListener: () => undefined,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            dispatchEvent: () => false,
        });
        (global as { window?: Window }).window = {
            ...(global as { window?: Window }).window,
            matchMedia,
            setTimeout: (callback: (...args: unknown[]) => void, delayMs?: number) =>
                setTimeout(callback, delayMs ?? 0) as unknown as number,
            clearTimeout: (id: number) => clearTimeout(id),
        } as unknown as Window;

        expect(isDesktopSessionsSidebarLayout()).to.equal(false);
        expect(shouldKeepSessionsSidebarOpenAfterNavigation()).to.equal(true);

        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: host => { host.append(document.createElement('div')); },
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        sidebar.show();
        sidebar.hideForMobileOverlay();
        expect(sidebar.isVisible()).to.equal(true);
        sidebar.hide();
    });

    it('closes the sessions sheet after navigation on a narrow viewport', () => {
        const matchMedia = (query: string): MediaQueryList => ({
            matches: query === '(max-width: 767px)',
            media: query,
            onchange: null,
            addListener: () => undefined,
            removeListener: () => undefined,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            dispatchEvent: () => false,
        });
        (global as { window?: Window }).window = {
            ...(global as { window?: Window }).window,
            matchMedia,
            setTimeout: (callback: (...args: unknown[]) => void, delayMs?: number) =>
                setTimeout(callback, delayMs ?? 0) as unknown as number,
            clearTimeout: (id: number) => clearTimeout(id),
        } as unknown as Window;

        expect(shouldKeepSessionsSidebarOpenAfterNavigation()).to.equal(false);

        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: host => { host.append(document.createElement('div')); },
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        sidebar.show();
        sidebar.hideForMobileOverlay();
        expect(sidebar.isVisible()).to.equal(false);
        sidebar.hide();
    });

    it('closes the embedded chat sidebar after navigation in the classic IDE', () => {
        const matchMedia = (query: string): MediaQueryList => ({
            matches: query === QAAP_DESKTOP_SESSIONS_SIDEBAR_MEDIA_QUERY
                || (query === '(max-width: 767px)' ? false : false),
            media: query,
            onchange: null,
            addListener: () => undefined,
            removeListener: () => undefined,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            dispatchEvent: () => false,
        });
        (global as { window?: Window }).window = {
            ...(global as { window?: Window }).window,
            matchMedia,
            setTimeout: (callback: (...args: unknown[]) => void, delayMs?: number) =>
                setTimeout(callback, delayMs ?? 0) as unknown as number,
            clearTimeout: (id: number) => clearTimeout(id),
        } as unknown as Window;
        document.body.classList.add('theia-mobile-mod-desktop-ide');

        expect(shouldKeepSessionsSidebarOpenAfterNavigation()).to.equal(false);

        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: host => { host.append(document.createElement('div')); },
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        sidebar.show();

        sidebar.hideForMobileOverlay();

        expect(sidebar.isVisible()).to.equal(false);
        expect(sidebar.node.classList.contains('theia-mod-visible')).to.equal(false);
        sidebar.hide();
        document.body.classList.remove('theia-mobile-mod-desktop-ide');
    });

    it('hide always clears the sessions-sidebar body class even when embedded mode flips', () => {
        const matchMedia = (query: string): MediaQueryList => ({
            matches: query.includes('min-width: 768px'),
            media: query,
            onchange: null,
            addListener: () => undefined,
            removeListener: () => undefined,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            dispatchEvent: () => false,
        });
        (global as { window?: Window }).window = {
            ...(global as { window?: Window }).window,
            matchMedia,
            setTimeout: (callback: (...args: unknown[]) => void, delayMs?: number) =>
                setTimeout(callback, delayMs ?? 0) as unknown as number,
            clearTimeout: (id: number) => clearTimeout(id),
        } as unknown as Window;

        let embedded = false;
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: host => { host.append(document.createElement('div')); },
            onNewChat: () => undefined,
            onClose: () => undefined,
            isEmbedded: () => embedded,
        });
        document.body.append(sidebar.node);
        sidebar.show();
        expect(document.body.classList.contains(QAAP_MOBILE_SESSIONS_SIDEBAR_BODY_CLASS)).to.equal(true);
        embedded = true;
        sidebar.hide();
        expect(document.body.classList.contains(QAAP_MOBILE_SESSIONS_SIDEBAR_BODY_CLASS)).to.equal(false);
    });

    it('keeps the IDE/Agents switch out of the sidebar header', () => {
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);
        const head = sidebar.node.querySelector('.theia-mobile-work-hub-sessions-sidebar-head');
        expect(head).to.not.equal(null);
        expect(head!.querySelector('.theia-mobile-work-hub-sessions-sidebar-view-switch')).to.equal(null);
        expect(head!.querySelector('.theia-qaap-segmented-bar')).to.equal(null);
        expect(head!.querySelector('.theia-mobile-work-hub-sessions-sidebar-brand')).to.not.equal(null);
        expect(head!.querySelector('.theia-mobile-work-hub-sessions-sidebar-close')).to.not.equal(null);
    });

    it('keeps the embedded mobile sidebar open when opened from the mobile menu button', () => {
        (global as { window?: Window }).window = {
            ...(global as { window?: Window }).window,
            setTimeout: (callback: (...args: unknown[]) => void, delayMs?: number) =>
                setTimeout(callback, delayMs ?? 0) as unknown as number,
            clearTimeout: (id: number) => clearTimeout(id),
        } as unknown as Window;
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            onNewChat: () => undefined,
            onClose: () => undefined,
            isEmbedded: () => true,
        });
        const menuBtn = document.createElement('button');
        menuBtn.type = 'button';
        menuBtn.className = 'theia-mobile-projects-sessions-menu';
        menuBtn.addEventListener('click', () => {
            sidebar.show();
        });
        document.body.append(menuBtn, sidebar.node);

        // Even without stopPropagation or with a matching click timestamp, opening from the menu
        // button must not immediately dismiss the embedded drawer via document onOutsideClick.
        menuBtn.click();
        expect(sidebar.isVisible()).to.equal(true);
        expect(sidebar.node.hidden).to.equal(false);
        expect(sidebar.node.classList.contains('theia-mod-visible')).to.equal(true);

        // Selecting an option in a body-mounted head popover (Filter & sort, Add project) must also
        // keep the overlay drawer open instead of treating it as an outside click.
        const popover = document.createElement('div');
        popover.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover theia-mod-sort';
        const option = document.createElement('button');
        option.type = 'button';
        popover.append(option);
        document.body.append(popover);
        option.click();
        expect(sidebar.isVisible()).to.equal(true);
        expect(sidebar.node.hidden).to.equal(false);
        popover.remove();
        sidebar.hide();
    });

    it('does not persist desktopCollapsed on panel teardown or while in Desktop IDE mode', () => {
        (global as { window?: Window }).window = {
            ...(global as { window?: Window }).window,
            location: { hash: '' } as Location,
            matchMedia: () => ({ matches: true }) as unknown as MediaQueryList,
            setTimeout: (callback: (...args: unknown[]) => void, delayMs?: number) =>
                setTimeout(callback, delayMs ?? 0) as unknown as number,
            clearTimeout: (id: number) => clearTimeout(id),
        } as unknown as Window;
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            onNewChat: () => undefined,
            onClose: () => undefined,
        });
        document.body.append(sidebar.node);

        sidebar.show();
        sidebar.hide({ persistDesktopCollapse: false });
        expect(storage.has('qaap.sessionsSidebar.desktopCollapsed')).to.equal(false);

        sidebar.show();
        document.body.classList.add('theia-mobile-mod-desktop-ide');
        try {
            sidebar.hide();
            expect(storage.has('qaap.sessionsSidebar.desktopCollapsed')).to.equal(false);
        } finally {
            document.body.classList.remove('theia-mobile-mod-desktop-ide');
        }

        // An explicit collapse in Work Hub still persists.
        sidebar.show();
        sidebar.hide();
        expect(storage.get('qaap.sessionsSidebar.desktopCollapsed')).to.equal('1');
    });
});

/** Lets the chained promise callbacks of a click settle. */
async function flushAsync(): Promise<void> {
    for (let i = 0; i < 10; i++) {
        await Promise.resolve();
    }
}
