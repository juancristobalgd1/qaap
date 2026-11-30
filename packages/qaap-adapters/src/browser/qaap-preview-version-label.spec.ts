// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// The label module touches the DOM only when it renders, so jsdom is enabled per suite.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { renderQaapPreviewVersionLabel } from './qaap-preview-version-label';

disableImportJSDOM();

describe('renderQaapPreviewVersionLabel', () => {
    let disableJSDOM: (() => void) | undefined;
    const REVISION = '0123456789abcdef0123456789abcdef01234567';

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    const label = (): HTMLElement => document.createElement('span');

    it('is hidden when there is no version', () => {
        const target = label();
        renderQaapPreviewVersionLabel(target, undefined);
        expect(target.hidden).to.equal(true);
        expect(target.textContent).to.equal('');
    });

    it('shows only the branch when the preview is up to date', () => {
        const target = label();
        renderQaapPreviewVersionLabel(target, { branch: 'master', revision: REVISION, defaultBranch: 'master', behindBy: 0 });
        expect(target.hidden).to.equal(false);
        expect(target.textContent).to.equal('master');
        expect(target.querySelector('.theia-mod-behind')).to.equal(null);
        expect(target.title).to.contain(REVISION);
    });

    it('shows how many commits behind the default branch, with the count coloured', () => {
        const target = label();
        renderQaapPreviewVersionLabel(target, { branch: 'old', revision: REVISION, defaultBranch: 'master', behindBy: 3 });
        expect(target.textContent).to.equal('old · 3 behind master');
        const count = target.querySelector('.theia-mod-behind');
        expect(count?.textContent).to.equal('3');
        expect(target.title).to.contain(REVISION);
    });

    it('uses the short revision when detached', () => {
        const target = label();
        renderQaapPreviewVersionLabel(target, { revision: REVISION, defaultBranch: 'main', behindBy: 0 });
        expect(target.textContent).to.equal(REVISION.slice(0, 7));
    });

    it('shows only the branch when the default branch is unknown', () => {
        const target = label();
        renderQaapPreviewVersionLabel(target, { branch: 'feature/x', revision: REVISION });
        expect(target.textContent).to.equal('feature/x');
        expect(target.querySelector('.theia-mod-behind')).to.equal(null);
    });

    it('replaces the previous label on a later render', () => {
        const target = label();
        renderQaapPreviewVersionLabel(target, { branch: 'old', revision: REVISION, defaultBranch: 'master', behindBy: 2 });
        renderQaapPreviewVersionLabel(target, undefined);
        expect(target.hidden).to.equal(true);
        expect(target.querySelector('.theia-mod-behind')).to.equal(null);
        expect(target.textContent).to.equal('');
    });
});
