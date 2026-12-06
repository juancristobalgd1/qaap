// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Emitter, Event } from '@theia/core/lib/common/event';
import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { randomUUID } from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    normalizeRoutineCronExpression,
    normalizeRoutineTimezone,
} from '@theia/qaap-shared-core/lib/common/qaap-work-hub-cron';
import {
    normalizeRoutineAgentModel,
    normalizeRoutineIntervalHours,
    normalizeRoutineRunMode,
    type QaapCreateWorkHubRoutineBody,
    type QaapUpdateWorkHubRoutineBody,
    type QaapWorkHubRoutine,
    type QaapWorkHubRoutineLastRunState,
} from '@theia/qaap-shared-core/lib/common/qaap-work-hub-routine';

const STORE_PATH = path.join(os.homedir(), '.qaap', 'work-hub-routines.json');
const SQLITE_PATH = resolveQaapSqlitePath(STORE_PATH);

interface PersistedRoutines {
    routines: QaapWorkHubRoutine[];
    seeded?: boolean;
}

/**
 * Titles of the demo routines earlier builds seeded into every empty store (disabled, on the backend's own cwd). They
 * are removed on load while still untouched (never edited, never run); Automations offers templates instead.
 */
const LEGACY_SEEDED_ROUTINE_TITLES: ReadonlySet<string> = new Set([
    'Summarize open PRs',
    'Fix failing CI',
    'Daily drift check',
    'Weekly drift check',
    'Weekly workspace backup',
    'Nightly test sweep',
]);

function isUntouchedLegacySeed(routine: QaapWorkHubRoutine): boolean {
    // Earlier builds seeded ownerless demo routines before `scheduledFrom` existed; every routine created by
    // `create()` now sets `scheduledFrom`, so user-created routines with a matching title are never dropped.
    return LEGACY_SEEDED_ROUTINE_TITLES.has(routine.title)
        && !routine.ownerLogin
        && routine.scheduledFrom === undefined
        && !routine.enabled
        && routine.lastRunAt === undefined
        && routine.createdAt === routine.updatedAt;
}

@injectable()
export class QaapWorkHubRoutineStore {

    protected readonly routines = new Map<string, QaapWorkHubRoutine>();
    protected sqliteStore: QaapSqliteStore | undefined;
    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange: Event<void> = this.onDidChangeEmitter.event;

    @postConstruct()
    protected init(): void {
        this.loadFromDisk();
    }

