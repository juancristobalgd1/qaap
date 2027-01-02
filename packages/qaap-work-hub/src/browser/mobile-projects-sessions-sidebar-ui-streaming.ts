import { collectSidebarThreads, decorateSidebarThreadRow, expandSidebarThreads } from './qaap-sidebar-threads';
import type { MobileProjectsSessionsSidebarUiContext } from './mobile-projects-sessions-sidebar-ui-context';
// Extracted from mobile-projects-sessions-sidebar-ui.ts

import { environment } from '@theia/core/lib/common';
import { nls } from '@theia/core/lib/common/nls';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { isFailedRunSummary, type QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { collapseOlderFailedDuplicateTitles } from '@theia/qaap-transcript/lib/common/qaap-failed-duplicate-collapse';
import { readQaapSignedIn } from '@theia/qaap-adapters/lib/browser/qaap-auth-session';
import { startGithubOAuth } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { attachQaapScrollEdgeFades } from '@theia/qaap-mobile-shell/lib/browser/qaap-scroll-edge-fades';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { qaapAddProjectActions } from '@theia/qaap-shared-core/lib/browser/qaap-add-project-actions';
import { isQaapSshRemoteWindow } from '@theia/qaap-shared-core/lib/browser/qaap-ssh-remote-window';
import {
    resolveSessionsSidebarInitialConversationLimit,
} from '../common/qaap-sessions-sidebar-conversation-limit';
import { MOBILE_PROJECTS_SESSIONS_SIDEBAR_CONVERSATIONS_PAGE_SIZE, SESSIONS_SIDEBAR_PROJECT_SORT_MODES } from './mobile-projects-sessions-sidebar-ui';
import {
    QAAP_CONTROL_TOWER_BUCKET_ORDER,
    resolveActiveQaapControlTowerBucket,
} from '../common/qaap-work-hub-control-tower';
import {
    collectWorkHubControlTowerModel,
    controlTowerBucketLabel,
    createControlTowerBucketIcon,
    createWorkHubControlTowerSection,
} from './mobile-work-hub-control-tower-ui';
import {
    isIdeChatSessionsSidebarExtracted,
    resolveIdeChatSessionsSidebarProjectExtracted,
} from './mobile-projects-sessions-sidebar-ui-render';

export function createSessionsSidebarSignInHintExtracted(options?: { readonly compact?: boolean }): HTMLElement {
        const hint = document.createElement('div');
        hint.className = 'theia-mobile-projects-inbox-hint theia-mobile-work-hub-sessions-sidebar-signin';
        if (options?.compact) {
            hint.classList.add('theia-mod-compact');
        }
        const text = document.createElement('p');
        text.textContent = nls.localize(
            'qaap/sessionsSidebar/signInHint',
            'Sign in with GitHub to see your agent sessions.',
        );
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'theia-mobile-projects-inbox-hint-btn';
        btn.textContent = nls.localize('qaap/sessionsSidebar/signIn', 'Sign in with GitHub');
        btn.addEventListener('click', () => startGithubOAuth());
        hint.append(text, btn);
        return hint;
}

/** The Projects section head (or `Projects / <name>` breadcrumb when drilled into one project). */
export function createSessionsSidebarProjectsHeadExtracted(
    ctx: MobileProjectsSessionsSidebarUiContext,
    activeStatusFilter?: boolean,
    focusedProject?: MobileProjectEntry,
): HTMLElement {
    const sectionHead = document.createElement('div');
    sectionHead.className = 'theia-mobile-tasks-inbox-section-head theia-mod-sessions-sidebar-projects-head';
    const projectsLabelText = nls.localize('qaap/sessionsSidebar/projectsSection', 'Projects');
    if (focusedProject) {
        sectionHead.classList.add('theia-mod-project-focused');
        const breadcrumb = document.createElement('nav');
        breadcrumb.className = 'theia-mobile-tasks-inbox-section-label theia-mod-breadcrumb';
        breadcrumb.setAttribute('aria-label', nls.localize('qaap/sessionsSidebar/projectsBreadcrumb', 'Projects breadcrumb'));
        const rootBtn = document.createElement('button');
        rootBtn.type = 'button';
        rootBtn.className = 'qaap-sidebar-projects-breadcrumb-root';
        rootBtn.textContent = projectsLabelText;
        rootBtn.title = nls.localize('qaap/sessionsSidebar/backToAllProjects', 'Back to all projects');
        rootBtn.setAttribute('aria-label', rootBtn.title);
        rootBtn.addEventListener('click', event => {
            event.stopPropagation();
            ctx.clearSessionsSidebarProjectFocus?.();
        });
        const sep = document.createElement('span');
        sep.className = 'codicon codicon-chevron-right qaap-sidebar-projects-breadcrumb-sep';
        sep.setAttribute('aria-hidden', 'true');
        const folderIcon = document.createElement('span');
        folderIcon.className = 'codicon codicon-folder qaap-sidebar-projects-breadcrumb-icon';
        folderIcon.setAttribute('aria-hidden', 'true');
        const current = document.createElement('span');
        current.className = 'qaap-sidebar-projects-breadcrumb-current';
        current.textContent = focusedProject.name;
        current.title = focusedProject.name;
        current.setAttribute('aria-current', 'page');
        breadcrumb.append(rootBtn, sep, folderIcon, current);
        sectionHead.append(breadcrumb);
    } else {
        const sectionLabel = document.createElement('span');
        sectionLabel.className = 'theia-mobile-tasks-inbox-section-label';
        sectionLabel.textContent = projectsLabelText;
        sectionHead.append(sectionLabel);
    }
    const sectionActions = document.createElement('div');
    sectionActions.className = 'theia-mobile-work-hub-sessions-sidebar-projects-head-actions';
    const sortBtn = document.createElement('button');
    sortBtn.type = 'button';
    sortBtn.className = 'theia-mobile-work-hub-sessions-sidebar-head-action theia-mod-sort';
    if (activeStatusFilter) {
        sortBtn.classList.add('theia-mod-filter-active');
    }
    const sortIcon = document.createElement('span');
    sortIcon.className = 'codicon codicon-list-filter';
    sortIcon.setAttribute('aria-hidden', 'true');
    sortBtn.append(sortIcon);
    const filterAndSortLabel = nls.localize('qaap/sessionsSidebar/filterAndSort/title', 'Filter and sort');
    sortBtn.title = filterAndSortLabel;
    sortBtn.setAttribute('aria-label', filterAndSortLabel);
    sortBtn.setAttribute('aria-haspopup', 'menu');
    sortBtn.setAttribute('aria-expanded', 'false');
    sortBtn.addEventListener('click', event => {
        event.stopPropagation();
        ctx.toggleSessionsSidebarProjectSortPopover(sortBtn);
    });
    if (focusedProject) {
        sectionActions.append(sortBtn);
        sectionHead.append(sectionActions);
        return sectionHead;
    }
    const addProjectBtn = document.createElement('button');
    addProjectBtn.type = 'button';
    addProjectBtn.className = 'theia-mobile-work-hub-sessions-sidebar-head-action theia-mod-add-project';
    const addProjectIcon = document.createElement('span');
    addProjectIcon.className = 'codicon codicon-new-folder';
    addProjectIcon.setAttribute('aria-hidden', 'true');
    addProjectBtn.append(addProjectIcon);
    addProjectBtn.title = nls.localize('qaap/sessionsSidebar/addProject/title', 'Add project');
    addProjectBtn.setAttribute('aria-label', nls.localize('qaap/sessionsSidebar/addProject/title', 'Add project'));
    addProjectBtn.setAttribute('aria-haspopup', 'menu');
    addProjectBtn.setAttribute('aria-expanded', 'false');
    addProjectBtn.addEventListener('click', event => {
        event.stopPropagation();
        ctx.toggleSessionsSidebarAddProjectPopover(addProjectBtn);
    });
    // Status-legend control removed from the Projects head — it crowded the
    // mobile action cluster; keep the popover helpers for possible reuse.
    sectionActions.append(sortBtn, addProjectBtn);
    sectionHead.append(sectionActions);
    return sectionHead;
}

/** `q-empty` block of the sessions sidebar (design-system empty state). */
function createSessionsSidebarEmptyState(options: {
    readonly icon: string;
    readonly title: string;
    readonly hint: string;
    readonly action?: { readonly label: string; readonly onClick: () => void };
}): HTMLElement {
    const empty = document.createElement('div');
    empty.className = 'q-empty theia-mobile-work-hub-sessions-sidebar-empty-state';
    const icon = document.createElement('span');
    icon.className = `q-empty-icon codicon ${options.icon}`;
    icon.setAttribute('aria-hidden', 'true');
    const title = document.createElement('p');
    title.className = 'q-empty-title';
    title.textContent = options.title;
    const hint = document.createElement('p');
    hint.className = 'q-empty-hint';
    hint.textContent = options.hint;
    empty.append(icon, title, hint);
    if (options.action) {
        const action = document.createElement('button');
        action.type = 'button';
        action.className = 'q-empty-action';
        action.textContent = options.action.label;
        action.addEventListener('click', options.action.onClick);
        empty.append(action);
    }
    return empty;
}

/** No project yet: the button opens the same Add repository dialog as the head's folder+ menu. */
export function createSessionsSidebarNoProjectsExtracted(ctx: MobileProjectsSessionsSidebarUiContext): HTMLElement {
    return createSessionsSidebarEmptyState({
        icon: 'codicon-repo',
        title: nls.localize('qaap/sessionsSidebar/noProjectsTitle', 'No projects yet'),
        // The action already says what to do; a hint line would only repeat it.
        hint: '',
        action: {
            label: nls.localize('qaap/mobileProjects/newRepository', 'Add repository'),
            onClick: () => {
                ctx.closeSessionsSidebarHeadPopovers?.();
                void ctx.host.onNewClick();
            },
        },
    });
}

/** Longest query echoed back in the "No matches" hint. */
const NO_MATCHES_QUERY_MAX_LENGTH = 40;

export function createSessionsSidebarNoMatchesExtracted(query: string): HTMLElement {
    const trimmed = query.trim();
    const displayQuery = trimmed.length > NO_MATCHES_QUERY_MAX_LENGTH
        ? `${trimmed.slice(0, NO_MATCHES_QUERY_MAX_LENGTH).trimEnd()}…`
        : trimmed;
    return createSessionsSidebarEmptyState({
        icon: 'codicon-search',
        title: nls.localize('qaap/sessionsSidebar/noSearchResultsTitle', 'No matches'),
        hint: nls.localize('qaap/sessionsSidebar/noSearchResultsHint', 'No projects or sessions match "{0}".', displayQuery),
    });
}

/** Placeholder rows while the first session history snapshot loads. */
export function createSessionsSidebarSkeletonExtracted(rows = 4): HTMLElement {
    const skeleton = document.createElement('div');
    skeleton.className = 'theia-mobile-work-hub-sessions-sidebar-skeleton';
    skeleton.setAttribute('aria-hidden', 'true');
    for (let index = 0; index < rows; index++) {
        const row = document.createElement('div');
        row.className = 'theia-mobile-work-hub-sessions-sidebar-skeleton-row';
        const icon = document.createElement('span');
        icon.className = 'q-skeleton theia-mobile-work-hub-sessions-sidebar-skeleton-icon';
        const text = document.createElement('span');
        text.className = 'q-skeleton q-skeleton-text theia-mobile-work-hub-sessions-sidebar-skeleton-text';
        row.append(icon, text);
        skeleton.append(row);
    }
    return skeleton;
}

/**
 * Empty state after the snapshot retry budget is exhausted with no projects to show.
 * Retry re-primes the history snapshot; the progress bar takes over while it runs.
 */
function createSessionsSidebarHistoryRetryExtracted(ctx: MobileProjectsSessionsSidebarUiContext): HTMLElement {
    return createSessionsSidebarEmptyState({
        icon: 'codicon-warning',
        title: nls.localize('qaap/sessionsSidebar/historyRetryTitle', 'Could not load session history'),
        hint: nls.localize('qaap/sessionsSidebar/historyRetryHint', 'Check your connection and try again.'),
        action: {
            label: nls.localize('qaap/sessionsSidebar/historyRetry', 'Retry'),
            onClick: () => {
                const conversations = ctx.host.conversations;
                if (!conversations) {
                    return;
                }
                conversations.snapshotState = 'reconnecting';
                conversations.emitConversationChange({ kind: 'snapshot' });
                conversations.schedulePrimeFromAll();
            },
        },
    });
}

const FOCUSED_PROJECT_SETTLED_INITIAL_LIMIT = 10;
const FOCUSED_PROJECT_SETTLED_PAGE_SIZE = 25;

/** Settled conversations belonging to a single focused project, most recent first. */
export function collectFocusedProjectSettledConversations(
    ctx: MobileProjectsSessionsSidebarUiContext,
    project: MobileProjectEntry,
    query: string,
): QaapAgentConversationSummaryDTO[] {
    const indexUi = ctx.host.conversationIndexUi;
    if (!indexUi) {
        return [];
    }
    let settled = [...indexUi.conversationsForProject(project)]
        .filter(summary => indexUi.resolveConversationFlags(summary).paused)
        .sort((a, b) => indexUi.compareConversationOrder(a, b));
    if (query) {
        settled = settled.filter(c => ctx.host.hubQueryUi.conversationMatchesQuery(c, query));
    }
    return settled;
}

/**
 * Collapsible "Settled" (archived) sessions drawer anchored at the bottom of the single-project view:
 * collapsed shows `Settled  <count> >`; expanded shows paginated rows + `Show N more`.
 */
function createFocusedProjectSettledSectionExtracted(
    ctx: MobileProjectsSessionsSidebarUiContext,
    project: MobileProjectEntry,
    settledConversations: readonly QaapAgentConversationSummaryDTO[],
    onActivate: () => void,
): HTMLElement {
    const expanded = ctx.focusedProjectSettledExpanded === true;
    const section = document.createElement('section');
    section.className = 'qaap-sidebar-settled-section';
    if (expanded) {
        section.classList.add('theia-mod-expanded');
    }

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'qaap-sidebar-settled-toggle';
    toggleBtn.setAttribute('aria-expanded', String(expanded));
    const settledLabelText = nls.localize('qaap/sessionsSidebar/settled', 'Settled');
    const label = document.createElement('span');
    label.className = 'qaap-sidebar-settled-label';
    label.textContent = settledLabelText;
    const meta = document.createElement('span');
    meta.className = 'qaap-sidebar-settled-meta';
    const count = document.createElement('span');
    count.className = 'qaap-sidebar-settled-count';
    count.textContent = String(settledConversations.length);
    const chevron = document.createElement('span');
    chevron.className = 'codicon codicon-chevron-right qaap-sidebar-settled-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    meta.append(count, chevron);
    toggleBtn.append(label, meta);
    toggleBtn.addEventListener('click', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        const willExpand = !ctx.focusedProjectSettledExpanded;
        ctx.toggleFocusedProjectSettled?.();
        if (willExpand) {
            window.requestAnimationFrame(() => {
                const liveSection = ctx.host.sessionsSidebar?.node?.querySelector<HTMLElement>('.qaap-sidebar-settled-section');
                liveSection?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
            });
        }
    });
    section.append(toggleBtn);

    if (expanded) {
        if (settledConversations.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'qaap-sidebar-settled-empty';
            empty.textContent = nls.localize('qaap/sessionsSidebar/noSettledSessions', 'No settled sessions yet');
            section.append(empty);
            return section;
        }
        const list = document.createElement('div');
        list.className = 'theia-mobile-projects-chats-list qaap-sidebar-settled-list';
        const limit = Math.max(FOCUSED_PROJECT_SETTLED_INITIAL_LIMIT, ctx.focusedProjectSettledVisibleCount ?? FOCUSED_PROJECT_SETTLED_INITIAL_LIMIT);
        const visible = settledConversations.slice(0, limit);
        const activeInfo = ctx.host.conversationIndexUi.activeInfoForProject(project);
        const emptyParents = new Set<string>();
        for (const summary of visible) {
            const task = ctx.host.conversationIndexUi.summaryToTaskView(summary);
            list.append(ctx.host.projectRowsUi.createTaskItem(project, task, activeInfo, summary, emptyParents, {
                onActivate: () => {
                    ctx.beginSessionsSidebarConversationActivation(summary.id);
                    onActivate();
                },
                compact: true,
                failedDuplicateCount: 0,
            }));
        }
        section.append(list);

        const remaining = settledConversations.length - visible.length;
        if (remaining > 0) {
            const step = Math.min(FOCUSED_PROJECT_SETTLED_PAGE_SIZE, remaining);
            const moreBtn = document.createElement('button');
            moreBtn.type = 'button';
            moreBtn.className = 'qaap-sidebar-settled-show-more';
            const moreIcon = document.createElement('span');
            moreIcon.className = 'codicon codicon-chevron-down qaap-sidebar-settled-show-more-icon';
            moreIcon.setAttribute('aria-hidden', 'true');
            const moreText = document.createElement('span');
            moreText.textContent = nls.localize('qaap/sessionsSidebar/settledShowMore', 'Show {0} more', String(step));
            moreBtn.append(moreIcon, moreText);
            moreBtn.addEventListener('click', ev => {
                ev.preventDefault();
                ev.stopPropagation();
                ctx.showMoreFocusedProjectSettled?.(FOCUSED_PROJECT_SETTLED_PAGE_SIZE);
            });
            section.append(moreBtn);
        }
    }

    return section;
}

