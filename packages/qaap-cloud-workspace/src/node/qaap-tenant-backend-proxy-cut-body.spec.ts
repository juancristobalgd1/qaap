// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { Response } from '@theia/core/shared/express';
import { QaapTenantBackendProxyContribution } from './qaap-tenant-backend-proxy';

class CutBodyProxy extends QaapTenantBackendProxyContribution {
    fail(res: Response): void {
        this.writeProxyError(res, new Error('socket hang up'));
    }
}

describe('qaap tenant backend proxy: a failure after the response started', () => {
    it('cuts the response instead of completing it, so a truncated body is never cached', () => {
        const calls: string[] = [];
        new CutBodyProxy().fail({
            headersSent: true,
            writableEnded: false,
            end: () => calls.push('end'),
            destroy: () => calls.push('destroy'),
        } as unknown as Response);
        expect(calls).to.deep.equal(['destroy']);
    });
});
