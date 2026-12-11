// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { QAAP_OFFICE_AGENT, QAAP_OFFICE_AGENT_READY, isQaapOfficeAgentResult, type QaapOfficeAgentResult } from '@theia/qaap-plugins/lib/common/qaap-office-apps';
import {
    QAAP_AGENT_OFFICE_FILE_PATH,
    QAAP_AGENT_OFFICE_MIME_TYPES,
    type QaapAgentOfficeLiveCommandEvent,
    type QaapAgentOfficeOperation,
    type QaapOfficeAppId,
    parseQaapOfficeResult,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-office-protocol';
import type { QaapAgentPreviewLiveResultPayload } from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';

/** Longest the host waits for one viewer answer. Under the backend's 18 s command timeout, so the answer can still arrive. */
export const QAAP_WORK_HUB_OFFICE_VIEWER_WAIT_MS = 15_000;
/** Longest the host waits for a just-opened viewer tab to show its viewer. */
export const QAAP_WORK_HUB_OFFICE_OPEN_WAIT_MS = 5_000;
/** Glow hold after the last command: the browser's activity clear delay. */
export const QAAP_WORK_HUB_OFFICE_ACTIVITY_CLEAR_MS = 2_600;
/** Class on the plugin app wrapper that draws the frame glow (CSS in qaap-work-hub-plugins.css). */
export const QAAP_WORK_HUB_OFFICE_GLOW_CLASS = 'qaap-mod-agent-controlling';
/** Class of the "Agent: ..." pill inside the plugin app wrapper. */
const PILL_CLASS = 'qaap-office-agent-pill';
/** Attribute the aux plugin view puts on each Office viewer frame: the viewer's app name. */
const FRAME_APP_ATTRIBUTE = 'qaapOfficeApp';
const FRAME_SELECTOR = 'iframe[data-qaap-office-app]';
const FRAME_POLL_MS = 60;

/** Host outcome of one command, in the shape the live stream's result POST takes (without the request id). */
export type QaapWorkHubOfficeOutcome = Omit<QaapAgentPreviewLiveResultPayload, 'requestId'>;

export interface QaapWorkHubOfficeAgentHost {
    /** Opens or focuses the viewer tab of `app`; resolves true when the tab was opened. */
    openApp(app: QaapOfficeAppId): Promise<boolean>;
}

const NOT_HANDLED: QaapWorkHubOfficeOutcome = { handled: false };
const VIEWER_TIMEOUT_MESSAGE = 'The Office viewer did not answer in time.';

function failed(error: string): QaapWorkHubOfficeOutcome {
    return { handled: true, ok: false, error };
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => { window.setTimeout(resolve, ms); });
}

function isOfficeAppId(value: unknown): value is QaapOfficeAppId {
    return value === 'pdf' || value === 'documents' || value === 'spreadsheets' || value === 'presentations';
}

/**
 * The Work Hub side of the agent's Office tools. For each `office-command` it: opens the viewer tab (for `open`), waits
 * for the viewer, fetches the workspace file (`open` only) and sends one command to the viewer frame. It also draws the
 * agent's presence: the frame glow, the "Agent: ..." pill and the viewer's own glow, held for a short time after the
 * last command. Commands are serialized by the live client, so this class runs one at a time.
 */
export class QaapWorkHubOfficeAgentBridge {

    protected readonly readyFrames = new WeakSet<HTMLIFrameElement>();
    protected readonly loadedPaths = new WeakMap<HTMLIFrameElement, string>();
    protected readonly clearTimers = new Map<HTMLIFrameElement, number>();
    protected nextRequestId = 1;
    protected readonly onMessage = (event: MessageEvent): void => {
        const data = event.data as { readonly type?: unknown } | null;
        if (data && typeof data === 'object' && data.type === QAAP_OFFICE_AGENT_READY) {
            const frame = this.frameOf(event.source);
            if (frame) {
                this.readyFrames.add(frame);
            }
        }
    };

