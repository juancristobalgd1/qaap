// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import {
    canOfferQaapBringBack,
    describeQaapAutoHandoff,
    isQaapCloudHandoffComposerReadOnly,
    type QaapCloudHandoffUiState,
} from '@theia/qaap-shared-core/lib/common/qaap-cloud-handoff-ui-model';
import type { QaapRemoteControlUiState } from '@theia/qaap-shared-core/lib/common/qaap-remote-control-ui-model';

/** Banner at the top of an open conversation's transcript while it lives in (or travels to / from) Qaaq cloud. */
export const QAAP_CLOUD_HANDOFF_BANNER_CLASS = 'qaap-cloud-handoff-banner';
/** Set on the sticky composer column while the conversation cannot take turns on this computer. */
export const QAAP_CLOUD_HANDOFF_READONLY_CLASS = 'qaap-mod-handoff-readonly';
/** Set on the sticky composer column while a task on a linked computer takes follow-ups from the phone (remote live). */
export const QAAP_CLOUD_HANDOFF_REMOTE_CLASS = 'qaap-mod-handoff-remote';

/** What the phone shows of a task that runs on a linked computer: the computer's state and whether its turn runs. */
export interface QaapRemoteStatusView {
    readonly control: QaapRemoteControlUiState;
    /** `handoff.live.running`: the turn runs on the computer right now. */
    readonly running: boolean;
}

/**
 * The one-line status of a task on a linked computer (`doc/qaap-remote-live-control.md` §5): the banner text and, when the
 * composer is locked, its placeholder. Times are shown in the phone's own locale.
 */
export function describeQaapRemoteStatus(view: QaapRemoteStatusView): string {
    const control = view.control;
    const computer = control.deviceName ?? nls.localize('qaap/handoff/device/yourComputer', 'your computer');
    if (control.mode === 'live') {
        if (control.waiting) {
            return nls.localize('qaap/handoff/remote/waiting', 'Waiting for an answer on {0}. Open Qaaq there.', computer);
        }
        return view.running
            ? nls.localize('qaap/handoff/remote/running', 'Running on {0}', computer)
            : nls.localize('qaap/handoff/remote/on', 'On {0}', computer);
    }
    if (control.mode === 'offline') {
        return control.lastUpdateAt !== undefined
            ? nls.localize('qaap/handoff/remote/offlineSince', '{0} is offline. Last update {1}.', computer,
                new Date(control.lastUpdateAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }))
            : nls.localize('qaap/handoff/remote/offline', '{0} is offline.', computer);
    }
    if (control.mode === 'outdated') {
        return nls.localize('qaap/handoff/remote/outdated', 'Update Qaaq on {0} to control this task from here.', computer);
    }
    if (control.mode === 'off') {
        return nls.localize('qaap/handoff/remote/off', '{0} does not accept remote control.', computer);
    }
    return nls.localize('qaap/handoff/remote/unlinked', 'This computer is no longer linked.');
}
/** Composer controls made inert while the conversation lives on the other side (picker, attachments, Send…). */
export const QAAP_CLOUD_HANDOFF_LOCKED_CONTROLS_SELECTOR = '.theia-mobile-projects-sticky-composer-controls-row, .theia-mobile-projects-sticky-composer-input-actions';
/** Every control a remote follow-up leaves inert (Send is kept by {@link QAAP_SEND_SELECTOR}). */
const QAAP_REMOTE_INERT_CONTROLS_SELECTOR = 'button, input, select, [role="button"], [tabindex]';
const QAAP_SEND_SELECTOR = '.theia-mobile-projects-sticky-composer-send';

export interface QaapCloudHandoffBannerActions {
    readonly onBringBack: () => void;
    /** Retries an interrupted move (the backend settles it from the cloud lease or replays it). */
    readonly onRetryMove: () => void;
    readonly onOpenWeb: () => void;
    /** Opens the "Continue on phone" QR + deep-link dialog for this moved conversation. */
    readonly onContinueOnPhone?: () => void;
    /**
     * The composer still holds text the user typed (before the lock, or a send the lock refused): the banner offers
     * "Copy your draft" so it is never lost. Never sent anywhere.
     */
    readonly onCopyDraft?: () => void;
}

export interface QaapCloudHandoffBannerOptions extends QaapCloudHandoffBannerActions {
    /** The transcript message host: the banner sits right above it. */
    readonly anchor: HTMLElement;
    readonly conversationId: string;
    /** `undefined` (handoff unavailable) or `local` (without `returnedToDesktop`): no banner, unless `remote` is set. */
    readonly state: QaapCloudHandoffUiState | undefined;
    /** A task on a linked computer: its status line replaces the cloud banner. */
    readonly remote?: QaapRemoteStatusView;
}

