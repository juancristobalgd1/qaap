// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapSidebarNoticePopoverModel } from './qaap-sidebar-notice-popover-model';

describe('QaapSidebarNoticePopoverModel.computePosition', () => {
    const viewport = { width: 1200, height: 800 };

    it('lines the popover right edge up with the button and opens it above', () => {
        const position = QaapSidebarNoticePopoverModel.computePosition({ left: 250, right: 286, top: 750 }, 320, viewport);
        expect(position.left).to.equal(8);
        expect(position.bottom).to.equal(800 - 750 + 8);
    });

    it('keeps the popover inside the window on both sides', () => {
        expect(QaapSidebarNoticePopoverModel.computePosition({ left: 1150, right: 1199, top: 700 }, 320, viewport).left).to.equal(1200 - 320 - 8);
        expect(QaapSidebarNoticePopoverModel.computePosition({ left: 0, right: 30, top: 700 }, 320, viewport).left).to.equal(8);
        expect(QaapSidebarNoticePopoverModel.computePosition({ left: 600, right: 640, top: 700 }, 320, viewport).left).to.equal(320);
    });

    it('limits the height to the room above the button', () => {
        const position = QaapSidebarNoticePopoverModel.computePosition({ left: 0, right: 30, top: 500 }, 320, viewport);
        expect(position.maxHeight).to.equal(800 - (800 - 500 + 8) - 8);
        expect(QaapSidebarNoticePopoverModel.computePosition({ left: 0, right: 30, top: 60 }, 320, viewport).maxHeight).to.equal(160);
    });
});