export function renderWorkHubSessionsSidebarListExtracted(ctx: MobileProjectsSessionsSidebarUiContext, host: HTMLElement): void {
        // Empty first paints need subscriptions too; otherwise the first snapshot
        // cannot replace the loading/empty state until a later navigation.
        if (ctx.host.projectsService) {
            ctx.seedSessionsSidebarProjectsForPaint?.();
        }
        try {
        const ideChatMode = isIdeChatSessionsSidebarExtracted(ctx);
        const snapshotState = ctx.host.conversations?.snapshotState;
        const projects = sortSessionsSidebarProjectsExtracted(ctx, ctx.host.projects);
        const ideFocusedProject = ideChatMode
            ? resolveIdeChatSessionsSidebarProjectExtracted(ctx, projects)
            : undefined;
        const rawQuery = (ctx.host.query ?? '').trim();
        const query = rawQuery.toLowerCase();
        host.removeAttribute('aria-busy');
        if (snapshotState === 'loading' || snapshotState === 'reconnecting') {
            // A thin indeterminate bar on the separator under the nav instead of a text line:
            // loading / reconnecting is transient and should not take over the list.
            host.setAttribute('aria-busy', 'true');
            const progress = document.createElement('div');
            progress.className = 'theia-mobile-work-hub-sessions-sidebar-progress';
            progress.setAttribute('role', 'progressbar');
            progress.setAttribute('aria-label', snapshotState === 'loading'
                ? nls.localize('qaap/sessionsSidebar/loadingHistory', 'Loading session history…')
                : nls.localize('qaap/sessionsSidebar/historyReconnecting', 'Reconnecting to session history…'));
            host.append(progress);
            if (projects.length === 0 && !ideFocusedProject) {
                // The Projects head stays reachable (add a repository) while rows load as skeletons.
                if (!ideChatMode) {
                    host.append(createSessionsSidebarProjectsHeadExtracted(ctx, false, undefined));
                }
                host.append(createSessionsSidebarSkeletonExtracted());
                return;
            }
        } else if (snapshotState === 'error' && projects.length === 0 && !ideFocusedProject) {
            // Persistent failure with nothing to show: a discreet empty state with Retry.
            if (!ideChatMode) {
                host.append(createSessionsSidebarProjectsHeadExtracted(ctx, false, undefined));
            }
            host.append(createSessionsSidebarHistoryRetryExtracted(ctx));
            return;
        }
        const signedIn = typeof ctx.readQaapSignedIn === 'function' ? ctx.readQaapSignedIn() : readQaapSignedIn();
        if (projects.length === 0 && !ideFocusedProject) {
            // Always paint the Projects head in Work Hub: its folder+ action is how a new user adds a first repository.
            if (!ideChatMode) {
                host.append(createSessionsSidebarProjectsHeadExtracted(ctx, false, undefined));
            }
            if (!query && !signedIn) {
                host.append(createSessionsSidebarSignInHintExtracted());
                return;
            }
            if (ideChatMode) {
                host.append(query
                    ? createSessionsSidebarNoMatchesExtracted(rawQuery)
                    : createSessionsSidebarEmptyState({
                        icon: 'codicon-comment-discussion',
                        title: nls.localize('qaap/sessionsSidebar/noProjectSessionsTitle', 'No sessions yet'),
                        hint: '',
                    }));
                return;
            }
            host.append(query
                ? createSessionsSidebarNoMatchesExtracted(rawQuery)
                : createSessionsSidebarNoProjectsExtracted(ctx));
            return;
        }
        if (!query && !signedIn) {
            host.append(createSessionsSidebarSignInHintExtracted({ compact: true }));
        }
        const onActivate = (): void => {
            ctx.host.sessionsSidebar?.hideForMobileOverlay();
        };
        if (!ideChatMode && typeof ctx.openSessionsSidebarProjectFocus !== 'function') {
            ctx.seedSessionsSidebarAccordionDefaults(projects);
            ctx.ensureSessionsSidebarActiveProjectExpanded(projects);
        }
        const controlTowerModel = !ideChatMode && !query && ctx.host.conversationIndexUi
            ? collectWorkHubControlTowerModel(ctx, projects)
            : undefined;
        const controlTowerSection = controlTowerModel
            ? createWorkHubControlTowerSection(ctx, controlTowerModel, { onActivate })
            : undefined;
        const focusedProject = ideChatMode
            ? ideFocusedProject
            : (!controlTowerSection
                ? (typeof ctx.resolveFocusedSessionsSidebarProject === 'function'
                    ? ctx.resolveFocusedSessionsSidebarProject(projects)
                    : (ctx.focusedProjectId ? projects.find(p => p.id === ctx.focusedProjectId) : undefined))
                : undefined);
        if (!ideChatMode && !controlTowerSection && (ctx.focusedProjectId || ctx.focusedProjectKey) && !focusedProject) {
            ctx.focusedProjectId = undefined;
            ctx.focusedProjectKey = undefined;
        }
        if (focusedProject) {
            const threads = collectSidebarThreads(ctx);
            const allForProject = [...ctx.host.conversationIndexUi.conversationsForProject(focusedProject)].filter(summary => !threads.isNested(summary.id))
                .filter(summary => !ctx.host.conversationIndexUi.resolveConversationFlags(summary).paused);
            const pinnedForProject = allForProject
                .filter(summary => ctx.isSessionsSidebarPinnedConversation(summary))
                .sort((a, b) => ctx.host.conversationIndexUi.compareConversationOrder(a, b));
            const regularForProject = allForProject
                .filter(summary => !ctx.isSessionsSidebarPinnedConversation(summary))
                .sort((a, b) => ctx.host.conversationIndexUi.compareConversationOrder(a, b));
            let focusedConversations = [...pinnedForProject, ...regularForProject];
            if (query) {
                focusedConversations = focusedConversations.filter(c => ctx.host.hubQueryUi.conversationMatchesQuery(c, query));
            }
            const settledConversations = collectFocusedProjectSettledConversations(ctx, focusedProject, query);
            const focusedContainer = document.createElement('div');
            focusedContainer.className = 'theia-mobile-work-hub-sessions-sidebar-focused-project';
            if (focusedConversations.length === 0) {
                focusedContainer.append(query
                    ? createSessionsSidebarNoMatchesExtracted(rawQuery)
                    : createSessionsSidebarEmptyState({
                        icon: 'codicon-comment-discussion',
                        title: nls.localize('qaap/sessionsSidebar/noProjectSessionsTitle', 'No sessions yet'),
                        hint: '',
                        action: {
                            label: nls.localize('qaap/sessionsSidebar/newTask', 'New task'),
                            onClick: () => { void ctx.openEmptyMobileChatSheet(focusedProject); },
                        },
                    }));
            } else {
                const chatsList = document.createElement('div');
                chatsList.className = 'theia-mobile-projects-chats-list';
                ctx.appendSessionsSidebarConversationItems(chatsList, focusedProject, focusedConversations, onActivate, true);
                focusedContainer.append(chatsList);
            }
            focusedContainer.append(createFocusedProjectSettledSectionExtracted(ctx, focusedProject, settledConversations, onActivate));
            if (ideChatMode) {
                host.append(focusedContainer);
            } else {
                const focusedHead = createSessionsSidebarProjectsHeadExtracted(ctx, false, focusedProject);
                host.append(focusedHead, focusedContainer);
            }
            if (focusedConversations.length > 0) {
                ctx.prefetchVisibleSidebarDocuments();
            }
            return;
        }
        const pinnedGroups = ctx.collectSessionsSidebarPinnedGroups(projects, query);
        const bypassConversationLimit = query.length > 0;
        if (!controlTowerSection && pinnedGroups.length > 0) {
            host.append(ctx.createSessionsSidebarPinnedSection(pinnedGroups, onActivate, bypassConversationLimit));
        }
        const sectionHead = createSessionsSidebarProjectsHeadExtracted(ctx, Boolean(controlTowerSection));
        if (controlTowerSection) {
            host.append(sectionHead, controlTowerSection);
            return;
        }
        const list = document.createElement('div');
        list.className = 'theia-mobile-work-hub-sessions-sidebar-projects-list';
        let visibleCount = 0;
        const threads = collectSidebarThreads(ctx);
        for (const project of projects) {
            let conversations = [...ctx.host.conversationIndexUi.conversationsForProject(project)].filter(summary => !threads.isNested(summary.id))
                .filter(summary => !ctx.isSessionsSidebarPinnedConversation(summary))
                .sort((a, b) => ctx.host.conversationIndexUi.compareConversationOrder(a, b));
            if (query) {
                conversations = conversations.filter(c => ctx.host.hubQueryUi.conversationMatchesQuery(c, query));
                if (conversations.length === 0) {
                    continue;
                }
            }
            // Always list the project (accordion) even when it has no sessions yet.
            list.append(ctx.createSessionsSidebarProjectGroup(project, conversations, onActivate, bypassConversationLimit));
            visibleCount++;
        }
        if (visibleCount === 0 && pinnedGroups.length === 0) {
            host.append(sectionHead, query
                ? createSessionsSidebarNoMatchesExtracted(rawQuery)
                : createSessionsSidebarNoProjectsExtracted(ctx));
            return;
        }
        if (visibleCount > 0) {
            host.append(sectionHead, list);
        }
        ctx.syncSessionsSidebarAnimatedListHeights(host);
        ctx.prefetchVisibleSidebarDocuments();
        } finally {
            if (ctx.host.conversations) {
                ctx.bindSessionsSidebarThreadStoreSubscriptions?.();
            }
        }
}

