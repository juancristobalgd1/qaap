// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import childProcess = require('child_process');
import { syncBuiltinESMExports } from 'module';

/** The part of the `child_process` module the observer patches. */
export interface QaapForkableModule {
    fork: typeof childProcess.fork;
}

/**
 * Observes the one `fork` of the backend main that upstream makes inside the start-up, and hands its child over without
 * changing what upstream gets back.
 *
 * The Electron main process is an ES module bundle (`lib/backend/electron-main.js`), and an `import { fork } from
 * 'child_process'` in such a module keeps the value it had when the module was linked. Assigning `fork` on the CommonJS
 * module object is not seen there until `syncBuiltinESMExports()` copies the object's properties to the ES bindings. So
 * the patch is synced on the way in and on the way out. Without the sync upstream forks the backend unobserved: the
 * handoff bridge never attaches, the backend's first IPC message (its `status` question) reaches upstream's port
 * listener, and the app ends with `localhost:undefined`.
 */
export class QaapBackendForkObserver {

    constructor(
        protected readonly forkable: QaapForkableModule = childProcess,
        protected readonly syncBindings: () => void = syncBuiltinESMExports
    ) { }

    /**
     * Runs `start` with the observer installed. The child of the first `fork` whose entry is `backendMain` goes to
     * `onBackend` synchronously, before upstream registers its own listeners on it, and the original `fork` is restored
     * right then. Any other `fork` is passed through. The original is restored when `start` settles, too.
     */
    async observe<T>(backendMain: string, onBackend: (child: childProcess.ChildProcess) => void, start: () => Promise<T>): Promise<T> {
        const originalFork = this.forkable.fork;
        const observingFork = ((...args: Parameters<typeof childProcess.fork>): childProcess.ChildProcess => {
            const child = (originalFork as (...forkArgs: unknown[]) => childProcess.ChildProcess).apply(this.forkable, args);
            if (args[0] === backendMain) {
                this.forkable.fork = originalFork;
                this.syncBindings();
                onBackend(child);
            }
            return child;
        }) as typeof childProcess.fork;
        this.forkable.fork = observingFork;
        this.syncBindings();
        try {
            return await start();
        } finally {
            if (this.forkable.fork === observingFork) {
                this.forkable.fork = originalFork;
                this.syncBindings();
            }
        }
    }
}
