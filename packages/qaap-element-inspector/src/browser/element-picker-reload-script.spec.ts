// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { ELEMENT_RELOAD_AFTER_EDIT_SKIPPED_TYPE, ELEMENT_RELOAD_AFTER_EDIT_TYPE } from './element-inspector-types';
import { buildElementBridgeScript } from './element-picker-script';

const PARENT_ORIGIN = 'http://localhost:3000';
const CHANNEL_ID = 'channel-reload';

interface FakePreviewPage {
    readonly reloads: () => number;
    readonly posted: unknown[];
    post(data: unknown, origin?: string, fromParent?: boolean): void;
}

/**
 * Runs the resident bridge against a fake page window: the page's `location` cannot be stubbed in
 * jsdom, so the script gets its own `window` (with `parent`, `location`, listeners) and `document`.
 */
function loadBridge(doc: Document, globals: Record<string, unknown> = {}): FakePreviewPage {
    let reloadCount = 0;
    const listeners: ((event: MessageEvent) => void)[] = [];
    const posted: unknown[] = [];
    const parent = { postMessage: (message: unknown) => { posted.push(message); } };
    const fakeWindow: Record<string, unknown> = {
        ...globals,
        parent,
        location: { href: 'http://abc.localhost:3000/', reload: () => { reloadCount++; } },
        addEventListener: (type: string, listener: (event: MessageEvent) => void) => {
            if (type === 'message') {
                listeners.push(listener);
            }
        },
        removeEventListener: () => undefined,
    };
    const script = buildElementBridgeScript({ channelId: CHANNEL_ID, parentOrigin: PARENT_ORIGIN });
    new Function('window', 'document', script)(fakeWindow, doc);
    return {
        reloads: () => reloadCount,
        posted,
        post: (data, origin = PARENT_ORIGIN, fromParent = true) => {
            const event = { data, origin, source: fromParent ? parent : {} } as unknown as MessageEvent;
            listeners.forEach(listener => listener(event));
        },
    };
}

describe('element bridge: reload after an agent edit', () => {
    let disableJSDOM: () => void;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM();
    });

    const reloadMessage = { type: ELEMENT_RELOAD_AFTER_EDIT_TYPE, channelId: CHANNEL_ID };

    it('reloads a static page when Qaap asks', () => {
        const page = document.implementation.createHTMLDocument('static');
        const script = page.createElement('script');
        script.setAttribute('src', './app.js?v=4');
        page.head.append(script);
        const bridge = loadBridge(page);
        bridge.post(reloadMessage);
        expect(bridge.reloads()).to.equal(1);
    });

    it('leaves a page with a dev server client (HMR) alone', () => {
        const vite = document.implementation.createHTMLDocument('vite');
        const script = vite.createElement('script');
        script.setAttribute('src', '/@vite/client');
        vite.head.append(script);
        const viteBridge = loadBridge(vite);
        viteBridge.post(reloadMessage);
        expect(viteBridge.reloads()).to.equal(0);
        // Qaap learns the page is current, so the "new version" dot goes away.
        expect(viteBridge.posted).to.deep.include({ type: ELEMENT_RELOAD_AFTER_EDIT_SKIPPED_TYPE, channelId: CHANNEL_ID });

        const next = loadBridge(document.implementation.createHTMLDocument('next'), { __NEXT_HMR_CB: () => undefined });
        next.post(reloadMessage);
        expect(next.reloads()).to.equal(0);
    });

    it('ignores the request from another origin, another frame or another channel', () => {
        const bridge = loadBridge(document.implementation.createHTMLDocument('static'));
        bridge.post(reloadMessage, 'https://evil.example');
        bridge.post(reloadMessage, PARENT_ORIGIN, false);
        bridge.post({ ...reloadMessage, channelId: 'other' });
        expect(bridge.reloads()).to.equal(0);
    });
});
