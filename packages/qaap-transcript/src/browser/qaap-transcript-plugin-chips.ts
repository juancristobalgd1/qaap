// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** What the transcript knows about a plugin attached to a user message. */
export interface QaapTranscriptPluginChipInfo {
    readonly name: string;
    readonly iconUrl?: string;
}

/**
 * How the transcript learns plugin names and icons without importing `qaap-plugins` (a higher layer): `qaap-work-hub`
 * registers one at startup. Without a provider the chips show a name derived from the plugin id and the generic glyph.
 */
export interface QaapTranscriptPluginChipProvider {
    /** Known data of an installed plugin, or `undefined` while unknown (not loaded yet, or uninstalled since). */
    describe(pluginId: string): QaapTranscriptPluginChipInfo | undefined;
    /** Settles once `describe` has the installed plugins. Never rejects. */
    ready(): Promise<void>;
    /** The plugin's own icon element, with the generic glyph as the fallback. */
    createIcon(iconUrl: string | undefined, className: string): HTMLElement;
}

let registered: QaapTranscriptPluginChipProvider | undefined;

/** Registered by `qaap-work-hub` at startup; pass `undefined` to unregister. */
export function setQaapTranscriptPluginChipProvider(provider: QaapTranscriptPluginChipProvider | undefined): void {
    registered = provider;
}

const CHIP_CLASS = 'theia-mobile-agent-transcript-user-context-chip';
const ICON_CLASS = 'theia-mobile-agent-transcript-user-context-chip-icon';
const TITLE_CLASS = 'theia-mobile-agent-transcript-user-context-chip-title';

/** `figma-dev@official` → `Figma Dev`: the name shown when nothing else is known. */
export function fallbackTranscriptPluginName(pluginId: string): string {
    const words = pluginId.split('@')[0].split(/[\s_-]+/).filter(word => word.length > 0);
    return words.map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ') || pluginId;
}

function createIcon(info: QaapTranscriptPluginChipInfo | undefined): HTMLElement {
    const icon = registered?.createIcon(info?.iconUrl, `${ICON_CLASS} theia-mod-plugin`);
    if (icon) {
        icon.setAttribute('aria-hidden', 'true');
        return icon;
    }
    const glyph = document.createElement('span');
    glyph.className = `${ICON_CLASS} theia-mod-plugin codicon codicon-extensions`;
    glyph.setAttribute('aria-hidden', 'true');
    return glyph;
}

/**
 * Chips for the plugins attached to a user message, styled like the other attachment chips. Names and icons fill in
 * once the provider has loaded the installed plugins.
 */
export function createTranscriptUserPluginChips(pluginIds: readonly string[] | undefined): HTMLElement[] {
    return [...new Set(pluginIds ?? [])].map(pluginId => {
        const item = document.createElement('div');
        item.className = CHIP_CLASS;
        item.dataset.kind = 'plugin';
        item.dataset.pluginId = pluginId;
        const title = document.createElement('span');
        title.className = TITLE_CLASS;
        const paint = (): void => {
            const info = registered?.describe(pluginId);
            title.textContent = info?.name ?? fallbackTranscriptPluginName(pluginId);
            const current = item.firstElementChild;
            const icon = createIcon(info);
            if (current) {
                current.replaceWith(icon);
            } else {
                item.prepend(icon);
            }
        };
        item.append(createIcon(undefined), title);
        paint();
        if (registered) {
            void registered.ready().then(() => {
                if (item.isConnected) {
                    paint();
                }
            });
        }
        return item;
    });
}
