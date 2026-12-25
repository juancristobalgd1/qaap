// *****************************************************************************
// Copyright (C) 2026 Qaap and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Pure parsers and argument checks for the device service (node). No Node or DOM imports: everything here is
 * exercised by unit tests with fixtures, never by a real simulator.
 */

import {
    QAAP_AGENT_DEVICE_FORBIDDEN_COMMANDS,
    QAAP_AGENT_DEVICE_FORBIDDEN_FLAG_PREFIXES,
    QAAP_AGENT_DEVICE_FORBIDDEN_FLAGS,
    QAAP_DEVICE_LOCAL_HOST_ID,
    QAAP_OWNED_DEVICE_NAME_PREFIX,
    QaapDevice,
    QaapDeviceAppInfo,
    QaapDevicePlatform
} from './qaap-device-protocol';

/** Largest number of arguments `device_run` accepts. */
export const QAAP_AGENT_DEVICE_MAX_ARGS = 64;
/** Largest single argument, in characters. */
export const QAAP_AGENT_DEVICE_MAX_ARG_LENGTH = 4000;
/** Longest device id Qaaq accepts (UDIDs are 36 characters, AVD names are short). */
export const QAAP_DEVICE_ID_MAX_LENGTH = 128;

interface SimctlDeviceEntry {
    readonly udid?: string;
    readonly name?: string;
    readonly state?: string;
    readonly isAvailable?: boolean;
}

interface SimctlDevicesFile {
    readonly devices?: Readonly<Record<string, readonly SimctlDeviceEntry[] | undefined>>;
}

interface SimctlRuntimeEntry {
    readonly identifier?: string;
    readonly name?: string;
    readonly version?: string;
}

interface SimctlRuntimesFile {
    readonly runtimes?: readonly SimctlRuntimeEntry[];
}

/**
 * `xcrun simctl list devices available -j` (+ optionally `xcrun simctl list runtimes -j`) to iOS devices.
 * Only available devices are returned. Invalid JSON yields an empty list rather than an exception.
 */
export function parseSimctlDevicesJson(json: string, runtimesJson?: string): QaapDevice[] {
    const devicesFile = parseJson<SimctlDevicesFile>(json);
    if (!devicesFile?.devices) {
        return [];
    }
    const runtimeNames = new Map<string, string>();
    const runtimesFile = runtimesJson ? parseJson<SimctlRuntimesFile>(runtimesJson) : undefined;
    for (const runtime of runtimesFile?.runtimes ?? []) {
        if (runtime.identifier && runtime.name) {
            runtimeNames.set(runtime.identifier, runtime.name);
        }
    }
    const devices: QaapDevice[] = [];
    for (const [runtimeId, entries] of Object.entries(devicesFile.devices)) {
        if (!/SimRuntime\.iOS-/.test(runtimeId)) {
            continue;
        }
        const version = runtimeNames.get(runtimeId) ?? versionFromRuntimeIdentifier(runtimeId);
        for (const entry of entries ?? []) {
            if (entry.isAvailable !== true || !entry.udid || !entry.name) {
                continue;
            }
            devices.push({
                hostId: QAAP_DEVICE_LOCAL_HOST_ID,
                id: entry.udid,
                platform: 'ios',
                name: entry.name,
                version,
                booted: entry.state === 'Booted',
                ownedByQaaq: entry.name.startsWith(QAAP_OWNED_DEVICE_NAME_PREFIX)
            });
        }
    }
    return devices;
}

/** `com.apple.CoreSimulator.SimRuntime.iOS-26-2` becomes `iOS 26.2`. */
export function versionFromRuntimeIdentifier(identifier: string): string | undefined {
    const match = /SimRuntime\.([A-Za-z]+)-(\d+(?:-\d+)*)$/.exec(identifier);
    if (!match) {
        return undefined;
    }
    return `${match[1]} ${match[2].replace(/-/g, '.')}`;
}

/** Output of `adb devices`, keeping ONLY emulator serials. Physical phones are never returned. */
export function parseAdbDevices(text: string): { serial: string; state: string }[] {
    const devices: { serial: string; state: string }[] = [];
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('List of devices') || line.startsWith('*')) {
            continue;
        }
        const [serial, state] = line.split(/\s+/);
        if (serial && state && /^emulator-\d+$/.test(serial)) {
            devices.push({ serial, state });
        }
    }
    return devices;
}

