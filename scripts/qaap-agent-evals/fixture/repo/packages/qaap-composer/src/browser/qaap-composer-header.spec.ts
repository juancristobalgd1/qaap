// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { getPlanLabel } from '@theia/qaap-shared-core/lib/common/qaap-text-utils';
import { composerHeader } from './qaap-composer-header';

describe('composerHeader', () => {

    it('joins the title and the plan', () => {
        expect(composerHeader('Fix login', 'team')).to.equal(`Fix login · ${getPlanLabel('team')}`);
    });
});
