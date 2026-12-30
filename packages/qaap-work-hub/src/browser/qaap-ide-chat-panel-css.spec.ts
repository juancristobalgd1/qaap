// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Product rules for the Work Hub chat docked in the classic IDE's right side panel.
 * They live in CSS, so pin them here: removing them silently brings back duplicated
 * views or hides the chat tab.
 */
describe('IDE chat panel CSS', () => {
    const baseCss = fs.readFileSync(
        path.join(__dirname, '..', '..', 'src', 'browser', 'style', 'mobile-workbench-base.css'),
        'utf8',
    );

    it('hides the Browser/Files/Terminal views picker in the IDE chat panel (the IDE has its own views)', () => {
        expect(baseCss).to.match(
            /body\.theia-mobile-mod-desktop-ide\s+\.qaap-work-hub-chat-view-widget\s+\.theia-mobile-projects-header-execution-tabs\s*\{[^}]*display:\s*none\s*!important;/s,
        );
    });

    it('shows the chat tab in the IDE right side panel tab bar', () => {
        expect(baseCss).to.match(
            /body\.theia-mobile-mod-desktop-ide\s+\.lm-TabBar\.theia-app-right\.theia-app-sides\s+#shell-tab-chat-view-widget\s*\{[^}]*display:\s*flex\s*!important;/s,
        );
    });

    it('hides the redundant project switcher and compact empty-chat project cluster in the IDE chat header', () => {
        const rule = new RegExp([
            'body\\.theia-mobile-mod-desktop-ide\\s+\\.qaap-work-hub-chat-view-widget\\s+\\.theia-mobile-projects-header-project-switcher,\\s*',
            'body\\.theia-mobile-mod-desktop-ide\\s+\\.qaap-work-hub-chat-view-widget\\s+\\.theia-mobile-projects-header-project\\.theia-mod-compact-project\\s*',
            '\\{[^}]*display:\\s*none\\s*!important;',
        ].join(''), 's');
        expect(baseCss).to.match(rule);
    });

    it('hides the redundant project and branch welcome workspace controls in the IDE chat panel without hiding destination', () => {
        const rule = new RegExp([
            'body\\.theia-mobile-mod-desktop-ide\\s+\\.qaap-work-hub-chat-view-widget\\s+',
            '\\.qaap-empty-welcome-workspace-controls\\s*>\\s*\\[data-workspace-control="project"\\],\\s*',
            'body\\.theia-mobile-mod-desktop-ide\\s+\\.qaap-work-hub-chat-view-widget\\s+',
            '\\.qaap-empty-welcome-workspace-controls\\s*>\\s*\\[data-workspace-control="branch"\\]\\s*',
            '\\{[^}]*display:\\s*none\\s*!important;',
        ].join(''), 's');
        expect(baseCss).to.match(rule);
        expect(baseCss).to.not.match(/data-workspace-control="destination"/);
        const broadHide = new RegExp([
            'body\\.theia-mobile-mod-desktop-ide\\s+\\.qaap-work-hub-chat-view-widget\\s+',
            '\\.qaap-empty-welcome-workspace-controls(?:\\s*>\\s*\\.qaap-empty-welcome-project)?\\s*\\{[^}]*display:\\s*none',
        ].join(''), 's');
        expect(baseCss).to.not.match(broadHide);
    });

    it('hides the ADE view-mode switch, shortcuts nav, and sessions footer in the IDE chat sessions sidebar', () => {
        const rule = new RegExp([
            'body\\.theia-mobile-mod-desktop-ide\\s+\\.qaap-work-hub-chat-view-widget\\s+\\.theia-mobile-work-hub-sessions-sidebar\\s+',
            '\\.theia-mobile-work-hub-sessions-sidebar-view-mode,\\s*',
            'body\\.theia-mobile-mod-desktop-ide\\s+\\.qaap-work-hub-chat-view-widget\\s+\\.theia-mobile-work-hub-sessions-sidebar\\s+',
            '\\.theia-mobile-work-hub-sessions-sidebar-nav,\\s*',
            'body\\.theia-mobile-mod-desktop-ide\\s+\\.qaap-work-hub-chat-view-widget\\s+',
            '\\.theia-mobile-work-hub-sessions-sidebar:not\\(\\.theia-mod-settings\\):not\\(\\.theia-mod-pull-requests\\):not\\(\\.theia-mod-issues\\)\\s+',
            '\\.theia-mobile-work-hub-sessions-sidebar-foot\\s*\\{[^}]*display:\\s*none\\s*!important;',
        ].join(''), 's');
        expect(baseCss).to.match(rule);
    });

    it('suppresses the focus ring on the IDE chat root widget only, not on its descendants', () => {
        const rule = new RegExp([
            'body\\.theia-mobile-mod-desktop-ide\\s+\\.qaap-work-hub-chat-view-widget:focus,\\s*',
            'body\\.theia-mobile-mod-desktop-ide\\s+\\.qaap-work-hub-chat-view-widget:focus-visible\\s*\\{[^}]*outline:\\s*none\\s*!important;',
        ].join(''), 's');
        expect(baseCss).to.match(rule);
        // Descendants must not be matched by the root rule.
        expect(baseCss).to.not.match(/qaap-work-hub-chat-view-widget\s+\*:focus/);
    });

    it('hides the right activity bar rail in mobile fullwidth AI chat mode', () => {
        const rule = new RegExp([
            'body\\.theia-mod-mobile-ai-chat-fullwidth\\s+\\.lm-TabBar\\.theia-app-right\\.theia-app-sides,\\s*',
            'body\\.theia-mod-mobile-ai-chat-fullwidth\\s+\\.theia-app-activity-bar-right\\s*\\{[^}]*display:\\s*none\\s*!important;',
        ].join(''), 's');
        expect(baseCss).to.match(rule);
    });
});
