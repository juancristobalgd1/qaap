// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapNativeBrowserFrontendContribution } from './qaap-native-browser-frontend-contribution';

describe('QaapNativeBrowserFrontendContribution', () => {

    const isRemoteServerWindow = (search: string): boolean =>
        (new QaapNativeBrowserFrontendContribution() as unknown as { isRemoteServerWindow(search: string): boolean }).isRemoteServerWindow(search);

    it('registers no native browser bridge in the window of an SSH server (Electron main refuses it that service): previews use the iframe', () => {
        expect(isRemoteServerWindow('?port=49613&localPort=3000')).to.equal(true);
        expect(isRemoteServerWindow('?localPort=3000&qaapRemoteToken=x')).to.equal(true);
    });

    it('keeps it in the desktop\'s own window, whose address has no localPort', () => {
        expect(isRemoteServerWindow('')).to.equal(false);
        expect(isRemoteServerWindow('?port=3000')).to.equal(false);
        expect(isRemoteServerWindow('?port=3000&workspace=/x')).to.equal(false);
    });
});
