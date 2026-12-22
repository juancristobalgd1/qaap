// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { QaapCloudHandoffService } from '@theia/qaap-shared-core/lib/browser/qaap-cloud-handoff-service';
import { canOfferQaapBringBack, canOfferQaapMoveToCloud, describeQaapAutoHandoff } from '@theia/qaap-shared-core/lib/common/qaap-cloud-handoff-ui-model';
import type { MobileProjectsCardMenuItemOptions } from './mobile-projects-card-menu-ui';

/** The project a conversation belongs to, for "Remember for this project": its source repository (worktrees included). */
export function resolveCloudHandoffProjectKey(summary: Pick<QaapAgentConversationSummaryDTO, 'cwd' | 'parallelBaseCwd'>): string {
    return summary.parallelBaseCwd ?? summary.cwd;
}

/**
 * The conversation menu's handoff entry (`doc/qaap-cloud-handoff.md`, step 4): "Move to cloud" while the conversation
 * lives here (disabled during a turn), "Bring back" while it is in the cloud, a disabled progress label while this
 * window moves it, "Try again" for an interrupted move. `undefined` off the desktop app, with the flag off, and for
 * legacy Theia chats (they have no backend conversation to move).
 */
export function buildCloudHandoffMenuItem(service: QaapCloudHandoffService | undefined, summary: QaapAgentConversationSummaryDTO,
    onSelected: () => void = () => undefined): MobileProjectsCardMenuItemOptions | undefined {
    if (!service?.isAvailable() || summary.source === 'theia-chat') {
        return undefined;
    }
    const state = service.stateOf(summary);
    const move = (): void => {
        onSelected();
        void service.moveToCloud({ conversationId: summary.id, projectKey: resolveCloudHandoffProjectKey(summary), ...(summary.cwd ? { cwd: summary.cwd } : {}) });
    };
    if (state.inFlight) {
        return {
            label: state.phase === 'moving'
                ? nls.localize('qaap/handoff/menu/moving', 'Moving to the cloud…')
                : nls.localize('qaap/handoff/menu/returning', 'Bringing it back…'),
            iconClass: 'codicon-loading codicon-modifier-spin',
            disabled: true,
            onSelect: () => undefined,
        };
    }
    if (state.phase === 'local') {
        const streaming = !canOfferQaapMoveToCloud(state, summary.status);
        return {
            label: nls.localize('qaap/handoff/menu/move', 'Move to cloud'),
            iconClass: 'codicon-cloud-upload',
            disabled: streaming,
            title: streaming
                ? nls.localize('qaap/handoff/menu/moveWaitTitle', 'Wait for the current turn to finish, then move the conversation.')
                : nls.localize('qaap/handoff/menu/moveTitle', 'Continue this conversation in Qaaq cloud, with a copy of your working tree.'),
            onSelect: move,
        };
    }
    if (state.phase === 'moving' && state.auto) {
        // Parked by the automatic handoff until the cloud's answer is known: it settles by itself.
        return {
            label: describeQaapAutoHandoff(state) ?? '',
            iconClass: 'codicon-cloud-upload',
            disabled: true,
            onSelect: () => undefined,
        };
    }
    if (state.phase === 'moving') {
        return {
            label: nls.localize('qaap/handoff/menu/retryMove', 'Retry moving to cloud'),
            iconClass: 'codicon-cloud-upload',
            title: nls.localize('qaap/handoff/menu/retryMoveTitle', 'The move was interrupted. Try again: it continues where it stopped.'),
            onSelect: move,
        };
    }
    return {
        label: state.auto ? nls.localize('qaap/handoff/menu/bringBackNow', 'Bring back now') : nls.localize('qaap/handoff/bringBack', 'Bring back'),
        iconClass: 'codicon-cloud-download',
        disabled: !canOfferQaapBringBack(state),
        title: nls.localize('qaap/handoff/menu/bringBackTitle', 'Bring this conversation and the cloud\'s work back to this computer.'),
        onSelect: () => {
            onSelected();
            void service.bringBack(summary.id);
        },
    };
}

/** Small badge on a conversation row (sessions sidebar, Work Hub list). */
export const QAAP_CLOUD_HANDOFF_ROW_BADGE_CLASS = 'qaap-cloud-handoff-row-badge';
/** The computer-name badge of a task that runs on a linked computer (the phone and the web). */
export const QAAP_COMPUTER_ROW_BADGE_CLASS = 'theia-mobile-projects-task-computer';

/**
 * A task running on a linked computer that the phone controls: a computer icon titled "On <name>". `undefined` for an
 * ordinary conversation, or when the cloud has not answered the device list yet.
 */
export function createComputerRowBadge(service: QaapCloudHandoffService | undefined,
    summary: Pick<QaapAgentConversationSummaryDTO, 'id' | 'handoff'> | undefined, doc: Document = document): HTMLElement | undefined {
    if (!service || !summary) {
        return undefined;
    }
    const control = service.remoteControlOf({ handoff: summary.handoff });
    if (!control || control.mode === 'unlinked') {
        return undefined;
    }
    const name = control.deviceName ?? nls.localize('qaap/handoff/device/yourComputer', 'your computer');
    const label = nls.localize('qaap/handoff/rowBadge/onComputer', 'On {0}', name);
    const badge = doc.createElement('span');
    badge.className = `codicon codicon-device-desktop ${QAAP_COMPUTER_ROW_BADGE_CLASS}`;
    badge.title = label;
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', label);
    return badge;
}

/**
 * The cloud badge of a conversation row while it lives in Qaaq cloud (or travels): it never changes how rows are
 * grouped (a handoff never creates a project card). `undefined` off the desktop app, with the flag off, or while the
 * conversation is local.
 */
export function createCloudHandoffRowBadge(service: QaapCloudHandoffService | undefined,
    summary: Pick<QaapAgentConversationSummaryDTO, 'id' | 'handoff'> | undefined, doc: Document = document): HTMLElement | undefined {
    if (!service?.isAvailable() || !summary) {
        return undefined;
    }
    const state = service.stateOf(summary);
    if (state.phase === 'local') {
        return undefined;
    }
    const badge = doc.createElement('span');
    badge.className = `codicon ${state.phase === 'cloud' ? 'codicon-cloud' : state.phase === 'moving' ? 'codicon-cloud-upload' : 'codicon-cloud-download'} ${QAAP_CLOUD_HANDOFF_ROW_BADGE_CLASS}`;
    const label = describeQaapAutoHandoff(state) ?? (state.phase === 'cloud'
        ? nls.localize('qaap/handoff/rowBadge/cloud', 'Running in Qaaq cloud')
        : state.phase === 'moving'
            ? nls.localize('qaap/handoff/rowBadge/moving', 'Moving to Qaaq cloud')
            : nls.localize('qaap/handoff/rowBadge/returning', 'Coming back from Qaaq cloud'));
    badge.title = label;
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', label);
    return badge;
}
