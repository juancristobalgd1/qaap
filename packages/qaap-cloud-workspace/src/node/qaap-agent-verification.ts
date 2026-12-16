// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

const TYPECHECK_SCRIPT_CANDIDATES = ['typecheck', 'type-check', 'tsc'] as const;
const VERIFICATION_SCRIPT_TAIL = ['build', 'test', 'lint'] as const;

/** Repository-relative optional project verification & closing rules manifest. */
export const QAAP_PROJECT_VERIFY_RELATIVE_PATH = '.qaap/verify.json';
/** Hard size cap for `.qaap/verify.json` so a giant file never blocks a turn. */
export const QAAP_PROJECT_VERIFY_MAX_BYTES = 8 * 1024;
const MAX_PROJECT_VERIFY_SCRIPTS = 6;
const MAX_PROJECT_CLOSING_RULES = 8;
const MAX_PROJECT_CLOSING_RULE_CHARS = 240;

/**
 * Per-project verification & closing checklist loaded from `.qaap/verify.json`.
 * Security: `scripts` may ONLY name scripts already declared in the repository's own
 * `package.json` (never arbitrary shell commands).
 */
export interface QaapProjectVerifyConfig {
    /** Explicitly disable automatic post-turn npm verification for this repository. */
    readonly disabled?: boolean;
    /** Ordered list of `package.json` script names to run instead of auto-detected defaults. */
    readonly scripts?: readonly string[];
    /** Short closing rules reminded to the agent before finishing and during verification repair. */
    readonly closingRules?: readonly string[];
}

/**
 * npm script names only. A goal's success check is chosen by the caller over HTTP, so it must never
 * be able to become a command: this is checked against the repository's OWN `scripts`, and the
 * runner still invokes it as `npm run <name>` through `execFile`, never through a shell.
 */
const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,63}$/;

/**
 * The caller's chosen check, if the repository actually declares it. Returns undefined for an
 * unknown or malformed name; the workflow verifier treats a supplied-but-unresolved name as a red
 * gate, while absence of a supplied name selects the repository's standard verification scripts.
 */
export function resolveQaapDeclaredVerificationScript(packageJson: unknown, script: string | undefined): string | undefined {
    if (!script || !SCRIPT_NAME.test(script)) {
        return undefined;
    }
    const scripts = (packageJson as { scripts?: unknown } | undefined)?.scripts;
    if (!scripts || typeof scripts !== 'object') {
        return undefined;
    }
    return typeof (scripts as Record<string, unknown>)[script] === 'string' ? script : undefined;
}

/** Whether a name is even shaped like an npm script, for validating a request before it is stored. */
export function isQaapVerificationScriptName(script: string): boolean {
    return SCRIPT_NAME.test(script);
}

export function resolveQaapAgentVerificationScripts(packageJson: unknown): string[] {
    if (!packageJson || typeof packageJson !== 'object') {
        return [];
    }
    const scripts = (packageJson as { scripts?: unknown }).scripts;
    if (!scripts || typeof scripts !== 'object') {
        return [];
    }
    const record = scripts as Record<string, unknown>;
    const result: string[] = [];
    const typecheck = TYPECHECK_SCRIPT_CANDIDATES.find(name => typeof record[name] === 'string');
    if (typecheck) {
        result.push(typecheck);
    }
    for (const name of VERIFICATION_SCRIPT_TAIL) {
        if (typeof record[name] === 'string') {
            result.push(name);
        }
    }
    return result;
}

/** Parses and sanitizes `.qaap/verify.json`. Returns `undefined` when invalid or empty. */
export function parseQaapProjectVerifyConfig(raw: unknown): QaapProjectVerifyConfig | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return undefined;
    }
    const record = raw as Record<string, unknown>;
    const disabled = record.disabled === true ? true : undefined;
    let scripts: string[] | undefined;
    if (Array.isArray(record.scripts)) {
        const seen = new Set<string>();
        const cleaned: string[] = [];
        for (const item of record.scripts) {
            if (typeof item !== 'string') {
                continue;
            }
            const name = item.trim();
            if (!name || !isQaapVerificationScriptName(name) || seen.has(name)) {
                continue;
            }
            seen.add(name);
            cleaned.push(name);
            if (cleaned.length >= MAX_PROJECT_VERIFY_SCRIPTS) {
                break;
            }
        }
        scripts = cleaned;
    }
    let closingRules: string[] | undefined;
    if (Array.isArray(record.closingRules)) {
        const seen = new Set<string>();
        const cleaned: string[] = [];
        for (const item of record.closingRules) {
            if (typeof item !== 'string') {
                continue;
            }
            const normalized = item.replace(/\s+/g, ' ').trim().slice(0, MAX_PROJECT_CLOSING_RULE_CHARS);
            if (!normalized || seen.has(normalized)) {
                continue;
            }
            seen.add(normalized);
            cleaned.push(normalized);
            if (cleaned.length >= MAX_PROJECT_CLOSING_RULES) {
                break;
            }
        }
        if (cleaned.length > 0) {
            closingRules = cleaned;
        }
    }
    if (disabled === undefined && scripts === undefined && closingRules === undefined) {
        return undefined;
    }
    return {
        ...(disabled !== undefined ? { disabled } : {}),
        ...(scripts !== undefined ? { scripts } : {}),
        ...(closingRules !== undefined ? { closingRules } : {}),
    };
}

/**
 * Resolves the post-turn verification scripts for a repository, honoring `.qaap/verify.json` when
 * present (`disabled: true` skips verification; `scripts` runs only declared `package.json` scripts
 * in the requested order). Falls back to {@link resolveQaapAgentVerificationScripts}.
 */
export function resolveQaapProjectVerificationScripts(
    packageJson: unknown,
    config?: QaapProjectVerifyConfig,
): string[] {
    if (config?.disabled) {
        return [];
    }
    if (config?.scripts !== undefined) {
        const resolved: string[] = [];
        const seen = new Set<string>();
        for (const name of config.scripts) {
            const declared = resolveQaapDeclaredVerificationScript(packageJson, name);
            if (declared && !seen.has(declared)) {
                seen.add(declared);
                resolved.push(declared);
            }
        }
        return resolved;
    }
    return resolveQaapAgentVerificationScripts(packageJson);
}

/** Formats per-project closing rules from `.qaap/verify.json` for agent prompt guidance. */
export function formatQaapProjectClosingRulesBlock(rules: readonly string[] | undefined): string | undefined {
    if (!rules || rules.length === 0) {
        return undefined;
    }
    const items = rules
        .map(rule => rule.replace(/\s+/g, ' ').trim().slice(0, MAX_PROJECT_CLOSING_RULE_CHARS))
        .filter(Boolean)
        .slice(0, MAX_PROJECT_CLOSING_RULES);
    if (items.length === 0) {
        return undefined;
    }
    return [
        `Project closing rules (${QAAP_PROJECT_VERIFY_RELATIVE_PATH}):`,
        ...items.map(rule => `- ${rule}`),
    ].join('\n');
}
