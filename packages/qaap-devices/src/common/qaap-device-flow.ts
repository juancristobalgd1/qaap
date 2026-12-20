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
 * Pure translator and validator for `device_flow` (node-free: unit tested with fixtures). A flow is a list of
 * high-level steps; this turns it into agent-device batch steps (one daemon request per run of up to 12 steps)
 * and native segments (tap, swipe, home, sleep) that go through the bridge the panel uses.
 *
 * Every batch `input` is built field by field from the allowlist below. The agent's own objects are never spread
 * into it: agent-device inputs also accept session, udid, serial, daemonBaseUrl, provider and cwd, which would
 * escape the session pinned by Qaaq.
 */

import { QAAP_DEVICE_ID_MAX_LENGTH, QAAP_DEVICE_URL_MAX_LENGTH, isSafeDeviceUrl } from './qaap-device-parsers';
import {
    QAAP_DEVICE_FLOW_OPS,
    QaapDeviceError,
    QaapDeviceFlowOp,
    QaapDeviceFlowRequest,
    QaapDeviceFlowStep,
    QaapDeviceFindRequest,
    QaapDevicePlatform
} from './qaap-device-protocol';

/** Largest number of agent steps accepted in one flow. */
export const QAAP_DEVICE_FLOW_MAX_STEPS = 30;
/** Largest number of batch steps sent in one agent-device request. */
export const QAAP_DEVICE_FLOW_BATCH_MAX_STEPS = 12;
/** Estimated device time one batch request may cost (ms): a batch closes before its estimate would pass this. */
export const QAAP_DEVICE_FLOW_BATCH_BUDGET_MS = 45_000;
/** Estimated cost of an `open` batch step (ms). */
const OPEN_COST_MS = 15_000;
/** Estimated cost of a step with no wait of its own (ms). */
const BASE_STEP_COST_MS = 1_000;
/** agent-device commands a flow may send in a batch. Everything else is native or refused. */
export const QAAP_DEVICE_FLOW_BATCH_COMMANDS: readonly string[] = Object.freeze([
    'open', 'press', 'fill', 'type', 'keyboard', 'scroll', 'back', 'wait', 'is', 'snapshot', 'home'
]);

const SETTLE_TIMEOUT_MS = 2000;
const PLATFORM_VALUES: readonly QaapDevicePlatform[] = Object.freeze(['ios', 'android']);
const DEFAULT_WAIT_TIMEOUT_MS = 4000;
const DEFAULT_ASSERT_TIMEOUT_MS = 2500;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 15000;
const DEFAULT_SLEEP_MS = 300;
const MAX_SLEEP_MS = 5000;
const SWIPE_DURATION_MS = 250;
const MAX_TEXT_LENGTH = 2000;
const MAX_APP_LENGTH = 200;
const APP_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,199}$/;
const REF_PATTERN = /^@e\d+$/;
const ROLE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const KEY_VALUES: readonly string[] = Object.freeze(['enter', 'return', 'dismiss']);
const DIRECTION_VALUES: readonly string[] = Object.freeze(['up', 'down', 'left', 'right']);
const STATE_VALUES: readonly string[] = Object.freeze(['checked', 'selected', 'editable', 'focused']);
const MAX_FIND_LIMIT = 100;
/** The value of an iOS scroll indicator: a percentage such as `0 %` (with a narrow no-break space). */
const SCROLL_INDICATOR_VALUE = /^\d{1,3}[\s\u00a0\u202f]?%$/;
const DEFAULT_FIND_LIMIT = 40;

const STEP_FIELDS: readonly string[] = Object.freeze([
    'op', 'target', 'selector', 'app', 'url', 'text', 'key', 'x', 'y', 'x2', 'y2', 'direction', 'until', 'absent', 'state', 'waitMs', 'timeoutMs', 'relaunch'
]);

/** The fields each op may carry. Any other field set on a step is refused. */
const OP_FIELDS: Readonly<Record<QaapDeviceFlowOp, readonly string[]>> = Object.freeze({
    open: ['app', 'relaunch'],
    openUrl: ['url'],
    tap: ['target', 'selector', 'x', 'y'],
    fill: ['target', 'selector', 'text'],
    type: ['text'],
    key: ['key'],
    swipe: ['x', 'y', 'x2', 'y2'],
    scroll: ['direction', 'until'],
    back: [],
    home: [],
    wait: ['target', 'selector', 'text', 'absent', 'waitMs', 'timeoutMs'],
    assert: ['target', 'selector', 'text', 'absent', 'state', 'timeoutMs']
});

