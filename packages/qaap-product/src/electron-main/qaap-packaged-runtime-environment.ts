// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as path from 'path';

export interface QaapPackagedRuntimeContext {
    /** `app.isPackaged`. A development run keeps what `scripts/qaap-start-electron.mjs` already sets. */
    readonly isPackaged: boolean;
    /** `process.resourcesPath`: where `extraResources` (the bundled plugins) live in an installed build. */
    readonly resourcesPath: string;
    /** `process.env`; a variable that is already set always wins. */
    readonly env: NodeJS.ProcessEnv;
    /** Existence probe, injectable for tests. */
    readonly directoryExists?: (directory: string) => boolean;
}

/** Folder of the installer's resources that holds the bundled VS Code extensions (see `electron-builder.yml`). */
export const QAAP_PACKAGED_PLUGINS_FOLDER = 'plugins';

/** Client id of Qaap's GitHub OAuth App. An identifier, not a secret. */
export const QAAP_PACKAGED_GITHUB_CLIENT_ID = 'Ov23lijZHWOUy6ROLGAn';

/**
 * Environment an installed desktop build needs that the dev launcher (`scripts/qaap-start-electron.mjs`)
 * sets from the outside. Returns only the variables to add:
 * - `QAAP_DESKTOP=1`: the local desktop runtime (GitHub device flow, harness launch overrides).
 * - `QAAP_SKIP_AUTH=1`: the same single-user local mode as the dev run; the backend listens on loopback only
 *   and accepts the app window's token cookie, so there is no sign-in gate.
 * - `QAAP_AGENT_PREVIEW_TOOLS=1`: enables the interactive integrated-browser preview MCP/CLI tools for all harnesses.
 * - `QAAP_CLOUD_HANDOFF=1`: desktop ↔ cloud handoff (link to qaaq.dev, move a conversation and bring it back,
 *   continue on the phone); `QAAP_CLOUD_HANDOFF=0` turns it off.
 * - `QAAP_PLUGINS=1`: the plugin marketplace and pinned plugin installs, as on the web app; `QAAP_PLUGINS=0` turns it off.
 * - `QAAP_GITHUB_CLIENT_ID`: Qaap's GitHub app, for "Sign in with GitHub" by code (device flow). Public, like in every
 *   sign-in address of the web app; the flow uses no client secret.
 * - `THEIA_DEFAULT_PLUGINS=local-dir:<resources>/plugins`: the bundled extensions (the dev run passes
 *   `--plugins=local-dir:../../plugins`).
 * No secret is involved. Nothing is added to a development run.
 */
export function resolveQaapPackagedRuntimeEnvironment(context: QaapPackagedRuntimeContext): Record<string, string> {
    if (!context.isPackaged) {
        return {};
    }
    const directoryExists = context.directoryExists ?? (directory => fs.existsSync(directory) && fs.statSync(directory).isDirectory());
    const additions: Record<string, string> = {};
    if (!context.env.QAAP_DESKTOP) {
        additions.QAAP_DESKTOP = '1';
    }
    if (!context.env.QAAP_SKIP_AUTH) {
        additions.QAAP_SKIP_AUTH = '1';
    }
    if (!context.env.QAAP_AGENT_PREVIEW_TOOLS) {
        additions.QAAP_AGENT_PREVIEW_TOOLS = '1';
    }
    if (context.env.QAAP_CLOUD_HANDOFF === undefined) {
        additions.QAAP_CLOUD_HANDOFF = '1';
    }
    if (context.env.QAAP_PLUGINS === undefined) {
        additions.QAAP_PLUGINS = '1';
    }
    if (!context.env.QAAP_GITHUB_CLIENT_ID) {
        additions.QAAP_GITHUB_CLIENT_ID = QAAP_PACKAGED_GITHUB_CLIENT_ID;
    }
    const pluginsDirectory = path.join(context.resourcesPath, QAAP_PACKAGED_PLUGINS_FOLDER);
    if (!context.env.THEIA_DEFAULT_PLUGINS && directoryExists(pluginsDirectory)) {
        additions.THEIA_DEFAULT_PLUGINS = `local-dir:${pluginsDirectory}`;
    }
    return additions;
}

/** Applies {@link resolveQaapPackagedRuntimeEnvironment} to the live process, before the backend is forked. */
export function applyQaapPackagedRuntimeEnvironment(context: QaapPackagedRuntimeContext & { readonly env: NodeJS.ProcessEnv }): void {
    Object.assign(context.env, resolveQaapPackagedRuntimeEnvironment(context));
}
