// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Theme chart colors a monogram icon can take. Each one maps to a `--theia-charts-*` variable in the stylesheet. */
export const QAAP_PLUGIN_MONOGRAM_TONES = ['blue', 'green', 'orange', 'purple', 'red', 'yellow'] as const;
export type QaapPluginMonogramTone = typeof QAAP_PLUGIN_MONOGRAM_TONES[number];

/** Display helpers for plugin names. Pure functions, shared by the browser UI and its unit tests. */
export namespace QaapPluginDisplayName {

    /**
     * Turns a plugin slug into a title: `aws-transform` → `Aws Transform`, `ai_plugins` → `Ai Plugins`.
     * Separators (`-`, `_`, whitespace) are dropped; the first letter of each word is upper-cased and the rest kept.
     * Falls back to the trimmed input when no word is left.
     */
    export function humanize(slug: string): string {
        const words = slug.trim().split(/[\s_-]+/).filter(word => word.length > 0);
        const title = words.map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
        return title || slug.trim();
    }

    /**
     * The monogram tone of a plugin, chosen from a hash of its name so the same plugin always gets the same color.
     */
    export function monogramTone(name: string): QaapPluginMonogramTone {
        let hash = 5381;
        for (let index = 0; index < name.length; index++) {
            hash = ((hash << 5) + hash + name.charCodeAt(index)) >>> 0;
        }
        return QAAP_PLUGIN_MONOGRAM_TONES[hash % QAAP_PLUGIN_MONOGRAM_TONES.length];
    }
}
