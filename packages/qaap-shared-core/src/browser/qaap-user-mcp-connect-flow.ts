// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapUserMcpClient } from '../common/qaap-user-mcp-client';
import type { QaapUserMcpStatus } from '../common/qaap-user-mcp-protocol';

/** How a click on Connect ended, from the point of view of the person who clicked. */
export type QaapUserMcpConnectOutcome =
    /** The server is connected (stored credentials were enough). */
    | { readonly kind: 'connected'; readonly status: QaapUserMcpStatus }
    /** The provider's sign-in page was opened in the window that the click reserved. */
    | { readonly kind: 'opened'; readonly status: QaapUserMcpStatus; readonly expiresAt: number }
    /** The browser blocked the window: show `authorizationUrl` as a link the person taps themselves. */
    | { readonly kind: 'blocked'; readonly authorizationUrl: string; readonly status: QaapUserMcpStatus; readonly expiresAt: number }
    /** The server cannot be connected now; `status` says why. */
    | { readonly kind: 'unavailable'; readonly status: QaapUserMcpStatus };

/**
 * The Connect button's behavior.
 *
 * iOS Safari (and other browsers) only allow `window.open` inside the user's gesture. The gateway answers after a
 * network round trip, far outside it, so {@link QaapUserMcpConnectFlow.start} opens `about:blank` FIRST,
 * synchronously within the click handler, and only then asks the gateway; the sign-in URL is assigned to that
 * window's `location` when it arrives. If the browser still refuses the window, the URL is handed back so the UI
 * can offer a link.
 *
 * The URL comes from a remote server's metadata through the backend: it is only ever navigated to when it is a
 * plain `https` URL on a public-looking host name ({@link QaapUserMcpConnectFlow.safeAuthorizationUrl}), never
 * `javascript:`, `data:`, an address literal or a URL with embedded credentials.
 */
export class QaapUserMcpConnectFlow {

    constructor(
        protected readonly client: Pick<QaapUserMcpClient, 'connect'>,
        protected readonly win: Pick<Window, 'open'> = window,
    ) { }

    /**
     * Call it synchronously from the click handler (before any `await`). `prepare` runs after the window is reserved
     * and before the gateway is asked: the "Allow this host" button widens the egress allowlist there, so the same
     * click can go on to the sign-in page.
     */
    start(id: string, prepare?: () => Promise<void>): Promise<QaapUserMcpConnectOutcome> {
        const reserved = this.reserveWindow();
        return this.finish(id, reserved, prepare);
    }

    protected reserveWindow(): Window | undefined {
        let reserved: Window | undefined;
        try {
            reserved = this.win.open('about:blank', '_blank') ?? undefined;
        } catch {
            reserved = undefined;
        }
        if (reserved) {
            try {
                // The sign-in page must never reach back into the app through `window.opener` (reverse tabnabbing:
                // the page of a server we do not control could redirect this tab to a look-alike login). Per the
                // HTML spec only `null` severs the opener; any other value just shadows it with an own property.
                // eslint-disable-next-line no-null/no-null
                reserved.opener = null;
            } catch {
                // Cross-origin or sandboxed: nothing to detach.
            }
        }
        return reserved;
    }

    protected async finish(id: string, reserved: Window | undefined, prepare: (() => Promise<void>) | undefined): Promise<QaapUserMcpConnectOutcome> {
        let result;
        try {
            await prepare?.();
            result = await this.client.connect(id);
        } catch (error) {
            QaapUserMcpConnectFlow.discard(reserved);
            throw error;
        }
        if (result.kind !== 'authorization') {
            QaapUserMcpConnectFlow.discard(reserved);
            return result.kind === 'connected'
                ? { kind: 'connected', status: result.status }
                : { kind: 'unavailable', status: result.status };
        }
        const url = QaapUserMcpConnectFlow.safeAuthorizationUrl(result.authorizationUrl);
        if (!url) {
            QaapUserMcpConnectFlow.discard(reserved);
            return { kind: 'unavailable', status: { ...result.status, state: 'error', detail: 'invalid-authorization-url' } };
        }
        if (reserved && !reserved.closed) {
            reserved.location.href = url;
            return { kind: 'opened', status: result.status, expiresAt: result.expiresAt };
        }
        return { kind: 'blocked', authorizationUrl: url, status: result.status, expiresAt: result.expiresAt };
    }

    protected static discard(reserved: Window | undefined): void {
        try {
            reserved?.close();
        } catch {
            // Already gone.
        }
    }

    /** The normalized URL when it is safe to navigate to, otherwise `undefined`. */
    static safeAuthorizationUrl(raw: unknown): string | undefined {
        if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) {
            return undefined;
        }
        let url: URL;
        try {
            url = new URL(raw);
        } catch {
            return undefined;
        }
        if (url.protocol !== 'https:' || url.username || url.password) {
            return undefined;
        }
        const host = url.hostname.toLowerCase();
        const addressLiteral = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':') || host.startsWith('[');
        if (!host.includes('.') || host === 'localhost' || host.endsWith('.localhost') || addressLiteral) {
            return undefined;
        }
        return url.href;
    }
}
