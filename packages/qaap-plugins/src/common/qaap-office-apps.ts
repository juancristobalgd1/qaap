// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

export const QAAP_OFFICE_MARKETPLACE = 'qaaq-office';
export const QAAP_OFFICE_VIEWER_ID = 'viewer';

export const QAAP_OFFICE_FORMATS = {
    pdf: '.pdf',
    presentations: '.pptx',
    spreadsheets: '.xlsx',
    documents: '.docx',
} as const;

export type QaapOfficeAppName = keyof typeof QAAP_OFFICE_FORMATS;

export function isQaapOfficeAppName(name: string): name is QaapOfficeAppName {
    return Object.hasOwn(QAAP_OFFICE_FORMATS, name);
}

export const QAAP_OFFICE_CONTEXT = 'qaap.office.context.v1';
export const QAAP_OFFICE_CONTEXT_RESULT = 'qaap.office.context.result.v1';

export interface QaapOfficeContextRequest {
    readonly type: typeof QAAP_OFFICE_CONTEXT;
    readonly id: number;
    readonly file: string;
    readonly selection: string;
    readonly text: string;
    readonly excerpt?: boolean;
    readonly question?: string;
}

export function isQaapOfficeContextRequest(data: unknown): data is QaapOfficeContextRequest {
    if (!data || typeof data !== 'object') {
        return false;
    }
    const value = data as Partial<QaapOfficeContextRequest>;
    return value.type === QAAP_OFFICE_CONTEXT && Number.isSafeInteger(value.id)
        && typeof value.file === 'string' && value.file.length > 0 && value.file.length <= 512
        && typeof value.selection === 'string' && value.selection.length > 0 && value.selection.length <= 256
        && typeof value.text === 'string' && value.text.length <= 12000
        && (value.excerpt === undefined || typeof value.excerpt === 'boolean')
        && (value.question === undefined || (typeof value.question === 'string' && value.question.trim().length > 0 && value.question.length <= 2000));
}

export const QAAP_OFFICE_APPEARANCE = 'qaap.office.appearance.v1';

export const QAAP_OFFICE_PICK_AVAILABLE = 'qaap.office.pick.available.v2';
export const QAAP_OFFICE_PICK = 'qaap.office.pick.v2';
export const QAAP_OFFICE_PICK_RESULT = 'qaap.office.pick.result.v2';

export interface QaapOfficePickRequest {
    readonly type: typeof QAAP_OFFICE_PICK;
    readonly requestId: number;
    readonly handle?: number;
}

export type QaapOfficePickResult = { readonly type: typeof QAAP_OFFICE_PICK_RESULT; readonly requestId: number } & (
    { readonly status: 'opened'; readonly file: File; readonly handle: number }
    | { readonly status: 'fallback' | 'cancelled' }
);

export function isQaapOfficePickRequest(data: unknown): data is QaapOfficePickRequest {
    if (!data || typeof data !== 'object') {
        return false;
    }
    const value = data as Partial<QaapOfficePickRequest>;
    return value.type === QAAP_OFFICE_PICK && Number.isSafeInteger(value.requestId)
        && (value.handle === undefined || Number.isSafeInteger(value.handle));
}

/** Host -> viewer: one agent command. `load` carries the file bytes as a File; `aura` only toggles the viewer glow. */
export const QAAP_OFFICE_AGENT = 'qaap.office.agent.v1';
/** Viewer -> host: the outcome of one agent command, matched by `requestId`. */
export const QAAP_OFFICE_AGENT_RESULT = 'qaap.office.agent.result.v1';
/** Viewer -> host: the viewer script is running and can take agent commands. */
export const QAAP_OFFICE_AGENT_READY = 'qaap.office.agent.ready.v1';

export const QAAP_WORKBOOK_REQUEST = 'qaap.office.workbook.v1';
/** Why the host could not do what the workbook viewer asked. Anything else has no reason. */
export type QaapWorkbookRefusal = 'no-conversation' | 'exists' | 'changed';

/** Viewer -> host: whether the open document has changes that are in no file, so closing its tab asks first. */
export const QAAP_OFFICE_UNSAVED = 'qaap.office.unsaved.v1';

