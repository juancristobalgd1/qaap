import type { TranscriptTerminalSliderState } from './mobile-projects-transcript-surfaces-ui';
import type { MobileProjectsTranscriptSurfacesUiContext } from './mobile-projects-transcript-surfaces-ui-context';
// Extracted from mobile-projects-transcript-surfaces-ui.ts

import { nls } from '@theia/core/lib/common/nls';
import { TerminalWidget } from '@theia/terminal/lib/browser/base/terminal-widget';
import {
    type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { isTerminalDoesNotExistError } from '@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-dev-errors';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import {
    createTranscriptTerminalStagingHost,
    createTranscriptTerminalSurface,
    getTranscriptTerminalContext,
    parkTranscriptTerminalSurface,
    scheduleTranscriptTerminalResize,
    type TranscriptTerminalPersistedWorkspace,
    type TranscriptTerminalSurface,
    type TranscriptTerminalViewServices,
} from '@theia/qaap-transcript/lib/browser/qaap-transcript-terminal-view';
import { registerQaapWorkHubTerminalContext } from '@theia/qaap-adapters/lib/browser/qaap-work-hub-terminal-context';
import { resolveInteractiveAgentCliBin, resolveInteractiveAgentLoginCommand } from '@theia/qaap-shared-core/lib/common/qaap-agent-tui-command';
import { resolveAgentDisplayLabel } from '@theia/qaap-agents-ui/lib/browser/qaap-agent-ui';
import {
    type TranscriptWorkspaceSurfaceKey,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-workspace-surfaces-cache';
import {
    toPersistedTerminalWorkspace as toPersistedTerminalWorkspaceHelper,
} from '@theia/qaap-transcript/lib/browser/mobile-projects-transcript-surfaces-helpers';

export async function ensureTranscriptTerminalTabExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): Promise<void> {
    const host = ctx.executionTerminalHost();
    if (!host) {
        return;
    }
    const workspaceKey = ctx.resolveTranscriptWorkspaceKey(project, summary);
    if (!workspaceKey && project.github && ctx.host.projectsService) {
        void ctx.host.projectsService.prepareProjectCwd(project).then(prepared => {
            if (!prepared || !ctx.executionTerminalHost()?.isConnected || ctx.host.executionSurfaceTabsUi.activeExecutionTab(project) !== 'terminal') {
                return;
            }
            ctx.host.preparedCwdByProjectId.set(project.id, prepared);
            void ctx.ensureTranscriptTerminalTab(project, summary);
        });
    }
    if (!workspaceKey) {
        ctx.detachTranscriptTerminalFromHost();
        host.replaceChildren();
        const note = document.createElement('div');
        note.className = 'theia-mobile-transcript-terminal-note';
        note.textContent = nls.localize(
            'qaap/mobileProjects/terminalUnavailable',
            'Terminal is unavailable for this conversation (no workspace path).',
        );
        host.append(note);
        return;
    }
    const cwd = ctx.resolveTranscriptProjectCwd(project, summary);
    const services = ctx.host.createTranscriptTerminalViewServices?.();
    if (!cwd || !services) {
        return;
    }
    if (!host.isConnected) {
        return;
    }

    ctx.ensureTranscriptTerminalChrome(host, workspaceKey, cwd, services, project, summary);
    let state = ctx.host.transcriptTerminalSlidesByWorkspace.get(workspaceKey);
    if (!state) {
        state = { surfaces: [], activeIndex: 0, restorePending: true };
        ctx.host.transcriptTerminalSlidesByWorkspace.set(workspaceKey, state);
    }
    // Concurrent mounts of the same workspace (tab activation, the prepared-cwd retry,
    // a docked panel re-request) share one restore/auto-create. Otherwise a second mount
    // sees the still-empty list while the first awaits the restore, creates a shell, and
    // the restore then adds the persisted ones too: one extra terminal per page load.
    if (!state.ensuring) {
        const target = state;
        target.ensuring = (async () => {
            if (target.restorePending) {
                target.restorePending = false;
                await ctx.restoreTranscriptTerminalSlides(workspaceKey, cwd, services);
            }
            const current = ctx.host.transcriptTerminalSlidesByWorkspace.get(workspaceKey);
            if (current && current.surfaces.length === 0 && !current.suppressAutoCreate) {
                await ctx.createTranscriptTerminalSlide(workspaceKey, cwd, services, project, summary);
            }
        })().finally(() => {
            target.ensuring = undefined;
        });
    }
    await state.ensuring;
    state = ctx.host.transcriptTerminalSlidesByWorkspace.get(workspaceKey);
    if (state && state.surfaces.length > 0) {
        ctx.renderTranscriptTerminalSlides(workspaceKey);
    }
}

export function ensureTranscriptTerminalChromeExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, host: HTMLElement,
    workspaceKey: TranscriptWorkspaceSurfaceKey,
    cwd: string,
    services: TranscriptTerminalViewServices,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): void {
    if (ctx.host.transcriptTerminalSlider?.parentElement === host
        && ctx.host.transcriptTerminalToolbar?.parentElement === host
        && ctx.host.transcriptTerminalDots?.parentElement === ctx.host.transcriptTerminalToolbar) {
        return;
    }
    for (const state of ctx.host.transcriptTerminalSlidesByWorkspace.values()) {
        for (const surface of state.surfaces) {
            parkTranscriptTerminalSurface(surface);
        }
    }
    host.classList.add('theia-mobile-transcript-terminal');
    host.replaceChildren();

    const toolbar = document.createElement('div');
    toolbar.className = 'theia-mobile-transcript-terminal-toolbar';
    const switcher = document.createElement('div');
    switcher.className = 'theia-mobile-transcript-terminal-switcher';
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'theia-mobile-transcript-terminal-add codicon codicon-add';
    addBtn.title = services.localize('qaap/mobileProjects/transcriptTerminalNew', 'New terminal');
    addBtn.setAttribute('aria-label', addBtn.title);
    addBtn.addEventListener('click', () => {
        void ctx.createTranscriptTerminalSlide(workspaceKey, cwd, services, project, summary, true);
    });
    // `+` sits right after the last terminal tab, like a browser's new-tab button.
    toolbar.append(switcher, addBtn);

    // Agent TUI selector — lives in the terminal toolbar, right-aligned after the switcher.
    const tuiSelect = ctx.host.executionSurfaceTabsUi.createTerminalAgentTuiSelect();
    tuiSelect.classList.add('theia-mobile-transcript-terminal-agent-tui-toolbar-host');
    toolbar.append(tuiSelect);

    const slider = document.createElement('div');
    slider.className = 'theia-mobile-transcript-terminal-slider';
    host.append(toolbar, slider);
    ctx.host.transcriptTerminalToolbar = toolbar;
    ctx.host.transcriptTerminalSlider = slider;
    ctx.host.transcriptTerminalDots = switcher;
}

export async function createTranscriptTerminalSlideExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, workspaceKey: TranscriptWorkspaceSurfaceKey,
    cwd: string,
    services: TranscriptTerminalViewServices,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    activateNewest = false,): Promise<void> {
    const host = ctx.executionTerminalHost();
    if (!host?.isConnected) {
        return;
    }
    try {
        await ctx.mountFreshTranscriptTerminalSlide(
            workspaceKey, cwd, services, project, summary, activateNewest,
        );
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Stale Work Hub PTY ids survive VPS/backend restarts in browser storage. Clear and retry once.
        if (isTerminalDoesNotExistError(message)) {
            try {
                await services.saveWorkspaceState(workspaceKey, undefined);
                await ctx.mountFreshTranscriptTerminalSlide(
                    workspaceKey, cwd, services, project, summary, activateNewest,
                );
                return;
            } catch (retryError) {
                ctx.showTranscriptTerminalError(host, services, retryError);
                return;
            }
        }
        ctx.showTranscriptTerminalError(host, services, error);
    }
}

export async function mountFreshTranscriptTerminalSlideExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, workspaceKey: TranscriptWorkspaceSurfaceKey,
    cwd: string,
    services: TranscriptTerminalViewServices,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    activateNewest: boolean,): Promise<void> {
    const staging = createTranscriptTerminalStagingHost();
    const surface = await createTranscriptTerminalSurface(staging, cwd, services);
    registerTranscriptTerminalContext(ctx, workspaceKey, cwd, services, project, summary, surface);
    const state = ctx.host.transcriptTerminalSlidesByWorkspace.get(workspaceKey) ?? { surfaces: [], activeIndex: 0 };
    state.suppressAutoCreate = false;
    state.surfaces.push(surface);
    state.activeIndex = activateNewest ? state.surfaces.length - 1 : Math.max(0, state.activeIndex);
    ctx.host.transcriptTerminalSlidesByWorkspace.set(workspaceKey, state);
    void ctx.persistTranscriptTerminalWorkspace(workspaceKey);
    if (ctx.host.executionSurfaceTabsUi.activeExecutionTab(project) === 'terminal'
        && ctx.resolveTranscriptWorkspaceKey(project, summary) === workspaceKey) {
        ctx.renderTranscriptTerminalSlides(workspaceKey);
    }
}

export function showTranscriptTerminalErrorExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, host: HTMLElement,
    services: TranscriptTerminalViewServices,
    error: unknown,): void {
    if (!host.isConnected) {
        return;
    }
    for (const state of ctx.host.transcriptTerminalSlidesByWorkspace.values()) {
        for (const surface of state.surfaces) {
            parkTranscriptTerminalSurface(surface);
        }
    }
    const slider = ctx.host.transcriptTerminalSlider;
    if (slider) {
        slider.replaceChildren();
    }
    const note = document.createElement('div');
    note.className = 'theia-mobile-transcript-terminal-error';
    const message = error instanceof Error ? error.message : String(error);
    note.textContent = services.localize(
        'qaap/mobileProjects/transcriptTerminalFailed',
        'Could not start the terminal: {0}',
        message,
    );
    slider?.append(note);
    console.error('[qaap-mobile-shell] transcript terminal failed', error);
}

export async function launchAgentTuiInTranscriptTerminalExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    agentId: string,
    options?: { readonly login?: boolean; readonly command?: string; readonly cliBin?: string },): Promise<void> {
    // `cliBin` is the Antigravity CLI the server resolved; the TUI and the login command must agree on it.
    const command = options?.command?.trim() || (options?.login
        ? resolveInteractiveAgentLoginCommand(agentId, options.cliBin)
        : resolveInteractiveAgentCliBin(agentId, options?.cliBin));
    if (!command) {
        return;
    }
    ctx.host.executionSurfaceTabsUi.selectTranscriptTab('terminal', project, summary);
    await ctx.ensureTranscriptTerminalTab(project, summary);
    const workspaceKey = ctx.resolveTranscriptWorkspaceKey(project, summary);
    const cwd = ctx.resolveTranscriptProjectCwd(project, summary);
    const services = ctx.host.createTranscriptTerminalViewServices?.();
    if (!workspaceKey || !cwd || !services) {
        return;
    }
    await ctx.createTranscriptTerminalSlide(workspaceKey, cwd, services, project, summary, true);
    const state = ctx.host.transcriptTerminalSlidesByWorkspace.get(workspaceKey);
    const surface = state?.surfaces[state.activeIndex];
    if (!surface || surface.terminal.isDisposed) {
        return;
    }
    const title = resolveAgentDisplayLabel(agentId);
    try {
        surface.terminal.title.label = options?.login
            ? nls.localize('qaap/mobileProjects/terminalAgentSignInTitle', 'Sign in · {0}', title)
            : title;
    } catch {
        /* title is best-effort */
    }
    ctx.renderTranscriptTerminalSlides(workspaceKey);
    await new Promise<void>(resolve => {
        window.setTimeout(resolve, 120);
    });
    if (!surface.terminal.isDisposed) {
        surface.terminal.sendText(`${command}\n`);
    }
}