export interface QaapDeviceBatchStep {
    /** Index of the agent step this batch step answers. The trailing tree snapshot uses the number of steps. */
    readonly stepIndex: number;
    readonly command: string;
    readonly input: Record<string, unknown>;
}

export type QaapDeviceNativeInput =
    | { readonly op: 'openUrl'; readonly url: string }
    | { readonly op: 'tap'; readonly x: number; readonly y: number }
    | { readonly op: 'swipe'; readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number; readonly durationMs: number }
    | { readonly op: 'home' }
    | { readonly op: 'sleep'; readonly ms: number };

export type QaapDeviceFlowSegment =
    | { readonly kind: 'batch'; readonly steps: QaapDeviceBatchStep[] }
    | { readonly kind: 'native'; readonly stepIndex: number; readonly input: QaapDeviceNativeInput };

function invalid(message: string): QaapDeviceError {
    return new QaapDeviceError('invalid', message);
}

const NOISY_OTHER_LABELS = /^(?:Padding-(?:Left|Right|Top|Bottom)|(?:Vertical|Horizontal) scroll bar|Barra de desplazamiento (?:vertical|horizontal)\b)/i;

function isNoisyLayoutChrome(label: string | undefined): boolean {
    return label !== undefined && NOISY_OTHER_LABELS.test(label);
}

/** Escapes a value for `text="..."`: backslash and double quote are escaped with a backslash. */
export function escapeSelectorText(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function textSelector(value: string, field: string): string {
    if (value.length === 0 || /[\r\n]/.test(value)) {
        throw invalid(`${field} must be one non-empty line.`);
    }
    return `text="${escapeSelectorText(value)}"`;
}

function singleLine(value: string, field: string): string {
    if (value.length === 0 || /[\r\n]/.test(value)) {
        throw invalid(`${field} must be one non-empty line.`);
    }
    return value;
}

const KNOWN_SELECTOR_KEY_PATTERN = /(?:^|\s)(text|label|value|id|name|role|hint|desc|placeholder)=/g;

/**
 * Normalizes unquoted multi-word values in a key=value selector so inputs like
 * `role=cell text=Añadir a pantalla de inicio` become `role=cell text="Añadir a pantalla de inicio"`.
 * Already-quoted selectors, single-word terms and `@eN` refs are returned unchanged.
 */
export function normalizeSelectorTerms(raw: string): string {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || REF_PATTERN.test(trimmed)) {
        return trimmed;
    }
    const insideQuotes = new Uint8Array(trimmed.length);
    let activeQuote: '"' | '\'' | undefined;
    let escaped = false;
    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i];
        if (activeQuote) {
            insideQuotes[i] = 1;
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === activeQuote) {
                activeQuote = undefined;
            }
        } else if ((ch === '"' || ch === '\'') && i > 0 && trimmed[i - 1] === '=') {
            activeQuote = ch;
            insideQuotes[i] = 1;
        }
    }
    const matches: { keyStart: number; key: string; valueStart: number }[] = [];
    KNOWN_SELECTOR_KEY_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = KNOWN_SELECTOR_KEY_PATTERN.exec(trimmed)) !== null) {
        const leadingSpace = match[0].startsWith(' ') || match[0].startsWith('\t') ? 1 : 0;
        const keyStart = match.index + leadingSpace;
        if (insideQuotes[keyStart]) {
            continue;
        }
        matches.push({
            keyStart,
            key: match[1],
            valueStart: match.index + match[0].length
        });
    }
    if (matches.length === 0 || matches[0].keyStart !== 0) {
        return trimmed;
    }
    const parts: string[] = [];
    for (let i = 0; i < matches.length; i++) {
        const current = matches[i];
        const rawEnd = i + 1 < matches.length ? matches[i + 1].keyStart : trimmed.length;
        const value = trimmed.slice(current.valueStart, rawEnd).trim();
        if (value.length === 0) {
            return trimmed;
        }
        const alreadyQuoted = (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
            || (value.startsWith('\'') && value.endsWith('\'') && value.length >= 2);
        if (!alreadyQuoted && /\s/.test(value)) {
            parts.push(`${current.key}="${escapeSelectorText(value)}"`);
        } else {
            parts.push(`${current.key}=${value}`);
        }
    }
    return parts.join(' ');
}

