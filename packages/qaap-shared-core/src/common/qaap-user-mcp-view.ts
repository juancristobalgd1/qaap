// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import {
    QaapUserMcpServerView,
    QaapUserMcpStatusDetail,
} from './qaap-user-mcp-protocol';

export type QaapUserMcpTone = 'ok' | 'pending' | 'warning' | 'error' | 'muted';

/** What a row may offer for a server in its current state. */
export type QaapUserMcpRowAction = 'connect' | 'allow-host' | 'disconnect' | 'sign-out' | 'remove';

export interface QaapUserMcpPresentation {
    /** Short status label (the badge). */
    readonly label: string;
    readonly tone: QaapUserMcpTone;
    /** One sentence below the name, when the state needs explaining. Plain text: never markup. */
    readonly detail?: string;
    readonly actions: readonly QaapUserMcpRowAction[];
    /** The host named by `egress-blocked`. */
    readonly blockedHost?: string;
    /** `egress-blocked` where the REMOTE SERVER named the host: the confirmation must say so. */
    readonly blockedHostAdvertised?: boolean;
    /** Whether an agent could use the server now (the composer's switch is enabled). */
    readonly attachable: boolean;
}

/** How the browser shows the user MCP gateway's states. Texts are localized; the backend sends codes only. */
export namespace QaapUserMcpView {

    /** The host name of a server's URL, or `undefined` when it cannot be parsed. Display only. */
    export function hostOf(target: string): string | undefined {
        try {
            return new URL(target).hostname || undefined;
        } catch {
            return undefined;
        }
    }

    export function present(view: QaapUserMcpServerView): QaapUserMcpPresentation {
        const { server, status } = view;
        const hasOAuth = !!server.oauth;
        const signOut: readonly QaapUserMcpRowAction[] = hasOAuth ? ['sign-out'] : [];
        switch (status.state) {
            case 'connected':
                return {
                    label: nls.localize('qaap/userMcp/state/connected', 'Connected'),
                    tone: 'ok',
                    detail: status.toolCount === undefined ? undefined : nls.localize('qaap/userMcp/toolCount', '{0} tools', status.toolCount),
                    actions: ['disconnect', ...signOut, 'remove'],
                    attachable: true,
                };
            case 'connecting':
                return {
                    label: status.detail === QaapUserMcpStatusDetail.AWAITING_SIGN_IN
                        ? nls.localize('qaap/userMcp/state/awaitingSignIn', 'Sign-in not finished')
                        : nls.localize('qaap/userMcp/state/connecting', 'Connecting…'),
                    tone: 'pending',
                    detail: status.detail === QaapUserMcpStatusDetail.AWAITING_SIGN_IN
                        ? nls.localize('qaap/userMcp/awaitingSignIn', 'Finish signing in on the page that opened, then come back.')
                        : undefined,
                    // Connect again hands out the page that is still valid (a lost tab, a blocked window).
                    actions: status.detail === QaapUserMcpStatusDetail.AWAITING_SIGN_IN ? ['connect', 'disconnect', 'remove'] : ['disconnect', 'remove'],
                    attachable: false,
                };
            case 'needs-sign-in':
                return {
                    label: nls.localize('qaap/userMcp/state/needsSignIn', 'Needs sign-in'),
                    tone: 'warning',
                    detail: status.detail === QaapUserMcpStatusDetail.SIGN_IN_EXPIRED
                        ? nls.localize('qaap/userMcp/signInExpired', 'Sign-in expired — try again.')
                        : undefined,
                    actions: ['connect', ...signOut, 'remove'],
                    attachable: false,
                };
            case 'disconnected':
                return {
                    label: nls.localize('qaap/userMcp/state/disconnected', 'Not connected'),
                    tone: 'muted',
                    actions: ['connect', ...signOut, 'remove'],
                    attachable: true,
                };
            case 'error':
                return {
                    label: nls.localize('qaap/userMcp/state/error', 'Error'),
                    tone: 'error',
                    detail: errorText(status.detail),
                    actions: ['connect', ...signOut, 'remove'],
                    attachable: false,
                };
            case 'egress-blocked': {
                const blockedHost = status.blockedHost ?? QaapUserMcpStatusDetail.blockedHost(status.detail);
                return {
                    label: nls.localize('qaap/userMcp/state/egressBlocked', 'Egress blocked'),
                    tone: 'error',
                    detail: blockedHost
                        ? nls.localize('qaap/userMcp/egressBlocked', 'Your workspace cannot reach {0} yet.', blockedHost)
                        : undefined,
                    actions: [...(blockedHost ? ['allow-host' as const] : []), 'remove'],
                    blockedHost,
                    blockedHostAdvertised: status.blockedHostAdvertised === true,
                    attachable: false,
                };
            }
            case 'needs-attention':
                return {
                    label: nls.localize('qaap/userMcp/state/needsAttention', 'Needs attention'),
                    tone: 'warning',
                    detail: attentionText(status.detail),
                    actions: ['remove'],
                    attachable: false,
                };
            case 'disabled':
            default:
                return {
                    label: nls.localize('qaap/userMcp/state/disabled', 'Off'),
                    tone: 'muted',
                    actions: ['remove'],
                    attachable: false,
                };
        }
    }

    /** Why a server needs attention, from the stable codes the gateway reports. */
    export function attentionText(detail: string | undefined): string {
        switch (detail) {
            case QaapUserMcpStatusDetail.SECRETS_UNREADABLE:
                return nls.localize('qaap/userMcp/attention/secretsUnreadable',
                    'Its saved credentials can no longer be read. Remove the server and add it again.');
            case QaapUserMcpStatusDetail.LOCAL_UNSUPPORTED:
                return nls.localize('qaap/userMcp/attention/localUnsupported', 'Local MCP servers are not available on qaaq.dev.');
            case QaapUserMcpStatusDetail.CALLBACK_NOT_PUBLIC:
                return nls.localize('qaap/userMcp/attention/callbackNotPublic', 'Sign-in is not available on this installation.');
            case QaapUserMcpStatusDetail.EGRESS_PROXY_MISSING:
                return nls.localize('qaap/userMcp/attention/egressProxyMissing', 'This workspace has no network access to remote servers yet.');
            case QaapUserMcpStatusDetail.INVALID_CONFIG:
            default:
                return nls.localize('qaap/userMcp/attention/invalidConfig', 'Its settings are not valid. Remove the server and add it again.');
        }
    }

    /** An error detail is a short, secret-free text from the gateway; it is shown as plain text and clipped. */
    export function errorText(detail: string | undefined): string {
        const text = (detail ?? '').replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 200);
        return text || nls.localize('qaap/userMcp/error/generic', 'The server did not answer.');
    }

    /** The stable `user-mcp-*` code of a failed API call, when it has one. */
    export function errorCode(error: unknown): string | undefined {
        const code = (error as { code?: unknown } | undefined)?.code;
        return typeof code === 'string' ? code : undefined;
    }
}