export async function launchCommandInTranscriptTerminalExtracted(
    ctx: MobileProjectsTranscriptSurfacesUiContext,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    title: string,
    command: string,
): Promise<boolean> {
    const trimmed = command.trim();
    if (!trimmed) {
        return false;
    }
    ctx.host.executionSurfaceTabsUi.selectTranscriptTab('terminal', project, summary);
    await ctx.ensureTranscriptTerminalTab(project, summary);
    const workspaceKey = ctx.resolveTranscriptWorkspaceKey(project, summary);
    const cwd = ctx.resolveTranscriptProjectCwd(project, summary);
    const services = ctx.host.createTranscriptTerminalViewServices?.();
    if (!workspaceKey || !cwd || !services) {
        return false;
    }
    await ctx.createTranscriptTerminalSlide(workspaceKey, cwd, services, project, summary, true);
    const state = ctx.host.transcriptTerminalSlidesByWorkspace.get(workspaceKey);
    const surface = state?.surfaces[state.activeIndex];
    if (!surface || surface.terminal.isDisposed) {
        return false;
    }
    if (title.trim()) {
        try {
            surface.terminal.title.label = title.trim();
        } catch {
            /* title is best-effort */
        }
    }
    ctx.renderTranscriptTerminalSlides(workspaceKey);
    await new Promise<void>(resolve => {
        window.setTimeout(resolve, 120);
    });
    if (surface.terminal.isDisposed) {
        return false;
    }
    surface.terminal.sendText(`${trimmed}\n`);
    return true;
}

const inFlightTerminalAttaches = new WeakMap<object, Map<string, Promise<void>>>();

/**
 * Opens the Work Hub Terminal tab (right-side aux panel on desktop) and attaches or focuses an
 * existing backend PTY by `terminalId` (e.g. opened by an agent via `terminal_open`).
 */