export function bindSessionsSidebarThreadStoreSubscriptionsExtracted(ctx: MobileProjectsSessionsSidebarUiContext): void {
        ctx.sessionsSidebarThreadStoreDispose.dispose();
        const conversations = ctx.host.conversations;
        if (!conversations || !ctx.isWorkHubSessionsSidebarVisible()) {
            ctx.sessionsSidebarThreadStoreDispose = Disposable.NULL;
            return;
        }
        const disposables = new DisposableCollection();
        // Existing-row subscriptions cannot discover the first/new conversation.
        if (typeof conversations.onDidChange === 'function') {
            disposables.push(conversations.onDidChange(() => {
                ctx.seedSessionsSidebarProjectsForPaint();
                ctx.scheduleWorkHubSessionsSidebarRefresh();
            }));
        }
        const subscribedIds = new Set<string>();
        for (const entry of ctx.collectSessionsSidebarConversationEntries()) {
            if (entry.summary.source === 'theia-chat') {
                continue;
            }
            const conversationId = entry.summary.id;
            if (subscribedIds.has(conversationId)) {
                continue;
            }
            subscribedIds.add(conversationId);
            disposables.push(conversations.threadStore.subscribe(
                () => { ctx.scheduleWorkHubSessionsSidebarRefresh(); },
                snapshot => {
                    const summary = snapshot.summariesById.get(conversationId);
                    if (!summary) {
                        return undefined;
                    }
                    return [
                        summary.status,
                        summary.updatedAt,
                        summary.turnProgressCurrent,
                        summary.turnProgressTotal,
                        summary.lastMessagePreview,
                        summary.activityLabel,
                    ].join(':');
                },
                conversationId,
                { pinDocument: false, emitInitial: false },
            ));
        }
        ctx.sessionsSidebarThreadStoreDispose = disposables;
}