    constructor(
        protected readonly host: QaapWorkHubOfficeAgentHost,
        protected readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init),
    ) {
        window.addEventListener('message', this.onMessage);
    }

    dispose(): void {
        window.removeEventListener('message', this.onMessage);
        for (const [frame, timer] of this.clearTimers) {
            window.clearTimeout(timer);
            this.endActivity(frame);
        }
    }

    /**
     * Runs one office command. Resolves with the outcome to post, `undefined` when the command was cancelled (nothing is
     * posted then), or a not-handled outcome when no viewer can take it.
     */
    async run(event: QaapAgentOfficeLiveCommandEvent, signal: AbortSignal): Promise<QaapWorkHubOfficeOutcome | undefined> {
        const op: QaapAgentOfficeOperation = event.operation;
        const request = (event.request ?? {}) as Record<string, unknown>;
        const label = event.actionLabel;
        let frame: HTMLIFrameElement | undefined;
        let app: QaapOfficeAppId | undefined;
        let path: string | undefined;
        let body: { readonly args?: Readonly<Record<string, unknown>>; readonly label?: string; readonly file?: File };
        if (op === 'open') {
            if (!isOfficeAppId(request.app) || typeof request.path !== 'string') {
                return failed('The open request names no Office document.');
            }
            app = request.app;
            path = request.path;
            frame = await this.openAndWait(app, signal);
            if (!frame) {
                return signal.aborted ? undefined : NOT_HANDLED;
            }
            const fetched = await this.fetchFile(event.conversationId, path, app, signal);
            if (signal.aborted) {
                return undefined;
            }
            if (!fetched.ok) {
                return failed(fetched.error);
            }
            body = { file: fetched.file, label };
        } else {
            frame = this.visibleFrame(undefined);
            if (!frame) {
                return signal.aborted ? undefined : NOT_HANDLED;
            }
            app = this.appOf(frame);
            path = this.loadedPaths.get(frame);
            body = { args: request, label };
        }
        this.beginActivity(frame, label);
        const answer = await this.ask(frame, op === 'open' ? 'load' : op, body, signal);
        if (signal.aborted) {
            return undefined;
        }
        if (!answer) {
            return failed(VIEWER_TIMEOUT_MESSAGE);
        }
        if (!answer.ok) {
            return failed(answer.error);
        }
        if (op === 'open' && path) {
            this.loadedPaths.set(frame, path);
        }
        const checked = parseQaapOfficeResult(op, {
            ...(answer.result && typeof answer.result === 'object' ? answer.result as Record<string, unknown> : {}),
            ...(app ? { app } : {}),
            ...(path ? { file: path } : {}),
        });
        return checked.ok ? { handled: true, ok: true, result: checked.value } : failed(checked.error);
    }

    /** The visible, loaded viewer frame of `app` (any app when undefined). */
    protected visibleFrame(app: QaapOfficeAppId | undefined): HTMLIFrameElement | undefined {
        return this.frames().find(frame => (app === undefined || this.appOf(frame) === app)
            && frame.getClientRects().length > 0 && this.readyFrames.has(frame));
    }

    protected frames(): HTMLIFrameElement[] {
        return Array.from(document.querySelectorAll<HTMLIFrameElement>(FRAME_SELECTOR));
    }

    protected frameOf(source: MessageEventSource | null): HTMLIFrameElement | undefined {
        return this.frames().find(frame => frame.contentWindow !== null && frame.contentWindow === source);
    }

    protected appOf(frame: HTMLIFrameElement): QaapOfficeAppId | undefined {
        const app = frame.dataset[FRAME_APP_ATTRIBUTE];
        return isOfficeAppId(app) ? app : undefined;
    }

    /** Opens the viewer tab of `app` and waits until its frame is on screen and ready. */
    protected async openAndWait(app: QaapOfficeAppId, signal: AbortSignal): Promise<HTMLIFrameElement | undefined> {
        if (!await this.host.openApp(app)) {
            return undefined;
        }
        const deadline = Date.now() + QAAP_WORK_HUB_OFFICE_OPEN_WAIT_MS;
        while (!signal.aborted && Date.now() < deadline) {
            const frame = this.visibleFrame(app);
            if (frame) {
                return frame;
            }
            await sleep(FRAME_POLL_MS);
        }
        return undefined;
    }

    /** Fetches the workspace file for the viewer, through the owner-checked file route. */
    protected async fetchFile(conversationId: string, path: string, app: QaapOfficeAppId, signal: AbortSignal):
        Promise<{ readonly ok: true; readonly file: File } | { readonly ok: false; readonly error: string }> {
        const url = `${QAAP_AGENT_OFFICE_FILE_PATH}?conversationId=${encodeURIComponent(conversationId)}&path=${encodeURIComponent(path)}`;
        try {
            const response = await this.fetchImpl(url, { credentials: 'same-origin', signal });
            if (!response.ok) {
                const body = await response.json().catch(() => undefined) as { error?: unknown } | undefined;
                return { ok: false, error: typeof body?.error === 'string' ? body.error : 'The file could not be loaded.' };
            }
            const blob = await response.blob();
            const name = path.split('/').pop() ?? 'document';
            return { ok: true, file: new File([blob], name, { type: QAAP_AGENT_OFFICE_MIME_TYPES[app] }) };
        } catch {
            return { ok: false, error: signal.aborted ? 'The request was cancelled.' : 'The file could not be loaded.' };
        }
    }

    /** Sends one command to the frame and waits for its answer (undefined on timeout or cancellation). */
    protected async ask(
        frame: HTMLIFrameElement,
        op: string,
        body: { readonly args?: Readonly<Record<string, unknown>>; readonly label?: string; readonly file?: File },
        signal: AbortSignal,
    ): Promise<QaapOfficeAgentResult | undefined> {
        const requestId = this.nextRequestId++;
        const answer = this.waitForAnswer(frame, requestId, signal);
        frame.contentWindow?.postMessage({ type: QAAP_OFFICE_AGENT, requestId, op, ...body }, '*');
        return answer;
    }

    protected waitForAnswer(frame: HTMLIFrameElement, requestId: number, signal: AbortSignal): Promise<QaapOfficeAgentResult | undefined> {
        return new Promise(resolve => {
            const finish = (value: QaapOfficeAgentResult | undefined): void => {
                window.removeEventListener('message', listener);
                window.clearTimeout(timer);
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            };
            const listener = (event: MessageEvent): void => {
                if (event.source === frame.contentWindow && isQaapOfficeAgentResult(event.data) && event.data.requestId === requestId) {
                    finish(event.data);
                }
            };
            const onAbort = (): void => finish(undefined);
            const timer = window.setTimeout(() => finish(undefined), QAAP_WORK_HUB_OFFICE_VIEWER_WAIT_MS);
            window.addEventListener('message', listener);
            signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    /** Frame glow, the pill and the viewer's rings, all held for a short time after the last command. */
    protected beginActivity(frame: HTMLIFrameElement, label: string | undefined): void {
        const wrapper = frame.parentElement;
        if (wrapper) {
            wrapper.classList.add(QAAP_WORK_HUB_OFFICE_GLOW_CLASS);
            let pill = wrapper.querySelector<HTMLElement>(`.${PILL_CLASS}`);
            if (!pill) {
                pill = document.createElement('div');
                pill.className = `${PILL_CLASS} qaap-preview-agent-activity`;
                pill.setAttribute('role', 'status');
                const dot = document.createElement('span');
                dot.className = 'qaap-preview-agent-activity-dot';
                pill.append(dot, document.createElement('span'));
                wrapper.append(pill);
            }
            const text = pill.lastElementChild;
            if (text) {
                text.textContent = label?.trim()
                    ? nls.localizeByDefault('Agent: {0}', label.trim())
                    : nls.localize('qaap/office/agentControlling', 'Agent: working on the document');
            }
        }
        frame.contentWindow?.postMessage({ type: QAAP_OFFICE_AGENT, requestId: 0, op: 'aura', args: { active: true, holdMs: QAAP_WORK_HUB_OFFICE_ACTIVITY_CLEAR_MS } }, '*');
        const previous = this.clearTimers.get(frame);
        if (previous !== undefined) {
            window.clearTimeout(previous);
        }
        this.clearTimers.set(frame, window.setTimeout(() => {
            this.clearTimers.delete(frame);
            this.endActivity(frame);
        }, QAAP_WORK_HUB_OFFICE_ACTIVITY_CLEAR_MS));
    }

    protected endActivity(frame: HTMLIFrameElement): void {
        const wrapper = frame.parentElement;
        wrapper?.classList.remove(QAAP_WORK_HUB_OFFICE_GLOW_CLASS);
        wrapper?.querySelector(`.${PILL_CLASS}`)?.remove();
        frame.contentWindow?.postMessage({ type: QAAP_OFFICE_AGENT, requestId: 0, op: 'aura', args: { active: false } }, '*');
    }
}
