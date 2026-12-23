// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { CommandRegistry } from '@theia/core/lib/common/command';
import { nls } from '@theia/core/lib/common/nls';
import { matchesMobileNarrowViewport } from '@theia/core/lib/browser/shell/mobile-layout-state';
import { fetchQaapAuthConfig } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import {
    QAAP_FEEDBACK_API_PATH,
    QAAP_FEEDBACK_KINDS,
    QAAP_FEEDBACK_MAX_PER_LOGIN_PER_HOUR,
    QAAP_FEEDBACK_MAX_TEXT_LENGTH,
    type QaapFeedbackContext,
    type QaapFeedbackEntry,
    type QaapFeedbackKind,
    type QaapFeedbackListResponse,
} from '@theia/qaap-shared-core/lib/common/qaap-feedback-protocol';
import { isQaapDesktopShell } from '@theia/qaap-shared-core/lib/browser/qaap-workspace-service';
import { QAAP_WORK_HUB_OPEN_SETTINGS_COMMAND } from '../common/qaap-work-hub-command-palette';
import { workHubSettingsSectionQuery } from '../common/qaap-work-hub-surface-redirects';

type FeedbackTab = 'send' | 'received';

/** A send that gets no answer in this time fails, so the form is usable again. */
const SEND_TIMEOUT_MS = 30_000;

/** sessionStorage key for the unsent text: per tab, never sent anywhere. */
const DRAFT_STORAGE_KEY = 'qaap.feedback.draft';

/** Message for each kind, shown on the radio and in the inbox. */
function kindLabel(kind: QaapFeedbackKind): string {
    switch (kind) {
        case 'problem': return nls.localize('theia/qaap/feedback/kindProblem', 'Problem');
        case 'idea': return nls.localize('theia/qaap/feedback/kindIdea', 'Idea');
        default: return nls.localize('theia/qaap/feedback/kindOther', 'Other');
    }
}

function readDraft(): string {
    try {
        return window.sessionStorage.getItem(DRAFT_STORAGE_KEY) ?? '';
    } catch {
        return '';
    }
}

function writeDraft(text: string): void {
    try {
        if (text) {
            window.sessionStorage.setItem(DRAFT_STORAGE_KEY, text);
        } else {
            window.sessionStorage.removeItem(DRAFT_STORAGE_KEY);
        }
    } catch {
        // Storage can be blocked; the text then lasts for this dialog instance only.
    }
}

async function readAnswer(response: Response): Promise<{ error?: string; message?: string }> {
    try {
        return await response.json() as { error?: string; message?: string };
    } catch {
        return {};
    }
}

/**
 * In-app feedback dialog: a centered modal on desktop, a full-screen sheet on narrow viewports. The form sends one
 * message; operators also get a "Received" tab with the inbox. All user text is set with `textContent`.
 */
export class QaapFeedbackDialog {

    protected commands: CommandRegistry | undefined;

    protected backdrop: HTMLElement | undefined;
    protected dialogElement: HTMLElement | undefined;
    protected tabsElement: HTMLElement | undefined;
    protected sendTab: HTMLButtonElement | undefined;
    protected receivedTab: HTMLButtonElement | undefined;
    protected sendPanel: HTMLElement | undefined;
    protected receivedPanel: HTMLElement | undefined;
    protected formBody: HTMLElement | undefined;
    protected successBlock: HTMLElement | undefined;
    protected kindInputs: Map<QaapFeedbackKind, HTMLInputElement> = new Map();
    protected textArea: HTMLTextAreaElement | undefined;
    protected counter: HTMLElement | undefined;
    protected contextCheckbox: HTMLInputElement | undefined;
    protected contextLine: HTMLElement | undefined;
    protected sendButton: HTMLButtonElement | undefined;
    protected settingsButton: HTMLButtonElement | undefined;
    protected statusLine: HTMLElement | undefined;
    protected receivedList: HTMLElement | undefined;
    protected receivedStatus: HTMLElement | undefined;