/** The selector of a step: `target` becomes `text="..."`, `selector` normalizes unquoted multi-word values. Both at once is ambiguous. */
function selectorOf(step: QaapDeviceFlowStep): string | undefined {
    if (step.target !== undefined && step.selector !== undefined) {
        throw invalid(`${step.op}: give either target or selector, not both.`);
    }
    if (step.selector !== undefined) {
        return normalizeSelectorTerms(singleLine(step.selector, 'selector'));
    }
    if (step.target !== undefined) {
        return textSelector(step.target, 'target');
    }
    return undefined;
}

/** A selector for `absent` and `is`: target/selector, or the visible text. */
function locatorSelector(step: QaapDeviceFlowStep): string | undefined {
    const selector = selectorOf(step);
    if (selector !== undefined && step.text !== undefined) {
        throw invalid(`${step.op}: give either text or target/selector, not both.`);
    }
    return selector ?? (step.text !== undefined ? textSelector(step.text, 'text') : undefined);
}

/** Refs (`@eN`) go in the `ref` field; any other selector goes in `selector`. */
function targetFields(selector: string): Record<string, unknown> {
    return REF_PATTERN.test(selector) ? { ref: selector } : { selector };
}

function settleFields(settle: boolean): Record<string, unknown> {
    return settle ? { settle, timeoutMs: SETTLE_TIMEOUT_MS } : { settle };
}

function timeoutValue(value: number | undefined, fallback: number): number {
    const timeout = value ?? fallback;
    if (!Number.isInteger(timeout) || timeout < MIN_TIMEOUT_MS || timeout > MAX_TIMEOUT_MS) {
        throw invalid(`timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}.`);
    }
    return timeout;
}

function refuseFieldsOutside(step: QaapDeviceFlowStep): void {
    const allowed = OP_FIELDS[step.op];
    for (const field of STEP_FIELDS) {
        if (field === 'op') {
            continue;
        }
        if ((step as unknown as Record<string, unknown>)[field] !== undefined && !allowed.includes(field)) {
            throw invalid(`"${field}" does not apply to a ${step.op} step.`);
        }
    }
}

function requireCoordinate(value: number | undefined, field: string): number {
    if (value === undefined || !Number.isFinite(value) || value < 0 || value > 1) {
        throw invalid(`${field} must be a number between 0 and 1.`);
    }
    return value;
}

/** wait / assert input: one of text, target/selector, or absent with a locator. */
function waitInput(step: QaapDeviceFlowStep, timeoutMs: number): Record<string, unknown> {
    if (step.absent === true) {
        const selector = locatorSelector(step);
        if (selector === undefined) {
            throw invalid(`${step.op} with absent needs text, target or selector.`);
        }
        return { absent: selector, timeoutMs };
    }
    const selector = selectorOf(step);
    if (step.text !== undefined && selector !== undefined) {
        throw invalid(`${step.op}: give either text or target/selector, not both.`);
    }
    if (step.text !== undefined) {
        if (step.text.length === 0) {
            throw invalid(`${step.op} needs non-empty text.`);
        }
        return { text: step.text, timeoutMs };
    }
    if (selector !== undefined) {
        return { ...targetFields(selector), timeoutMs };
    }
    throw invalid(`${step.op} needs text, target, selector or absent.`);
}

/**
 * Estimated device time of one batch step (ms), used to close a batch before it grows past
 * {@link QAAP_DEVICE_FLOW_BATCH_BUDGET_MS}: a settling press/fill/scroll/back costs its settle wait plus 1 s, a wait
 * or assert its own timeout, an open 15 s, and everything else 1 s.
 */