function bannerKey(conversationId: string, state: QaapCloudHandoffUiState, hasPhoneAction: boolean, hasDraft: boolean, remoteText: string): string {
    return `${conversationId}|${state.phase}|${state.inFlight ? 1 : 0}|${state.returnedToDesktop ? 1 : 0}|${state.auto?.reason ?? 0}|${state.movingToDevice ? state.movingToDevice.deviceName ?? '?' : 0}|${hasPhoneAction ? 1 : 0}|${hasDraft ? 1 : 0}|${remoteText}`;
}

/**
 * Shows, updates or removes the handoff banner above `anchor`:
 * - desktop, moved automatically (the computer slept): "Moved to the cloud when this computer slept" while it settles, then
 *   "Finishing in the cloud — comes back automatically" with "Bring back now";
 * - desktop, in the cloud: "Running in the cloud · Continue on phone · Open on qaaq.dev" with a primary "Bring back";
 * - desktop, moving / returning (this window): a spinner and a label, no actions;
 * - desktop, interrupted move / return: what happened and "Try again";
 * - web/mobile, returned to desktop: "Back on your computer — continue in the Qaap desktop app…".
 * Re-renders only when the conversation or its state changes.
 */
export function syncQaapCloudHandoffBanner(options: QaapCloudHandoffBannerOptions): HTMLElement | undefined {
    const parent = options.anchor.parentElement;
    if (!parent) {
        return undefined;
    }
    const existing = Array.from(parent.children).find((child): child is HTMLElement => child.classList.contains(QAAP_CLOUD_HANDOFF_BANNER_CLASS));
    const state = options.state;
    if (!state || (state.phase === 'local' && !state.returnedToDesktop && !options.remote)) {
        existing?.remove();
        return undefined;
    }
    const remoteText = options.remote ? describeQaapRemoteStatus(options.remote) : '';
    const key = bannerKey(options.conversationId, state, !!options.onContinueOnPhone, !!options.onCopyDraft, remoteText);
    if (existing?.dataset.handoffKey === key) {
        return existing;
    }
    const doc = options.anchor.ownerDocument;
    const banner = doc.createElement('div');
    const phaseClass = options.remote ? 'qaap-mod-remote' : state.returnedToDesktop ? 'qaap-mod-returned-desktop' : `qaap-mod-${state.phase}`;
    banner.className = `${QAAP_CLOUD_HANDOFF_BANNER_CLASS} ${phaseClass}${state.inFlight ? ' qaap-mod-in-flight' : ''}${state.auto ? ' qaap-mod-auto' : ''}`;
    banner.dataset.handoffKey = key;
    banner.setAttribute('role', 'status');
    banner.setAttribute('aria-live', 'polite');

    const icon = doc.createElement('span');
    icon.setAttribute('aria-hidden', 'true');
    const text = doc.createElement('span');
    text.className = 'qaap-cloud-handoff-banner-text';
    let activity: HTMLElement | undefined;
    const actions = doc.createElement('div');
    actions.className = 'qaap-cloud-handoff-banner-actions';

    const button = (label: string, className: string, onClick: () => void, primary = false): HTMLButtonElement => {
        const element = doc.createElement('button');
        element.type = 'button';
        element.className = `theia-button ${primary ? 'main' : 'secondary'} qaap-cloud-handoff-banner-action ${className}`;
        element.textContent = label;
        element.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            onClick();
        });
        return element;
    };
    const openWeb = (): HTMLButtonElement => {
        const link = button(nls.localize('qaap/handoff/banner/openWeb', 'Open on qaaq.dev'), 'qaap-cloud-handoff-banner-open', options.onOpenWeb);
        link.classList.remove('theia-button', 'secondary');
        link.classList.add('qaap-cloud-handoff-banner-link');
        return link;
    };
    const continueOnPhone = (): HTMLButtonElement | undefined => {
        if (!options.onContinueOnPhone) {
            return undefined;
        }
        const phoneBtn = button(
            nls.localize('qaap/handoff/banner/continueOnPhone', 'Continue on phone'),
            'qaap-cloud-handoff-banner-phone',
            options.onContinueOnPhone,
        );
        const glyph = doc.createElement('span');
        glyph.className = 'codicon codicon-device-mobile';
        glyph.setAttribute('aria-hidden', 'true');
        phoneBtn.prepend(glyph);
        return phoneBtn;
    };

    if (options.remote) {
        // One discreet status line: no actions, the composer says the rest. A running task adds a small spinner (stilled
        // under reduced motion in CSS), so the line reads as live without a second control.
        icon.className = 'codicon codicon-device-desktop';
        text.textContent = remoteText;
        if (options.remote.control.mode === 'live' && options.remote.running && !options.remote.control.waiting) {
            banner.classList.add('qaap-mod-running');
            activity = doc.createElement('span');
            activity.className = 'codicon codicon-loading codicon-modifier-spin qaap-cloud-handoff-banner-activity';
            activity.setAttribute('aria-hidden', 'true');
        }
    } else if (state.returnedToDesktop) {
        icon.className = 'codicon codicon-device-desktop';
        text.textContent = nls.localize(
            'qaap/handoff/banner/returnedToDesktop',
            'Back on your computer — continue in the Qaap desktop app, or move it back to the cloud from there.',
        );
    } else if (state.inFlight) {
        icon.className = 'codicon codicon-loading codicon-modifier-spin';
        text.textContent = state.movingToDevice
            ? describeMovingToDevice(state)
            : state.phase === 'moving'
            ? nls.localize('qaap/handoff/banner/moving', 'Moving to the cloud…')
            : nls.localize('qaap/handoff/banner/returning', 'Bringing it back to this computer…');
    } else if (state.phase === 'cloud') {
        icon.className = 'codicon codicon-cloud';
        text.textContent = describeQaapAutoHandoff(state) ?? nls.localize('qaap/handoff/banner/inQaaqCloud', 'Running in Qaaq cloud');
        if (options.onCopyDraft) {
            actions.append(button(nls.localize('qaap/handoff/banner/copyDraft', 'Copy your draft'), 'qaap-cloud-handoff-banner-copy-draft', options.onCopyDraft));
        }
        const phoneBtn = continueOnPhone();
        if (phoneBtn) {
            actions.append(phoneBtn);
        }
        actions.append(
            button(nls.localize('qaap/handoff/banner/openInCloud', 'Open in cloud'), 'qaap-cloud-handoff-banner-open', options.onOpenWeb),
            button(state.auto
                ? nls.localize('qaap/handoff/banner/bringBackNow', 'Bring back now')
                : nls.localize('qaap/handoff/banner/bringBackToMac', 'Bring back to this Mac'),
            'qaap-cloud-handoff-banner-bring-back', options.onBringBack, true),
        );
    } else if (state.phase === 'moving' && state.auto) {
        // Settles by itself once the computer reaches the cloud again: nothing to retry by hand.
        icon.className = 'codicon codicon-cloud-upload';
        text.textContent = describeQaapAutoHandoff(state) ?? '';
    } else if (state.phase === 'moving') {
        icon.className = 'codicon codicon-warning';
        text.textContent = nls.localize('qaap/handoff/banner/moveInterrupted',
            'The move to the cloud was interrupted. Try again: it continues where it stopped.');
        actions.append(button(nls.localize('qaap/handoff/retry', 'Try again'), 'qaap-cloud-handoff-banner-retry', options.onRetryMove, true));
    } else {
        icon.className = 'codicon codicon-warning';
        text.textContent = nls.localize('qaap/handoff/banner/returnInterrupted',
            'Bringing it back was interrupted. Try again: it continues where it stopped.');
        if (canOfferQaapBringBack(state)) {
            actions.append(openWeb(), button(nls.localize('qaap/handoff/retry', 'Try again'), 'qaap-cloud-handoff-banner-retry', options.onBringBack, true));
        }
    }
    banner.append(icon, text);
    if (activity) {
        banner.append(activity);
    }
    if (actions.childElementCount > 0) {
        banner.append(actions);
    }
    if (existing) {
        existing.replaceWith(banner);
    } else {
        parent.insertBefore(banner, options.anchor);
    }
    return banner;
}

