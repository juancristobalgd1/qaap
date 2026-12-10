// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { QaapPluginCatalogEntryDTO } from '../common/qaap-plugin-types';

/** Entries shown per section before "Show more". */
export const QAAP_PLUGINS_SECTION_VISIBLE_LIMIT = 8;

/** Title of the section for entries without a category. Always listed last. */
export const QAAP_PLUGINS_OTHER_SECTION_ID = 'other';

export interface QaapPluginsCatalogSection {
    readonly id: string;
    readonly title: string;
    readonly entries: readonly QaapPluginCatalogEntryDTO[];
}

/** `ai-coding tools` → `Ai Coding Tools`. Empty words are dropped. */
export function titleCaseCategory(value: string): string {
    return value
        .trim()
        .split(/[\s_-]+/)
        .filter(word => word.length > 0)
        .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
        .join(' ');
}

/**
 * Sections by category: title-cased, largest first (ties by title), entries without a category in "Other" last.
 * Entry order inside a section is kept as the server sent it.
 */
export function groupCatalogEntriesBySection(entries: readonly QaapPluginCatalogEntryDTO[]): QaapPluginsCatalogSection[] {
    const byId = new Map<string, { title: string; entries: QaapPluginCatalogEntryDTO[] }>();
    const other = nls.localize('qaap/plugins/sectionOther', 'Other');
    for (const entry of entries) {
        const title = entry.category ? titleCaseCategory(entry.category) : '';
        const key = title ? title.toLowerCase() : QAAP_PLUGINS_OTHER_SECTION_ID;
        let section = byId.get(key);
        if (!section) {
            section = { title: title || other, entries: [] };
            byId.set(key, section);
        }
        section.entries.push(entry);
    }
    const sections = [...byId.entries()].map(([id, section]) => ({ id, title: section.title, entries: section.entries }));
    sections.sort((left, right) => {
        const leftOther = left.id === QAAP_PLUGINS_OTHER_SECTION_ID;
        const rightOther = right.id === QAAP_PLUGINS_OTHER_SECTION_ID;
        if (leftOther !== rightOther) {
            return leftOther ? 1 : -1;
        }
        if (right.entries.length !== left.entries.length) {
            return right.entries.length - left.entries.length;
        }
        return left.title.localeCompare(right.title);
    });
    return sections;
}

/** Client-side search: case-insensitive substring over name, description, keywords and category. */
export function filterCatalogEntries(entries: readonly QaapPluginCatalogEntryDTO[], query: string): QaapPluginCatalogEntryDTO[] {
    const needle = query.trim().toLowerCase();
    if (!needle) {
        return [...entries];
    }
    return entries.filter(entry => [
        entry.name,
        entry.description,
        entry.category ?? '',
        ...(entry.keywords ?? []),
    ].some(text => text.toLowerCase().includes(needle)));
}

/** The GitHub commit page of a `owner/repo` marketplace source at `sha`, or `undefined` when the source is not one. */
export function githubCommitUrl(source: string, sha: string | undefined): string | undefined {
    if (!sha) {
        return undefined;
    }
    const repo = source.split('@')[0].replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[0-9a-f]{7,40}$/i.test(sha)) {
        return undefined;
    }
    return `https://github.com/${repo}/commit/${sha}`;
}

/** The first seven characters of a commit sha, for display. */
export function shortSha(sha: string | undefined): string | undefined {
    return sha && /^[0-9a-f]{7,40}$/i.test(sha) ? sha.slice(0, 7) : undefined;
}

/** The letter of a monogram icon. */
export function monogramLetter(name: string): string {
    return name.trim().charAt(0).toUpperCase() || '?';
}
