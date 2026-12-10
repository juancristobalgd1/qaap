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
