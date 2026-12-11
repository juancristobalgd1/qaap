// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as os from 'os';
import * as path from 'path';
import { isQaapPluginsEnabled, resolveQaapPluginCacheDirectory, resolveQaapPluginDatabasePath } from './qaap-plugin-storage';

describe('qaap-plugin-storage', () => {

    it('is off unless the flag is 1 or true', () => {
        expect(isQaapPluginsEnabled({})).to.equal(false);
        expect(isQaapPluginsEnabled({ QAAP_PLUGINS: '0' })).to.equal(false);
        expect(isQaapPluginsEnabled({ QAAP_PLUGINS: 'yes' })).to.equal(false);
        expect(isQaapPluginsEnabled({ QAAP_PLUGINS: '1' })).to.equal(true);
        expect(isQaapPluginsEnabled({ QAAP_PLUGINS: ' TRUE ' })).to.equal(true);
    });

    it('defaults the database under ~/.qaap and honours the override', () => {
        expect(resolveQaapPluginDatabasePath({})).to.equal(path.join(os.homedir(), '.qaap', 'plugins.sqlite'));
        expect(resolveQaapPluginDatabasePath({ QAAP_PLUGINS_DB_PATH: '/tmp/x.sqlite' })).to.equal('/tmp/x.sqlite');
    });

    it('pins the cache directory by commit and keeps it under the owner root', () => {
        const dir = resolveQaapPluginCacheDirectory('Alice', 'mkt', 'demo', '0123456789abcdef0123456789abcdef01234567');
        expect(dir.endsWith(path.join('cache', 'mkt', 'demo', '0123456789ab'))).to.equal(true);
        expect(dir).to.contain(`${path.sep}plugins${path.sep}cache${path.sep}`);
    });
});
