// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { QaapUserMcpAttachmentStore } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-attachment-store';
import type { QaapUserMcpConnectFlow } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-connect-flow';
import type { QaapUserMcpClient } from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-client';
import type { QaapUserMcpService } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-service';
import { QAAP_USER_MCP_MAX_ATTACHED_SERVERS, type QaapUserMcpServerView } from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { createQaapMcpMark, resolveQaapMcpIconId } from './qaap-recommended-mcp-logos';
import { QaapUserMcpView } from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-view';

/**
 * What the composer's MCP menu needs to offer the user's remote MCP servers (the gateway's, not upstream's).
 * `scope` is where this composer keeps its switches (see `QaapUserMcpAttachmentStore`).
 */
export interface MobileUserMcpAttachContext {
    readonly service: Pick<QaapUserMcpService, 'getViews' | 'ensureReady' | 'refresh' | 'retainLive' | 'onDidChange' | 'hasLoadFailed'>;
    readonly attachments: Pick<QaapUserMcpAttachmentStore, 'isAttached' | 'setAttached' | 'idsFor' | 'prune' | 'replace'>;
    readonly connectFlow: Pick<QaapUserMcpConnectFlow, 'start'>;
    readonly scope: string;
    /**
     * The backend is the authority on a conversation's attachments (`PUT /qaap/api/user-mcp/conversations/:id`).
     * Called after a switch changed; a rejection means the backend did not take it and the switch goes back.
     * Absent for a composer without a conversation yet (the project draft): the ids go with the create request.
     */
    readonly syncAttachments?: (scope: string, serverIds: readonly string[]) => Promise<unknown>;
    /** Reads what the backend has attached to this composer's conversation, to replace the local copy. */
    readonly loadAttachments?: (scope: string) => Promise<readonly string[] | undefined>;
    /** A switch of this menu changed, also when the backend refused it and it went back. */
    readonly onDidSwitch?: (server: { readonly id: string; readonly name: string; readonly target?: string }, attached: boolean) => void;
    /** Closes the menu once a server was picked. */
    readonly closeMenu?: () => void;
    /** Opens Settings → MCP, where servers are added, allowed and removed. */
    readonly openSettings?: () => void | Promise<void>;
}

const CONVERSATION_SCOPE_PREFIX = 'conversation:';

/**
 * The menu's context for the composer whose switches live in `scope`.
 *
 * Only a conversation the backend knows has attachments there: its switches are read from and written to
 * `GET`/`PUT /qaap/api/user-mcp/conversations/:id`. A composer with no conversation yet (the idle Agents shell, a new
 * chat: `project:<id>`) calls nothing: its switches stay in the browser and travel with the create request, which
 * the backend stores as the new conversation's attachments (the PUT would refuse a conversation that does not exist).
 */
export function createMobileUserMcpAttachContext(
    scope: string,
    deps: {
        readonly service: MobileUserMcpAttachContext['service'];
        readonly attachments: MobileUserMcpAttachContext['attachments'];
        readonly connectFlow: MobileUserMcpAttachContext['connectFlow'];
        readonly client: Pick<QaapUserMcpClient, 'putAttachments' | 'getAttachments'>;
    },
    openSettings?: () => void | Promise<void>,
): MobileUserMcpAttachContext {
    const conversation = scope.startsWith(CONVERSATION_SCOPE_PREFIX);
    const conversationId = (value: string): string => value.slice(CONVERSATION_SCOPE_PREFIX.length);
    return {
        service: deps.service,
        attachments: deps.attachments,
        connectFlow: deps.connectFlow,
        scope,
        openSettings,
        ...(conversation
            ? {
                syncAttachments: (target: string, serverIds: readonly string[]) => deps.client.putAttachments(conversationId(target), serverIds),
                loadAttachments: async (target: string) => (await deps.client.getAttachments(conversationId(target))).serverIds,
            }
            : {}),
    };
}

