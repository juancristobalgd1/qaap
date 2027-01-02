// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';

/**
 * Largest request body of a batched stage or discard. The cloud workspace parses every JSON body with the default
 * `express.json` limit (100 KB), so a longer list is sent as several requests that each stay well under it.
 */
export const QAAP_GIT_FILE_ACTION_BATCH_BYTES = 64 * 1024;

export interface QaapGitFileActionRequest {
    /** The stage or discard endpoint, for example `${QAAP_GIT_REVIEW_API_PATH}/stage`. */
    readonly endpoint: string;
    readonly root: string;
    /** Repository-relative paths, in the order they are acted on. */
    readonly files: readonly string[];
    /** The old side of a rename, keyed by its new path. Both sides of a listed rename travel in the same request. */
    readonly renamedFrom?: ReadonlyMap<string, string>;
    /** A task baseline: the discard restores the files to it. */
    readonly baseCommit?: string;
}

const encoder = new TextEncoder();

function jsonBytes(value: unknown): number {
    return encoder.encode(JSON.stringify(value)).length;
}

/**
 * Splits the paths of a request into batches whose bodies stay under {@link QAAP_GIT_FILE_ACTION_BATCH_BYTES}. The two
 * sides of a rename that are both listed stay in one batch: a later batch would find the side an earlier one already
 * handled with no changes left, and refuse. A single path larger than the limit is sent on its own.
 */
export function splitQaapGitFileActionBatches(request: Omit<QaapGitFileActionRequest, 'endpoint'>): string[][] {
    const listed = new Set(request.files);
    const partners = new Map<string, string[]>();
    for (const [newPath, oldPath] of request.renamedFrom ?? []) {
        if (listed.has(newPath) && listed.has(oldPath)) {
            partners.set(newPath, [...partners.get(newPath) ?? [], oldPath]);
            partners.set(oldPath, [...partners.get(oldPath) ?? [], newPath]);
        }
    }
    const placed = new Set<string>();
    const units: string[][] = [];
    for (const file of request.files) {
        if (placed.has(file)) {
            continue;
        }
        placed.add(file);
        const unit = [file];
        for (const partner of partners.get(file) ?? []) {
            if (!placed.has(partner)) {
                placed.add(partner);
                unit.push(partner);
            }
        }
        units.push(unit);
    }
    const overhead = jsonBytes({ root: request.root, files: [], ...(request.baseCommit ? { baseCommit: request.baseCommit } : {}) });
    const batches: string[][] = [];
    let batch: string[] = [];
    let bytes = overhead;
    for (const unit of units) {
        const unitBytes = unit.reduce((sum, path) => sum + jsonBytes(path) + 1, 0);
        if (batch.length > 0 && bytes + unitBytes > QAAP_GIT_FILE_ACTION_BATCH_BYTES) {
            batches.push(batch);
            batch = [];
            bytes = overhead;
        }
        batch.push(...unit);
        bytes += unitBytes;
    }
    if (batch.length > 0) {
        batches.push(batch);
    }
    return batches;
}

/**
 * Stages or discards the paths, one request per batch and the batches in order: each request starts after the previous
 * one has finished, as git operations on one index must. The first refused batch stops the rest.
 */
export async function postQaapGitFileActions(request: QaapGitFileActionRequest): Promise<void> {
    for (const files of splitQaapGitFileActionBatches(request)) {
        const response = await fetch(request.endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ root: request.root, files, ...(request.baseCommit ? { baseCommit: request.baseCommit } : {}) }),
        });
        if (!response.ok) {
            throw await QaapUserFacingErrors.fromResponse(response, `request failed (${response.status})`);
        }
    }
}
