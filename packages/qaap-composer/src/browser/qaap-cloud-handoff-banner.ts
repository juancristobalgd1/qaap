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

/** Banner at the top of an open conversation's transcript while it lives in (or travels to / from) Qaaq cloud. */
export const QAAP_CLOUD_HANDOFF_BANNER_CLASS = 'qaap-cloud-handoff-banner';
/** Set on the sticky composer column while the conversation cannot take turns on this computer. */
export const QAAP_CLOUD_HANDOFF_READONLY_CLASS = 'qaap-mod-handoff-readonly';
/** Composer controls made inert while the conversation lives on the other side (picker, attachments, Send…). */
export const QAAP_CLOUD_HANDOFF_LOCKED_CONTROLS_SELECTOR = '.theia-mobile-projects-sticky-composer-controls-row, .theia-mobile-projects-sticky-composer-input-actions';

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
    /** `undefined` (handoff unavailable) or `local` (without `returnedToDesktop`): no banner. */
    readonly state: QaapCloudHandoffUiState | undefined;
}

function bannerKey(conversationId: string, state: QaapCloudHandoffUiState, hasPhoneAction: boolean, hasDraft: boolean): string {
    return `${conversationId}|${state.phase}|${state.inFlight ? 1 : 0}|${state.returnedToDesktop ? 1 : 0}|${state.auto?.reason ?? 0}|${state.movingToDevice ? state.movingToDevice.deviceName ?? '?' : 0}|${hasPhoneAction ? 1 : 0}|${hasDraft ? 1 : 0}`;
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
    if (!state || (state.phase === 'local' && !state.returnedToDesktop)) {
        existing?.remove();
        return undefined;
    }
    const key = bannerKey(options.conversationId, state, !!options.onContinueOnPhone, !!options.onCopyDraft);
    if (existing?.dataset.handoffKey === key) {
        return existing;
    }
    const doc = options.anchor.ownerDocument;
    const banner = doc.createElement('div');
    const phaseClass = state.returnedToDesktop ? 'qaap-mod-returned-desktop' : `qaap-mod-${state.phase}`;
    banner.className = `${QAAP_CLOUD_HANDOFF_BANNER_CLASS} ${phaseClass}${state.inFlight ? ' qaap-mod-in-flight' : ''}${state.auto ? ' qaap-mod-auto' : ''}`;
    banner.dataset.handoffKey = key;
    banner.setAttribute('role', 'status');
    banner.setAttribute('aria-live', 'polite');

    const icon = doc.createElement('span');
    icon.setAttribute('aria-hidden', 'true');
    const text = doc.createElement('span');
    text.className = 'qaap-cloud-handoff-banner-text';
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

    if (state.returnedToDesktop) {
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
export function applyQaapCloudHandoffComposerReadOnly(column: HTMLElement, state: QaapCloudHandoffUiState | undefined): void {
    const readOnly = !!state && isQaapCloudHandoffComposerReadOnly(state);
    const reason = !readOnly ? '' : state?.returnedToDesktop ? 'desktop' : state?.movingToDevice ? `moving:${state.movingToDevice.deviceName ?? ''}` : 'cloud';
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
    if (readOnly && send) {
        send.disabled = true;
    }
    const wasReadOnly = column.classList.contains(QAAP_CLOUD_HANDOFF_READONLY_CLASS);
    const prevReason = column.dataset.qaapHandoffReadonlyReason ?? '';
    if (readOnly === wasReadOnly && reason === prevReason) {
        return;
    }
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
        input.placeholder = state?.movingToDevice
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
    } else {
        input.placeholder = input.dataset.qaapHandoffPlaceholder ?? input.placeholder;
        input.setAttribute('aria-label', input.placeholder);
        delete input.dataset.qaapHandoffPlaceholder;
        input.disabled = false;
    }
}
