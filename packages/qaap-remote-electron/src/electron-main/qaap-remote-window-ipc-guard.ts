// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { QaapIpcEventLike, QaapRemoteWindowIpcPolicy } from './qaap-remote-window-ipc-policy';
import { QaapRemoteWindowSystemOpener } from './qaap-remote-window-system-opener';

/** A listener of `ipcMain.on` (send / sendSync): `event.returnValue` answers a synchronous caller. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type IpcListener = (event: any, ...args: any[]) => void;
/** A handler of `ipcMain.handle` (invoke). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type IpcHandler = (event: any, ...args: any[]) => unknown;

/** The two registration methods of Electron's `ipcMain` that Theia's main-process contributions use. */
export interface QaapIpcMainLike {
    on(channel: string, listener: IpcListener): unknown;
    handle(channel: string, handler: IpcHandler): unknown;
}

/** Minimum time between two log lines about the same refused channel: a page that hammers a denied call must not flood the log. */
const LOG_INTERVAL_MS = 60_000;

/**
 * Puts the rules of {@link QaapRemoteWindowIpcPolicy} in front of the IPC handlers Theia registers on `ipcMain`, without copying them.
 *
 * Theia's contributions register their handlers on the process-wide `ipcMain` from `onStart`, and a handler never asks which window
 * called it. {@link guardRegistrations} runs such an `onStart` with `on` and `handle` temporarily replaced: every handler it registers
 * is wrapped, so that a call of the desktop's own window reaches it exactly as before, and a call of a window of an SSH server meets the
 * rule of its channel first. The replacement lasts only for that synchronous registration code (nothing else registers meanwhile) and
 * is undone in a `finally`; the rest of the app sees the ordinary `ipcMain`.
 */
@injectable()
export class QaapRemoteWindowIpcGuard {

    @inject(QaapRemoteWindowIpcPolicy)
    protected readonly policy: QaapRemoteWindowIpcPolicy;

    @inject(QaapRemoteWindowSystemOpener)
    protected readonly systemOpener: QaapRemoteWindowSystemOpener;

    protected readonly lastLog = new Map<string, number>();

    /** Runs `register` (code that registers handlers on `ipc`, as a contribution's `onStart` does) with every handler it registers guarded. */
    guardRegistrations<T>(ipc: QaapIpcMainLike, register: () => T): T {
        const target = ipc as unknown as Record<'on' | 'handle', unknown>;
        const saved = (['on', 'handle'] as const).map(name => ({ name, descriptor: Object.getOwnPropertyDescriptor(ipc, name) }));
        const originalOn = ipc.on;
        const originalHandle = ipc.handle;
        target.on = (channel: string, listener: IpcListener) => originalOn.call(ipc, channel, this.guardListener(channel, listener));
        target.handle = (channel: string, handler: IpcHandler) => originalHandle.call(ipc, channel, this.guardHandler(channel, handler));
        try {
            return register();
        } finally {
            for (const { name, descriptor } of saved) {
                if (descriptor) {
                    Object.defineProperty(ipc, name, descriptor);
                } else {
                    delete target[name];
                }
            }
        }
    }

    /** `listener` as the desktop's own window sees it, and as a window of an SSH server sees it. */
    guardListener(channel: string, listener: IpcListener): IpcListener {
        return (event, ...args) => {
            if (this.policy.isLocalEvent(event)) {
                return listener(event, ...args);
            }
            const rule = this.policy.ruleFor(channel);
            switch (rule.kind) {
                case 'allow': {
                    if (rule.requiresFocus && !this.policy.isSenderFocused(event?.sender)) {
                        this.refuse(channel, 'the window is not the focused one');
                        this.answer(event, undefined);
                        return;
                    }
                    const safeArgs = rule.sanitize ? rule.sanitize(args) : args;
                    if (safeArgs === undefined) {
                        this.refuse(channel, 'bad arguments');
                        this.answer(event, undefined);
                        return;
                    }
                    try {
                        listener(event, ...safeArgs);
                    } catch (error) {
                        // An Electron call that throws on odd input must not become an uncaught exception of the main process.
                        this.refuse(channel, `failed: ${error instanceof Error ? error.message : String(error)}`);
                        this.answer(event, undefined);
                    }
                    return;
                }
                case 'system-app':
                    this.systemOpener.confirmAndOpen(event?.sender, args[0]).catch(() => undefined);
                    return;
                default:
                    this.refuse(channel, 'not allowed');
                    this.answer(event, rule.result);
            }
        };
    }

    guardHandler(channel: string, handler: IpcHandler): IpcHandler {
        return async (event, ...args) => {
            if (this.policy.isLocalEvent(event)) {
                return handler(event, ...args);
            }
            const rule = this.policy.ruleFor(channel);
            if (rule.kind !== 'allow') {
                this.refuse(channel, 'not allowed');
                return rule.kind === 'deny' ? rule.result : undefined;
            }
            if (rule.requiresFocus && !this.policy.isSenderFocused(event?.sender)) {
                this.refuse(channel, 'the window is not the focused one');
                return undefined;
            }
            const safeArgs = rule.sanitize ? rule.sanitize(args) : args;
            if (safeArgs === undefined) {
                this.refuse(channel, 'bad arguments');
                return undefined;
            }
            try {
                return await handler(event, ...safeArgs);
            } catch (error) {
                this.refuse(channel, `failed: ${error instanceof Error ? error.message : String(error)}`);
                return undefined;
            }
        };
    }

    /**
     * A synchronous caller (`sendSync`) blocks its renderer until `returnValue` is set, so a refused call must answer. Setting it on a
     * message that was not synchronous does nothing.
     */
    protected answer(event: QaapIpcEventLike & { returnValue?: unknown }, result: unknown): void {
        try {
            event.returnValue = result;
        } catch {
            // A frozen or destroyed event has nobody waiting.
        }
    }

    /** Only the channel name is logged, never the arguments: they come from the window. */
    protected refuse(channel: string, why: string): void {
        const now = Date.now();
        if (now - (this.lastLog.get(channel) ?? 0) < LOG_INTERVAL_MS) {
            return;
        }
        this.lastLog.set(channel, now);
        console.warn(`[qaap-remote] Refused IPC ${this.policy.describe(channel)} from a window of an SSH server (${why}).`);
    }
}
