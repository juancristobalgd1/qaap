// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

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
 * An explicit port passed as `--port 5199`, `--port=5199`, `-p 4000` or `-p=4000` in a command line.
 * The digits must be a whole number, so `{{PORT}}`, `$PORT` and `--port 5199x` never match.
 * `python3 -m http.server 5173` pins its port positionally and is recognised as well.
 */
const SCRIPT_PINNED_PORT_REGEX = /(?:^|\s)(?:--port(?:\s+|=)|-p(?:\s+|=))(\d{2,5})(?![\w$])/g;

/** The positional port of `python3 -m http.server 5173`, the one bare-number form a script pins. */
const HTTP_SERVER_POSITIONAL_PORT_REGEX = /\bhttp\.server\s+(\d{2,5})(?![\w$])/;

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
 * Whether a TCP port is usable for a dev server: above the privileged range and within 65535.
 *
 * @param port the candidate port number
 * @returns `true` when the port is between 1024 and 65535 inclusive
 */
function isUsableQaapDevPort(port: number): boolean {
    return port >= 1024 && port <= 65535;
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
    return isUsableQaapDevPort(port) ? port : undefined;
}

/**
 * Reads the port a command line pins explicitly with `--port`, `--port=`, `-p` or `-p=`, as in
 * `vite --port 5199`, `next dev -p 4000` or `npx vite --port=5300`. Placeholders such as `{{PORT}}`
 * and environment references such as `$PORT` are not numbers and never match.
 *
 * @param scriptText a package script body or an argv joined with spaces
 * @returns the first pinned port in the 1024-65535 range, otherwise `undefined`
 */
export function parseQaapScriptPinnedPort(scriptText: string): number | undefined {
    for (const match of scriptText.matchAll(SCRIPT_PINNED_PORT_REGEX)) {
        const port = Number(match[1]);
        if (isUsableQaapDevPort(port)) {
            return port;
        }
    }
    const positional = HTTP_SERVER_POSITIONAL_PORT_REGEX.exec(scriptText);
    const positionalPort = positional ? Number(positional[1]) : undefined;
    return positionalPort !== undefined && isUsableQaapDevPort(positionalPort) ? positionalPort : undefined;
}
