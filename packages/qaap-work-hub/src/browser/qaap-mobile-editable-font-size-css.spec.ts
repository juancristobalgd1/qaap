// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

/**
 * iOS zooms the page when a focused editable field has a font size under 16px, and the zoom stays after blur. The
 * composer and several settings fields are 13px or 15px, so the phone rule must cover every editable element on a
 * coarse pointer, not a list of class names.
 */
describe('mobile editable fields CSS (iOS zoom-on-focus)', () => {
    const baseCss = fs.readFileSync(
        path.join(__dirname, '..', '..', 'src', 'browser', 'style', 'mobile-workbench-base.css'),
        'utf8',
    );

    it('sets 16px on every editable element on coarse pointers under the iOS WebKit feature query', () => {
        const editableRule = [
            /@media \(pointer: coarse\)\s*\{\s*@supports \(-webkit-touch-callout: none\)\s*\{\s*/,
            /input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\):not\(\[type="range"\]\)[^}]*,\s*/,
            /textarea,\s*select,\s*\[contenteditable="true"\]\s*\{[^}]*font-size:\s*16px\s*!important;/,
        ].map(part => part.source).join('');
        expect(baseCss).to.match(new RegExp(editableRule, 's'));
    });
});
