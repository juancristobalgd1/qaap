// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************
'use strict';

/**
 * Preloaded into every qaap spec process (see SPEC_NODE_FLAGS in qaap-run-mocha.mjs).
 *
 * React finishes scheduled work in a later task. When a spec has removed jsdom by then, React 19 reads the missing
 * `window`, and the uncaught error fails whichever test happens to be running. Such work waits here until a spec
 * enables jsdom again; the process still exits if none does.
 */
const { setImmediate: nodeSetImmediate, setTimeout: nodeSetTimeout } = globalThis;
const RETRY_MS = 5;

function runWithWindow(callback) {
    if (typeof window === 'undefined') {
        nodeSetTimeout(runWithWindow, RETRY_MS, callback).unref();
    } else {
        callback();
    }
}

// The scheduler keeps the `setImmediate` it finds when it is loaded, so only the scheduler sees this one.
globalThis.setImmediate = callback => nodeSetImmediate(runWithWindow, callback);
try {
    require('scheduler');
} finally {
    globalThis.setImmediate = nodeSetImmediate;
}
