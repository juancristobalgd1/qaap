// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
    QAAP_AGENT_OFFICE_MAX_BYTES,
    QaapAgentOfficeError,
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

/** Data files a sheet can be connected to. */
export const QAAP_PROJECT_TABLE = /\.(?:csv|tsv)$/i;
const MAX_TABLE_BYTES = 10 * 1024 * 1024;
const MAX_LISTED = 200;

/** Files of the project folder and the folders in it, by name. Hidden folders and dependencies are left out. */
export function listProjectFiles(root: string, name: RegExp): string[] {
    const found: string[] = [];
    const visit = (folder: string): void => {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(path.join(root, folder), { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            if (found.length >= MAX_LISTED) {
                return;
            }
            const relative = folder ? `${folder}/${entry.name}` : entry.name;
            if (entry.isFile() && name.test(entry.name) && !entry.name.startsWith('~$') && !entry.name.startsWith('.')) {
                found.push(relative);
            } else if (entry.isDirectory() && !folder && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
                visit(relative);
            }
        }
    };
    visit('');
    return found.sort();
}

/** The text of a data file whose real location is inside the project. */
export function readProjectTable(root: string, relativePath: string): string {
    let real: string;
    let base: string;
    try {
        base = fs.realpathSync(root);
        real = fs.realpathSync(path.join(base, relativePath));
    } catch {
        throw new QaapAgentOfficeError('not-found', 'No such file in this project.');
    }
    const inside = path.relative(base, real);
    if (!inside || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside) || !QAAP_PROJECT_TABLE.test(real)) {
        throw new QaapAgentOfficeError('forbidden', 'Expected a CSV file of this project.');
    }
    const stat = fs.statSync(real);
    if (!stat.isFile()) {
        throw new QaapAgentOfficeError('not-found', 'No such file in this project.');
    }
    if (stat.size > MAX_TABLE_BYTES) {
        throw new QaapAgentOfficeError('too-large', 'This file is larger than 10 MB.');
    }
    return fs.readFileSync(real, 'utf8');
}

/** Revision of the opened inode. Atomic replacement always invalidates an outstanding revision. */
export function officeRevision(stat: fs.Stats): string {
    return `"${stat.dev}-${stat.ino}-${stat.size}-${stat.mtimeMs}-${stat.ctimeMs}"`;
}

/** Publish a complete workbook in one step. A create uses link (no overwrite), an edit must match the opened revision. */
export async function saveOfficeWorkbook(root: string, value: unknown, data: Buffer, revision: string | undefined): Promise<string> {
    const parsed = parseQaapOfficeWorkspacePath(value);
    if (!parsed.ok || parsed.value.app !== 'spreadsheets' || !Buffer.isBuffer(data) || data.length < 22 || data.length > QAAP_AGENT_OFFICE_MAX_BYTES
        || data.readUInt32LE(0) !== 0x04034b50 || !revision) {
        throw new QaapAgentOfficeError('invalid-request', 'Expected workbook bytes, a project .xlsx path and a revision.');
    }
    const base = fs.realpathSync(root);
    const target = path.join(base, parsed.value.path);
    const directory = path.dirname(target);
    if (!fs.existsSync(directory) || fs.realpathSync(directory) !== directory || parsed.value.path.includes(':')) {
        throw new QaapAgentOfficeError('forbidden', 'Use an existing project directory without symlinks.');
    }
    const temporary = path.join(directory, `.qaap-${randomUUID()}.tmp`);
    // Default mode, not a private one: a new workbook keeps the mode of this file, and the agent, which can run as
    // another user, must be able to read it. Where the folder has a default ACL, 0600 would cancel that access.
    const handle = await fs.promises.open(temporary, 'wx');
    try {
        try {
            await handle.writeFile(data);
        } finally {
            await handle.close();
        }
        // Keep the check and publish together, without yielding between competing Work Hub saves.
        const stat = fs.lstatSync(target, { throwIfNoEntry: false });
        if (fs.realpathSync(directory) !== directory || (revision === '*' ? !!stat : !stat?.isFile() || revision !== officeRevision(stat))) {
            throw new QaapAgentOfficeError('conflict', 'The workbook already exists or changed on disk. Reopen it before editing.');
        }
        if (stat) {
            fs.chmodSync(temporary, stat.mode & 0o777);
            fs.renameSync(temporary, target);
        } else {
            fs.linkSync(temporary, target);
            fs.unlinkSync(temporary);
        }
        return officeRevision(fs.statSync(target));
    } finally {
        fs.rmSync(temporary, { force: true });
    }
}
