// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createHash } from 'crypto';

/**
 * "Qaap repair": a failure on Qaap's side (not in the user's project) that Qaap detected while working, e.g. the
 * preview could not be captured. Instead of asking the user's agent to edit project files, Qaap files it as an issue
 * in its own repository (`QAAP_SELF_REPAIR_REPO`) so it gets fixed there.
 *
 * A report carries a fixed failure category and allowlisted metadata only, never the failure's text: messages can
 * embed project output (a dev server's stderr, route names), which pattern-based redaction cannot make safe.
 */
export type QaapSelfRepairKind = 'visual-capture';

export const QAAP_SELF_REPAIR_CATEGORIES = [
    'capture-failed',
    'capture-incomplete',
    'no-preview-target',
    'dev-server-not-ready',
    'preview-not-ready',
    'video-not-stored',
    'other',
] as const;
export type QaapSelfRepairCategory = typeof QAAP_SELF_REPAIR_CATEGORIES[number];

export interface QaapSelfRepairReport {
    readonly kind: QaapSelfRepairKind;
    readonly category: QaapSelfRepairCategory;
    readonly occurredAt: number;
    /** Harness of the turn (`claude`, `codex`…), when known. */
    readonly harness?: string;
    /** `QAAP_BUILD_SHA` of the backend that saw it. */
    readonly build?: string;
}

/** Label of the issues Qaap files about itself. */
export const QAAP_SELF_REPAIR_LABEL = 'qaap-repair';

const CATEGORY_TITLES: Record<QaapSelfRepairCategory, string> = {
    'capture-failed': 'The visual capture failed (headless browser or in-page capture error)',
    'capture-incomplete': 'The headless capture walked no page to the end',
    'no-preview-target': 'No runnable preview target was found for the project',
    'dev-server-not-ready': 'The project\'s dev server did not become ready for the capture',
    'preview-not-ready': 'The dev preview did not become ready, so nothing could be captured',
    'video-not-stored': 'The recorded walkthrough video could not be stored',
    other: 'Visual verification failed on Qaap\'s side for another reason',
};

/**
 * The fixed category of a Qaap-side visual capture failure, read from the messages Qaap itself writes for them. Only
 * the category leaves the backend; the message (which may quote project output) never does.
 */
export function classifyQaapVisualCaptureFailure(reason: string): QaapSelfRepairCategory {
    const text = reason.trim();
    if (/^Automatic capture failed/i.test(text) || /^Vista previa no disponible$/i.test(text) || /^Preview unavailable$/i.test(text)) {
        return 'capture-failed';
    }
    if (/could not capture the preview this time/i.test(text)) {
        return 'capture-incomplete';
    }
    if (/No runnable preview target/i.test(text)) {
        return 'no-preview-target';
    }
    if (/dev server did not become ready/i.test(text)) {
        return 'dev-server-not-ready';
    }
    if (/recorded video could not be stored/i.test(text)) {
        return 'video-not-stored';
    }
    if (/preview did not become ready|preview .*not .*ready/i.test(text)) {
        return 'preview-not-ready';
    }
    return 'other';
}

/** Same kind and category, same issue. */
export function qaapSelfRepairFingerprint(report: Pick<QaapSelfRepairReport, 'kind' | 'category'>): string {
    return createHash('sha256').update(`${report.kind}\n${report.category}`).digest('hex').slice(0, 16);
}

/** The hidden marker that ties an issue to its fingerprint (found again by a later report). */
export function qaapSelfRepairMarker(fingerprint: string): string {
    return `<!-- qaap-repair:${fingerprint} -->`;
}

export function qaapSelfRepairIssueTitle(report: QaapSelfRepairReport): string {
    return `Qaap repair: ${CATEGORY_TITLES[report.category]}`;
}

export function qaapSelfRepairIssueBody(report: QaapSelfRepairReport, fingerprint: string): string {
    return [
        qaapSelfRepairMarker(fingerprint),
        'Qaap detected a failure on its own side while working and reported it here instead of asking the user\'s agent to change their project.',
        '',
        `- **Kind:** ${report.kind}`,
        `- **Category:** \`${report.category}\` (${CATEGORY_TITLES[report.category]})`,
        `- **Harness:** ${report.harness ?? 'unknown'}`,
        `- **Build:** ${report.build ?? 'unknown'}`,
        `- **First seen:** ${new Date(report.occurredAt).toISOString()}`,
        '',
        '_Reports carry a fixed category and the metadata above only: no user, project, message, path or URL. '
        + 'Reproduce from the category and the code path that writes it. Later occurrences are added as comments._',
    ].join('\n');
}

export function qaapSelfRepairOccurrenceComment(report: QaapSelfRepairReport, count: number): string {
    return [
        `Seen again${count > 1 ? ` (${count} more times since the last note)` : ''}.`,
        '',
        `- **Harness:** ${report.harness ?? 'unknown'}`,
        `- **Build:** ${report.build ?? 'unknown'}`,
        `- **Last seen:** ${new Date(report.occurredAt).toISOString()}`,
    ].join('\n');
}

const METADATA_PATTERN = /^[\w.@:/-]{1,64}$/;

/** Allowlisted short metadata value (harness id, build sha), else `undefined`. */
export function qaapSelfRepairMetadata(value: unknown): string | undefined {
    return typeof value === 'string' && METADATA_PATTERN.test(value) ? value : undefined;
}

/** Accepts only the documented shape from an untrusted body (a tenant backend); anything else is dropped. */
export function parseQaapSelfRepairReport(value: unknown): QaapSelfRepairReport | undefined {
    if (!value || typeof value !== 'object') {
        return undefined;
    }
    const raw = value as Record<string, unknown>;
    if (raw.kind !== 'visual-capture'
        || !(QAAP_SELF_REPAIR_CATEGORIES as readonly unknown[]).includes(raw.category)
        || typeof raw.occurredAt !== 'number' || !Number.isFinite(raw.occurredAt)) {
        return undefined;
    }
    return {
        kind: 'visual-capture',
        category: raw.category as QaapSelfRepairCategory,
        occurredAt: raw.occurredAt,
        harness: qaapSelfRepairMetadata(raw.harness),
        build: qaapSelfRepairMetadata(raw.build),
    };
}