export function qaapDeviceBatchStepCostMs(command: string, input: Record<string, unknown>): number {
    if (command === 'open') {
        return OPEN_COST_MS;
    }
    if (command === 'wait') {
        return typeof input.timeoutMs === 'number' ? input.timeoutMs : BASE_STEP_COST_MS;
    }
    if (['press', 'fill', 'scroll', 'back'].includes(command) && input.settle === true) {
        return SETTLE_TIMEOUT_MS + BASE_STEP_COST_MS;
    }
    return BASE_STEP_COST_MS;
}

/**
 * Translates one agent step into a batch step (`command` + `input`) or a native input. Throws `QaapDeviceError`
 * ('invalid') for a step that does not describe a single action.
 */
function translateStep(
    step: QaapDeviceFlowStep,
    settle: boolean
): { command: string; input: Record<string, unknown> } | { native: QaapDeviceNativeInput } {
    refuseFieldsOutside(step);
    switch (step.op) {
        case 'open': {
            if (step.app === undefined || step.app.length === 0) {
                throw invalid('open needs app (bundle id, package or display name).');
            }
            if (!APP_PATTERN.test(step.app) || step.app.length > MAX_APP_LENGTH) {
                throw invalid('app must be letters, digits, spaces, "." "_" or "-" (no paths, URLs, ":" or "/").');
            }
            return { command: 'open', input: { app: step.app, snapshot: false, ...(step.relaunch === true ? { relaunch: true } : {}) } };
        }
        case 'openUrl': {
            if (step.url === undefined || !isSafeDeviceUrl(step.url)) {
                throw invalid('openUrl needs a valid url starting with scheme:// (no spaces or control characters).');
            }
            return { native: { op: 'openUrl', url: step.url } };
        }
        case 'tap': {
            const selector = selectorOf(step);
            if (selector !== undefined) {
                if (step.x !== undefined || step.y !== undefined) {
                    throw invalid('tap: give either target/selector or x,y, not both.');
                }
                return { command: 'press', input: { ...targetFields(selector), ...settleFields(settle) } };
            }
            return { native: { op: 'tap', x: requireCoordinate(step.x, 'x'), y: requireCoordinate(step.y, 'y') } };
        }
        case 'fill': {
            const selector = selectorOf(step);
            if (selector === undefined) {
                throw invalid('fill needs target or selector.');
            }
            if (step.text === undefined) {
                throw invalid('fill needs text (empty clears the field).');
            }
            return { command: 'fill', input: { ...targetFields(selector), text: step.text, ...settleFields(settle) } };
        }
        case 'type': {
            if (step.text === undefined) {
                throw invalid('type needs text.');
            }
            return { command: 'type', input: { text: step.text } };
        }
        case 'key': {
            if (step.key === undefined || !KEY_VALUES.includes(step.key)) {
                throw invalid('key must be "enter", "return" or "dismiss".');
            }
            return { command: 'keyboard', input: { action: step.key } };
        }
        case 'swipe': {
            return {
                native: {
                    op: 'swipe',
                    x1: requireCoordinate(step.x, 'x'),
                    y1: requireCoordinate(step.y, 'y'),
                    x2: requireCoordinate(step.x2, 'x2'),
                    y2: requireCoordinate(step.y2, 'y2'),
                    durationMs: SWIPE_DURATION_MS
                }
            };
        }
        case 'scroll': {
            if (step.direction === undefined || !DIRECTION_VALUES.includes(step.direction)) {
                throw invalid('scroll needs direction: "up", "down", "left" or "right".');
            }
            const until = step.until !== undefined ? textSelector(step.until, 'until') : undefined;
            return {
                command: 'scroll',
                input: {
                    direction: step.direction,
                    ...(until !== undefined ? { until } : {}),
                    ...settleFields(settle)
                }
            };
        }
        case 'back': {
            return { command: 'back', input: { ...settleFields(settle) } };
        }
        case 'home': {
            return { native: { op: 'home' } };
        }
        case 'wait': {
            const hasLocator = step.text !== undefined || step.target !== undefined || step.selector !== undefined || step.absent === true;
            if (!hasLocator) {
                if (step.waitMs !== undefined && (!Number.isInteger(step.waitMs) || step.waitMs < 0 || step.waitMs > MAX_SLEEP_MS)) {
                    throw invalid(`waitMs must be an integer between 0 and ${MAX_SLEEP_MS}.`);
                }
                if (step.timeoutMs !== undefined) {
                    throw invalid('timeoutMs needs a text, target or absent wait.');
                }
                return { native: { op: 'sleep', ms: step.waitMs ?? DEFAULT_SLEEP_MS } };
            }
            if (step.waitMs !== undefined) {
                throw invalid('waitMs is only for a plain sleep (wait with no text, target or absent).');
            }
            return { command: 'wait', input: waitInput(step, timeoutValue(step.timeoutMs, DEFAULT_WAIT_TIMEOUT_MS)) };
        }
        case 'assert': {
            if (step.state !== undefined) {
                if (step.absent === true) {
                    throw invalid('assert: state and absent cannot be combined.');
                }
                if (!STATE_VALUES.includes(step.state)) {
                    throw invalid('state must be "checked", "selected", "editable" or "focused".');
                }
                const selector = locatorSelector(step);
                if (selector === undefined) {
                    throw invalid('assert with state needs text, target or selector.');
                }
                return { command: 'is', input: { predicate: step.state, selector } };
            }
            return { command: 'wait', input: waitInput(step, timeoutValue(step.timeoutMs, DEFAULT_ASSERT_TIMEOUT_MS)) };
        }
        default:
            throw invalid(`Unknown flow op "${String(step.op)}".`);
    }
}