export type QaapAgentDeviceArgsResult =
    | { readonly ok: true; readonly args: readonly string[] }
    | { readonly ok: false; readonly message: string };

/**
 * Checks the arguments of one `device_run` call before they reach agent-device. Selectors (`--udid`, `--session`,
 * ...) are refused, so an agent cannot leave the device or session it was pinned to. Paths must stay inside `cwd`.
 */
export function validateAgentDeviceArgs(args: unknown, cwd?: string): QaapAgentDeviceArgsResult {
    if (!Array.isArray(args)) {
        return { ok: false, message: 'args must be an array of strings.' };
    }
    if (args.length < 1 || args.length > QAAP_AGENT_DEVICE_MAX_ARGS) {
        return { ok: false, message: `args must have 1 to ${QAAP_AGENT_DEVICE_MAX_ARGS} items.` };
    }
    for (const arg of args) {
        if (typeof arg !== 'string') {
            return { ok: false, message: 'every arg must be a string.' };
        }
        if (arg.length > QAAP_AGENT_DEVICE_MAX_ARG_LENGTH) {
            return { ok: false, message: `an arg is longer than ${QAAP_AGENT_DEVICE_MAX_ARG_LENGTH} characters.` };
        }
    }
    const strings = args as string[];
    const subcommand = strings[0];
    if (subcommand.startsWith('-') || subcommand.length === 0) {
        return { ok: false, message: 'args[0] must be an agent-device subcommand.' };
    }
    if (QAAP_AGENT_DEVICE_FORBIDDEN_COMMANDS.includes(subcommand)) {
        return { ok: false, message: `"${subcommand}" is not allowed in device_run: Qaaq manages the device lifecycle.` };
    }
    if (subcommand === 'close' && strings.some(arg => arg === '--shutdown' || arg.startsWith('--shutdown='))) {
        return { ok: false, message: '"close --shutdown" is not allowed in device_run: Qaaq decides when a device is shut down.' };
    }
    for (const arg of strings) {
        const flagName = arg.split('=')[0];
        for (const flag of QAAP_AGENT_DEVICE_FORBIDDEN_FLAGS) {
            if (flagName === flag) {
                return { ok: false, message: `the flag "${flag}" is not allowed in device_run: the device and session are pinned by Qaaq.` };
            }
        }
        for (const prefix of QAAP_AGENT_DEVICE_FORBIDDEN_FLAG_PREFIXES) {
            if (flagName.startsWith(prefix)) {
                return { ok: false, message: `the flag "${flagName}" is not allowed in device_run: provider and lease flags are managed by Qaaq.` };
            }
        }
    }
    for (const arg of strings) {
        const pathMessage = checkPathArgument(arg, cwd);
        if (pathMessage) {
            return { ok: false, message: pathMessage };
        }
    }
    return { ok: true, args: strings };
}

/** Checks a path-like argument. Returns a refusal message, or `undefined` when the argument is fine. */
function checkPathArgument(arg: string, cwd: string | undefined): string | undefined {
    const candidates = [arg];
    const equalsIndex = arg.indexOf('=');
    if (arg.startsWith('-') && equalsIndex > 0) {
        // `--flag=value`
        candidates.push(arg.slice(equalsIndex + 1));
    } else if (/^-[A-Za-z]/.test(arg) && arg.length > 2) {
        // Short option with a glued value, e.g. `-o/abs/path`
        candidates.push(arg.slice(2));
    }
    for (const candidate of candidates) {
        if (/^file:/i.test(candidate)) {
            return 'file: URLs are not allowed in device_run.';
        }
        if (candidate.startsWith('~')) {
            return 'home-relative paths (~) are not allowed in device_run.';
        }
        const isAbsolute = candidate.startsWith('/');
        const hasParentSegment = candidate.split('/').includes('..');
        if (!isAbsolute && !hasParentSegment) {
            continue;
        }
        if (cwd === undefined || !cwd.startsWith('/')) {
            return `path "${candidate}" cannot be checked without an absolute working directory.`;
        }
        const resolved = isAbsolute ? normalizePosixPath(candidate) : normalizePosixPath(`${cwd}/${candidate}`);
        if (!isPosixPathInsideDirectory(resolved, cwd)) {
            return `path "${candidate}" is outside the task working directory.`;
        }
    }
    return undefined;
}

