// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { isQaapMisdirectedNodeLaunch } from './qaap-desktop-second-instance';

describe('isQaapMisdirectedNodeLaunch', () => {
    const bin = '/Applications/Qaap.app/Contents/MacOS/Qaap';

    it('recognises Node helpers started with the app binary by mistake', () => {
        expect(isQaapMisdirectedNodeLaunch([bin, '-e', 'process.kill(1)'])).to.equal(true);
        expect(isQaapMisdirectedNodeLaunch([bin, '--eval', 'x'])).to.equal(true);
        expect(isQaapMisdirectedNodeLaunch([bin, '/Applications/Qaap.app/Contents/Resources/app/lib/backend/helper.js'])).to.equal(true);
        expect(isQaapMisdirectedNodeLaunch([bin, '/opt/qaap/node_modules/@theia/qaap-cloud-workspace/lib/node/qaap-task-sandbox-exec-client-main.js', '/tmp/req.json'])).to.equal(true);
    });

    it('keeps real relaunches: no arguments, a folder or a file to open, macOS process serial numbers', () => {
        expect(isQaapMisdirectedNodeLaunch([bin])).to.equal(false);
        expect(isQaapMisdirectedNodeLaunch([bin, '-psn_0_12345'])).to.equal(false);
        expect(isQaapMisdirectedNodeLaunch([bin, '/Users/me/projects/app'])).to.equal(false);
        expect(isQaapMisdirectedNodeLaunch([bin, '/Users/me/projects/app/README.md'])).to.equal(false);
        // A user's own script or a folder named like one opens a window as a real relaunch.
        expect(isQaapMisdirectedNodeLaunch([bin, '/Users/me/projects/app/server.js'])).to.equal(false);
        expect(isQaapMisdirectedNodeLaunch([bin, '/Users/me/projects/next.config.mjs'])).to.equal(false);
    });
});
