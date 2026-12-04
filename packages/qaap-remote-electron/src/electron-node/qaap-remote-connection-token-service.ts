// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { QaapRemoteConnectionTokenService } from '../common/qaap-remote-connection-token-protocol';
import { QaapRemoteConnectionTokens } from './qaap-remote-connection-credentials';

/**
 * Hands the token of an SSH connection to the desktop window that opened it, so that window can add it to the URL of the
 * window it opens for that connection. Only a desktop window reaches this service: the allowed list of an SSH window does
 * not include its path.
 */
@injectable()
export class QaapRemoteConnectionTokenServiceImpl implements QaapRemoteConnectionTokenService {

    @inject(QaapRemoteConnectionTokens)
    protected readonly tokens: QaapRemoteConnectionTokens;

    async getToken(localPort: string): Promise<string | undefined> {
        const port = Number(localPort);
        return Number.isInteger(port) ? this.tokens.get(port)?.token : undefined;
    }
}
