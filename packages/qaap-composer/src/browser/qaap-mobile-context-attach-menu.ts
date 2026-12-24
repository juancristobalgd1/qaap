// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import {
    AIContextVariable,
    AIVariableResolutionRequest,
    AIVariableService,
    PromptText,
} from '@theia/ai-core';
import { SkillService } from '@theia/ai-core/lib/browser/skill-service';
import { FILE_VARIABLE } from '@theia/ai-core/lib/browser/file-variable-contribution';
import { IMAGE_CONTEXT_VARIABLE } from '@theia/ai-chat/lib/common/image-context-variable';
import { TASK_CONTEXT_VARIABLE } from '@theia/ai-chat/lib/browser/task-context-variable';
import { QuickInputService, nls } from '@theia/core';
import { showWorkHubInputDialog } from '@theia/qaap-mobile-shell/lib/browser/qaap-work-hub-dialog';
import { FileUploadService } from '@theia/filesystem/lib/common/upload/file-upload';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import {
    attachDeviceFilesOptimistic,
    attachDeviceImagesFromPicker,
    attachDeviceFilesFromPicker,
    pickFilesFromDevice,
    type MobileComposerAttachHandlers,
} from './qaap-mobile-composer-device-attach';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { attachQaapScrollEdgeFades } from '@theia/qaap-mobile-shell/lib/browser/qaap-scroll-edge-fades';
import { Disposable } from '@theia/core/lib/common/disposable';
import { QaapUserMcpAttachmentStore } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-attachment-store';
import { QaapUserMcpConnectFlow } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-connect-flow';
import { QaapUserMcpService } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-service';
import { createMobileUserMcpAttachContext, switchUserMcpServer } from './qaap-mobile-user-mcp-attach-section';
import {
    type MobileMcpAttachOptions,
    renderMobileMcpAttachView,
} from './qaap-mobile-mcp-attach-menu';
import { resolveComposerProjectFileAttachment } from '../common/qaap-mobile-composer-project-file-attach';
import { QAAP_EDITOR_CONTEXT_VARIABLE_NAME } from '../common/qaap-composer-editor-context-bridge-core';
import {
    positionStickyComposerPopover,
    wireStickyComposerPopoverPosition,
} from '@theia/qaap-transcript/lib/browser/qaap-sticky-composer-popover';
import { getComposerImprovePromptAction } from './qaap-composer-improve-prompt-action';
import {
    getQaapPluginsMarketplaceEntry,
    isQaapPluginsMarketplaceEnabled,
    type QaapComposerPlugin,
} from '../common/qaap-plugins-marketplace-entry';

const QUERY_CONTEXT = { type: 'context-variable-picker' };

const MOBILE_CONTEXT_ATTACH_EXCLUDED_VARIABLE_NAMES = new Set([
    FILE_VARIABLE.name,
    IMAGE_CONTEXT_VARIABLE.name,
    TASK_CONTEXT_VARIABLE.name,
]);

/** One workspace file in the composer's "File" view. */
export interface ComposerProjectFileMatch {
    /** Root-prefixed path: the `#file` variable's argument. */
    readonly path: string;
    readonly name: string;
    /** Folder shown under the name ('' at the root). */
    readonly folder: string;
    /** File-icon theme class from the label provider; the generic file codicon when absent. */
    readonly iconClass?: string;
}

export interface MobileContextAttachServices {
    readonly fileUploadService: FileUploadService;
    readonly fileService: FileService;
    readonly workspaceService: WorkspaceService;
    /**
     * Searches the workspace for the in-composer "File" view; without it "File" opens the quick pick.
     * `fallbackRootUri` is the composer's project folder, searched when no workspace root is open (Work Hub).
     */
    readonly searchProjectFiles?: (query: string, fallbackRootUri?: string) => Promise<readonly ComposerProjectFileMatch[]>;
}

type MobileContextAttachMenuSelection =
    | { kind: 'device-upload' }
    | { kind: 'device-files' }
    | { kind: 'device-images' }
    | { kind: 'project-file'; path?: string }
    | { kind: 'skill'; skillName: string }
    | { kind: 'plugin'; plugin: QaapComposerPlugin; attach: boolean }
    | { kind: 'variable'; variable: AIContextVariable };

let activeMenu: HTMLElement | undefined;
let activeAnchor: HTMLElement | undefined;
let activeDismiss: (() => void) | undefined;

export function dismissMobileContextAttachMenu(): void {
    activeDismiss?.();
}

function canAttachProjectFile(attachServices?: MobileContextAttachServices, handlers?: MobileComposerAttachHandlers): boolean {
    if (!attachServices) {
        return false;
    }
    if (attachServices.workspaceService.opened && attachServices.workspaceService.tryGetRoots().length > 0) {
        return true;
    }
    // The Work Hub composer runs against its project folder without opening it as a workspace:
    // the in-composer search can still list that folder (the quick pick could not).
    return !!attachServices.searchProjectFiles && !!handlers?.uploadTargetDir;
}

