// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';

/** How many times the reconnecting page reloads itself before it settles on its final message. */
export const QAAP_PREVIEW_RECONNECT_MAX_ATTEMPTS = 15;
/** Delay between two reloads of the reconnecting page, in milliseconds. */
export const QAAP_PREVIEW_RECONNECT_DELAY_MS = 2000;
/** The attempt counter restarts when the first attempt of an episode is older than this. */
export const QAAP_PREVIEW_RECONNECT_WINDOW_MS = 60_000;

/**
 * Self-refreshing page for a preview that is momentarily without a live claim: its dev server
 * crashed and Qaap is relaunching it (the claim is released and re-reserved a few seconds apart).
 * A plain-text 403 there strands the tab for good; this page reloads the same URL until the claim is
 * back. It is static and identical whether the claim is gone or belongs to someone else, so it
 * discloses nothing, and it stops after a bounded number of attempts with `finalMessage`.
 */
export function renderQaapPreviewReconnectingHtml(finalMessage: string): string {
    const script = '(function(){var m=document.getElementById(\'m\'),k=\'qaap-preview-reconnect:\'+location.pathname,'
        + 'n=0,t=Date.now();try{var s=(sessionStorage.getItem(k)||\'\').split(\':\');'
        + `if(s.length===2&&t-Number(s[1])<${QAAP_PREVIEW_RECONNECT_WINDOW_MS}){n=Number(s[0])||0;t=Number(s[1])}}catch(e){n=${QAAP_PREVIEW_RECONNECT_MAX_ATTEMPTS}}`
        + `if(n>=${QAAP_PREVIEW_RECONNECT_MAX_ATTEMPTS}){m.textContent=${embeddedJson(finalMessage)};`
        + 'try{sessionStorage.removeItem(k)}catch(e){}return}'
        + 'try{sessionStorage.setItem(k,(n+1)+\':\'+t)}catch(e){}'
        + `setTimeout(function(){location.reload()},${QAAP_PREVIEW_RECONNECT_DELAY_MS})})();`;
    const title = escapeHtml(nls.localize('theia/qaap/preview/reconnectingTitle', 'Reconnecting preview'));
    const status = escapeHtml(nls.localize('theia/qaap/preview/reconnectingStatus', 'Reconnecting preview\u2026'));
    return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
        + `<title>${title}</title>`
        + `<p id="m">${status}</p>`
        + `<script>${script}</script>`;
}

/** JSON for a value embedded in a script; `<` is escaped so a translation cannot close the script tag. */
function embeddedJson(value: string): string {
    return JSON.stringify(value).replace(/</g, '\\u003c');
}

/** Escapes text inserted into the page's HTML (titles and paragraphs). */
function escapeHtml(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Whether a request is a page load (as opposed to an asset, fetch or socket) that can show HTML. */
export function isQaapPreviewDocumentNavigation(headers: { readonly [name: string]: string | string[] | undefined }, method?: string): boolean {
    if ((method ?? 'GET').toUpperCase() !== 'GET') {
        return false;
    }
    const dest = headers['sec-fetch-dest'];
    if (dest === 'document' || dest === 'iframe') {
        return true;
    }
    const accept = headers['accept'];
    return typeof accept === 'string' && /\btext\/html\b/i.test(accept);
}
