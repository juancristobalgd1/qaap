// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import URI from '@theia/core/lib/common/uri';
import type { TranscriptFileTreeEntry } from './qaap-transcript-files-view';

export interface TranscriptFileChange {
    readonly resourcePath: string;
    readonly type: 'added' | 'deleted' | 'updated';
}

/** What the refresh needs from the Files view; the maps and sets are the view's own, live ones. */
export interface TranscriptFilesTreeRefreshHost {
    readonly rootUri: string;
    readonly childrenByPath: Map<string, readonly TranscriptFileTreeEntry[]>;
    readonly loadingPaths: ReadonlySet<string>;
    readonly failedPaths: Set<string>;
    readonly expanded: ReadonlySet<string>;
    /** Whether the folder's rows can be on screen when the folder that holds it is. */
    showsFolder(folder: TranscriptFileTreeEntry): boolean;
    /** The view is on screen: nothing is listed or rendered otherwise. */
    isShown(): boolean;
    /** Lists a folder, sorted as the view keeps it. */
    list(resourcePath: string): Promise<readonly TranscriptFileTreeEntry[]>;
    forgetPreview(resourcePath: string | undefined): void;
    render(): void;
}

/** A burst of changes costs one refresh at once, then at most one per this period. */
export const TRANSCRIPT_FILES_REFRESH_COOLDOWN_MS = 500;
/** Above this many changes in one burst the watcher may have dropped some: every shown folder is read again at its end. */
const BURST_CHANGES = 100;

function sameListing(left: readonly TranscriptFileTreeEntry[], right: readonly TranscriptFileTreeEntry[]): boolean {
    return left.length === right.length && left.every((entry, index) => {
        const other = right[index];
        return entry.resourcePath === other.resourcePath && entry.isDirectory === other.isDirectory
            && entry.isSymbolicLink === other.isSymbolicLink;
    });
}

/**
 * Keeps the cached folder listings of the Files view true under file events: only folders a change can have altered are
 * read again, rows are rebuilt only when a listing differs, bursts are coalesced and nothing runs while hidden.
 */
export class TranscriptFilesTreeRefresh implements Disposable {

    protected readonly root: URI;
    protected readonly dirty = new Set<string>();
    protected reconcile = false;
    protected timer: number | undefined;
    protected running = false;
    protected generation = 0;
    protected burstSize = 0;
    /**
     * A watcher reports real paths. Until one change under the root has been seen, the root may be unwatched or reached
     * through a symlink, so changes elsewhere still make the shown folders be read again.
     */
    protected seenInside = false;
    protected disposed = false;

    constructor(protected readonly host: TranscriptFilesTreeRefreshHost) {
        this.root = new URI(host.rootUri);
    }

    /** `undefined`: anything may have changed (events were lost, e.g. across a reconnection). */
    accept(changes: readonly TranscriptFileChange[] | undefined): void {
        if (this.disposed) {
            return;
        }
        if (!changes) {
            // Requests sent on the dropped connection may never answer.
            this.generation++;
            this.running = false;
            this.markAll();
        } else {
            this.collect(changes);
        }
        this.schedule();
    }

    /** Call when the view comes back on screen. */
    resume(): void {
        if (this.timer === undefined) {
            void this.flush();
        }
    }

    /** Applies what is pending now, shown or not. */
    flushNow(): Promise<void> {
        return this.flush(true);
    }

    dispose(): void {
        this.disposed = true;
        if (this.timer !== undefined) {
            window.clearTimeout(this.timer);
            this.timer = undefined;
        }
    }

    protected markAll(): void {
        this.reconcile = true;
        // Listings in flight are not cached yet.
        for (const folder of this.host.loadingPaths) {
            this.dirty.add(folder);
        }
        this.host.forgetPreview(undefined);
    }