export function prefetchVisibleSidebarDocumentsExtracted(ctx: MobileProjectsSessionsSidebarUiContext, limit = 8): void {
        const conversations = ctx.host.conversations;
        if (!conversations) {
            return;
        }
        const ids: string[] = [];
        for (const entry of ctx.collectSessionsSidebarConversationEntries()) {
            if (ids.length >= limit) {
                break;
            }
            if (entry.summary.source === 'theia-chat' || entry.summary.id.startsWith('pending-')) {
                continue;
            }
            ids.push(entry.summary.id);
        }
        conversations.prefetchDocuments(ids);
}

export function syncSessionsSidebarAnimatedListHeightsExtracted(ctx: MobileProjectsSessionsSidebarUiContext, host: HTMLElement): void {
        window.requestAnimationFrame(() => {
            const lists = host.querySelectorAll<HTMLElement>(
                '.theia-mobile-work-hub-sessions-sidebar-project-group:not(.theia-mod-collapsed) .theia-mobile-projects-chats-list, '
                + '.theia-mobile-work-hub-sessions-sidebar-project-group:not(.theia-mod-collapsed) .theia-mobile-work-hub-sessions-sidebar-projects-list',
            );
            for (const list of lists) {
                list.style.removeProperty('--qaap-sessions-sidebar-list-height');
            }
        });
}

export function collectSessionsSidebarPinnedGroupsExtracted(ctx: MobileProjectsSessionsSidebarUiContext, projects: MobileProjectEntry[],
        query: string,): Array<{ project: MobileProjectEntry; conversations: QaapAgentConversationSummaryDTO[] }> {
        const groups: Array<{ project: MobileProjectEntry; conversations: QaapAgentConversationSummaryDTO[] }> = [];
        for (const project of projects) {
            let conversations = ctx.host.conversationIndexUi.conversationsForProject(project)
                .filter(summary => ctx.isSessionsSidebarPinnedConversation(summary))
                .sort((a, b) => ctx.host.conversationIndexUi.compareConversationOrder(a, b));
            if (query) {
                conversations = conversations.filter(c => ctx.host.hubQueryUi.conversationMatchesQuery(c, query));
            }
            if (conversations.length > 0) {
                groups.push({ project, conversations });
            }
        }
        return groups;
}

export function createSessionsSidebarPinnedSectionExtracted(ctx: MobileProjectsSessionsSidebarUiContext, groups: Array<{ project: MobileProjectEntry; conversations: QaapAgentConversationSummaryDTO[] }>,
        onActivate: () => void,
        bypassConversationLimit = false,): HTMLElement {
        const section = document.createElement('section');
        section.className = 'theia-mobile-work-hub-sessions-sidebar-pinned-section';
        const head = document.createElement('div');
        head.className = 'theia-mobile-tasks-inbox-section-head theia-mod-sessions-sidebar-pinned-head';
        const label = document.createElement('span');
        label.className = 'theia-mobile-tasks-inbox-section-label';
        label.textContent = nls.localize('qaap/sessionsSidebar/pinnedSection', 'Pinned');
        head.append(label);
        const list = document.createElement('div');
        list.className = 'theia-mobile-work-hub-sessions-sidebar-pinned-list';
        for (const { project, conversations } of groups) {
            list.append(ctx.createSessionsSidebarPinnedProjectGroup(project, conversations, onActivate, bypassConversationLimit));
        }
        section.append(head, list);
        return section;
}

export function resolveSessionsSidebarCollapsedLimitExtracted(ctx: MobileProjectsSessionsSidebarUiContext, totalConversations: number): number {
        const projectCount = ctx.host.hubQueryUi.projectsForCurrentHubList().length;
        return resolveSessionsSidebarInitialConversationLimit({
            projectCount,
            totalConversations,
            viewportHeight: typeof window !== 'undefined' ? window.innerHeight : undefined,
        });
}

export function getSessionsSidebarConversationDisplayLimitExtracted(ctx: MobileProjectsSessionsSidebarUiContext, project: MobileProjectEntry,
        totalCount: number,
        bypassLimit: boolean,): number {
        if (bypassLimit || totalCount === 0) {
            return totalCount;
        }
        const stored = ctx.host.sessionsSidebarVisibleConversationCountByProjectId.get(project.id);
        const limit = stored ?? ctx.resolveSessionsSidebarCollapsedLimit(totalCount);
        return Math.min(limit, totalCount);
}

