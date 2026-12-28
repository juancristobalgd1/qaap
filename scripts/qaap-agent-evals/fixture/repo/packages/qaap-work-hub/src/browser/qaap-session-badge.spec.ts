// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapSessionBadge } from './qaap-session-badge';

describe('QaapSessionBadge', () => {

    it('renders a span with its status text', () => {
        const node = new QaapSessionBadge().create('pro');
        expect(node.tagName).to.equal('SPAN');
        expect(node.className).to.equal('qaap-session-badge');
        expect(node.title).to.equal('Pro');
        expect(node.textContent?.toLowerCase()).to.equal('live');
    });
});