/** Views that match the search box (name or host, case-insensitive). */
export function filterUserMcpViews(views: readonly QaapUserMcpServerView[], query: string): QaapUserMcpServerView[] {
    const needle = query.trim().toLowerCase();
    if (!needle) {
        return [...views];
    }
    return views.filter(view => view.server.name.toLowerCase().includes(needle)
        || (QaapUserMcpView.hostOf(view.server.target) ?? '').toLowerCase().includes(needle));
}

/**
 * Appends the "Remote servers" section: one row per server of the gateway; a click puts it in the message or takes it out.
 * A server that has to sign in offers a Sign in button instead (its click opens the provider's
 * page inside the gesture, see `QaapUserMcpConnectFlow`); one that cannot connect says why.
 * Everything that comes from a server (its name, its status text) is inserted as text, never as markup.
 */
export function renderMobileUserMcpAttachSection(
    container: HTMLElement,
    views: readonly QaapUserMcpServerView[],
    context: MobileUserMcpAttachContext,
    rerender: () => void,
): void {
    if (views.length === 0) {
        return;
    }
    const heading = document.createElement('div');
    heading.className = 'theia-mobile-mcp-attach-section-title';
    heading.textContent = nls.localize('qaap/mobileProjects/mcpAttachRemoteSection', 'Remote servers');
    container.append(heading);

    for (const view of views) {
        container.append(createUserMcpRow(view, context, rerender));
    }
}

function createUserMcpRow(view: QaapUserMcpServerView, context: MobileUserMcpAttachContext, rerender: () => void): HTMLElement {
    const presentation = QaapUserMcpView.present(view);
    const { server } = view;
    const attached = context.attachments.isAttached(context.scope, server.id);

    const signIn = presentation.actions.includes('connect') && (view.status.state === 'needs-sign-in' || view.status.state === 'connecting');
    const item = document.createElement(signIn ? 'div' : 'button');
    item.className = 'theia-mobile-mcp-attach-server-row theia-mobile-mcp-attach-remote-row';
    item.setAttribute('role', signIn ? 'menuitem' : 'menuitemcheckbox');
    item.dataset.serverId = server.id;

    const icon = document.createElement('span');
    icon.className = 'theia-mobile-mcp-attach-server-icon theia-mod-mark';
    icon.setAttribute('aria-hidden', 'true');
    icon.append(createQaapMcpMark(resolveQaapMcpIconId({ name: server.name, url: server.target }), server.name));
    const status = document.createElement('span');
    status.className = 'theia-mobile-mcp-attach-server-status';
    status.classList.add(presentation.tone === 'ok' ? 'theia-mod-running' : presentation.tone === 'error' ? 'theia-mod-errored' : 'theia-mod-idle');
    status.setAttribute('aria-hidden', 'true');
    icon.append(status);

    const text = document.createElement('span');
    text.className = 'theia-mobile-mcp-attach-server-text';
    const name = document.createElement('span');
    name.className = 'theia-mobile-mcp-attach-server-name';
    name.textContent = server.name;
    const hint = document.createElement('span');
    hint.className = 'theia-mobile-mcp-attach-server-hint';
    if (presentation.tone === 'error') {
        hint.classList.add('theia-mod-errored');
    }
    // Signed in, with no session open now: it is not something to fix, the agent opens one.
    hint.textContent = view.status.state === 'disconnected'
        ? nls.localize('qaap/mobileProjects/mcpAttachConnectsOnUse', 'Connects when used') : presentation.label;
    const hintTitle = presentation.detail;
    if (hintTitle) {
        hint.title = hintTitle;
    }
    text.append(name, hint);
    // A server "always available" (set in Settings → MCP) is on in every conversation: this switch shows it on and cannot change it.
    const alwaysOn = server.attachMode === 'always';
    if (alwaysOn) {
        const subtitle = document.createElement('span');
        subtitle.className = 'theia-mobile-mcp-attach-server-hint';
        subtitle.textContent = nls.localize('qaap/mobileProjects/mcpAttachAlwaysOn', 'Always on (Settings)');
        text.append(subtitle);
    }
    item.append(icon, text);

    if (signIn) {
        item.append(createSignInButton(view, context, rerender));
        return item;
    }
    // The whole row is the button: a click writes the server in the message, and another takes it out.
    const row = item as HTMLButtonElement;
    row.type = 'button';
    row.setAttribute('aria-checked', String(attached || alwaysOn));
    // One that is already attached can always be taken out, whatever state it is in; an "always on" one cannot be here.
    row.disabled = alwaysOn || (!presentation.attachable && !attached);
    row.title = alwaysOn
        ? nls.localize('qaap/mobileProjects/mcpAttachAlwaysOnTitle', 'Always on in every conversation; change it in Settings → MCP')
        : attached
            ? nls.localize('qaap/mobileProjects/mcpAttachRemoteDetach', 'Stop using this server in this conversation')
            : nls.localize('qaap/mobileProjects/mcpAttachRemoteAttach', 'Use this server in this conversation');
    if (attached || alwaysOn) {
        const check = document.createElement('span');
        check.className = 'codicon codicon-check theia-mobile-mcp-attach-check';
        check.setAttribute('aria-hidden', 'true');
        row.append(check);
    }
    row.addEventListener('click', ev => {
        ev.stopPropagation();
        if (!switchUserMcpServer(context, server.id, !attached, () => {
            context.onDidSwitch?.(server, attached);
            rerender();
        }) && !attached) {
            row.title = nls.localize('qaap/mobileProjects/mcpAttachRemoteLimit', 'At most {0} servers per conversation.', QAAP_USER_MCP_MAX_ATTACHED_SERVERS);
            hint.textContent = row.title;
            return;
        }
        context.onDidSwitch?.(server, !attached);
        rerender();
        context.closeMenu?.();
    });
    return row;
}

