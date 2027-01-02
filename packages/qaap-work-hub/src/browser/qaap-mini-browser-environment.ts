// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { MiniBrowserEnvironment } from '@theia/mini-browser/lib/browser/environment/mini-browser-environment';
import { FileLocationMapper } from '@theia/mini-browser/lib/browser/location-mapper-service';

/**
 * Keeps `FrontendApplication.startContributions()` from blocking on the
 * `THEIA_MINI_BROWSER_HOST_PATTERN` backend RPC. On startup that single call queues behind ~170
 * logger `child()`/`getLogLevel()` RPCs on `/socket.io/`, stalling shell attachment by 0.3–3.5 s
 * depending on network latency and backend load.
 *
 * The base `@postConstruct` still starts `_hostPatternPromise` eagerly so the pattern resolves in
 * the background; consumers that resolve `file://` URLs wait on `hostPatternPromise` through
 * {@link QaapFileLocationMapper}.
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

/**
 * Higher-priority `file://` mapper that awaits {@link MiniBrowserEnvironment.hostPatternPromise}
 * before reading the endpoint, so callers invoked before the background env lookup finishes never
 * throw `MiniBrowserEnvironment is not finished initializing`.
 */
@injectable()
export class QaapFileLocationMapper extends FileLocationMapper {

    override canHandle(location: string): number {
        return location.startsWith('file://') ? 2 : 0;
    }

    override async map(location: string): Promise<string> {
        await this.miniBrowserEnvironment.hostPatternPromise;
        return super.map(location);
    }
}