/** "Moving to <device>…" for a move requested from the phone (the conversation is still in the cloud). */
function describeMovingToDevice(state: QaapCloudHandoffUiState): string {
    return nls.localize('qaap/handoff/device/pillMoving', 'Moving to {0}…',
        state.movingToDevice?.deviceName ?? nls.localize('qaap/handoff/device/yourComputer', 'your computer'));
}

/**
 * Makes the sticky composer read-only while the conversation lives on the other side or travels:
 * the input is disabled and its placeholder says why; the original placeholder comes back when local.
 */
export function applyQaapCloudHandoffComposerReadOnly(column: HTMLElement, state: QaapCloudHandoffUiState | undefined,
    remote?: QaapRemoteStatusView, remotePending = false): void {
    // A task on a linked computer has three states: live (follow-ups go to the computer), locked (the computer's status is
    // the placeholder), and pending (the device list has not arrived: locked, never a writable copy of an unknown task).
    const remoteCase = !!remote || remotePending;
    const remoteLive = remote?.control.mode === 'live';
    const readOnly = remoteCase ? !remoteLive : !!state && isQaapCloudHandoffComposerReadOnly(state);
    const reason = remoteCase
        ? (remoteLive ? '' : `remote:${remote?.control.mode ?? 'pending'}`)
        : !readOnly ? '' : state?.returnedToDesktop ? 'desktop' : state?.movingToDevice ? `moving:${state.movingToDevice.deviceName ?? ''}` : 'cloud';
    const input = column.querySelector<HTMLTextAreaElement>('textarea.theia-mobile-projects-sticky-composer-input');
    const send = column.querySelector<HTMLButtonElement>('.theia-mobile-projects-sticky-composer-send');
    // Model picker, attachments, approvals and Send: inert while locked (no clicks, no focus), live again when local.
    // Re-applied on every sync, so a control row the composer rebuilt meanwhile is covered too.
    for (const controls of Array.from(column.querySelectorAll<HTMLElement>(QAAP_CLOUD_HANDOFF_LOCKED_CONTROLS_SELECTOR))) {
        controls.toggleAttribute('inert', readOnly);
        if (readOnly) {
            controls.setAttribute('aria-disabled', 'true');
        } else {
            controls.removeAttribute('aria-disabled');
        }
    }
    // Remote live: the rows stay live so Send and Stop work, but every control in them except Send is inert, because a
    // follow-up on a computer takes no model, approval, attachment or queue choice. Inert is set per control, not per row,
    // since a row that holds Send cannot be made inert as a whole.
    // Only what this function made inert is released again: another part of the composer may set `inert` on its own.
    for (const control of Array.from(column.querySelectorAll<HTMLElement>(QAAP_REMOTE_INERT_CONTROLS_SELECTOR))) {
        if (remoteLive && !control.matches(QAAP_SEND_SELECTOR)) {
            control.setAttribute('inert', '');
            control.dataset.qaapRemoteInert = 'true';
        } else if (control.dataset.qaapRemoteInert === 'true') {
            control.removeAttribute('inert');
            delete control.dataset.qaapRemoteInert;
        }
    }
    if (readOnly && send) {
        send.disabled = true;
    }
    column.classList.toggle(QAAP_CLOUD_HANDOFF_REMOTE_CLASS, remoteLive);
    column.classList.toggle(QAAP_CLOUD_HANDOFF_READONLY_CLASS, readOnly);
    if (reason) {
        column.dataset.qaapHandoffReadonlyReason = reason;
    } else {
        delete column.dataset.qaapHandoffReadonlyReason;
    }
    if (!input) {
        return;
    }
    if (readOnly) {
        if (input.dataset.qaapHandoffPlaceholder === undefined) {
            input.dataset.qaapHandoffPlaceholder = input.placeholder;
        }
        input.placeholder = remoteCase
            ? (remote ? describeQaapRemoteStatus(remote) : nls.localize('qaap/handoff/remote/checking', 'Checking the computer that runs this task…'))
            : state?.movingToDevice
            ? describeMovingToDevice(state)
            : state?.returnedToDesktop
            ? nls.localize('qaap/handoff/composerReturnedDesktop',
                'This conversation is back on your computer. Move it to the cloud from your desktop app to continue here.')
            : nls.localize('qaap/handoff/composerInQaaqCloud',
                'This conversation is in Qaaq cloud. Bring it back to this Mac to continue here.');
        input.setAttribute('aria-label', input.placeholder);
        input.disabled = true;
        if (send) {
            send.disabled = true;
        }
    } else if (remoteLive) {
        if (input.dataset.qaapHandoffPlaceholder === undefined) {
            input.dataset.qaapHandoffPlaceholder = input.placeholder;
        }
        input.placeholder = nls.localize('qaap/handoff/remote/placeholder', 'Message {0}…', remote?.control.deviceName ?? nls.localize('qaap/handoff/device/yourComputer', 'your computer'));
        input.setAttribute('aria-label', input.placeholder);
        input.disabled = false;
    } else {
        input.placeholder = input.dataset.qaapHandoffPlaceholder ?? input.placeholder;
        input.setAttribute('aria-label', input.placeholder);
        delete input.dataset.qaapHandoffPlaceholder;
        input.disabled = false;
    }
}
