// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { isQaapIndependentReviewRejectedReport } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';

/** Visual tone of a turn's closing report. */
export type MobileTurnClosingTone = 'blocked' | 'warning' | 'failed' | 'done';

export const MOBILE_TURN_CLOSING_REPORT_CLASS = 'theia-mobile-turn-closing-report';

/**
 * Reads the store's closing report ("Blocked — needs your input: …", then "Checks: …",
 * "Independent review: …", "Changes: …") into a tone, a short title and the informative details.
 * Details that say nothing ("not run", "not measured", "none", "skipped") and redundant "Changes: …"
 * summaries (already shown in the Files Changed card and composer Changes pill) are dropped.
 */
export function parseMobileTurnClosingReport(report: string): {
    tone: MobileTurnClosingTone;
    title: string;
    details: string[];
    reviewRejected: boolean;
} {
    const [headline = '', ...rest] = report.split('\n').map(line => line.trim()).filter(Boolean);
    const details = rest
        .filter(line => !/^[^:]+:\s*(?:not run|not measured|none|skipped)\.?$/i.test(line))
        .filter(line => !/^changes\s*:/i.test(line))
        .map(line => line.replace(/\.$/, ''));
    const reviewRejected = isQaapIndependentReviewRejectedReport(report);
    if (/^blocked\b/i.test(headline)) {
        // The question itself is the last line of the answer right above this row
        // (`stripQaapControlMarkersForDisplay` keeps it), so the row does not repeat it.
        return {
            tone: 'blocked',
            title: nls.localize('qaap/transcript/closing/needsInput', 'Needs your input'),
            details,
            reviewRejected,
        };
    }
    if (/^failed\b/i.test(headline)) {
        return { tone: 'failed', title: stripTrailingPeriod(headline), details, reviewRejected };
    }
    if (/^completed with warnings\b/i.test(headline)) {
        return { tone: 'warning', title: stripTrailingPeriod(headline), details, reviewRejected };
    }
    return { tone: 'done', title: stripTrailingPeriod(headline), details: [], reviewRejected };
}

function stripTrailingPeriod(text: string): string {
    return text.replace(/\.$/, '');
}

const TONE_ICONS: Record<MobileTurnClosingTone, string> = {
    blocked: 'codicon-comment-discussion',
    warning: 'codicon-warning',
    failed: 'codicon-error',
    done: 'codicon-pass',
};

/**
 * A quiet one-line closing row under the answer, in place of a raw "Error: …" text block. `undefined` when it would add nothing:
 * the turn is done, or it ends with a question, which the answer above already asks.
 */
export function createMobileTurnClosingReportElement(report: string): HTMLElement | undefined {
    const { tone, title, details } = parseMobileTurnClosingReport(report);
    if (tone === 'done' || tone === 'blocked' && details.length === 0) {
        return undefined;
    }
    const row = document.createElement('div');
    row.className = `${MOBILE_TURN_CLOSING_REPORT_CLASS} theia-mod-${tone}`;
    const icon = document.createElement('span');
    icon.className = `codicon ${TONE_ICONS[tone]} ${MOBILE_TURN_CLOSING_REPORT_CLASS}-icon`;
    icon.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = `${MOBILE_TURN_CLOSING_REPORT_CLASS}-title`;
    label.textContent = title;
    row.append(icon, ...(tone === 'blocked' ? [] : [label]));
    if (details.length > 0) {
        const detail = document.createElement('span');
        detail.className = `${MOBILE_TURN_CLOSING_REPORT_CLASS}-details`;
        detail.textContent = details.join(' · ');
        row.append(detail);
    }
    row.title = report;
    return row;
}
