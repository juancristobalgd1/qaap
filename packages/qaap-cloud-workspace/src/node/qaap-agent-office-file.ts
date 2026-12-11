// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as path from 'path';
import {
    QAAP_AGENT_OFFICE_MAX_BYTES,
    type QaapOfficeAppId,
    parseQaapOfficeWorkspacePath,
    qaapOfficeAppForPath,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-office-protocol';

/** Why an office file path was refused. `invalid-request` and `forbidden` are the caller's fault; `not-found` is "no such file". */
export type QaapOfficeFileRefusal = 'invalid-request' | 'not-found' | 'forbidden' | 'too-large';

export type QaapOfficeFileResolution =
    | { readonly ok: true; readonly absolutePath: string; readonly size: number; readonly app: QaapOfficeAppId }
    | { readonly ok: false; readonly refusal: QaapOfficeFileRefusal; readonly message: string };

/**
 * Resolves a workspace-relative office file path against `root` and proves it safe to read: the path is well-formed
 * and has an office extension ({@link parseQaapOfficeWorkspacePath}); the file exists; its REAL location (symlinks
 * followed) lies inside the real `root`; its real extension is still an office one; it is a regular file no larger
 * than `maxBytes`. Synchronous on purpose: it runs once per call, before anything is dispatched or streamed.
 */
export function resolveQaapAgentOfficeFile(
    root: string,
    relativePath: unknown,
    maxBytes: number = QAAP_AGENT_OFFICE_MAX_BYTES,
): QaapOfficeFileResolution {
    const parsed = parseQaapOfficeWorkspacePath(relativePath);
    if (!parsed.ok) {
        return { ok: false, refusal: 'invalid-request', message: parsed.error };
    }
    let realRoot: string;
    try {
        realRoot = fs.realpathSync(root);
    } catch {
        return { ok: false, refusal: 'not-found', message: 'The project folder is not available.' };
    }
    const lexical = path.join(realRoot, ...parsed.value.path.split('/'));
    let realFile: string;
    try {
        realFile = fs.realpathSync(lexical);
    } catch {
        return { ok: false, refusal: 'not-found', message: `No file named ${parsed.value.path} in this project.` };
    }
    const relative = path.relative(realRoot, realFile);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        return { ok: false, refusal: 'forbidden', message: 'The file is outside the project folder.' };
    }
    const app = qaapOfficeAppForPath(realFile);
    if (app !== parsed.value.app) {
        return { ok: false, refusal: 'forbidden', message: 'The file is not an Office document of the expected kind.' };
    }
    let stat: fs.Stats;
    try {
        stat = fs.statSync(realFile);
    } catch {
        return { ok: false, refusal: 'not-found', message: `No file named ${parsed.value.path} in this project.` };
    }
    if (!stat.isFile()) {
        return { ok: false, refusal: 'not-found', message: `${parsed.value.path} is not a file.` };
    }
    if (stat.size > maxBytes) {
        return { ok: false, refusal: 'too-large', message: `${parsed.value.path} is larger than ${Math.floor(maxBytes / (1024 * 1024))} MB.` };
    }
    return { ok: true, absolutePath: realFile, size: stat.size, app };
}
