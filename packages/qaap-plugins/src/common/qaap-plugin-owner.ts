// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * The owner key of a GitHub login. Logins are case-insensitive, so every owner-scoped row is keyed by this form.
 * Every place an owner enters the plugin store (the API endpoint, the agent-turn reader) uses this one helper.
 */
export function normalizeQaapPluginOwner(login: string): string {
    return login.trim().toLowerCase();
}
