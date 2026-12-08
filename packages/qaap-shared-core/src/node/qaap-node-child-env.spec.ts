// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { qaapNodeChildEnv } from './qaap-node-child-env';

describe('qaapNodeChildEnv', () => {
    it('runs a process.execPath child as Node inside Electron (no second app instance, no extra window)', () => {
        const env = qaapNodeChildEnv({ PATH: '/usr/bin' }, { electron: '41.0.0', node: '24.0.0' } as unknown as NodeJS.ProcessVersions);
        expect(env).to.deep.equal({ PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' });
    });

    it('leaves the env untouched under plain Node', () => {
        const base = { PATH: '/usr/bin' };
        expect(qaapNodeChildEnv(base, { node: '24.0.0' } as unknown as NodeJS.ProcessVersions)).to.equal(base);
    });
});