/**
 * Turns a flow into segments, in order. Consecutive batch-able steps form one batch (at most 12 steps each); native
 * steps (tap by coordinates, swipe, home, plain sleep) split the batches. When `includeTree` is not false, the
 * last segment gets a `snapshot -i` that returns the final tree.
 */
export function buildQaapDeviceFlowPlan(request: QaapDeviceFlowRequest): QaapDeviceFlowSegment[] {
    const steps = request.steps;
    if (!Array.isArray(steps) || steps.length < 1 || steps.length > QAAP_DEVICE_FLOW_MAX_STEPS) {
        throw invalid(`steps must have 1 to ${QAAP_DEVICE_FLOW_MAX_STEPS} items.`);
    }
    const settle = request.settle !== false;
    const segments: QaapDeviceFlowSegment[] = [];
    let batch: QaapDeviceBatchStep[] | undefined;
    let batchCostMs = 0;
    const addBatchStep = (stepIndex: number, command: string, input: Record<string, unknown>): void => {
        const costMs = qaapDeviceBatchStepCostMs(command, input);
        // A batch closes at 12 steps or when its estimated device time would pass the budget. A fresh batch always takes its first step.
        if (batch === undefined || batch.length >= QAAP_DEVICE_FLOW_BATCH_MAX_STEPS || batchCostMs + costMs > QAAP_DEVICE_FLOW_BATCH_BUDGET_MS) {
            batch = [];
            batchCostMs = 0;
            segments.push({ kind: 'batch', steps: batch });
        }
        batch.push({ stepIndex, command, input });
        batchCostMs += costMs;
    };
    steps.forEach((step, index) => {
        const translated = translateStep(step, settle);
        if ('native' in translated) {
            batch = undefined;
            segments.push({ kind: 'native', stepIndex: index, input: translated.native });
        } else {
            addBatchStep(index, translated.command, translated.input);
        }
    });
    if (request.includeTree !== false) {
        addBatchStep(steps.length, 'snapshot', { interactiveOnly: true });
    }
    return segments;
}

function plainObject(value: unknown, what: string): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw invalid(`${what} must be an object.`);
    }
    return value as Record<string, unknown>;
}

function refuseUnknownKeys(object: Record<string, unknown>, allowed: readonly string[], what: string): void {
    for (const key of Object.keys(object)) {
        if (!allowed.includes(key)) {
            throw invalid(`${what} has an unknown field "${key}".`);
        }
    }
}

function optionalString(object: Record<string, unknown>, field: string, maxLength: number): string | undefined {
    const value = object[field];
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'string' || value.length > maxLength) {
        throw invalid(`${field} must be a string of at most ${maxLength} characters.`);
    }
    return value;
}

function optionalBoolean(object: Record<string, unknown>, field: string): boolean | undefined {
    const value = object[field];
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'boolean') {
        throw invalid(`${field} must be true or false.`);
    }
    return value;
}

