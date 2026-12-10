// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { Event } from '@theia/core/lib/common/event';
import { nls } from '@theia/core/lib/common/nls';
import { monogramLetter } from '@theia/qaap-plugins/lib/browser/qaap-plugins-catalog-view';
import type { QaapInstalledPluginDTO } from '@theia/qaap-plugins/lib/common/qaap-plugin-types';
import { QaapPluginDisplayName } from '@theia/qaap-plugins/lib/common/qaap-plugin-display-name';

/**
 * What the right panel needs from the plugin feature: the installed plugins, their enable switch, the chat composer
 * (for "Use" and "Run") and the central marketplace page. The Work Hub implements it with the plugin client and the
 * `qaap.plugins.openMarketplace` command; without it the launcher has no Plugins section.
 */
export interface QaapWorkHubAuxPluginsHost {
    /** The installed plugins, as the backend lists them. */
    listInstalled(): Promise<readonly QaapInstalledPluginDTO[]>;
    /** Fires after a plugin is installed, removed, updated or enabled or disabled. */
    readonly onDidChangeInstalled: Event<void>;
    /** Turns a plugin on or off. */
    setEnabled(pluginId: string, enabled: boolean): Promise<unknown>;
    /** Puts `text` at the end of the chat composer and focuses it. `false` when no composer is on screen. */
    insertComposerText(text: string): boolean;
    /** Shows the central marketplace page ("See all plugins"). */
    openMarketplace(): void;
}

/** A host without plugins: an empty list and no events. Used when the Work Hub has no plugin feature. */
export const QAAP_WORK_HUB_NO_AUX_PLUGINS: QaapWorkHubAuxPluginsHost = {
    listInstalled: async () => [],
    onDidChangeInstalled: () => Disposable.NULL,
    setEnabled: async () => undefined,
    insertComposerText: () => false,
    openMarketplace: () => undefined,
};

/** The small monogram tile of a plugin (its first letter on a tone of its name), used by the launcher and the tabs. */
export function createQaapWorkHubPluginMonogram(name: string, small = false): HTMLElement {
    const tile = document.createElement('span');
    tile.className = `qaap-plugins-icon qaap-plugins-monogram qaap-plugins-monogram-${QaapPluginDisplayName.monogramTone(name)} qaap-work-hub-aux-plugin-monogram${small ? ' qaap-work-hub-aux-plugin-monogram-small' : ''}`;
    tile.setAttribute('aria-hidden', 'true');
    tile.textContent = monogramLetter(QaapPluginDisplayName.humanize(name));
    return tile;
}

/** The name a plugin shows in the panel: its humanized slug. */
export function qaapWorkHubPluginLabel(plugin: Pick<QaapInstalledPluginDTO, 'name'> | undefined, pluginId: string): string {
    return QaapPluginDisplayName.humanize(plugin?.name ?? pluginId.split('@')[0]);
}

/**
 * The body of a plugin tab. Until plugins bring their own panel UIs (PR 4) it renders the plugin overview: header with
 * the enable switch, the skills (each with "Use") and the commands (each with "Run"), and a note on what is not yet
 * supported. {@link renderPluginSurface} is the seam where a `ui.surfaces` iframe will render instead.
 */
export class QaapWorkHubAuxPluginView {

    readonly element: HTMLElement;
    protected busy = false;
    protected notice = '';
    protected lastKey: string | undefined;

    constructor(protected readonly host: QaapWorkHubAuxPluginsHost) {
        this.element = document.createElement('section');
        this.element.className = 'qaap-work-hub-aux-plugin';
        this.element.setAttribute('aria-label', nls.localize('qaap/workHubAuxPanel/pluginTab', 'Plugin'));
        this.element.hidden = true;
    }

    /**
     * Renders the tab for `pluginId`; `plugin` is its installed record, or `undefined` when it is no longer installed.
     * Called on every render of the panel, so it only rebuilds what changed.
     */
    renderPluginSurface(pluginId: string, plugin: QaapInstalledPluginDTO | undefined, loaded = true): void {
        if (this.lastKey !== pluginId) {
            this.notice = '';
            this.lastKey = pluginId;
        }
        if (!loaded) {
            this.element.replaceChildren(this.createMessage(nls.localize('qaap/workHubAuxPanel/pluginLoading', 'Loading the plugin…')));
            return;
        }
        if (!plugin) {
            this.element.replaceChildren(this.createMessage(nls.localize('qaap/workHubAuxPanel/pluginGone', 'This plugin is no longer installed.')));
            return;
        }
        this.element.replaceChildren(
            this.createHeader(plugin),
            ...(plugin.description ? [this.createParagraph(plugin.description, 'qaap-work-hub-aux-plugin-description')] : []),
            this.createList(nls.localize('qaap/workHubAuxPanel/pluginSkills', 'Skills'), plugin.components.skills.map(skill => ({
                label: skill,
                action: nls.localize('qaap/workHubAuxPanel/pluginUse', 'Use'),
                text: nls.localize('qaap/workHubAuxPanel/pluginUseText', 'Use the {0} skill: ', skill),
            }))),
            this.createList(nls.localize('qaap/workHubAuxPanel/pluginCommands', 'Commands'), plugin.components.commands.map(command => ({
                label: `/${command}`,
                action: nls.localize('qaap/workHubAuxPanel/pluginRun', 'Run'),
                text: `/${command} `,
            }))),
            ...(plugin.unsupportedComponents.length > 0 ? [this.createParagraph(
                nls.localize('qaap/workHubAuxPanel/pluginUnsupported', 'Panels, MCP servers and hooks from this plugin are coming soon.'),
                'qaap-work-hub-aux-plugin-note',
            )] : []),
            this.createNotice(),
        );
    }