export function resolveSessionsSidebarVisibleConversationsExtracted(ctx: MobileProjectsSessionsSidebarUiContext, project: MobileProjectEntry,
        conversations: readonly QaapAgentConversationSummaryDTO[],
        bypassLimit: boolean,): { visible: QaapAgentConversationSummaryDTO[]; hiddenCount: number; showLess: boolean } {
        const all = [...conversations];
        if (bypassLimit) {
            return { visible: all, hiddenCount: 0, showLess: false };
        }
        const defaultLimit = ctx.resolveSessionsSidebarCollapsedLimit(all.length);
        const displayLimit = ctx.getSessionsSidebarConversationDisplayLimit(project, all.length, bypassLimit);
        if (all.length <= defaultLimit && !ctx.host.sessionsSidebarVisibleConversationCountByProjectId.has(project.id)) {
            return { visible: all, hiddenCount: 0, showLess: false };
        }
        const visible = all.slice(0, displayLimit);
        const openId = ctx.host.transcriptOpenSummaryId;
        if (openId && displayLimit > 0) {
            const openIndex = all.findIndex(c => c.id === openId);
            if (openIndex >= displayLimit) {
                visible[displayLimit - 1] = all[openIndex]!;
            }
        }
        const hiddenCount = Math.max(0, all.length - displayLimit);
        const showLess = displayLimit > defaultLimit && hiddenCount === 0;
        return { visible, hiddenCount, showLess };
}

function isSessionsSidebarClearFailedModeProject(ctx: MobileProjectsSessionsSidebarUiContext, project: MobileProjectEntry): boolean {
    return ctx.isClearFailedModeForProject?.(project.id) === true || ctx.clearFailedModeProjectId === project.id;
}

/**
 * The conversations a project group lists as rows: older failed runs that repeat a title collapse
 * into the newest one, except while the user is picking failed runs to clear. The row renderer and
 * the live patch (`collectSessionsSidebarConversationEntries`) must agree on this list: a hidden
 * duplicate counted as an entry has no row to patch, so every refresh fell back to rebuilding the
 * whole list (the hovered row was destroyed and recreated about once a second).
 */
export function collapseSessionsSidebarFailedDuplicates(
    ctx: MobileProjectsSessionsSidebarUiContext,
    project: MobileProjectEntry,
    conversations: readonly QaapAgentConversationSummaryDTO[],
): ReturnType<typeof collapseOlderFailedDuplicateTitles> {
    if (isSessionsSidebarClearFailedModeProject(ctx, project)) {
        return { conversations: [...conversations], hiddenFailedByKeptId: new Map<string, number>() };
    }
    const openId = ctx.host.transcriptOpenSummaryId;
    const threads = collectSidebarThreads(ctx);
    return collapseOlderFailedDuplicateTitles(conversations, {
        hideSupersededBySuccess: true,
        // A failed chat with threads under it stays: they would go with it.
        keepIds: new Set([...(openId ? [openId] : []), ...conversations.filter(summary => threads.under(summary.id).length > 0).map(summary => summary.id)]),
    });
}

export function appendSessionsSidebarConversationItemsExtracted(ctx: MobileProjectsSessionsSidebarUiContext, listHost: HTMLElement,
        project: MobileProjectEntry,
        conversations: readonly QaapAgentConversationSummaryDTO[],
        onActivate: () => void,
        bypassLimit: boolean,): void {
        const clearMode = isSessionsSidebarClearFailedModeProject(ctx, project);
        const collapsed = collapseSessionsSidebarFailedDuplicates(ctx, project, conversations);
        const { visible, hiddenCount, showLess } = ctx.resolveSessionsSidebarVisibleConversations(
            project,
            collapsed.conversations,
            bypassLimit,
        );
        if (visible.length === 0) {
            if (clearMode) {
                listHost.append(ctx.createSessionsSidebarClearFailedModeFooter(project));
            }
            return;
        }
        const activeInfo = ctx.host.conversationIndexUi.activeInfoForProject(project);
        const parentIds = new Set<string>();
        for (const summary of collapsed.conversations) {
            if (summary.forkedFromId) {
                parentIds.add(summary.forkedFromId);
            }
        }
        const threads = collectSidebarThreads(ctx);
        const decorate = (row: HTMLElement, summary: QaapAgentConversationSummaryDTO): HTMLElement =>
            decorateSidebarThreadRow(row, summary, threads, () => ctx.refreshWorkHubSessionsSidebarList(true));
        const openConversation = (summary: QaapAgentConversationSummaryDTO): void => {
            ctx.beginSessionsSidebarConversationActivation(summary.id);
            onActivate();
        };
        const selectionFor = (summary: QaapAgentConversationSummaryDTO): { selected: boolean; onToggle: () => void } | undefined => {
            if (!clearMode || !isFailedRunSummary(summary)) {
                return undefined;
            }
            return {
                selected: ctx.selectedFailedConversationIds.has(summary.id),
                onToggle: () => ctx.toggleClearFailedSelection(summary.id),
            };
        };
        for (const summary of visible) {
            const task = ctx.host.conversationIndexUi.summaryToTaskView(summary);
            listHost.append(decorate(ctx.host.projectRowsUi.createTaskItem(project, task, activeInfo, summary, parentIds, {
                onActivate: () => openConversation(summary),
                compact: true,
                failedDuplicateCount: collapsed.hiddenFailedByKeptId.get(summary.id) ?? 0,
                selection: selectionFor(summary),
            }), summary));
            for (const thread of expandSidebarThreads([summary], threads).slice(1)) {
                const threadProject = threads.projectOf(thread.id) ?? project;
                listHost.append(decorate(ctx.host.projectRowsUi.createTaskItem(threadProject, ctx.host.conversationIndexUi.summaryToTaskView(thread),
                    ctx.host.conversationIndexUi.activeInfoForProject(threadProject), thread, parentIds, {
                        onActivate: () => openConversation(thread),
                        compact: true,
                    }), thread));
            }
        }
        if (clearMode) {
            listHost.append(ctx.createSessionsSidebarClearFailedModeFooter(project));
        }
        if (bypassLimit) {
            return;
        }
        const totalCount = collapsed.conversations.length;
        if (hiddenCount > 0) {
            listHost.append(ctx.createSessionsSidebarShowMoreControl(project, hiddenCount, totalCount));
        } else if (showLess) {
            listHost.append(ctx.createSessionsSidebarShowLessControl(project));
        }
}

export function createSessionsSidebarClearFailedModeFooterExtracted(
    ctx: MobileProjectsSessionsSidebarUiContext,
    project: MobileProjectEntry,
): HTMLElement {
    const footer = document.createElement('div');
    footer.className = 'theia-mobile-work-hub-sessions-sidebar-clear-failed-mode-footer';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'theia-mobile-work-hub-sessions-sidebar-clear-failed-cancel';
    cancelBtn.textContent = nls.localize('qaap/sessionsSidebar/clearFailedCancel', 'Cancel');
    cancelBtn.addEventListener('click', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        ctx.exitClearFailedMode();
    });

    const selectedCount = [...ctx.selectedFailedConversationIds].filter(id => {
        const summaries = ctx.host.conversationIndexUi.vpsTasksForProject(project) as QaapAgentConversationSummaryDTO[];
        return summaries.some(summary => summary.id === id && isFailedRunSummary(summary));
    }).length;

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'theia-mobile-work-hub-sessions-sidebar-clear-failed-confirm';
    clearBtn.textContent = selectedCount === 0
        ? nls.localize('qaap/sessionsSidebar/clearFailedSelectedNone', 'Clear selected')
        : nls.localize('qaap/sessionsSidebar/clearFailedSelectedMany', 'Clear selected ({0})', String(selectedCount));
    clearBtn.disabled = selectedCount === 0;
    clearBtn.addEventListener('click', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        if (clearBtn.disabled) {
            return;
        }
        const ids = [...ctx.selectedFailedConversationIds];
        void (async () => {
            const cleared = await ctx.host.onClearFailedTasks(project, ids);
            if (cleared) {
                ctx.exitClearFailedMode();
            }
        })();
    });

    footer.append(cancelBtn, clearBtn);
    return footer;
}

