// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import {
    applyQaapRemoteLiveStatus,
    type QaapRemoteLiveView,
} from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
import type { QaapHandoffDeviceSummary } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import type { QaapConversationHandoffState } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';

/**
 * Remote live control of a task the phone sent to a linked computer (`doc/qaap-move-to-device-handoff.md`): the state the
 * phone's transcript shows for it. WP6 renders this state; the rules that produce it live here and nowhere else.
 */

/** The phone waits this long for the computer's answer to a `remote-command` (the control plane holds it 20 s). */
export const QAAP_REMOTE_CLIENT_TIMEOUT_MS = 25_000;

/**
 * - `live`: the computer is online, accepts remote control and runs the task. Status line "Running on {PC}" when
 *   `handoff.live.running`, else "On {PC}"; with `waiting`: "Waiting for an answer on {PC}. Open Qaaq there.". Composer writable.
 * - `offline`: the computer did not poll recently. "{PC} is offline. Last update {time}." Composer read-only, draft kept.
 * - `outdated`: the computer runs an older Qaaq with no remote control. "Update Qaaq on {PC} to control this task from here." Read-only.
 * - `off`: the computer's switch "Accept tasks from my other devices" is off. "{PC} does not accept remote control." Read-only.
 * - `unlinked`: the computer is no longer linked to this account. "This computer is no longer linked." Read-only.
 */
export type QaapRemoteControlMode = 'live' | 'offline' | 'outdated' | 'off' | 'unlinked';

/** What the phone shows for one conversation (see {@link resolveQaapRemoteControlUiState}). */
export interface QaapRemoteControlUiState {
    readonly mode: QaapRemoteControlMode;
    /** The computer's name; absent when the computer is no longer linked. */
    readonly deviceName?: string;
    /** When the phone last received the computer's live state (`handoff.live.at`); absent before the first push. */
    readonly lastUpdateAt?: number;
    /** `true` only in `live` mode, when the turn waits for a person at the computer (an approval, a question or a secret). */
    readonly waiting?: boolean;
}

/**
 * The part of a conversation's handoff state the phone needs: a task moved to a computer has `movedToDevice`. `epoch` is
 * there because the status helper of the protocol reads the whole lease type; the summary always carries it.
 */
export type QaapRemoteControlHandoffView = Pick<QaapConversationHandoffState, 'state' | 'epoch' | 'movedToDevice' | 'live'>;

/** The part of a linked computer the phone needs (`remoteControl` is its last answer to `remote=1`). */
export type QaapRemoteControlDeviceView = Pick<QaapHandoffDeviceSummary, 'id' | 'deviceName' | 'online' | 'remoteControl'>;

/**
 * The computer's own marker for a task it runs for the phone (`remoteControl` on its conversation, shown in its summary).
 * Only the computer uses it: the phone's `lastMessageAt` drives the "Message from your other device" toast there.
 */
export interface QaapRemoteControlMarkerView {
    readonly requestId: string;
    readonly since: number;
    readonly lastMessageAt?: number;
    readonly lastPushedAt?: number;
}

/**
 * The remote control state of a conversation, or `undefined` when it is not one the phone controls remotely: no
 * `movedToDevice`, or its lease is not `local` (a promoted or returned conversation is an ordinary cloud one).
 *
 * `devices` is `undefined` until the cloud has answered the device list: nothing is decided then.
 *
 * Checked in this order, first match wins: not linked any more (`unlinked`), offline (`offline`), no remote control
 * capability (`outdated`), switch off as the computer last said (`off`), otherwise `live`.
 */
export function resolveQaapRemoteControlUiState(handoff: QaapRemoteControlHandoffView | undefined,
    devices: readonly QaapRemoteControlDeviceView[] | undefined): QaapRemoteControlUiState | undefined {
    if (!handoff || handoff.state !== 'local' || !handoff.movedToDevice || devices === undefined) {
        return undefined;
    }
    const device = devices.find(candidate => candidate.id === handoff.movedToDevice!.deviceId);
    if (!device) {
        return { mode: 'unlinked' };
    }
    const live = handoff.live;
    const deviceName = device.deviceName;
    if (!device.online) {
        return live ? { mode: 'offline', deviceName, lastUpdateAt: live.at } : { mode: 'offline', deviceName };
    }
    if (device.remoteControl !== true) {
        return live ? { mode: 'outdated', deviceName, lastUpdateAt: live.at } : { mode: 'outdated', deviceName };
    }
    if (live?.off === true) {
        return { mode: 'off', deviceName, lastUpdateAt: live.at };
    }
    const base: QaapRemoteControlUiState = live ? { mode: 'live', deviceName, lastUpdateAt: live.at } : { mode: 'live', deviceName };
    return live?.waiting === true ? { ...base, waiting: true } : base;
}

/** True when the phone may send a follow-up message: only in `live` mode. Everything else keeps the draft and says why. */
export function canQaapRemoteControlSend(state: QaapRemoteControlUiState | undefined): boolean {
    return state?.mode === 'live';
}

/** True when the phone may send a stop: only in `live` mode (stop works while the turn waits for an answer too). */
export function canQaapRemoteControlStop(state: QaapRemoteControlUiState | undefined): boolean {
    return state?.mode === 'live';
}

/**
 * Applies a `remote_live` push (or a patch from an offline transition) to a stored summary: the live state, and the status the
 * phone draws for it. A summary that was `streaming` only because of a live push goes back to `idle` when the push says the
 * task stopped running.
 */
export function withQaapRemoteLiveState<T extends { readonly status: string; readonly handoff?: QaapRemoteControlHandoffView }>(summary: T,
    live: QaapRemoteLiveView): T {
    if (!summary.handoff) {
        return summary;
    }
    const next = { ...summary, handoff: { ...summary.handoff, live } };
    const reset = summary.status === 'streaming' && !live.running ? { ...next, status: 'idle' } : next;
    return applyQaapRemoteLiveStatus(reset as T);
}

/**
 * A new command id for `remote-command`: a UUID made by the phone. Keep the same id for a retry of the same send; make a new
 * one for every new send. The control plane answers a repeated id without running it again.
 */
export function newQaapRemoteCommandId(): string {
    const randomUuid = globalThis.crypto?.randomUUID;
    if (typeof randomUuid === 'function') {
        return randomUuid.call(globalThis.crypto);
    }
    // Insecure contexts have no randomUUID: fill 16 random bytes and format them as a version 4 UUID.
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