function createAttachMenuItem(options: {
    iconClasses: string;
    label: string;
    hint?: string;
    submenu?: boolean;
    compact?: boolean;
    disabled?: boolean;
    /** Marks a checkable row (a plugin attached to the message); undefined leaves a plain menu item. */
    selected?: boolean;
    /** Replaces the codicon with a ready element (a plugin's own icon). */
    iconElement?: HTMLElement;
    /** Shows a spinner in the trailing slot and ignores clicks while an action runs. */
    pending?: boolean;
    onSelect: () => void;
}): HTMLButtonElement {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'theia-mobile-projects-sticky-composer-attach-menu-item';
    if (options.compact) {
        item.classList.add('theia-mod-compact');
    }
    item.setAttribute('role', 'menuitem');
    if (options.disabled) {
        item.disabled = true;
        item.setAttribute('aria-disabled', 'true');
        item.classList.add('theia-mod-disabled');
    }

    const icon = options.iconElement ?? document.createElement('span');
    if (!options.iconElement) {
        icon.className = options.iconClasses;
    }
    icon.setAttribute('aria-hidden', 'true');

    const body = document.createElement('span');
    body.className = 'theia-mobile-projects-sticky-composer-attach-menu-item-body';

    const label = document.createElement('span');
    label.className = 'theia-mobile-projects-sticky-composer-attach-menu-item-label';
    label.textContent = options.label;
    body.append(label);

    if (options.hint?.trim()) {
        const hint = document.createElement('span');
        hint.className = 'theia-mobile-projects-sticky-composer-attach-menu-item-hint';
        hint.textContent = options.hint.trim();
        body.append(hint);
    }

    item.append(icon, body);
    if (options.submenu) {
        const chevron = document.createElement('span');
        chevron.className = 'codicon codicon-chevron-right theia-mobile-projects-sticky-composer-attach-menu-item-chevron';
        chevron.setAttribute('aria-hidden', 'true');
        item.append(chevron);
        item.classList.add('theia-mod-has-submenu');
    }
    if (options.selected !== undefined) {
        item.setAttribute('role', 'menuitemcheckbox');
        item.setAttribute('aria-checked', String(options.selected));
        if (options.selected) {
            item.classList.add('theia-mod-selected');
            const check = document.createElement('span');
            check.className = 'codicon codicon-check theia-mobile-projects-sticky-composer-attach-menu-item-chevron';
            check.setAttribute('aria-hidden', 'true');
            item.append(check);
        }
    }
    if (options.pending) {
        item.setAttribute('aria-busy', 'true');
        item.classList.add('theia-mod-pending');
        const spinner = document.createElement('span');
        spinner.className = 'codicon codicon-loading codicon-modifier-spin theia-mobile-projects-sticky-composer-attach-menu-item-chevron';
        spinner.setAttribute('aria-hidden', 'true');
        item.append(spinner);
    }
    item.addEventListener('click', ev => {
        ev.stopPropagation();
        if (!options.pending) {
            options.onSelect();
        }
    });
    return item;
}

function createAttachMenuSeparator(): HTMLElement {
    const separator = document.createElement('div');
    separator.className = 'theia-mobile-projects-sticky-composer-attach-menu-separator';
    separator.setAttribute('role', 'separator');
    return separator;
}

function filterAttachMenuSkills(
    skills: readonly { readonly name: string; readonly description: string }[],
    query: string,
): Array<{ readonly name: string; readonly description: string }> {
    const needle = query.trim().toLowerCase();
    if (!needle) {
        return [...skills];
    }
    return skills.filter(skill =>
        skill.name.toLowerCase().includes(needle)
        || skill.description.toLowerCase().includes(needle),
    );
}

/** Plugins whose name or description contains `query`, case-insensitive. */
export function filterAttachMenuPlugins(
    plugins: readonly QaapComposerPlugin[],
    query: string,
): QaapComposerPlugin[] {
    const needle = query.trim().toLowerCase();
    if (!needle) {
        return [...plugins];
    }
    return plugins.filter(plugin =>
        plugin.name.toLowerCase().includes(needle)
        || (plugin.description ?? '').toLowerCase().includes(needle),
    );
}

function createAttachMenuSearchInput(options: {
    className: string;
    placeholder: string;
    onInput: (value: string) => void;
}): HTMLInputElement {
    const search = document.createElement('input');
    search.type = 'search';
    search.className = options.className;
    search.placeholder = options.placeholder;
    search.setAttribute('aria-label', options.placeholder);
    search.addEventListener('input', () => {
        options.onInput(search.value);
    });
    search.addEventListener('keydown', ev => {
        ev.stopPropagation();
    });
    return search;
}

