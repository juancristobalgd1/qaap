// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import {
    CLOUD_DEVICES_SECTION_ID,
    MobileWorkHubPreferencesSheet,
    isWorkHubAiFeaturesPreferencesQuery,
    resolveWorkHubProfileIdentity,
    WORK_HUB_AI_FEATURES_PREFERENCES_QUERY,
} from './mobile-work-hub-preferences-sheet';
import { rememberQaapAccountBillingPlanId } from './qaap-workbench-account-menu';

disableImportJSDOM();

describe('isWorkHubAiFeaturesPreferencesQuery', () => {
    it('matches the AI Features search scope', () => {
        expect(isWorkHubAiFeaturesPreferencesQuery(WORK_HUB_AI_FEATURES_PREFERENCES_QUERY)).to.equal(true);
        expect(isWorkHubAiFeaturesPreferencesQuery(' AI-Features ')).to.equal(true);
    });

    it('rejects empty or unrelated queries', () => {
        expect(isWorkHubAiFeaturesPreferencesQuery(undefined)).to.equal(false);
        expect(isWorkHubAiFeaturesPreferencesQuery('')).to.equal(false);
        expect(isWorkHubAiFeaturesPreferencesQuery('editor')).to.equal(false);
    });
});

describe('resolveWorkHubProfileIdentity', () => {
    it('shows the GitHub CLI credential instead of "Not signed in" and keeps the activity graph', () => {
        const identity = resolveWorkHubProfileIdentity(undefined, { source: 'gh-cli', user: { provider: 'github', login: 'octo', name: 'Octo Cat' } });
        expect(identity.name).to.equal('Octo Cat');
        expect(identity.detail).to.equal('Connected through the GitHub CLI as octo');
        expect(identity.showActivity).to.equal(true);
    });

    it('shows "Not signed in" and no activity graph when there is no identity at all', () => {
        const identity = resolveWorkHubProfileIdentity(undefined, undefined);
        expect(identity.name).to.equal('Not signed in');
        expect(identity.showActivity).to.equal(false);
    });
});

