// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

describe('header IDE/Agents switch CSS', () => {
    const projectsCss = fs.readFileSync(
        path.join(__dirname, '..', '..', 'src', 'browser', 'style', 'mobile-workbench-projects.css'),
        'utf8',
    );
    const sidebarCss = fs.readFileSync(
        path.join(__dirname, '..', '..', 'src', 'browser', 'style', 'qaap-work-hub-sessions-sidebar.css'),
        'utf8',
    );
    const ideCss = fs.readFileSync(
        path.join(__dirname, '..', '..', '..', 'qaap-product-theme', 'src', 'browser', 'style', 'qaap-workbench-top-bar.css'),
        'utf8',
    );
    const workHubCss = fs.readFileSync(
        path.join(__dirname, '..', '..', 'src', 'browser', 'style', 'mobile-workbench-work-hub.css'),
        'utf8',
    );
    const headerTabsCss = fs.readFileSync(
        path.join(__dirname, '..', '..', 'src', 'browser', 'style', 'qaap-work-hub-header-tabs.css'),
        'utf8',
    );
    const conversationCss = fs.readFileSync(
        path.join(__dirname, '..', '..', 'src', 'browser', 'style', 'mobile-workbench-conversation.css'),
        'utf8',
    );

    it('centers the Work Hub switch outside the tabbed header, and starts the IDE bar with it', () => {
        expect(projectsCss).to.match(
            /\.theia-mobile-projects-header-ide-agents-switch\s*\{[^}]*position:\s*absolute;[^}]*left:\s*50%;[^}]*transform:\s*translateX\(-50%\)/s,
        );
        // The IDE keeps the switch where the Work Hub sessions sidebar head carries it: the sidebar toggle leads
        // the top bar and the switch follows it.
        expect(ideCss).to.match(/#theia-top-panel>#theia\\:workbench-nav\s*\{[^}]*order:\s*0;/s);
        expect(ideCss).to.match(/#theia-top-panel>#theia\\:workbench-view-mode-center\s*\{[^}]*order:\s*1;[^}]*justify-content:\s*flex-start/s);
        expect(ideCss).not.to.match(/workbench-view-mode-center\s*\{[^}]*translateX\(-50%\)/s);
    });

    it('keeps the shared switch compact for icon-only controls', () => {
        expect(ideCss).to.match(
            /\.theia-workbench-view-mode-switch\s*\{[^}]*width:\s*72px;[^}]*max-width:\s*72px/s,
        );
        expect(ideCss).to.match(
            /@container \(max-width:\s*104px\)[\s\S]*?\.theia-workbench-view-mode-switch \.theia-qaap-segmented-option-label\s*\{[^}]*display:\s*none/s,
        );
        expect(ideCss).to.match(
            /\.theia-workbench-view-mode-switch \.theia-qaap-segmented-option-label\s*\{[^}]*display:\s*none/s,
        );
        expect(ideCss).to.match(
            /\.theia-workbench-view-mode-switch \.theia-qaap-segmented-option\s*\{[^}]*flex:\s*0 0 28px;[^}]*width:\s*28px;[^}]*padding:\s*5px 4px/s,
        );
    });

    it('shows the IDE/Agents switch in the sessions sidebar head (sessions list only) instead of the app name', () => {
        expect(sidebarCss).not.to.include('.theia-mobile-work-hub-sessions-sidebar-view-switch');
        expect(headerTabsCss).to.match(
            /\.theia-mobile-work-hub-sessions-sidebar:not\(\.theia-mod-settings\):not\(\.theia-mod-pull-requests\) \.qaap-mod-has-view-mode \.theia-mobile-work-hub-sessions-sidebar-view-mode\s*\{[^}]*display:\s*flex/s,
        );
        expect(headerTabsCss).to.match(/\.qaap-mod-has-view-mode \.theia-mobile-work-hub-sessions-sidebar-brand\s*\{[^}]*display:\s*none/s);
        // The sidebar toggle (close) leads the head, left of the switch.
        expect(headerTabsCss).to.match(/\.qaap-mod-has-view-mode \.theia-mobile-work-hub-sessions-sidebar-close\s*\{[^}]*order:\s*-1/s);
        // The switch is as tall as the head's 28px icon buttons.
        expect(headerTabsCss).to.match(
            /\.theia-mobile-work-hub-sessions-sidebar-view-mode \.theia-workbench-view-mode-switch \.theia-qaap-segmented-bar\.theia-mod-icon-only\s*\{[^}]*height:\s*28px;/s,
        );
    });

    it('hides the close button of a lone conversation tab', () => {
        expect(headerTabsCss).to.match(/\.qaap-work-hub-conversation-tab:only-child \.qaap-work-hub-conversation-tab-close\s*\{[^}]*display:\s*none/s);
    });

    it('drops the bottom border of the project, branch and Run in popover headers', () => {
        expect(workHubCss).to.match(
            /\.qaap-sticky-composer-sheet-popover\.theia-mod-project-sheet \.theia-mobile-sticky-composer-sheet-header,\s*\.qaap-sticky-composer-sheet-popover\.theia-mod-branch-sheet \.theia-mobile-sticky-composer-sheet-header\s*\{[^}]*border-bottom:\s*none/s,
        );
    });

    it('takes the project picker, the centred switch and the "+" menu out of the tabbed desktop header', () => {
        expect(headerTabsCss).to.match(
            /\.qaap-mod-conversation-tabs \.theia-mobile-projects-header-project,[\s\S]*?\.qaap-mod-conversation-tabs \.theia-mobile-projects-header-ide-agents-switch,[\s\S]*?\.qaap-mod-conversation-tabs \.qaap-work-hub-toolbar-menu-button\s*\{[^}]*display:\s*none !important/,
        );
        // Every width: the tabbed header is not inside a media query; only the switch stays desktop-only.
        expect(headerTabsCss.indexOf('.qaap-mod-conversation-tabs .qaap-work-hub-toolbar-menu-button'))
            .to.be.lessThan(headerTabsCss.indexOf('@media (min-width: 768px) and (pointer: fine)'));
        expect(headerTabsCss).not.to.include('.qaap-work-hub-header-leading-switch');
    });

    it('re-enables pointer events on the empty-welcome project link and defines horizontal tab scroll fades', () => {
        expect(headerTabsCss).to.match(/\.qaap-empty-welcome-project\s*\{[^}]*pointer-events:\s*auto;/s);
        expect(headerTabsCss).to.match(/\.qaap-work-hub-conversation-tabs-list\.qaap-mod-fade-left\s*\{[^}]*mask-image:\s*linear-gradient/s);
        expect(headerTabsCss).to.match(/\.qaap-work-hub-conversation-tabs-list\.qaap-mod-fade-right\s*\{[^}]*mask-image:\s*linear-gradient/s);
        expect(headerTabsCss).to.match(/\.qaap-work-hub-conversation-tabs-list\.qaap-mod-fade-left\.qaap-mod-fade-right\s*\{[^}]*mask-image:\s*linear-gradient/s);
    });

    it('pins the execution cluster to the right of the header, away from the switch', () => {
        expect(projectsCss).to.match(
            /\.theia-mobile-projects-header-execution-cluster\s*\{[^}]*margin-left:\s*auto/s,
        );
        expect(projectsCss).to.match(
            /\.theia-mobile-projects-header-main:has\(\.theia-mobile-projects-header-ide-agents-switch:not\(\[hidden\]\)\)\s+\.theia-mobile-projects-header-execution-cluster\s*\{[^}]*margin-left:\s*auto/s,
        );
        expect(workHubCss).to.match(
            /\.theia-mobile-projects\.theia-mod-agents-hub-shell-active\s+\.theia-mobile-projects-header-execution-cluster,[\s\S]*?\.qaap-work-hub-chat-view-widget\s+\.theia-mobile-projects-header-execution-cluster\s*\{[^}]*margin-left:\s*auto/s,
        );
        expect(projectsCss).to.include('.theia-mobile-projects-header-actions:not(:has(> :not([hidden])))');
    });

    it('keeps the execution cluster from creating page-level horizontal overflow', () => {
        expect(workHubCss).to.match(
            /\.theia-mobile-projects\.theia-mod-agents-hub-shell-active\s+\.theia-mobile-projects-header-execution-cluster,[\s\S]*?\.qaap-work-hub-chat-view-widget\s+\.theia-mobile-projects-header-execution-cluster\s*\{[\s\S]*?flex:\s*0 0 auto;[\s\S]*?flex-shrink:\s*0;[\s\S]*?justify-content:\s*flex-end;/,
        );
    });

    it('removes Chat chrome while the Work Hub Settings surface is active', () => {
        expect(workHubCss).to.match(
            /\.theia-mobile-projects\.theia-mod-work-hub-settings-active\s*>\s*\.theia-mobile-projects-header\s*\{[^}]*display:\s*none\s*!important/s,
        );
    });

    it('only shows the Settings sidebar opener while the sidebar is collapsed', () => {
        expect(workHubCss).to.match(
            /\.theia-mobile-work-hub-settings-sidebar-toggle-open\s*\{[^}]*display:\s*none\s*!important/s,
        );
        expect(workHubCss).to.match(
            /\.theia-mobile-work-hub-settings-layout\.theia-mod-sidebar-collapsed\s+\.theia-mobile-work-hub-settings-sidebar-toggle-open\s*\{[^}]*display:\s*inline-flex\s*!important/s,
        );
    });

    it('keeps compact project labels short on narrow headers', () => {
        expect(workHubCss).to.match(
            /@media \(max-width:\s*767px\)[\s\S]*?\.theia-mobile-projects-header-project\.theia-mod-compact-project \.theia-mobile-projects-header-project-label\s*\{[\s\S]*?max-width:\s*clamp\(96px,\s*34vw,\s*148px\)/,
        );
    });

    it('reserves no band under the composer stage', () => {
        expect(conversationCss).to.match(
            /\.theia-mobile-projects-sticky-composer-card\.theia-mod-codex \.theia-mobile-projects-sticky-composer-stage\s*\{[^}]*padding-bottom:\s*0;/s,
        );
        expect(conversationCss).to.not.match(
            /sticky-composer-stage[^{]*\{[^}]*padding-bottom:\s*calc\(/s,
        );
    });
});