function createAttachMenuBackButton(label: string, onBack: () => void): HTMLButtonElement {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'theia-mobile-projects-sticky-composer-attach-menu-back';
    item.setAttribute('role', 'menuitem');
    const icon = document.createElement('span');
    icon.className = 'codicon codicon-arrow-left';
    icon.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.textContent = label;
    item.append(icon, text);
    item.addEventListener('click', ev => {
        ev.stopPropagation();
        onBack();
    });
    return item;
}

function showContextAttachMenu(
    anchor: HTMLElement,
    variables: readonly AIContextVariable[],
    includeDeviceAttach: boolean,
    skills: readonly { readonly name: string; readonly description: string }[],
    includeSkillsPicker: boolean,
    mcpOptions?: MobileMcpAttachOptions,
    includeProjectFile = false,
    searchProjectFiles?: (query: string) => Promise<readonly ComposerProjectFileMatch[]>,
    attachedPluginIds?: () => ReadonlySet<string>,
): Promise<MobileContextAttachMenuSelection | undefined> {
    const improve = getComposerImprovePromptAction(anchor);
    if (!includeDeviceAttach && !variables.length && !includeSkillsPicker && !mcpOptions && !includeProjectFile && !improve) {
        return Promise.resolve(undefined);
    }
    if (activeAnchor === anchor && activeMenu) {
        dismissMobileContextAttachMenu();
        return Promise.resolve(undefined);
    }
    dismissMobileContextAttachMenu();

    return new Promise(resolve => {
        const menu = document.createElement('div');
        menu.className = 'theia-mobile-projects-sticky-composer-attach-menu theia-mod-open';
        menu.setAttribute('role', 'menu');
        menu.tabIndex = -1;

        const menuBody = document.createElement('div');
        menuBody.className = 'theia-mobile-projects-sticky-composer-attach-menu-body';
        menu.append(menuBody);

        // Set once this very menu is gone (any path): late async callbacks of this menu must then do nothing.
        let disposed = false;
        const finish = (selection: MobileContextAttachMenuSelection | undefined): void => {
            if (disposed) {
                return;
            }
            // Only this menu: the global "current menu" may be a newer one.
            resolve(selection);
            dismiss();
        };

        let showingSkills = false;
        let showingMcp = false;
        let showingFiles = false;
        let showingPlugins = false;
        // Edge fades follow whichever element scrolls in the current view (menu, MCP list or skills list).
        let edgeFades: Disposable | undefined;
        const attachEdgeFades = (scroller: HTMLElement): void => {
            edgeFades?.dispose();
            edgeFades = attachQaapScrollEdgeFades(scroller);
        };
        let improveItem: HTMLButtonElement | undefined;
        // Live state of the improve item: an empty prompt disables it, typing enables it again.
        const syncImproveItem = (): void => {
            if (!improveItem || !improve) {
                return;
            }
            const enabled = improve.hasText();
            improveItem.disabled = !enabled;
            improveItem.classList.toggle('theia-mod-disabled', !enabled);
            improveItem.setAttribute('aria-disabled', String(!enabled));
        };
        improve?.input.addEventListener('input', syncImproveItem);
        const detachImprove = (): void => {
            improve?.input.removeEventListener('input', syncImproveItem);
        };

        const renderMainView = (): void => {
            showingSkills = false;
            showingMcp = false;
            showingFiles = false;
            showingPlugins = false;
            menu.classList.remove(
                'theia-mod-skills-view', 'theia-mod-mcp-view', 'theia-mod-files-view', 'theia-mod-plugins-view', 'show-file-icons',
            );
            menuBody.replaceChildren();

            if (improve) {
                improveItem = createAttachMenuItem({
                    iconClasses: 'codicon codicon-wand',
                    label: nls.localize('qaap/composer/improvePrompt', 'Improve prompt'),
                    hint: nls.localize('qaap/composer/improvePromptHint', 'Rewrite your prompt to be clearer'),
                    disabled: !improve.hasText(),
                    onSelect: () => {
                        finish(undefined);
                        improve.run();
                    },
                });
                menuBody.append(improveItem, createAttachMenuSeparator());
            }

            if (includeDeviceAttach) {
                menuBody.append(createAttachMenuItem({
                    iconClasses: 'codicon codicon-cloud-upload',
                    label: nls.localize(
                        'qaap/mobileProjects/stickyComposerAttachDeviceUpload',
                        'Upload from device',
                    ),
                    hint: nls.localize(
                        'qaap/mobileProjects/stickyComposerAttachDeviceUploadHint',
                        'Choose a file or photo from this device',
                    ),
                    onSelect: () => finish({ kind: 'device-upload' }),
                }));
                if (variables.length > 0 || includeSkillsPicker || mcpOptions || includeProjectFile) {
                    menuBody.append(createAttachMenuSeparator());
                }
            }

            if (includeProjectFile) {
                menuBody.append(createAttachMenuItem({
                    iconClasses: 'codicon codicon-file',
                    label: nls.localizeByDefault('File'),
                    hint: nls.localize(
                        'qaap/mobileProjects/stickyComposerAttachProjectFileHint',
                        'Search and attach a file from this workspace',
                    ),
                    submenu: !!searchProjectFiles,
                    onSelect: () => searchProjectFiles ? renderFilesView(searchProjectFiles) : finish({ kind: 'project-file' }),
                }));
            }

            if (includeSkillsPicker) {
                menuBody.append(createAttachMenuItem({
                    iconClasses: 'codicon codicon-book',
                    label: nls.localize('qaap/mobileProjects/stickyComposerAttachSkills', 'Skills'),
                    hint: nls.localize(
                        'qaap/mobileProjects/stickyComposerAttachSkillsHint',
                        'Insert a skill into your prompt',
                    ),
                    submenu: true,
                    onSelect: () => renderSkillsView(),
                }));
            }

            if (isQaapPluginsMarketplaceEnabled()) {
                const pluginsEntry = getQaapPluginsMarketplaceEntry();
                const listPlugins = pluginsEntry?.listPlugins?.bind(pluginsEntry);
                menuBody.append(createAttachMenuItem({
                    iconClasses: 'codicon codicon-extensions',
                    label: nls.localize('qaap/mobileProjects/stickyComposerAttachPlugins', 'Plugins'),
                    hint: nls.localize('qaap/mobileProjects/stickyComposerAttachPluginsHint', 'Browse and manage plugins'),
                    submenu: !!listPlugins,
                    onSelect: () => {
                        if (listPlugins) {
                            renderPluginsView(listPlugins);
                            return;
                        }
                        finish(undefined);
                        pluginsEntry?.open('browse');
                    },
                }));
            }

            if (mcpOptions) {
                menuBody.append(createAttachMenuItem({
                    iconClasses: 'codicon codicon-plug',
                    label: nls.localize('qaap/mobileProjects/stickyComposerAttachMcpServers', 'MCP Servers'),
                    hint: nls.localize(
                        'qaap/mobileProjects/stickyComposerAttachMcpServersHint',
                        'Enable or disable MCP plugins for this agent',
                    ),
                    submenu: true,
                    onSelect: () => renderMcpView(),
                }));
            }

            if ((includeProjectFile || includeSkillsPicker || mcpOptions) && variables.length > 0) {
                menuBody.append(createAttachMenuSeparator());
            }

            for (const variable of variables) {
                menuBody.append(createAttachMenuItem({
                    iconClasses: variable.iconClasses?.join(' ') ?? 'codicon codicon-symbol-variable',
                    label: variable.label ?? variable.name,
                    hint: variable.description?.trim(),
                    onSelect: () => finish({ kind: 'variable', variable }),
                }));
            }
            attachEdgeFades(menuBody);
            menu.focus();
        };

        const renderMcpView = (): void => {
            if (!mcpOptions) {
                return;
            }
            showingMcp = true;
            menu.classList.add('theia-mod-mcp-view');
            renderMobileMcpAttachView({
                menuBody,
                mcpOptions,
                onBack: () => renderMainView(),
                onCloseMenu: () => finish(undefined),
            });
            attachEdgeFades(menuBody);
            menu.focus();
        };

        // The workspace file search lives in the composer menu (it used to open the top quick pick).
        const renderFilesView = (search: (query: string) => Promise<readonly ComposerProjectFileMatch[]>): void => {
            showingFiles = true;
            showingSkills = false;
            showingMcp = false;
            // `show-file-icons` lets the active file-icon theme paint the per-type icons, as in the quick pick.
            menu.classList.add('theia-mod-skills-view', 'theia-mod-files-view', 'show-file-icons');
            menuBody.replaceChildren();
            menuBody.append(createAttachMenuBackButton(
                nls.localize('qaap/mobileProjects/stickyComposerAttachBack', 'Back'),
                () => renderMainView(),
            ));

            const scroll = document.createElement('div');
            scroll.className = 'theia-mobile-skills-attach-scroll theia-mobile-files-attach-scroll';
            menuBody.append(scroll);
            attachEdgeFades(scroll);

            const showMessage = (text: string): void => {
                const empty = document.createElement('div');
                empty.className = 'theia-mobile-projects-sticky-composer-attach-menu-empty';
                empty.textContent = text;
                scroll.replaceChildren(empty);
            };
            let generation = 0;
            let debounce: number | undefined;
            const runSearch = (query: string): void => {
                const current = ++generation;
                search(query).then(matches => {
                    if (current !== generation || !showingFiles) {
                        return;
                    }
                    if (matches.length === 0) {
                        showMessage(nls.localize('qaap/mobileProjects/stickyComposerAttachFilesNoMatch', 'No files match your search.'));
                        return;
                    }
                    scroll.replaceChildren(...matches.map(match => createAttachMenuItem({
                        iconClasses: match.iconClass ? `${match.iconClass} file-icon` : 'codicon codicon-file',
                        label: match.name,
                        hint: match.folder || undefined,
                        compact: true,
                        onSelect: () => finish({ kind: 'project-file', path: match.path }),
                    })));
                }, () => {
                    if (current === generation && showingFiles) {
                        showMessage(nls.localize('qaap/mobileProjects/stickyComposerAttachFilesError', 'Could not search the workspace files.'));
                    }
                });
            };

            const input = createAttachMenuSearchInput({
                className: 'theia-mobile-skills-attach-search',
                placeholder: nls.localize('qaap/mobileProjects/filesAttachSearch', 'Search files…'),
                onInput: value => {
                    if (debounce !== undefined) {
                        window.clearTimeout(debounce);
                    }
                    debounce = window.setTimeout(() => runSearch(value), 120);
                },
            });
            menuBody.insertBefore(input, scroll);
            showMessage(nls.localize('qaap/mobileProjects/stickyComposerAttachFilesLoading', 'Searching…'));
            runSearch('');
            requestAnimationFrame(() => input.focus());
        };

        // Installed plugins, listed like the skills: search, rows that attach to the message, and the way to the marketplace.
        const renderPluginsView = (listPlugins: () => Promise<readonly QaapComposerPlugin[]>): void => {
            showingPlugins = true;
            showingSkills = false;
            showingMcp = false;
            showingFiles = false;
            menu.classList.add('theia-mod-skills-view', 'theia-mod-plugins-view');
            menuBody.replaceChildren();
            menuBody.append(createAttachMenuBackButton(
                nls.localize('qaap/mobileProjects/stickyComposerAttachBack', 'Back'),
                () => renderMainView(),
            ));

            const scroll = document.createElement('div');
            scroll.className = 'theia-mobile-skills-attach-scroll';
            menuBody.append(scroll);
            attachEdgeFades(scroll);

            const pluginsEntry = getQaapPluginsMarketplaceEntry();
            // Plugins whose install/enable is running; their row shows a spinner and ignores clicks.
            const pending = new Set<string>();
            let plugins: readonly QaapComposerPlugin[] | undefined;
            let failed = false;
            let filterQuery = '';
            const attached = attachedPluginIds?.() ?? new Set<string>();
            const showMessage = (text: string): void => {
                const empty = document.createElement('div');
                empty.className = 'theia-mobile-projects-sticky-composer-attach-menu-empty';
                empty.textContent = text;
                scroll.replaceChildren(empty);
            };
            const renderPluginRows = (): void => {
                if (failed) {
                    showMessage(nls.localize('qaap/mobileProjects/stickyComposerAttachPluginsError', 'Could not load your plugins.'));
                    return;
                }
                if (!plugins) {
                    showMessage(nls.localize('qaap/mobileProjects/stickyComposerAttachPluginsLoading', 'Loading plugins…'));
                    return;
                }
                const filtered = filterAttachMenuPlugins(plugins, filterQuery);
                if (filtered.length === 0) {
                    showMessage(plugins.length === 0
                        ? nls.localize('qaap/mobileProjects/stickyComposerAttachPluginsEmpty', 'No plugins available.')
                        : nls.localize('qaap/mobileProjects/stickyComposerAttachPluginsNoMatch', 'No plugins match your search.'));
                    return;
                }
                scroll.replaceChildren(...filtered.map(plugin => createPluginRow(plugin)));
            };

            const selectPlugin = (plugin: QaapComposerPlugin): void => {
                if (plugin.installed && plugin.enabled) {
                    finish({ kind: 'plugin', plugin, attach: !attached.has(plugin.id) });
                    return;
                }
                if (!pluginsEntry?.tryPlugin) {
                    finish(undefined);
                    pluginsEntry?.open('browse');
                    return;
                }
                // The marketplace's "Try plugin" step (install and/or enable), then the plugin joins the message.
                pending.add(plugin.id);
                renderPluginRows();
                pluginsEntry.tryPlugin(plugin.id).then(() => {
                    pending.delete(plugin.id);
                    if (!disposed) {
                        finish({ kind: 'plugin', plugin: { ...plugin, installed: true, enabled: true }, attach: true });
                    }
                }, (error: unknown) => {
                    pending.delete(plugin.id);
                    // The snackbar is global (as the marketplace's message), so the user still hears about a failed
                    // install after the menu is gone; the menu's own DOM is only touched while it is alive.
                    MobileSnackbar.show(
                        error instanceof Error && error.message
                            ? error.message
                            : nls.localize('qaap/plugins/tryFailed', 'The plugin could not be added to the composer.'),
                        { kind: 'warning', duration: 3200 },
                    );
                    if (!disposed && showingPlugins) {
                        renderPluginRows();
                    }
                });
            };

            const createPluginRow = (plugin: QaapComposerPlugin): HTMLButtonElement => {
                const ready = plugin.installed && plugin.enabled;
                const description = plugin.description?.trim();
                const prefix = ready ? undefined : plugin.installed
                    ? nls.localize('qaap/mobileProjects/stickyComposerAttachPluginTurnOn', 'Turn on')
                    : nls.localize('qaap/mobileProjects/stickyComposerAttachPluginInstall', 'Install');
                return createAttachMenuItem({
                    iconClasses: 'codicon codicon-extensions',
                    iconElement: pluginsEntry?.createPluginIcon?.(
                        plugin.iconUrl,
                        'theia-mobile-projects-sticky-composer-attach-menu-plugin-icon',
                    ),
                    label: plugin.name,
                    hint: prefix && description ? `${prefix} · ${description}` : prefix ?? description,
                    compact: true,
                    selected: ready ? attached.has(plugin.id) : undefined,
                    pending: pending.has(plugin.id),
                    onSelect: () => selectPlugin(plugin),
                });
            };

            const search = createAttachMenuSearchInput({
                className: 'theia-mobile-skills-attach-search',
                placeholder: nls.localize('qaap/mobileProjects/pluginsAttachSearch', 'Search plugins…'),
                onInput: value => {
                    filterQuery = value;
                    renderPluginRows();
                },
            });
            menuBody.insertBefore(search, scroll);

            const footer = document.createElement('div');
            footer.className = 'theia-mobile-mcp-attach-footer';
            const manage = document.createElement('button');
            manage.type = 'button';
            manage.className = 'theia-mobile-mcp-attach-settings';
            manage.textContent = nls.localize('qaap/mobileProjects/stickyComposerAttachPluginsHint', 'Browse and manage plugins');
            manage.addEventListener('click', ev => {
                ev.stopPropagation();
                finish(undefined);
                getQaapPluginsMarketplaceEntry()?.open('browse');
            });
            footer.append(manage);
            menuBody.append(footer);

            renderPluginRows();
            listPlugins().then(loaded => {
                plugins = loaded;
            }, () => {
                failed = true;
            }).then(() => {
                if (showingPlugins) {
                    renderPluginRows();
                }
            });
            requestAnimationFrame(() => {
                search.focus();
            });
        };

        const renderSkillsView = (): void => {
            showingSkills = true;
            showingMcp = false;
            menu.classList.add('theia-mod-skills-view');
            menuBody.replaceChildren();
            menuBody.append(createAttachMenuBackButton(
                nls.localize('qaap/mobileProjects/stickyComposerAttachBack', 'Back'),
                () => renderMainView(),
            ));

            const scroll = document.createElement('div');
            scroll.className = 'theia-mobile-skills-attach-scroll';
            menuBody.append(scroll);
            attachEdgeFades(scroll);

            let filterQuery = '';
            const renderSkillRows = (): void => {
                scroll.replaceChildren();
                const filtered = filterAttachMenuSkills(skills, filterQuery);
                if (filtered.length === 0) {
                    const empty = document.createElement('div');
                    empty.className = 'theia-mobile-projects-sticky-composer-attach-menu-empty';
                    empty.textContent = skills.length === 0
                        ? nls.localize(
                            'qaap/mobileProjects/stickyComposerAttachSkillsEmpty',
                            'No skills found. System skills load automatically; add custom SKILL.md folders under ~/.qaap/users/<you>/skills.',
                        )
                        : nls.localize(
                            'qaap/mobileProjects/stickyComposerAttachSkillsNoMatch',
                            'No skills match your search.',
                        );
                    scroll.append(empty);
                    return;
                }
                for (const skill of filtered) {
                    scroll.append(createAttachMenuItem({
                        iconClasses: 'codicon codicon-book',
                        label: skill.name,
                        hint: skill.description?.trim(),
                        compact: true,
                        onSelect: () => finish({ kind: 'skill', skillName: skill.name }),
                    }));
                }
            };

            const search = createAttachMenuSearchInput({
                className: 'theia-mobile-skills-attach-search',
                placeholder: nls.localize('qaap/mobileProjects/skillsAttachSearch', 'Search skills…'),
                onInput: value => {
                    filterQuery = value;
                    renderSkillRows();
                },
            });
            menuBody.insertBefore(search, scroll);

            renderSkillRows();
            requestAnimationFrame(() => {
                search.focus();
            });
        };

        document.body.appendChild(menu);
        activeMenu = menu;
        activeAnchor = anchor;
        anchor.setAttribute('aria-expanded', 'true');
        anchor.classList.add('theia-mod-active');

        const onPointerDown = (event: PointerEvent): void => {
            const target = event.target as Node | null;
            if (target && (menu.contains(target) || anchor.contains(target))) {
                return;
            }
            finish(undefined);
        };
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') {
                event.preventDefault();
                if (showingMcp) {
                    renderMainView();
                    return;
                }
                if (showingSkills || showingFiles || showingPlugins) {
                    renderMainView();
                    return;
                }
                finish(undefined);
                anchor.focus();
            }
        };
        let stopPositioning = (): void => undefined;
        // The "+" button presses down as the menu opens: its rect is still moving then. Place again as it settles.
        const onAnchorTransitionEnd = (): void => {
            if (menu.isConnected) {
                positionStickyComposerPopover(menu, anchor, 'start', 200);
            }
        };

        const dismiss = (): void => {
            disposed = true;
            // A menu closed from outside (replaced, anchor toggled) settles its pick with nothing; a no-op if settled.
            resolve(undefined);
            edgeFades?.dispose();
            edgeFades = undefined;
            document.removeEventListener('pointerdown', onPointerDown, true);
            document.removeEventListener('keydown', onKeyDown, true);
            detachImprove();
            stopPositioning();
            anchor.removeEventListener('transitionend', onAnchorTransitionEnd);
            menu.remove();
            if (activeMenu === menu) {
                activeMenu = undefined;
            }
            if (activeDismiss === dismiss) {
                activeDismiss = undefined;
            }
            if (activeAnchor === anchor) {
                anchor.setAttribute('aria-expanded', 'false');
                anchor.classList.remove('theia-mod-active');
                activeAnchor = undefined;
            }
        };

        activeDismiss = dismiss;
        renderMainView();
        // Opens above the "+" button row through the placement shared with the model picker.
        menu.dataset.placement = 'above-start';
        stopPositioning = wireStickyComposerPopoverPosition(menu, anchor, {
            minimumWidth: 200,
            onAnchorUnavailable: () => finish(undefined),
        });
        anchor.addEventListener('transitionend', onAnchorTransitionEnd);
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown, true);
    });
}

