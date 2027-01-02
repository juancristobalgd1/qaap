// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Emitter, Event } from '@theia/core/lib/common/event';
import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { fetchConversationReadMarks, putConversationReadMark } from '../common/qaap-conversation-read-marks';

const STORAGE_KEY = 'qaap.mobile.conversation-flags';
/** Pre-server read marks: browser-wide (shared by every user of the browser), imported once. */
const LEGACY_READ_STORAGE_KEY = 'qaap.mobile.conversation-read';

export interface ConversationFlags {
    readonly priority?: boolean;
    readonly paused?: boolean;
}

/**
 * Browser-local store for per-chat priority/pause overrides keyed by conversation id. Used for
 * Theia-chat sessions whose canonical state lives in the workspace metadata directory and doesn't
 * round-trip through the VPS conversation store — for qaap-agent conversations the server is the
 * source of truth, so callers should prefer the PATCH endpoint there.
 *
 * Read marks ("read up to", server-clock ms) are the signed-in user's and live on the backend, so a
 * task read on one device stays read on every other device and after a reload; this class keeps an
 * in-memory copy, saves new marks in the background and reloads them when the tab comes back.
 */
@injectable()
export class MobileProjectsConversationFlags {
    protected readonly cache = new Map<string, ConversationFlags>();
    protected readonly readCache = new Map<string, number>();
    protected loaded = false;
    /**
     * Mark per conversation not saved yet (`'now'` = the server's clock at save time), and the save in
     * flight. Live deltas stamp `updatedAt` with the client clock, so marks from opening or watching a
     * task are taken by the server, not sent: a phone running behind would otherwise re-light the dot.
     */
    protected readonly pendingReadMarks = new Map<string, number | 'now'>();
    protected readonly savingReadMarks = new Map<string, Promise<void>>();
    /** A watched conversation moves its mark on every streamed event; saves are spaced by this. */
    protected readonly readMarkSaveIntervalMs: number = 2000;
    protected readonly readMarkSentAt = new Map<string, number>();
    protected readonly readMarkTimers = new Map<string, ReturnType<typeof setTimeout>>();
    /** Marks to send as soon as the request in flight ends, without waiting out the interval. */
    protected readonly urgentReadMarks = new Set<string>();

    protected readonly onDidChangeEmitter = new Emitter<string>();
    /** Fires the conversation id whose flags changed. */
    readonly onDidChange: Event<string> = this.onDidChangeEmitter.event;

    /** Bumped by every change of a flag, including the first load; a cached read is valid while it is unchanged. */
    protected revisionCounter = 0;

    get revision(): number {
        this.ensureLoaded();
        return this.revisionCounter;
    }

    get(id: string): ConversationFlags {
        this.ensureLoaded();
        return this.cache.get(id) ?? {};
    }

    set(id: string, patch: ConversationFlags): ConversationFlags {
        this.ensureLoaded();
        const current = this.cache.get(id) ?? {};
        const next: ConversationFlags = {
            priority: patch.priority !== undefined ? patch.priority || undefined : current.priority,
            paused: patch.paused !== undefined ? patch.paused || undefined : current.paused,
        };
        this.revisionCounter++;
        if (!next.priority && !next.paused) {
            this.cache.delete(id);
        } else {
            this.cache.set(id, next);
        }
        this.persist();
        this.onDidChangeEmitter.fire(id);
        return next;
    }

