// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as path from 'path';

/**
 * OpenCode asks `external_directory` for any path outside the run directory, and headless `opencode run` rejects every
 * ask (the plugin's `permission.ask` hook is not called), so the agent could not open a stored attachment. For a turn
 * with attachments, the inline config allows `external_directory` for exactly the owner's attachment directory: OpenCode
 * matches the resource `<directory>/*` of the target's directory against these patterns (verified against OpenCode
 * 1.19.6: `permission.external_directory` takes a `{ pattern: action }` object). Every other external directory keeps
 * OpenCode's default (`ask`, i.e. rejected headless); the edit/bash rules are untouched. The OS keeps the directory
 * read-only (backend-owned; the agent uid holds only r-x / r--).
 *
 * Returns the new `OPENCODE_CONFIG_CONTENT`; the inherited content (the gate plugin, other rules) is kept. Unparseable
 * inherited content is dropped, like the gate does. A directory that is not absolute or contains glob characters is
 * ignored (the content comes back unchanged).
 */
export function withOpencodeAttachmentDirectoryAllowed(inherited: string | undefined, directory: string): string | undefined {
    if (!path.isAbsolute(directory) || /[*?[\]{}]/.test(directory)) {
        return inherited;
    }
    let config: Record<string, unknown> = {};
    try {
        const parsed = inherited ? JSON.parse(inherited) as unknown : undefined;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            config = parsed as Record<string, unknown>;
        }
    } catch {
        config = {};
    }
    const permission = config.permission && typeof config.permission === 'object' && !Array.isArray(config.permission)
        ? config.permission as Record<string, unknown>
        : {};
    const existing = permission.external_directory;
    // A string rule is OpenCode's shorthand for `{ "*": rule }`.
    const rules: Record<string, unknown> = typeof existing === 'string'
        ? { '*': existing }
        : existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing as Record<string, unknown> } : {};
    const normalized = directory.replace(/[\\/]+$/, '');
    rules[`${normalized}/*`] = 'allow';
    return JSON.stringify({ ...config, permission: { ...permission, external_directory: rules } });
}