async function resolveVariableArguments(
    variable: AIContextVariable,
    variableService: AIVariableService,
    quickInputService: QuickInputService,
): Promise<AIVariableResolutionRequest | undefined> {
    if (!variable.args || variable.args.length === 0) {
        return { variable };
    }

    const argumentPicker = await variableService.getArgumentPicker(variable.name, QUERY_CONTEXT);
    if (!argumentPicker) {
        return useGenericArgumentPicker(variable, quickInputService);
    }
    const arg = await argumentPicker(QUERY_CONTEXT);
    if (!arg) {
        return undefined;
    }
    return { variable, arg };
}

async function useGenericArgumentPicker(
    variable: AIContextVariable,
    quickInputService: QuickInputService,
): Promise<AIVariableResolutionRequest | undefined> {
    const args: string[] = [];
    for (const argument of variable.args ?? []) {
        const placeHolder = argument.description;
        let input: string | undefined;
        if (argument.enum) {
            const picked = await quickInputService.pick(
                argument.enum.map(enumItem => ({ label: enumItem })),
                { placeHolder, canPickMany: false },
            );
            input = picked?.label;
        } else {
            input = await showWorkHubInputDialog({
                title: variable.label || variable.name,
                prompt: placeHolder,
                placeholder: placeHolder,
                allowEmpty: argument.isOptional === true,
                confirmLabel: nls.localize('qaap/contextAttach/add', 'Add'),
            });
        }
        if (!input && !argument.isOptional) {
            return undefined;
        }
        args.push(input ?? '');
    }
    return { variable, arg: args.join(PromptText.VARIABLE_SEPARATOR_CHAR) };
}

