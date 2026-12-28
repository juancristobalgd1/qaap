// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import {
    QAAP_OFFICE_AGENT,
    QAAP_WORKBOOK_REQUEST,
    QAAP_OFFICE_AGENT_READY,
    type QaapOfficeAgentResult,
    type QaapOfficeDocumentNotice,
    type QaapWorkbookRefusal,
    isQaapOfficeAgentResult,
    isQaapOfficeDocumentNotice,
} from '@theia/qaap-plugins/lib/common/qaap-office-apps';
import {
    QAAP_AGENT_OFFICE_FILE_PATH,
    QAAP_AGENT_OFFICE_MIME_TYPES,
    type QaapAgentOfficeAction,
    type QaapAgentOfficeLiveCommandEvent,
    type QaapAgentOfficeOpenedBy,
    type QaapAgentOfficeOperation,
    type QaapOfficeAppId,
    parseQaapOfficeResult,
    parseQaapOfficeWorkspacePath,
    parseQaapWorkbookLink,
    isSpreadsheetMutation,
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
    conversation?(): string | undefined;
    /** The project folder chosen for a chat that has not started. */
    projectFolder?(): string | undefined;
    openApp(app: QaapOfficeAppId): Promise<boolean>;
}

/** The document a viewer frame shows, as the host knows it from the viewer's notices. */
interface QaapWorkHubOfficeDocument {
    /** The viewer's counter of the notice that set this document; a notice with a lower or equal token is late. */
    readonly token: number;
    /** Displayed file name. */
    readonly name: string;
    readonly openedBy: QaapAgentOfficeOpenedBy;
    /** Workspace path, only for a document the agent opened. */
    readonly path?: string;
    readonly conversationId?: string;
    revision?: string;
    /** A newer revision sent to the viewer, which has not shown it yet. It replaces `revision` once it does. */
    offered?: string;
}

/** A workbook request the person can do something about: the viewer shows why. */
class WorkbookRefusal extends Error {
    constructor(readonly reason: QaapWorkbookRefusal) {
        super(reason);
    }
}

/** Stands for a project without a conversation where a conversation id goes. */
const FOLDER_SCOPE = 'folder:';

const NUMBER_STYLE_KEY = 'qaap.office.numberStyle';
const NUMBER_STYLES: readonly unknown[] = ['auto', 'point', 'comma', 'space'];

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
 * The agent's action in the user's language. Each kind has its own literal `nls.localize` call so the localization
 * extractor finds every key. File names, ranges, queries, sheets and cells are arguments, shown as they are.
 */
export function localizeQaapOfficeAgentAction(action: QaapAgentOfficeAction): string {
    const first = action.args[0] ?? '';
    switch (action.kind) {
        case 'edit-sheet':
            return nls.localize('qaap/office/agentAction/editSheet', 'Editing {0}', first);
        case 'open':
            return nls.localize('qaap/office/agentAction/open', 'Opening {0}', first);
        case 'read-range':
            return nls.localize('qaap/office/agentAction/readRange', 'Reading {0}', first);
        case 'read-view':
            return nls.localize('qaap/office/agentAction/readView', 'Reading current view');
        case 'goto-page':
            return nls.localize('qaap/office/agentAction/gotoPage', 'Going to page {0}', first);
        case 'goto-slide':
            return nls.localize('qaap/office/agentAction/gotoSlide', 'Going to slide {0}', first);
        case 'goto-target':
            return nls.localize('qaap/office/agentAction/gotoTarget', 'Going to {0}', first);
        case 'goto-location':
            return nls.localize('qaap/office/agentAction/gotoLocation', 'Going to location');
        case 'find':
            return nls.localize('qaap/office/agentAction/find', 'Finding “{0}”', first);
        case 'find-text':
            return nls.localize('qaap/office/agentAction/findText', 'Finding text');
        case 'open-document':
            return nls.localize('qaap/office/agentAction/openDocument', 'Opening document');
        case 'inspect':
        default:
            return nls.localize('qaap/office/agentAction/inspect', 'Inspecting document');
    }
}

