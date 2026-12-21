// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Gap between the footer button and the popover that opens above it, and the margin kept to the window edges. */
const QAAP_SIDEBAR_NOTICE_POPOVER_GAP = 8;
const QAAP_SIDEBAR_NOTICE_POPOVER_MARGIN = 8;

export interface QaapSidebarNoticePopoverPosition {
    /** Distance from the left edge of the window, in px. */
    readonly left: number;
    /** Distance from the bottom edge of the window, in px: the popover sits above the footer button. */
    readonly bottom: number;
    /** Largest height that still fits above the button, in px. */
    readonly maxHeight: number;
}

export namespace QaapSidebarNoticePopoverModel {

    /**
     * Where the popover goes: its right edge lines up with the button's (the footer icons sit at the right of the
     * sidebar), kept inside the window, and above the button because the footer is the bottom of the sidebar.
     */
    export function computePosition(
        anchor: { readonly left: number; readonly right: number; readonly top: number },
        popoverWidth: number,
        viewport: { readonly width: number; readonly height: number },
    ): QaapSidebarNoticePopoverPosition {
        const maxLeft = Math.max(QAAP_SIDEBAR_NOTICE_POPOVER_MARGIN, viewport.width - popoverWidth - QAAP_SIDEBAR_NOTICE_POPOVER_MARGIN);
        const left = Math.min(Math.max(anchor.right - popoverWidth, QAAP_SIDEBAR_NOTICE_POPOVER_MARGIN), maxLeft);
        const bottom = Math.max(QAAP_SIDEBAR_NOTICE_POPOVER_MARGIN, viewport.height - anchor.top + QAAP_SIDEBAR_NOTICE_POPOVER_GAP);
        const maxHeight = Math.max(160, viewport.height - bottom - QAAP_SIDEBAR_NOTICE_POPOVER_MARGIN);
        return { left, bottom, maxHeight };
    }
}
