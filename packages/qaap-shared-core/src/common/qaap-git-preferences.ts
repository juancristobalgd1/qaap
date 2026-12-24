// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Git preferences of the signed-in user (Settings → Git; served by `@theia/qaap-cloud-workspace`).
 *
 * Every field is optional: an unset field keeps the behaviour the product had before the setting existed.
 * The server validates every update with {@link parseQaapGitPreferencesUpdate}; the browser shows what it returns.
 */

import { nls } from '@theia/core/lib/common/nls';

export const QAAP_GIT_PREFERENCES_API_PATH = '/qaap/api/git-preferences';

/** `auto`: ready for review, a draft only while verification is red. `draft`: always a draft (red stays a draft). */
export type QaapGitPullRequestMode = 'auto' | 'draft';

/** Days a conversation worktree is kept before the worktree GC may collect it; `0` means never. */
export type QaapGitWorktreeRetentionDays = 0 | 7 | 14 | 30;

export const QAAP_GIT_WORKTREE_RETENTION_VALUES: readonly QaapGitWorktreeRetentionDays[] = [0, 7, 14, 30];

export const QAAP_GIT_AUTOFIX_MAX_ATTEMPTS = 10;

export const QAAP_GIT_COMMIT_AUTHOR_NAME_MAX_LENGTH = 100;
export const QAAP_GIT_COMMIT_AUTHOR_EMAIL_MAX_LENGTH = 254;

export interface QaapGitPreferences {
    readonly pullRequestMode?: QaapGitPullRequestMode;
    /** Autofix choice for a task's pull request when its conversation has no explicit choice of its own. */
    readonly autofixByDefault?: boolean;
    /** Automatic fixes of a pull request in a row before it goes back to the user (1 to {@link QAAP_GIT_AUTOFIX_MAX_ATTEMPTS}). */
    readonly autofixMaxAttempts?: number;
    readonly commitAuthorName?: string;
    readonly commitAuthorEmail?: string;
    readonly worktreeRetentionDays?: QaapGitWorktreeRetentionDays;
}

export const QAAP_GIT_PREFERENCE_FIELDS: readonly (keyof QaapGitPreferences)[] = [
    'pullRequestMode',
    'autofixByDefault',
    'autofixMaxAttempts',
    'commitAuthorName',
    'commitAuthorEmail',
    'worktreeRetentionDays',
];

/** What this deployment can do; the UI hides the options that would have no effect. */
export interface QaapGitPreferencesCapabilities {
    /** `QAAP_PR_AUTOFIX` is on, so the autofix choice has an effect. */
    readonly autofix: boolean;
    /** The deployment's own attempts (`QAAP_PR_AUTOFIX_MAX_ATTEMPTS`), used while the user chose none. */
    readonly autofixMaxAttempts?: number;
    /** Task pull requests are on (`QAAP_TASK_PR`), so the pull request options have an effect. */
    readonly taskPullRequests: boolean;
    /** The worktree GC's own retention in days (`QAAP_WORKTREE_GC_DAYS`); `0` means the GC is off. */
    readonly worktreeRetentionDays: number;
}

export interface QaapGitPreferencesResponse {
    readonly preferences: QaapGitPreferences;
    readonly capabilities: QaapGitPreferencesCapabilities;
}

/**
 * Body of `POST {@link QAAP_GIT_PREFERENCES_API_PATH}`: the fields to change. A present field sets it, `null` clears
 * it (back to the default), an absent field is left as it is. The commit author name and email travel together.
 */
export type QaapGitPreferencesPatch = { readonly [Field in keyof QaapGitPreferences]?: QaapGitPreferences[Field] | null };

export type QaapGitPreferencesParseResult =
    | { readonly ok: true; readonly patch: QaapGitPreferencesPatch }
    | { readonly ok: false; readonly error: string };

// Control characters (line breaks and tabs included) and the two characters git refuses in an identity.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_NAME_CHARACTERS = /[<>]/;
const EMAIL_PATTERN = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

type FieldResult = { readonly value: string } | { readonly error: string };

function parseAuthorName(value: unknown): FieldResult {
    if (typeof value !== 'string') {
        return { error: nls.localize('theia/qaap/gitPreferences/authorNameText', 'The author name must be text.') };
    }
    const name = value.trim();
    if (!name || name.length > QAAP_GIT_COMMIT_AUTHOR_NAME_MAX_LENGTH) {
        return { error: nls.localize('theia/qaap/gitPreferences/authorNameLength', 'The author name must be 1 to {0} characters.', String(QAAP_GIT_COMMIT_AUTHOR_NAME_MAX_LENGTH)) };
    }
    if (CONTROL_CHARACTERS.test(name) || FORBIDDEN_NAME_CHARACTERS.test(name)) {
        return { error: nls.localize('theia/qaap/gitPreferences/authorNameCharacters', 'The author name cannot contain line breaks, control characters, < or >.') };
    }
    return { value: name };
}

function parseAuthorEmail(value: unknown): FieldResult {
    if (typeof value !== 'string') {
        return { error: nls.localize('theia/qaap/gitPreferences/authorEmailText', 'The author email must be text.') };
    }
    const email = value.trim();
    if (!email || email.length > QAAP_GIT_COMMIT_AUTHOR_EMAIL_MAX_LENGTH || CONTROL_CHARACTERS.test(email) || !EMAIL_PATTERN.test(email)) {
        return { error: nls.localize('theia/qaap/gitPreferences/authorEmailInvalid', 'Enter a valid author email (up to {0} characters).', String(QAAP_GIT_COMMIT_AUTHOR_EMAIL_MAX_LENGTH)) };
    }
    return { value: email };
}

