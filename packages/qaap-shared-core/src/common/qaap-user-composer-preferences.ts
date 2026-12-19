// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * The composer choices that follow the user's account: the last harness picked and, per harness, the last
 * model picked. The browser keeps its own copy in localStorage (fast, synchronous reads at render time); this
 * server copy only seeds a browser that has none (a fresh profile, another device, an automation browser),
 * so a new session no longer falls back to the default harness.
 */

export const QAAP_USER_COMPOSER_PREFERENCES_API_PATH = '/qaap/api/user-preferences/composer';

export interface QaapComposerModelPreference {
    readonly provider: string;
    readonly vendor: string;
    readonly modelId: string;
}

export type QaapDesktopAuxPanelTabKind =
    | 'launcher'
    | 'preview'
    | 'changes'
    | 'files'
    | 'terminal'
    | 'pull-request'
    | 'side-chat'
    | 'device';

export interface QaapDesktopAuxPanelPreference {
    readonly open: boolean;
    readonly width?: number;
    readonly maximized?: boolean;
    readonly tabs?: readonly QaapDesktopAuxPanelTabKind[];
    readonly activeIndex?: number;
}

export interface QaapUserComposerPreferences {
    /** Harness id of the last pick (`codex`, `opencode`, …). */
    readonly agentId?: string;
    /** Harness id → the model last picked for it. */
    readonly models?: Readonly<Record<string, QaapComposerModelPreference>>;
    /** Desktop Electron Work Hub right-panel snapshot across ephemeral backend port restarts. */
    readonly desktopAuxPanel?: QaapDesktopAuxPanelPreference;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9._@/-]{0,63}$/i;
const MAX_FIELD_LENGTH = 200;
const MAX_MODELS = 40;
const MAX_DESKTOP_AUX_PANEL_TABS = 16;
const DESKTOP_AUX_PANEL_MIN_WIDTH = 200;
const DESKTOP_AUX_PANEL_MAX_WIDTH = 4000;
const DESKTOP_AUX_PANEL_TAB_KINDS = new Set<string>([
    'launcher',
    'preview',
    'changes',
    'files',
    'terminal',
    'pull-request',
    'side-chat',
    'device',
]);

function cleanField(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed && trimmed.length <= MAX_FIELD_LENGTH ? trimmed : undefined;
}

function sanitizeDesktopAuxPanel(value: unknown): QaapDesktopAuxPanelPreference | undefined {
    if (!value || typeof value !== 'object') {
        return undefined;
    }
    const raw = value as {
        open?: unknown;
        width?: unknown;
        maximized?: unknown;
        tabs?: unknown;
        activeIndex?: unknown;
    };
    if (typeof raw.open !== 'boolean') {
        return undefined;
    }
    const width = typeof raw.width === 'number' && Number.isFinite(raw.width)
        ? Math.round(Math.min(DESKTOP_AUX_PANEL_MAX_WIDTH, Math.max(DESKTOP_AUX_PANEL_MIN_WIDTH, raw.width)))
        : undefined;
    const maximized = typeof raw.maximized === 'boolean' ? raw.maximized : undefined;
    let tabs: QaapDesktopAuxPanelTabKind[] | undefined;
    if (Array.isArray(raw.tabs)) {
        const seen = new Set<QaapDesktopAuxPanelTabKind>();
        const cleaned: QaapDesktopAuxPanelTabKind[] = [];
        for (const item of raw.tabs) {
            if (typeof item === 'string' && DESKTOP_AUX_PANEL_TAB_KINDS.has(item)) {
                const kind = item as QaapDesktopAuxPanelTabKind;
                if (!seen.has(kind)) {
                    seen.add(kind);
                    cleaned.push(kind);
                    if (cleaned.length >= MAX_DESKTOP_AUX_PANEL_TABS) {
                        break;
                    }
                }
            }
        }
        tabs = cleaned;
    }
    const maxIndex = tabs ? tabs.length - 1 : MAX_DESKTOP_AUX_PANEL_TABS - 1;
    const activeIndex = typeof raw.activeIndex === 'number'
        && Number.isInteger(raw.activeIndex)
        && raw.activeIndex >= -1
        && raw.activeIndex <= maxIndex
        ? raw.activeIndex
        : undefined;
    return {
        open: raw.open,
        ...(width !== undefined ? { width } : {}),
        ...(maximized !== undefined ? { maximized } : {}),
        ...(tabs !== undefined ? { tabs } : {}),
        ...(activeIndex !== undefined ? { activeIndex } : {}),
    };
}

/**
 * Keeps only well-formed fields: a harness id, per harness a model with provider, vendor and id,
 * and the optional desktop right-panel snapshot. Anything else is dropped, so the server never
 * stores (and a browser never hydrates) arbitrary data.
 */