/** Lexical POSIX normalization of an absolute path (resolves `.` and `..`, no filesystem access). */
export function normalizePosixPath(absolutePath: string): string {
    const parts: string[] = [];
    for (const segment of absolutePath.split('/')) {
        if (!segment || segment === '.') {
            continue;
        }
        if (segment === '..') {
            parts.pop();
        } else {
            parts.push(segment);
        }
    }
    return `/${parts.join('/')}`;
}

/** True when `candidate` (absolute) is `directory` or lies below it (both lexically normalized). */
export function isPosixPathInsideDirectory(candidate: string, directory: string): boolean {
    const base = normalizePosixPath(directory);
    const target = normalizePosixPath(candidate);
    if (target === base) {
        return true;
    }
    const prefix = base === '/' ? '/' : `${base}/`;
    return target.startsWith(prefix);
}

/** POSIX single-quoting: safe for `sh -c` on the host. */
export function shellQuote(arg: string): string {
    return `'${arg.replace(/'/g, '\'\\\'\'')}'`;
}

/**
 * `adb shell` joins its arguments with spaces and runs them through `sh -c` on the device, so each argument is
 * single-quoted once more for the device shell.
 */
export function quoteForAdbShell(arg: string): string {
    return shellQuote(arg);
}

/** Device ids are UDIDs, AVD names or serials: no leading dash (option injection), short, plain characters. */
export function isSafeDeviceId(id: unknown): id is string {
    return typeof id === 'string'
        && id.length > 0
        && id.length <= QAAP_DEVICE_ID_MAX_LENGTH
        && !id.startsWith('-')
        && /^[A-Za-z0-9._:-]+$/.test(id);
}

/** Longest URL accepted for `openUrl` actions and flow steps. */
export const QAAP_DEVICE_URL_MAX_LENGTH = 2048;

/** Safe web URL or custom deep link (`scheme://...`, no whitespace or control characters). */
export function isSafeDeviceUrl(value: unknown): value is string {
    return typeof value === 'string'
        && value.length > 0
        && value.length <= QAAP_DEVICE_URL_MAX_LENGTH
        && !/[\s\x00-\x1f\x7f]/.test(value)
        && /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value);
}

/** Bundle id (iOS) or package name (Android): plain identifier characters, no leading dash. */
export function isSafeAppId(id: unknown): id is string {
    return typeof id === 'string'
        && id.length > 0
        && id.length <= 200
        && /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(id);
}

export type QaapInstallPackagePathResult =
    | { readonly ok: true; readonly path: string }
    | { readonly ok: false; readonly message: string };

/**
 * Lexical safety check for a local `.app` (iOS) or `.apk` (Android) installation path: absolute POSIX path,
 * no NUL/control characters, no `..` traversal segments, and the expected extension for the platform.
 */
export function validateInstallPackagePath(filePath: unknown, platform: QaapDevicePlatform): QaapInstallPackagePathResult {
    if (typeof filePath !== 'string' || filePath.length === 0 || filePath.length > 4096) {
        return { ok: false, message: 'Package path must be a non-empty string.' };
    }
    if (/[\x00-\x1f\x7f]/.test(filePath)) {
        return { ok: false, message: 'Package path contains invalid control characters.' };
    }
    const trimmed = filePath.endsWith('/') && filePath.length > 1 ? filePath.replace(/\/+$/, '') : filePath;
    if (!trimmed.startsWith('/')) {
        return { ok: false, message: 'Package path must be an absolute path.' };
    }
    if (trimmed.split('/').includes('..')) {
        return { ok: false, message: 'Package path must not contain ".." segments.' };
    }
    const expectedExt = platform === 'ios' ? '.app' : '.apk';
    if (!trimmed.toLowerCase().endsWith(expectedExt)) {
        return {
            ok: false,
            message: platform === 'ios'
                ? 'iOS Simulator installation requires a .app bundle.'
                : 'Android Emulator installation requires an .apk file.'
        };
    }
    return { ok: true, path: trimmed };
}