export function createSessionsSidebarShowMoreControlExtracted(ctx: MobileProjectsSessionsSidebarUiContext, project: MobileProjectEntry,
        hiddenCount: number,
        totalCount: number,): HTMLButtonElement {
        const moreBtn = document.createElement('button');
        moreBtn.type = 'button';
        moreBtn.className = 'theia-mobile-work-hub-sessions-sidebar-show-more';
        moreBtn.textContent = nls.localize('qaap/sessionsSidebar/showMore', 'Show more');
        const pageSize = MOBILE_PROJECTS_SESSIONS_SIDEBAR_CONVERSATIONS_PAGE_SIZE;
        moreBtn.title = nls.localize(
            'qaap/sessionsSidebar/showMoreHint',
            'Show {0} more sessions',
            String(Math.min(pageSize, hiddenCount)),
        );
        moreBtn.addEventListener('click', ev => {
            ev.preventDefault();
            ev.stopPropagation();
            const current = ctx.host.sessionsSidebarVisibleConversationCountByProjectId.get(project.id)
                ?? ctx.resolveSessionsSidebarCollapsedLimit(totalCount);
            ctx.host.sessionsSidebarVisibleConversationCountByProjectId.set(
                project.id,
                Math.min(current + pageSize, totalCount),
            );
            ctx.resetSessionsSidebarListFingerprint();
            ctx.host.sessionsSidebar?.refreshList({ force: true });
        });
        return moreBtn;
}

export function createSessionsSidebarShowLessControlExtracted(ctx: MobileProjectsSessionsSidebarUiContext, project: MobileProjectEntry): HTMLButtonElement {
        const lessBtn = document.createElement('button');
        lessBtn.type = 'button';
        lessBtn.className = 'theia-mobile-work-hub-sessions-sidebar-show-more theia-mod-show-less';
        lessBtn.textContent = nls.localize('qaap/sessionsSidebar/showLess', 'Show less');
        lessBtn.title = nls.localize(
            'qaap/sessionsSidebar/showLessHint',
            'Show only the first {0} sessions',
            String(ctx.resolveSessionsSidebarCollapsedLimit(
                ctx.host.conversationIndexUi.conversationsForProject(project).length,
            )),
        );
        lessBtn.addEventListener('click', ev => {
            ev.preventDefault();
            ev.stopPropagation();
            ctx.host.sessionsSidebarVisibleConversationCountByProjectId.delete(project.id);
            ctx.resetSessionsSidebarListFingerprint();
            ctx.host.sessionsSidebar?.refreshList({ force: true });
        });
        return lessBtn;
}

export function createSessionsSidebarPinnedProjectGroupExtracted(ctx: MobileProjectsSessionsSidebarUiContext, project: MobileProjectEntry,
        conversations: readonly QaapAgentConversationSummaryDTO[],
        onActivate: () => void,
        bypassConversationLimit = false,): HTMLElement {
        const group = document.createElement('div');
        group.className = 'theia-mobile-work-hub-sessions-sidebar-pinned-project';
        const projectHead = document.createElement('div');
        projectHead.className = 'theia-mobile-work-hub-sessions-sidebar-pinned-project-head';
        const folder = document.createElement('span');
        folder.className = 'codicon codicon-folder theia-mobile-work-hub-sessions-sidebar-pinned-project-icon';
        folder.setAttribute('aria-hidden', 'true');
        const name = document.createElement('span');
        name.className = 'theia-mobile-work-hub-sessions-sidebar-pinned-project-name';
        name.textContent = project.name;
        name.title = project.name;
        projectHead.append(folder, name);
        const taskList = document.createElement('div');
        taskList.className = 'theia-mobile-projects-chats-list theia-mod-sessions-sidebar-pinned-tasks';
        ctx.appendSessionsSidebarConversationItems(taskList, project, conversations, onActivate, bypassConversationLimit);
        group.append(projectHead, taskList);
        return group;
}

/** Per-project sort keys computed during one sort: the comparator asks for them O(P log P) times and each scans the card. */
interface SessionsSidebarProjectSortKeys {
    readonly running: Map<MobileProjectEntry, number>;
    readonly createdAt: Map<MobileProjectEntry, number>;
    readonly lastMessageAt: Map<MobileProjectEntry, number>;
}

const sortKeysDuringSort = new WeakMap<MobileProjectsSessionsSidebarUiContext, SessionsSidebarProjectSortKeys>();

export function sortSessionsSidebarProjectsExtracted(ctx: MobileProjectsSessionsSidebarUiContext, projects: readonly MobileProjectEntry[]): MobileProjectEntry[] {
        // A sort started from inside another one (a comparator that renders) gets its own keys and hands them back.
        const outer = sortKeysDuringSort.get(ctx);
        sortKeysDuringSort.set(ctx, { running: new Map(), createdAt: new Map(), lastMessageAt: new Map() });
        try {
            return [...projects].sort((a, b) => ctx.compareSessionsSidebarProjectOrder(a, b));
        } finally {
            if (outer) {
                sortKeysDuringSort.set(ctx, outer);
            } else {
                sortKeysDuringSort.delete(ctx);
            }
        }
}

function sortKeyOf(cache: Map<MobileProjectEntry, number> | undefined, project: MobileProjectEntry, read: () => number): number {
        let value = cache?.get(project);
        if (value === undefined) {
            value = read();
            cache?.set(project, value);
        }
        return value;
}

export function seedSessionsSidebarAccordionDefaultsExtracted(ctx: MobileProjectsSessionsSidebarUiContext, projects: MobileProjectEntry[]): void {
        if (ctx.host.sessionsSidebarAccordionDefaultsApplied) {
            return;
        }
        ctx.host.sessionsSidebarAccordionDefaultsApplied = true;
        for (const project of projects) {
            if (project.isCurrent || ctx.host.conversationIndexUi.countRunningTasks(project) > 0) {
                ctx.host.sessionsSidebarExpandedProjectIds.add(project.id);
            }
        }
        if (projects.length > 0 && ctx.host.sessionsSidebarExpandedProjectIds.size === 0) {
            ctx.host.sessionsSidebarExpandedProjectIds.add(projects[0].id);
        }
}

export function ensureSessionsSidebarActiveProjectExpandedExtracted(ctx: MobileProjectsSessionsSidebarUiContext, projects: MobileProjectEntry[]): void {
        const selectedId = ctx.host.agentsHubSelectedProjectId;
        for (const project of projects) {
            if (
                project.isCurrent
                || project.id === selectedId
                || ctx.host.conversationIndexUi.countRunningTasks(project) > 0
            ) {
                ctx.host.sessionsSidebarExpandedProjectIds.add(project.id);
            }
        }
        const active = ctx.resolveWorkHubSessionsSidebarProject();
        if (active && projects.some(project => project.id === active.id)) {
            ctx.host.sessionsSidebarExpandedProjectIds.add(active.id);
        }
}

export function compareSessionsSidebarProjectOrderExtracted(ctx: MobileProjectsSessionsSidebarUiContext, a: MobileProjectEntry, b: MobileProjectEntry): number {
        const mode = ctx.getSessionsSidebarProjectSortMode?.() ?? 'default';
        const keys = sortKeysDuringSort.get(ctx);
        if (mode === 'alphabetical') {
            return a.name.localeCompare(b.name);
        }
        if (mode === 'createdAt') {
            const createdAt = (project: MobileProjectEntry): number =>
                sortKeyOf(keys?.createdAt, project, () => ctx.resolveSessionsSidebarProjectCreatedAt(project));
            const aCreated = createdAt(a);
            const bCreated = createdAt(b);
            if (aCreated !== bCreated) {
                return bCreated - aCreated; // newest project first
            }
            return a.name.localeCompare(b.name);
        }
        if (mode === 'lastMessage') {
            const lastMessageAt = (project: MobileProjectEntry): number =>
                sortKeyOf(keys?.lastMessageAt, project, () => ctx.resolveSessionsSidebarProjectLastMessageAt(project));
            const aLast = lastMessageAt(a);
            const bLast = lastMessageAt(b);
            if (aLast !== bLast) {
                return bLast - aLast; // most recent user message first
            }
            return a.name.localeCompare(b.name);
        }
        // 'default': running tasks first, then current, then selected, then recent activity, then name.
        const running = (project: MobileProjectEntry): number =>
            sortKeyOf(keys?.running, project, () => ctx.host.conversationIndexUi.countRunningTasks(project));
        const aRunning = running(a) > 0 ? 1 : 0;
        const bRunning = running(b) > 0 ? 1 : 0;
        if (aRunning !== bRunning) {
            return bRunning - aRunning;
        }
        if (a.isCurrent !== b.isCurrent) {
            return a.isCurrent ? -1 : 1;
        }
        const selectedId = ctx.host.agentsHubSelectedProjectId;
        const aSelected = selectedId && a.id === selectedId ? 1 : 0;
        const bSelected = selectedId && b.id === selectedId ? 1 : 0;
        if (aSelected !== bSelected) {
            return bSelected - aSelected;
        }
        const aTime = a.lastActiveAt ? Date.parse(a.lastActiveAt) : NaN;
        const bTime = b.lastActiveAt ? Date.parse(b.lastActiveAt) : NaN;
        const aValid = Number.isFinite(aTime) ? aTime : 0;
        const bValid = Number.isFinite(bTime) ? bTime : 0;
        if (aValid !== bValid) {
            return bValid - aValid;
        }
        return a.name.localeCompare(b.name);
}

