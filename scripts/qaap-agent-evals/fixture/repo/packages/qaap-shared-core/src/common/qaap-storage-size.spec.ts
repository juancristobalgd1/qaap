// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { formatStorageSize } from './qaap-storage-size';

describe('formatStorageSize', () => {

    it('keeps small sizes in bytes', () => {
        expect(formatStorageSize(512)).to.equal('512 B');
        expect(formatStorageSize(1000)).to.equal('1000 B');
    });

    it('uses binary units', () => {
        expect(formatStorageSize(1024)).to.equal('1 KiB');
        expect(formatStorageSize(512000)).to.equal('500 KiB');
        expect(formatStorageSize(5 * 1024 * 1024)).to.equal('5 MiB');
    });
});