function filterMobileContextVariables(
    variables: readonly AIContextVariable[],
    allowEditorContext: boolean,
): AIContextVariable[] {
    return variables.filter(variable => {
        if (variable.name === QAAP_EDITOR_CONTEXT_VARIABLE_NAME) {
            return allowEditorContext;
        }
        return !MOBILE_CONTEXT_ATTACH_EXCLUDED_VARIABLE_NAMES.has(variable.name);
    });
}

async function resolveDeviceAttachSelection(
    selection: MobileContextAttachMenuSelection,
    attachServices: MobileContextAttachServices,
    handlers?: MobileComposerAttachHandlers,
): Promise<AIVariableResolutionRequest[]> {
    try {
        if (selection.kind === 'device-images') {
            const files = await pickFilesFromDevice({ accept: 'image/*,.svg,image/svg+xml', multiple: true });
            if (files.length === 0) {
                return [];
            }
            if (handlers) {
                attachDeviceFilesOptimistic(files, attachServices, handlers);
                return [];
            }
            return attachDeviceImagesFromPicker();
        }
        const files = await pickFilesFromDevice({ multiple: true });
        if (files.length === 0) {
            return [];
        }
        if (handlers) {
            attachDeviceFilesOptimistic(files, attachServices, handlers);
            return [];
        }
        return attachDeviceFilesFromPicker(attachServices);
    } catch (error) {
        const message = error instanceof Error && error.message
            ? error.message
            : nls.localize(
                'qaap/mobileProjects/stickyComposerAttachDeviceFailed',
                'Could not attach files from this device.',
            );
        MobileSnackbar.show(message, { kind: 'warning', duration: 3200 });
        return [];
    }
}

