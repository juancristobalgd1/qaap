// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

const ELLIPSIS = '…';

/** Shortens a session title so that the label fits in `maxLength` characters. */
export function formatSessionLabel(title: string, maxLength: number): string {
    const text = title.trim();
    if (text.length <= maxLength) {
        return text;
    }
    return text.slice(0, maxLength) + ELLIPSIS;
}
