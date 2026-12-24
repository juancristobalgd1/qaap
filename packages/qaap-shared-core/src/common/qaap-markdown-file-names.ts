// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Extensions of common files that are also the ending of a country's web addresses. */
const FILE_NAME = /^[^/?#]+\.(?:md|sh|py|rs|pl|ps|cc|so|mk|ml|tf)$/i;

/** What this needs of markdown-it's link finder. `schema` is empty when the text had none. */
interface FoundLink {
    readonly schema: string;
    readonly raw: string;
}
interface LinkFinder {
    match(text: string): FoundLink[] | undefined;
}

/**
 * Keeps the names of files as text: markdown-it links bare web addresses, and takes `README.md` for one in Moldova. Only such
 * bare names are left out: what the author linked, or wrote with its scheme (`http://docs.rs`), is a link.
 */
export function withoutFileNameLinks<T extends { readonly linkify: unknown }>(markdownIt: T): T {
    const finder = markdownIt.linkify as LinkFinder;
    const match = finder.match.bind(finder);
    finder.match = text => ((match(text) ?? []) as FoundLink[]).filter((link: FoundLink) => link.schema !== '' || !FILE_NAME.test(link.raw));
    return markdownIt;
}
