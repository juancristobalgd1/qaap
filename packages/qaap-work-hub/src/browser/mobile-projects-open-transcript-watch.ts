// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** The part of the cloud handoff service that the open transcript drives. */
export interface OpenTranscriptWatchService {
    setWatchedConversation(conversationId: string | undefined): void;
    refreshWatch(): void;
}

/** The open-transcript state the watch follows: the one field every transcript UI writes. */
export interface OpenTranscriptWatchState {
    transcriptOpenSummaryId: string | undefined;
}

/**
 * The one place that tells the cloud handoff service which conversation the phone's transcript shows. The panel installs
 * an accessor for `transcriptOpenSummaryId` through {@link install}: every write made by the transcript UIs goes through
 * it, so the watch follows the open transcript without a caller to remember. A hidden or disposed panel watches nothing.
 */
export class MobileProjectsOpenTranscriptWatch {

    protected installedState: OpenTranscriptWatchState | undefined;
    protected visible = true;
    protected disposed = false;

    /** The conversation on screen, if any. */
    protected shownId: string | undefined;

    constructor(
        protected readonly service: () => OpenTranscriptWatchService | undefined,
        /** A conversation left the screen: the panel was hidden, or it was closed or replaced. */
        protected readonly onDidStopShowing?: (conversationId: string) => void,
    ) { }

    /** Installs the accessor on `host`, backed by `state`. */
    install(host: object, state: OpenTranscriptWatchState): void {
        this.installedState = state;
        Object.defineProperty(host, 'transcriptOpenSummaryId', {
            get: (): string | undefined => state.transcriptOpenSummaryId,
            set: (value: string | undefined) => {
                state.transcriptOpenSummaryId = value;
                this.push();
            },
            enumerable: true,
            configurable: true,
        });
        this.push();
    }

    /** The panel is shown (`true`) or hidden: a hidden panel watches nothing. */
    setVisible(visible: boolean): void {
        this.visible = visible;
        this.push();
    }

    /** The handoff of the open conversation, or the device list, changed: start or stop the watch now. */
    refresh(): void {
        this.push();
    }

    /** The panel is disposed: no watch is left behind, and later changes watch nothing. */
    dispose(): void {
        this.disposed = true;
        this.service()?.setWatchedConversation(undefined);
    }

    /** Tells the service what the page shows now: the open conversation, or nothing while hidden or disposed. */
    protected push(): void {
        const shown = !this.disposed && this.visible ? this.installedState?.transcriptOpenSummaryId : undefined;
        const previous = this.shownId;
        this.shownId = shown;
        if (previous !== undefined && previous !== shown) {
            this.onDidStopShowing?.(previous);
        }
        // The service re-checks the watch on every call (its own refreshWatch), so a handoff change needs no second call.
        this.service()?.setWatchedConversation(shown);
    }
}