/**
 * The Work Hub side of the agent's Office tools. For each `office-command` it: opens the viewer tab (for `open`), waits
 * for the viewer, fetches the workspace file (`open` only) and sends one command to the viewer frame. It also draws the
 * agent's presence: the frame glow, the "Agent: ..." pill and the viewer's own glow, held for a short time after the
 * last command. Commands are serialized by the live client, so this class runs one at a time.
 *
 * It tracks which document each viewer shows from the viewer's document notices, so a document the user opened after
 * the agent is reported by its own name and never with the agent's stale path.
 */
export class QaapWorkHubOfficeAgentBridge {

    protected readonly readyFrames = new WeakSet<HTMLIFrameElement>();
    protected readonly documents = new WeakMap<HTMLIFrameElement, QaapWorkHubOfficeDocument>();
    /** Workspace path of the agent `load` in flight, per frame: the notice of that load takes it. */
    protected readonly pendingLoadPaths = new WeakMap<HTMLIFrameElement, { path: string; conversationId: string; revision?: string }>();
    protected readonly clearTimers = new Map<HTMLIFrameElement, number>();
    protected nextRequestId = 1;
    protected readonly onMessage = (event: MessageEvent): void => {
        const data = event.data as { readonly type?: unknown } | null;
        if (data && typeof data === 'object' && data.type === QAAP_OFFICE_AGENT_READY) {
            const frame = this.frameOf(event.source);
            if (frame) {
                // A viewer that starts (again) has no document yet: forget the one the previous viewer showed.
                this.readyFrames.add(frame);
                this.documents.delete(frame);
            }
        } else if (data?.type === QAAP_WORKBOOK_REQUEST && event.ports[0]) {
            const frame = this.frameOf(event.source);
            if (frame && this.appOf(frame) === 'spreadsheets') {
                const port = event.ports[0];
                void this.workbookRequest(frame, this.scope(), event.data).then(result => port.postMessage({ ok: true, result }))
                    .catch(error => port.postMessage({ ok: false, ...(error instanceof WorkbookRefusal ? { reason: error.reason } : {}) })).finally(() => port.close());
            }
        } else if (isQaapOfficeDocumentNotice(event.data)) {
            const frame = this.frameOf(event.source);
            if (frame) {
                this.handleDocumentNotice(frame, event.data);
            }
        }
    };

