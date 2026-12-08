// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import {
    QAAP_HANDOFF_APPROVE_PATH,
    QAAP_HANDOFF_CONFIRM_PATH,
    QAAP_HANDOFF_DENY_PATH,
    QAAP_HANDOFF_PAGE_DEVICES_PATH,
    QAAP_HANDOFF_PAGE_PATH,
    QAAP_HANDOFF_PAGE_REVOKE_ALL_PATH,
    type QaapHandoffDeviceSummary,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';

export interface QaapHandoffLinkPageNotice {
    readonly text: string;
    readonly tone: 'ok' | 'warn';
}

/** What the link page shows. Every string that came from a request or the store is HTML-escaped on render. */
export type QaapHandoffLinkPageView =
    | {
        readonly kind: 'enter-code';
        readonly login: string;
        /** The link carried a code (`?code=`): only a hint to type the code shown in the app; never prefilled. */
        readonly codeHinted?: boolean;
        readonly error?: string;
        readonly notice?: QaapHandoffLinkPageNotice;
        readonly devices: readonly QaapHandoffDeviceSummary[];
        readonly now: number;
    }
    | {
        readonly kind: 'confirm';
        readonly login: string;
        readonly code: string;
        readonly deviceName: string;
        readonly startedAt: number;
        readonly now: number;
        /** Address that started the flow, and the one approving it. A mismatch gets a prominent warning. */
        readonly startedFrom?: string;
        readonly approverAddress?: string;
    }
    | { readonly kind: 'result'; readonly title: string; readonly detail: string; readonly tone: 'ok' | 'warn' };

