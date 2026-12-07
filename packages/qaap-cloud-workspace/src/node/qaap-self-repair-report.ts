// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createHash } from 'crypto';

/**
 * "Qaap repair": a failure on Qaap's side (not in the user's project) that Qaap detected while working, e.g. the
 * preview could not be captured. Instead of asking the user's agent to edit project files, Qaap files it as an issue
 * in its own repository (`QAAP_SELF_REPAIR_REPO`) so it gets fixed there. The report carries no user data.
 */
export type QaapSelfRepairKind = 'visual-capture';

export interface QaapSelfRepairReport {
    readonly kind: QaapSelfRepairKind;
    /** What failed, already anonymised by {@link sanitizeQaapSelfRepairText}. */
    readonly summary: string;
    readonly occurredAt: number;
    /** Harness of the turn (`claude`, `codex`…), when known. */
    readonly harness?: string;
    /** `QAAP_BUILD_SHA` of the backend that saw it. */
    readonly build?: string;
}

/** Label of the issues Qaap files about itself. */
export const QAAP_SELF_REPAIR_LABEL = 'qaap-repair';
export const QAAP_SELF_REPAIR_SUMMARY_MAX = 400;

const HOME_OR_WORKSPACE_PATH = /(?:\/(?:Users|home|workspace|root|tmp|var|opt|private)\/|[A-Za-z]:\\)[^\s'"`)\]]*/g;
const URL_PATTERN = /\bhttps?:\/\/[^\s'"`)\]]+/g;
const EMAIL_PATTERN = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
const TOKEN_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9-]{20,}|[A-Fa-f0-9]{32,})\b/g;
const PREVIEW_ID_PATTERN = /\bu-[a-z0-9-]{8,}\b/g;

/**
 * Removes what could identify a user or a project from a failure message: absolute paths, URLs (preview hosts carry
 * the login), e-mail addresses, tokens and preview ids. Collapses whitespace and caps the length.
 */
export function sanitizeQaapSelfRepairText(text: string): string {
    return text
        .replace(URL_PATTERN, '<url>')
        .replace(HOME_OR_WORKSPACE_PATH, '<path>')
        .replace(EMAIL_PATTERN, '<email>')
        .replace(TOKEN_PATTERN, '<redacted>')
        .replace(PREVIEW_ID_PATTERN, '<preview>')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, QAAP_SELF_REPAIR_SUMMARY_MAX);
}

/**
 * Same failure, same fingerprint: numbers, quoted values and placeholders are normalised, so "port 5173" and
 * "port 4321" land in one issue.
 */
export function qaapSelfRepairFingerprint(report: Pick<QaapSelfRepairReport, 'kind' | 'summary'>): string {
    const normalized = report.summary
        .toLowerCase()
        .replace(/<[a-z]+>/g, '')
        .replace(/["'`][^"'`]*["'`]/g, '""')
        .replace(/\d+/g, '0')
        .replace(/\s+/g, ' ')
        .trim();
    return createHash('sha256').update(`${report.kind}\n${normalized}`).digest('hex').slice(0, 16);
}

/** The hidden marker that ties an issue to its fingerprint (found again by a later report). */
export function qaapSelfRepairMarker(fingerprint: string): string {
    return `<!-- qaap-repair:${fingerprint} -->`;
}

const KIND_TITLES: Record<QaapSelfRepairKind, string> = {
    'visual-capture': 'Visual verification could not capture the preview',
};

export function qaapSelfRepairIssueTitle(report: QaapSelfRepairReport): string {
    const detail = report.summary.length > 80 ? `${report.summary.slice(0, 77)}…` : report.summary;
    return `Qaap repair: ${KIND_TITLES[report.kind]}${detail ? ` — ${detail}` : ''}`;
}

export function qaapSelfRepairIssueBody(report: QaapSelfRepairReport, fingerprint: string): string {
    return [
        qaapSelfRepairMarker(fingerprint),
        'Qaap detected a failure on its own side while working and reported it here instead of asking the user\'s agent to change their project.',
        '',
        `- **Kind:** ${report.kind}`,
        `- **What failed:** ${report.summary || '(no detail)'}`,
        `- **Harness:** ${report.harness ?? 'unknown'}`,
        `- **Build:** ${report.build ?? 'unknown'}`,
        `- **First seen:** ${new Date(report.occurredAt).toISOString()}`,
        '',
        '_The report is anonymised: no user, project, path or URL is included. Later occurrences are added as comments._',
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

/** Accepts only the documented shape from an untrusted body; anything else is dropped. */
export function parseQaapSelfRepairReport(value: unknown): QaapSelfRepairReport | undefined {
    if (!value || typeof value !== 'object') {
        return undefined;
    }
    const raw = value as Record<string, unknown>;
    if (raw.kind !== 'visual-capture' || typeof raw.summary !== 'string' || typeof raw.occurredAt !== 'number' || !Number.isFinite(raw.occurredAt)) {
        return undefined;
    }
    const short = (field: unknown): string | undefined =>
        typeof field === 'string' && /^[\w.@:/-]{1,64}$/.test(field) ? field : undefined;
    return {
        kind: 'visual-capture',
        // Sanitised again on the receiving side: the sender is a tenant backend.
        summary: sanitizeQaapSelfRepairText(raw.summary),
        occurredAt: raw.occurredAt,
        harness: short(raw.harness),
        build: short(raw.build),
    };
}
