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
    | { readonly status: 'picking' | 'fallback' | 'cancelled' }
);

export function isQaapOfficePickRequest(data: unknown): data is QaapOfficePickRequest {
    if (!data || typeof data !== 'object') {
        return false;
    }
    const value = data as Partial<QaapOfficePickRequest>;
    return value.type === QAAP_OFFICE_PICK && Number.isSafeInteger(value.requestId)
        && (value.handle === undefined || Number.isSafeInteger(value.handle));
}
