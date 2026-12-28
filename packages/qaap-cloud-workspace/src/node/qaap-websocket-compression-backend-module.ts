// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ContainerModule } from '@theia/core/shared/inversify';
import { WebsocketEndpoint } from '@theia/core/lib/node/messaging/websocket-endpoint';
import { QaapCompressedWebsocketEndpoint } from './qaap-compressed-websocket-endpoint';

/**
 * Browser app only. The desktop app talks to its backend over loopback, where compressing only costs CPU, and replaces
 * the same class with the guard for its SSH windows (`QaapWebsocketEndpoint` in `@theia/qaap-remote-electron`): in
 * `package.json` this module shares its extension entry with the package's `backendElectron` module, so Electron never loads it.
 */
export default new ContainerModule((_bind, _unbind, isBound, rebind) => {
    if (isBound(WebsocketEndpoint)) {
        rebind(WebsocketEndpoint).to(QaapCompressedWebsocketEndpoint).inSingletonScope();
    }
});
