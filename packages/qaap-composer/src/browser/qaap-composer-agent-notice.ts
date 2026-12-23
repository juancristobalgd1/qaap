// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';

export const COMPOSER_AGENT_NOTICE_CLASS = 'qaap-composer-harness-hint';
/** On the composer shell while a notice is shown: it takes the line of the prompt suggestions. */
const SHELL_NOTICE_CLASS = 'theia-mod-has-agent-notice';
const DISMISSED_STORAGE_KEY = 'qaap.composer.dismissedQuotaNotices';
const MINUTE_MS = 60_000;

export interface ComposerAgentNoticeAction {
    readonly label: string;
    readonly run: (event: Event) => void;
}

export interface ComposerAgentNoticeOptions {
    readonly text: string;
    readonly icon: string;
    readonly actions: readonly ComposerAgentNoticeAction[];
    readonly bindClick: (button: HTMLButtonElement, run: (event: Event) => void) => void;
    /** Adds the close button. A notice that also blocks sending has none. */
    readonly onDismiss?: () => void;
}

/** "1 d 14 h", "3 h 20 min", "12 min": the two largest units. */
export function formatQuotaTimeLeft(ms: number): string {
    const minutes = Math.max(1, Math.ceil(ms / MINUTE_MS));
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor(minutes % 1440 / 60);
    const rest = minutes % 60;
    if (days > 0) {
        return hours > 0 ? nls.localize('qaap/composer/quotaDaysHours', '{0} d {1} h', days, hours) : nls.localize('qaap/composer/quotaDays', '{0} d', days);
    }
    if (hours > 0) {
        return rest > 0 ? nls.localize('qaap/composer/quotaHoursMinutes', '{0} h {1} min', hours, rest) : nls.localize('qaap/composer/quotaHours', '{0} h', hours);
    }
    return nls.localize('qaap/composer/quotaMinutes', '{0} min', rest);
}

/**
 * "Limit resets in 1 d 14 h · Dec 25", the time of day instead of the date when it is today. The agent is the one named in the
 * composer right below, and a phone has no room to repeat it.
 */
export function formatQuotaNotice(until: number, now = Date.now()): string {
    const date = new Date(until);
    const when = date.toDateString() === new Date(now).toDateString()
        ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : date.toLocaleDateString([], { day: 'numeric', month: 'short' });
    return nls.localize('qaap/composer/quotaNotice', 'Limit resets in {0} · {1}', formatQuotaTimeLeft(until - now), when);
}

function readDismissed(): Record<string, number> {
    try {
        const parsed: unknown = JSON.parse(localStorage.getItem(DISMISSED_STORAGE_KEY) ?? '{}');
        return parsed && typeof parsed === 'object' ? parsed as Record<string, number> : {};
    } catch {
        return {};
    }
}

/** Closed by the person for this limit; the next limit of the same agent has another reset time and shows again. */
export function isQuotaNoticeDismissed(agentId: string, until: number): boolean {
    return readDismissed()[agentId] === until;
}

export function dismissQuotaNotice(agentId: string, until: number): void {
    try {
        localStorage.setItem(DISMISSED_STORAGE_KEY, JSON.stringify({ ...readDismissed(), [agentId]: until }));
    } catch {
        // Without storage it comes back with the next composer.
    }
}

/** One line above the composer saying why the chosen agent cannot take the message, and what to do about it. */
export function createComposerAgentNotice(options: ComposerAgentNoticeOptions): HTMLElement {
    const notice = document.createElement('div');
    notice.className = COMPOSER_AGENT_NOTICE_CLASS;
    notice.setAttribute('role', 'status');
    const icon = document.createElement('span');
    icon.className = `codicon codicon-${options.icon} ${COMPOSER_AGENT_NOTICE_CLASS}-icon`;
    icon.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.className = `${COMPOSER_AGENT_NOTICE_CLASS}-text`;
    notice.append(icon, text);
    setComposerAgentNoticeText(notice, options.text);
    const actions = document.createElement('span');
    actions.className = `${COMPOSER_AGENT_NOTICE_CLASS}-actions`;
    for (const action of options.actions) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `${COMPOSER_AGENT_NOTICE_CLASS}-action`;
        button.textContent = action.label;
        options.bindClick(button, action.run);
        actions.append(button);
    }
    notice.append(actions);
    if (options.onDismiss) {
        const close = document.createElement('button');
        close.type = 'button';
        close.className = `codicon codicon-close ${COMPOSER_AGENT_NOTICE_CLASS}-close`;
        close.title = nls.localizeByDefault('Close');
        close.setAttribute('aria-label', close.title);
        options.bindClick(close, event => {
            event.preventDefault();
            event.stopPropagation();
            options.onDismiss?.();
            removeComposerAgentNotice(notice);
        });
        notice.append(close);
    }
    return notice;
}

export function setComposerAgentNoticeText(notice: HTMLElement, value: string): void {
    const text = notice.querySelector<HTMLElement>(`.${COMPOSER_AGENT_NOTICE_CLASS}-text`);
    if (text && text.textContent !== value) {
        text.textContent = value;
        text.title = value;
    }
}

/** Keeps the time left right while the notice is on screen, and takes it away when the quota is back. */
export function startQuotaNoticeCountdown(notice: HTMLElement, until: number): void {
    const view = notice.ownerDocument.defaultView;
    const tick = (): void => {
        if (!notice.isConnected) {
            return;
        }
        if (until <= Date.now()) {
            removeComposerAgentNotice(notice);
            return;
        }
        setComposerAgentNoticeText(notice, formatQuotaNotice(until));
        view?.setTimeout(tick, MINUTE_MS);
    };
    view?.setTimeout(tick, MINUTE_MS);
}

/** Marks the shell that holds `column`, whose suggestions give their line to the notice. */
export function syncComposerAgentNoticeShell(shell: HTMLElement): void {
    shell.classList.toggle(SHELL_NOTICE_CLASS, shell.querySelector(`.${COMPOSER_AGENT_NOTICE_CLASS}`) !== null);
}

function removeComposerAgentNotice(notice: HTMLElement): void {
    const shell = notice.closest<HTMLElement>(`.${SHELL_NOTICE_CLASS}`);
    notice.remove();
    shell?.classList.remove(SHELL_NOTICE_CLASS);
}
