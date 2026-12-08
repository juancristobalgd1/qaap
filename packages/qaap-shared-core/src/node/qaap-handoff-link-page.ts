// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import {
    QAAP_HANDOFF_APPROVE_PATH,
    QAAP_HANDOFF_DENY_PATH,
    QAAP_HANDOFF_PAGE_PATH,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';

/** What the link page shows. Every string that came from a request or the store is HTML-escaped on render. */
export type QaapHandoffLinkPageView =
    | { readonly kind: 'enter-code'; readonly login: string; readonly code?: string; readonly error?: string }
    | { readonly kind: 'confirm'; readonly login: string; readonly code: string; readonly deviceName: string }
    | { readonly kind: 'result'; readonly title: string; readonly detail: string; readonly tone: 'ok' | 'warn' };

/**
 * Server-rendered page of the desktop link flow (`GET /qaap/handoff/link`). No script at all: plain forms, so the
 * Content-Security-Policy can forbid scripts outright. Styled like the other server-rendered pages (system colors,
 * light and dark), not localized server-side, like them.
 */
@injectable()
export class QaapHandoffLinkPage {

    /** `script-src 'none'`; forms may only post back here; never framed. */
    readonly contentSecurityPolicy = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

    render(view: QaapHandoffLinkPageView): string {
        return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>Link Qaap desktop</title>
<style>
:root { color-scheme: light dark; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 15px/1.5 system-ui, sans-serif; background: Canvas; color: CanvasText; }
main { box-sizing: border-box; width: 100%; max-width: 440px; padding: 24px 16px; }
h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
p { margin: 0 0 12px; }
.muted { opacity: 0.75; }
.code { font: 600 24px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.08em; margin: 12px 0; }
.device { font-weight: 600; overflow-wrap: anywhere; }
.warn { padding: 12px; border-radius: 8px; border: 1px solid color-mix(in srgb, CanvasText 30%, transparent); background: color-mix(in srgb, Mark 25%, Canvas); }
.error { color: color-mix(in srgb, red 70%, CanvasText); }
.ok { color: color-mix(in srgb, green 70%, CanvasText); }
form { margin: 0; }
label { display: block; margin: 12px 0 4px; font-weight: 600; }
input { box-sizing: border-box; width: 100%; padding: 10px 12px; font: 600 18px ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.08em; text-transform: uppercase; border-radius: 8px; border: 1px solid color-mix(in srgb, CanvasText 35%, transparent); background: Field; color: FieldText; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
button { min-height: 40px; padding: 8px 16px; border-radius: 8px; font: inherit; font-weight: 600; cursor: pointer; border: 1px solid color-mix(in srgb, CanvasText 35%, transparent); background: ButtonFace; color: ButtonText; }
button.primary { background: AccentColor; color: AccentColorText; border-color: AccentColor; }
</style>
</head>
<body>
<main>
${this.renderBody(view)}
</main>
</body>
</html>
`;
    }

    protected renderBody(view: QaapHandoffLinkPageView): string {
        switch (view.kind) {
            case 'enter-code':
                return `<h1>Link Qaap desktop</h1>
<p class="muted">Signed in as @${this.escape(view.login)}. Enter the code shown in the Qaap desktop app.</p>
${view.error ? `<p class="error" role="alert">${this.escape(view.error)}</p>` : ''}
<form method="get" action="${QAAP_HANDOFF_PAGE_PATH}">
<label for="code">Code</label>
<input id="code" name="code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="9" placeholder="XXXX-XXXX" value="${this.escape(view.code ?? '')}" required autofocus>
<div class="actions"><button class="primary" type="submit">Continue</button></div>
</form>`;
            case 'confirm':
                return `<h1>Link this computer?</h1>
<p>A Qaap desktop app named <span class="device">${this.escape(view.deviceName)}</span> wants to link to your Qaaq account <strong>@${this.escape(view.login)}</strong>.</p>
<p class="code" aria-label="Code">${this.escape(view.code)}</p>
<p class="warn" role="note"><strong>Only approve if you started this on your own computer</strong> and the code above matches the one shown in the app. Someone who sent you this link could otherwise act on your behalf.</p>
<p class="muted">A linked app can only use the desktop handoff features. You can unlink it any time from the app or from Qaaq.</p>
<div class="actions">
<form method="post" action="${QAAP_HANDOFF_APPROVE_PATH}"><input type="hidden" name="code" value="${this.escape(view.code)}"><button class="primary" type="submit">Approve</button></form>
<form method="post" action="${QAAP_HANDOFF_DENY_PATH}"><input type="hidden" name="code" value="${this.escape(view.code)}"><button type="submit">Deny</button></form>
</div>`;
            case 'result':
            default:
                return `<h1 class="${view.tone}">${this.escape(view.title)}</h1>
<p>${this.escape(view.detail)}</p>`;
        }
    }

    protected escape(value: string): string {
        return value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
    }
}