    protected visible = false;
    protected tab: FeedbackTab = 'send';
    protected kind: QaapFeedbackKind = 'problem';
    /** Kept across close and reopen in the same page session; cleared once sent. */
    protected text: string = readDraft();
    protected includeContext = true;
    protected sending = false;
    protected sent = false;
    protected notLinked = false;
    protected operator = false;
    protected entries: QaapFeedbackEntry[] = [];
    protected build: string | undefined;
    protected togglingId: string | undefined;
    /** Element focused before the dialog opened, restored on close. */
    protected previousFocus: HTMLElement | undefined;

    protected readonly onDocumentKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            this.close();
        }
    };

    constructor(
        commands?: CommandRegistry,
        protected readonly loadConfig: () => Promise<{ readonly build?: string }> = fetchQaapAuthConfig,
    ) {
        this.commands = commands;
    }

    isOpen(): boolean {
        return this.visible;
    }

    /** Opens the dialog; the inbox and the build are fetched while it is open. */
    open(commands?: CommandRegistry): void {
        this.commands = commands ?? this.commands;
        this.ensureDom();
        if (this.visible) {
            return;
        }
        this.previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
        this.visible = true;
        // A reopened dialog after a send starts with the empty form again.
        this.sent = false;
        this.backdrop!.hidden = false;
        document.addEventListener('keydown', this.onDocumentKeyDown, true);
        this.render();
        this.dialogElement?.focus();
        void this.refreshInbox();
        void this.loadBuild();
    }

    close(): void {
        if (!this.visible) {
            return;
        }
        this.visible = false;
        document.removeEventListener('keydown', this.onDocumentKeyDown, true);
        if (this.backdrop) {
            this.backdrop.hidden = true;
        }
        const focus = this.previousFocus;
        this.previousFocus = undefined;
        focus?.focus?.();
    }

    protected ensureDom(): void {
        if (this.backdrop) {
            return;
        }
        const backdrop = document.createElement('div');
        backdrop.className = 'theia-qaap-feedback-backdrop';
        backdrop.hidden = true;
        backdrop.addEventListener('pointerdown', event => {
            if (event.target === backdrop) {
                this.close();
            }
        });

        const dialog = document.createElement('div');
        dialog.className = 'theia-qaap-feedback-dialog';
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.tabIndex = -1;

        const title = document.createElement('h2');
        title.className = 'theia-qaap-feedback-title';
        title.id = 'theia-qaap-feedback-title';
        title.textContent = nls.localize('theia/qaap/feedback/title', 'Send feedback');
        dialog.setAttribute('aria-labelledby', title.id);

        const closeButton = document.createElement('button');
        closeButton.type = 'button';
        closeButton.className = 'theia-qaap-feedback-close codicon codicon-close';
        closeButton.title = nls.localizeByDefault('Close');
        closeButton.setAttribute('aria-label', nls.localizeByDefault('Close'));
        closeButton.addEventListener('click', () => this.close());

        const header = document.createElement('header');
        header.className = 'theia-qaap-feedback-header';
        const headRow = document.createElement('div');
        headRow.className = 'theia-qaap-feedback-head-row';
        headRow.append(title, closeButton);

        const tabs = document.createElement('div');
        tabs.className = 'theia-qaap-feedback-tabs';
        tabs.setAttribute('role', 'tablist');
        const sendTab = this.tabButton(nls.localize('theia/qaap/feedback/tabSend', 'Send'), 'send');
        const receivedTab = this.tabButton(nls.localize('theia/qaap/feedback/tabReceived', 'Received'), 'received');
        tabs.append(sendTab, receivedTab);
        tabs.hidden = true;
        header.append(headRow, tabs);

        const body = document.createElement('div');
        body.className = 'theia-qaap-feedback-body';

        const sendPanel = document.createElement('div');
        sendPanel.className = 'theia-qaap-feedback-panel';
        sendPanel.setAttribute('role', 'tabpanel');
        const formBody = document.createElement('div');
        formBody.className = 'theia-qaap-feedback-form';
        const successBlock = document.createElement('div');
        successBlock.className = 'theia-qaap-feedback-success';
        successBlock.hidden = true;
        const thanks = document.createElement('p');
        thanks.className = 'theia-qaap-feedback-thanks';
        thanks.textContent = nls.localize('theia/qaap/feedback/thanks', 'Thanks! We read every message.');
        const doneButton = document.createElement('button');
        doneButton.type = 'button';
        doneButton.className = 'theia-qaap-feedback-button';
        doneButton.textContent = nls.localizeByDefault('Close');
        doneButton.addEventListener('click', () => this.close());
        successBlock.append(thanks, doneButton);

        // Kind: a radio group of three.
        const kindLegend = document.createElement('div');
        kindLegend.className = 'theia-qaap-feedback-label';
        kindLegend.id = 'theia-qaap-feedback-kind-label';
        kindLegend.textContent = nls.localize('theia/qaap/feedback/kindLabel', 'What is it about?');
        const kindGroup = document.createElement('div');
        kindGroup.className = 'theia-qaap-feedback-kinds';
        kindGroup.setAttribute('role', 'radiogroup');
        kindGroup.setAttribute('aria-labelledby', kindLegend.id);
        for (const kind of QAAP_FEEDBACK_KINDS) {
            const label = document.createElement('label');
            label.className = 'theia-qaap-feedback-kind';
            const input = document.createElement('input');
            input.type = 'radio';
            input.name = 'theia-qaap-feedback-kind';
            input.value = kind;
            input.addEventListener('change', () => {
                if (input.checked) {
                    this.kind = kind;
                }
            });
            const text = document.createElement('span');
            text.textContent = kindLabel(kind);
            label.append(input, text);
            this.kindInputs.set(kind, input);
            kindGroup.append(label);
        }

        // Message.
        const textLabel = document.createElement('label');
        textLabel.className = 'theia-qaap-feedback-label';
        textLabel.htmlFor = 'theia-qaap-feedback-text';
        textLabel.textContent = nls.localize('theia/qaap/feedback/textLabel', 'Your message');
        const textArea = document.createElement('textarea');
        textArea.className = 'theia-qaap-feedback-text';
        textArea.id = 'theia-qaap-feedback-text';
        textArea.rows = 6;
        textArea.maxLength = QAAP_FEEDBACK_MAX_TEXT_LENGTH;
        textArea.placeholder = nls.localize('theia/qaap/feedback/placeholder', 'What happened, or what would you improve?');
        textArea.addEventListener('input', () => {
            this.text = textArea.value;
            this.sent = false;
            writeDraft(this.text);
            this.renderSendState();
        });
        const counter = document.createElement('div');
        counter.className = 'theia-qaap-feedback-counter';

        // Context: on by default; the line says exactly what would be sent.
        const contextLabel = document.createElement('label');
        contextLabel.className = 'theia-qaap-feedback-check';
        const contextCheckbox = document.createElement('input');
        contextCheckbox.type = 'checkbox';
        contextCheckbox.checked = true;
        contextCheckbox.addEventListener('change', () => {
            this.includeContext = contextCheckbox.checked;
            this.renderContextLine();
        });
        const contextText = document.createElement('span');
        contextText.textContent = nls.localize('theia/qaap/feedback/includeContext', 'Include app version and device');
        contextLabel.append(contextCheckbox, contextText);
        const contextLine = document.createElement('p');
        contextLine.className = 'theia-qaap-feedback-context';

        const statusLine = document.createElement('p');
        statusLine.className = 'theia-qaap-feedback-status';
        statusLine.setAttribute('role', 'status');

        const settingsButton = document.createElement('button');
        settingsButton.type = 'button';
        settingsButton.className = 'theia-qaap-feedback-button theia-qaap-feedback-button-secondary';
        settingsButton.textContent = nls.localize('theia/qaap/feedback/openSettings', 'Open Settings');
        settingsButton.hidden = true;
        settingsButton.addEventListener('click', () => this.openSettings());

        const sendButton = document.createElement('button');
        sendButton.type = 'button';
        sendButton.className = 'theia-qaap-feedback-button theia-qaap-feedback-button-primary';
        sendButton.textContent = nls.localize('theia/qaap/feedback/send', 'Send');
        sendButton.addEventListener('click', () => void this.send());

        const actions = document.createElement('div');
        actions.className = 'theia-qaap-feedback-actions';
        actions.append(settingsButton, sendButton);

        formBody.append(kindLegend, kindGroup, textLabel, textArea, counter, contextLabel, contextLine, statusLine, actions);
        sendPanel.append(formBody, successBlock);

        const receivedPanel = document.createElement('div');
        receivedPanel.className = 'theia-qaap-feedback-panel';
        receivedPanel.setAttribute('role', 'tabpanel');
        receivedPanel.hidden = true;
        const receivedList = document.createElement('div');
        receivedList.className = 'theia-qaap-feedback-inbox';
        const receivedStatus = document.createElement('p');
        receivedStatus.className = 'theia-qaap-feedback-status';
        receivedStatus.setAttribute('role', 'status');
        receivedPanel.append(receivedStatus, receivedList);

        body.append(sendPanel, receivedPanel);
        dialog.append(header, body);
        backdrop.append(dialog);
        document.body.append(backdrop);

        this.backdrop = backdrop;
        this.dialogElement = dialog;
        this.tabsElement = tabs;
        this.sendTab = sendTab;
        this.receivedTab = receivedTab;
        this.sendPanel = sendPanel;
        this.receivedPanel = receivedPanel;
        this.formBody = formBody;
        this.successBlock = successBlock;
        this.textArea = textArea;
        this.counter = counter;
        this.contextCheckbox = contextCheckbox;
        this.contextLine = contextLine;
        this.sendButton = sendButton;
        this.settingsButton = settingsButton;
        this.statusLine = statusLine;
        this.receivedList = receivedList;
        this.receivedStatus = receivedStatus;
    }

    protected tabButton(label: string, tab: FeedbackTab): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'theia-qaap-feedback-tab';
        button.setAttribute('role', 'tab');
        button.dataset.tab = tab;
        button.textContent = label;
        button.addEventListener('click', () => this.selectTab(tab));
        return button;
    }

    protected selectTab(tab: FeedbackTab): void {
        this.tab = tab;
        this.render();
    }

    protected render(): void {
        if (!this.backdrop) {
            return;
        }
        const receivedVisible = this.operator;
        if (!receivedVisible) {
            this.tab = 'send';
        }
        // Only operators have two tabs; everyone else sees the form under the title alone.
        this.tabsElement!.hidden = !receivedVisible;
        this.receivedTab!.hidden = !receivedVisible;
        this.receivedTab!.textContent = nls.localize('theia/qaap/feedback/tabReceivedCount', 'Received ({0})', this.openCount());
        this.setSelected(this.sendTab!, this.tab === 'send');
        this.setSelected(this.receivedTab!, this.tab === 'received');
        this.sendPanel!.hidden = this.tab !== 'send';
        this.receivedPanel!.hidden = this.tab !== 'received';
        this.formBody!.hidden = this.sent;
        this.successBlock!.hidden = !this.sent;
        for (const [kind, input] of this.kindInputs) {
            input.checked = kind === this.kind;
        }
        if (this.textArea && this.textArea.value !== this.text) {
            this.textArea.value = this.text;
        }
        this.contextCheckbox!.checked = this.includeContext;
        this.renderSendState();
        this.renderContextLine();
        this.renderInbox();
    }

    protected renderSendState(): void {
        if (!this.sendButton || !this.counter) {
            return;
        }
        this.counter.textContent = `${this.text.length} / ${QAAP_FEEDBACK_MAX_TEXT_LENGTH}`;
        this.sendButton.disabled = this.sending || !this.text.trim();
        // What is typed during a send would be cleared with the message it is not part of.
        this.textArea!.readOnly = this.sending;
        this.settingsButton!.hidden = !this.notLinked;
    }

    /** The exact fields the next send carries, in words. */
    protected renderContextLine(): void {
        if (!this.contextLine) {
            return;
        }
        if (!this.includeContext) {
            this.contextLine.textContent = nls.localize('theia/qaap/feedback/noContext', 'Nothing about this app or device is sent.');
            return;
        }
        const context = this.contextPayload();
        this.contextLine.textContent = nls.localize('theia/qaap/feedback/sentContext', 'Sent with it: {0}', this.describeContext(context));
    }

    protected renderInbox(): void {
        if (!this.receivedList) {
            return;
        }
        const rows = this.sortedEntries();
        if (!rows.length) {
            const empty = document.createElement('p');
            empty.className = 'theia-qaap-feedback-empty';
            empty.textContent = nls.localize('theia/qaap/feedback/inboxEmpty', 'Nothing received yet.');
            this.receivedList.replaceChildren(empty);
            return;
        }
        const items = rows.map(entry => this.inboxItem(entry));
        this.receivedList.replaceChildren(...items);
    }

    protected inboxItem(entry: QaapFeedbackEntry): HTMLElement {
        const item = document.createElement('article');
        item.className = entry.doneAt !== undefined ? 'theia-qaap-feedback-item theia-qaap-feedback-item-done' : 'theia-qaap-feedback-item';
        const meta = document.createElement('div');
        meta.className = 'theia-qaap-feedback-item-meta';
        const kind = document.createElement('span');
        kind.className = 'theia-qaap-feedback-item-kind';
        kind.textContent = kindLabel(entry.kind);
        const login = document.createElement('span');
        login.className = 'theia-qaap-feedback-item-login';
        login.textContent = entry.source === 'server' ? nls.localize('theia/qaap/feedback/fromServer', 'Server notice') : `@${entry.login}`;
        const date = document.createElement('time');
        date.dateTime = new Date(entry.createdAt).toISOString();
        date.textContent = new Date(entry.createdAt).toLocaleString();
        meta.append(kind, login, date);

        const text = document.createElement('p');
        text.className = 'theia-qaap-feedback-item-text';
        text.textContent = entry.text;

        const context = this.describeContext(entry.context ?? {});
        const contextLine = document.createElement('p');
        contextLine.className = 'theia-qaap-feedback-item-context';
        contextLine.textContent = context || nls.localize('theia/qaap/feedback/noContextSent', 'No app or device details');

        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'theia-qaap-feedback-button theia-qaap-feedback-button-secondary';
        toggle.disabled = this.togglingId === entry.id;
        toggle.textContent = entry.doneAt !== undefined
            ? nls.localize('theia/qaap/feedback/reopen', 'Reopen')
            : nls.localize('theia/qaap/feedback/done', 'Done');
        toggle.addEventListener('click', () => void this.toggleDone(entry));

        item.append(meta, text, contextLine, toggle);
        return item;
    }

    /** Open entries first (newest first), then the done ones, dimmed. */
    protected sortedEntries(): QaapFeedbackEntry[] {
        const newest = (left: QaapFeedbackEntry, right: QaapFeedbackEntry): number => right.createdAt - left.createdAt;
        const open = this.entries.filter(entry => entry.doneAt === undefined).sort(newest);
        const done = this.entries.filter(entry => entry.doneAt !== undefined).sort(newest);
        return [...open, ...done];
    }

    protected openCount(): number {
        return this.entries.filter(entry => entry.doneAt === undefined).length;
    }

    protected setSelected(tab: HTMLButtonElement, selected: boolean): void {
        tab.setAttribute('aria-selected', String(selected));
        tab.tabIndex = selected ? 0 : -1;
        tab.classList.toggle('theia-qaap-feedback-tab-active', selected);
    }

    protected setStatus(message: string): void {
        if (this.statusLine) {
            this.statusLine.textContent = message;
        }
    }

    protected contextPayload(): QaapFeedbackContext {
        const context: { build?: string; surface: string; userAgent: string } = {
            surface: this.surface(),
            userAgent: navigator.userAgent,
        };
        return this.build ? { ...context, build: this.build } : context;
    }

    protected describeContext(context: QaapFeedbackContext): string {
        return [
            context.build ? nls.localize('theia/qaap/feedback/contextBuild', 'build {0}', context.build) : undefined,
            context.surface,
            context.userAgent,
        ].filter((part): part is string => !!part).join(' · ');
    }

    /** `desktop`, `phone` (a narrow viewport) or `web`. */
    protected surface(): string {
        if (isQaapDesktopShell()) {
            return 'desktop';
        }
        return matchesMobileNarrowViewport() ? 'phone' : 'web';
    }

    protected async loadBuild(): Promise<void> {
        try {
            const config = await this.loadConfig();
            this.build = config.build?.trim() || undefined;
        } catch {
            this.build = undefined;
        }
        this.renderContextLine();
    }

    /** Asks the server whether this user is an operator; anyone else keeps the form only. */
    protected async refreshInbox(): Promise<void> {
        try {
            const response = await fetch(QAAP_FEEDBACK_API_PATH, { credentials: 'include', headers: { Accept: 'application/json' } });
            if (response.ok) {
                const answer = await response.json() as QaapFeedbackListResponse;
                this.operator = answer.operator;
                this.entries = answer.operator ? answer.entries.slice() : [];
            }
        } catch {
            // Offline: the inbox stays hidden.
        }
        this.render();
    }

    protected async send(): Promise<void> {
        const text = this.text.trim();
        if (!text || this.sending) {
            return;
        }
        this.sending = true;
        this.notLinked = false;
        this.setStatus(nls.localize('theia/qaap/feedback/sending', 'Sending…'));
        this.renderSendState();
        const body: { kind: QaapFeedbackKind; text: string; context?: QaapFeedbackContext } = { kind: this.kind, text };
        if (this.includeContext) {
            body.context = this.contextPayload();
        }
        let message = nls.localize('theia/qaap/feedback/sendFailed', 'Could not send. Your text is still here; try again.');
        try {
            const response = await fetch(QAAP_FEEDBACK_API_PATH, {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
            });
            if (response.ok) {
                this.sending = false;
                this.sent = true;
                this.text = '';
                writeDraft('');
                this.setStatus('');
                this.render();
                return;
            }
            const answer = await readAnswer(response);
            if (response.status === 409 || answer.error === 'not_linked') {
                this.notLinked = true;
                message = nls.localize('theia/qaap/feedback/notLinked', 'Connect this app to your Qaaq account to send feedback.');
            } else if (response.status === 429) {
                message = answer.message ?? nls.localize('theia/qaap/feedback/rateLimited', 'You can send up to {0} messages per hour. Try again later.', QAAP_FEEDBACK_MAX_PER_LOGIN_PER_HOUR);
            }
        } catch {
            // Network failure: the text stays for another try.
        }
        this.sending = false;
        this.setStatus(message);
        this.render();
    }

    protected async toggleDone(entry: QaapFeedbackEntry): Promise<void> {
        if (this.togglingId) {
            return;
        }
        this.togglingId = entry.id;
        this.renderInbox();
        try {
            const response = await fetch(`${QAAP_FEEDBACK_API_PATH}/${encodeURIComponent(entry.id)}/done`, {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ done: entry.doneAt === undefined }),
            });
            if (response.ok) {
                const updated = await response.json() as QaapFeedbackEntry;
                this.entries = this.entries.map(existing => existing.id === updated.id ? updated : existing);
                this.receivedStatus!.textContent = '';
            } else {
                this.receivedStatus!.textContent = nls.localize('theia/qaap/feedback/inboxFailed', 'Could not update that message.');
            }
        } catch {
            this.receivedStatus!.textContent = nls.localize('theia/qaap/feedback/inboxFailed', 'Could not update that message.');
        }
        this.togglingId = undefined;
        this.render();
    }

    /** Closes the dialog and opens Settings on the cloud and devices section, where the link lives. */
    protected openSettings(): void {
        this.close();
        const commands = this.commands;
        if (commands) {
            void commands.executeCommand(QAAP_WORK_HUB_OPEN_SETTINGS_COMMAND, workHubSettingsSectionQuery('cloud-devices')).catch(() => undefined);
        }
    }
}

let sharedDialog: QaapFeedbackDialog | undefined;

/** Opens the one feedback dialog of this page (its unsent text survives closing it). */
export function openQaapFeedbackDialog(commands?: CommandRegistry): void {
    if (!sharedDialog) {
        sharedDialog = new QaapFeedbackDialog(commands);
    }
    sharedDialog.open(commands);
}