    protected readonly onWorkbookLink = (event: MouseEvent): void => {
        if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !(event.target instanceof Element)) {
            return;
        }
        const link = event.target.closest('[data-transcript-markdown-links] a[href]');
        const target = link && parseQaapWorkbookLink(link.getAttribute('href') ?? '', link.textContent ?? '');
        const conversationId = target && this.scope();
        if (!target || !conversationId) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        void this.showWorkbook(conversationId, target.path, target.sheet, target.cell).catch(() => {
            link?.setAttribute('title', nls.localize('qaap/office/linkFailed', 'Could not open this workbook in the current project.'));
        });
    };

    /** Where workbooks are read and saved now: the open conversation, or the project of the chat being started. */
    protected scope(): string | undefined {
        const folder = this.host.projectFolder?.();
        return this.host.conversation?.() ?? (folder && FOLDER_SCOPE + folder);
    }

    protected fileUrl(conversationId: string, path: string): string {
        const scope = conversationId.startsWith(FOLDER_SCOPE) ? `cwd=${encodeURIComponent(conversationId.slice(FOLDER_SCOPE.length))}`
            : `conversationId=${encodeURIComponent(conversationId)}`;
        return `${QAAP_AGENT_OFFICE_FILE_PATH}?${scope}&path=${encodeURIComponent(path)}`;
    }

    protected async save(conversationId: string, path: string, revision: string, bytes: ArrayBuffer): Promise<string> {
        const response = await this.fetchImpl(this.fileUrl(conversationId, path), {
            method: 'PUT', credentials: 'same-origin', body: bytes,
            headers: { 'Content-Type': 'application/octet-stream', [revision === '*' ? 'If-None-Match' : 'If-Match']: revision },
        });
        const saved = await response.json() as { revision?: string; error?: string };
        if (response.status === 409) {
            throw new WorkbookRefusal(revision === '*' ? 'exists' : 'changed');
        }
        if (!response.ok || !saved.revision) {
            throw new Error(saved.error ?? 'Workbook save failed.');
        }
        return saved.revision;
    }

    protected async workbookRequest(frame: HTMLIFrameElement, conversationId: string | undefined, data: Record<string, unknown>): Promise<unknown> {
        if (data.action === 'number-style') {
            if (NUMBER_STYLES.includes(data.value)) {
                window.localStorage.setItem(NUMBER_STYLE_KEY, String(data.value));
            }
            return window.localStorage.getItem(NUMBER_STYLE_KEY) ?? 'auto';
        }
        if (data.action === 'clipboard') {
            // Only right after the person clicks or types in the visible viewer, never on the document's own initiative.
            if (!navigator.userActivation?.isActive || !frame.getClientRects().length || document.activeElement !== frame) {
                throw new Error('The clipboard is read after a click only.');
            }
            // Asking for permission would hold back the paste of cells copied in the viewer, which needs none.
            const permission = data.copiedHere === true
                ? await navigator.permissions?.query({ name: 'clipboard-read' as PermissionName }).then(status => status.state, () => undefined) : 'granted';
            if (permission !== 'granted') {
                throw new Error('The clipboard needs permission.');
            }
            return navigator.clipboard.readText();
        }
        if (data.action === 'open-link') {
            // The frame cannot open windows. Only web and mail addresses leave it, and never with access back to this page.
            if (typeof data.url !== 'string' || !/^(?:https?:\/\/|mailto:)/i.test(data.url) || data.url.length > 2048) {
                throw new Error('Invalid link.');
            }
            window.open(data.url, '_blank', 'noopener,noreferrer');
            return true;
        }
        if (data.action === 'reload' || data.action === 'save' || data.action === 'path' || data.action === 'latest' || data.action === 'accept') {
            // The sandbox can never choose a path, a revision or a project: an open workbook keeps the ones it was opened with,
            // also after the person moves to another conversation.
            const doc = this.documents.get(frame);
            if (!doc?.path || !doc.conversationId || doc.token !== data.token) {
                throw new Error('The active workbook changed.');
            }
            if (data.action === 'reload') {
                return this.showWorkbook(doc.conversationId, doc.path);
            }
            if (data.action === 'save') {
                if (!doc.revision || !(data.bytes instanceof ArrayBuffer)) {
                    throw new Error('The active workbook changed.');
                }
                doc.revision = await this.save(doc.conversationId, doc.path, doc.revision, data.bytes);
                return true;
            }
            if (data.action === 'latest') {
                return this.latest(frame, doc, doc.conversationId, doc.path);
            }
            if (data.action === 'accept') {
                // Only a file the viewer could show counts as seen: a save over any other would lose what it holds.
                doc.revision = doc.offered ?? doc.revision;
                doc.offered = undefined;
                return true;
            }
            return doc.path;
        }
        if (data.action === 'list-tables' || data.action === 'read-table') {
            // A saved workbook reads the files of its own project, not of the conversation open now: both may have a file with that name.
            const doc = this.documents.get(frame);
            if (!doc || doc.token !== data.token) {
                throw new Error('The active workbook changed.');
            }
            return this.projectTables(doc.conversationId ?? conversationId, data);
        }
        if (!conversationId) {
            throw new WorkbookRefusal('no-conversation');
        }
        if (data.action === 'save-as') {
            // The person names the file; it can only be a new workbook of the open conversation's project.
            const doc = this.documents.get(frame);
            const file = parseQaapOfficeWorkspacePath(data.path);
            if (!doc || doc.token !== data.token || !file.ok || file.value.app !== 'spreadsheets' || !(data.bytes instanceof ArrayBuffer)) {
                throw new Error('Invalid workbook request.');
            }
            const revision = await this.save(conversationId, file.value.path, '*', data.bytes);
            if (this.documents.get(frame) === doc) {
                this.documents.set(frame, { token: doc.token, name: file.value.path.split('/').pop()!, openedBy: 'user', path: file.value.path, conversationId, revision });
            }
            return true;
        }
        if (data.action === 'list') {
            const response = await this.fetchImpl(`${this.fileUrl(conversationId, '')}&list=xlsx`, { credentials: 'same-origin' });
            if (response.ok) {
                return (await response.json()).paths;
            }
        }
        const file = parseQaapOfficeWorkspacePath(data.path);
        if (!file.ok || file.value.app !== 'spreadsheets' || data.action !== 'open') {
            throw new Error('Invalid workbook request.');
        }
        return this.showWorkbook(conversationId, file.value.path);
    }

    /** The bytes of an open workbook that something else changed, such as a script of the agent. Nothing when it is the same. */
    protected async latest(frame: HTMLIFrameElement, doc: QaapWorkHubOfficeDocument, scope: string, path: string): Promise<ArrayBuffer | undefined> {
        if (document.visibilityState === 'hidden' || !frame.getClientRects().length) {
            return undefined;
        }
        const answer = await this.fetchImpl(`${this.fileUrl(scope, path)}&revision=1`, { credentials: 'same-origin' });
        const revision = answer.ok ? (await answer.json() as { revision?: string }).revision : undefined;
        // A file that could not be shown is not sent again until it changes: it may be half written.
        if (!revision || revision === doc.revision || revision === doc.offered) {
            return undefined;
        }
        const fetched = await this.fetchFile(scope, path, 'spreadsheets', new AbortController().signal);
        if (!fetched.ok || !fetched.revision) {
            return undefined;
        }
        doc.offered = fetched.revision;
        return fetched.file.arrayBuffer();
    }

    protected async projectTables(scope: string | undefined, data: Record<string, unknown>): Promise<unknown> {
        if (!scope) {
            throw new WorkbookRefusal('no-conversation');
        }
        const query = data.action === 'list-tables' ? 'list=csv' : `table=${encodeURIComponent(String(data.path))}`;
        const response = await this.fetchImpl(`${this.fileUrl(scope, '')}&${query}`, { credentials: 'same-origin' });
        if (!response.ok) {
            throw new Error('The project files could not be read.');
        }
        return data.action === 'list-tables' ? (await response.json()).paths : response.text();
    }

    protected async showWorkbook(conversationId: string, path: string, sheet?: string, cell?: string): Promise<void> {
        const signal = new AbortController().signal;
        const event = { kind: 'office-command', requestId: 'local', conversationId, timestamp: Date.now() } as const;
        const outcome = await this.run({ ...event, operation: 'open', request: { path, app: 'spreadsheets' } }, signal);
        if (!outcome?.handled || !outcome.ok) {
            throw new Error('Workbook could not be opened.');
        }
        const frame = this.visibleFrame('spreadsheets');
        const doc = frame && this.documents.get(frame);
        if (doc && frame && doc.path === path && doc.conversationId === conversationId) {
            this.documents.set(frame, { ...doc, openedBy: 'user' });
        }
        if (cell) {
            await this.run({ ...event, operation: 'goto', request: { ...(sheet ? { sheet } : {}), cell } }, signal);
        }
    }

    constructor(
        protected readonly host: QaapWorkHubOfficeAgentHost,
        protected readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init),
    ) {
        window.addEventListener('message', this.onMessage);
        window.addEventListener('click', this.onWorkbookLink, true);
    }

    dispose(): void {
        window.removeEventListener('message', this.onMessage);
        window.removeEventListener('click', this.onWorkbookLink, true);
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
        const label = event.action ? localizeQaapOfficeAgentAction(event.action) : undefined;
        let frame: HTMLIFrameElement | undefined;
        let app: QaapOfficeAppId | undefined;
        let path: string | undefined;
        let body: { readonly args?: Readonly<Record<string, unknown>>; readonly label?: string; readonly file?: File };
        let viewerOp: string = op;
        if (op === 'create') {
            frame = await this.openAndWait('spreadsheets', signal);
            if (!frame || typeof request.path !== 'string') {
                return NOT_HANDLED;
            }
            app = 'spreadsheets';
            path = request.path;
            const blank = await this.ask(frame, 'blank', { args: { sheet: request.sheet } }, signal);
            if (!blank?.ok || !(blank.result instanceof ArrayBuffer) || signal.aborted) {
                return failed('Could not create the workbook.');
            }
            const revision = await this.save(event.conversationId, path, '*', blank.result);
            this.pendingLoadPaths.set(frame, { path, conversationId: event.conversationId, revision });
            body = { file: new File([blank.result], path.split('/').pop()!, { type: QAAP_AGENT_OFFICE_MIME_TYPES.spreadsheets }), label };
            viewerOp = 'load';
        } else if (op === 'open') {
            viewerOp = 'load';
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
            this.pendingLoadPaths.set(frame, { path, conversationId: event.conversationId, revision: fetched.revision });
            body = { file: fetched.file, label };
        } else {
            frame = this.visibleFrame(undefined);
            if (!frame) {
                return signal.aborted ? undefined : NOT_HANDLED;
            }
            app = this.appOf(frame);
            if (isSpreadsheetMutation(op)) {
                const doc = this.documents.get(frame);
                if (app !== 'spreadsheets' || !doc?.revision || doc.path !== request.path || doc.conversationId !== event.conversationId) {
                    return failed('Use office_open on the requested workspace workbook first.');
                }
                viewerOp = 'edit';
                body = { args: { op, token: doc.token, request }, label };
            } else {
                body = { args: request, label };
            }
        }
        this.beginActivity(frame, label);
        const answer = await this.ask(frame, viewerOp, body, signal);
        if (signal.aborted) {
            return undefined;
        }
        if (!answer) {
            return failed(VIEWER_TIMEOUT_MESSAGE);
        }
        if (!answer.ok) {
            return failed(answer.error);
        }
        if (op === 'open' && path && !this.documents.has(frame)) {
            // The viewer always sends its notice before answering; this keeps the open answer right if it did not.
            this.documents.set(frame, { token: 0, name: path.split('/').pop() ?? path, openedBy: 'agent', path });
        }
        const document = this.documents.get(frame);
        const identity = document ? {
            file: document.path ?? document.name,
            ...(document.path ? { workspacePath: document.path } : {}),
            openedBy: document.openedBy,
        } : {};
        const checked = parseQaapOfficeResult(op, {
            ...(answer.result && typeof answer.result === 'object' ? answer.result as Record<string, unknown> : {}),
            ...(app ? { app } : {}),
            ...identity,
        });
        return checked.ok ? { handled: true, ok: true, result: checked.value } : failed(checked.error);
    }

    /**
     * The viewer now shows another document. A notice that is not newer than the one held is late and is ignored, so it
     * cannot overwrite a newer load.
     */
    protected handleDocumentNotice(frame: HTMLIFrameElement, notice: QaapOfficeDocumentNotice): void {
        const held = this.documents.get(frame);
        if (held && notice.token <= held.token) {
            return;
        }
        const workspace = notice.source === 'agent' ? this.pendingLoadPaths.get(frame) : undefined;
        this.documents.set(frame, { token: notice.token, name: notice.name, openedBy: notice.source, ...workspace });
        this.pendingLoadPaths.delete(frame);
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
        Promise<{ readonly ok: true; readonly file: File; readonly revision?: string } | { readonly ok: false; readonly error: string }> {
        const url = this.fileUrl(conversationId, path);
        try {
            const response = await this.fetchImpl(url, { credentials: 'same-origin', signal });
            if (!response.ok) {
                const body = await response.json().catch(() => undefined) as { error?: unknown } | undefined;
                return { ok: false, error: typeof body?.error === 'string' ? body.error : 'The file could not be loaded.' };
            }
            const blob = await response.blob();
            const name = path.split('/').pop() ?? 'document';
            return { ok: true, revision: response.headers?.get('ETag') ?? undefined, file: new File([blob], name, { type: QAAP_AGENT_OFFICE_MIME_TYPES[app] }) };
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