    list(): QaapWorkHubRoutine[] {
        return [...this.routines.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    }

    get(id: string): QaapWorkHubRoutine | undefined {
        return this.routines.get(id);
    }

    create(body: QaapCreateWorkHubRoutineBody, ownerLogin?: string): QaapWorkHubRoutine {
        const now = Date.now();
        const trigger = body.trigger ?? 'manual';
        const routine: QaapWorkHubRoutine = {
            id: randomUUID(),
            ...(ownerLogin ? { ownerLogin } : {}),
            title: body.title.trim(),
            prompt: body.prompt.trim(),
            cwd: body.cwd.trim(),
            agent: body.agent?.trim() || undefined,
            agentModel: normalizeRoutineAgentModel(body.agentModel),
            trigger,
            intervalHours: normalizeRoutineIntervalHours(body.intervalHours),
            ...(trigger === 'cron' ? {
                cronExpression: normalizeRoutineCronExpression(body.cronExpression),
                timezone: normalizeRoutineTimezone(body.timezone),
                oneShot: body.oneShot === true,
            } : {}),
            runMode: normalizeRoutineRunMode(body.runMode),
            enabled: body.enabled === true,
            autoApprove: body.autoApprove !== false,
            createdAt: now,
            updatedAt: now,
            scheduledFrom: now,
        };
        this.routines.set(routine.id, routine);
        this.persist();
        this.onDidChangeEmitter.fire();
        return routine;
    }

    update(id: string, patch: QaapUpdateWorkHubRoutineBody): QaapWorkHubRoutine | undefined {
        const existing = this.routines.get(id);
        if (!existing) {
            return undefined;
        }
        const trigger = patch.trigger ?? existing.trigger;
        let next: QaapWorkHubRoutine = {
            ...existing,
            title: patch.title !== undefined ? patch.title.trim() : existing.title,
            prompt: patch.prompt !== undefined ? patch.prompt.trim() : existing.prompt,
            cwd: patch.cwd !== undefined ? patch.cwd.trim() : existing.cwd,
            agent: patch.agent !== undefined ? (patch.agent.trim() || undefined) : existing.agent,
            agentModel: patch.agentModel === null
                ? undefined
                : patch.agentModel !== undefined ? normalizeRoutineAgentModel(patch.agentModel) : existing.agentModel,
            trigger,
            intervalHours: patch.intervalHours !== undefined
                ? normalizeRoutineIntervalHours(patch.intervalHours)
                : existing.intervalHours,
            ...(trigger === 'cron' ? {
                cronExpression: patch.cronExpression !== undefined
                    ? normalizeRoutineCronExpression(patch.cronExpression)
                    : normalizeRoutineCronExpression(existing.cronExpression),
                timezone: patch.timezone !== undefined
                    ? normalizeRoutineTimezone(patch.timezone)
                    : normalizeRoutineTimezone(existing.timezone),
                oneShot: patch.oneShot !== undefined ? patch.oneShot === true : existing.oneShot === true,
            } : {
                cronExpression: undefined,
                timezone: undefined,
                oneShot: undefined,
            }),
            runMode: patch.runMode !== undefined
                ? normalizeRoutineRunMode(patch.runMode)
                : normalizeRoutineRunMode(existing.runMode),
            enabled: patch.enabled !== undefined ? patch.enabled : existing.enabled,
            autoApprove: patch.autoApprove !== undefined ? patch.autoApprove !== false : existing.autoApprove !== false,
            updatedAt: Date.now(),
        };
        if (this.restartsSchedule(existing, next)) {
            next = { ...next, scheduledFrom: next.updatedAt };
        }
        this.routines.set(id, next);
        this.persist();
        this.onDidChangeEmitter.fire();
        return next;
    }

    /** Resuming a routine or changing when it runs starts its schedule afresh (no catch-up of past slots). */
    protected restartsSchedule(before: QaapWorkHubRoutine, after: QaapWorkHubRoutine): boolean {
        return (after.enabled && !before.enabled)
            || after.trigger !== before.trigger
            || after.intervalHours !== before.intervalHours
            || after.cronExpression !== before.cronExpression
            || after.timezone !== before.timezone;
    }

    delete(id: string): boolean {
        const removed = this.routines.delete(id);
        if (removed) {
            this.persist();
            this.onDidChangeEmitter.fire();
        }
        return removed;
    }

    markRunStarted(id: string, taskId: string, conversationId?: string): QaapWorkHubRoutine | undefined {
        const existing = this.routines.get(id);
        if (!existing) {
            return undefined;
        }
        const next: QaapWorkHubRoutine = {
            ...existing,
            lastRunAt: Date.now(),
            runCount: (existing.runCount ?? 0) + 1,
            lastRunTaskId: taskId,
            lastRunConversationId: conversationId ?? existing.lastRunConversationId,
            lastRunState: 'running',
            updatedAt: Date.now(),
        };
        this.routines.set(id, next);
        this.persist();
        this.onDidChangeEmitter.fire();
        return next;
    }

    markRunFinished(id: string, state: Exclude<QaapWorkHubRoutineLastRunState, 'running'>): void {
        const existing = this.routines.get(id);
        if (!existing) {
            return;
        }
        const next: QaapWorkHubRoutine = {
            ...existing,
            lastRunState: state,
            ...(existing.oneShot ? { enabled: false } : {}),
            updatedAt: Date.now(),
        };
        this.routines.set(id, next);
        this.persist();
        this.onDidChangeEmitter.fire();
    }

    protected loadFromDisk(): void {
        try {
            const store = this.getSqliteStore();
            try {
                store.migrateLegacy<PersistedRoutines>(raw => [['routines', JSON.parse(raw) as PersistedRoutines]]);
            } catch {
                // A malformed legacy file must not hide valid SQLite state.
            }
            const parsed = store.get<PersistedRoutines>('routines');
            if (!parsed) {
                return;
            }
            let rewrite = false;
            const loadedAt = Date.now();
            for (const routine of parsed.routines ?? []) {
                if (routine?.id && routine.title && routine.prompt && routine.cwd) {
                    if (isUntouchedLegacySeed(routine)) {
                        rewrite = true;
                        continue;
                    }
                    // Runs are only tracked in memory: a 'running' record from an earlier backend has no process left.
                    rewrite ||= routine.lastRunState === 'running';
                    this.routines.set(routine.id, this.normalizeLoadedRoutine(routine, loadedAt));
                }
            }
            if (rewrite) {
                this.persist();
            }
        } catch (error) {
            console.warn('[qaap-work-hub-routines] failed to load store:', error);
        }
    }

    protected normalizeLoadedRoutine(routine: QaapWorkHubRoutine, loadedAt: number): QaapWorkHubRoutine {
        const trigger = routine.trigger ?? 'manual';
        return {
            ...routine,
            // Routines stored before `scheduledFrom` existed never ran on a schedule: count from now, without catch-up.
            scheduledFrom: routine.scheduledFrom ?? loadedAt,
            ...(routine.lastRunState === 'running' ? { lastRunState: 'failed' as const } : {}),
            trigger,
            intervalHours: normalizeRoutineIntervalHours(routine.intervalHours),
            runMode: normalizeRoutineRunMode(routine.runMode),
            ...(trigger === 'cron' ? {
                cronExpression: normalizeRoutineCronExpression(routine.cronExpression),
                timezone: normalizeRoutineTimezone(routine.timezone),
                oneShot: routine.oneShot === true,
            } : {}),
        };
    }

    protected persist(): void {
        try {
            const payload: PersistedRoutines = {
                routines: this.list(),
            };
            this.getSqliteStore().replace([['routines', payload]]);
        } catch (error) {
            console.warn('[qaap-work-hub-routines] failed to persist:', error);
        }
    }

    protected getSqliteStore(): QaapSqliteStore {
        return this.sqliteStore ??= new QaapSqliteStore({
            databasePath: SQLITE_PATH,
            namespace: 'work-hub-routines',
            legacyPath: STORE_PATH,
        });
    }
}