describe('Settings → Remote section', () => {

    useSuiteJSDOM();

    // Opening the Billing section remembers the plan for the account menu; do not leak it into other suites.
    afterEach(() => rememberQaapAccountBillingPlanId(undefined));

    class TestSheet extends MobileWorkHubPreferencesSheet {
        desktop = true;
        protected override isDesktopSettingsRuntime(): boolean {
            return this.desktop;
        }
        protected override createRemoteSshClient(): never {
            return { isAvailable: async () => false } as never;
        }
        sections(): string[] {
            return this.getVisibleSettingsSections().map(section => section.id);
        }
        sectionFor(id: string): string {
            return this.getSettingsSection(id).id;
        }
        nav(): HTMLElement {
            return this.settingsNav;
        }
        sidebarSectionIds(): string[] {
            return this.createSettingsSidebarOptions().sections.map(section => section.id);
        }
        setSidebar(sidebar: unknown): void {
            this.settingsSidebarController = sidebar as never;
        }
        async probe(): Promise<void> {
            await this.probeCloudSection();
        }
        renderSection(id: string): HTMLElement {
            this.renderCustomSettingsSection(id);
            return this.customContentHost;
        }
        setRemoteServersAvailable(available: boolean): void {
            this.remoteServersAvailable = available;
        }
    }

    const service = (enabled: boolean): never => ({
        getStatus: async () => ({ enabled, storageAvailable: true, cloudUrl: 'https://qaaq.dev' }),
        startLink: async () => undefined, openVerificationPage: async () => undefined, pollLink: async () => ({ state: 'pending', interval: 5 }),
        cancelLink: async () => undefined, unlink: async () => ({ revokedRemotely: true }),
    } as never);

    const create = (enabled: boolean, desktop = true, withService = true): TestSheet => {
        const sheet = new TestSheet({} as never, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
            withService ? service(enabled) : undefined);
        sheet.desktop = desktop;
        return sheet;
    };

    it('is offered on the desktop once the handoff is available, with its own nav entry', async () => {
        const sheet = create(true);
        expect(sheet.sections()).to.not.include(CLOUD_DEVICES_SECTION_ID);
        await sheet.probe();
        expect(sheet.sections()).to.include(CLOUD_DEVICES_SECTION_ID);
        const item = sheet.nav().querySelector(`[data-qaap-settings-section="${CLOUD_DEVICES_SECTION_ID}"]`);
        expect(item?.textContent).to.contain('Remote');
        expect(item?.textContent).to.not.contain('Cloud & devices');
        expect(item?.querySelector('.codicon-remote')).to.not.equal(null);
    });

    it('lists "SSH servers" as a link row to Settings → Servers on the desktop, only while that section is available', async () => {
        const sheet = create(true);
        await sheet.probe();
        expect(sheet.renderSection(CLOUD_DEVICES_SECTION_ID).querySelector('.qaap-remote-servers-link')).to.equal(null);
        sheet.setRemoteServersAvailable(true);
        const row = sheet.renderSection(CLOUD_DEVICES_SECTION_ID).querySelector('.qaap-remote-servers-link');
        expect(row?.textContent).to.contain('SSH servers');
        expect(row?.querySelector('button')?.textContent).to.equal('Open Servers');
    });

    it('is not offered with the handoff off, on the web / hosted mobile app, or without the link service', async () => {
        const off = create(false);
        await off.probe();
        expect(off.sections()).to.not.include(CLOUD_DEVICES_SECTION_ID);
        const web = create(true, false);
        await web.probe();
        expect(web.sections()).to.not.include(CLOUD_DEVICES_SECTION_ID);
        const none = create(true, true, false);
        await none.probe();
        expect(none.sections()).to.not.include(CLOUD_DEVICES_SECTION_ID);
    });

    it('holds the cloud account card, and Profile no longer does', async () => {
        const sheet = create(true);
        await sheet.probe();
        expect(sheet.renderSection(CLOUD_DEVICES_SECTION_ID).querySelector('.qaap-cloud-link')).to.not.equal(null);
        expect(sheet.renderSection('profile').querySelector('.qaap-cloud-link')).to.equal(null);
    });

    it('is built from the arguments of both real call sites (shell contribution and IDE chat view)', async () => {
        const handoff = { getAutoSettings: async () => ({ enabled: false }), setAutoSettings: async () => undefined };
        const positional = (): TestSheet => {
            const sheet = new TestSheet(
                {} as never, undefined, undefined, undefined, () => undefined, () => undefined, undefined, undefined,
                service(true), async () => [], handoff as never, undefined,
            );
            sheet.desktop = true;
            return sheet;
        };
        for (let site = 0; site < 2; site++) {
            const sheet = positional();
            await sheet.probe();
            expect(sheet.sections(), `call site ${site}`).to.include(CLOUD_DEVICES_SECTION_ID);
        }
    });

    it('lists the Account group first, then App, then Agents, and still opens on General', () => {
        const sheet = create(true, false);
        const ids = sheet.sections();
        expect(ids.slice(0, 2)).to.deep.equal(['profile', 'plan-usage']);
        expect(ids.indexOf('plan-usage')).to.be.lessThan(ids.indexOf('general'));
        expect(ids.indexOf('general')).to.be.lessThan(ids.indexOf('agents'));
        const groups = Array.from(sheet.nav().querySelectorAll('.theia-mobile-work-hub-settings-group-label')).map(node => node.textContent);
        expect(groups).to.deep.equal(['Account', 'App', 'Agents']);
        expect(sheet.nav().firstElementChild?.classList.contains('theia-mobile-work-hub-settings-group-label')).to.equal(true);
        // An unknown section id falls back to General, not to whatever is listed first.
        expect(sheet.sectionFor('does-not-exist')).to.equal('general');
        expect(sheet.nav().querySelector('[data-qaap-settings-section="plan-usage"]')?.textContent).to.contain('Billing');
    });

    it('reaches the sidebar menu when the probe answers after Settings opened', async () => {
        let release: () => void = () => undefined;
        const slow = {
            ...(service(true) as object),
            getStatus: () => new Promise(resolve => { release = () => resolve({ enabled: true, storageAvailable: true, cloudUrl: 'https://qaaq.dev' }); }),
        } as never;
        const sheet = new TestSheet({} as never, undefined, undefined, undefined, undefined, undefined, undefined, undefined, slow);
        let refreshed = 0;
        sheet.setSidebar({ refreshSettingsSections: () => { refreshed++; }, refreshSettingsNavigation: () => undefined });
        const options = (): string[] => sheet.sidebarSectionIds();
        expect(options()).to.not.include(CLOUD_DEVICES_SECTION_ID);
        const probing = sheet.probe();
        release();
        await probing;
        expect(refreshed).to.be.greaterThan(0);
        expect(options()).to.include(CLOUD_DEVICES_SECTION_ID);
    });

    it('asks again after a failed answer instead of caching the failure', async () => {
        let calls = 0;
        const flaky = {
            ...(service(true) as object),
            getStatus: async () => {
                if (++calls === 1) {
                    throw new Error('ipc not ready');
                }
                return { enabled: true, storageAvailable: true, cloudUrl: 'https://qaaq.dev' };
            },
        } as never;
        const sheet = new TestSheet({} as never, undefined, undefined, undefined, undefined, undefined, undefined, undefined, flaky);
        await sheet.probe();
        expect(sheet.sections()).to.not.include(CLOUD_DEVICES_SECTION_ID);
        await sheet.probe();
        expect(sheet.sections()).to.include(CLOUD_DEVICES_SECTION_ID);
    });

    describe('on the web / phone', () => {
        const devices = (available: boolean): never => ({
            refresh: async () => available ? [{ id: 'd1', deviceName: 'MacBook', createdAt: 1, scope: 'handoff', online: true }] : undefined,
            unlink: async () => true,
        } as never);

        const createWeb = (available: boolean, withSource = true): TestSheet => {
            const sheet = new TestSheet({} as never, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
                undefined, undefined, undefined, undefined, withSource ? devices(available) : undefined);
            sheet.desktop = false;
            return sheet;
        };

        it('is offered when the cloud answers the list of linked computers, and lists them', async () => {
            const sheet = createWeb(true);
            await sheet.probe();
            expect(sheet.sections()).to.include(CLOUD_DEVICES_SECTION_ID);
            const host = sheet.renderSection(CLOUD_DEVICES_SECTION_ID);
            expect(host.querySelector('.qaap-linked-devices')).to.not.equal(null);
            expect(host.querySelector('.qaap-cloud-link')).to.equal(null);
        });

        it('is not offered when the cloud has no handoff, or there is no source', async () => {
            const off = createWeb(false);
            await off.probe();
            expect(off.sections()).to.not.include(CLOUD_DEVICES_SECTION_ID);
            const none = createWeb(true, false);
            await none.probe();
            expect(none.sections()).to.not.include(CLOUD_DEVICES_SECTION_ID);
        });
    });
});

