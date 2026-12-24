// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapDesktopGithubSignOutStore } from './qaap-desktop-github-sign-out-store';

describe('QaapDesktopGithubSignOutStore', () => {

    let root: string;
    let saved: string | undefined;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-sign-out-'));
        saved = process.env.QAAP_AUTH_STORE_PATH;
        process.env.QAAP_AUTH_STORE_PATH = path.join(root, 'sessions.json');
    });

    afterEach(() => {
        if (saved === undefined) {
            delete process.env.QAAP_AUTH_STORE_PATH;
        } else {
            process.env.QAAP_AUTH_STORE_PATH = saved;
        }
    });

    it('remembers a sign-out after a restart, and forgets it with the next sign-in', () => {
        const stores: QaapDesktopGithubSignOutStore[] = [];
        const open = (): QaapDesktopGithubSignOutStore => {
            const store = new QaapDesktopGithubSignOutStore();
            stores.push(store);
            return store;
        };
        try {
            expect(open().isSignedOut()).to.equal(false);
            open().setSignedOut(true);
            expect(open().isSignedOut()).to.equal(true);
            open().setSignedOut(false);
            expect(open().isSignedOut()).to.equal(false);
        } finally {
            stores.forEach(store => (store as unknown as { sqliteStore?: { close?(): void } }).sqliteStore?.close?.());
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
