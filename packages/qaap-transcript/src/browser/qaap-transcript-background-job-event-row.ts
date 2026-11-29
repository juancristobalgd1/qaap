// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import {
    parseBackgroundJobResumePrompt,
    type QaapAgentBackgroundJobResumeEntry,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-background-job';

/*
 * The `[QAAP background job finished]` resume prompt is a user-role message (the agent must receive it in full),
 * but the user did not write it: the transcript draws it as a compact, centred system event
 * (`bg-1 finished · exit 0 · npm install`, the log tail behind a disclosure) instead of a right-aligned bubble.
 */

export const TRANSCRIPT_BG_JOB_EVENT_CLASS = 'theia-mobile-transcript-bg-job-event';

/** The event row for a resume prompt, or `undefined` when `content` is not one. */
export function createTranscriptBackgroundJobEventRow(content: string | undefined, doc: Document = document): HTMLElement | undefined {
    const entries = parseBackgroundJobResumePrompt(content);
    if (!entries) {
        return undefined;
    }
    const row = doc.createElement('div');
    row.className = TRANSCRIPT_BG_JOB_EVENT_CLASS;
    row.setAttribute('role', 'note');
    if (entries.length === 0) {
        // An unparseable prompt (older format): still a system event, never a user bubble.
        row.append(createEntry(doc, undefined));
        return row;
    }
    for (const entry of entries) {
        row.append(createEntry(doc, entry));
    }
    return row;
}

/** One-line summary of a finished job: `bg-1 finished · exit 0 · npm install`. */
export function formatBackgroundJobEventLabel(entry: QaapAgentBackgroundJobResumeEntry): string {
    return entry.command
        ? nls.localize('qaap/backgroundJobs/eventLabel', '{0} finished · {1} · {2}', entry.id, entry.outcome, entry.command)
        : nls.localize('qaap/backgroundJobs/eventLabelNoCommand', '{0} finished · {1}', entry.id, entry.outcome);
}

function createEntry(doc: Document, entry: QaapAgentBackgroundJobResumeEntry | undefined): HTMLElement {
    const details = doc.createElement('details');
    details.className = `${TRANSCRIPT_BG_JOB_EVENT_CLASS}-entry`;
    if (entry) {
        details.dataset.jobId = entry.id;
        details.dataset.outcome = entry.outcome.startsWith('exit 0') ? 'success' : 'failure';
    }

    const summary = doc.createElement('summary');
    summary.className = `${TRANSCRIPT_BG_JOB_EVENT_CLASS}-summary`;
    const icon = doc.createElement('span');
    icon.className = `codicon ${entry && entry.outcome.startsWith('exit 0') ? 'codicon-pass' : 'codicon-info'} ${TRANSCRIPT_BG_JOB_EVENT_CLASS}-icon`;
    icon.setAttribute('aria-hidden', 'true');
    const label = doc.createElement('span');
    label.className = `${TRANSCRIPT_BG_JOB_EVENT_CLASS}-label`;
    label.textContent = entry ? formatBackgroundJobEventLabel(entry) : nls.localize('qaap/backgroundJobs/eventGeneric', 'Background job finished');
    if (entry?.command) {
        label.title = entry.command;
    }
    summary.append(icon, label);
    details.append(summary);

    const log = doc.createElement('pre');
    log.className = `${TRANSCRIPT_BG_JOB_EVENT_CLASS}-log`;
    log.textContent = entry?.logTail || nls.localize('qaap/backgroundJobs/eventNoOutput', '(no output)');
    details.append(log);
    return details;
}