export function sanitizeQaapUserComposerPreferences(value: unknown): QaapUserComposerPreferences {
    if (!value || typeof value !== 'object') {
        return {};
    }
    const input = value as { agentId?: unknown; models?: unknown; desktopAuxPanel?: unknown };
    const agentId = cleanField(input.agentId);
    const models: Record<string, QaapComposerModelPreference> = {};
    if (input.models && typeof input.models === 'object') {
        for (const [agent, raw] of Object.entries(input.models as Record<string, unknown>).slice(0, MAX_MODELS)) {
            if (!ID_PATTERN.test(agent) || !raw || typeof raw !== 'object') {
                continue;
            }
            const model = raw as { provider?: unknown; vendor?: unknown; modelId?: unknown };
            const provider = cleanField(model.provider);
            const vendor = cleanField(model.vendor);
            const modelId = cleanField(model.modelId);
            if (provider && vendor && modelId) {
                models[agent] = { provider, vendor, modelId };
            }
        }
    }
    const desktopAuxPanel = sanitizeDesktopAuxPanel(input.desktopAuxPanel);
    return {
        ...(agentId && ID_PATTERN.test(agentId) ? { agentId } : {}),
        ...(Object.keys(models).length > 0 ? { models } : {}),
        ...(desktopAuxPanel ? { desktopAuxPanel } : {}),
    };
}

/** `next` over `current`: a new harness replaces the old one, models merge per harness, desktop panel replaces cleanly. */
export function mergeQaapUserComposerPreferences(
    current: QaapUserComposerPreferences,
    next: QaapUserComposerPreferences,
): QaapUserComposerPreferences {
    const models = { ...(current.models ?? {}), ...(next.models ?? {}) };
    const agentId = next.agentId ?? current.agentId;
    const desktopAuxPanel = next.desktopAuxPanel ?? current.desktopAuxPanel;
    return {
        ...(agentId ? { agentId } : {}),
        ...(Object.keys(models).length > 0 ? { models } : {}),
        ...(desktopAuxPanel ? { desktopAuxPanel } : {}),
    };
}

const SYNC_DELAY_MS = 800;
let pendingPatch: QaapUserComposerPreferences | undefined;
let pendingTimer: ReturnType<typeof setTimeout> | undefined;

function canSync(): boolean {
    return typeof window !== 'undefined' && typeof window.fetch === 'function' && typeof window.location?.origin === 'string';
}

/**
 * Queues a change for the account copy. Bursts (picking a harness writes the harness and its model) are sent
 * as one PUT after a short pause. Best effort: a failed request leaves the browser copy as the source.
 */
export function queueQaapUserComposerPreferences(patch: QaapUserComposerPreferences): void {
    if (!canSync()) {
        return;
    }
    pendingPatch = mergeQaapUserComposerPreferences(pendingPatch ?? {}, sanitizeQaapUserComposerPreferences(patch));
    if (pendingTimer !== undefined) {
        return;
    }
    pendingTimer = setTimeout(() => {
        pendingTimer = undefined;
        const body = pendingPatch;
        pendingPatch = undefined;
        if (!body || (!body.agentId && !body.models && !body.desktopAuxPanel)) {
            return;
        }
        void window.fetch(QAAP_USER_COMPOSER_PREFERENCES_API_PATH, {
            method: 'PUT',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        }).catch(() => undefined);
    }, SYNC_DELAY_MS);
}

/**
 * Immediately saves the desktop Electron Work Hub right-panel snapshot with `keepalive: true` so
 * quitting right after opening or closing the Browser panel never drops the write.
 */
export function saveQaapDesktopAuxPanelPreference(panel: QaapDesktopAuxPanelPreference): Promise<void> {
    if (!canSync()) {
        return Promise.resolve();
    }
    const body = sanitizeQaapUserComposerPreferences({ desktopAuxPanel: panel });
    if (!body.desktopAuxPanel) {
        return Promise.resolve();
    }
    return window.fetch(QAAP_USER_COMPOSER_PREFERENCES_API_PATH, {
        method: 'PUT',
        credentials: 'same-origin',
        keepalive: true,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    }).then(() => undefined, () => undefined);
}

/** The account copy, or `undefined` when signed out, offline or on a backend without the route. */
export async function fetchQaapUserComposerPreferences(): Promise<QaapUserComposerPreferences | undefined> {
    if (!canSync()) {
        return undefined;
    }
    try {
        const response = await window.fetch(QAAP_USER_COMPOSER_PREFERENCES_API_PATH, { credentials: 'same-origin' });
        if (!response.ok) {
            return undefined;
        }
        return sanitizeQaapUserComposerPreferences(await response.json());
    } catch {
        return undefined;
    }
}
