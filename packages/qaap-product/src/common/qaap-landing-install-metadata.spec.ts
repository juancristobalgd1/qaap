// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as path from 'path';
import { expect } from 'chai';

const landingHtmlPath = path.resolve(__dirname, '../../resources/landing/index.html');

/**
 * The logged-out landing replaces the app shell's <head>, and iOS takes the home-screen icon from the page the user
 * installs from. Without these tags an iPhone PWA installed from the landing shows a page screenshot, not the logo.
 */
describe('landing install metadata (PWA icon on iOS)', () => {
    const html = fs.readFileSync(landingHtmlPath, 'utf8');
    const head = html.slice(0, html.indexOf('</head>'));

    it('links the web app manifest', () => {
        expect(head).to.contain('<link rel="manifest" href="/manifest.webmanifest">');
    });

    it('declares the Apple touch icon served from /media', () => {
        expect(head).to.contain('<link rel="apple-touch-icon" sizes="180x180" href="/media/qaap-apple-touch-icon-180.png">');
    });

    it('marks the page as a home-screen web app with the product title', () => {
        expect(head).to.contain('<meta name="apple-mobile-web-app-capable" content="yes">');
        expect(head).to.contain('<meta name="apple-mobile-web-app-title" content="Qaap">');
    });
});
