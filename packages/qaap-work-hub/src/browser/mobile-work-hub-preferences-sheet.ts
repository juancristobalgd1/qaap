// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { matchesMobileNarrowViewport } from '@theia/core/lib/browser/shell/mobile-layout-state';
import { QAAP_DESKTOP_SETTINGS_DEFAULTS, type QaapDesktopSettingsService } from '@theia/qaap-adapters/lib/common/qaap-desktop-settings-protocol';
import type { QaapCodeThemeService } from '@theia/qaap-transcript-overlay/lib/browser/qaap-code-theme-service';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { isQaapAgentHelpersPreferenceOn, QAAP_AGENT_HELPERS_PREF } from '@theia/qaap-shared-core/lib/common/qaap-agent-helpers-preference';
import { QAAP_COMPOSER_AUTO_CONVERT_LONG_PASTE_PREF, QAAP_COMPOSER_LONG_PASTE_THRESHOLD } from '@theia/qaap-shared-core/lib/common/qaap-composer-paste-attachment';
import { resolveWorkHubDesktopGeneralRows } from './mobile-work-hub-general-options';
import { PreferenceScope, PreferenceService } from '@theia/core/lib/common/preferences';
import { animationFrame, ConfirmDialog, UnsafeWidgetUtilities, Widget, WidgetManager } from '@theia/core/lib/browser';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { PREFERENCE_NAME_DEFAULT_NOTIFICATION_TYPE } from '@theia/ai-core/lib/common/ai-core-preferences';
import {
    NOTIFICATION_TYPE_OFF,
    NOTIFICATION_TYPE_OS_NOTIFICATION,
} from '@theia/ai-core/lib/common/notification-types';
import { MessageLoop } from '@lumino/messaging';
import { Widget as LuminoWidget } from '@lumino/widgets';
import { PreferencesWidget } from '@theia/preferences/lib/browser/views/preference-widget';
import { PreferencesSearchbarWidget } from '@theia/preferences/lib/browser/views/preference-searchbar-widget';
import {
    type QaapAuthUser,
    qaapAuthUserInitials,
    readQaapAccountUser,
} from '@theia/qaap-adapters/lib/browser/qaap-auth-session';
import {
    activateQaapBillingPlanDev,
    cancelQaapBillingSubscription,
    createQaapBillingCheckout,
    fetchQaapBilling,
    fetchQaapBillingDetails,
    readQaapDesktopGithubCredential,
    refreshQaapDesktopGithubCredential,
    type QaapBillingApiResponse,
} from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import type { QaapAuthSessionGithubCredential } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import { listAllConversationGroups, QAAP_AGENT_CONVERSATION_API_PATH, type QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { fetchQaapAgentToolUsage, type QaapAgentToolUsageRow } from '@theia/qaap-shared-core/lib/common/qaap-agent-tool-usage';
import { isWorkHubTheiaDialogOpen } from '../common/qaap-work-hub-dialog-utils';
import {
    hasPreferencesContent,
    isPreferencesFilterApplied,
    WORK_HUB_PREFERENCES_APPLYING_QUERY_CLASS,
} from './mobile-work-hub-preferences-filter';
import type { QaapAppearanceMode } from '@theia/qaap-shared-core/lib/common/qaap-appearance-mode';
import { QaapAppearanceModeService } from '@theia/qaap-shared-core/lib/browser/qaap-appearance-mode-service';
import { QaapWorkHubNotificationSettings } from '@theia/qaap-shared-core/lib/browser/qaap-work-hub-notification-settings';
import { QaapCompletionSound } from '@theia/qaap-shared-core/lib/browser/qaap-completion-sound';
import { Disposable } from '@theia/core/lib/common/disposable';
import type { MCPFrontendService } from '@theia/ai-mcp/lib/common/mcp-server-manager';
import type {
    MobileWorkHubSessionsSidebar,
    MobileWorkHubSettingsSidebarOptions,
} from './mobile-work-hub-sessions-sidebar';
import { QAAP_MCP_MARKETPLACE_PLUGINS } from '@theia/qaap-composer/lib/common/qaap-mcp-plugin-marketplace-catalog';
import { resolveMcpMarketplacePlugin } from '@theia/qaap-composer/lib/common/qaap-mcp-plugin-install';
import { MobileWorkHubRemoteServersSection } from './mobile-work-hub-remote-servers-section';
import { MobileWorkHubCloudLinkSection, type MobileWorkHubCloudLinkSectionOptions } from './mobile-work-hub-cloud-link-section';
import { MobileWorkHubLinkedDevicesSection, type MobileWorkHubLinkedDevicesSource } from './mobile-work-hub-linked-devices-section';
import { MobileWorkHubUserMcpSection } from './mobile-work-hub-user-mcp-section';
import { MobileWorkHubCodeThemeCard } from './mobile-work-hub-code-theme-card';
import { createQaapDesktopPlanBlock } from './qaap-desktop-plan-block';
import { fetchDisabledQaapNotificationKinds, saveDisabledQaapNotificationKinds } from '@theia/qaap-shared-core/lib/browser/qaap-notification-preferences-client';
import { MobileWorkHubNotificationsSection } from './mobile-work-hub-notifications-section';
import { MobileWorkHubBillingSection } from './mobile-work-hub-billing-section';
import { MobileWorkHubEnvVarsSection, toMobileWorkHubEnvVarsProjects } from './mobile-work-hub-env-vars-section';
import { MobileWorkHubMemorySection, toMobileWorkHubMemoryProjects } from './mobile-work-hub-memory-section';
import {
    isQaapMemoryPreferenceOn, normalizeQaapPersonalInstructions, QAAP_MEMORY_LEARN_PREF, QAAP_MEMORY_USE_PREF, QAAP_PERSONAL_INSTRUCTIONS_PREF,
} from '@theia/qaap-shared-core/lib/common/qaap-project-memory-protocol';
import { isQaapContinueAfterLimitOn, QAAP_CONTINUE_AFTER_LIMIT_PREF } from '@theia/qaap-shared-core/lib/common/qaap-limit-resume';
import { MobileWorkHubGitSection } from './mobile-work-hub-git-section';
import { QaapDefaultBranchSyncClient } from './qaap-default-branch-sync-client';
import { QaapGitPreferencesClient } from './qaap-git-preferences-client';
import { MobileWorkHubProjectsSection, type MobileWorkHubProjectsSource } from './mobile-work-hub-projects-section';
import { QaapEnvVarsClient } from '@theia/qaap-shared-core/lib/common/qaap-environment-variables-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { QaapUserMcpConnectFlow } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-connect-flow';
import { QaapUserMcpService } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-service';
import { QaapRemoteSshClient } from '@theia/qaap-remote/lib/browser/qaap-remote-ssh-client';
import { QaapTenantEgressClient } from '@theia/qaap-shared-core/lib/common/qaap-tenant-egress-client';
import { createQaapWorkHubRightPanelGlyph } from './qaap-work-hub-right-panel-glyph';
import { resolveWorkHubAuxPanelForSettingsToggle } from './mobile-projects-execution-surface-tabs-ui';
import type { QaapWorkHubAuxPanel } from './qaap-work-hub-aux-panel';
import { MobileWorkHubActivityCalendar } from './mobile-work-hub-activity-calendar';
import { MobileWorkHubProfileOverview } from './mobile-work-hub-profile-overview';
import { UsageClient } from './usage-client';
import { computeQaapProfileInsights } from '../common/qaap-profile-insights';
import { collectQaapActivityTimestamps } from '../common/qaap-activity-calendar';
import {
    WORK_HUB_SETTINGS_DEFAULT_SECTION_ID,
    isWorkHubSettingsSectionVisible,
    parseWorkHubSettingsSectionQuery,
    workHubSettingsOpensContentFirst,
    resolveWorkHubSettingsSectionId,
} from '../common/qaap-work-hub-surface-redirects';
import { environment } from '@theia/core/lib/common';
import { createLucideSquareTerminalIcon, createModelContextProtocolIcon } from '@theia/qaap-adapters/lib/browser/qaap-lucide-icons';

/** How often, and how many times, the Profile asks again while the usage scan is still running. */
const PROFILE_TOKENS_RETRY_MS = 2000;
const PROFILE_TOKENS_MAX_ATTEMPTS = 30;

/** Work Hub AI Features sheet scopes Settings to this search term. */
export const WORK_HUB_AI_FEATURES_PREFERENCES_QUERY = 'ai-features';

const DEFAULT_WORK_HUB_SETTINGS_SIDEBAR_WIDTH = 262;
const MIN_WORK_HUB_SETTINGS_SIDEBAR_WIDTH = 180;
const MAX_WORK_HUB_SETTINGS_SIDEBAR_WIDTH = 420;
const CUSTOM_SETTINGS_SECTIONS = new Set([
    'general',
    'notifications',
    'profile',
    'cloud-devices',
    'appearance',
    'plan-usage',
    'agents',
    'mcp',
    'projects',
    'environment-variables',
    'memory',
    'git-sync',
    'skills',
    'servers',
    'keybindings',
]);

/** Settings → Projects (own section component: open projects and archived threads). */
const PROJECTS_SECTION_ID = 'projects';

/** Settings → Environment variables (own section component, not an embedded widget). */
const ENV_VARS_SECTION_ID = 'environment-variables';

/** Settings → Memory (own section component). */
const MEMORY_SECTION_ID = 'memory';

/** Settings → Git (the Sync group keeps the local default branch fast-forwarded; own section component). */
const DEFAULT_BRANCH_SECTION_ID = 'git-sync';
/** The section that exists only in the desktop app with the cloud handoff available (`QAAP_CLOUD_HANDOFF`). */
export const CLOUD_DEVICES_SECTION_ID = 'cloud-devices';

/** The section that exists only where the server enables remote SSH servers. */
const REMOTE_SERVERS_SECTION_ID = 'servers';
/** How long opening Settings waits for the Servers probe before showing the sheet without it. */
const REMOTE_SERVERS_PROBE_WAIT_MS = 1500;

export const EMBEDDED_AI_SETTINGS_WIDGET_IDS: Readonly<Record<string, string>> = {
    agents: 'qaap-harness-configuration-widget',
    mcp: 'ai-mcp-configuration-container-widget',
    skills: 'ai-skills-configuration-widget',
};

interface WorkHubSettingsSection {
    readonly id: string;
    readonly label: string;
    /** A codicon name, or a factory for an inline SVG icon (Lucide / MCP mark). */
    readonly icon: string | (() => SVGSVGElement);
    readonly query: string;
    /** Heading of the nav group this section opens; sections without one continue the previous group. */
    readonly group?: string;
}

/**
 * Work Hub owns a compact product settings shell, while the IDE keeps the
 * full Theia preferences editor. Queries are deliberately delegated to the
 * existing preferences widget so values, scopes and persistence stay intact.
 */
const WORK_HUB_SETTINGS_SECTIONS: readonly WorkHubSettingsSection[] = [
    // The Account group comes first; General (below) stays the section Settings opens on.
    {
        id: 'profile', label: nls.localize('qaap/workHubSettings/profile', 'Profile'), icon: 'account', query: '',
        group: nls.localize('qaap/workHubSettings/groupAccount', 'Account'),
    },
    // "Remote": the linked computers, runs on this computer or in the cloud. Desktop and web, only while the cloud handoff is
    // available (see `cloudSectionAvailable`). The id stays `cloud-devices`. Keywords: cloud, devices, handoff, remote, computer, phone.
    {
        id: CLOUD_DEVICES_SECTION_ID, label: nls.localize('qaap/workHubSettings/remote', 'Remote'), icon: 'remote',
        query: 'cloud devices handoff remote computer phone',
    },
    // Plan, renewal, card on file, invoices and cancellation (usage has its own view in the sidebar footer).
    { id: 'plan-usage', label: nls.localize('qaap/workHubSettings/billing', 'Billing'), icon: 'credit-card', query: '' },
    {
        id: 'general', label: nls.localize('qaap/workHubSettings/general', 'General'), icon: 'settings-gear', query: '',
        group: nls.localize('qaap/workHubSettings/groupApp', 'App'),
    },
    { id: 'notifications', label: nls.localize('qaap/workHubSettings/notifications', 'Notifications'), icon: 'bell', query: 'push alerts sound' },
    { id: 'appearance', label: nls.localize('qaap/workHubSettings/appearance', 'Appearance'), icon: 'symbol-color', query: 'workbench' },
    { id: PROJECTS_SECTION_ID, label: nls.localize('qaap/workHubSettings/projects', 'Projects'), icon: 'folder-library', query: '' },
    { id: 'keybindings', label: nls.localize('qaap/workHubSettings/keybindings', 'Keybindings'), icon: 'keyboard', query: '' },
    {
        id: 'agents', label: nls.localize('qaap/workHubSettings/agents', 'Harness'), icon: createLucideSquareTerminalIcon, query: 'Agents',
        group: nls.localize('qaap/workHubSettings/groupAgents', 'Agents'),
    },
    { id: 'mcp', label: nls.localize('qaap/workHubSettings/mcp', 'MCP'), icon: createModelContextProtocolIcon, query: 'MCP' },
    { id: MEMORY_SECTION_ID, label: nls.localize('qaap/workHubSettings/memory', 'Memory'), icon: 'note', query: '' },
    {
        id: ENV_VARS_SECTION_ID, label: nls.localize('qaap/workHubSettings/environmentVariables', 'Environment variables'),
        icon: 'symbol-variable', query: '',
    },
    { id: DEFAULT_BRANCH_SECTION_ID, label: nls.localize('qaap/workHubSettings/git', 'Git'), icon: 'git-branch', query: 'Git' },
    { id: 'skills', label: nls.localize('qaap/workHubSettings/skills', 'Skills'), icon: 'lightbulb', query: 'Skills' },
    // Only offered while the server answers for QAAP_REMOTE_SSH (see `remoteServersAvailable`).
    { id: 'servers', label: nls.localize('qaap/workHubSettings/servers', 'Servers'), icon: 'remote', query: '' },
];

/** Small heading that opens a group of Settings nav items (the Work Hub sidebar renders the same markup). */
function createWorkHubSettingsGroupLabel(label: string): HTMLElement {
    const heading = document.createElement('div');
    heading.className = 'theia-mobile-work-hub-settings-group-label';
    heading.setAttribute('role', 'presentation');
    heading.textContent = label;
    return heading;
}

/** What the Profile card shows for the signed-in account, the desktop GitHub credential, or nobody. */
export interface WorkHubProfileIdentity {
    readonly name: string;
    readonly detail: string;
    readonly avatarUrl?: string;
    readonly initials: string;
    readonly provider: 'github' | 'gitlab';
    /** The contribution graph only makes sense with an identity to attribute it to. */
    readonly showActivity: boolean;
}

export function resolveWorkHubProfileIdentity(
    user: QaapAuthUser | undefined,
    credential: QaapAuthSessionGithubCredential | undefined,
): WorkHubProfileIdentity {
    if (user) {
        return {
            name: user.name || user.login,
            detail: user.login ? `@${user.login}` : '',
            avatarUrl: user.avatarUrl,
            initials: qaapAuthUserInitials(user),
            provider: user.provider === 'gitlab' ? 'gitlab' : 'github',
            showActivity: true,
        };
    }
    if (credential) {
        const login = credential.user.login;
        return {
            name: credential.user.name || login,
            detail: credential.source === 'gh-cli'
                ? nls.localize('qaap/workHubSettings/profile/connectedViaGh', 'Connected through the GitHub CLI as {0}', login)
                : nls.localize('qaap/workHubSettings/profile/connectedViaCredential', 'Connected with your GitHub credential as {0}', login),
            avatarUrl: credential.user.avatarUrl,
            initials: qaapAuthUserInitials({ ...credential.user, provider: 'github' } as QaapAuthUser),
            provider: 'github',
            showActivity: true,
        };
    }
    return {
        name: nls.localize('qaap/workHubSettings/profile/notSignedIn', 'Not signed in'),
        detail: nls.localize('qaap/workHubSettings/profile/connectAccount', 'Connect a GitHub account to sync your profile.'),
        initials: '?',
        provider: 'github',
        showActivity: false,
    };
}

export function isWorkHubAiFeaturesPreferencesQuery(query?: string): boolean {
    return typeof query === 'string' && query.trim().toLowerCase() === WORK_HUB_AI_FEATURES_PREFERENCES_QUERY;
}

/** Structural contract of the Keybindings section, so the sheet does not import the panel class. */
export interface WorkHubKeybindingsPanelContract {
    render(host: HTMLElement): Disposable;
}

/** Opens the same Settings widget as the IDE, embedded in the Work Hub overlay. */
export class MobileWorkHubPreferencesSheet {

    readonly node: HTMLElement;
    protected readonly widgetHost: HTMLElement;
    protected readonly customContentHost: HTMLElement;
    protected readonly titleEl: HTMLElement;
    protected readonly restoreDefaultsButton: HTMLButtonElement;
    /** Right end of the content header: toggles the desktop right panel, as the chat header chevron does. */
    protected readonly auxPanelToggleButton: HTMLButtonElement;
    protected auxPanel: QaapWorkHubAuxPanel | undefined;
    protected auxPanelSubscription: Disposable = Disposable.NULL;
    protected readonly notificationSettings = new QaapWorkHubNotificationSettings();
    protected previewCompletionSound: QaapCompletionSound | undefined;
    protected keybindingsRender: Disposable | undefined;
    protected readonly settingsSearchInput: HTMLInputElement;
    protected readonly settingsNav: HTMLElement;
    protected readonly settingsSidebar: HTMLElement;
    protected readonly settingsLayout: HTMLElement;
    protected readonly settingsSidebarResizer: HTMLElement;
    protected readonly settingsSidebarCollapseButton: HTMLButtonElement;
    protected readonly settingsSidebarOpenButton: HTMLButtonElement;
    protected visible = false;
    protected settingsSidebarCollapsed = false;
    protected preferencesWidget: PreferencesWidget | undefined;
    protected activeSettingsSectionId = 'general';
    /** Repaints an open Appearance section when the mode changes elsewhere (the account menu's theme row). */
    protected appearanceModeSubscription: Disposable | undefined;
    protected widgetHostResizeObserver: ResizeObserver | undefined;
    protected windowResizeListener: (() => void) | undefined;
    protected settingsSidebarWidth = DEFAULT_WORK_HUB_SETTINGS_SIDEBAR_WIDTH;
    protected settingsSidebarResizePointerId: number | undefined;
    protected settingsSidebarResizeStartX = 0;
    protected settingsSidebarResizeStartWidth = DEFAULT_WORK_HUB_SETTINGS_SIDEBAR_WIDTH;
    protected billingSection: MobileWorkHubBillingSection | undefined;
    protected profileActivityRenderToken = 0;
    protected embeddedSettingsRenderToken = 0;
    protected embeddedSettingsWidget: Widget | undefined;
    protected userMcpSection: MobileWorkHubUserMcpSection | undefined;
    protected envVarsSection: MobileWorkHubEnvVarsSection | undefined;
    protected memorySection: MobileWorkHubMemorySection | undefined;
    protected defaultBranchSection: MobileWorkHubGitSection | undefined;
    protected projectsSection: MobileWorkHubProjectsSection | undefined;
    protected remoteServersSection: MobileWorkHubRemoteServersSection | undefined;
    /** `true` once the server said it serves remote SSH servers to this user (feature flag `QAAP_REMOTE_SSH`). */
    protected remoteServersAvailable = false;
    protected remoteServersProbe: Promise<void> | undefined;
    /** `true` once the desktop app said the cloud handoff is available: the "Cloud & devices" section is offered. */
    protected cloudSectionAvailable = false;
    protected cloudSectionProbe: Promise<void> | undefined;
    /** Cloud & devices → "Qaaq cloud account" (desktop only, `QAAP_CLOUD_HANDOFF`). */
    protected cloudLinkSection: MobileWorkHubCloudLinkSection | undefined;
    protected linkedDevicesSection: MobileWorkHubLinkedDevicesSection | undefined;
    protected settingsSidebarController: MobileWorkHubSessionsSidebar | undefined;

    protected readonly resolveWorkHubHost: (() => HTMLElement | undefined) | undefined;
    protected readonly resolveSettingsSidebar: (() => MobileWorkHubSessionsSidebar | undefined) | undefined;
    protected workHubRootWithSettings: HTMLElement | undefined;

    protected readonly onSettingsSidebarResizePointerDown = (ev: PointerEvent): void => {
        if (ev.pointerType === 'mouse' && ev.button !== 0) {
            return;
        }
        const bounds = this.getSettingsSidebarResizeBounds();
        this.settingsSidebarResizePointerId = ev.pointerId;
        this.settingsSidebarResizeStartX = ev.clientX;
        this.settingsSidebarResizeStartWidth = this.settingsSidebar.getBoundingClientRect().width;
        this.settingsSidebarWidth = Math.min(
            bounds.max,
            Math.max(bounds.min, this.settingsSidebarResizeStartWidth),
        );
        this.applySettingsSidebarWidth(this.settingsSidebarWidth, bounds);
        this.settingsSidebarResizer.classList.add('theia-mod-resizing');
        document.body.classList.add('theia-mod-work-hub-settings-resizing');
        document.addEventListener('pointermove', this.onSettingsSidebarResizePointerMove, { passive: false });
        document.addEventListener('pointerup', this.onSettingsSidebarResizePointerUp);
        document.addEventListener('pointercancel', this.onSettingsSidebarResizePointerUp);
        this.settingsSidebarResizer.setPointerCapture?.(ev.pointerId);
        ev.preventDefault();
    };

    protected readonly onSettingsSidebarResizePointerMove = (ev: PointerEvent): void => {
        if (ev.pointerId !== this.settingsSidebarResizePointerId) {
            return;
        }
        const bounds = this.getSettingsSidebarResizeBounds();
        const width = this.settingsSidebarResizeStartWidth + ev.clientX - this.settingsSidebarResizeStartX;
        this.settingsSidebarWidth = Math.min(bounds.max, Math.max(bounds.min, width));
        this.applySettingsSidebarWidth(this.settingsSidebarWidth, bounds);
        this.preferencesWidget && this.scheduleLayoutSync(this.preferencesWidget);
        ev.preventDefault();
    };

    protected readonly onSettingsSidebarResizePointerUp = (ev: PointerEvent): void => {
        if (this.settingsSidebarResizePointerId !== undefined && ev.pointerId !== this.settingsSidebarResizePointerId) {
            return;
        }
        this.stopSettingsSidebarResize();
    };

    protected readonly onSettingsSidebarResizeKeyDown = (ev: KeyboardEvent): void => {
        const bounds = this.getSettingsSidebarResizeBounds();
        const currentWidth = this.settingsSidebar.getBoundingClientRect().width;
        const step = ev.shiftKey ? 32 : 8;
        let width: number | undefined;
        if (ev.key === 'ArrowLeft') {
            width = currentWidth - step;
        } else if (ev.key === 'ArrowRight') {
            width = currentWidth + step;
        } else if (ev.key === 'Home') {
            width = bounds.min;
        } else if (ev.key === 'End') {
            width = bounds.max;
        }
        if (width === undefined) {
            return;
        }
        this.settingsSidebarWidth = Math.min(bounds.max, Math.max(bounds.min, width));
        this.applySettingsSidebarWidth(this.settingsSidebarWidth, bounds);
        this.preferencesWidget && this.scheduleLayoutSync(this.preferencesWidget);
        ev.preventDefault();
    };

    protected readonly onKeyDown = (ev: KeyboardEvent): void => {
        if (ev.key === 'Escape' && this.visible) {
            if (isWorkHubTheiaDialogOpen()) {
                return;
            }
            ev.stopPropagation();
            this.hide();
        }
    };

    constructor(
        protected readonly widgetManager: WidgetManager,
        protected readonly preferenceService?: PreferenceService,
        protected readonly appearanceModeService?: QaapAppearanceModeService,
        protected readonly themeService?: ThemeService,
        resolveWorkHubHost?: () => HTMLElement | undefined,
        resolveSettingsSidebar?: () => MobileWorkHubSessionsSidebar | undefined,
        protected readonly keybindingsPanel?: WorkHubKeybindingsPanelContract,
        protected readonly mcpFrontendService?: MCPFrontendService,
        /** Electron main's link service (desktop only); unbound in the browser, where the card never shows. */
        protected readonly cloudLinkService?: MobileWorkHubCloudLinkSectionOptions['service'],
        /** The Work Hub projects (Settings → Environment variables offers one entry per repository). */
        protected readonly loadProjects?: () => Promise<readonly MobileProjectEntry[]>,
        /** The automatic-handoff opt-in of the desktop backend (`QaapCloudHandoffService`); desktop only. */
        protected readonly autoHandoffSettings?: MobileWorkHubCloudLinkSectionOptions['autoHandoff'],
        /** The live Work Hub project list and archived threads (Settings → Projects); the section is hidden without it. */
        protected readonly projectsSource?: () => MobileWorkHubProjectsSource | undefined,
        /** Web / phone: the linked desktops (`QaapCloudHandoffService`), for Cloud & devices. */
        protected readonly linkedDevices?: MobileWorkHubLinkedDevicesSource,
        /** Electron main's desktop options (caffeinate, restart on update); unbound in the browser. */
        protected readonly desktopSettings?: QaapDesktopSettingsService,
        /** Transcript-overlay code theme service (Settings → Appearance "Code theme"); unbound outside the Work Hub DI graph. */
        protected readonly codeThemeService?: QaapCodeThemeService,
        /** Folder of the project the Work Hub header shows (Settings → Git lists it even without a card cwd). */
        protected readonly currentProjectCwd?: () => string | undefined,
    ) {
        this.resolveWorkHubHost = resolveWorkHubHost;
        this.resolveSettingsSidebar = resolveSettingsSidebar;
        this.node = document.createElement('div');
        this.node.className = 'theia-mobile-work-hub-preferences';
        this.appearanceModeSubscription = this.appearanceModeService?.onDidChangeMode(() => {
            if (this.activeSettingsSectionId === 'appearance') {
                this.renderCustomSettingsSection('appearance');
            }
        });
        this.node.setAttribute('role', 'dialog');
        this.node.setAttribute('aria-modal', 'true');
        this.node.setAttribute('aria-hidden', 'true');
        this.node.hidden = true;

        const backdrop = document.createElement('div');
        backdrop.className = 'theia-mobile-work-hub-preferences-backdrop';
        backdrop.addEventListener('click', () => this.hide());

        const sheet = document.createElement('section');
        sheet.className = 'theia-mobile-work-hub-preferences-sheet';

        const settingsLayout = document.createElement('div');
        settingsLayout.className = 'theia-mobile-work-hub-settings-layout';
        this.settingsLayout = settingsLayout;

        const sidebar = document.createElement('aside');
        sidebar.className = 'theia-mobile-work-hub-settings-sidebar';
        this.settingsSidebar = sidebar;

        const sidebarHeader = document.createElement('div');
        sidebarHeader.className = 'theia-mobile-work-hub-settings-sidebar-header';

        const backBtn = document.createElement('button');
        backBtn.type = 'button';
        backBtn.className = 'theia-mobile-work-hub-settings-back';
        backBtn.title = nls.localize('qaap/mobileProjects/backToProjects', 'Back to projects');
        backBtn.setAttribute('aria-label', backBtn.title);
        backBtn.innerHTML = '<span class="codicon codicon-chevron-left" aria-hidden="true"></span>'
            + `<span>${nls.localize('qaap/mobileProjects/back', 'Back')}</span>`;
        backBtn.addEventListener('click', () => this.hide());

        const collapseSidebarLabel = nls.localize(
            'qaap/workHubSettings/collapseSidebar',
            'Collapse settings sidebar',
        );
        const collapseSidebarButton = document.createElement('button');
        collapseSidebarButton.type = 'button';
        collapseSidebarButton.className = 'theia-mobile-work-hub-settings-sidebar-toggle codicon codicon-layout-sidebar-left-off';
        collapseSidebarButton.title = collapseSidebarLabel;
        collapseSidebarButton.setAttribute('aria-label', collapseSidebarLabel);
        collapseSidebarButton.setAttribute('aria-expanded', 'true');
        collapseSidebarButton.addEventListener('click', () => this.setSettingsSidebarCollapsed(true));
        this.settingsSidebarCollapseButton = collapseSidebarButton;
        sidebarHeader.append(backBtn, collapseSidebarButton);

        const searchLabel = document.createElement('label');
        searchLabel.className = 'theia-mobile-work-hub-settings-search';
        const searchIcon = document.createElement('span');
        searchIcon.className = 'codicon codicon-search';
        searchIcon.setAttribute('aria-hidden', 'true');
        const searchInput = document.createElement('input');
        searchInput.type = 'search';
        searchInput.placeholder = nls.localize('qaap/workHubSettings/searchPlaceholder', 'Search settings');
        searchInput.setAttribute('aria-label', nls.localize('qaap/workHubSettings/searchLabel', 'Search settings'));
        searchInput.addEventListener('input', () => {
            if (searchInput.readOnly) {
                return;
            }
            void this.handleSettingsSearch(searchInput.value);
        });
        this.settingsSearchInput = searchInput;
        searchLabel.append(searchIcon, searchInput);

        const settingsSectionLabel = document.createElement('div');
        settingsSectionLabel.className = 'theia-mobile-work-hub-settings-section-label';
        settingsSectionLabel.textContent = nls.localize('qaap/workHubSettings/sectionLabel', 'Settings');

        const settingsNav = document.createElement('nav');
        settingsNav.className = 'theia-mobile-work-hub-settings-nav';
        settingsNav.setAttribute('aria-label', nls.localize('qaap/workHubSettings/navigationLabel', 'Work Hub settings sections'));
        this.settingsNav = settingsNav;
        settingsSectionLabel.hidden = true;
        this.populateSettingsNav();
        void this.probeRemoteServers();
        void this.probeCloudSection();

        sidebar.append(sidebarHeader, searchLabel, settingsSectionLabel, settingsNav);

        const sidebarResizer = document.createElement('div');
        sidebarResizer.className = 'theia-mobile-work-hub-settings-sidebar-resizer';
        sidebarResizer.setAttribute('role', 'separator');
        sidebarResizer.setAttribute('aria-orientation', 'vertical');
        sidebarResizer.setAttribute('aria-label', nls.localize(
            'qaap/workHubSettings/resizeSidebar',
            'Resize settings sidebar',
        ));
        sidebarResizer.setAttribute('aria-valuemin', String(MIN_WORK_HUB_SETTINGS_SIDEBAR_WIDTH));
        sidebarResizer.setAttribute('aria-valuemax', String(MAX_WORK_HUB_SETTINGS_SIDEBAR_WIDTH));
        sidebarResizer.tabIndex = 0;
        sidebarResizer.addEventListener('pointerdown', this.onSettingsSidebarResizePointerDown);
        sidebarResizer.addEventListener('keydown', this.onSettingsSidebarResizeKeyDown);
        this.settingsSidebarResizer = sidebarResizer;

        const content = document.createElement('main');
        content.className = 'theia-mobile-work-hub-settings-content';

        const header = document.createElement('header');
        header.className = 'theia-mobile-work-hub-settings-content-header';

        const title = document.createElement('h1');
        title.className = 'theia-mobile-work-hub-preferences-title';
        title.textContent = this.getSettingsSection('general').label;
        this.titleEl = title;

        const crumb = document.createElement('span');
        crumb.className = 'theia-mobile-work-hub-settings-crumb';
        crumb.textContent = nls.localize('qaap/workHubSettings/crumbSettings', 'Settings');
        const crumbSeparator = document.createElement('span');
        crumbSeparator.className = 'theia-mobile-work-hub-settings-crumb-separator';
        crumbSeparator.setAttribute('aria-hidden', 'true');
        crumbSeparator.textContent = '/';
        this.restoreDefaultsButton = this.createRestoreDefaultsButton();

        const openSidebarLabel = nls.localize(
            'qaap/workHubSettings/openSidebar',
            'Open settings sidebar',
        );
        const openSidebarButton = document.createElement('button');
        openSidebarButton.type = 'button';
        openSidebarButton.className = 'theia-mobile-work-hub-settings-sidebar-toggle theia-mobile-work-hub-settings-sidebar-toggle-open codicon codicon-layout-sidebar-left';
        openSidebarButton.title = openSidebarLabel;
        openSidebarButton.setAttribute('aria-label', openSidebarLabel);
        openSidebarButton.setAttribute('aria-expanded', 'false');
        openSidebarButton.hidden = true;
        openSidebarButton.addEventListener('click', () => this.setSettingsSidebarCollapsed(false));
        this.settingsSidebarOpenButton = openSidebarButton;

        const auxPanelToggleButton = document.createElement('button');
        auxPanelToggleButton.type = 'button';
        auxPanelToggleButton.className = 'theia-mobile-work-hub-settings-aux-toggle';
        auxPanelToggleButton.hidden = true;
        auxPanelToggleButton.append(createQaapWorkHubRightPanelGlyph());
        auxPanelToggleButton.addEventListener('click', () => {
            resolveWorkHubAuxPanelForSettingsToggle()?.toggle();
            this.refreshAuxPanelToggle();
        });
        this.auxPanelToggleButton = auxPanelToggleButton;

        header.append(openSidebarButton, crumb, crumbSeparator, title, this.restoreDefaultsButton, auxPanelToggleButton);

        this.widgetHost = document.createElement('div');
        this.widgetHost.className = 'theia-mobile-work-hub-preferences-widget-host';

        this.customContentHost = document.createElement('div');
        this.customContentHost.className = 'theia-mobile-work-hub-settings-custom-content';
        this.customContentHost.hidden = true;

        content.append(header, this.customContentHost, this.widgetHost);
        // Settings navigation is owned by the shared Work Hub sidebar used by
        // Chat and Pull Requests. Keep only the content surface in this sheet.
        settingsLayout.append(content);
        sheet.append(settingsLayout);
        this.node.append(backdrop, sheet);
    }

    isVisible(): boolean {
        return this.visible;
    }

    async show(query?: string): Promise<void> {
        // Give the Servers probe a short head start (it normally settled when the sheet was built), but never let a
        // slow control plane hold Settings: the Servers entry is added later if the answer arrives after this.
        await Promise.race([
            this.probeRemoteServers(),
            this.probeCloudSection(),
            new Promise<void>(resolve => setTimeout(resolve, REMOTE_SERVERS_PROBE_WAIT_MS)),
        ]);
        const widget = await this.widgetManager.getOrCreateWidget<PreferencesWidget>(PreferencesWidget.ID);
        this.preferencesWidget = widget;
        const workHubHost = this.resolveWorkHubHost?.();
        const mountHost = workHubHost?.isConnected ? workHubHost : document.body;
        if (this.node.parentElement !== mountHost) {
            mountHost.appendChild(this.node);
        }
        const inline = mountHost !== document.body;
        const workHubRoot = mountHost.closest<HTMLElement>('.theia-mobile-projects') ?? undefined;
        if (this.workHubRootWithSettings && this.workHubRootWithSettings !== workHubRoot) {
            this.workHubRootWithSettings.classList.remove('theia-mod-work-hub-settings-active');
        }
        this.workHubRootWithSettings = workHubRoot;
        workHubRoot?.classList.toggle('theia-mod-work-hub-settings-active', inline);
        this.node.classList.toggle('theia-mod-work-hub-inline', inline);
        this.node.setAttribute('aria-modal', inline ? 'false' : 'true');
        // Phones: a section deep link (Billing, ...) starts with the navigation collapsed; desktop and plain queries keep it open.
        const narrowSectionDeepLink = workHubSettingsOpensContentFirst(query, matchesMobileNarrowViewport());
        this.settingsSidebarCollapsed = false;
        this.settingsLayout.classList.remove('theia-mod-sidebar-collapsed');
        this.settingsSidebarOpenButton.hidden = true;
        this.settingsSidebarController = inline ? this.resolveSettingsSidebar?.() : undefined;
        const section = this.resolveSettingsSection(query);
        this.activeSettingsSectionId = section.id;
        this.titleEl.textContent = section.label;
        this.settingsSearchInput.value = this.isCustomSettingsSection(section.id)
            ? ''
            : (typeof query === 'string' ? query : section.query);
        this.updateSettingsNavigation();
        this.node.hidden = false;
        this.node.classList.add('theia-mod-visible');
        this.node.setAttribute('aria-hidden', 'false');
        this.visible = true;
        this.refreshAuxPanelToggle();
        if (narrowSectionDeepLink) {
            // A phone opened on a section (Billing, ...) shows the content first. The drawer is never shown, so there is no
            // open-then-close flash; the open control shows it through the same path as before (showSettings).
            this.setSettingsSidebarCollapsed(true);
        } else {
            this.settingsSidebarController?.showSettings(this.createSettingsSidebarOptions());
        }
        const renderedSidebarWidth = this.settingsSidebar.getBoundingClientRect().width;
        if (renderedSidebarWidth > 0) {
            this.settingsSidebarWidth = renderedSidebarWidth;
        }
        this.applySettingsSidebarWidth(this.settingsSidebarWidth);
        document.addEventListener('keydown', this.onKeyDown, true);
        // Settings can already be open (switching to Billing from another section): never stack a second resize listener.
        if (this.windowResizeListener) {
            window.removeEventListener('resize', this.windowResizeListener);
        }
        this.windowResizeListener = () => {
            const activeWidget = this.embeddedSettingsWidget ?? this.preferencesWidget;
            if (activeWidget) {
                this.scheduleLayoutSync(activeWidget);
            }
        };
        window.addEventListener('resize', this.windowResizeListener, { passive: true });
        this.observeWidgetHostResize(widget, this.widgetHost);
        this.scheduleLayoutSync(widget);
        await animationFrame(2);
        if (this.visible) {
                if (this.isCustomSettingsSection(section.id)) {
                this.showCustomSettingsSection(section.id);
            } else {
                await this.showPreferencesSectionFiltered(widget, typeof query === 'string' ? query : section.query);
            }
        }
        if (this.visible) {
            this.scheduleLayoutSync(widget);
        }
    }

    hide(): void {
        if (!this.visible) {
            return;
        }
        this.stopSettingsSidebarResize();
        if (this.windowResizeListener) {
            window.removeEventListener('resize', this.windowResizeListener);
            this.windowResizeListener = undefined;
        }
        this.unobserveWidgetHostResize();
        this.widgetHost.classList.remove(WORK_HUB_PREFERENCES_APPLYING_QUERY_CLASS);
        void this.preferencesWidget?.setSearchTerm('');
        this.settingsSearchInput.value = '';
        this.activeSettingsSectionId = 'general';
        this.updateSettingsNavigation();
        this.disposeKeybindingsRender();
        this.disposeProjectsSection();
        this.detachWidget();
        this.detachEmbeddedSettingsWidget();
        this.settingsSidebarController?.hide();
        this.settingsSidebarController = undefined;
        this.customContentHost.classList.remove('theia-mod-embedded-settings');
        this.node.classList.remove('theia-mod-visible');
        this.node.hidden = true;
        this.node.setAttribute('aria-hidden', 'true');
        this.workHubRootWithSettings?.classList.remove('theia-mod-work-hub-settings-active');
        this.workHubRootWithSettings = undefined;
        this.visible = false;
        document.removeEventListener('keydown', this.onKeyDown, true);
    }

    dispose(): void {
        this.unobserveWidgetHostResize();
        this.auxPanelSubscription.dispose();
        this.userMcpSection?.dispose();
        this.userMcpSection = undefined;
        this.envVarsSection?.dispose();
        this.envVarsSection = undefined;
        this.memorySection?.dispose();
        this.memorySection = undefined;
        this.defaultBranchSection?.dispose();
        this.defaultBranchSection = undefined;
        this.billingSection?.dispose();
        this.billingSection = undefined;
        this.projectsSection?.dispose();
        this.projectsSection = undefined;
        this.remoteServersSection?.dispose();
        this.remoteServersSection = undefined;
        this.disposeCloudLinkSection();
        this.appearanceModeSubscription?.dispose();
        this.appearanceModeSubscription = undefined;
        this.hide();
        this.node.remove();
    }

    /**
     * Finds the desktop right panel and follows its open state. The toggle is shown only where a right
     * panel applies (desktop layout); the panel's own change event keeps its `aria-expanded` live.
     */
    protected refreshAuxPanelToggle(): void {
        const panel = resolveWorkHubAuxPanelForSettingsToggle();
        if (panel !== this.auxPanel) {
            this.auxPanelSubscription.dispose();
            this.auxPanel = panel;
            this.auxPanelSubscription = panel?.onDidChangeOpenState(() => this.updateAuxPanelToggle()) ?? Disposable.NULL;
        }
        this.updateAuxPanelToggle();
    }

    protected updateAuxPanelToggle(): void {
        const panel = this.auxPanel;
        this.auxPanelToggleButton.hidden = !panel;
        if (!panel) {
            return;
        }
        const label = nls.localize('qaap/workHubAuxPanel/toggle', 'Toggle views panel');
        this.auxPanelToggleButton.title = label;
        this.auxPanelToggleButton.setAttribute('aria-label', label);
        this.auxPanelToggleButton.setAttribute('aria-expanded', String(panel.isOpen));
    }

    /** The servers of the `ai-features.mcp.mcpServers` preference (name and address), so Recommended can mark them installed. */
    protected localMcpServers(): Array<{ name: string; url?: string; label: string; plugin: boolean }> {
        const value = this.preferenceService?.get<Record<string, { serverUrl?: unknown } | undefined>>('ai-features.mcp.mcpServers');
        if (!value || typeof value !== 'object') {
            return [];
        }
        return Object.entries(value).map(([name, server]) => ({
            name,
            label: resolveMcpMarketplacePlugin(name)?.name ?? name,
            plugin: !!resolveMcpMarketplacePlugin(name) || QAAP_MCP_MARKETPLACE_PLUGINS.some(plugin => plugin.slug === name),
            ...(typeof server?.serverUrl === 'string' ? { url: server.serverUrl } : {}),
        }));
    }

    /** Deletes one server from `ai-features.mcp.mcpServers`, the same write the upstream widget's Delete button does. */
    protected async removeLocalMcpServer(name: string): Promise<void> {
        const preferenceService = this.preferenceService;
        if (!preferenceService) {
            return;
        }
        const current = preferenceService.get<Record<string, object>>('ai-features.mcp.mcpServers', { fallback: {} });
        const next = { ...current };
        delete next[name];
        await preferenceService.set('ai-features.mcp.mcpServers', next, PreferenceScope.User);
    }

    /** The upstream MCP card of one server in the embedded settings widget, matched by its name. */
    protected findUpstreamMcpServerCard(slug: string): HTMLElement | undefined {
        return Array.from(this.customContentHost.querySelectorAll<HTMLElement>('.mcp-server-card'))
            .find(card => card.querySelector('.mcp-server-name')?.firstChild?.textContent?.trim() === slug);
    }

    protected attachWidget(widget: PreferencesWidget): void {
        if (!this.widgetHost.isConnected) {
            return;
        }
        if (widget.isAttached && widget.node.parentElement !== this.widgetHost) {
            UnsafeWidgetUtilities.detach(widget);
        }
        if (!widget.isAttached) {
            UnsafeWidgetUtilities.attach(widget, this.widgetHost);
        } else if (widget.node.parentElement !== this.widgetHost) {
            this.widgetHost.appendChild(widget.node);
        }
        widget.node.classList.add('theia-mobile-work-hub-preferences-embed');
        widget.node.style.flex = '1 1 auto';
        widget.node.style.minHeight = '0';
        widget.node.style.height = '100%';
        widget.node.style.width = '100%';
        if (widget.isHidden) {
            widget.show();
        }
        widget.update();
    }

    /** Desktop (Electron) is the only runtime that hides sections, see `isWorkHubSettingsSectionVisible`. */
    protected isDesktopSettingsRuntime(): boolean {
        return environment.electron.is();
    }

    /** (Re)builds this sheet's own navigation from the sections visible now. */
    protected populateSettingsNav(): void {
        const settingsNav = this.settingsNav;
        settingsNav.replaceChildren();
        for (const section of this.getVisibleSettingsSections()) {
            if (section.group) {
                settingsNav.append(createWorkHubSettingsGroupLabel(section.group));
            }
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'theia-mobile-work-hub-settings-nav-item';
            item.dataset.qaapSettingsSection = section.id;
            item.title = section.label;
            item.setAttribute('aria-label', section.label);
            const navIcon: Element = typeof section.icon === 'string' ? document.createElement('span') : section.icon();
            if (typeof section.icon === 'string') {
                navIcon.classList.add('codicon', `codicon-${section.icon}`);
            }
            navIcon.setAttribute('aria-hidden', 'true');
            const navLabel = document.createElement('span');
            navLabel.textContent = section.label;
            item.append(navIcon, navLabel);
            item.addEventListener('click', () => { void this.selectSettingsSection(section); });
            settingsNav.append(item);
        }
        // On desktop the visible menu is the Work Hub sessions sidebar: a section that appears after it rendered
        // (a probe answering late) must be drawn there as well.
        this.settingsSidebarController?.refreshSettingsSections();
    }

    /**
     * Asks the control plane once whether remote SSH servers are enabled for this user; the answer adds the Servers
     * section. Started when the sheet is built, so it has settled long before Settings is opened.
     */
    protected probeRemoteServers(): Promise<void> {
        this.remoteServersProbe ??= this.createRemoteSshClient().isAvailable().then(available => {
            if (available && !this.remoteServersAvailable) {
                this.remoteServersAvailable = true;
                this.populateSettingsNav();
                this.updateSettingsNavigation();
            }
        });
        return this.remoteServersProbe;
    }

    /** Asks Electron main once whether the cloud handoff is enabled; the answer adds the "Cloud & devices" section. */
    protected probeCloudSection(): Promise<void> {
        if (!this.isDesktopSettingsRuntime()) {
            // The web / phone: offered once the cloud answers the list of linked computers (the handoff is on there).
            if (!this.linkedDevices) {
                return Promise.resolve();
            }
            this.cloudSectionProbe ??= this.linkedDevices.refresh().then(devices => {
                if (devices && !this.cloudSectionAvailable) {
                    this.cloudSectionAvailable = true;
                    this.populateSettingsNav();
                    this.updateSettingsNavigation();
                }
            }).catch(() => { this.cloudSectionProbe = undefined; });
            return this.cloudSectionProbe;
        }
        if (!this.cloudLinkService) {
            return Promise.resolve();
        }
        this.cloudSectionProbe ??= this.cloudLinkService.getStatus().then(status => {
            if (status.enabled && !this.cloudSectionAvailable) {
                this.cloudSectionAvailable = true;
                this.populateSettingsNav();
                this.updateSettingsNavigation();
            }
        }).catch(() => {
            // A failed answer (IPC not ready yet) is not final: the next Settings open asks again.
            this.cloudSectionProbe = undefined;
        });
        return this.cloudSectionProbe;
    }

    protected createRemoteSshClient(): QaapRemoteSshClient {
        return new QaapRemoteSshClient();
    }

    protected getVisibleSettingsSections(): readonly WorkHubSettingsSection[] {
        const desktop = this.isDesktopSettingsRuntime();
        return WORK_HUB_SETTINGS_SECTIONS.filter(section => isWorkHubSettingsSectionVisible(section.id, desktop)
            && (section.id !== PROJECTS_SECTION_ID || !!this.projectsSource)
            && (section.id !== REMOTE_SERVERS_SECTION_ID || this.remoteServersAvailable)
            && (section.id !== CLOUD_DEVICES_SECTION_ID || this.cloudSectionAvailable));
    }

    protected getSettingsSection(id: string): WorkHubSettingsSection {
        const resolved = resolveWorkHubSettingsSectionId(id, this.isDesktopSettingsRuntime());
        const hidden = (resolved === REMOTE_SERVERS_SECTION_ID && !this.remoteServersAvailable)
            || (resolved === CLOUD_DEVICES_SECTION_ID && !this.cloudSectionAvailable);
        const sectionId = hidden ? WORK_HUB_SETTINGS_DEFAULT_SECTION_ID : resolved;
        return WORK_HUB_SETTINGS_SECTIONS.find(section => section.id === sectionId)
            ?? WORK_HUB_SETTINGS_SECTIONS.find(section => section.id === WORK_HUB_SETTINGS_DEFAULT_SECTION_ID)
            ?? WORK_HUB_SETTINGS_SECTIONS[0];
    }

    protected getSettingsSidebarResizeBounds(): { min: number; max: number } {
        const layoutWidth = this.settingsLayout.getBoundingClientRect().width;
        const min = Math.min(
            MIN_WORK_HUB_SETTINGS_SIDEBAR_WIDTH,
            Math.max(150, Math.floor(layoutWidth - 180)),
        );
        const max = Math.max(
            min,
            Math.min(MAX_WORK_HUB_SETTINGS_SIDEBAR_WIDTH, Math.floor(layoutWidth - 140)),
        );
        this.settingsSidebarResizer.setAttribute('aria-valuemin', String(min));
        this.settingsSidebarResizer.setAttribute('aria-valuemax', String(max));
        return { min, max };
    }

    protected applySettingsSidebarWidth(
        width: number,
        bounds = this.getSettingsSidebarResizeBounds(),
    ): void {
        const clampedWidth = Math.min(bounds.max, Math.max(bounds.min, width));
        this.settingsSidebarWidth = clampedWidth;
        this.settingsLayout.style.setProperty(
            '--qaap-work-hub-settings-sidebar-width',
            `${Math.round(clampedWidth)}px`,
        );
        this.settingsSidebarResizer.setAttribute('aria-valuenow', String(Math.round(clampedWidth)));
    }

    protected setSettingsSidebarCollapsed(collapsed: boolean): void {
        this.settingsSidebarCollapsed = collapsed;
        this.settingsLayout.classList.toggle('theia-mod-sidebar-collapsed', collapsed);
        this.settingsSidebar.setAttribute('aria-hidden', String(collapsed));
        this.settingsSidebarCollapseButton.setAttribute('aria-expanded', String(!collapsed));
        this.settingsSidebarOpenButton.setAttribute('aria-expanded', String(!collapsed));
        this.settingsSidebarCollapseButton.hidden = collapsed;
        this.settingsSidebarOpenButton.hidden = !collapsed;
        if (collapsed) {
            this.settingsSidebarController?.hide();
        } else {
            this.settingsSidebarController?.showSettings(this.createSettingsSidebarOptions());
        }
        if (collapsed) {
            this.stopSettingsSidebarResize();
            this.settingsSidebarOpenButton.focus();
        } else {
            this.settingsSidebarCollapseButton.focus();
        }
        if (this.visible && this.preferencesWidget) {
            this.scheduleLayoutSync(this.preferencesWidget);
        }
    }

    protected createSettingsSidebarOptions(): MobileWorkHubSettingsSidebarOptions {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const sheet = this;
        return {
            // A getter: a probe that settles after Settings opened (Cloud & devices, Servers) must reach the sidebar too.
            get sections(): readonly WorkHubSettingsSection[] { return sheet.getVisibleSettingsSections(); },
            activeSectionId: () => this.activeSettingsSectionId,
            searchValue: () => this.settingsSearchInput.value,
            searchReadOnly: () => this.settingsSearchInput.readOnly,
            onBack: () => {
                // Back exits Settings to the parent Work Hub sidebar. Keep a reference before
                // hide() clears the controller and restores the normal sidebar mode afterwards.
                const sidebar = this.settingsSidebarController;
                this.hide();
                if (sidebar) {
                    sidebar.showSessions();
                    sidebar.show();
                }
            },
            onClose: () => this.setSettingsSidebarCollapsed(true),
            onSectionSelected: sectionId => {
                void this.selectSettingsSection(this.getSettingsSection(sectionId));
            },
            onSearch: query => {
                this.settingsSearchInput.value = query;
                void this.handleSettingsSearch(query);
            },
        };
    }

    protected stopSettingsSidebarResize(): void {
        if (this.settingsSidebarResizePointerId !== undefined
            && this.settingsSidebarResizer.hasPointerCapture(this.settingsSidebarResizePointerId)) {
            this.settingsSidebarResizer.releasePointerCapture(this.settingsSidebarResizePointerId);
        }
        this.settingsSidebarResizePointerId = undefined;
        this.settingsSidebarResizer.classList.remove('theia-mod-resizing');
        document.body.classList.remove('theia-mod-work-hub-settings-resizing');
        document.removeEventListener('pointermove', this.onSettingsSidebarResizePointerMove);
        document.removeEventListener('pointerup', this.onSettingsSidebarResizePointerUp);
        document.removeEventListener('pointercancel', this.onSettingsSidebarResizePointerUp);
    }

    protected resolveSettingsSection(query?: string): WorkHubSettingsSection {
        if (isWorkHubAiFeaturesPreferencesQuery(query)) {
            return this.getSettingsSection('agents');
        }
        const sectionId = parseWorkHubSettingsSectionQuery(query);
        if (sectionId) {
            return this.getSettingsSection(sectionId);
        }
        if (typeof query === 'string' && query.trim()) {
            return {
                id: 'search',
                label: nls.localize('qaap/workHubSettings/searchResults', 'Search results'),
                icon: 'search',
                query: query.trim(),
            };
        }
        return this.getSettingsSection('general');
    }

    protected updateSettingsNavigation(): void {
        this.restoreDefaultsButton.hidden = this.activeSettingsSectionId !== 'general';
        for (const item of this.settingsNav.querySelectorAll<HTMLButtonElement>('[data-qaap-settings-section]')) {
            const selected = item.dataset.qaapSettingsSection === this.activeSettingsSectionId;
            item.classList.toggle('theia-mod-selected', selected);
            item.setAttribute('aria-current', selected ? 'page' : 'false');
        }
        // The visible menu on desktop is rendered by the Work Hub sessions sidebar, not by
        // this sheet's own (unmounted) nav: keep its selection in sync too.
        this.settingsSidebarController?.refreshSettingsNavigation();
    }

    protected async selectSettingsSection(section: WorkHubSettingsSection): Promise<void> {
        this.activeSettingsSectionId = section.id;
        this.titleEl.textContent = section.label;
        this.settingsSearchInput.value = this.isCustomSettingsSection(section.id) ? '' : section.query;
        this.updateSettingsNavigation();
        if (this.visible && this.preferencesWidget) {
            if (this.isCustomSettingsSection(section.id)) {
                this.showCustomSettingsSection(section.id);
            } else {
                await this.showPreferencesSectionFiltered(this.preferencesWidget, section.query);
            }
        }
    }

    protected isCustomSettingsSection(sectionId: string): boolean {
        return CUSTOM_SETTINGS_SECTIONS.has(sectionId);
    }

    protected showPreferencesSection(widget: PreferencesWidget): void {
        this.disposeKeybindingsRender();
        this.detachEmbeddedSettingsWidget();
        this.customContentHost.hidden = true;
        this.customContentHost.classList.remove('theia-mod-embedded-settings');
        this.widgetHost.hidden = false;
        this.attachWidget(widget);
        this.observeWidgetHostResize(widget, this.widgetHost);
    }

    /**
     * Attaches the preferences widget and applies the section query. The host is covered until the
     * filter has taken effect, so the unfiltered editor (Commonly Used, files.*, editor.*) never shows.
     */
    protected async showPreferencesSectionFiltered(widget: PreferencesWidget, query: string): Promise<void> {
        this.widgetHost.classList.add(WORK_HUB_PREFERENCES_APPLYING_QUERY_CLASS);
        try {
            this.showPreferencesSection(widget);
            await this.applyPreferencesQuery(widget, query);
        } finally {
            this.widgetHost.classList.remove(WORK_HUB_PREFERENCES_APPLYING_QUERY_CLASS);
        }
    }

    protected showCustomSettingsSection(sectionId: string): void {
        this.disposeKeybindingsRender();
        this.detachWidget();
        this.detachEmbeddedSettingsWidget();
        this.widgetHost.hidden = true;
        this.customContentHost.hidden = false;
        const embeddedWidgetId = EMBEDDED_AI_SETTINGS_WIDGET_IDS[sectionId];
        this.customContentHost.classList.toggle('theia-mod-embedded-settings', !!embeddedWidgetId);
        if (embeddedWidgetId) {
            void this.showEmbeddedSettingsSection(sectionId, embeddedWidgetId);
            return;
        }
        this.renderCustomSettingsSection(sectionId);
    }

    protected async showEmbeddedSettingsSection(sectionId: string, widgetId: string): Promise<void> {
        const token = ++this.embeddedSettingsRenderToken;
        const panel = this.createCustomPanel();
        panel.classList.add('theia-mobile-work-hub-settings-embedded-panel');
        this.customContentHost.replaceChildren(panel);
        if (sectionId === 'mcp') {
            // The whole panel scrolls: the server list can be taller than the screen (see `.theia-mod-mcp`).
            panel.classList.add('theia-mod-mcp');
            // The user's remote servers (the gateway's) come first: states, sign-in, policy and the add form.
            this.userMcpSection?.dispose();
            this.userMcpSection = new MobileWorkHubUserMcpSection({
                service: QaapUserMcpService.shared,
                connectFlow: new QaapUserMcpConnectFlow(QaapUserMcpService.shared.client),
                egress: new QaapTenantEgressClient(),
                localServers: () => this.localMcpServers(),
                removeLocalServer: name => this.removeLocalMcpServer(name),
                onDidChangeLocalServers: listener => this.preferenceService?.onPreferenceChanged(event => {
                    if (event.preferenceName === 'ai-features.mcp.mcpServers') {
                        listener();
                    }
                }) ?? Disposable.NULL,
            });
            panel.append(this.userMcpSection.node);
            void this.userMcpSection.show();
        }
        try {
            const widget = await this.widgetManager.getOrCreateWidget<Widget>(widgetId, {
                id: `qaap-work-hub-settings-${sectionId}`,
            });
            if (!this.visible || token !== this.embeddedSettingsRenderToken
                || this.activeSettingsSectionId !== sectionId) {
                return;
            }
            this.embeddedSettingsWidget = widget;
            if (widget.isAttached) {
                UnsafeWidgetUtilities.detach(widget);
            }
            UnsafeWidgetUtilities.attach(widget, panel);
            widget.node.classList.add('theia-mobile-work-hub-settings-embedded-widget');
            widget.node.style.flex = '1 1 auto';
            widget.node.style.minHeight = '0';
            widget.node.style.height = '100%';
            widget.node.style.width = '100%';
            if (widget.isHidden) {
                widget.show();
            }
            widget.update();
            this.observeWidgetHostResize(widget, this.customContentHost);
            this.scheduleLayoutSync(widget);
        } catch {
            if (token === this.embeddedSettingsRenderToken) {
                // Say so instead of leaving an empty page that looks like it is still loading.
                const error = document.createElement('p');
                error.className = 'theia-mobile-work-hub-settings-section-error';
                error.setAttribute('role', 'alert');
                error.textContent = nls.localize('qaap/workHubSettings/sectionFailed', 'This section could not be opened.');
                const retry = document.createElement('button');
                retry.type = 'button';
                retry.className = 'theia-button secondary theia-mobile-work-hub-settings-section-retry';
                retry.textContent = nls.localizeByDefault('Retry');
                retry.addEventListener('click', () => { void this.showEmbeddedSettingsSection(sectionId, widgetId); });
                this.customContentHost.replaceChildren(error, retry);
            }
        }
    }

    protected renderCustomSettingsSection(sectionId: string): void {
        this.customContentHost.replaceChildren();
        if (sectionId !== PROJECTS_SECTION_ID) {
            // Leaving Projects stops its live subscription (the section is rebuilt when it is shown again).
            this.disposeProjectsSection();
        }
        if (sectionId !== CLOUD_DEVICES_SECTION_ID) {
            // A pending link flow survives a repaint of this section, not leaving it.
            this.disposeCloudLinkSection();
        }
        switch (sectionId) {
            case 'profile':
                this.renderProfileSection();
                break;
            case CLOUD_DEVICES_SECTION_ID:
                this.renderCloudDevicesSection();
                break;
            case 'appearance':
                this.renderAppearanceSection();
                break;
            case 'plan-usage':
                this.renderPlanUsageSection();
                break;
            case 'agents':
            case 'mcp':
            case 'skills':
                break;
            case REMOTE_SERVERS_SECTION_ID:
                this.renderRemoteServersSection();
                break;
            case PROJECTS_SECTION_ID:
                this.renderProjectsSection();
                break;
            case MEMORY_SECTION_ID:
                this.renderMemorySection();
                break;
            case ENV_VARS_SECTION_ID:
                this.renderEnvVarsSection();
                break;
            case DEFAULT_BRANCH_SECTION_ID:
                this.renderDefaultBranchSection();
                break;
            case 'keybindings':
                this.renderKeybindingsSection();
                break;
            case 'notifications':
                this.renderNotificationsSection();
                break;
            case 'general':
            default:
                this.renderGeneralSection();
                break;
        }
    }

    protected async handleSettingsSearch(value: string): Promise<void> {
        const query = value.trim();
        if (!query) {
            await this.selectSettingsSection(this.getSettingsSection('general'));
            return;
        }
        this.activeSettingsSectionId = 'search';
        this.titleEl.textContent = nls.localize('qaap/workHubSettings/searchResults', 'Search results');
        this.updateSettingsNavigation();
        if (this.visible && this.preferencesWidget) {
            this.showPreferencesSection(this.preferencesWidget);
            await this.applyWorkHubSearch(query);
        }
    }

    protected async applyWorkHubSearch(value: string): Promise<void> {
        if (!this.visible || !this.preferencesWidget) {
            return;
        }
        await this.preferenceService?.ready;
        await this.preferencesWidget.setSearchTerm(value);
        this.scheduleLayoutSync(this.preferencesWidget);
    }

    protected disposeProjectsSection(): void {
        this.projectsSection?.dispose();
        this.projectsSection = undefined;
    }

    protected renderProjectsSection(): void {
        const panel = this.createCustomPanel();
        this.projectsSection?.dispose();
        const source = this.projectsSource?.();
        if (!source) {
            this.projectsSection = undefined;
            this.customContentHost.replaceChildren(panel);
            return;
        }
        this.projectsSection = new MobileWorkHubProjectsSection({ source });
        panel.append(this.projectsSection.node);
        this.customContentHost.replaceChildren(panel);
        void this.projectsSection.show();
    }

    protected renderEnvVarsSection(): void {
        // A plain custom panel: the custom-content host around it scrolls (like General), so no touch-scroll class is needed.
        const panel = this.createCustomPanel();
        this.envVarsSection?.dispose();
        this.envVarsSection = new MobileWorkHubEnvVarsSection({
            client: new QaapEnvVarsClient(),
            loadProjects: async () => this.loadProjects ? toMobileWorkHubEnvVarsProjects(await this.loadProjects()) : [],
        });
        panel.append(this.envVarsSection.node);
        this.customContentHost.replaceChildren(panel);
        void this.envVarsSection.show();
    }

    protected renderMemorySection(): void {
        const panel = this.createCustomPanel();
        const preferences = this.preferenceService;
        // User scope: the backend reads the person's own settings, never a project's.
        const toggle = (preference: string, title: string, description: string): HTMLElement => this.createSettingsRow(title, description,
            this.createToggle(isQaapMemoryPreferenceOn(preferences?.get(preference)), title, checked => {
                void preferences?.set(preference, checked, PreferenceScope.User);
            }));
        const card = this.createSettingsCard();
        card.append(
            toggle(QAAP_MEMORY_USE_PREF,
                nls.localize('qaap/memory/use', 'Use project notes'),
                nls.localize('qaap/memory/useDescription', 'Agents start each task with what earlier tasks noted about the project.')),
            toggle(QAAP_MEMORY_LEARN_PREF,
                nls.localize('qaap/memory/learn', 'Let agents add notes'),
                nls.localize('qaap/memory/learnDescription', 'When you decide something or correct an agent, it leaves a note for later tasks.')),
        );
        this.memorySection?.dispose();
        this.memorySection = new MobileWorkHubMemorySection({
            loadProjects: async () => toMobileWorkHubMemoryProjects(await this.loadProjects?.().catch(() => []) ?? [], this.currentProjectCwd?.()),
            currentProjectCwd: this.currentProjectCwd,
            personalInstructions: normalizeQaapPersonalInstructions(preferences?.get(QAAP_PERSONAL_INSTRUCTIONS_PREF)) ?? '',
            savePersonalInstructions: async text => preferences?.set(QAAP_PERSONAL_INSTRUCTIONS_PREF, text, PreferenceScope.User),
        });
        panel.append(card, this.memorySection.node);
        this.customContentHost.replaceChildren(panel);
        void this.memorySection.show();
    }

    protected renderDefaultBranchSection(): void {
        const panel = this.createCustomPanel();
        this.defaultBranchSection?.dispose();
        this.defaultBranchSection = new MobileWorkHubGitSection({
            client: new QaapGitPreferencesClient(),
            sync: {
                client: new QaapDefaultBranchSyncClient(),
                loadProjects: async () => this.loadProjects ? await this.loadProjects() : [],
                currentProjectCwd: this.currentProjectCwd,
            },
        });
        panel.append(this.defaultBranchSection.node);
        this.customContentHost.replaceChildren(panel);
        void this.defaultBranchSection.show();
    }

    protected renderRemoteServersSection(): void {
        const panel = this.createCustomPanel();
        // The whole panel scrolls, like the MCP one: the key line and the server list can be taller than the screen.
        panel.classList.add('theia-mod-mcp');
        this.remoteServersSection?.dispose();
        this.remoteServersSection = new MobileWorkHubRemoteServersSection({ client: this.createRemoteSshClient() });
        panel.append(this.remoteServersSection.node);
        this.customContentHost.replaceChildren(panel);
        void this.remoteServersSection.show();
    }

    /** What this device shows, and what the account wants to hear about. */
    protected renderNotificationsSection(): void {
        const panel = this.createCustomPanel();
        const kinds = new MobileWorkHubNotificationsSection({
            // The desktop app has no web push: only what its own window notices.
            ...(environment.electron.is() ? { kinds: ['finished'] as const } : {}),
            knownDisabled: this.notificationSettings.disabledKinds,
            loadDisabled: async () => {
                const disabled = await fetchDisabledQaapNotificationKinds();
                if (disabled) {
                    this.notificationSettings.rememberDisabledKinds(disabled);
                }
                return disabled;
            },
            saveDisabled: async wanted => {
                const disabled = await saveDisabledQaapNotificationKinds(wanted);
                this.notificationSettings.rememberDisabledKinds(disabled);
                return disabled;
            },
            createRow: (title, description, control) => this.createSettingsRow(title, description, control),
            createToggle: (checked, label, onChange) => this.createToggle(checked, label, onChange),
            onError: message => MobileSnackbar.show(message, { kind: 'warning', duration: 4000 }),
        });
        panel.append(this.createCustomHeading(
            nls.localize('qaap/workHubSettings/notifications/device', 'On this device'),
        ));

        const notificationsCard = this.createSettingsCard('qaap-notification-kinds');
        const blockedNote = document.createElement('p');
        blockedNote.className = 'theia-mobile-work-hub-settings-note';
        // The switch is Qaap's own choice; the browser permission can still block delivery. Say what to do about it,
        // rather than a bare "blocked" next to a switch that reads On.
        blockedNote.textContent = nls.localize(
            'qaap/workHubSettings/general/notificationsBlockedAction',
            "This browser blocks notifications for this site, so none will appear. Allow them in the site's settings.",
        );
        blockedNote.hidden = !(this.notificationSettings.systemNotifications && this.isNotificationPermissionDenied());
        const systemNotificationsRow = this.createSettingsRow(
            nls.localize('qaap/workHubSettings/general/systemNotifications', 'System Notifications'),
            nls.localize(
                'qaap/workHubSettings/general/systemNotificationsDescription',
                'Show a notification when an agent completes or needs your attention.',
            ),
            this.createToggle(this.notificationSettings.systemNotifications, nls.localize(
                'qaap/workHubSettings/general/systemNotificationsLabel',
                'System notifications',
            ), checked => {
                void this.setSystemNotificationsEnabled(checked).then(() => {
                    blockedNote.hidden = !(checked && this.isNotificationPermissionDenied());
                });
                kinds.setEnabled(checked);
            }),
        );
        // The note belongs to this row: render it under the description, not as a separate row.
        systemNotificationsRow.querySelector('.theia-mobile-work-hub-settings-row-copy')?.append(blockedNote);
        notificationsCard.append(systemNotificationsRow);
        notificationsCard.append(this.createSettingsRow(
            nls.localize('qaap/workHubSettings/general/completionSound', 'Completion Sound'),
            nls.localize(
                'qaap/workHubSettings/general/completionSoundDescription',
                'Play a sound when agents finish or need your attention.',
            ),
            this.createToggle(this.notificationSettings.completionSound, nls.localize(
                'qaap/workHubSettings/general/completionSoundLabel',
                'Completion sound',
            ), checked => {
                this.notificationSettings.setCompletionSound(checked);
                if (checked) {
                    this.playPreviewCompletionSound();
                }
            }),
        ));
        panel.append(notificationsCard);
        kinds.setEnabled(this.notificationSettings.systemNotifications);
        panel.append(
            this.createCustomHeading(nls.localize('qaap/workHubSettings/notifications/kinds', 'Notify me about')),
            kinds.node,
        );
        this.customContentHost.replaceChildren(panel);
        void kinds.load();
    }

    protected renderGeneralSection(): void {
        const panel = this.createCustomPanel();
        panel.append(this.createCustomHeading(nls.localize('qaap/workHubSettings/general/behavior', 'Behavior')));
        const behaviorCard = this.createSettingsCard();
        behaviorCard.append(this.createSettingsRow(
            nls.localize('qaap/workHubSettings/general/autoConvertLongText', 'Auto-convert long text'),
            nls.localize(
                'qaap/workHubSettings/general/autoConvertLongTextDescription',
                'Convert pasted text over {0} characters into text attachments',
                QAAP_COMPOSER_LONG_PASTE_THRESHOLD,
            ),
            this.createToggle(this.preferenceService?.get<boolean>(QAAP_COMPOSER_AUTO_CONVERT_LONG_PASTE_PREF, true) !== false, nls.localize(
                'qaap/workHubSettings/general/autoConvertLongTextLabel',
                'Auto-convert long text',
            ), checked => {
                void this.setAutoConvertLongPaste(checked);
            }),
        ));
        const continueTitle = nls.localize('qaap/workHubSettings/general/continueAfterLimit', 'Continue after a usage limit');
        behaviorCard.append(this.createSettingsRow(
            continueTitle,
            nls.localize('qaap/workHubSettings/general/continueAfterLimitDescription',
                'A task that stops because its agent ran out of quota goes on by itself when the limit resets, within 24 hours.'),
            this.createToggle(isQaapContinueAfterLimitOn(this.preferenceService?.get(QAAP_CONTINUE_AFTER_LIMIT_PREF)), continueTitle, checked => {
                void this.preferenceService?.set(QAAP_CONTINUE_AFTER_LIMIT_PREF, checked, PreferenceScope.User);
            }),
        ));
        const helpersTitle = nls.localize('qaap/workHubSettings/general/agentHelpers', 'Threads and subagents');
        behaviorCard.append(this.createSettingsRow(
            helpersTitle,
            nls.localize(
                'qaap/workHubSettings/general/agentHelpersDescription',
                'Let an agent open threads for long work, and split a large task among subagents that work at the same time. Each one uses the quota of its own agent.',
            ),
            this.createToggle(isQaapAgentHelpersPreferenceOn(this.preferenceService?.get(QAAP_AGENT_HELPERS_PREF)), helpersTitle, checked => {
                // User scope: the backend reads the person's own settings, never a project's.
                void this.preferenceService?.set(QAAP_AGENT_HELPERS_PREF, checked, PreferenceScope.User);
            }),
        ));
        panel.append(behaviorCard);
        this.customContentHost.append(panel);
        void this.appendDesktopGeneralRows(behaviorCard);
    }

    /** For every project: earlier versions wrote the choice into the open project, where it would keep winning. */
    protected async setAutoConvertLongPaste(enabled: boolean): Promise<void> {
        const preferences = this.preferenceService;
        if (preferences?.inspect(QAAP_COMPOSER_AUTO_CONVERT_LONG_PASTE_PREF)?.workspaceValue !== undefined) {
            await preferences.set(QAAP_COMPOSER_AUTO_CONVERT_LONG_PASTE_PREF, undefined, PreferenceScope.Workspace);
        }
        await preferences?.set(QAAP_COMPOSER_AUTO_CONVERT_LONG_PASTE_PREF, enabled, PreferenceScope.User);
    }

    /** Desktop only: the options Electron main owns. Hidden in the web build, where the service is not bound. */
    protected async appendDesktopGeneralRows(card: HTMLElement): Promise<void> {
        if (!this.desktopSettings || !this.isDesktopSettingsRuntime()) {
            return;
        }
        const service = this.desktopSettings;
        let snapshot;
        try {
            snapshot = await service.get();
        } catch {
            return;
        }
        const rows = resolveWorkHubDesktopGeneralRows(true, snapshot);
        if (!rows || !card.isConnected) {
            return;
        }
        if (rows.keepRunning) {
            const title = nls.localize('qaap/workHubSettings/general/keepRunning', 'Keep running when the window is closed');
            card.append(this.createSettingsRow(
                title,
                nls.localize(
                    'qaap/workHubSettings/general/keepRunningDescription',
                    'Qaap stays in the menu bar, so agents keep working and your phone can reach this Mac. Quit Qaap to stop it.',
                ),
                this.createToggle(rows.keepRunning.checked, title, checked => {
                    void service.set({ keepRunningInBackground: checked }).catch(() => undefined);
                }),
            ));
        }
        if (rows.openAtLogin) {
            card.append(this.createOpenAtLoginRow(service, rows.openAtLogin.checked));
        }
        card.append(this.createSettingsRow(
            nls.localize('qaap/workHubSettings/general/caffeinate', 'Caffeinate while agents are running'),
            nls.localize(
                'qaap/workHubSettings/general/caffeinateDescription',
                'Prevent your Mac from sleeping while an agent is actively working. Shuts off below 10% battery.',
            ),
            this.createToggle(rows.caffeinate.checked, nls.localize(
                'qaap/workHubSettings/general/caffeinateLabel',
                'Caffeinate while agents are running',
            ), checked => {
                void service.set({ caffeinateWhileAgentsRunning: checked }).catch(() => undefined);
            }),
        ));
        const restartToggle = this.createToggle(rows.restartOnUpdate.checked, nls.localize(
            'qaap/workHubSettings/general/restartOnUpdateLabel',
            'Restart automatically on update',
        ), checked => {
            void service.set({ restartAutomaticallyOnUpdate: checked }).catch(() => undefined);
        });
        const restartRow = this.createSettingsRow(
            nls.localize('qaap/workHubSettings/general/restartOnUpdate', 'Restart automatically on update'),
            nls.localize(
                'qaap/workHubSettings/general/restartOnUpdateDescription',
                'Install downloaded updates and restart when no agent is running.',
            ),
            restartToggle,
        );
        if (rows.restartOnUpdate.disabled) {
            // Unsigned macOS (and a Linux .deb) cannot install in place: say why instead of offering a switch that does nothing.
            const input = restartToggle.querySelector('input');
            if (input) {
                input.disabled = true;
            }
            restartRow.classList.add('theia-mod-disabled');
            const note = document.createElement('p');
            note.className = 'theia-mobile-work-hub-settings-note';
            note.textContent = nls.localize(
                'qaap/workHubSettings/general/restartOnUpdateUnavailable',
                'This build cannot install updates by itself. Download the new version from the releases page.',
            );
            restartRow.querySelector('.theia-mobile-work-hub-settings-row-copy')?.append(note);
        }
        card.append(restartRow);
    }

    /** The switch shows what macOS answers: it can refuse, or the person can have turned the login item off in System Settings. */
    protected createOpenAtLoginRow(service: QaapDesktopSettingsService, checked: boolean): HTMLElement {
        const title = nls.localize('qaap/workHubSettings/general/openAtLogin', 'Open at login');
        const toggle = this.createToggle(checked, title, wanted => {
            const input = toggle.querySelector('input');
            void service.setOpenAtLogin(wanted).then(snapshot => snapshot.openAtLogin === true, () => !wanted).then(actual => {
                if (input) {
                    input.checked = actual;
                }
                if (actual !== wanted) {
                    MobileSnackbar.show(nls.localize('qaap/workHubSettings/general/openAtLoginRefused',
                        'macOS did not change it. Look for Qaap in System Settings → General → Login Items.'), { kind: 'warning', duration: 6000 });
                }
            });
        });
        return this.createSettingsRow(title, nls.localize(
            'qaap/workHubSettings/general/openAtLoginDescription',
            'Start Qaap in the menu bar, without a window, when you log in to this Mac.',
        ), toggle);
    }

    /** Turns OS notifications on or off, keeps the IDE chat preference in step, and asks for permission on enable. */
    protected async setSystemNotificationsEnabled(enabled: boolean): Promise<void> {
        this.notificationSettings.setSystemNotifications(enabled);
        void this.preferenceService?.set(
            PREFERENCE_NAME_DEFAULT_NOTIFICATION_TYPE,
            enabled ? NOTIFICATION_TYPE_OS_NOTIFICATION : NOTIFICATION_TYPE_OFF,
        );
        if (enabled && typeof Notification !== 'undefined' && Notification.permission === 'default') {
            try {
                await Notification.requestPermission();
            } catch {
                /* user dismissed the prompt */
            }
        }
    }

    protected restoreGeneralDefaults(): void {
        void this.preferenceService?.set(QAAP_COMPOSER_AUTO_CONVERT_LONG_PASTE_PREF, true);
        // Saved asynchronously: draw the switches again once they are stored, if the section is still open.
        void this.preferenceService?.set(QAAP_CONTINUE_AFTER_LIMIT_PREF, true, PreferenceScope.User);
        void this.preferenceService?.set(QAAP_AGENT_HELPERS_PREF, true, PreferenceScope.User).then(() => {
            if (this.activeSettingsSectionId === 'general') {
                this.renderCustomSettingsSection('general');
            }
        });
        void this.desktopSettings?.set({ ...QAAP_DESKTOP_SETTINGS_DEFAULTS }).catch(() => undefined);
        this.renderCustomSettingsSection('general');
    }

    protected isNotificationPermissionDenied(): boolean {
        return typeof Notification !== 'undefined' && Notification.permission === 'denied';
    }

    protected playPreviewCompletionSound(): void {
        this.previewCompletionSound ??= new QaapCompletionSound();
        this.previewCompletionSound.play('completed');
    }

    protected createRestoreDefaultsButton(): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'theia-mobile-work-hub-settings-restore-defaults';
        button.hidden = true;
        const icon = document.createElement('span');
        icon.className = 'codicon codicon-discard';
        icon.setAttribute('aria-hidden', 'true');
        button.append(icon, document.createTextNode(nls.localize('qaap/workHubSettings/general/restoreDefaults', 'Restore defaults')));
        button.addEventListener('click', () => this.restoreGeneralDefaults());
        return button;
    }

    protected disposeKeybindingsRender(): void {
        this.keybindingsRender?.dispose();
        this.keybindingsRender = undefined;
    }

    protected renderKeybindingsSection(): void {
        this.disposeKeybindingsRender();
        this.keybindingsRender = this.keybindingsPanel?.render(this.customContentHost);
    }

    protected renderProfileSection(): void {
        const panel = this.createCustomPanel();
        const desktopCredential = environment.electron.is() ? readQaapDesktopGithubCredential() : undefined;
        const identityInfo = resolveWorkHubProfileIdentity(readQaapAccountUser(), desktopCredential);
        const overview = new MobileWorkHubProfileOverview({
            name: identityInfo.name,
            detail: identityInfo.detail,
            avatarUrl: identityInfo.avatarUrl,
            initials: identityInfo.initials,
            providerLabel: identityInfo.provider === 'gitlab'
                ? 'GitLab'
                : nls.localize('qaap/workHubSettings/profile/github', 'GitHub'),
        }, identityInfo.showActivity);
        panel.append(overview.node);
        if (identityInfo.showActivity) {
            this.renderProfileActivity(overview);
        }
        this.customContentHost.append(panel);
        if (environment.electron.is()) {
            this.refreshDesktopProfileCredential(desktopCredential?.user.login);
        }
    }

    /** "Remote": the Qaaq cloud account card on the desktop (link, switches), the linked computers on the web. */
    protected renderCloudDevicesSection(): void {
        const panel = this.createCustomPanel();
        panel.classList.add('theia-mod-mcp');
        if (this.isDesktopSettingsRuntime()) {
            this.renderCloudLinkSection(panel);
            this.renderRemoteServersLink(panel);
        } else if (this.linkedDevices) {
            this.linkedDevicesSection?.dispose();
            this.linkedDevicesSection = new MobileWorkHubLinkedDevicesSection(this.linkedDevices);
            panel.append(this.linkedDevicesSection.node);
            void this.linkedDevicesSection.show();
        }
        this.customContentHost.replaceChildren(panel);
    }

    /** Remote, desktop: "SSH servers" as a link row to Settings → Servers (offered while that section is available). */
    protected renderRemoteServersLink(panel: HTMLElement): void {
        if (!this.remoteServersAvailable) {
            return;
        }
        const row = document.createElement('div');
        row.className = 'theia-mobile-work-hub-settings-row qaap-remote-servers-link';
        const copy = document.createElement('div');
        copy.className = 'theia-mobile-work-hub-settings-row-copy';
        const title = document.createElement('strong');
        title.textContent = nls.localize('qaap/workHubSettings/remote/sshServers', 'SSH servers');
        const hint = document.createElement('span');
        hint.textContent = nls.localize('qaap/workHubSettings/remote/sshServersHint', 'Add or remove the SSH servers that tasks can run on.');
        copy.append(title, hint);
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'theia-button secondary qaap-remote-servers-open';
        open.textContent = nls.localize('qaap/workHubSettings/remote/openServers', 'Open Servers');
        open.addEventListener('click', () => { void this.selectSettingsSection(this.getSettingsSection(REMOTE_SERVERS_SECTION_ID)); });
        row.append(copy, open);
        panel.append(row);
    }

    /** Desktop only: the card hides itself while `QAAP_CLOUD_HANDOFF` is off in the app. */
    protected renderCloudLinkSection(panel: HTMLElement): void {
        if (!this.cloudLinkService || !this.isDesktopSettingsRuntime()) {
            return;
        }
        if (this.cloudLinkSection) {
            panel.append(this.cloudLinkSection.node);
            return;
        }
        this.cloudLinkSection = new MobileWorkHubCloudLinkSection({ service: this.cloudLinkService, autoHandoff: this.autoHandoffSettings });
        panel.append(this.cloudLinkSection.node);
        void this.cloudLinkSection.show();
    }

    protected disposeCloudLinkSection(): void {
        this.linkedDevicesSection?.dispose();
        this.linkedDevicesSection = undefined;
        this.cloudLinkSection?.dispose();
        this.cloudLinkSection = undefined;
    }

    /**
     * Desktop: asks the backend for the GitHub account behind `gh` (local mode never syncs it at startup) and paints the
     * Profile again when it differs from the one shown, so a signed-in `gh` never reads "Not signed in".
     */
    protected refreshDesktopProfileCredential(shownLogin: string | undefined): void {
        void refreshQaapDesktopGithubCredential().then(credential => {
            if (credential?.user.login === shownLogin) {
                return;
            }
            if (this.visible && this.activeSettingsSectionId === 'profile') {
                this.renderCustomSettingsSection('profile');
            }
        });
    }

    protected renderProfileActivity(overview: MobileWorkHubProfileOverview): void {
        const token = ++this.profileActivityRenderToken;
        const calendar = new MobileWorkHubActivityCalendar();
        const heading = this.createCustomHeading(nls.localize('qaap/workHubSettings/activity/title', 'Activity'));
        overview.calendarSlot.append(heading, calendar.node);
        calendar.showLoading();
        this.loadProfileActivity(calendar, overview, token);
        this.loadProfileTokens(overview, token);
        this.loadProfileToolUsage(overview, token);
    }

    /** Most used skills, MCP servers and tools across the owner's tasks; hidden when the backend cannot answer. */
    protected async loadProfileToolUsage(overview: MobileWorkHubProfileOverview, token: number): Promise<void> {
        let rows: readonly QaapAgentToolUsageRow[] | undefined;
        try {
            rows = await fetchQaapAgentToolUsage(QAAP_AGENT_CONVERSATION_API_PATH);
        } catch {
            rows = undefined;
        }
        if (this.isCurrentProfileRender(token)) {
            overview.setToolUsage(rows);
        }
    }

    protected isCurrentProfileRender(token: number): boolean {
        return this.visible && token === this.profileActivityRenderToken && this.activeSettingsSectionId === 'profile';
    }

    /** Tokens over the last 90 days from the local usage scan; left empty when usage data is unavailable. */
    protected async loadProfileTokens(overview: MobileWorkHubProfileOverview, token: number): Promise<void> {
        const client = new UsageClient();
        // The first scan answers partial totals (`scanning`, often 0): keep "—" and ask again until it finishes.
        for (let attempt = 0; attempt < PROFILE_TOKENS_MAX_ATTEMPTS && this.isCurrentProfileRender(token); attempt++) {
            let summary: Awaited<ReturnType<UsageClient['fetchSummary']>> | undefined;
            try {
                summary = await client.fetchSummary('90d', [], client.browserTimezone());
            } catch {
                summary = undefined;
            }
            if (!this.isCurrentProfileRender(token)) {
                return;
            }
            if (!summary || !summary.scanning) {
                overview.setTokens(summary?.totals.tokens);
                return;
            }
            await new Promise(resolve => setTimeout(resolve, PROFILE_TOKENS_RETRY_MS));
        }
    }

    protected async loadProfileActivity(calendar: MobileWorkHubActivityCalendar, overview: MobileWorkHubProfileOverview, token: number): Promise<void> {
        let timestamps: number[] | undefined;
        let conversations: QaapAgentConversationSummaryDTO[] | undefined;
        try {
            const groups = await listAllConversationGroups();
            conversations = groups.flatMap(group => group.conversations);
            timestamps = collectQaapActivityTimestamps(conversations);
        } catch {
            timestamps = undefined;
        }
        if (!this.isCurrentProfileRender(token)) {
            return;
        }
        if (conversations) {
            overview.setInsights(computeQaapProfileInsights(conversations, new Date()));
        } else {
            overview.showHistoryError();
        }
        if (timestamps) {
            calendar.setActivity(timestamps, new Date());
        } else {
            calendar.showError();
        }
    }

    protected renderAppearanceSection(): void {
        const panel = this.createCustomPanel();
        panel.append(this.createCustomHeading(
            nls.localize('qaap/workHubSettings/appearance/theme', 'Theme'),
        ));

        const modeCard = this.createSettingsCard('theia-mobile-work-hub-settings-mode-card');
        const modeDescription = document.createElement('p');
        modeDescription.className = 'theia-mobile-work-hub-settings-description';
        modeDescription.textContent = nls.localize(
            'qaap/workHubSettings/appearance/modeDescription',
            'Choose how Qaap follows your preferred light and dark themes.',
        );
        const modeGroup = document.createElement('div');
        modeGroup.className = 'theia-mobile-work-hub-settings-mode-group';
        modeGroup.setAttribute('role', 'radiogroup');
        modeGroup.setAttribute('aria-label', nls.localize(
            'qaap/workHubSettings/appearance/modeLabel',
            'Color mode',
        ));
        const currentMode = this.appearanceModeService?.getMode() ?? 'system';
        const modes: ReadonlyArray<{ readonly id: QaapAppearanceMode; readonly label: string }> = [
            { id: 'system', label: nls.localize('qaap/workHubSettings/appearance/system', 'System') },
            { id: 'light', label: nls.localize('qaap/workHubSettings/appearance/light', 'Light') },
            { id: 'dark', label: nls.localize('qaap/workHubSettings/appearance/dark', 'Dark') },
        ];
        for (const mode of modes) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'theia-mobile-work-hub-settings-mode-button';
            button.textContent = mode.label;
            button.setAttribute('role', 'radio');
            button.setAttribute('aria-checked', String(currentMode === mode.id));
            button.classList.toggle('theia-mod-selected', currentMode === mode.id);
            button.addEventListener('click', () => {
                this.appearanceModeService?.setMode(mode.id);
                this.renderCustomSettingsSection('appearance');
            });
            modeGroup.append(button);
        }
        modeCard.append(modeDescription, modeGroup);
        panel.append(modeCard);

        const themeCard = this.createSettingsCard('theia-mobile-work-hub-settings-theme-card');
        const themeLabel = document.createElement('label');
        themeLabel.className = 'theia-mobile-work-hub-settings-field-label';
        themeLabel.textContent = nls.localize('qaap/workHubSettings/appearance/colorTheme', 'Color theme');
        const themeSelect = document.createElement('select');
        themeSelect.className = 'theia-mobile-work-hub-settings-select';
        themeSelect.setAttribute('aria-label', themeLabel.textContent);
        const themes = this.themeService?.getThemes() ?? [];
        const currentThemeId = this.themeService?.getCurrentTheme()?.id;
        for (const theme of themes) {
            const option = document.createElement('option');
            option.value = theme.id;
            option.textContent = theme.label;
            option.selected = theme.id === currentThemeId;
            themeSelect.append(option);
        }
        themeSelect.addEventListener('change', () => {
            if (themeSelect.value) {
                this.themeService?.setCurrentTheme(themeSelect.value);
                this.renderCustomSettingsSection('appearance');
            }
        });
        themeCard.append(themeLabel, themeSelect);
        panel.append(themeCard);
        const codeThemeCard = new MobileWorkHubCodeThemeCard(this.codeThemeService).createCard(
            className => this.createSettingsCard(className),
        );
        if (codeThemeCard) {
            panel.append(codeThemeCard);
        }
        this.customContentHost.append(panel);
    }

    /**
     * Settings → Billing: plan and renewal, card on file, invoices and cancellation (each only when the backend
     * reports it). "Change plan" opens the plan picker below it.
     */
    protected renderPlanUsageSection(): void {
        const panel = this.createCustomPanel();
        this.billingSection?.dispose();
        if (environment.electron.is()) {
            this.billingSection = undefined;
            panel.append(createQaapDesktopPlanBlock());
            this.customContentHost.replaceChildren(panel);
            return;
        }
        this.billingSection = new MobileWorkHubBillingSection({
            loadBilling: () => fetchQaapBilling(),
            loadDetails: () => fetchQaapBillingDetails(),
            cancel: () => cancelQaapBillingSubscription(),
            confirmCancel: planName => this.confirmBillingCancel(planName),
            renderPlanPicker: (host, data) => this.renderPlanUsageData(host, data),
            errorMessage: error => QaapUserFacingErrors.toMessageAndLog(error),
        });
        panel.append(this.billingSection.node);
        this.customContentHost.replaceChildren(panel);
        void this.billingSection.show();
    }

    protected async confirmBillingCancel(planName: string): Promise<boolean> {
        return !!await new ConfirmDialog({
            title: nls.localize('qaap/workHubSettings/billing/cancelTitle', 'Cancel plan'),
            msg: nls.localize(
                'qaap/workHubSettings/billing/cancelMessage',
                'Cancel your {0} subscription? You keep it until the end of the period you already paid, and you will not be billed again. '
                + 'After that your projects stay saved, and you need a plan to open them in the cloud.',
                planName,
            ),
            ok: nls.localize('qaap/workHubSettings/billing/cancelConfirm', 'Cancel plan'),
            cancel: nls.localize('qaap/workHubSettings/billing/cancelKeep', 'Keep plan'),
        }).open();
    }

    /**
     * Plan picker: the plans side by side (stacked on phones), the current one marked and one clear
     * action per plan that goes straight to Whop checkout. Cancellation lives in the Billing section.
     */
    protected renderPlanUsageData(panel: HTMLElement, data: QaapBillingApiResponse): void {
        const currentPlanId = data.entitlements.planId;
        const plans = [...data.catalog.plans].sort((left, right) => left.priceUsdMonthly - right.priceUsdMonthly);
        const currentPrice = plans.find(plan => plan.id === currentPlanId)?.priceUsdMonthly ?? 0;

        const intro = document.createElement('div');
        intro.className = 'qaap-plan-picker-intro';
        const title = document.createElement('h2');
        title.className = 'qaap-plan-picker-title';
        title.textContent = nls.localize('qaap/workHubSettings/plans/title', 'Plans');
        const subtitle = document.createElement('p');
        subtitle.className = 'qaap-plan-picker-subtitle';
        subtitle.textContent = nls.localize(
            'qaap/workHubSettings/plans/subtitle',
            'You are on {0}. Bring your own model subscriptions; the plan sizes your cloud workspace.',
            this.planName(currentPlanId),
        );
        intro.append(title, subtitle);
        panel.append(intro);

        const error = document.createElement('p');
        error.className = 'qaap-plan-picker-error';
        error.hidden = true;

        const grid = document.createElement('div');
        grid.className = 'qaap-plan-picker';
        grid.setAttribute('role', 'list');
        for (const plan of plans) {
            grid.append(this.createPlanPickerCard(plan, currentPlanId, currentPrice, data, error));
        }
        panel.append(grid, error);

        const footer = document.createElement('div');
        footer.className = 'qaap-plan-picker-footer';
        const secure = document.createElement('span');
        secure.className = 'qaap-plan-picker-secure';
        const lock = document.createElement('span');
        lock.className = 'codicon codicon-lock';
        lock.setAttribute('aria-hidden', 'true');
        secure.append(lock, document.createTextNode(nls.localize(
            'qaap/workHubSettings/plans/secure',
            'Secure monthly checkout by Whop · Cancel anytime',
        )));
        footer.append(secure);
        panel.append(footer);
    }

    protected createPlanPickerCard(
        plan: QaapBillingApiResponse['catalog']['plans'][number],
        currentPlanId: string,
        currentPrice: number,
        data: QaapBillingApiResponse,
        error: HTMLElement,
    ): HTMLElement {
        const isCurrent = plan.id === currentPlanId;
        const card = document.createElement('div');
        card.className = 'qaap-plan-card';
        card.setAttribute('role', 'listitem');
        card.classList.toggle('theia-mod-current', isCurrent);
        card.classList.toggle('theia-mod-featured', plan.id === 'pro');

        const head = document.createElement('div');
        head.className = 'qaap-plan-card-head';
        const name = document.createElement('span');
        name.className = 'qaap-plan-card-name';
        name.textContent = this.planName(plan.id);
        head.append(name);
        if (isCurrent || plan.id === 'pro') {
            const badge = document.createElement('span');
            badge.className = 'qaap-plan-card-badge';
            badge.textContent = isCurrent
                ? nls.localize('qaap/workHubSettings/plans/current', 'Current')
                : nls.localize('qaap/workHubSettings/plans/popular', 'Most popular');
            head.append(badge);
        }

        const price = document.createElement('div');
        price.className = 'qaap-plan-card-price';
        const amount = document.createElement('span');
        amount.className = 'qaap-plan-card-amount';
        // Whole prices read cleaner without cents ($12, not $12.00); $4.99 keeps them.
        amount.textContent = new Intl.NumberFormat(nls.locale ?? nls.defaultLocale, {
            style: 'currency',
            currency: 'USD',
            minimumFractionDigits: Number.isInteger(plan.priceUsdMonthly) ? 0 : 2,
        }).format(plan.priceUsdMonthly);
        const period = document.createElement('span');
        period.className = 'qaap-plan-card-period';
        period.textContent = nls.localize('qaap/workHubSettings/plans/perMonth', '/ month');
        price.append(amount, period);

        const features = document.createElement('ul');
        features.className = 'qaap-plan-card-features';
        const memory = plan.memoryOptionsGb.length > 1
            ? nls.localize('qaap/workHubSettings/plans/memoryChoice', '{0} or {1} GB RAM',
                this.formatNumber(plan.memoryOptionsGb[0]), this.formatNumber(plan.memoryOptionsGb[plan.memoryOptionsGb.length - 1]))
            : nls.localize('qaap/workHubSettings/plans/memory', '{0} GB RAM', this.formatNumber(plan.defaultMemoryGb));
        for (const text of [
            nls.localize('qaap/workHubSettings/plans/storage', '{0} GB storage', this.formatNumber(plan.storageGb)),
            plan.maxActiveRepos < 0
                ? nls.localize('qaap/workHubSettings/plans/reposUnlimited', 'As many projects as fit')
                : nls.localize('qaap/workHubSettings/plans/repos', 'Up to {0} active repos', this.formatNumber(plan.maxActiveRepos)),
            nls.localize('qaap/workHubSettings/plans/agents', '{0} agents in parallel', this.formatNumber(plan.maxConcurrentAgents)),
            `${memory} · ${nls.localize('qaap/workHubSettings/plans/cpu', '{0} vCPU', this.formatNumber(plan.cpuLimit))}`,
        ]) {
            const item = document.createElement('li');
            const check = document.createElement('span');
            check.className = 'codicon codicon-check';
            check.setAttribute('aria-hidden', 'true');
            item.append(check, document.createTextNode(text));
            features.append(item);
        }

        const action = document.createElement('button');
        action.type = 'button';
        action.className = 'qaap-plan-card-action';
        // A plan granted before it was sold: the account has it, and may still subscribe to it.
        const unpaid = isCurrent && !data.account.subscriptionId && !!data.checkout?.checkoutEnabled;
        if (isCurrent && !unpaid) {
            action.disabled = true;
            action.textContent = nls.localize('qaap/workHubSettings/plans/currentAction', 'Your current plan');
        } else {
            const upgrade = unpaid || plan.priceUsdMonthly > currentPrice;
            action.classList.toggle('theia-mod-primary', upgrade);
            action.textContent = unpaid
                ? nls.localize('qaap/workHubSettings/plans/subscribe', 'Subscribe to {0}', this.planName(plan.id))
                : upgrade ? nls.localize('qaap/workHubSettings/plans/upgrade', 'Upgrade to {0}', this.planName(plan.id))
                : nls.localize('qaap/workHubSettings/plans/switch', 'Switch to {0}', this.planName(plan.id));
            action.addEventListener('click', () => void this.startPlanCheckout(plan.id, action, data, error));
        }
        card.append(head, price, features, action);
        return card;
    }

    /**
     * Straight to Whop hosted checkout. Without checkout configured, a local preview activates the plan without
     * payment (when the server allows it), then the Billing section reloads on the new plan.
     */
    protected async startPlanCheckout(planId: string, button: HTMLButtonElement, data: QaapBillingApiResponse, error: HTMLElement): Promise<void> {
        if (button.disabled) {
            return;
        }
        error.hidden = true;
        if (planId !== 'starter' && planId !== 'pro') {
            return;
        }
        const label = button.textContent ?? '';
        button.disabled = true;
        try {
            if (!data.checkout?.checkoutEnabled) {
                button.textContent = nls.localize('qaap/billing/ctaActivating', 'Activating…');
                await activateQaapBillingPlanDev(planId);
                await this.billingSection?.show();
                return;
            }
            button.textContent = nls.localize('qaap/workHubSettings/plans/opening', 'Opening checkout…');
            const { url } = await createQaapBillingCheckout(planId);
            window.location.assign(url);
        } catch (err) {
            button.disabled = false;
            button.textContent = label;
            error.textContent = QaapUserFacingErrors.toMessageAndLog(err);
            error.hidden = false;
        }
    }

    protected createUsageLine(label: string, value: string): HTMLElement {
        const line = document.createElement('div');
        line.className = 'theia-mobile-work-hub-settings-row';
        const labelEl = document.createElement('span');
        labelEl.textContent = label;
        const valueEl = document.createElement('strong');
        valueEl.textContent = value;
        line.append(labelEl, valueEl);
        return line;
    }

    protected createCustomPanel(): HTMLElement {
        const panel = document.createElement('div');
        panel.className = 'theia-mobile-work-hub-settings-custom-panel';
        return panel;
    }

    protected createCustomHeading(text: string): HTMLElement {
        const heading = document.createElement('h2');
        heading.className = 'theia-mobile-work-hub-settings-custom-heading';
        heading.textContent = text;
        return heading;
    }

    protected createSettingsCard(className = ''): HTMLElement {
        const card = document.createElement('div');
        card.className = `theia-mobile-work-hub-settings-card${className ? ` ${className}` : ''}`;
        return card;
    }

    protected createSettingsRow(title: string, description: string, control: HTMLElement): HTMLElement {
        const row = document.createElement('div');
        row.className = 'theia-mobile-work-hub-settings-row';
        const copy = document.createElement('div');
        copy.className = 'theia-mobile-work-hub-settings-row-copy';
        const titleEl = document.createElement('strong');
        titleEl.textContent = title;
        const descriptionEl = document.createElement('span');
        descriptionEl.textContent = description;
        copy.append(titleEl, descriptionEl);
        row.append(copy, control);
        return row;
    }

    protected createToggle(checked: boolean, label: string, onChange: (checked: boolean) => void): HTMLElement {
        const wrapper = document.createElement('label');
        wrapper.className = 'theia-mobile-work-hub-settings-toggle';
        wrapper.title = label;
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = checked;
        input.setAttribute('aria-label', label);
        const track = document.createElement('span');
        track.className = 'theia-mobile-work-hub-settings-toggle-track';
        track.setAttribute('aria-hidden', 'true');
        input.addEventListener('change', () => onChange(input.checked));
        wrapper.append(input, track);
        return wrapper;
    }

    protected planName(planId: string): string {
        switch (planId) {
            case 'pro':
                return nls.localize('qaap/workHubSettings/planUsage/pro', 'Pro');
            default:
                return nls.localize('qaap/workHubSettings/planUsage/starter', 'Starter');
        }
    }

    protected planSummary(plan: QaapBillingApiResponse['catalog']['plans'][number]): string {
        return nls.localize(
            'qaap/workHubSettings/planUsage/planSummary',
            '{0}/month · {1} GB storage · {2} parallel agents',
            this.formatUsd(plan.priceUsdMonthly),
            this.formatNumber(plan.storageGb),
            this.formatNumber(plan.maxConcurrentAgents),
        );
    }

    protected formatUsd(value: number): string {
        return new Intl.NumberFormat(nls.locale ?? nls.defaultLocale, { style: 'currency', currency: 'USD' }).format(value);
    }

    protected formatNumber(value: number): string {
        return new Intl.NumberFormat(nls.locale ?? nls.defaultLocale, { maximumFractionDigits: 1 }).format(value);
    }

    protected detachWidget(): void {
        const widget = this.preferencesWidget;
        if (!widget) {
            return;
        }
        this.clearMobilePreferencesEditorHeight(widget);
        widget.node.classList.remove('theia-mobile-work-hub-preferences-embed');
        if (widget.isAttached) {
            UnsafeWidgetUtilities.detach(widget);
        }
    }

    protected detachEmbeddedSettingsWidget(): void {
        this.embeddedSettingsRenderToken++;
        const widget = this.embeddedSettingsWidget;
        this.embeddedSettingsWidget = undefined;
        if (!widget) {
            return;
        }
        widget.node.classList.remove('theia-mobile-work-hub-settings-embedded-widget');
        widget.node.style.removeProperty('flex');
        widget.node.style.removeProperty('min-height');
        widget.node.style.removeProperty('height');
        widget.node.style.removeProperty('width');
        if (widget.isAttached) {
            UnsafeWidgetUtilities.detach(widget);
        }
    }

    protected scheduleLayoutSync(widget: Widget, attempt = 0): void {
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                this.syncWidgetLayout(widget, attempt);
            });
        });
    }

    protected syncWidgetLayout(widget: Widget, attempt = 0): void {
        if (!this.visible || !this.widgetHost.isConnected) {
            return;
        }
        const host = widget === this.embeddedSettingsWidget
            ? this.customContentHost
            : this.widgetHost;
        const rect = host.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) {
            if (attempt < 16) {
                this.scheduleLayoutSync(widget, attempt + 1);
            }
            return;
        }
        MessageLoop.sendMessage(widget, new LuminoWidget.ResizeMessage(rect.width, rect.height));
        if (widget instanceof PreferencesWidget) {
            this.applyMobilePreferencesEditorHeight(widget, rect);
        }
    }

    /** Lumino Panel does not always stretch the editor; fill remaining sheet height for scroll. */
    protected applyMobilePreferencesEditorHeight(widget: PreferencesWidget, hostRect: DOMRectReadOnly): void {
        const editorNode = widget.node.querySelector<HTMLElement>('.preferences-editor-widget');
        if (!editorNode) {
            return;
        }
        editorNode.classList.add('full-pane');
        const editorTop = editorNode.getBoundingClientRect().top - hostRect.top;
        const editorHeight = Math.max(200, Math.floor(hostRect.height - editorTop));
        editorNode.style.height = `${editorHeight}px`;
        editorNode.style.minHeight = `${editorHeight}px`;
        editorNode.style.maxHeight = `${editorHeight}px`;
        editorNode.style.boxSizing = 'border-box';
    }

    protected clearMobilePreferencesEditorHeight(widget: PreferencesWidget): void {
        const editorNode = widget.node.querySelector<HTMLElement>('.preferences-editor-widget');
        editorNode?.style.removeProperty('height');
        editorNode?.style.removeProperty('min-height');
        editorNode?.style.removeProperty('max-height');
        editorNode?.style.removeProperty('box-sizing');
    }

    protected observeWidgetHostResize(widget: Widget, host: HTMLElement): void {
        this.unobserveWidgetHostResize();
        if (typeof ResizeObserver === 'undefined') {
            return;
        }
        this.widgetHostResizeObserver = new ResizeObserver(() => {
            this.scheduleLayoutSync(widget);
        });
        this.widgetHostResizeObserver.observe(host);
    }

    protected unobserveWidgetHostResize(): void {
        this.widgetHostResizeObserver?.disconnect();
        this.widgetHostResizeObserver = undefined;
    }

    /** Match `CommonCommands.OPEN_PREFERENCES` once the embedded widget has rendered. */
    protected async applyPreferencesQuery(widget: PreferencesWidget, query: string): Promise<void> {
        await this.preferenceService?.ready;
        await animationFrame(2);
        if (!this.visible) {
            return;
        }
        const searchId = PreferencesSearchbarWidget.SEARCHBAR_ID;
        for (let attempt = 0; attempt < 40; attempt++) {
            if (!this.visible) {
                return;
            }
            const searchInput = widget.node.querySelector<HTMLInputElement>(`#${CSS.escape(searchId)}`);
            if (searchInput) {
                await this.commitPreferencesSearch(widget, searchInput, query);
                if (await this.waitForPreferencesContent(widget, query)) {
                    this.scheduleLayoutSync(widget);
                    return;
                }
            }
            await animationFrame();
        }
        await this.commitPreferencesSearch(widget, undefined, query);
        await this.waitForPreferencesContent(widget, query);
        this.scheduleLayoutSync(widget);
    }

    protected async commitPreferencesSearch(
        widget: PreferencesWidget,
        searchInput: HTMLInputElement | undefined,
        query: string,
    ): Promise<void> {
        const scopedInput = searchInput
            ?? widget.node.querySelector<HTMLInputElement>(`#${CSS.escape(PreferencesSearchbarWidget.SEARCHBAR_ID)}`);
        if (scopedInput && scopedInput.value === query) {
            scopedInput.value = '';
            await widget.setSearchTerm('');
            await animationFrame();
        }
        await widget.setSearchTerm(query);
        if (scopedInput && scopedInput.value !== query) {
            scopedInput.value = query;
            scopedInput.dispatchEvent(new Event('input', { bubbles: true }));
            scopedInput.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }

    /**
     * Waits until the query's filter is visible in the editor (see {@link isPreferencesFilterApplied}).
     * When it does not settle within the frame budget, falls back to "any content rendered" so the
     * caller does not recommit the query in a loop.
     */
    protected async waitForPreferencesContent(widget: PreferencesWidget, query: string): Promise<boolean> {
        for (let attempt = 0; attempt < 30; attempt++) {
            if (!this.visible) {
                return false;
            }
            if (isPreferencesFilterApplied(widget.node, query)) {
                return true;
            }
            await animationFrame();
        }
        return hasPreferencesContent(widget.node);
    }
}
