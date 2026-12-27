// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Characters per second all terminals together may print before the chatty ones are paused. */
export const QAAP_TERMINAL_MAX_CHARS_PER_SECOND = 8 * 1000 * 1000;
export const QAAP_TERMINAL_FLOW_WINDOW_MS = 100;
/** A terminal that printed less than this in the current window is never paused, so typing stays responsive. */
export const QAAP_TERMINAL_FLOW_FREE_CHARS = 64 * 1024;

/** The part of a node-pty terminal that stops and restarts reading its output. */
export interface QaapPausablePty {
    pause(): void;
    resume(): void;
}

export interface QaapTerminalFlow {
    windowId: number;
    chars: number;
    paused: boolean;
}

/**
 * Bounds how fast terminals are drained. Theia's terminal relay (`BufferingStream`) sends at most 256 KB every 16 ms and
 * keeps the rest in one ever-growing string, so a process that prints faster than that for long takes the backend's
 * memory with it. Pausing the PTY makes the process block on its next write, as it would on a slow local terminal.
 */
export class QaapTerminalFlowControl {

    protected windowId = 0;
    protected windowStart = 0;
    protected windowChars = 0;

    constructor(
        protected readonly charsPerWindow = QAAP_TERMINAL_MAX_CHARS_PER_SECOND * QAAP_TERMINAL_FLOW_WINDOW_MS / 1000,
        protected readonly now: () => number = Date.now,
        protected readonly schedule: (resume: () => void, delayMs: number) => void = (resume, delayMs) => { setTimeout(resume, delayMs); },
    ) { }

    /** Accounts `length` characters of output, pausing `pty` until the window ends when the budget is spent. */
    record(flow: QaapTerminalFlow, pty: QaapPausablePty | undefined, length: number): void {
        const time = this.now();
        if (time - this.windowStart >= QAAP_TERMINAL_FLOW_WINDOW_MS || time < this.windowStart) {
            this.windowId++;
            this.windowStart = time;
            this.windowChars = 0;
        }
        if (flow.windowId !== this.windowId) {
            flow.windowId = this.windowId;
            flow.chars = 0;
        }
        flow.chars += length;
        this.windowChars += length;
        if (flow.paused || !pty || this.windowChars <= this.charsPerWindow || flow.chars <= QAAP_TERMINAL_FLOW_FREE_CHARS) {
            return;
        }
        flow.paused = true;
        pty.pause();
        this.schedule(() => {
            flow.paused = false;
            try {
                pty.resume();
            } catch {
                // The terminal was closed while paused.
            }
        }, this.windowStart + QAAP_TERMINAL_FLOW_WINDOW_MS - time);
    }
}
