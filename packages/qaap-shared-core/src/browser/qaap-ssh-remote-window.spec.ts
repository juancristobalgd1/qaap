// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableJSDOM = enableJSDOM();

import { expect } from 'chai';
import { isQaapSshRemoteWindow } from './qaap-ssh-remote-window';

disableJSDOM();

describe('isQaapSshRemoteWindow', () => {

    it('is true when the URL carries localPort', () => {
        expect(isQaapSshRemoteWindow('?port=51234&localPort=3000')).to.equal(true);
        expect(isQaapSshRemoteWindow('?localPort=3000')).to.equal(true);
    });

    it('is false for the local desktop window and the browser app', () => {
        expect(isQaapSshRemoteWindow('?port=3000')).to.equal(false);
        expect(isQaapSshRemoteWindow('')).to.equal(false);
        expect(isQaapSshRemoteWindow('?port=3000&local=1')).to.equal(false);
    });

    it('reads the current location when no search is given', () => {
        const restore = enableJSDOM();
        try {
            expect(isQaapSshRemoteWindow()).to.equal(false);
            window.history.replaceState({}, '', '/?port=1&localPort=2');
            expect(isQaapSshRemoteWindow()).to.equal(true);
        } finally {
            restore();
        }
    });
});