function optionalNumber(object: Record<string, unknown>, field: string, min: number, max: number, integer: boolean): number | undefined {
    const value = object[field];
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
        throw invalid(`${field} must be ${integer ? 'an integer' : 'a number'} between ${min} and ${max}.`);
    }
    return value;
}

function optionalEnum<T extends string>(object: Record<string, unknown>, field: string, values: readonly string[]): T | undefined {
    const value = object[field];
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'string' || !values.includes(value)) {
        throw invalid(`${field} must be one of: ${values.join(', ')}.`);
    }
    return value as T;
}

function targetFieldsOf(object: Record<string, unknown>): { hostId?: string; deviceId?: string; platform?: QaapDevicePlatform } {
    const hostId = optionalString(object, 'hostId', QAAP_DEVICE_ID_MAX_LENGTH);
    const deviceId = optionalString(object, 'deviceId', QAAP_DEVICE_ID_MAX_LENGTH);
    const platform = optionalEnum<QaapDevicePlatform>(object, 'platform', PLATFORM_VALUES);
    return {
        ...(hostId !== undefined ? { hostId } : {}),
        ...(deviceId !== undefined ? { deviceId } : {}),
        ...(platform !== undefined ? { platform } : {})
    };
}

function parseStep(value: unknown, index: number): QaapDeviceFlowStep {
    const what = `steps[${index}]`;
    const object = plainObject(value, what);
    refuseUnknownKeys(object, STEP_FIELDS, what);
    const op = optionalEnum<QaapDeviceFlowOp>(object, 'op', QAAP_DEVICE_FLOW_OPS);
    if (op === undefined) {
        throw invalid(`${what}.op must be one of: ${QAAP_DEVICE_FLOW_OPS.join(', ')}.`);
    }
    const app = optionalString(object, 'app', MAX_APP_LENGTH);
    if (app !== undefined && !APP_PATTERN.test(app)) {
        throw invalid('app must be letters, digits, spaces, "." "_" or "-" (no paths, URLs, ":" or "/").');
    }
    const url = optionalString(object, 'url', QAAP_DEVICE_URL_MAX_LENGTH);
    if (url !== undefined && !isSafeDeviceUrl(url)) {
        throw invalid('url must start with scheme:// and contain no whitespace or control characters.');
    }
    const absent = optionalBoolean(object, 'absent');
    const state = optionalEnum<'checked' | 'selected' | 'editable' | 'focused'>(object, 'state', STATE_VALUES);
    const text = optionalString(object, 'text', MAX_TEXT_LENGTH);
    // Empty text is a valid fill (it clears the field) and nothing else: wait and assert need something to look for.
    if (text === '' && (op === 'wait' || op === 'assert')) {
        throw invalid(`${what}.text must not be empty for ${op}.`);
    }
    return {
        op,
        ...copyDefined('target', optionalString(object, 'target', MAX_TEXT_LENGTH)),
        ...copyDefined('selector', optionalString(object, 'selector', MAX_TEXT_LENGTH)),
        ...copyDefined('app', app),
        ...copyDefined('url', url),
        ...copyDefined('text', text),
        ...copyDefined('key', optionalEnum<'enter' | 'return' | 'dismiss'>(object, 'key', KEY_VALUES)),
        ...copyDefined('x', optionalNumber(object, 'x', 0, 1, false)),
        ...copyDefined('y', optionalNumber(object, 'y', 0, 1, false)),
        ...copyDefined('x2', optionalNumber(object, 'x2', 0, 1, false)),
        ...copyDefined('y2', optionalNumber(object, 'y2', 0, 1, false)),
        ...copyDefined('direction', optionalEnum<'up' | 'down' | 'left' | 'right'>(object, 'direction', DIRECTION_VALUES)),
        ...copyDefined('until', optionalString(object, 'until', MAX_TEXT_LENGTH)),
        ...copyDefined('relaunch', optionalBoolean(object, 'relaunch')),
        ...copyDefined('absent', absent),
        ...copyDefined('state', state),
        ...copyDefined('waitMs', optionalNumber(object, 'waitMs', 0, MAX_SLEEP_MS, true)),
        ...copyDefined('timeoutMs', optionalNumber(object, 'timeoutMs', MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, true))
    } as QaapDeviceFlowStep;
}

