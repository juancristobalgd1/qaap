// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { extractAgentUsageLimitResetText, isAgentUsageLimitText } from './qaap-agent-failure-message';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_MS = 24 * 60 * 60 * 1000;
/** No plan resets later than this; a date further away was misread. */
const MAX_RESET_DISTANCE_MS = 40 * DAY_MS;

/** A limit on one model or on free models only: the agent still works with another model, so the agent itself is not out of quota. */
const MODEL_SCOPED_LIMIT = /\b(?:opus|sonnet|haiku|fable)\b|\bfree\s+usage\b/i;

/** The sentence with the reset time, cut out of a log: the rest of it can name models, dates and other limits. */
const RESET_SENTENCE = /[^\n"\\]{0,200}\b(?:resets|try\s+again\s+at)\s+[^\n"\\]{2,80}/gi;

const DURATION = /^(?:in\s+)?(?=\d)(?:(\d+)\s*d(?:ays?)?)?\s*(?:(\d+)\s*h(?:ours?)?)?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?)?\s*(?:(\d+)\s*s(?:ec(?:onds?)?)?)?$/i;
const CLOCK = /^(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?,?\s+)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?$/i;

/** Milliseconds `timeZone` is ahead of UTC at `instant`; `undefined` for a zone this runtime does not know. */
function zoneOffsetMs(instant: number, timeZone: string | undefined): number | undefined {
    if (!timeZone) {
        return -new Date(instant).getTimezoneOffset() * 60_000;
    }
    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
        }).formatToParts(instant);
        const part = (type: string): number => Number(parts.find(entry => entry.type === type)?.value);
        return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second')) - Math.floor(instant / 1000) * 1000;
    } catch {
        return undefined;
    }
}

/**
 * When the agent works again, read from the reset time its own usage-limit message names ("resets Dec 25 at 6am
 * (Europe/Madrid)", "resets 5pm", "Resets in 108h4m27s", "try again at Nov 19th, 2026 12:56 AM"). `undefined` when the
 * message names none, is about one model only, or cannot be read with certainty: a wrong time would hide a working agent.
 * A time without a zone is taken in this process's zone, where the CLI printed it.
 */
export function parseAgentLimitResetAt(message: string | undefined, now: number): number | undefined {
    const sentence = message?.match(RESET_SENTENCE)?.filter(candidate => isAgentUsageLimitText(candidate)).pop();
    if (!sentence || MODEL_SCOPED_LIMIT.test(sentence)) {
        return undefined;
    }
    const text = extractAgentUsageLimitResetText(sentence)?.trim();
    if (!text) {
        return undefined;
    }
    const valid = (at: number): number | undefined => at > now && at - now <= MAX_RESET_DISTANCE_MS ? at : undefined;
    const duration = DURATION.exec(text);
    if (duration) {
        const [days, hours, minutes, seconds] = duration.slice(1).map(value => Number(value ?? 0));
        return valid(now + days * DAY_MS + ((hours * 60 + minutes) * 60 + seconds) * 1000);
    }
    const clock = CLOCK.exec(text);
    if (!clock) {
        return undefined;
    }
    const [, monthName, dayText, yearText, hourText, minuteText, meridiem, zone] = clock;
    const hour12 = Number(hourText);
    const month = monthName ? MONTHS.indexOf(monthName.toLowerCase()) : undefined;
    if (hour12 < 1 || hour12 > 12 || month === -1) {
        return undefined;
    }
    const offset = zoneOffsetMs(now, zone);
    if (offset === undefined) {
        return undefined;
    }
    const today = new Date(now + offset);
    const at = (year: number, monthIndex: number, day: number): number => {
        const local = Date.UTC(year, monthIndex, day, hour12 % 12 + (meridiem.toLowerCase() === 'pm' ? 12 : 0), Number(minuteText ?? 0));
        // The zone's offset on that day, which daylight saving can make different from today's.
        return local - (zoneOffsetMs(local - offset, zone) ?? offset);
    };
    if (month === undefined) {
        const first = at(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
        return valid(first > now ? first : at(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + 1));
    }
    const year = yearText ? Number(yearText) : today.getUTCFullYear();
    const first = at(year, month, Number(dayText));
    // "Jan 2" read in December is next year's.
    return valid(first <= now && !yearText ? at(year + 1, month, Number(dayText)) : first);
}

/** True while an agent is known to be out of quota. */
export function isAgentOutOfQuota(agent: { readonly limitResetAt?: number } | undefined, now = Date.now()): boolean {
    return agent?.limitResetAt !== undefined && agent.limitResetAt > now;
}
