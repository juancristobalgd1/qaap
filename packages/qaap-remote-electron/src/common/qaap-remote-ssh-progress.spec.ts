// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { qaapSshProgressStepFromMessage, qaapSshUploadStep } from './qaap-remote-ssh-progress';

describe('qaap remote ssh progress', () => {

    it('maps every status message of Theia\'s remote setup to its stage', () => {
        expect(qaapSshProgressStepFromMessage('Connecting to remote system...')).to.equal('connecting');
        expect(qaapSshProgressStepFromMessage('Identifying remote system...')).to.equal('identifying');
        expect(qaapSshProgressStepFromMessage('Downloading and installing Node.js on remote...')).to.equal('node');
        expect(qaapSshProgressStepFromMessage('Installing application on remote...')).to.equal('packaging');
        expect(qaapSshProgressStepFromMessage('Starting application on remote...')).to.equal('starting');
    });

    it('ignores surrounding whitespace and leaves a message it does not know without a stage', () => {
        expect(qaapSshProgressStepFromMessage('  Identifying remote system...\n')).to.equal('identifying');
        expect(qaapSshProgressStepFromMessage('Something a newer Theia says')).to.equal(undefined);
        expect(qaapSshProgressStepFromMessage('')).to.equal(undefined);
    });

    it('tells the application archive from Node.js by the remote file name', () => {
        expect(qaapSshUploadStep('/home/me/.qaap-1.0-abc-remote/qaap-1.0-abc-remote.tar')).to.equal('uploading');
        expect(qaapSshUploadStep('C:\\Users\\me\\.qaap-remote\\qaap-remote.tar')).to.equal('uploading');
        expect(qaapSshUploadStep('/home/me/.qaap/node-v22.1.0-linux-x64.tar.xz')).to.equal('node');
        expect(qaapSshUploadStep('/home/me/.qaap/node-v22.1.0-darwin-arm64.tar.gz')).to.equal('node');
        expect(qaapSshUploadStep('C:\\Users\\me\\.qaap\\node-v22.1.0-win-x64.zip')).to.equal('node');
    });
});
