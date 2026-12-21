// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { nls } from '@theia/core/lib/common/nls';
import type { QaapSidebarNotice } from '@theia/qaap-shared-core/lib/common/qaap-sidebar-notice';
import type { QaapSidebarNoticeContribution } from '@theia/qaap-shared-core/lib/browser/qaap-sidebar-notice-service';

/** A harness counts as "in use" when a conversation with it was updated within this window (or it is the selected one). */
export const QAAP_AGENT_SIGN_IN_NOTICE_RECENT_USE_MS = 30 * 24 * 60 * 60 * 1000;
/** How often the harness catalog is looked at again (it is refreshed by the composer, which fires no event). */
export const QAAP_AGENT_SIGN_IN_NOTICE_POLL_MS = 20_000;

/** What the notice source needs from the panel that owns the harness catalog. */
export interface QaapAgentSignInNoticeHost {
    /** The harness selected in the composer. */
    selectedAgentId(): string | undefined;
    /** The conversations known to this window (`agentId`, `updatedAt` epoch ms). */
    conversations(): ReadonlyArray<{ readonly agentId?: string; readonly updatedAt: number }>;
    /** The catalog says the harness is signed out (or its session expired). */
    isDisconnected(agentId: string): boolean;
    /** The catalog says the harness CLI is not installed: signing in would not help. */
    isNotInstalled(agentId: string): boolean;
    labelOf(agentId: string): string;
    /** Opens the same connect dialog as the composer's "Connect". */
    signIn(agentId: string): void;
}

export namespace QaapAgentSignInNotices {

    /**
     * The harnesses the user relies on: the selected one, plus every harness of a conversation updated in the last
     * 30 days. A harness the user never touched is not worth a warning: it is just not set up.
     */
    export function usedAgentIds(host: Pick<QaapAgentSignInNoticeHost, 'selectedAgentId' | 'conversations'>, now: number): string[] {
        const ids = new Set<string>();
        const selected = host.selectedAgentId()?.trim().toLowerCase();
        if (selected) {
            ids.add(selected);
        }
        for (const conversation of host.conversations()) {
            const id = conversation.agentId?.trim().toLowerCase();
            if (id && now - conversation.updatedAt <= QAAP_AGENT_SIGN_IN_NOTICE_RECENT_USE_MS) {
                ids.add(id);
            }
        }
        return [...ids];
    }

    /** One warning per used harness that is installed but signed out. */
    export function resolve(host: QaapAgentSignInNoticeHost, now: number): QaapSidebarNotice[] {
        return usedAgentIds(host, now)
            .filter(agentId => !host.isNotInstalled(agentId) && host.isDisconnected(agentId))
            .sort()
            .map(agentId => {
                const label = host.labelOf(agentId);
                return {
                    id: `agent-signin:${agentId}`,
                    severity: 'warning' as const,
                    title: nls.localize('qaap/sidebarNotice/agent/title', '{0} is signed out', label),
                    description: nls.localize('qaap/sidebarNotice/agent/description',
                        'Sign in again so {0} can keep working on your tasks.', label),
                    action: {
                        label: nls.localize('qaap/sidebarNotice/agent/signIn', 'Sign in'),
                        run: () => host.signIn(agentId),
                    },
                };
            });
    }
}

/**
 * Notices for the harnesses (Claude Code, Codex, ...) the user relies on that lost their session. Registered by the
 * panel that owns the harness catalog while it is shown, and removed with it.
 */
export class QaapAgentSignInNoticeSource implements QaapSidebarNoticeContribution, Disposable {

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange: Event<void> = this.onDidChangeEmitter.event;
    protected fingerprint = '';
    protected timer: number | undefined;

    /**
     * @param view the window whose timers drive the periodic look at the catalog (the panel's own document view)
     */
    constructor(protected readonly host: QaapAgentSignInNoticeHost, view: Window | null | undefined, protected readonly now: () => number = () => Date.now()) {
        this.fingerprint = this.currentFingerprint();
        this.timer = view?.setInterval(() => this.poll(), QAAP_AGENT_SIGN_IN_NOTICE_POLL_MS);
        this.view = view ?? undefined;
    }

    protected readonly view: Window | undefined;

    ownsNotice(id: string): boolean {
        return id.startsWith('agent-signin:');
    }

    getNotices(): readonly QaapSidebarNotice[] {
        return QaapAgentSignInNotices.resolve(this.host, this.now());
    }

    /** Looks at the catalog once; fires when the notices changed. */
    poll(): void {
        const next = this.currentFingerprint();
        if (next !== this.fingerprint) {
            this.fingerprint = next;
            this.onDidChangeEmitter.fire();
        }
    }

    dispose(): void {
        if (this.timer !== undefined) {
            this.view?.clearInterval(this.timer);
            this.timer = undefined;
        }
        this.onDidChangeEmitter.dispose();
    }

    protected currentFingerprint(): string {
        return this.getNotices().map(notice => notice.id).join('|');
    }
}
