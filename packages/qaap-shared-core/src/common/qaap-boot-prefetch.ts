// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Shared consumer for the Work Hub boot prefetches started by `qaap-login-gate.js`
 * (`window.__qaapBootPrefetch`). Platform-neutral so common HTTP clients in
 * `@theia/qaap-shared-core` can consume prefetched responses without importing browser-only code.
 */
export interface QaapBootPrefetchEntry {
    readonly startedAt: number;
    readonly response: Promise<Response>;
}

export interface QaapBootPrefetchHost {
    __qaapBootPrefetch?: Record<string, QaapBootPrefetchEntry | undefined>;
}

/** An older prefetch may predate a sign-out or an edit made in another tab; read again instead. */
export const QAAP_BOOT_PREFETCH_MAX_AGE_MS = 60_000;

/**
 * Consumes the boot response for `path` at most once and only while fresh.
 * Returns `undefined` when absent, expired, non-ok, or not resolved within `timeoutMs`
 * of when the gate started it so callers transparently fall back to their normal fetch.
 */
export async function takeQaapBootPrefetch(path: string, timeoutMs: number): Promise<Response | undefined> {
    const entries = (globalThis as QaapBootPrefetchHost).__qaapBootPrefetch;
    const entry = entries?.[path];
    if (!entries || !entry) {
        return undefined;
    }
    entries[path] = undefined;
    const remainingMs = entry.startedAt + timeoutMs - Date.now();
    if (Date.now() - entry.startedAt > QAAP_BOOT_PREFETCH_MAX_AGE_MS || remainingMs <= 0) {
        return undefined;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), remainingMs);
    });
    const buffered = entry.response.then(async response => {
        if (!response.ok) {
            return undefined;
        }
        return new Response(await response.arrayBuffer(), {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
        });
    });
    try {
        return await Promise.race([buffered.catch(() => undefined), expired]);
    } finally {
        clearTimeout(timer);
    }
}