/** Mobile attach control: device files/images, skills, plus context variables in a menu anchored to the button. */
export async function pickMobileContextVariable(
    anchor: HTMLElement,
    variableService: AIVariableService,
    quickInputService: QuickInputService,
    attachServices?: MobileContextAttachServices,
    handlers?: MobileComposerAttachHandlers,
    skillService?: SkillService,
    mcpOptions?: MobileMcpAttachOptions,
    allowEditorContext = false,
): Promise<AIVariableResolutionRequest[]> {
    const variables = filterMobileContextVariables(variableService.getContextVariables(), allowEditorContext);
    if (skillService) {
        await skillService.ready;
    }
    const skills = skillService?.getSkills() ?? [];
    const includeProjectFile = canAttachProjectFile(attachServices, handlers);
    const projectFolder = handlers?.uploadTargetDir?.toString();
    const searchProjectFiles = attachServices?.searchProjectFiles;
    // The user's remote servers (the gateway's) join the menu where the composer says where to keep its switches.
    const userMcp = mcpOptions && handlers?.userMcpScope
        ? mcpOptions.userMcp ?? createMobileUserMcpAttachContext(
            handlers.userMcpScope,
            {
                service: QaapUserMcpService.shared,
                attachments: QaapUserMcpAttachmentStore.shared,
                connectFlow: new QaapUserMcpConnectFlow(QaapUserMcpService.shared.client),
                client: QaapUserMcpService.shared.client,
            },
            mcpOptions.openMcpSettings,
        )
        : undefined;
    const menuMcpOptions: MobileMcpAttachOptions | undefined = mcpOptions && userMcp
        ? {
            ...mcpOptions,
            userMcp: {
                ...userMcp,
                onDidSwitch: ({ id, name, target }, attached) => {
                    const server = {
                        id, name, url: target,
                        // Refused by the backend: its name goes back to what the switch really is.
                        setAttached: (value: boolean) => { switchUserMcpServer(userMcp, id, value, () => handlers?.setComposerMcp?.(server, !value)); },
                    };
                    handlers?.setComposerMcp?.(server, attached);
                },
            },
        }
        : mcpOptions;
    const selected = await showContextAttachMenu(
        anchor,
        variables,
        !!attachServices,
        skills,
        !!skillService,
        menuMcpOptions,
        includeProjectFile,
        searchProjectFiles ? query => searchProjectFiles(query, projectFolder) : undefined,
        handlers?.attachedPluginIds,
    );
    if (!selected) {
        return [];
    }
    if (selected.kind === 'skill') {
        handlers?.insertComposerSkill?.(selected.skillName);
        return [];
    }
    if (selected.kind === 'plugin') {
        handlers?.setComposerPlugin?.(
            { id: selected.plugin.id, name: selected.plugin.name, iconUrl: selected.plugin.iconUrl },
            selected.attach,
        );
        return [];
    }
    if (selected.kind === 'device-upload') {
        // Straight to the system picker: any file, images included; each file is routed by its type.
        return resolveDeviceAttachSelection({ kind: 'device-files' }, attachServices!, handlers);
    }
    if (selected.kind === 'device-files' || selected.kind === 'device-images') {
        return resolveDeviceAttachSelection(selected, attachServices!, handlers);
    }
    if (selected.kind === 'project-file' && selected.path) {
        return [{ variable: FILE_VARIABLE, arg: selected.path }];
    }
    if (selected.kind === 'project-file') {
        const resolved = await resolveComposerProjectFileAttachment(variableService, FILE_VARIABLE);
        return resolved ? [resolved] : [];
    }
    const resolved = await resolveVariableArguments(selected.variable, variableService, quickInputService);
    return resolved ? [resolved] : [];
}
