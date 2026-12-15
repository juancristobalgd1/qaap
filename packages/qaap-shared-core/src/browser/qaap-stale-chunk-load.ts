// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Messages browsers give a failed `import()` of a lazy chunk: Chromium, WebKit and Firefox, plus the webpack
 * runtime's own error. A tab opened before a deploy asks for chunks the new build no longer has.
 */
const STALE_CHUNK_LOAD_MESSAGE = /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading (CSS )?chunk [\w-]+ failed|ChunkLoadError/i;

/** True when an error (or rejection reason) is a lazy chunk that could not be loaded. */
export function isQaapStaleChunkLoadError(reason: unknown): boolean {
    if (!reason) {
        return false;
    }
    if (typeof reason === 'string') {
        return STALE_CHUNK_LOAD_MESSAGE.test(reason);
    }
    const error = reason as { readonly name?: unknown; readonly message?: unknown };
    return (typeof error.name === 'string' && error.name === 'ChunkLoadError')
        || (typeof error.message === 'string' && STALE_CHUNK_LOAD_MESSAGE.test(error.message));
}

/**
 * Whether a chunk failure should offer "Reload": only when the serving build really moved on from the build this
 * tab loaded (a network blip on the same build is not a new version), and only once per new build.
 */
export function shouldOfferQaapReloadAfterChunkFailure(
    loadedBuild: string | undefined,
    servingBuild: string | undefined,
    alreadyOfferedBuild: string | undefined,
): boolean {
    return !!loadedBuild && !!servingBuild && servingBuild !== loadedBuild && servingBuild !== alreadyOfferedBuild;
}
