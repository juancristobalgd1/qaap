// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable, Emitter, type Event } from '@theia/core/lib/common';

/**
 * "The app changed but the open preview still shows the old version" for each conversation.
 *
 * Set when an agent turn edited files and the open preview was asked to reload; cleared once the
 * preview loads again, reports that its dev server already applied the edit (HMR), or the user
 * reloads it from the composer's "View Preview" chip, which shows a dot meanwhile.
 */
export class QaapPreviewNewVersionNotices {

    protected readonly pending = new Set<string>();
    protected readonly onDidChangeEmitter = new Emitter<string>();
    readonly onDidChange: Event<string> = this.onDidChangeEmitter.event;
    protected forceReloadHandler: ((conversationId: string) => void) | undefined;

    has(conversationId: string | undefined): boolean {
        return !!conversationId && this.pending.has(conversationId);
    }

    mark(conversationId: string): void {
        if (!this.pending.has(conversationId)) {
            this.pending.add(conversationId);
            this.onDidChangeEmitter.fire(conversationId);
        }
    }

    clear(conversationId: string): void {
        if (this.pending.delete(conversationId)) {
            this.onDidChangeEmitter.fire(conversationId);
        }
    }

    /** Registered by the component that owns the preview frames (the dev-preview autopilot). */
    setForceReloadHandler(handler: ((conversationId: string) => void) | undefined): Disposable {
        this.forceReloadHandler = handler;
        return Disposable.create(() => {
            if (this.forceReloadHandler === handler) {
                this.forceReloadHandler = undefined;
            }
        });
    }

    /** Clears the dot and reloads the conversation's preview, HMR or not: the user asked for it. */
    reloadNow(conversationId: string): void {
        this.clear(conversationId);
        this.forceReloadHandler?.(conversationId);
    }
}

/** One instance per frontend: the autopilot writes it, the composer reads it. */
export const qaapPreviewNewVersionNotices = new QaapPreviewNewVersionNotices();