/**
 * Server-rendered page of the desktop link flow (`GET /qaap/handoff/link`). No script at all: plain forms, so the
 * Content-Security-Policy can forbid scripts outright. Styled like the other server-rendered pages (system colors,
 * light and dark), not localized server-side, like them.
 *
 * Against device-code phishing the code is never taken from the link: the user types the code shown in their app, and
 * the confirmation step shows how long ago the flow started and from which address.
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
main { box-sizing: border-box; width: 100%; max-width: 480px; padding: 24px 16px; }
h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
h2 { margin: 28px 0 8px; font-size: 16px; font-weight: 600; }
p { margin: 0 0 12px; }
.muted { opacity: 0.75; }
.code { font: 600 24px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.08em; margin: 12px 0; }
.device { font-weight: 600; overflow-wrap: anywhere; }
.warn { padding: 12px; border-radius: 8px; border: 1px solid color-mix(in srgb, CanvasText 30%, transparent); background: color-mix(in srgb, Mark 25%, Canvas); }
.alarm { padding: 12px; border-radius: 8px; border: 2px solid color-mix(in srgb, red 70%, CanvasText); background: color-mix(in srgb, red 12%, Canvas); }
.error { color: color-mix(in srgb, red 70%, CanvasText); }
.ok { color: color-mix(in srgb, green 70%, CanvasText); }
dl { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; margin: 0 0 12px; }
dt { opacity: 0.75; }
dd { margin: 0; overflow-wrap: anywhere; }
form { margin: 0; }
label { display: block; margin: 12px 0 4px; font-weight: 600; }
input[type=text] { box-sizing: border-box; width: 100%; padding: 10px 12px; font: 600 18px ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.08em; text-transform: uppercase; border-radius: 8px; border: 1px solid color-mix(in srgb, CanvasText 35%, transparent); background: Field; color: FieldText; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
button { min-height: 40px; padding: 8px 16px; border-radius: 8px; font: inherit; font-weight: 600; cursor: pointer; border: 1px solid color-mix(in srgb, CanvasText 35%, transparent); background: ButtonFace; color: ButtonText; }
button.primary { background: AccentColor; color: AccentColorText; border-color: AccentColor; }
ul.devices { list-style: none; margin: 0; padding: 0; border: 1px solid color-mix(in srgb, CanvasText 20%, transparent); border-radius: 8px; }
ul.devices li { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; }
ul.devices li + li { border-top: 1px solid color-mix(in srgb, CanvasText 20%, transparent); }
ul.devices button { min-height: 32px; padding: 4px 12px; }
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
<p class="muted">Signed in as @${this.escape(view.login)}.</p>
${view.notice ? `<p class="${view.notice.tone}" role="status">${this.escape(view.notice.text)}</p>` : ''}
${view.codeHinted ? '<p class="warn" role="note">Enter the code shown in your Qaap app. Do not use a code someone sent you.</p>' : '<p>Enter the code shown in the Qaap desktop app.</p>'}
${view.error ? `<p class="error" role="alert">${this.escape(view.error)}</p>` : ''}
<form method="post" action="${QAAP_HANDOFF_CONFIRM_PATH}">
<label for="code">Code</label>
<input type="text" id="code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="9" placeholder="XXXX-XXXX" required autofocus>
<div class="actions"><button class="primary" type="submit">Continue</button></div>
</form>
${this.renderDevices(view.devices, view.now)}`;
            case 'confirm': {
                const mismatch = !!view.startedFrom && !!view.approverAddress && view.startedFrom !== view.approverAddress;
                return `<h1>Link this computer?</h1>
<p>A Qaap desktop app named <span class="device">${this.escape(view.deviceName)}</span> wants to link to your Qaaq account <strong>@${this.escape(view.login)}</strong>.</p>
<p class="code" aria-label="Code">${this.escape(view.code)}</p>
<dl>
<dt>Started</dt><dd>${this.escape(this.ago(view.startedAt, view.now))}</dd>
<dt>From address</dt><dd>${this.escape(view.startedFrom ?? 'unknown')}</dd>
<dt>This browser</dt><dd>${this.escape(view.approverAddress ?? 'unknown')}</dd>
</dl>
${mismatch ? '<p class="alarm" role="alert"><strong>This request was started from a different network address than this browser.</strong> If you did not just click "Link" in your own Qaap app, deny it.</p>' : ''}
<p class="warn" role="note"><strong>Only approve if you started this on your own computer</strong> and the code above matches the one shown in the app. Someone who sent you a link or a code could otherwise act on your behalf.</p>
<p class="muted">A linked app can only use the desktop handoff features. You can unlink it any time from the app or from this page.</p>
<div class="actions">
<form method="post" action="${QAAP_HANDOFF_APPROVE_PATH}"><input type="hidden" name="code" value="${this.escape(view.code)}"><button class="primary" type="submit">Approve</button></form>
<form method="post" action="${QAAP_HANDOFF_DENY_PATH}"><input type="hidden" name="code" value="${this.escape(view.code)}"><button type="submit">Deny</button></form>
</div>`;
            }
            case 'result':
            default:
                return `<h1 class="${view.tone}">${this.escape(view.title)}</h1>
<p>${this.escape(view.detail)}</p>
<p><a href="${QAAP_HANDOFF_PAGE_PATH}">Linked devices</a></p>`;
        }
    }

    protected renderDevices(devices: readonly QaapHandoffDeviceSummary[], now: number): string {
        if (!devices.length) {
            return '<h2>Linked devices</h2>\n<p class="muted">No desktop app is linked to this account.</p>';
        }
        const rows = devices.map(device => `<li><span><span class="device">${this.escape(device.deviceName)}</span><br>`
            + `<span class="muted">Linked ${this.escape(this.ago(device.createdAt, now))} · `
            + `${device.lastUsedAt ? `last used ${this.escape(this.ago(device.lastUsedAt, now))}` : 'never used'}</span></span>`
            + `<form method="post" action="${QAAP_HANDOFF_PAGE_DEVICES_PATH}/${encodeURIComponent(device.id)}/revoke"><button type="submit">Revoke</button></form></li>`).join('\n');
        return `<h2>Linked devices</h2>
<ul class="devices">
${rows}
</ul>
<form method="post" action="${QAAP_HANDOFF_PAGE_REVOKE_ALL_PATH}"><div class="actions"><button type="submit">Unlink all devices</button></div></form>`;
    }

    /** "just now", "4 minutes ago", "3 days ago". */
    protected ago(at: number, now: number): string {
        const seconds = Math.max(0, Math.round((now - at) / 1000));
        if (seconds < 45) {
            return 'just now';
        }
        const units: ReadonlyArray<readonly [number, string]> = [[86_400, 'day'], [3600, 'hour'], [60, 'minute']];
        for (const [size, name] of units) {
            if (seconds >= size) {
                const count = Math.round(seconds / size);
                return `${count} ${name}${count === 1 ? '' : 's'} ago`;
            }
        }
        return '1 minute ago';
    }

    protected escape(value: string): string {
        return value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
    }
}
