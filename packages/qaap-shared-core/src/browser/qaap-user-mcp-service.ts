// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Emitter, Event } from '@theia/core/lib/common/event';
import { Disposable } from '@theia/core/lib/common/disposable';
import { injectable } from '@theia/core/shared/inversify';
import { QaapUserMcpClient } from '../common/qaap-user-mcp-client';
import type { QaapUserMcpServerView, QaapUserMcpStatusEvent } from '../common/qaap-user-mcp-protocol';

/**
 * The browser's copy of the user's MCP servers and their live status, shared by Settings → MCP and the composer's
 * MCP menu (one list, one stream, never two views that disagree). The backend gateway is the source of truth:
 * this class holds nothing it cannot rebuild with {@link refresh}.
 *
 * - {@link ensureReady} runs the one-time import of the old `ai-features.mcp.mcpServers` preference (idempotent)
 *   and loads the list, once per page;
 * - {@link retainLive} subscribes to the gateway's status events while someone shows the list, and refreshes
 *   when an event names a server the copy does not know (added from another tab).
 */
@injectable()
export class QaapUserMcpService {

    /** The instance the app uses; plain UI classes reach the list through it. */
    static readonly shared = new QaapUserMcpService();

    readonly client: QaapUserMcpClient;

    constructor(client: QaapUserMcpClient = new QaapUserMcpClient()) {
        this.client = client;
    }

    /**
     * While a server is `connecting` (a sign-in page is open somewhere), the list is read again this often. The status
     * stream is the fast path, but a proxy may buffer it and nothing is delivered while nobody retains it, so the
     * list must not depend on it alone.
     */
    protected readonly pollWhileConnectingMs: number = 3_000;

    protected views: QaapUserMcpServerView[] = [];
    protected loaded = false;
    protected localServers = true;
    protected loadFailed = false;
    protected ready: Promise<void> | undefined;
    protected refreshing: Promise<void> | undefined;
    protected liveUsers = 0;
    protected live: { dispose(): void } | undefined;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange: Event<void> = this.onDidChangeEmitter.event;

    getViews(): readonly QaapUserMcpServerView[] {
        return this.views;
    }

    getView(id: string): QaapUserMcpServerView | undefined {
        return this.views.find(view => view.server.id === id);
    }

    /** `true` once a load has finished (even an empty one). */
    isLoaded(): boolean {
        return this.loaded;
    }

    /** Whether this backend runs local (command) MCP servers; `false` on qaaq.dev. `true` until a list says otherwise. */
    supportsLocalServers(): boolean {
        return this.localServers;
    }

    /** `true` when the last load failed: the backend has no gateway or the user is signed out. */
    hasLoadFailed(): boolean {
        return this.loadFailed;
    }

    /**
     * Imports the legacy preference entries (once per page) and loads the list. Never rejects. A load that
     * failed (signed out, backend still starting) is tried again by the next call.
     */
    ensureReady(): Promise<void> {
        if (!this.ready) {
            const ready = this.migrateThenRefresh().finally(() => {
                if (this.loadFailed && this.ready === ready) {
                    this.ready = undefined;
                }
            });
            this.ready = ready;
        }
        return this.ready;
    }

    /** Fires the entry names the one-time import moved out of the settings (see `QaapUserMcpMigrationResult.movedNames`). */
    protected readonly onDidMigrateEmitter = new Emitter<readonly string[]>();
    readonly onDidMigrate: Event<readonly string[]> = this.onDidMigrateEmitter.event;

    /** Reloads the list from the gateway. Concurrent calls share one request. Never rejects. */
    refresh(): Promise<void> {
        this.refreshing ??= this.load().finally(() => { this.refreshing = undefined; });
        return this.refreshing;
    }

    /**
     * Keeps the statuses live while the returned handle is not disposed (reference counted): the status stream, a
     * reload whenever the page comes back to the foreground (the sign-in happens in another window), and a short poll
     * while a server is connecting. Every retain reloads the list at once, so a menu opened after a sign-in finished
     * while it was closed (no stream was open then) never shows the old state.
     */
    retainLive(): Disposable {
        this.liveUsers++;
        if (!this.live) {
            const stream = this.client.subscribe(event => this.onStatusEvent(event));
            const foreground = this.watchForeground(() => void this.refresh());
            this.live = { dispose: () => { stream.dispose(); foreground.dispose(); this.stopPolling(); } };
        }
        void this.refresh();
        let disposed = false;
        return Disposable.create(() => {
            if (disposed) {
                return;
            }
            disposed = true;
            if (--this.liveUsers === 0) {
                this.live?.dispose();
                this.live = undefined;
            }
        });
    }

    /** Calls `listener` when the page becomes visible or focused again. Replaceable in tests. */
    protected watchForeground(listener: () => void): { dispose(): void } {
        const target = globalThis as { addEventListener?: (type: string, listener: () => void) => void; removeEventListener?: (type: string, listener: () => void) => void };
        const doc = (globalThis as { document?: { visibilityState?: string; addEventListener?: (type: string, listener: () => void) => void; removeEventListener?: (type: string, listener: () => void) => void } }).document;
        const onVisibility = (): void => {
            if (doc?.visibilityState !== 'hidden') {
                listener();
            }
        };
        target.addEventListener?.('focus', listener);
        doc?.addEventListener?.('visibilitychange', onVisibility);
        return {
            dispose: () => {
                target.removeEventListener?.('focus', listener);
                doc?.removeEventListener?.('visibilitychange', onVisibility);
            },
        };
    }

    protected pollTimer: ReturnType<typeof setTimeout> | undefined;

    /** Keeps one timer running while someone retains the list and a server is connecting. */
    protected schedulePolling(): void {
        if (this.pollTimer !== undefined || this.liveUsers === 0 || !this.views.some(view => view.status.state === 'connecting')) {
            return;
        }
        this.pollTimer = setTimeout(() => {
            this.pollTimer = undefined;
            void this.refresh();
        }, this.pollWhileConnectingMs);
    }

    protected stopPolling(): void {
        if (this.pollTimer !== undefined) {
            clearTimeout(this.pollTimer);
            this.pollTimer = undefined;
        }
    }

    protected async migrateThenRefresh(): Promise<void> {
        try {
            const result = await this.client.migrate();
            if (result.movedNames.length > 0) {
                this.onDidMigrateEmitter.fire(result.movedNames);
            }
        } catch {
            // Not signed in, or a backend without the gateway: the list below reports it.
        }
        await this.refresh();
    }

    protected async load(): Promise<void> {
        try {
            const list = await this.client.list();
            this.views = [...list.servers];
            this.localServers = list.localServers !== false;
            this.loadFailed = false;
        } catch {
            this.loadFailed = true;
        }
        this.loaded = true;
        this.onDidChangeEmitter.fire();
        this.schedulePolling();
    }

    protected onStatusEvent(event: QaapUserMcpStatusEvent): void {
        const index = this.views.findIndex(view => view.server.id === event.id);
        if (!event.status) {
            if (index >= 0) {
                this.views = this.views.filter((_, position) => position !== index);
                this.onDidChangeEmitter.fire();
            }
            return;
        }
        if (index < 0) {
            void this.refresh();
            return;
        }
        const next = [...this.views];
        next[index] = { server: next[index].server, status: event.status };
        this.views = next;
        this.onDidChangeEmitter.fire();
        this.schedulePolling();
    }
}