export function isQaapOfficeUnsavedNotice(data: unknown): data is { readonly type: typeof QAAP_OFFICE_UNSAVED; readonly unsaved: boolean } {
    return !!data && typeof data === 'object' && (data as { type?: unknown }).type === QAAP_OFFICE_UNSAVED && typeof (data as { unsaved?: unknown }).unsaved === 'boolean';
}

export type QaapOfficeAgentOp = 'blank' | 'edit' | 'load' | 'state' | 'read' | 'goto' | 'find' | 'aura';

const QAAP_OFFICE_AGENT_OPS: ReadonlySet<string> = new Set<QaapOfficeAgentOp>(['blank', 'edit', 'load', 'state', 'read', 'goto', 'find', 'aura']);
/** Longest `args` object a command may carry (characters once serialized in the request); the viewers never need more. */
const QAAP_OFFICE_AGENT_ARGS_MAX = 2_000;

export interface QaapOfficeAgentCommand {
    readonly type: typeof QAAP_OFFICE_AGENT;
    readonly requestId: number;
    readonly op: QaapOfficeAgentOp;
    readonly args?: Readonly<Record<string, unknown>>;
    /** The action label the cursor tag shows (for example "Going to page 2"). */
    readonly label?: string;
    readonly file?: File;
}

/** Guards an incoming agent command: a known op, a safe request id, bounded args and a File for `load` only. */
export function isQaapOfficeAgentCommand(data: unknown): data is QaapOfficeAgentCommand {
    if (!data || typeof data !== 'object') {
        return false;
    }
    const value = data as Partial<QaapOfficeAgentCommand>;
    if (value.type !== QAAP_OFFICE_AGENT || !Number.isSafeInteger(value.requestId) || !QAAP_OFFICE_AGENT_OPS.has(String(value.op))) {
        return false;
    }
    if (value.args !== undefined && (typeof value.args !== 'object' || value.args === null || Array.isArray(value.args)
        || JSON.stringify(value.args).length > (value.op === 'edit' ? 65536 : QAAP_OFFICE_AGENT_ARGS_MAX))) {
        return false;
    }
    if (value.label !== undefined && (typeof value.label !== 'string' || value.label.length > 120)) {
        return false;
    }
    return value.op !== 'load' || value.file instanceof File;
}

/**
 * Viewer -> host: the viewer now shows a different document (agent load, or the user's picker, drop or Recent). `token`
 * rises with every document the viewer shows, so the host keeps only the newest notice. `name` is the displayed file name.
 */
export const QAAP_OFFICE_DOCUMENT = 'qaap.office.document.v1';

export type QaapOfficeDocumentSource = 'agent' | 'user';

export interface QaapOfficeDocumentNotice {
    readonly type: typeof QAAP_OFFICE_DOCUMENT;
    readonly name: string;
    readonly source: QaapOfficeDocumentSource;
    readonly token: number;
}

/** Guards a document notice: a file name without control characters, a known source and a positive safe token. */
export function isQaapOfficeDocumentNotice(data: unknown): data is QaapOfficeDocumentNotice {
    if (!data || typeof data !== 'object') {
        return false;
    }
    const value = data as Partial<QaapOfficeDocumentNotice>;
    return value.type === QAAP_OFFICE_DOCUMENT && typeof value.name === 'string' && value.name.length > 0 && value.name.length <= 255
        && ![...value.name].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
        && (value.source === 'agent' || value.source === 'user')
        && Number.isSafeInteger(value.token) && (value.token as number) > 0;
}

/** The viewer's answer to one command: `result` is the viewer body (the host adds app and file); `error` is user-facing. */
export type QaapOfficeAgentResult = { readonly type: typeof QAAP_OFFICE_AGENT_RESULT; readonly requestId: number } & (
    { readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly error: string }
);

export function isQaapOfficeAgentResult(data: unknown): data is QaapOfficeAgentResult {
    if (!data || typeof data !== 'object') {
        return false;
    }
    const value = data as Partial<QaapOfficeAgentResult>;
    return value.type === QAAP_OFFICE_AGENT_RESULT && Number.isSafeInteger(value.requestId)
        && (value.ok === true || (value.ok === false && typeof (value as { error?: unknown }).error === 'string'));
}