describe('MobileWorkHubPreferencesSheet Projects subscription', () => {

    useSuiteJSDOM();

    class ProjectsSheet extends MobileWorkHubPreferencesSheet {
        protected override createRemoteSshClient(): never {
            return { isAvailable: async () => false } as never;
        }
        renderSection(id: string): void {
            this.renderCustomSettingsSection(id);
        }
        markVisible(): void {
            this.visible = true;
        }
    }

    const create = (): { sheet: ProjectsSheet; subscribed: { count: number } } => {
        const subscribed = { count: 0 };
        const source = {
            loadProjects: async () => [],
            loadArchivedThreads: async () => [],
            openProject: async () => undefined,
            removeProject: async () => undefined,
            unarchiveThread: async () => undefined,
            deleteThread: async () => undefined,
            onDidChange: () => { subscribed.count++; return { dispose: () => { subscribed.count--; } }; },
        };
        const sheet = new ProjectsSheet({} as never, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
            undefined, undefined, () => source as never);
        return { sheet, subscribed };
    };

    const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

    it('drops the live subscription when another section is shown', async () => {
        const { sheet, subscribed } = create();
        sheet.renderSection('projects');
        await settle();
        expect(subscribed.count).to.equal(1);
        sheet.renderSection('general');
        expect(subscribed.count).to.equal(0);
        sheet.renderSection('projects');
        await settle();
        expect(subscribed.count).to.equal(1);
    });

    it('drops the live subscription when Settings is hidden', async () => {
        const { sheet, subscribed } = create();
        sheet.renderSection('projects');
        await settle();
        expect(subscribed.count).to.equal(1);
        sheet.markVisible();
        sheet.hide();
        expect(subscribed.count).to.equal(0);
    });
});