    @postConstruct()
    protected init(): void {
        void this.loadReadMarks();
        // Marks written on another device show up when this tab comes back to the foreground.
        window.addEventListener('pagehide', () => this.sendReadMarksBeforeHiding());
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') {
                void this.loadReadMarks();
            } else {
                this.sendReadMarksBeforeHiding();
            }
        });
    }

    /** Server time up to which the user has read the conversation; 0 if never read. */
    getLastSeen(id: string): number {
        return this.readCache.get(id) ?? 0;
    }

    /**
     * The user has seen the conversation up to `seenAt` (typically `summary.updatedAt`), which hides the
     * dot right away; the backend records its own current time as the user's mark.
     */
    markRead(id: string, seenAt: number): void {
        if (this.raiseReadMark(id, seenAt)) {
            this.queueReadMark(id, 'now');
        }
    }

    protected queueReadMark(id: string, readAt: number | 'now'): void {
        const pending = this.pendingReadMarks.get(id);
        this.pendingReadMarks.set(id, pending === 'now' || readAt === 'now' ? 'now' : Math.max(pending ?? 0, readAt));
        this.scheduleReadMarkSave(id);
        this.onDidChangeEmitter.fire(id);
    }

    /** Saves at once when the interval since the last save has passed, else when it does. */
    protected scheduleReadMarkSave(id: string): void {
        if (this.savingReadMarks.has(id) || this.readMarkTimers.has(id)) {
            return;
        }
        const wait = (this.readMarkSentAt.get(id) ?? -Infinity) + this.readMarkSaveIntervalMs - Date.now();
        if (wait > 0) {
            this.readMarkTimers.set(id, setTimeout(() => this.flushReadMark(id), wait));
        } else {
            this.savingReadMarks.set(id, this.saveReadMarks(id));
        }
    }

    /**
     * Sends a held-back mark now. Call it when the user stops watching the conversation: the server
     * stamps the mark with its own clock, so a late save would cover output they never saw.
     */
    flushReadMark(id: string): void {
        clearTimeout(this.readMarkTimers.get(id));
        this.readMarkTimers.delete(id);
        if (!this.pendingReadMarks.has(id)) {
            return;
        }
        if (this.savingReadMarks.has(id)) {
            this.urgentReadMarks.add(id);
        } else {
            this.savingReadMarks.set(id, this.saveReadMarks(id));
        }
    }

    /** The page is going away: send everything at once, in requests that outlive it. */
    protected sendReadMarksBeforeHiding(): void {
        for (const [id, readAt] of this.pendingReadMarks) {
            clearTimeout(this.readMarkTimers.get(id));
            this.readMarkTimers.delete(id);
            this.pendingReadMarks.delete(id);
            putConversationReadMark(id, readAt === 'now' ? undefined : readAt, true).catch(() => { /* kept in memory */ });
        }
    }

    /** Loads the signed-in user's read marks from the backend, imports the legacy browser marks once. */
    async loadReadMarks(): Promise<void> {
        let marks: Record<string, number>;
        try {
            marks = await fetchConversationReadMarks();
        } catch {
            return; // offline or signed out — keep what this page already knows
        }
        for (const [id, readAt] of Object.entries(marks)) {
            if (typeof readAt === 'number' && this.raiseReadMark(id, readAt)) {
                this.onDidChangeEmitter.fire(id);
            }
        }
        this.importLegacyReadMarks();
    }

    /** Resolves once every read mark recorded so far has been sent to the backend. */
    async flushReadMarks(): Promise<void> {
        for (const id of [...this.pendingReadMarks.keys()]) {
            this.flushReadMark(id);
        }
        while (this.savingReadMarks.size) {
            await Promise.all(this.savingReadMarks.values());
        }
    }

    protected raiseReadMark(id: string, readAt: number): boolean {
        if (!(readAt > (this.readCache.get(id) ?? 0))) {
            return false;
        }
        this.readCache.set(id, readAt);
        return true;
    }

    /** One request per conversation at a time; ticks that arrive meanwhile collapse into the next one. */
    protected async saveReadMarks(id: string): Promise<void> {
        const readAt = this.pendingReadMarks.get(id)!;
        this.pendingReadMarks.delete(id);
        this.urgentReadMarks.delete(id);
        this.readMarkSentAt.set(id, Date.now());
        try {
            const saved = await putConversationReadMark(id, readAt === 'now' ? undefined : readAt);
            if (this.raiseReadMark(id, saved)) {
                this.onDidChangeEmitter.fire(id);
            }
        } catch {
            // Not a server conversation (e.g. a Theia chat session) or offline: the mark stays in memory.
        } finally {
            this.savingReadMarks.delete(id);
            if (this.urgentReadMarks.has(id)) {
                this.flushReadMark(id);
            } else if (this.pendingReadMarks.has(id)) {
                this.scheduleReadMarkSave(id);
            }
        }
    }

    protected importLegacyReadMarks(): void {
        try {
            const raw = window.localStorage?.getItem(LEGACY_READ_STORAGE_KEY);
            if (raw === null || raw === undefined) {
                return;
            }
            window.localStorage.removeItem(LEGACY_READ_STORAGE_KEY);
            const parsed = JSON.parse(raw) as Record<string, number>;
            for (const [id, readAt] of Object.entries(parsed ?? {})) {
                if (typeof readAt === 'number' && this.raiseReadMark(id, readAt)) {
                    this.queueReadMark(id, readAt);
                }
            }
        } catch {
            /* corrupted entry — nothing to import */
        }
    }

    protected ensureLoaded(): void {
        if (this.loaded) {
            return;
        }
        this.loaded = true;
        this.revisionCounter++;
        try {
            const raw = window.localStorage?.getItem(STORAGE_KEY);
            if (!raw) {
                return;
            }
            const parsed = JSON.parse(raw) as Record<string, ConversationFlags>;
            for (const [id, flags] of Object.entries(parsed ?? {})) {
                if (flags && (flags.priority || flags.paused)) {
                    this.cache.set(id, { priority: flags.priority || undefined, paused: flags.paused || undefined });
                }
            }
        } catch {
            /* corrupted entry — start fresh */
        }
    }

    protected persist(): void {
        try {
            const out: Record<string, ConversationFlags> = {};
            for (const [id, flags] of this.cache) {
                out[id] = flags;
            }
            window.localStorage?.setItem(STORAGE_KEY, JSON.stringify(out));
        } catch {
            /* persistence is best-effort — quota or private mode */
        }
    }
}
