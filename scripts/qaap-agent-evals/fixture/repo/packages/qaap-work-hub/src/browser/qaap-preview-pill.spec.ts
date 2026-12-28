// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapPreviewPill } from './qaap-preview-pill';

describe('QaapPreviewPill', () => {

    it('renders a span with its status text', () => {
        const node = new QaapPreviewPill().create('pro');
        expect(node.tagName).to.equal('SPAN');
        expect(node.className).to.equal('qaap-preview-pill');
        expect(node.title).to.equal('Pro');
        expect(node.textContent?.toLowerCase()).to.equal('preview ready');
    });
});
