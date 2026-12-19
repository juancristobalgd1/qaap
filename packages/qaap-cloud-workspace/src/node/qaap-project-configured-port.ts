// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as path from 'path';
import {
    parseQaapScriptPinnedPort,
    parseQaapViteConfigServerPort,
    QAAP_VITE_CONFIG_FILE_NAMES,
} from '@theia/qaap-shared-core/lib/common/qaap-project-config-port';

/** The subset of a `package.json` this module reads. */
interface QaapProjectManifest {
    readonly scripts?: Record<string, unknown>;
    readonly dependencies?: Record<string, unknown>;
    readonly devDependencies?: Record<string, unknown>;
}

/** Dev scripts whose pinned port is honoured when no script name is given. */
const DEFAULT_DEV_SCRIPT_NAMES: readonly string[] = ['dev', 'start'];

/** Frameworks whose dev server reads `server.port` from a Vite config file. */
const VITE_CONFIG_DEPENDENCIES: readonly string[] = ['vite', '@sveltejs/kit'];

/** Package managers whose `run <script>` form runs a package script. */
const PACKAGE_MANAGER_COMMANDS: readonly string[] = ['npm', 'pnpm', 'yarn', 'bun'];

/**
 * Reads a project's package manifest, tolerating a missing or malformed file.
 *
 * @param dir the project directory
 * @returns the parsed manifest, or `undefined` when it cannot be read
 */
function readQaapProjectManifest(dir: string): QaapProjectManifest | undefined {
    try {
        const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed as QaapProjectManifest : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Reads the port pinned in a project's Vite (or SvelteKit) config file, the first one found in
 * Vite's own resolution order.
 *
 * @param dir the project directory
 * @returns the `server.port` value, or `undefined` when no config pins one
 */
export function readQaapViteConfigServerPort(dir: string): number | undefined {
    for (const name of QAAP_VITE_CONFIG_FILE_NAMES) {
        let source: string;
        try {
            source = fs.readFileSync(path.join(dir, name), 'utf8');
        } catch {
            continue;
        }
        const port = parseQaapViteConfigServerPort(source);
        if (port !== undefined) {
            return port;
        }
    }
    return undefined;
}

/**
 * Whether the project's dev server is configured through a Vite config file.
 *
 * @param manifest the project's package manifest
 * @returns `true` when `vite` or `@sveltejs/kit` is a declared dependency
 */
export function qaapProjectUsesViteConfig(manifest: QaapProjectManifest): boolean {
    const declared = { ...manifest.dependencies, ...manifest.devDependencies };
    return VITE_CONFIG_DEPENDENCIES.some(name => name in declared);
}

/**
 * Resolves the port a project itself configures for its dev server: a port pinned in the named
 * script (or in `dev`/`start` when no name is given), else `server.port` of a Vite config when the
 * project uses Vite or SvelteKit. It never returns a framework default.
 *
 * @param dir the project directory holding the `package.json`
 * @param scriptName the package script that will run, if known
 * @returns the project-configured port, or `undefined` when the project pins none
 */
export function resolveQaapProjectConfiguredPort(dir: string, scriptName?: string): number | undefined {
    const manifest = readQaapProjectManifest(dir);
    if (!manifest) {
        return undefined;
    }
    const scripts = manifest.scripts ?? {};
    const scriptNames = scriptName !== undefined ? [scriptName] : DEFAULT_DEV_SCRIPT_NAMES;
    for (const name of scriptNames) {
        const body = scripts[name];
        const pinned = typeof body === 'string' ? parseQaapScriptPinnedPort(body) : undefined;
        if (pinned !== undefined) {
            return pinned;
        }
    }
    return qaapProjectUsesViteConfig(manifest) ? readQaapViteConfigServerPort(dir) : undefined;
}

/**
 * The package script an argv runs, for `npm|pnpm|yarn|bun run <name>` and `npm start`.
 *
 * @param argv the command line the agent asked to run
 * @returns the script name, or `undefined` when the argv does not run a package script
 */
function packageScriptNameOfArgv(argv: readonly string[]): string | undefined {
    if (!PACKAGE_MANAGER_COMMANDS.includes(argv[0])) {
        return undefined;
    }
    if (argv[1] === 'run' && argv[2]) {
        return argv[2];
    }
    return argv[0] === 'npm' && argv[1] === 'start' ? 'start' : undefined;
}

/**
 * The port an agent-supplied argv pins for itself: a literal `--port N`, `--port=N`, `-p N` in the
 * argv, else the project-configured port of the package script it runs. A `{{PORT}}` placeholder
 * pins nothing.
 *
 * @param dir the directory the command runs in
 * @param argv the command line the agent asked to run
 * @returns the project-pinned port, or `undefined` when the argv and project pin none
 */
export function resolveQaapArgvConfiguredPort(dir: string, argv: readonly string[]): number | undefined {
    const pinned = parseQaapScriptPinnedPort(argv.join(' '));
    if (pinned !== undefined) {
        return pinned;
    }
    const scriptName = packageScriptNameOfArgv(argv);
    if (scriptName !== undefined) {
        return resolveQaapProjectConfiguredPort(dir, scriptName);
    }
    // `npx vite`, `vite dev`, `pnpm exec vite`: the Vite binary itself reads `server.port` from its config.
    return argv.some(arg => /(^|[\\/])vite$/.test(arg)) ? readQaapViteConfigServerPort(dir) : undefined;
}
