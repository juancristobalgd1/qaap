// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * A map that owns a view derived from its entries: {@link derived} builds it on first read, and every write
 * drops it. The view lives nowhere else, so a writer cannot leave it stale.
 *
 * Only writes to the map are seen: the values must not be mutated in place (declare their fields `readonly`).
 */
export class QaapDerivedMap<K, V, D> extends Map<K, V> {
    private cached: D | undefined;

    constructor(private readonly derive: (entries: ReadonlyMap<K, V>) => D) {
        // No initial entries: `Map` would call `set` before the fields above exist.
        super();
    }

    get derived(): D {
        return this.cached ??= this.derive(this);
    }

    override set(key: K, value: V): this {
        this.cached = undefined;
        return super.set(key, value);
    }

    override delete(key: K): boolean {
        this.cached = undefined;
        return super.delete(key);
    }

    override clear(): void {
        this.cached = undefined;
        super.clear();
    }
}