    protected collect(changes: readonly TranscriptFileChange[]): void {
        const { childrenByPath, loadingPaths, expanded, rootUri } = this.host;
        let outside = false;
        for (const change of changes) {
            const resource = new URI(change.resourcePath);
            const path = resource.toString();
            const relative = this.root.relative(resource);
            if (relative === undefined || path === rootUri) {
                if (change.type !== 'updated' && resource.isEqualOrParent(this.root)) {
                    this.markAll();
                } else if (path === rootUri) {
                    this.seenInside = true;
                    this.dirty.add(rootUri);
                } else {
                    outside = true;
                }
                continue;
            }
            this.seenInside = true;
            this.burstSize++;
            this.host.forgetPreview(path);
            if (change.type !== 'updated') {
                // A folder that appeared or went away: whatever was cached at or below it is from before. Each such
                // listing is kept to compare against what is on screen: the flush reads it again, or drops it.
                for (const cached of [...childrenByPath.keys(), ...loadingPaths]) {
                    if (cached === path || cached.startsWith(`${path}/`)) {
                        this.dirty.add(cached);
                    }
                }
            } else if (childrenByPath.has(path) || loadingPaths.has(path)) {
                this.dirty.add(path);
            }
            const parent = resource.parent.toString();
            if (parent === rootUri || childrenByPath.has(parent) || loadingPaths.has(parent) || expanded.has(parent)) {
                this.dirty.add(parent);
            }
        }
        if (outside && !this.seenInside) {
            for (const folder of this.shownFolders()) {
                this.dirty.add(folder);
            }
        }
        // Changes inside a symlinked folder are reported under its target, at any depth.
        for (const listing of childrenByPath.values()) {
            for (const entry of listing) {
                if (entry.isDirectory && entry.isSymbolicLink && childrenByPath.has(entry.resourcePath)) {
                    for (const cached of childrenByPath.keys()) {
                        if (cached === entry.resourcePath || cached.startsWith(`${entry.resourcePath}/`)) {
                            this.dirty.add(cached);
                        }
                    }
                }
            }
        }
    }

    /** The root and every cached folder reachable from it through folders the tree opens. */
    protected shownFolders(): Set<string> {
        const shown = new Set<string>([this.host.rootUri]);
        for (const folder of shown) {
            for (const entry of this.host.childrenByPath.get(folder) ?? []) {
                if (entry.isDirectory && this.host.showsFolder(entry)) {
                    shown.add(entry.resourcePath);
                }
            }
        }
        return shown;
    }

    protected get pending(): boolean {
        return this.reconcile || this.dirty.size > 0;
    }

    protected schedule(): void {
        if (this.timer === undefined && this.pending) {
            this.arm(0);
        }
    }

    protected arm(delay: number): void {
        this.timer = window.setTimeout(() => {
            this.timer = undefined;
            // A quiet period after a burst: one last full read.
            if (delay > 0 && !this.pending && this.burstSize > BURST_CHANGES) {
                this.burstSize = 0;
                this.reconcile = true;
            } else if (delay > 0 && !this.pending) {
                this.burstSize = 0;
                return;
            }
            void this.flush();
            if (this.host.isShown()) {
                this.arm(TRANSCRIPT_FILES_REFRESH_COOLDOWN_MS);
            }
        }, delay);
    }

    protected async flush(force = false): Promise<void> {
        if (this.disposed || this.running || !this.pending || !(force || this.host.isShown())) {
            return;
        }
        this.running = true;
        const generation = this.generation;
        const { childrenByPath, failedPaths, loadingPaths } = this.host;
        const shown = this.shownFolders();
        if (this.reconcile) {
            this.reconcile = false;
            for (const folder of childrenByPath.keys()) {
                this.dirty.add(folder);
            }
            this.dirty.add(this.host.rootUri);
        }
        const folders: string[] = [];
        for (const folder of Array.from(this.dirty)) {
            if (loadingPaths.has(folder)) {
                // The listing in flight may predate the change: read it again once it lands.
                continue;
            }
            this.dirty.delete(folder);
            if (shown.has(folder)) {
                folders.push(folder);
            } else {
                childrenByPath.delete(folder);
                failedPaths.delete(folder);
            }
        }
        const listings = await Promise.all(folders.map(folder => this.host.list(folder).catch(() => undefined)));
        if (this.disposed || generation !== this.generation) {
            return;
        }
        this.running = false;
        let changed = false;
        folders.forEach((folder, index) => {
            const next = listings[index];
            const previous = childrenByPath.get(folder);
            if (!next) {
                // Let the render list it again and show the failure, as on a first load.
                childrenByPath.delete(folder);
                failedPaths.delete(folder);
                changed = true;
            } else if (!previous || failedPaths.has(folder) || !sameListing(previous, next)) {
                childrenByPath.set(folder, next);
                failedPaths.delete(folder);
                changed = true;
            }
        });
        if (changed) {
            this.host.render();
        }
        if (this.timer === undefined && this.pending && this.host.isShown()) {
            this.arm(TRANSCRIPT_FILES_REFRESH_COOLDOWN_MS);
        }
    }
}