function positionSessionsSidebarHeadPopover(popover: HTMLElement, anchor: HTMLElement): void {
        const margin = 8;
        const gap = 6;
        const anchorRect = anchor.getBoundingClientRect();
        const popoverWidth = popover.offsetWidth;
        const popoverHeight = popover.offsetHeight;
        const viewportWidth = window.innerWidth;
        const viewportHeight = window.innerHeight;
        let top = anchorRect.bottom + gap;
        if (top + popoverHeight > viewportHeight - margin) {
            const aboveTop = anchorRect.top - gap - popoverHeight;
            top = aboveTop >= margin ? aboveTop : Math.max(margin, viewportHeight - margin - popoverHeight);
        }
        let left = anchorRect.right - popoverWidth;
        left = Math.max(margin, Math.min(left, viewportWidth - popoverWidth - margin));
        popover.style.top = `${top}px`;
        popover.style.left = `${left}px`;
}

function dismissSessionsSidebarHeadPopoverOnOutside(
        popover: HTMLElement,
        anchor: HTMLElement,
        onDismiss: () => void,
): () => void {
        const isInside = (target: EventTarget | null): boolean => {
            if (!(target instanceof Node)) {
                return false;
            }
            return popover.contains(target) || anchor.contains(target);
        };
        const handlePointerDown = (event: PointerEvent): void => {
            if (isInside(event.target)) {
                return;
            }
            onDismiss();
        };
        const handleClick = (event: MouseEvent): void => {
            if (isInside(event.target)) {
                return;
            }
            onDismiss();
        };
        const handleKeydown = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') {
                event.preventDefault();
                onDismiss();
                window.setTimeout(() => anchor.focus(), 0);
            }
        };
        document.addEventListener('pointerdown', handlePointerDown, true);
        document.addEventListener('click', handleClick, true);
        document.addEventListener('keydown', handleKeydown, true);
        return () => {
            document.removeEventListener('pointerdown', handlePointerDown, true);
            document.removeEventListener('click', handleClick, true);
            document.removeEventListener('keydown', handleKeydown, true);
        };
}

function bindSessionsSidebarHeadPopoverKeyboard(
        popover: HTMLElement,
        anchor: HTMLButtonElement,
        initialIndex = 0,
        onDismiss: () => void,
): () => void {
        const items = [...popover.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)')];
        const focusAt = (index: number): void => {
            if (items.length === 0) {
                return;
            }
            const normalized = (index + items.length) % items.length;
            items.forEach((item, itemIndex) => item.tabIndex = itemIndex === normalized ? 0 : -1);
            items[normalized].focus();
        };
        items.forEach((item, index) => item.tabIndex = index === initialIndex ? 0 : -1);
        const handleKeydown = (event: KeyboardEvent): void => {
            const currentIndex = Math.max(0, items.indexOf(document.activeElement as HTMLButtonElement));
            if (event.key === 'ArrowDown') {
                event.preventDefault();
                focusAt(currentIndex + 1);
            } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                focusAt(currentIndex - 1);
            } else if (event.key === 'Home') {
                event.preventDefault();
                focusAt(0);
            } else if (event.key === 'End') {
                event.preventDefault();
                focusAt(items.length - 1);
            } else if (event.key === 'Escape') {
                event.preventDefault();
                onDismiss();
                window.setTimeout(() => anchor.focus(), 0);
            }
        };
        popover.addEventListener('keydown', handleKeydown);
        window.requestAnimationFrame(() => focusAt(initialIndex));
        return () => popover.removeEventListener('keydown', handleKeydown);
}

export function toggleSessionsSidebarProjectSortPopoverExtracted(ctx: MobileProjectsSessionsSidebarUiContext, anchor: HTMLButtonElement): void {
        if (ctx.sessionsSidebarSortPopover) {
            ctx.closeSessionsSidebarHeadPopovers();
            return;
        }
        ctx.closeSessionsSidebarHeadPopovers();
        const popover = document.createElement('div');
        popover.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover theia-mod-sort';
        popover.setAttribute('role', 'menu');
        const hasSearchQuery = (ctx.host?.query ?? '').trim().length > 0;
        const projects = Array.isArray(ctx.host?.projects)
            ? sortSessionsSidebarProjectsExtracted(ctx, ctx.host.projects)
            : [];
        const controlTowerModel = !hasSearchQuery && ctx.host?.conversationIndexUi
            ? collectWorkHubControlTowerModel(ctx, projects)
            : undefined;
        popover.setAttribute('aria-label', controlTowerModel
            ? nls.localize('qaap/sessionsSidebar/filterAndSort/title', 'Filter and sort')
            : nls.localize('qaap/sessionsSidebar/sort/title', 'Sort projects'));
        const activeBucket = controlTowerModel
            ? resolveActiveQaapControlTowerBucket(controlTowerModel, ctx.controlTowerSelectedBucket)
            : undefined;

        if (controlTowerModel) {
            const filterHeading = document.createElement('div');
            filterHeading.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover-heading';
            filterHeading.textContent = nls.localize('qaap/sessionsSidebar/filter/heading', 'Filter by status');
            popover.append(filterHeading);

            const appendFilterItem = (
                bucket: 'all' | (typeof QAAP_CONTROL_TOWER_BUCKET_ORDER)[number],
                labelText: string,
                checked: boolean,
                count?: number,
                icon?: HTMLElement,
            ): void => {
                const item = document.createElement('button');
                item.type = 'button';
                item.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover-item';
                item.dataset.qaapSidebarStatusFilter = bucket;
                item.setAttribute('role', 'menuitemradio');
                item.setAttribute('aria-checked', checked ? 'true' : 'false');
                const empty = count === 0 && !checked;
                if (empty) {
                    item.disabled = true;
                }
                if (icon) {
                    item.append(icon);
                }
                const label = document.createElement('span');
                label.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover-item-label';
                label.textContent = labelText;
                item.append(label);
                if (count !== undefined) {
                    const countBadge = document.createElement('span');
                    countBadge.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover-count';
                    countBadge.textContent = String(count);
                    item.append(countBadge);
                }
                const check = document.createElement('span');
                check.className = 'codicon codicon-check theia-mobile-work-hub-sessions-sidebar-head-popover-item-check';
                check.setAttribute('aria-hidden', 'true');
                check.style.visibility = checked ? 'visible' : 'hidden';
                item.append(check);
                item.addEventListener('click', () => {
                    ctx.controlTowerSelectedBucket = bucket === 'all' ? 'none' : bucket;
                    ctx.controlTowerExpandedAll = false;
                    ctx.closeSessionsSidebarHeadPopovers();
                    ctx.refreshWorkHubSessionsSidebarList(true);
                });
                popover.append(item);
            };

            appendFilterItem(
                'all',
                nls.localize('qaap/sessionsSidebar/filter/allTasks', 'All tasks'),
                activeBucket === undefined,
            );
            for (const bucket of QAAP_CONTROL_TOWER_BUCKET_ORDER) {
                const count = controlTowerModel.counts[bucket];
                appendFilterItem(
                    bucket,
                    controlTowerBucketLabel(bucket),
                    activeBucket === bucket,
                    count,
                    createControlTowerBucketIcon(bucket),
                );
            }

            const divider = document.createElement('div');
            divider.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover-divider';
            divider.setAttribute('role', 'separator');
            popover.append(divider);

            const sortHeading = document.createElement('div');
            sortHeading.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover-heading';
            sortHeading.textContent = nls.localize('qaap/sessionsSidebar/sort/title', 'Sort projects');
            popover.append(sortHeading);
        }

        const currentMode = ctx.getSessionsSidebarProjectSortMode();
        for (const entry of SESSIONS_SIDEBAR_PROJECT_SORT_MODES) {
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover-item';
            item.setAttribute('role', 'menuitemradio');
            item.setAttribute('aria-checked', entry.id === currentMode ? 'true' : 'false');
            const label = document.createElement('span');
            label.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover-item-label';
            label.textContent = nls.localize(entry.labelKey, entry.defaultLabel);
            const check = document.createElement('span');
            check.className = 'codicon codicon-check theia-mobile-work-hub-sessions-sidebar-head-popover-item-check';
            check.setAttribute('aria-hidden', 'true');
            check.style.visibility = entry.id === currentMode ? 'visible' : 'hidden';
            item.append(label, check);
            item.addEventListener('click', () => {
                ctx.setSessionsSidebarProjectSortMode(entry.id);
                ctx.closeSessionsSidebarHeadPopovers();
            });
            popover.append(item);
        }
        document.body.append(popover);
        const edgeFades = attachQaapScrollEdgeFades(popover);
        ctx.sessionsSidebarSortPopover = popover;
        anchor.setAttribute('aria-expanded', 'true');
        window.requestAnimationFrame(() => positionSessionsSidebarHeadPopover(popover, anchor));
        const dismissCleanup = dismissSessionsSidebarHeadPopoverOnOutside(popover, anchor, () => {
            ctx.closeSessionsSidebarHeadPopovers();
        });
        const originalClose = ctx.closeSessionsSidebarHeadPopovers.bind(ctx);
        const enabledMenuItems = [...popover.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)')];
        const initialFocusIndex = controlTowerModel
            ? Math.max(
                0,
                enabledMenuItems.findIndex(item => item.dataset.qaapSidebarStatusFilter === (activeBucket ?? 'all')),
            )
            : Math.max(0, SESSIONS_SIDEBAR_PROJECT_SORT_MODES.findIndex(entry => entry.id === currentMode));
        const keyboardCleanup = bindSessionsSidebarHeadPopoverKeyboard(
            popover,
            anchor,
            initialFocusIndex,
            () => ctx.closeSessionsSidebarHeadPopovers(),
        );
        ctx.closeSessionsSidebarHeadPopovers = (): void => {
            dismissCleanup();
            keyboardCleanup();
            edgeFades.dispose();
            popover.remove();
            ctx.sessionsSidebarSortPopover = undefined;
            anchor.setAttribute('aria-expanded', 'false');
            ctx.closeSessionsSidebarHeadPopovers = originalClose;
        };
}