/** `{ [key]: value }` when the value is set, otherwise nothing: keeps optional fields out of the parsed step. */
function copyDefined<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
    return value === undefined ? {} : { [key]: value } as Partial<Record<K, V>>;
}

/**
 * Validates a `device_flow` body and returns a fresh request holding only the known fields. Unknown keys, bad ranges
 * and over-long strings are refused with a `QaapDeviceError` ('invalid').
 */
export function parseQaapDeviceFlowRequest(body: unknown): QaapDeviceFlowRequest {
    const object = plainObject(body, 'flow request');
    refuseUnknownKeys(object, ['hostId', 'deviceId', 'platform', 'steps', 'settle', 'includeTree', 'screenshot'], 'flow request');
    const steps = object.steps;
    if (!Array.isArray(steps) || steps.length < 1 || steps.length > QAAP_DEVICE_FLOW_MAX_STEPS) {
        throw invalid(`steps must have 1 to ${QAAP_DEVICE_FLOW_MAX_STEPS} items.`);
    }
    const settle = optionalBoolean(object, 'settle');
    const includeTree = optionalBoolean(object, 'includeTree');
    const screenshot = optionalBoolean(object, 'screenshot');
    return {
        ...targetFieldsOf(object),
        steps: (steps as unknown[]).map((step, index) => parseStep(step, index)),
        ...copyDefined('settle', settle),
        ...copyDefined('includeTree', includeTree),
        ...copyDefined('screenshot', screenshot)
    };
}

/** Validates a `device_find` body. Unknown keys and out-of-range values are refused. */
export function parseQaapDeviceFindRequest(body: unknown): QaapDeviceFindRequest {
    const object = plainObject(body, 'find request');
    refuseUnknownKeys(object, ['hostId', 'deviceId', 'platform', 'query', 'role', 'limit'], 'find request');
    const role = optionalString(object, 'role', 64);
    if (role !== undefined && !ROLE_PATTERN.test(role)) {
        throw invalid('role must be one snapshot kind, such as "button" or "cell".');
    }
    const limit = optionalNumber(object, 'limit', 1, MAX_FIND_LIMIT, true);
    return {
        ...targetFieldsOf(object),
        ...copyDefined('query', optionalString(object, 'query', MAX_TEXT_LENGTH)),
        ...copyDefined('role', role),
        limit: limit ?? DEFAULT_FIND_LIMIT
    };
}

/** Largest tree a flow or find returns, in lines. */
export const QAAP_DEVICE_FLOW_TREE_MAX_LINES = 60;

/** One batch step as the CLI reported it. */
export interface QaapDeviceBatchStepReadout {
    readonly ok: boolean;
    readonly durationMs: number;
    readonly data: Record<string, unknown>;
    readonly error?: string;
}

