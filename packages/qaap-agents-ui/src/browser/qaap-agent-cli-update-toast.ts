// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * T3-inspired floating toast for agent CLI updates: provider logo + download badge,
 * title/subtitle, Later (dismiss for this version) and Update (install), and an X dismiss control.
 * Only one toast is mounted at a time; `pendingCount` groups the other outdated CLIs into the title.
 *
 * When nobody interacts with it for a while the card folds into a compact chip in the same corner.
 * Folding is passive: it never calls `onDismiss` or `onCancel`, so the update stays available.
 * Clicking the chip re-expands the card; only the explicit X (on the card or the chip) dismisses.
 */

import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { nls } from '@theia/core/lib/common/nls';
import { appendAgentBrandIcon } from '@theia/qaap-shared-core/lib/common/qaap-agent-branding';
import type { QaapAgentCliUpdateInfo } from '../common/qaap-agent-cli-update';

/** Idle time (no hover, no focus) before the full card folds into the chip. */
const COLLAPSE_DELAY_MS = 8000;

export interface QaapAgentCliUpdateToastHandlers {
    /** "Later": dismiss for this version and snooze. */
    readonly onCancel: () => void;
    readonly onUpdate: () => void;
    /** Explicit X (card or chip): dismiss and snooze. Never called by the passive timeout. */
    readonly onDismiss: () => void;
}

export interface QaapAgentCliUpdateToastOptions {
    /** Outdated CLIs still waiting (including this one). Above 1 the title groups them. */
    readonly pendingCount?: number;
}

export interface QaapAgentCliUpdateToastController {
    readonly root: HTMLElement;
    setUpdating(updating: boolean): void;
    dispose(): void;
}

