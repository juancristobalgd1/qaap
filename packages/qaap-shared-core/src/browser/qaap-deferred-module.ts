// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Loads a view module on first use. Callers that arrive while the import is in flight share its promise, so a
 * double click starts one download. A failed import is forgotten: the next call retries it instead of replaying the
 * failure for the rest of the session (offline at the first open, or a tab that outlived a deploy).
 */
export class QaapDeferredModule<T> {
    protected loading: Promise<T> | undefined;
    protected loaded: T | undefined;

    constructor(protected readonly load: () => Promise<T>) { }

    /** The module, loaded once. Concurrent callers share one import; after a failure the next call starts a new one. */
    get(): Promise<T> {
        if (this.loaded !== undefined) {
            return Promise.resolve(this.loaded);
        }
        if (!this.loading) {
            const attempt = this.load().then(module => {
                this.loaded = module;
                return module;
            });
            this.loading = attempt;
            attempt.catch(() => {
                if (this.loading === attempt) {
                    this.loading = undefined;
                }
            });
        }
        return this.loading;
    }

    /** The module when it has already loaded, otherwise `undefined`. Never starts an import. */
    peek(): T | undefined {
        return this.loaded;
    }
}