/**
 * Parses `xcrun simctl listapps <udid>` output (OpenStep ASCII plist or JSON) and returns only user-installed
 * apps (`ApplicationType = User`), sorted alphabetically by display name.
 */
export function parseSimctlListAppsOutput(text: string): QaapDeviceAppInfo[] {
    const trimmed = text.trim();
    if (!trimmed) {
        return [];
    }
    const jsonApps = parseSimctlAppsJson(trimmed);
    if (jsonApps !== undefined) {
        return sortApps(jsonApps);
    }
    const apps: QaapDeviceAppInfo[] = [];
    const rootStart = trimmed.indexOf('{');
    const rootEnd = trimmed.lastIndexOf('}');
    if (rootStart < 0 || rootEnd <= rootStart) {
        return [];
    }
    const body = trimmed.slice(rootStart + 1, rootEnd);
    let cursor = 0;
    while (cursor < body.length) {
        cursor = skipPlistWhitespace(body, cursor);
        if (cursor >= body.length) {
            break;
        }
        const keyToken = readPlistScalar(body, cursor);
        if (!keyToken) {
            break;
        }
        cursor = skipPlistWhitespace(body, keyToken.next);
        if (body[cursor] !== '=') {
            cursor = skipToSemicolon(body, cursor);
            continue;
        }
        cursor = skipPlistWhitespace(body, cursor + 1);
        if (body[cursor] !== '{') {
            cursor = skipToSemicolon(body, cursor);
            continue;
        }
        const block = readBalancedBraces(body, cursor);
        if (!block) {
            break;
        }
        cursor = block.next;
        if (body[skipPlistWhitespace(body, cursor)] === ';') {
            cursor = skipPlistWhitespace(body, cursor) + 1;
        }
        const fields = parseTopLevelPlistFields(block.inner);
        if (fields.get('ApplicationType') !== 'User') {
            continue;
        }
        const id = fields.get('CFBundleIdentifier') ?? keyToken.value;
        if (!isSafeAppId(id)) {
            continue;
        }
        const name = fields.get('CFBundleDisplayName') || fields.get('CFBundleName') || id;
        const version = fields.get('CFBundleShortVersionString') || fields.get('CFBundleVersion');
        apps.push({ id, name, ...(version ? { version } : {}) });
    }
    return sortApps(apps);
}

function parseSimctlAppsJson(trimmed: string): QaapDeviceAppInfo[] | undefined {
    const parsed = parseJson<Record<string, unknown>>(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return undefined;
    }
    const apps: QaapDeviceAppInfo[] = [];
    for (const [key, raw] of Object.entries(parsed)) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            continue;
        }
        const entry = raw as Record<string, unknown>;
        if (entry.ApplicationType !== 'User') {
            continue;
        }
        const id = typeof entry.CFBundleIdentifier === 'string' && entry.CFBundleIdentifier ? entry.CFBundleIdentifier : key;
        if (!isSafeAppId(id)) {
            continue;
        }
        const displayName = typeof entry.CFBundleDisplayName === 'string' && entry.CFBundleDisplayName ? entry.CFBundleDisplayName : undefined;
        const bundleName = typeof entry.CFBundleName === 'string' && entry.CFBundleName ? entry.CFBundleName : undefined;
        const version = (typeof entry.CFBundleShortVersionString === 'string' && entry.CFBundleShortVersionString)
            || (typeof entry.CFBundleVersion === 'string' && entry.CFBundleVersion)
            || undefined;
        apps.push({ id, name: displayName ?? bundleName ?? id, ...(version ? { version } : {}) });
    }
    return apps;
}