export function toggleSessionsSidebarAddProjectPopoverExtracted(ctx: MobileProjectsSessionsSidebarUiContext, anchor: HTMLButtonElement): void {
        if (ctx.sessionsSidebarAddProjectPopover) {
            ctx.closeSessionsSidebarHeadPopovers();
            return;
        }
        ctx.closeSessionsSidebarHeadPopovers();
        const popover = document.createElement('div');
        popover.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover theia-mod-add-project';
        popover.setAttribute('role', 'menu');
        popover.setAttribute('aria-label', nls.localize('qaap/sessionsSidebar/addProject/title', 'Add project'));
        const startNew = document.createElement('button');
        startNew.type = 'button';
        startNew.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover-item';
        startNew.setAttribute('role', 'menuitem');
        const startNewIcon = document.createElement('span');
        startNewIcon.className = 'codicon codicon-repo theia-mobile-work-hub-sessions-sidebar-head-popover-item-icon';
        startNewIcon.setAttribute('aria-hidden', 'true');
        const startNewLabel = document.createElement('span');
        startNewLabel.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover-item-label';
        startNewLabel.textContent = nls.localize('qaap/mobileOpenRepo/startNewProject', 'Start new project');
        startNew.append(startNewIcon, startNewLabel);
        startNew.addEventListener('click', () => {
            ctx.closeSessionsSidebarHeadPopovers();
            void ctx.host.onStartNewProject();
        });
        const newLocal = document.createElement('button');
        newLocal.type = 'button';
        newLocal.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover-item';
        newLocal.setAttribute('role', 'menuitem');
        const newLocalIcon = document.createElement('span');
        newLocalIcon.className = 'codicon codicon-new-folder theia-mobile-work-hub-sessions-sidebar-head-popover-item-icon';
        newLocalIcon.setAttribute('aria-hidden', 'true');
        const newLocalLabel = document.createElement('span');
        newLocalLabel.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover-item-label';
        newLocalLabel.textContent = nls.localize('qaap/newProject/menuLocal', 'New local project');
        newLocal.append(newLocalIcon, newLocalLabel);
        newLocal.addEventListener('click', () => {
            ctx.closeSessionsSidebarHeadPopovers();
            void ctx.host.onStartNewLocalProject();
        });
        const addRepo = document.createElement('button');
        addRepo.type = 'button';
        addRepo.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover-item';
        addRepo.setAttribute('role', 'menuitem');
        const addRepoIcon = document.createElement('span');
        addRepoIcon.className = 'codicon codicon-repo-clone theia-mobile-work-hub-sessions-sidebar-head-popover-item-icon';
        addRepoIcon.setAttribute('aria-hidden', 'true');
        const addRepoLabel = document.createElement('span');
        addRepoLabel.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover-item-label';
        addRepoLabel.textContent = nls.localize('qaap/mobileProjects/newRepository', 'Add repository');
        addRepo.append(addRepoIcon, addRepoLabel);
        addRepo.addEventListener('click', () => {
            ctx.closeSessionsSidebarHeadPopovers();
            void ctx.host.onNewClick();
        });
        // Not in the window of an SSH server: a folder of this computer is not on the server; its "Open folder…" comes from the registry below.
        if (environment.electron.is() && !isQaapSshRemoteWindow()) {
            const openLocal = document.createElement('button');
            openLocal.type = 'button';
            openLocal.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover-item';
            openLocal.setAttribute('role', 'menuitem');
            const openLocalIcon = document.createElement('span');
            openLocalIcon.className = 'codicon codicon-folder-opened theia-mobile-work-hub-sessions-sidebar-head-popover-item-icon';
            openLocalIcon.setAttribute('aria-hidden', 'true');
            const openLocalLabel = document.createElement('span');
            openLocalLabel.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover-item-label';
            openLocalLabel.textContent = nls.localize('theia/qaap-work-hub/openLocalProject', 'Open local project');
            openLocal.append(openLocalIcon, openLocalLabel);
            openLocal.addEventListener('click', () => {
                ctx.closeSessionsSidebarHeadPopovers();
                void ctx.host.onOpenLocalProject();
            });
            popover.append(startNew, newLocal, openLocal, addRepo);
        } else {
            popover.append(startNew, newLocal, addRepo);
        }
        // Entries other packages add (the desktop app's "Open SSH server…"); none in the browser app.
        for (const action of qaapAddProjectActions.getActions()) {
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover-item';
            item.setAttribute('role', 'menuitem');
            const itemIcon = document.createElement('span');
            itemIcon.className = `codicon ${action.iconClass} theia-mobile-work-hub-sessions-sidebar-head-popover-item-icon`;
            itemIcon.setAttribute('aria-hidden', 'true');
            const itemLabel = document.createElement('span');
            itemLabel.className = 'theia-mobile-work-hub-sessions-sidebar-head-popover-item-label';
            itemLabel.textContent = action.label;
            item.append(itemIcon, itemLabel);
            item.addEventListener('click', () => {
                ctx.closeSessionsSidebarHeadPopovers();
                void Promise.resolve().then(() => action.run()).catch(error => console.error(`Project action '${action.id}' failed`, error));
            });
            popover.append(item);
        }
        document.body.append(popover);
        const edgeFades = attachQaapScrollEdgeFades(popover);
        ctx.sessionsSidebarAddProjectPopover = popover;
        anchor.setAttribute('aria-expanded', 'true');
        window.requestAnimationFrame(() => positionSessionsSidebarHeadPopover(popover, anchor));
        const dismissCleanup = dismissSessionsSidebarHeadPopoverOnOutside(popover, anchor, () => {
            ctx.closeSessionsSidebarHeadPopovers();
        });
        const originalClose = ctx.closeSessionsSidebarHeadPopovers.bind(ctx);
        const keyboardCleanup = bindSessionsSidebarHeadPopoverKeyboard(
            popover,
            anchor,
            0,
            () => ctx.closeSessionsSidebarHeadPopovers(),
        );
        ctx.closeSessionsSidebarHeadPopovers = (): void => {
            dismissCleanup();
            keyboardCleanup();
            edgeFades.dispose();
            popover.remove();
            ctx.sessionsSidebarAddProjectPopover = undefined;
            anchor.setAttribute('aria-expanded', 'false');
            ctx.closeSessionsSidebarHeadPopovers = originalClose;
        };
}