export async function attachTranscriptTerminalByIdExtracted(
    ctx: MobileProjectsTranscriptSurfacesUiContext,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    terminalId: number,
    titleLabel?: string,
): Promise<void> {
    if (!Number.isInteger(terminalId) || terminalId < 0) {
        return;
    }
    const workspaceKey = ctx.resolveTranscriptWorkspaceKey(project, summary);
    const dedupeKey = `${workspaceKey ?? project.id}:${terminalId}`;
    let map = inFlightTerminalAttaches.get(ctx.host);
    if (!map) {
        map = new Map();
        inFlightTerminalAttaches.set(ctx.host, map);
    }
    const existingAttach = map.get(dedupeKey);
    if (existingAttach) {
        return existingAttach;
    }

    const work = (async () => {
        // Prevent selectTranscriptTab -> ensureTranscriptTerminalTab from spawning a stray empty shell
        // when this workspace had no terminals yet; we will attach directly to `terminalId`.
        let seededSuppress = false;
        if (workspaceKey) {
            let preState = ctx.host.transcriptTerminalSlidesByWorkspace.get(workspaceKey);
            if (!preState) {
                preState = { surfaces: [], activeIndex: 0, restorePending: true, suppressAutoCreate: true };
                ctx.host.transcriptTerminalSlidesByWorkspace.set(workspaceKey, preState);
                seededSuppress = true;
            } else if (preState.surfaces.length === 0 && !preState.suppressAutoCreate) {
                preState.suppressAutoCreate = true;
                seededSuppress = true;
            }
        }

        ctx.host.executionSurfaceTabsUi.selectTranscriptTab('terminal', project, summary);
        await ctx.ensureTranscriptTerminalTab(project, summary);

        const resolvedKey = ctx.resolveTranscriptWorkspaceKey(project, summary);
        const cwd = ctx.resolveTranscriptProjectCwd(project, summary);
        const services = ctx.host.createTranscriptTerminalViewServices?.();
        const host = ctx.executionTerminalHost();
        if (!resolvedKey || !cwd || !services || !host?.isConnected) {
            return;
        }
        ctx.ensureTranscriptTerminalChrome(host, resolvedKey, cwd, services, project, summary);

        let state = ctx.host.transcriptTerminalSlidesByWorkspace.get(resolvedKey);
        if (!state) {
            state = { surfaces: [], activeIndex: 0 };
            ctx.host.transcriptTerminalSlidesByWorkspace.set(resolvedKey, state);
        }

        const existingIndex = state.surfaces.findIndex(
            candidate => !candidate.terminal.isDisposed && candidate.terminal.terminalId === terminalId,
        );
        if (existingIndex >= 0) {
            state.suppressAutoCreate = false;
            state.activeIndex = existingIndex;
            const surface = state.surfaces[existingIndex];
            if (titleLabel?.trim()) {
                try {
                    surface.terminal.title.label = titleLabel.trim();
                    surface.terminal.title.caption = titleLabel.trim();
                } catch {
                    // Best-effort title update.
                }
            }
            void ctx.persistTranscriptTerminalWorkspace(resolvedKey);
            ctx.renderTranscriptTerminalSlides(resolvedKey);
            return;
        }

        try {
            const staging = createTranscriptTerminalStagingHost();
            const surface = await createTranscriptTerminalSurface(staging, cwd, services, {
                terminalId,
                ...(titleLabel?.trim() ? { titleLabel: titleLabel.trim() } : {}),
            });
            registerTranscriptTerminalContext(ctx, resolvedKey, cwd, services, project, summary, surface);
            const latestState = ctx.host.transcriptTerminalSlidesByWorkspace.get(resolvedKey) ?? state;
            latestState.suppressAutoCreate = false;
            const duplicateIdx = latestState.surfaces.findIndex(
                candidate => !candidate.terminal.isDisposed && candidate.terminal.terminalId === surface.terminal.terminalId,
            );
            if (duplicateIdx >= 0) {
                surface.dispose.dispose();
                latestState.activeIndex = duplicateIdx;
            } else {
                latestState.surfaces.push(surface);
                latestState.activeIndex = latestState.surfaces.length - 1;
            }
            ctx.host.transcriptTerminalSlidesByWorkspace.set(resolvedKey, latestState);
            void ctx.persistTranscriptTerminalWorkspace(resolvedKey);
            if (ctx.host.executionSurfaceTabsUi.activeExecutionTab(project) === 'terminal'
                && ctx.resolveTranscriptWorkspaceKey(project, summary) === resolvedKey) {
                ctx.renderTranscriptTerminalSlides(resolvedKey);
            }
        } catch (error) {
            if (seededSuppress) {
                const latestState = ctx.host.transcriptTerminalSlidesByWorkspace.get(resolvedKey);
                if (latestState) {
                    latestState.suppressAutoCreate = false;
                }
            }
            console.warn('[qaap-mobile-shell] failed to attach agent terminal in Work Hub', { terminalId, error });
        }
    })().finally(() => {
        map?.delete(dedupeKey);
    });

    map.set(dedupeKey, work);
    return work;
}

export function renderTranscriptTerminalSlidesExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, workspaceKey: TranscriptWorkspaceSurfaceKey): void {
    const slider = ctx.host.transcriptTerminalSlider;
    const state = ctx.host.transcriptTerminalSlidesByWorkspace.get(workspaceKey);
    if (!slider || !state) {
        return;
    }
    for (const surface of state.surfaces) {
        parkTranscriptTerminalSurface(surface);
    }
    slider.replaceChildren();
    const active = state.surfaces[state.activeIndex];
    if (active) {
        const slide = document.createElement('div');
        slide.className = 'theia-mobile-transcript-terminal-slide theia-mod-active';
        slide.dataset.index = String(state.activeIndex);
        slide.append(active.mountHost);
        slider.append(slide);
        scheduleTranscriptTerminalResize(active.terminal);
        ctx.syncTranscriptTerminalResizeObserver(slider, active.terminal);
    } else {
        ctx.syncTranscriptTerminalResizeObserver(undefined, undefined);
        const empty = document.createElement('div');
        empty.className = 'theia-mobile-transcript-terminal-note';
        empty.textContent = nls.localize(
            'qaap/mobileProjects/transcriptTerminalEmpty',
            'No terminals open. Create one with +.',
        );
        slider.append(empty);
    }
    ctx.renderTranscriptTerminalDots(workspaceKey);
}

export function syncTranscriptTerminalResizeObserverExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, slider: HTMLElement | undefined,
    terminal: TerminalWidget | undefined,): void {
    ctx.host.transcriptTerminalResizeObserver?.disconnect();
    ctx.host.transcriptTerminalResizeObserver = undefined;
    if (!slider || !terminal || typeof ResizeObserver === 'undefined') {
        return;
    }
    ctx.host.transcriptTerminalResizeObserver = new ResizeObserver(() => {
        if (terminal.isAttached && !slider.hidden) {
            scheduleTranscriptTerminalResize(terminal);
        }
    });
    const resizeTargets = [
        slider.parentElement,
        slider,
        terminal.node.parentElement,
        terminal.node,
        terminal.node.querySelector<HTMLElement>('.terminal-container'),
        terminal.node.querySelector<HTMLElement>('.xterm'),
    ];
    for (const target of resizeTargets) {
        if (target) {
            ctx.host.transcriptTerminalResizeObserver.observe(target);
        }
    }
}

export function renderTranscriptTerminalDotsExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, workspaceKey: TranscriptWorkspaceSurfaceKey): void {
    const dots = ctx.host.transcriptTerminalDots;
    const state = ctx.host.transcriptTerminalSlidesByWorkspace.get(workspaceKey);
    if (!dots || !state) {
        return;
    }
    dots.replaceChildren();
    state.surfaces.forEach((surface, index) => {
        // Keep the close control as a sibling-level interactive element. A button
        // nested in another button is invalid HTML and behaves inconsistently in
        // Safari/WebKit, especially when switching terminal surfaces by touch.
        const tab = document.createElement('div');
        tab.className = 'theia-mobile-transcript-terminal-tab';
        tab.setAttribute('role', 'tab');
        tab.tabIndex = 0;
        tab.classList.toggle('theia-mod-active', index === state.activeIndex);
        tab.setAttribute('aria-selected', String(index === state.activeIndex));
        const title = ctx.resolveTranscriptTerminalTabTitle(surface, index);
        tab.title = title;
        tab.setAttribute('aria-label', title);
        const activate = (): void => {
            state.activeIndex = index;
            void ctx.persistTranscriptTerminalWorkspace(workspaceKey);
            ctx.renderTranscriptTerminalSlides(workspaceKey);
            ctx.renderTranscriptTerminalDots(workspaceKey);
        };
        tab.addEventListener('click', activate);
        tab.addEventListener('keydown', event => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                activate();
            }
        });

        const icon = document.createElement('span');
        icon.className = 'theia-mobile-transcript-terminal-tab-icon codicon codicon-terminal';
        icon.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.className = 'theia-mobile-transcript-terminal-tab-label';
        label.textContent = title;
        tab.append(icon, label);

        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'theia-mobile-transcript-terminal-tab-close codicon codicon-close';
        close.title = nls.localize('qaap/mobileProjects/transcriptTerminalClose', 'Close terminal');
        close.setAttribute('aria-label', close.title);
        close.addEventListener('click', event => {
            event.stopPropagation();
            ctx.closeTranscriptTerminalTab(workspaceKey, index);
        });
        tab.append(close);

        dots.append(tab);
    });
}

export function closeTranscriptTerminalTabExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, workspaceKey: TranscriptWorkspaceSurfaceKey, index: number): void {
    const state = ctx.host.transcriptTerminalSlidesByWorkspace.get(workspaceKey);
    if (!state) {
        return;
    }
    const [removed] = state.surfaces.splice(index, 1);
    removed?.dispose.dispose();
    if (state.surfaces.length === 0) {
        state.activeIndex = 0;
        state.suppressAutoCreate = true;
    } else if (state.activeIndex >= state.surfaces.length) {
        state.activeIndex = state.surfaces.length - 1;
    }
    ctx.host.transcriptTerminalSlidesByWorkspace.set(workspaceKey, state);
    void ctx.persistTranscriptTerminalWorkspace(workspaceKey);
    ctx.renderTranscriptTerminalSlides(workspaceKey);
}

export async function restoreTranscriptTerminalSlidesExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, workspaceKey: TranscriptWorkspaceSurfaceKey,
    cwd: string,
    services: TranscriptTerminalViewServices,): Promise<void> {
    const persisted = await services.loadWorkspaceState(workspaceKey);
    if (!persisted || persisted.terminals.length === 0) {
        return;
    }
    const state = ctx.host.transcriptTerminalSlidesByWorkspace.get(workspaceKey) ?? { surfaces: [], activeIndex: 0 };
    if (state.surfaces.length > 0) {
        return;
    }
    for (const terminalState of persisted.terminals) {
        try {
            const staging = createTranscriptTerminalStagingHost();
            const surface = await createTranscriptTerminalSurface(staging, cwd, services, terminalState);
            const project = ctx.host.transcriptOpenProject;
            const summary = ctx.host.transcriptOpenSummary;
            if (project && summary) {
                registerTranscriptTerminalContext(ctx, workspaceKey, cwd, services, project, summary, surface);
            }
            state.surfaces.push(surface);
        } catch (error) {
            console.warn('[qaap-mobile-shell] failed to restore WorkHub terminal', error);
        }
    }
    state.activeIndex = Math.min(
        Math.max(0, persisted.activeIndex),
        Math.max(0, state.surfaces.length - 1),
    );
    ctx.host.transcriptTerminalSlidesByWorkspace.set(workspaceKey, state);
    void ctx.persistTranscriptTerminalWorkspace(workspaceKey);
}

function registerTranscriptTerminalContext(ctx: MobileProjectsTranscriptSurfacesUiContext, workspaceKey: TranscriptWorkspaceSurfaceKey,
    cwd: string,
    services: TranscriptTerminalViewServices,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    surface: TranscriptTerminalSurface,): void {
    registerQaapWorkHubTerminalContext(surface.terminal, {
        createNewTerminal: async () => {
            await ctx.createTranscriptTerminalSlide(workspaceKey, cwd, services, project, summary, true);
        },
        closeTerminal: async () => {
            const state = ctx.host.transcriptTerminalSlidesByWorkspace.get(workspaceKey);
            const index = state?.surfaces.indexOf(surface) ?? -1;
            if (index >= 0) {
                ctx.closeTranscriptTerminalTab(workspaceKey, index);
            }
        },
        askAi: async (question: string) => {
            await focusWorkHubChatInput(
                ctx,
                project,
                summary,
                getTranscriptTerminalContext(surface.terminal),
                question,
                true,
            );
        },
    });
    surface.terminal.onTerminalDidClose(() => {
        const state = ctx.host.transcriptTerminalSlidesByWorkspace.get(workspaceKey);
        const index = state?.surfaces.indexOf(surface) ?? -1;
        if (!state || index < 0) {
            return;
        }
        state.surfaces.splice(index, 1);
        state.activeIndex = state.surfaces.length === 0
            ? 0
            : Math.min(state.activeIndex, state.surfaces.length - 1);
        state.suppressAutoCreate = state.surfaces.length === 0;
        ctx.host.transcriptTerminalSlidesByWorkspace.set(workspaceKey, state);
        void ctx.persistTranscriptTerminalWorkspace(workspaceKey);
        const openProject = ctx.host.transcriptOpenProject;
        const openSummary = ctx.host.transcriptOpenSummary;
        if (openProject && openSummary
            && ctx.resolveTranscriptWorkspaceKey(openProject, openSummary) === workspaceKey) {
            ctx.renderTranscriptTerminalSlides(workspaceKey);
        }
    });
}

