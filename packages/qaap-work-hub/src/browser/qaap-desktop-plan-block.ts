// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { QAAP_CLOUD_DEFAULT_URL } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';

/** Settings → Billing in the desktop app: it is free and has no plan; plans are for the cloud. */
export function createQaapDesktopPlanBlock(): HTMLElement {
    const section = document.createElement('section');
    section.className = 'qaap-billing';
    section.setAttribute('aria-label', nls.localize('qaap/billingSection/title', 'Billing'));
    section.append(
        createBlock(
            'device-desktop',
            nls.localize('qaap/desktopPlan/title', 'Desktop app'),
            nls.localize('qaap/desktopPlan/price', 'Free'),
            nls.localize('qaap/desktopPlan/description', 'Agents run on this computer, with your own AI subscriptions. No plan limits your projects or their space.'),
        ),
        createBlock(
            'cloud',
            nls.localize('qaap/desktopPlan/cloudTitle', 'Qaaq in the cloud'),
            nls.localize('qaap/desktopPlan/cloudPrice', 'Needs a plan'),
            nls.localize('qaap/desktopPlan/cloudDescription', 'Work from the web and your phone, and keep agents running with this computer off.'),
            createCloudLink(),
        ),
    );
    return section;
}

function createBlock(icon: string, title: string, price: string, description: string, action?: HTMLElement): HTMLElement {
    const row = document.createElement('div');
    row.className = 'qaap-billing-row';
    const badge = document.createElement('span');
    badge.className = `codicon codicon-${icon} qaap-billing-plan-icon`;
    badge.setAttribute('aria-hidden', 'true');
    const copy = document.createElement('div');
    copy.className = 'qaap-billing-row-copy';
    const heading = document.createElement('h4');
    heading.className = 'qaap-billing-title';
    heading.textContent = title;
    copy.append(heading, createLine(price, false), createLine(description, true));
    row.append(badge, copy);
    if (action) {
        action.classList.add('qaap-billing-row-action');
        row.append(action);
    }
    const block = document.createElement('div');
    block.className = 'qaap-billing-block qaap-billing-plan';
    block.append(row);
    return block;
}

function createLine(text: string, muted: boolean): HTMLElement {
    const line = document.createElement('p');
    line.className = muted ? 'qaap-billing-line theia-mod-muted' : 'qaap-billing-line';
    line.textContent = text;
    return line;
}

function createCloudLink(): HTMLAnchorElement {
    const link = document.createElement('a');
    link.className = 'qaap-billing-button';
    link.href = QAAP_CLOUD_DEFAULT_URL;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = nls.localize('qaap/desktopPlan/cloudAction', 'See plans');
    return link;
}
