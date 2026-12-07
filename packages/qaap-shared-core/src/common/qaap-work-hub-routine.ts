// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { cronSlotIsDue, normalizeRoutineCronExpression, normalizeRoutineTimezone } from './qaap-work-hub-cron';
import type { QaapCreateAgentTaskQaiqModel } from './qaap-agent-task-client';

/** HTTP base path for Work Hub routines (implemented in `@theia/qaap-cloud-workspace`). */
export const QAAP_WORK_HUB_ROUTINE_API_PATH = '/qaap/api/work-hub-routines';

export type QaapWorkHubRoutineTrigger = 'manual' | 'interval' | 'cron';

/** How scheduled runs attach to agent sessions. */
export type QaapWorkHubRoutineRunMode =
    /** Spawn a standalone background task each run (default). */
    | 'fresh'
    /** Continue the last conversation thread when available. */
    | 'continue';

export type QaapWorkHubRoutineLastRunState = 'running' | 'completed' | 'failed';

export interface QaapWorkHubRoutine {
    readonly id: string;
    /** GitHub/GitLab login that owns this routine (multi-tenant isolation). */
    readonly ownerLogin?: string;
    readonly title: string;
    readonly prompt: string;
    /** Absolute path where the VPS agent runs. */
    readonly cwd: string;
    readonly agent?: string;
    /** Model of {@link agent} picked in the Automations editor; absent means the harness default. */
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
    readonly trigger: QaapWorkHubRoutineTrigger;
    /** Used when {@link trigger} is `interval` (minimum 1 hour). */
    readonly intervalHours: number;
    /** Standard five-field cron when {@link trigger} is `cron`. */
    readonly cronExpression?: string;
    /** IANA timezone for cron evaluation (default UTC). */
    readonly timezone?: string;
    /** When true, disable the routine after the first scheduled fire. */
    readonly oneShot?: boolean;
    readonly runMode?: QaapWorkHubRoutineRunMode;
    readonly enabled: boolean;
    /**
     * YOLO / full-auto — bypass agent CLI permission prompts (default on for routines).
     * Set `false` only when you intend to babysit the run interactively.
     */
    readonly autoApprove?: boolean;
    readonly createdAt: number;
    readonly updatedAt: number;
    /**
     * When the current schedule started counting: set on create, when the routine is resumed, and when its schedule
     * changes. Slots before it never run, so a new or resumed routine waits for its next slot instead of firing at once.
     */
    readonly scheduledFrom?: number;
    readonly lastRunAt?: number;
    /** Runs started since run counting existed (manual and scheduled). Absent on routines stored before it. */
    readonly runCount?: number;
    readonly lastRunTaskId?: string;
    /** Set when {@link runMode} is `continue` — reused on the next scheduled run. */
    readonly lastRunConversationId?: string;
    readonly lastRunState?: QaapWorkHubRoutineLastRunState;
}

export interface QaapWorkHubRoutineListResponse {
    readonly routines: QaapWorkHubRoutine[];
    readonly agentConfigured: boolean;
    readonly defaultAgent?: string;
}

export interface QaapCreateWorkHubRoutineBody {
    readonly title: string;
    readonly prompt: string;
    readonly cwd: string;
    readonly agent?: string;
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
    readonly trigger?: QaapWorkHubRoutineTrigger;
    readonly intervalHours?: number;
    readonly cronExpression?: string;
    readonly timezone?: string;
    readonly oneShot?: boolean;
    readonly runMode?: QaapWorkHubRoutineRunMode;
    readonly enabled?: boolean;
    readonly autoApprove?: boolean;
}

export interface QaapUpdateWorkHubRoutineBody {
    readonly title?: string;
    readonly prompt?: string;
    readonly cwd?: string;
    readonly agent?: string;
    /** `null` clears the model (back to the harness default). */
    readonly agentModel?: QaapCreateAgentTaskQaiqModel | null;
    readonly trigger?: QaapWorkHubRoutineTrigger;
    readonly intervalHours?: number;
    readonly cronExpression?: string;
    readonly timezone?: string;
    readonly oneShot?: boolean;
    readonly runMode?: QaapWorkHubRoutineRunMode;
    readonly enabled?: boolean;
    readonly autoApprove?: boolean;
}

const AGENT_MODEL_PROVIDERS: ReadonlySet<string> = new Set(['openai', 'gemini', 'ollama', 'anthropic', 'mistral']);

/** A well-formed routine model from an untrusted body, or `undefined`. */
export function normalizeRoutineAgentModel(value: unknown): QaapCreateAgentTaskQaiqModel | undefined {
    if (!value || typeof value !== 'object') {
        return undefined;
    }
    const { provider, vendor, modelId } = value as Record<string, unknown>;
    if (typeof provider !== 'string' || !AGENT_MODEL_PROVIDERS.has(provider)
        || typeof vendor !== 'string' || typeof modelId !== 'string' || !modelId.trim() || modelId.length > 300 || vendor.length > 200) {
        return undefined;
    }
    return { provider: provider as QaapCreateAgentTaskQaiqModel['provider'], vendor, modelId: modelId.trim() };
}

export function normalizeRoutineIntervalHours(value: number | undefined): number {
    if (value === undefined || !Number.isFinite(value)) {
        return 24;
    }
    return Math.max(1, Math.min(24 * 7, Math.floor(value)));
}

export function normalizeRoutineRunMode(value: QaapWorkHubRoutineRunMode | undefined): QaapWorkHubRoutineRunMode {
    return value === 'continue' ? 'continue' : 'fresh';
}

export function routineIsDue(routine: QaapWorkHubRoutine, now = Date.now()): boolean {
    if (!routine.enabled) {
        return false;
    }
    if (routine.lastRunState === 'running') {
        return false;
    }
    // The later of the last run and the moment the schedule started counting.
    const anchors = [routine.lastRunAt, routine.scheduledFrom].filter((value): value is number => value !== undefined);
    const since = anchors.length > 0 ? Math.max(...anchors) : undefined;
    if (routine.trigger === 'interval') {
        const intervalMs = normalizeRoutineIntervalHours(routine.intervalHours) * 60 * 60 * 1000;
        return now - (since ?? 0) >= intervalMs;
    }
    if (routine.trigger === 'cron') {
        return cronSlotIsDue(
            normalizeRoutineCronExpression(routine.cronExpression),
            normalizeRoutineTimezone(routine.timezone),
            since,
            now,
        );
    }
    return false;
}

