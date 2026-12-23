// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { inject, injectable } from '@theia/core/shared/inversify';
import { parseLoginList } from '@theia/qaap-shared-core/lib/node/qaap-production-auth-readiness';
import type {
    QaapFeedbackEntry,
    QaapFeedbackKind,
    QaapFeedbackRequest,
    QaapFeedbackSource,
} from '@theia/qaap-shared-core/lib/common/qaap-feedback-protocol';
import { QaapFeedbackStore } from './qaap-feedback-store';
import { QaapWebPushService } from './qaap-web-push-service';

/** How much of a message the push notification shows. */
const PUSH_TEXT_LENGTH = 120;

function kindLabel(kind: QaapFeedbackKind): string {
    switch (kind) {
        case 'problem': return nls.localize('theia/qaap/feedback/kindProblem', 'Problem');
        case 'idea': return nls.localize('theia/qaap/feedback/kindIdea', 'Idea');
        default: return nls.localize('theia/qaap/feedback/kindOther', 'Other');
    }
}

/**
 * Stores feedback and tells the operators about it. Used by the browser route (`POST /qaap/api/feedback`) and by the
 * cloud's handoff route that takes the desktop's forwarded copy. The author is always the caller's login.
 */
@injectable()
export class QaapFeedbackService {

    @inject(QaapFeedbackStore)
    protected readonly store: QaapFeedbackStore;

    @inject(QaapWebPushService)
    protected readonly push: QaapWebPushService;

    /** Stores a message from `login`. Throws the store's rate-limit error when that login is over its share. */
    submit(login: string, source: QaapFeedbackSource, request: QaapFeedbackRequest, now?: number): QaapFeedbackEntry {
        const entry = this.store.create({
            login,
            kind: request.kind,
            text: request.text,
            context: request.context ?? {},
            source,
        }, now);
        this.notifyOperators(entry);
        return entry;
    }

    /** A notice from the server itself: it joins the inbox and every operator gets a push. */
    submitServerNotice(title: string, text: string): QaapFeedbackEntry {
        const entry = this.store.create({ login: 'server', kind: 'problem', text, context: {}, source: 'server' });
        for (const userLogin of this.operatorLogins()) {
            void this.pushTo(userLogin, title, text.slice(0, PUSH_TEXT_LENGTH), 'qaap-server-notice');
        }
        return entry;
    }

    /** Every entry, newest first. Only operators may read it: see {@link isOperator}. */
    list(): QaapFeedbackEntry[] {
        return this.store.list();
    }

    setDone(id: string, done: boolean): QaapFeedbackEntry | undefined {
        return this.store.setDone(id, done);
    }

    /** True when `login` is listed in `QAAP_OPERATOR_LOGINS` (case-insensitive). Skip-auth logins are not operators unless listed. */
    isOperator(login: string | undefined): boolean {
        const normalized = login?.trim().toLowerCase();
        return !!normalized && this.operatorLogins().includes(normalized);
    }

    protected operatorLogins(): string[] {
        return parseLoginList(process.env.QAAP_OPERATOR_LOGINS);
    }

    /** One push per operator, except the author. Failures are logged; they never reach the caller. */
    protected notifyOperators(entry: QaapFeedbackEntry): void {
        const author = entry.login.toLowerCase();
        for (const userLogin of this.operatorLogins()) {
            if (userLogin === author) {
                continue;
            }
            void this.pushTo(
                userLogin,
                nls.localize('theia/qaap/feedback/pushTitle', 'New feedback'),
                `${kindLabel(entry.kind)} · ${entry.text.slice(0, PUSH_TEXT_LENGTH)}`,
                'qaap-feedback',
            );
        }
    }

    protected async pushTo(userLogin: string, title: string, body: string, tag: string): Promise<void> {
        try {
            await this.push.notify({ userLogin, title, body, tag });
        } catch (error) {
            console.warn('[qaap-feedback] could not notify an operator:', error instanceof Error ? error.message : String(error));
        }
    }
}
