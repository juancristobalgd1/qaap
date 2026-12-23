// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { createQaapDesktopPlanBlock } from './qaap-desktop-plan-block';

describe('qaap-desktop-plan-block', () => {

    useSuiteJSDOM();

    it('says the desktop app is free and links to the cloud plans, with nothing to buy here', () => {
        const node = createQaapDesktopPlanBlock();
        expect(Array.from(node.querySelectorAll('h4')).map(title => title.textContent)).to.deep.equal(['Desktop app', 'Qaaq in the cloud']);
        expect(node.textContent).to.contain('Free').and.contain('Needs a plan').and.not.contain('Starter');
        const link = node.querySelector('a')!;
        expect([link.href, link.target, link.rel]).to.deep.equal(['https://qaaq.dev/', '_blank', 'noopener noreferrer']);
        expect(node.querySelector('button')).to.equal(null);
    });
});