/** A batch response: the steps that ran, and why the batch stopped early when it did. */
export interface QaapDeviceBatchReadout {
    readonly results: readonly QaapDeviceBatchStepReadout[];
    readonly failure?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readBatchResults(source: unknown): QaapDeviceBatchStepReadout[] {
    if (!Array.isArray(source)) {
        return [];
    }
    return source.filter(isRecord).map(result => ({
        ok: result.ok === true,
        durationMs: typeof result.durationMs === 'number' ? result.durationMs : 0,
        data: isRecord(result.data) ? result.data : {},
        ...(typeof result.error === 'string' ? { error: result.error } : {})
    }));
}

/**
 * Reads `batch --json`. Success is `{success:true, data:{results}}`. A failure is `{success:false, error:{message,
 * details?}}`, where `details` may carry the steps that ran as `results` or `partialResults`. Text that is not JSON
 * becomes the failure message.
 */
export function readQaapBatchOutput(json: unknown, fallbackMessage: string): QaapDeviceBatchReadout {
    if (!isRecord(json)) {
        return { results: [], failure: fallbackMessage };
    }
    if (json.success === true) {
        const data = isRecord(json.data) ? json.data : {};
        return { results: readBatchResults(data.results) };
    }
    const error = isRecord(json.error) ? json.error : {};
    const details = isRecord(error.details) ? error.details : {};
    const message = typeof error.message === 'string' && error.message.length > 0 ? error.message : fallbackMessage;
    return {
        results: readBatchResults(details.results ?? details.partialResults),
        failure: message
    };
}

/** The detail shown for a step that succeeded. */
export function qaapDeviceFlowStepDetail(command: string, data: Record<string, unknown>): string | undefined {
    if (command === 'press' && typeof data.message === 'string') {
        return data.message;
    }
    if (command === 'wait' && typeof data.waitedMs === 'number') {
        return `waited ${data.waitedMs}ms`;
    }
    if (command === 'is') {
        return 'pass';
    }
    return undefined;
}

/** One interactive node of a snapshot, as far as the tree and find use it. */
export interface QaapDeviceSnapshotNode {
    readonly ref: string;
    readonly kind: string;
    readonly label?: string;
    readonly value?: string;
    readonly identifier?: string;
    readonly hittable: boolean;
}

/**
 * The nodes of a snapshot `data` object (`{nodes:[...]}`) that the tree lists: nodes with no label, identifier or
 * value are skipped, and so are `other` nodes that cannot be hit (scroll bars and similar chrome).
 */
export function listedSnapshotNodes(data: unknown): QaapDeviceSnapshotNode[] {
    if (!isRecord(data) || !Array.isArray(data.nodes)) {
        return [];
    }
    const nodes: QaapDeviceSnapshotNode[] = [];
    for (const raw of data.nodes) {
        if (!isRecord(raw) || typeof raw.ref !== 'string' || typeof raw.kind !== 'string') {
            continue;
        }
        const label = typeof raw.label === 'string' && raw.label.length > 0 ? raw.label : undefined;
        const value = typeof raw.value === 'string' && raw.value.length > 0 ? raw.value : undefined;
        const identifier = typeof raw.identifier === 'string' && raw.identifier.length > 0 ? raw.identifier : undefined;
        const hittable = raw.hittable === true;
        if (label === undefined && value === undefined && identifier === undefined) {
            continue;
        }
        if (raw.kind === 'other' && (!hittable || (value !== undefined && SCROLL_INDICATOR_VALUE.test(value)) || isNoisyLayoutChrome(label))) {
            // Containers, scroll indicators (value "0 %") and layout/scrollbar chrome: noise for the agent.
            continue;
        }
        if (raw.kind === 'image' && label === 'AdditionalDimmingOverlay') {
            continue;
        }
        nodes.push({
            ref: raw.ref,
            kind: raw.kind,
            hittable,
            ...(label !== undefined ? { label } : {}),
            ...(value !== undefined ? { value } : {}),
            ...(identifier !== undefined ? { identifier } : {})
        });
    }
    return nodes;
}

/** `@e7 [cell] "Versión de iOS, 26.2" [value:"26.2"]`. */
export function qaapDeviceSnapshotLine(node: QaapDeviceSnapshotNode): string {
    const ref = node.ref.startsWith('@') ? node.ref : `@${node.ref}`;
    const name = node.label ?? node.identifier;
    return `${ref} [${node.kind}]${name !== undefined ? ` "${name}"` : ''}${node.value !== undefined ? ` [value:"${node.value}"]` : ''}`;
}

/** Tree lines for a snapshot, at most {@link QAAP_DEVICE_FLOW_TREE_MAX_LINES}. */
export function qaapDeviceTree(nodes: readonly QaapDeviceSnapshotNode[]): { lines: string[]; truncated: boolean } {
    const lines = nodes.slice(0, QAAP_DEVICE_FLOW_TREE_MAX_LINES).map(qaapDeviceSnapshotLine);
    return { lines, truncated: nodes.length > QAAP_DEVICE_FLOW_TREE_MAX_LINES };
}

/** Case-insensitive substring over label, value and identifier, and an exact kind when `role` is given. */
export function filterSnapshotNodes(nodes: readonly QaapDeviceSnapshotNode[], request: QaapDeviceFindRequest): QaapDeviceSnapshotNode[] {
    const query = request.query?.toLowerCase();
    return nodes.filter(node => {
        if (request.role !== undefined && node.kind !== request.role) {
            return false;
        }
        if (query === undefined || query.length === 0) {
            return true;
        }
        return [node.label, node.value, node.identifier].some(text => text !== undefined && text.toLowerCase().includes(query));
    });
}