    protected createHeader(plugin: QaapInstalledPluginDTO): HTMLElement {
        const header = document.createElement('header');
        header.className = 'qaap-work-hub-aux-plugin-head';
        const titleBox = document.createElement('div');
        titleBox.className = 'qaap-work-hub-aux-plugin-title';
        const title = document.createElement('h2');
        title.textContent = qaapWorkHubPluginLabel(plugin, plugin.id);
        title.title = plugin.id;
        const meta = document.createElement('p');
        meta.className = 'qaap-work-hub-aux-plugin-meta';
        const sha = plugin.sha ? plugin.sha.slice(0, 7) : '';
        meta.textContent = [plugin.marketplace, plugin.version ? `v${plugin.version}` : '', sha].filter(Boolean).join(' · ');
        titleBox.append(title, meta);
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'qaap-work-hub-aux-plugin-toggle';
        toggle.setAttribute('role', 'switch');
        toggle.setAttribute('aria-checked', String(plugin.enabled));
        toggle.setAttribute('aria-label', nls.localize('qaap/workHubAuxPanel/pluginEnabledLabel', 'Enabled: {0}', title.textContent ?? ''));
        toggle.disabled = this.busy;
        toggle.classList.toggle('theia-mod-on', plugin.enabled);
        toggle.addEventListener('click', () => { void this.toggle(plugin); });
        header.append(createQaapWorkHubPluginMonogram(plugin.name), titleBox, toggle);
        return header;
    }

    protected createList(title: string, items: readonly { label: string; action: string; text: string }[]): HTMLElement {
        const block = document.createElement('section');
        block.className = 'qaap-work-hub-aux-plugin-block';
        const heading = document.createElement('h3');
        heading.textContent = title;
        block.append(heading);
        if (items.length === 0) {
            block.append(this.createParagraph(nls.localize('qaap/workHubAuxPanel/pluginNone', 'None'), 'qaap-work-hub-aux-plugin-none'));
            return block;
        }
        const list = document.createElement('ul');
        list.className = 'qaap-work-hub-aux-plugin-list';
        for (const item of items) {
            const row = document.createElement('li');
            row.className = 'qaap-work-hub-aux-plugin-item';
            const label = document.createElement('span');
            label.className = 'qaap-work-hub-aux-plugin-item-label';
            label.textContent = item.label;
            const action = document.createElement('button');
            action.type = 'button';
            action.className = 'qaap-work-hub-aux-plugin-item-action';
            action.textContent = item.action;
            action.setAttribute('aria-label', `${item.action} ${item.label}`);
            action.addEventListener('click', () => this.insert(item.text));
            row.append(label, action);
            list.append(row);
        }
        block.append(list);
        return block;
    }

    protected createParagraph(text: string, className: string): HTMLElement {
        const paragraph = document.createElement('p');
        paragraph.className = className;
        paragraph.textContent = text;
        return paragraph;
    }

    protected createMessage(text: string): HTMLElement {
        return this.createParagraph(text, 'qaap-work-hub-aux-plugin-message');
    }

    protected createNotice(): HTMLElement {
        const notice = document.createElement('p');
        notice.className = 'qaap-work-hub-aux-plugin-notice';
        notice.setAttribute('role', 'status');
        notice.textContent = this.notice;
        notice.hidden = !this.notice;
        return notice;
    }

    protected insert(text: string): void {
        const inserted = this.host.insertComposerText(text);
        this.notice = inserted ? '' : nls.localize('qaap/workHubAuxPanel/pluginNoComposer', 'Open a chat to use this.');
        const notice = this.element.querySelector<HTMLElement>('.qaap-work-hub-aux-plugin-notice');
        if (notice) {
            notice.textContent = this.notice;
            notice.hidden = !this.notice;
        }
    }

    protected async toggle(plugin: QaapInstalledPluginDTO): Promise<void> {
        if (this.busy) {
            return;
        }
        this.busy = true;
        try {
            await this.host.setEnabled(plugin.id, !plugin.enabled);
        } catch {
            this.notice = nls.localize('qaap/workHubAuxPanel/pluginToggleFailed', 'The plugin could not be turned on or off.');
        } finally {
            this.busy = false;
        }
        // The host reloads the installed list on the change event, which re-renders this tab.
        this.lastKey = undefined;
    }
}
