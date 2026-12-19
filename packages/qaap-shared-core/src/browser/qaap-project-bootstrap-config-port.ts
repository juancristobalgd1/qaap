// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapProjectKind } from './qaap-project-bootstrap-types';

/** Vite config file names, in the order Vite itself resolves them. */
export const QAAP_VITE_CONFIG_FILE_NAMES: readonly string[] = [
    'vite.config.ts',
    'vite.config.mts',
    'vite.config.js',
    'vite.config.mjs',
    'vite.config.cts',
    'vite.config.cjs',
];

/** `server: { ... port: N }` with no nested braces between `server` and `port`. */
const VITE_SERVER_PORT_REGEX = /\bserver\s*:\s*\{[^{}]*?\bport\s*:\s*(\d{2,5})\b/;

/**
 * Replaces `//` and `/* *\/` comments with whitespace while leaving string literals intact, so a
 * `//` inside a URL such as `'http://localhost'` does not swallow the rest of the line.
 */
function stripJsComments(source: string): string {
    let result = '';
    let index = 0;
    while (index < source.length) {
        const char = source[index];
        const next = source[index + 1];
        if (char === '"' || char === '\'' || char === '`') {
            const end = findStringLiteralEnd(source, index);
            result += source.slice(index, end);
            index = end;
            continue;
        }
        if (char === '/' && next === '/') {
            const newline = source.indexOf('\n', index);
            index = newline === -1 ? source.length : newline;
            continue;
        }
        if (char === '/' && next === '*') {
            const close = source.indexOf('*/', index + 2);
            index = close === -1 ? source.length : close + 2;
            result += ' ';
            continue;
        }
        result += char;
        index++;
    }
    return result;
}

/** Index just past the closing quote of the string literal starting at `start`. */
function findStringLiteralEnd(source: string, start: number): number {
    const quote = source[start];
    let index = start + 1;
    while (index < source.length) {
        const char = source[index];
        if (char === '\\') {
            index += 2;
            continue;
        }
        if (char === quote) {
            return index + 1;
        }
        index++;
    }
    return source.length;
}

/**
 * Reads the dev-server port a Vite config pins under `server.port`.
 * Comments are ignored, and `preview.port` or a `port` outside the `server` object never matches.
 *
 * @param source the text of a `vite.config.*` file
 * @returns the port when it is a usable TCP port above the privileged range (1024-65535), otherwise `undefined`
 */
export function parseQaapViteConfigServerPort(source: string): number | undefined {
    const match = VITE_SERVER_PORT_REGEX.exec(stripJsComments(source));
    if (!match) {
        return undefined;
    }
    const port = Number(match[1]);
    return port >= 1024 && port <= 65535 ? port : undefined;
}

/**
 * Whether a project kind's dev server is configured through a Vite config file, so its
 * `server.port` should be honoured when the dev scripts do not pin a port themselves.
 *
 * @param kind the detected project kind
 * @returns `true` for Vite-based kinds (`node-vite`, `node-svelte`)
 */
export function qaapKindReadsViteConfigPort(kind: QaapProjectKind): boolean {
    return kind === 'node-vite' || kind === 'node-svelte';
}