function parseTopLevelPlistFields(inner: string): Map<string, string> {
    const fields = new Map<string, string>();
    let cursor = 0;
    while (cursor < inner.length) {
        cursor = skipPlistWhitespace(inner, cursor);
        if (cursor >= inner.length) {
            break;
        }
        const keyToken = readPlistScalar(inner, cursor);
        if (!keyToken) {
            break;
        }
        cursor = skipPlistWhitespace(inner, keyToken.next);
        if (inner[cursor] !== '=') {
            cursor = skipToSemicolon(inner, cursor);
            continue;
        }
        cursor = skipPlistWhitespace(inner, cursor + 1);
        if (inner[cursor] === '{') {
            const nested = readBalancedBraces(inner, cursor);
            if (!nested) {
                break;
            }
            cursor = skipToSemicolon(inner, nested.next);
            continue;
        }
        if (inner[cursor] === '(') {
            const nested = readBalancedParens(inner, cursor);
            if (!nested) {
                break;
            }
            cursor = skipToSemicolon(inner, nested.next);
            continue;
        }
        const valueToken = readPlistScalar(inner, cursor);
        if (valueToken) {
            fields.set(keyToken.value, valueToken.value);
            cursor = skipToSemicolon(inner, valueToken.next);
        } else {
            cursor = skipToSemicolon(inner, cursor);
        }
    }
    return fields;
}

function skipPlistWhitespace(text: string, index: number): number {
    let cursor = index;
    while (cursor < text.length && /\s/.test(text[cursor])) {
        cursor++;
    }
    return cursor;
}

function readPlistScalar(text: string, index: number): { value: string; next: number } | undefined {
    if (index >= text.length) {
        return undefined;
    }
    if (text[index] === '"') {
        let value = '';
        let pos = index + 1;
        while (pos < text.length) {
            const ch = text[pos];
            if (ch === '\\' && pos + 1 < text.length) {
                value += text[pos + 1];
                pos += 2;
                continue;
            }
            if (ch === '"') {
                return { value, next: pos + 1 };
            }
            value += ch;
            pos++;
        }
        return undefined;
    }
    let cursor = index;
    while (cursor < text.length && !/[\s=;,{}()]/.test(text[cursor])) {
        cursor++;
    }
    if (cursor === index) {
        return undefined;
    }
    return { value: text.slice(index, cursor), next: cursor };
}

function readBalancedBraces(text: string, start: number): { inner: string; next: number } | undefined {
    return readBalancedDelimiters(text, start, '{', '}');
}

function readBalancedParens(text: string, start: number): { inner: string; next: number } | undefined {
    return readBalancedDelimiters(text, start, '(', ')');
}

function readBalancedDelimiters(text: string, start: number, open: string, close: string): { inner: string; next: number } | undefined {
    if (text[start] !== open) {
        return undefined;
    }
    let depth = 0;
    let inString = false;
    for (let cursor = start; cursor < text.length; cursor++) {
        const ch = text[cursor];
        if (inString) {
            if (ch === '\\') {
                cursor++;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
            continue;
        }
        if (ch === open) {
            depth++;
        } else if (ch === close) {
            depth--;
            if (depth === 0) {
                return { inner: text.slice(start + 1, cursor), next: cursor + 1 };
            }
        }
    }
    return undefined;
}

function skipToSemicolon(text: string, index: number): number {
    let inString = false;
    for (let cursor = index; cursor < text.length; cursor++) {
        const ch = text[cursor];
        if (inString) {
            if (ch === '\\') {
                cursor++;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
        } else if (ch === ';') {
            return cursor + 1;
        }
    }
    return text.length;
}

/** Parses `adb -s <serial> shell pm list packages -3` output (`package:com.example.app` lines). */
export function parseAdbPmPackagesOutput(text: string): QaapDeviceAppInfo[] {
    const seen = new Set<string>();
    const apps: QaapDeviceAppInfo[] = [];
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line.startsWith('package:')) {
            continue;
        }
        const id = line.slice('package:'.length).trim();
        if (!isSafeAppId(id) || seen.has(id)) {
            continue;
        }
        seen.add(id);
        apps.push({ id, name: id });
    }
    return sortApps(apps);
}

function sortApps(apps: QaapDeviceAppInfo[]): QaapDeviceAppInfo[] {
    return [...apps].sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }) || left.id.localeCompare(right.id));
}

export interface QaapImageSize {
    readonly width: number;
    readonly height: number;
}

/** Pixel size of a PNG or JPEG buffer, read from its headers. `undefined` when it is neither. */
export function readImageSize(buffer: Uint8Array): QaapImageSize | undefined {
    if (buffer.length >= 24 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
        return { width: readUInt32(buffer, 16), height: readUInt32(buffer, 20) };
    }
    if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
        return readJpegSize(buffer);
    }
    return undefined;
}

