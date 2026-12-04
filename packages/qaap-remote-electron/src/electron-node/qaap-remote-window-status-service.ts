// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { RemoteStatus, RemoteStatusService } from '@theia/remote/lib/electron-common/remote-status-service';

/**
 * Theia's `/remote/status` service as ONE window of an SSH server gets it. The real service answers for any tunnel port: the window of
 * server A could ask whether server B is connected and what it is called (its host name), probe which ports are tunnels, and close server B's
 * connection. Pinned to the window's own tunnel, it answers for that connection only and reports every other port as not connected.
 */
export class QaapRemoteWindowStatusService implements RemoteStatusService {

    constructor(
        protected readonly delegate: RemoteStatusService,
        /** The tunnel port of the window's own SSH connection; `undefined` when its connection is not a live one. */
        protected readonly tunnelPort: number | undefined
    ) { }

    async getStatus(localPort: number): Promise<RemoteStatus> {
        return this.isOwn(localPort) ? this.delegate.getStatus(localPort) : { alive: false };
    }

    async connectionClosed(localPort: number): Promise<void> {
        if (this.isOwn(localPort)) {
            await this.delegate.connectionClosed(localPort);
        }
    }

    protected isOwn(localPort: unknown): boolean {
        return this.tunnelPort !== undefined && localPort === this.tunnelPort;
    }
}
