// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Extensions of common files that are also the ending of a country's web addresses. */
const FILE_NAME_LINK = /^http:\/\/[^/?#]+\.(?:md|sh|py|rs|pl|ps|cc|so|mk|ml|tf)$/i;

/**
 * Keeps the names of files as text: markdown-it links bare web addresses, and takes `README.md` for one in Moldova. It gives
 * those `http://`, so an address somebody wrote with its scheme (`https://hackmd.md`) is still a link.
 */
export function withoutFileNameLinks<T extends { validateLink(url: string): boolean }>(markdownIt: T): T {
    const isValid = markdownIt.validateLink.bind(markdownIt);
    markdownIt.validateLink = url => !FILE_NAME_LINK.test(url) && isValid(url);
    return markdownIt;
}