function readJpegSize(buffer: Uint8Array): QaapImageSize | undefined {
    let offset = 2;
    while (offset + 4 <= buffer.length) {
        if (buffer[offset] !== 0xff) {
            offset++;
            continue;
        }
        const marker = buffer[offset + 1];
        if (marker === 0xff) {
            offset++;
            continue;
        }
        if (isStartOfFrame(marker)) {
            if (offset + 9 > buffer.length) {
                return undefined;
            }
            return { width: readUInt16(buffer, offset + 7), height: readUInt16(buffer, offset + 5) };
        }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
            offset += 2;
            continue;
        }
        offset += 2 + readUInt16(buffer, offset + 2);
    }
    return undefined;
}

function isStartOfFrame(marker: number): boolean {
    return (marker >= 0xc0 && marker <= 0xcf) && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function readUInt16(buffer: Uint8Array, offset: number): number {
    return (buffer[offset] << 8) | buffer[offset + 1];
}

function readUInt32(buffer: Uint8Array, offset: number): number {
    return ((buffer[offset] << 24) >>> 0) + ((buffer[offset + 1] << 16) | (buffer[offset + 2] << 8) | buffer[offset + 3]);
}

function parseJson<T>(text: string): T | undefined {
    try {
        return JSON.parse(text) as T;
    } catch {
        return undefined;
    }
}

/** Valid host id (slug) for local or remote SSH device hosts. */
export function isSafeDeviceHostId(value: string): boolean {
    return /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(value);
}

/**
 * Valid SSH target (`host` or `user@host`), rejecting leading dashes, whitespace, control characters and shell
 * metacharacters so it is safe to pass after `--` to `ssh`.
 */
export function isSafeSshTarget(value: string): boolean {
    if (!value || value.length > 253 || value.startsWith('-')) {
        return false;
    }
    if (/[\s\0"'`$\\;|&<>(){}[\]!#*?~]/.test(value)) {
        return false;
    }
    const at = value.indexOf('@');
    if (at === 0 || at === value.length - 1) {
        return false;
    }
    if (at > 0) {
        const user = value.slice(0, at);
        const host = value.slice(at + 1);
        if (host.includes('@')) {
            return false;
        }
        return /^[A-Za-z0-9._-]+$/.test(user) && /^[A-Za-z0-9.:_-]+$/.test(host) && !host.startsWith('-');
    }
    return /^[A-Za-z0-9.:_-]+$/.test(value);
}

/** Parses `adb shell wm size` output, preferring `Override size` over `Physical size`. */
export function parseWmSizeOutput(text: string): QaapImageSize | undefined {
    let physical: QaapImageSize | undefined;
    let override: QaapImageSize | undefined;
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        const overrideMatch = /^Override size:\s*(\d+)x(\d+)$/i.exec(line);
        if (overrideMatch) {
            override = { width: Number(overrideMatch[1]), height: Number(overrideMatch[2]) };
            continue;
        }
        const physicalMatch = /^Physical size:\s*(\d+)x(\d+)$/i.exec(line);
        if (physicalMatch) {
            physical = { width: Number(physicalMatch[1]), height: Number(physicalMatch[2]) };
        }
    }
    const chosen = override ?? physical;
    if (!chosen || chosen.width <= 0 || chosen.height <= 0) {
        return undefined;
    }
    return chosen;
}

/**
 * Computes a `screenrecord --size WxH` dimension scaled within `maxEdge` and aligned to multiples of 16
 * (Android's MediaCodec H.264 encoder requires even/16-aligned dimensions).
 */
export function computeAndroidH264Size(width: number, height: number, maxEdge = 960): QaapImageSize | undefined {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return undefined;
    }
    const longest = Math.max(width, height);
    const scale = Math.min(1, maxEdge / longest);
    const align16 = (value: number): number => Math.max(16, Math.round((value * scale) / 16) * 16);
    return {
        width: align16(width),
        height: align16(height)
    };
}

/** Single-quotes one argument for a POSIX remote shell (`ssh ... -- <target> <cmd>`). */
export function quotePosixShellArg(arg: string): string {
    if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) {
        return arg;
    }
    return `'${arg.replace(/'/g, "'\\''")}'`;
}