/** Mount (or replace) the agent-CLI update toast on `document.body`. */
export function showAgentCliUpdateToast(
    info: QaapAgentCliUpdateInfo,
    handlers: QaapAgentCliUpdateToastHandlers,
    options: QaapAgentCliUpdateToastOptions = {},
): QaapAgentCliUpdateToastController {
    document.querySelectorAll('.qaap-agent-cli-update-toast').forEach(node => node.remove());
    const pendingCount = options.pendingCount ?? 1;

    const root = document.createElement('div');
    root.className = 'qaap-agent-cli-update-toast';
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');
    root.dataset.agentId = info.id;

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'qaap-agent-cli-update-toast-close';
    close.title = nls.localize('qaap/agentCliUpdate/dismiss', 'Dismiss');
    close.setAttribute('aria-label', close.title);
    const closeIcon = document.createElement('span');
    closeIcon.className = 'codicon codicon-close';
    closeIcon.setAttribute('aria-hidden', 'true');
    close.append(closeIcon);
    close.addEventListener('click', () => handlers.onDismiss());
    root.append(close);

    const body = document.createElement('div');
    body.className = 'qaap-agent-cli-update-toast-body';

    const media = document.createElement('div');
    media.className = 'qaap-agent-cli-update-toast-media';
    const logo = document.createElement('span');
    logo.className = 'qaap-agent-cli-update-toast-logo';
    if (!appendAgentBrandIcon(logo, info.id, 'md')) {
        logo.classList.add('qaap-mod-fallback');
        logo.textContent = info.label.slice(0, 1).toUpperCase();
    }
    media.append(logo);
    const badge = document.createElement('span');
    badge.className = 'qaap-agent-cli-update-toast-badge';
    badge.setAttribute('aria-hidden', 'true');
    const badgeIcon = document.createElement('span');
    badgeIcon.className = 'codicon codicon-desktop-download';
    badge.append(badgeIcon);
    media.append(badge);
    body.append(media);

    const text = document.createElement('div');
    text.className = 'qaap-agent-cli-update-toast-text';
    const title = document.createElement('div');
    title.className = 'qaap-agent-cli-update-toast-title';
    title.textContent = pendingCount > 1
        ? nls.localize('qaap/agentCliUpdate/titleMany', '{0} CLI updates available', pendingCount)
        : nls.localize(
            'qaap/agentCliUpdate/title',
            'Update Available: {0} v{1}',
            info.label,
            info.latestVersion,
        );
    text.append(title);
    const subtitle = document.createElement('div');
    subtitle.className = 'qaap-agent-cli-update-toast-subtitle';
    subtitle.textContent = pendingCount > 1
        ? nls.localize(
            'qaap/agentCliUpdate/subtitleMany',
            'Starting with {0} v{1}. Later hides these notices for this version.',
            info.label,
            info.latestVersion,
        )
        : nls.localize(
            'qaap/agentCliUpdate/subtitle',
            'Install the update now, or choose Later to hide this notice for this version.',
        );
    text.append(subtitle);
    body.append(text);
    root.append(body);

    const actions = document.createElement('div');
    actions.className = 'qaap-agent-cli-update-toast-actions';

    // Non-destructive dismissal sits apart from the install action (left vs right).
    const laterBtn = document.createElement('button');
    laterBtn.type = 'button';
    laterBtn.className = 'qaap-agent-cli-update-toast-action qaap-mod-later';
    laterBtn.textContent = nls.localize('qaap/agentCliUpdate/later', 'Later');
    laterBtn.addEventListener('click', () => handlers.onCancel());
    actions.append(laterBtn);

    const updateBtn = document.createElement('button');
    updateBtn.type = 'button';
    updateBtn.className = 'qaap-agent-cli-update-toast-action qaap-mod-primary';
    updateBtn.textContent = nls.localize('qaap/agentCliUpdate/update', 'Update');
    updateBtn.addEventListener('click', () => handlers.onUpdate());
    actions.append(updateBtn);
    root.append(actions);

    // Collapsed state: a chip in the same root. Hidden with CSS while the full card is shown.
    const chipWrap = document.createElement('div');
    chipWrap.className = 'qaap-agent-cli-update-toast-chip-wrap';
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'qaap-agent-cli-update-toast-chip';
    chip.setAttribute('aria-label', nls.localize('qaap/agentCliUpdate/chipShow', 'CLI updates available — show'));
    chip.setAttribute('aria-expanded', 'false');
    const chipLogo = document.createElement('span');
    chipLogo.className = 'qaap-agent-cli-update-toast-chip-logo';
    if (!appendAgentBrandIcon(chipLogo, info.id, 'sm')) {
        chipLogo.classList.add('qaap-mod-fallback');
        chipLogo.textContent = info.label.slice(0, 1).toUpperCase();
    }
    chip.append(chipLogo);
    const chipLabel = document.createElement('span');
    chipLabel.className = 'qaap-agent-cli-update-toast-chip-label';
    chipLabel.textContent = pendingCount > 1
        ? nls.localize('qaap/agentCliUpdate/chipMany', '{0} updates', pendingCount)
        : nls.localize('qaap/agentCliUpdate/chipOne', 'Update {0}', info.label);
    chip.append(chipLabel);
    chip.addEventListener('click', () => expand());
    chipWrap.append(chip);

    const chipClose = document.createElement('button');
    chipClose.type = 'button';
    chipClose.className = 'qaap-agent-cli-update-toast-chip-close';
    chipClose.title = nls.localize('qaap/agentCliUpdate/dismiss', 'Dismiss');
    chipClose.setAttribute('aria-label', chipClose.title);
    const chipCloseIcon = document.createElement('span');
    chipCloseIcon.className = 'codicon codicon-close';
    chipCloseIcon.setAttribute('aria-hidden', 'true');
    chipClose.append(chipCloseIcon);
    chipClose.addEventListener('click', () => handlers.onDismiss());
    chipWrap.append(chipClose);
    root.append(chipWrap);

    document.body.append(root);

    // Timers run on the toast's own document window (jsdom-safe, see jsdom timer-leak notes).
    const view = root.ownerDocument.defaultView ?? window;
    let collapseTimer: number | undefined;
    let collapsed = false;
    let pointerInside = false;

    const clearCollapse = (): void => {
        if (collapseTimer !== undefined) {
            view.clearTimeout(collapseTimer);
            collapseTimer = undefined;
        }
    };
    const scheduleCollapse = (): void => {
        clearCollapse();
        if (
            !collapsed
            && !pointerInside
            && !root.classList.contains('qaap-mod-updating')
            && !root.contains(root.ownerDocument.activeElement)
        ) {
            collapseTimer = view.setTimeout(() => collapse(), COLLAPSE_DELAY_MS);
        }
    };
    /** Passive fold into the chip: no dismissal, no snooze. */
    const collapse = (): void => {
        collapseTimer = undefined;
        collapsed = true;
        root.classList.add('qaap-mod-collapsed');
        chip.setAttribute('aria-expanded', 'false');
    };
    /** Re-expand the card and restart the idle timer. Keyboard users keep their place on Update. */
    const expand = (): void => {
        if (!collapsed) {
            return;
        }
        const hadChipFocus = root.ownerDocument.activeElement === chip;
        collapsed = false;
        root.classList.remove('qaap-mod-collapsed');
        chip.setAttribute('aria-expanded', 'true');
        if (hadChipFocus && !updateBtn.disabled) {
            updateBtn.focus();
        }
        scheduleCollapse();
    };

    root.addEventListener('pointerenter', () => {
        pointerInside = true;
        clearCollapse();
    });
    root.addEventListener('pointerleave', () => {
        pointerInside = false;
        scheduleCollapse();
    });
    root.addEventListener('focusin', clearCollapse);
    root.addEventListener('focusout', scheduleCollapse);
    scheduleCollapse();

    // The toast is mounted at body level, while the composer is a separate
    // fixed layer. Track the composer's top edge so the notification never
    // obscures the primary input surface on desktop or when the viewport
    // changes height.
    const updatePosition = (): void => {
        const composer = MobileSnackbar.findVisibleStickyComposer();
        const composerTop = composer?.getBoundingClientRect().top;
        const lift = composerTop === undefined
            ? 0
            : Math.max(0, window.innerHeight - composerTop + 12);
        root.style.setProperty('--qaap-agent-cli-update-toast-composer-lift', `${Math.round(lift)}px`);
    };
    updatePosition();
    window.addEventListener('resize', updatePosition, { passive: true });
    const composer = MobileSnackbar.findVisibleStickyComposer();
    const resizeObserver = typeof ResizeObserver === 'undefined' || !composer
        ? undefined
        : new ResizeObserver(updatePosition);
    resizeObserver?.observe(composer!);

    return {
        root,
        setUpdating(updating: boolean): void {
            clearCollapse();
            root.classList.toggle('qaap-mod-updating', updating);
            updateBtn.disabled = updating;
            // Later stays enabled so the user can dismiss even while an update is in flight.
            updateBtn.textContent = updating
                ? nls.localize('qaap/agentCliUpdate/updating', 'Updating…')
                : nls.localize('qaap/agentCliUpdate/update', 'Update');
        },
        dispose(): void {
            clearCollapse();
            resizeObserver?.disconnect();
            window.removeEventListener('resize', updatePosition);
            root.remove();
        },
    };
}