async function focusWorkHubChatInput(ctx: MobileProjectsTranscriptSurfacesUiContext,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    terminalContext?: string,
    question?: string,
    submit = false,): Promise<void> {
    const activeProject = ctx.host.transcriptOpenProject ?? project;
    const activeSummary = ctx.host.transcriptOpenSummary ?? summary;
    ctx.host.executionSurfaceTabsUi.selectTranscriptTab('messages', activeProject, activeSummary);

    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
        const input = ctx.host.transcriptComposerHost?.querySelector<HTMLTextAreaElement>(
            '.theia-mobile-projects-sticky-composer-input',
        );
        if (input?.isConnected && !input.disabled) {
            if (terminalContext?.trim() || question?.trim()) {
                const contextMarker = nls.localize(
                    'qaap/mobileProjects/terminalContextHeader',
                    '### Terminal context',
                );
                const questionMarker = nls.localize(
                    'qaap/mobileProjects/terminalContextQuestion',
                    'Question:',
                );
                const nextDraft = terminalContext?.trim()
                    ? [
                        contextMarker,
                        '',
                        '```text',
                        terminalContext.trim(),
                        '```',
                        '',
                        questionMarker,
                        ` ${question?.trim() ?? ''}`,
                    ].join('\n')
                    : question?.trim() ?? '';
                ctx.host.transcriptComposerDraft = nextDraft;
                input.value = nextDraft;
                input.dispatchEvent(new Event('input', { bubbles: true }));
            }
            input.focus({ preventScroll: true });
            input.setSelectionRange(input.value.length, input.value.length);
            if (submit) {
                await submitWorkHubChat(ctx.host.transcriptComposerHost);
            }
            return;
        }
        await new Promise<void>(resolve => window.setTimeout(resolve, 50));
    }
    throw new Error('The Work Hub chat composer did not become available.');
}

async function submitWorkHubChat(host: HTMLElement | undefined): Promise<void> {
    if (!host) {
        return;
    }
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
        const sendButton = host.querySelector<HTMLButtonElement>(
            '.theia-mobile-projects-sticky-composer-send',
        );
        if (sendButton?.isConnected && !sendButton.disabled) {
            sendButton.click();
            return;
        }
        await new Promise<void>(resolve => window.setTimeout(resolve, 50));
    }
}

export async function persistTranscriptTerminalWorkspaceExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, workspaceKey: TranscriptWorkspaceSurfaceKey): Promise<void> {
    const services = ctx.host.createTranscriptTerminalViewServices?.();
    if (!services) {
        return;
    }
    const state = ctx.host.transcriptTerminalSlidesByWorkspace.get(workspaceKey);
    const persisted = ctx.toPersistedTerminalWorkspace(state);
    await services.saveWorkspaceState(workspaceKey, persisted);
}

export function toPersistedTerminalWorkspaceExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext, state: TranscriptTerminalSliderState | undefined,): TranscriptTerminalPersistedWorkspace | undefined {
    return toPersistedTerminalWorkspaceHelper(state);
}

export function detachTranscriptFilesFromHostExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext): void {
    ctx.hideHeaderFilesMoreButton();
    ctx.hideHeaderViewModeSwitch();
    const host = ctx.executionFilesHost();
    if (host) {
        host.querySelector('.theia-mobile-transcript-files')?.remove();
        host.querySelector('.theia-mobile-transcript-files-note')?.remove();
    }
    ctx.host.transcriptFilesAttachedKey = undefined;
}

export function detachTranscriptTerminalFromHostExtracted(ctx: MobileProjectsTranscriptSurfacesUiContext): void {
    ctx.syncTranscriptTerminalResizeObserver(undefined, undefined);
    for (const state of ctx.host.transcriptTerminalSlidesByWorkspace.values()) {
        for (const surface of state.surfaces) {
            parkTranscriptTerminalSurface(surface);
        }
    }
    const host = ctx.executionTerminalHost();
    if (host) {
        host.replaceChildren();
        host.classList.remove('theia-mobile-transcript-terminal');
    }
    ctx.host.transcriptTerminalToolbar = undefined;
    ctx.host.transcriptTerminalSlider = undefined;
    ctx.host.transcriptTerminalDots = undefined;
}
