// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** One open page (browser tab) of a preview scope, as the URL field menu lists it. */
export interface QaapAgentPreviewChromePage {
    readonly id: string;
    readonly label: string;
    readonly url?: string;
    readonly active: boolean;
    /** The project preview tab; it cannot be closed. */
    readonly primary: boolean;
}

/**
 * Supplies the open pages of a preview scope to the URL field menu, so the menu can switch,
 * close and add pages without the chrome knowing how the host stores tabs.
 */
export interface QaapAgentPreviewChromePagesProvider {
    listPages(): readonly QaapAgentPreviewChromePage[];
    activatePage(id: string): void;
    closePage(id: string): void;
    canAddPage(): boolean;
    addPage(): void;
}
