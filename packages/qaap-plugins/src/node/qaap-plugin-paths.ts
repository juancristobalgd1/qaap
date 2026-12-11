// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as path from 'path';

/**
 * The segments of an archive entry path after the archive extractor normalized it. The extractor joins the segments
 * with the platform separator, so they are split on that separator here, and not on `/`, which Windows never produces.
 * Pass `path.win32.sep` to simulate Windows in tests.
 */
export function archiveEntrySegments(entryPath: string, separator: string = path.sep): string[] {
    return entryPath.split(separator).filter(segment => segment !== '');
}

/**
 * Whether `target` lies inside `root`. Both are compared with the given `pathModule`, so on win32 the comparison is
 * case-insensitive (drive letters included) and accepts both separators. `includeRoot` also accepts `root` itself.
 */
export function isWithinDirectory(root: string, target: string, options: { includeRoot?: boolean; pathModule?: path.PlatformPath } = {}): boolean {
    const pathModule = options.pathModule ?? path;
    const relative = pathModule.relative(root, target);
    if (relative === '') {
        return options.includeRoot ?? true;
    }
    return !pathModule.isAbsolute(relative) && relative.split(pathModule.sep)[0] !== '..';
}

/** Whether two paths name the same location, compared with the given `pathModule` (case-insensitive on win32). */
export function isSamePath(first: string, second: string, pathModule: path.PlatformPath = path): boolean {
    return pathModule.relative(first, second) === '';
}