function createSignInButton(view: QaapUserMcpServerView, context: MobileUserMcpAttachContext, rerender: () => void): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'theia-mobile-mcp-attach-signin';
    button.textContent = nls.localize('qaap/mobileProjects/mcpAttachSignIn', 'Sign in');
    button.addEventListener('click', ev => {
        ev.stopPropagation();
        button.disabled = true;
        // Synchronous: the flow reserves the sign-in window before anything is awaited (iOS popup blocking).
        void context.connectFlow.start(view.server.id).then(outcome => {
            if (outcome.kind === 'blocked') {
                // The browser blocked the window: offer the (validated https) page as a link the person taps.
                // No refresh here: it would redraw the row and remove the link.
                button.replaceWith(createSignInLink(outcome.authorizationUrl));
                return undefined;
            }
            return context.service.refresh().then(rerender);
        }).catch(() => {
            button.disabled = false;
        });
    });
    return button;
}

function createSignInLink(href: string): HTMLAnchorElement {
    const link = document.createElement('a');
    link.className = 'theia-mobile-mcp-attach-signin theia-mod-link';
    // The URL was validated by the connect flow (https, public host); the page never gets `window.opener`.
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = nls.localize('qaap/mobileProjects/mcpAttachOpenSignIn', 'Open sign-in page');
    return link;
}

/** Switches a server on or off for the conversation, here and in the backend. `false` when no more fit. `onRefused`: the backend did not take it. */
export function switchUserMcpServer(
    context: Pick<MobileUserMcpAttachContext, 'attachments' | 'scope' | 'syncAttachments'>, serverId: string, attached: boolean, onRefused: () => void,
): boolean {
    const before = [...context.attachments.idsFor(context.scope)];
    if (!context.attachments.setAttached(context.scope, serverId, attached)) {
        return false;
    }
    context.syncAttachments?.(context.scope, context.attachments.idsFor(context.scope)).catch(() => {
        // Show what it still has.
        context.attachments.replace(context.scope, before);
        onRefused();
    });
    return true;
}
