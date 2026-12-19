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
    QaapDevice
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