/**
 * Validates a `POST` body. Unknown fields are refused, every value is checked by its own rule, and the author name and
 * email must be sent together (both values, or both `null`).
 */
export function parseQaapGitPreferencesUpdate(body: unknown): QaapGitPreferencesParseResult {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return { ok: false, error: nls.localize('theia/qaap/gitPreferences/bodyObject', 'The body must be a JSON object.') };
    }
    const raw = body as Record<string, unknown>;
    if (Object.keys(raw).some(key => !(QAAP_GIT_PREFERENCE_FIELDS as readonly string[]).includes(key))) {
        return { ok: false, error: nls.localize('theia/qaap/gitPreferences/unknownField', 'Unknown Git preference.') };
    }
    const patch: Record<string, unknown> = {};
    if (raw.pullRequestMode !== undefined) {
        if (raw.pullRequestMode !== null && raw.pullRequestMode !== 'auto' && raw.pullRequestMode !== 'draft') {
            return { ok: false, error: nls.localize('theia/qaap/gitPreferences/pullRequestMode', '"pullRequestMode" must be "auto" or "draft".') };
        }
        patch.pullRequestMode = raw.pullRequestMode;
    }
    if (raw.autofixByDefault !== undefined) {
        if (raw.autofixByDefault !== null && typeof raw.autofixByDefault !== 'boolean') {
            return { ok: false, error: nls.localize('theia/qaap/gitPreferences/autofixByDefault', '"autofixByDefault" must be true or false.') };
        }
        patch.autofixByDefault = raw.autofixByDefault;
    }
    if (raw.autofixMaxAttempts !== undefined) {
        const attempts = raw.autofixMaxAttempts;
        if (attempts !== null && !(typeof attempts === 'number' && Number.isInteger(attempts) && attempts >= 1 && attempts <= QAAP_GIT_AUTOFIX_MAX_ATTEMPTS)) {
            return {
                ok: false,
                error: nls.localize('theia/qaap/gitPreferences/autofixMaxAttempts', '"autofixMaxAttempts" must be a whole number from 1 to {0}.', String(QAAP_GIT_AUTOFIX_MAX_ATTEMPTS)),
            };
        }
        patch.autofixMaxAttempts = attempts;
    }
    if (raw.worktreeRetentionDays !== undefined) {
        if (raw.worktreeRetentionDays !== null
            && !(QAAP_GIT_WORKTREE_RETENTION_VALUES as readonly unknown[]).includes(raw.worktreeRetentionDays)) {
            return { ok: false, error: nls.localize('theia/qaap/gitPreferences/worktreeRetentionDays', '"worktreeRetentionDays" must be 7, 14, 30 or 0 (never).') };
        }
        patch.worktreeRetentionDays = raw.worktreeRetentionDays;
    }
    if (raw.commitAuthorName !== undefined || raw.commitAuthorEmail !== undefined) {
        const bothPresent = raw.commitAuthorName !== undefined && raw.commitAuthorEmail !== undefined;
        const bothCleared = raw.commitAuthorName === null && raw.commitAuthorEmail === null;
        const bothSet = typeof raw.commitAuthorName === 'string' && typeof raw.commitAuthorEmail === 'string';
        if (!bothPresent || !(bothCleared || bothSet)) {
            return { ok: false, error: nls.localize('theia/qaap/gitPreferences/authorPair', 'Enter both an author name and an email, or clear both.') };
        }
        if (bothCleared) {
            patch.commitAuthorName = null;
            patch.commitAuthorEmail = null;
        } else {
            const name = parseAuthorName(raw.commitAuthorName);
            if ('error' in name) {
                return { ok: false, error: name.error };
            }
            const email = parseAuthorEmail(raw.commitAuthorEmail);
            if ('error' in email) {
                return { ok: false, error: email.error };
            }
            patch.commitAuthorName = name.value;
            patch.commitAuthorEmail = email.value;
        }
    }
    return { ok: true, patch: patch as QaapGitPreferencesPatch };
}

/** Applies a validated patch: a value sets the field, `null` removes it, an absent field stays as it is. */
export function applyQaapGitPreferencesPatch(current: QaapGitPreferences, patch: QaapGitPreferencesPatch): QaapGitPreferences {
    const next: Record<string, unknown> = { ...current };
    for (const field of QAAP_GIT_PREFERENCE_FIELDS) {
        const value = patch[field];
        if (value === undefined) {
            continue;
        }
        if (value === null) {
            delete next[field];
        } else {
            next[field] = value;
        }
    }
    return next as QaapGitPreferences;
}

/** Reads a stored record back: only valid fields survive, anything else is treated as unset. */
export function sanitizeQaapGitPreferences(stored: unknown): QaapGitPreferences {
    const parsed = parseQaapGitPreferencesUpdate(stored);
    return parsed.ok ? applyQaapGitPreferencesPatch({}, parsed.patch) : {};
}

/** Whether a task's pull request is opened (or kept) as a draft: a red verdict always is; `draft` mode always is. */
export function isQaapGitDraftPullRequest(red: boolean, mode: QaapGitPullRequestMode | undefined): boolean {
    return red || mode === 'draft';
}

/**
 * The retention choices Settings offers for a given server retention (`QAAP_WORKTREE_GC_DAYS`): only the options at
 * least that long, plus the server value itself when it is not one of the standard options, then "never" (`0`).
 */
export function qaapWorktreeRetentionChoices(envDays: number): number[] {
    const choices = [7, 14, 30].filter(days => days >= envDays);
    if (envDays > 0 && !choices.includes(envDays)) {
        choices.push(envDays);
    }
    choices.sort((a, b) => a - b);
    return [...choices, 0];
}
