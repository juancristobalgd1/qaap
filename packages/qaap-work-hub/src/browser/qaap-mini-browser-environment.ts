// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { MiniBrowserEnvironment } from '@theia/mini-browser/lib/browser/environment/mini-browser-environment';

/**
 * Keeps `FrontendApplication.startContributions()` from blocking on the
 * `THEIA_MINI_BROWSER_HOST_PATTERN` backend RPC. On startup that single call queues behind ~170
 * logger `child()`/`getLogLevel()` RPCs on `/socket.io/`, stalling shell attachment by 0.3–3.5 s
 * depending on network latency and backend load.
 *
 * The base `@postConstruct` still starts `_hostPatternPromise` eagerly so the pattern resolves in
 * the background; `QaapStaticFileLocationMapper` and `MiniBrowserFrontendSecurityWarnings` await
 * `hostPatternPromise` before reading the pattern.
 */
@injectable()
export class QaapMiniBrowserEnvironment extends MiniBrowserEnvironment {

    override onStart(): Promise<void> {
        // Already started in `@postConstruct`; observe rejections so a dropped startup socket
        // never surfaces as an unhandled rejection while boot continues.
        this._hostPatternPromise.catch(() => undefined);
        return Promise.resolve();
    }
}
