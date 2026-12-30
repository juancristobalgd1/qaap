// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fsp from 'fs/promises';
import {
    QaapSqliteStore,
    resolveQaapSqlitePath,
    type QaapSqliteRawEntry,
} from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    type QaapAgentTask,
    type QaapCreateAgentTaskRequest,
} from '../common/qaap-agent-task';
import { INDEX_PATH, TASK_SQLITE_NAMESPACE } from './qaap-agent-task-runner-constants';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import { sweepOrphanedTempFiles } from './qaap-write-json-atomic';

const TASK_ROW_PREFIX = 'task:';
const TASK_META_KEY = 'meta';
const TASK_INDEX_VERSION = 2;
const LOAD_PAGE_SIZE = 200;

export interface PersistedAgentTaskMeta {
    readonly version: 2;
    readonly recoveryState?: 'loading' | 'ready' | 'failed';
    readonly queuedRequests: Readonly<Record<string, QaapCreateAgentTaskRequest>>;
}

export interface QaapAgentTaskStoreOptions {
    readonly databasePath?: string;
    readonly legacyIndexPath?: string;
    readonly namespace?: string;
}

export interface QaapAgentTaskFlushStats {
    readonly upsertedTasks: number;
    readonly deletedTasks: number;
    readonly metaWritten: boolean;
    readonly bytesWritten: number;
}

export interface QaapAgentTaskLoadResult {
    readonly source: 'sqlite' | 'legacy' | 'empty';
    readonly taskCount: number;
}

interface TaskPersistState {
    store: QaapAgentTaskSqliteStore | undefined;
    storeDatabasePath: string | undefined;
    storeLegacyPath: string | undefined;
    storeNamespace: string | undefined;
    lastPersistedTasks: Map<string, QaapAgentTask>;
    lastPersistedQueuedRequests: Map<string, QaapCreateAgentTaskRequest>;
    lastPersistedRecoveryState: 'loading' | 'ready' | 'failed' | undefined;
    lastMetaJson: string | undefined;
}

const taskPersistStates = new WeakMap<QaapAgentTaskRunnerContext, TaskPersistState>();

function getTaskPersistState(ctx: QaapAgentTaskRunnerContext): TaskPersistState {
    let state = taskPersistStates.get(ctx);
    if (!state) {
        state = {
            store: undefined,
            storeDatabasePath: undefined,
            storeLegacyPath: undefined,
            storeNamespace: undefined,
            lastPersistedTasks: new Map(),
            lastPersistedQueuedRequests: new Map(),
            lastPersistedRecoveryState: undefined,
            lastMetaJson: undefined,
        };
        taskPersistStates.set(ctx, state);
    }
    return state;
}

export function resetTaskPersistState(ctx: QaapAgentTaskRunnerContext): void {
    taskPersistStates.delete(ctx);
}

export function taskRowKey(id: string): string {
    return `${TASK_ROW_PREFIX}${id}`;
}

function buildQueuedRequestsRecord(
    tasks: Map<string, QaapAgentTask>,
    queuedCreateRequests: Map<string, QaapCreateAgentTaskRequest>,
): Record<string, QaapCreateAgentTaskRequest> {
    const queuedRequests: Record<string, QaapCreateAgentTaskRequest> = {};
    for (const [taskId, request] of queuedCreateRequests) {
        if (tasks.get(taskId)?.state === 'queued') {
            queuedRequests[taskId] = request;
        }
    }
    return queuedRequests;
}

function sameQueuedRequestEntries(
    current: Map<string, QaapCreateAgentTaskRequest>,
    previous: Map<string, QaapCreateAgentTaskRequest>,
    tasks: Map<string, QaapAgentTask>,
): boolean {
    let activeCount = 0;
    for (const [taskId, request] of current) {
        if (tasks.get(taskId)?.state !== 'queued') {
            continue;
        }
        activeCount++;
        if (previous.get(taskId) !== request) {
            return false;
        }
    }
    return activeCount === previous.size;
}

function snapshotActiveQueuedRequests(
    current: Map<string, QaapCreateAgentTaskRequest>,
    tasks: Map<string, QaapAgentTask>,
): Map<string, QaapCreateAgentTaskRequest> {
    const next = new Map<string, QaapCreateAgentTaskRequest>();
    for (const [taskId, request] of current) {
        if (tasks.get(taskId)?.state === 'queued') {
            next.set(taskId, request);
        }
    }
    return next;
}

/**
 * Row-per-task SQLite persistence wrapper backed by {@link QaapSqliteStore}.
 * Each task is stored at key `task:<id>`, and global metadata (`version`, `recoveryState`,
 * `queuedRequests`) is stored at key `meta`.
 */
export class QaapAgentTaskSqliteStore {
    readonly databasePath: string;
    readonly legacyIndexPath: string;
    readonly namespace: string;
    protected readonly sqlite: QaapSqliteStore;

    constructor(options: QaapAgentTaskStoreOptions = {}) {
        this.legacyIndexPath = options.legacyIndexPath ?? INDEX_PATH;
        this.databasePath = options.databasePath ?? resolveQaapSqlitePath(this.legacyIndexPath);
        this.namespace = options.namespace ?? TASK_SQLITE_NAMESPACE;
        this.sqlite = new QaapSqliteStore({
            databasePath: this.databasePath,
            namespace: this.namespace,
            legacyPath: this.legacyIndexPath,
        });
    }

    hasMigration(): boolean {
        return this.sqlite.hasMigration();
    }

    hasData(): boolean {
        return this.sqlite.hasMigration()
            || this.sqlite.hasKeyWithPrefix(TASK_ROW_PREFIX)
            || this.sqlite.getRaw(TASK_META_KEY) !== undefined;
    }

    getTask(id: string): QaapAgentTask | undefined {
        return this.sqlite.get<QaapAgentTask>(taskRowKey(id));
    }

    getMeta(): PersistedAgentTaskMeta | undefined {
        return this.sqlite.get<PersistedAgentTaskMeta>(TASK_META_KEY);
    }

    loadAll(): { tasks: QaapAgentTask[]; meta: PersistedAgentTaskMeta } {
        const tasks: QaapAgentTask[] = [];
        let afterKey: string | undefined;
        while (true) {
            const page = this.sqlite.listRawPage(TASK_ROW_PREFIX, afterKey, LOAD_PAGE_SIZE);
            for (const [, raw] of page) {
                tasks.push(JSON.parse(raw) as QaapAgentTask);
            }
            if (page.length < LOAD_PAGE_SIZE) {
                break;
            }
            afterKey = page[page.length - 1][0];
        }
        const meta = this.getMeta() ?? {
            version: TASK_INDEX_VERSION,
            queuedRequests: {},
        };
        if (meta.version !== TASK_INDEX_VERSION) {
            throw new Error(`Unsupported persisted agent task metadata version: ${String(meta.version)}.`);
        }
        return { tasks, meta };
    }

    applyDelta(
        upserts: readonly QaapSqliteRawEntry[],
        deletes: readonly string[],
        metaJson?: string,
    ): void {
        if (upserts.length === 0 && deletes.length === 0 && metaJson === undefined) {
            return;
        }
        const allUpserts = metaJson === undefined
            ? upserts
            : [...upserts, [TASK_META_KEY, metaJson] as const];
        this.sqlite.applyRawBatch(allUpserts, deletes);
    }

    importLegacyAndMarkMigrated(
        tasks: readonly QaapAgentTask[],
        meta: PersistedAgentTaskMeta,
        sourcePath: string,
    ): void {
        this.sqlite.withTransaction(() => {
            if (this.sqlite.hasMigration()) {
                return;
            }
            const upserts: QaapSqliteRawEntry[] = tasks
                .filter(task => Boolean(task?.id))
                .map(task => [taskRowKey(task.id), JSON.stringify(task)] as const);
            upserts.push([TASK_META_KEY, JSON.stringify(meta)]);
            this.sqlite.applyRawBatch(upserts, []);
            this.sqlite.recordMigration(sourcePath);
        });
    }

    countTaskRows(): number {
        let count = 0;
        let afterKey: string | undefined;
        while (true) {
            const page = this.sqlite.listRawPage(TASK_ROW_PREFIX, afterKey, LOAD_PAGE_SIZE);
            count += page.length;
            if (page.length < LOAD_PAGE_SIZE) {
                break;
            }
            afterKey = page[page.length - 1][0];
        }
        return count;
    }

    close(): void {
        this.sqlite.close();
    }
}

function resolveRunnerTaskStore(
    ctx: QaapAgentTaskRunnerContext,
    options: QaapAgentTaskStoreOptions = {},
): QaapAgentTaskSqliteStore {
    const state = getTaskPersistState(ctx);
    const legacyIndexPath = options.legacyIndexPath ?? INDEX_PATH;
    const databasePath = options.databasePath ?? resolveQaapSqlitePath(legacyIndexPath);
    const namespace = options.namespace ?? TASK_SQLITE_NAMESPACE;
    if (
        !state.store
        || state.storeDatabasePath !== databasePath
        || state.storeLegacyPath !== legacyIndexPath
        || state.storeNamespace !== namespace
    ) {
        state.store = new QaapAgentTaskSqliteStore({ databasePath, legacyIndexPath, namespace });
        state.storeDatabasePath = databasePath;
        state.storeLegacyPath = legacyIndexPath;
        state.storeNamespace = namespace;
    }
    return state.store;
}

/**
 * Incrementally flushes only dirty/deleted task rows (and `meta` when changed) to SQLite in a
 * single transaction. Finished tasks are never removed automatically; only an explicit removal
 * from `ctx.tasks` deletes its row.
 */
export function flushTaskStoreDelta(
    ctx: QaapAgentTaskRunnerContext,
    options: QaapAgentTaskStoreOptions = {},
): QaapAgentTaskFlushStats {
    const state = getTaskPersistState(ctx);
    const store = resolveRunnerTaskStore(ctx, options);

    const upserts: QaapSqliteRawEntry[] = [];
    let bytesWritten = 0;
    for (const [id, task] of ctx.tasks) {
        if (state.lastPersistedTasks.get(id) !== task) {
            const json = JSON.stringify(task);
            upserts.push([taskRowKey(id), json]);
            bytesWritten += Buffer.byteLength(json, 'utf8');
        }
    }

    const deletes: string[] = [];
    for (const id of state.lastPersistedTasks.keys()) {
        if (!ctx.tasks.has(id)) {
            deletes.push(taskRowKey(id));
        }
    }

    const recoveryState = ctx.recoveryState;
    const queuedUnchanged = sameQueuedRequestEntries(ctx.queuedCreateRequests, state.lastPersistedQueuedRequests, ctx.tasks);
    const recoveryUnchanged = state.lastPersistedRecoveryState === recoveryState;
    let metaJsonToWrite: string | undefined;
    let candidateMetaJson = state.lastMetaJson;
    if (!queuedUnchanged || !recoveryUnchanged || state.lastMetaJson === undefined) {
        const meta: PersistedAgentTaskMeta = {
            version: TASK_INDEX_VERSION,
            recoveryState,
            queuedRequests: buildQueuedRequestsRecord(ctx.tasks, ctx.queuedCreateRequests),
        };
        candidateMetaJson = JSON.stringify(meta);
        if (candidateMetaJson !== state.lastMetaJson) {
            metaJsonToWrite = candidateMetaJson;
            bytesWritten += Buffer.byteLength(candidateMetaJson, 'utf8');
        }
    }

    store.applyDelta(upserts, deletes, metaJsonToWrite);

    // Commit in-memory delta tracking only after the SQLite transaction succeeds.
    state.lastPersistedTasks = new Map(ctx.tasks);
    if (metaJsonToWrite !== undefined || !queuedUnchanged || !recoveryUnchanged) {
        state.lastPersistedQueuedRequests = snapshotActiveQueuedRequests(ctx.queuedCreateRequests, ctx.tasks);
        state.lastPersistedRecoveryState = recoveryState;
        state.lastMetaJson = candidateMetaJson;
    }

    return {
        upsertedTasks: upserts.length,
        deletedTasks: deletes.length,
        metaWritten: metaJsonToWrite !== undefined,
        bytesWritten,
    };
}

/**
 * Restores persisted agent tasks from SQLite, transparently migrating a legacy `index.json`
 * once if the SQLite store is empty. The legacy file is never deleted (rollback safety), and a
 * failed import leaves SQLite unmarked so the next boot can retry.
 */
export async function restoreTaskStoreFromDisk(
    ctx: QaapAgentTaskRunnerContext,
    options: QaapAgentTaskStoreOptions = {},
): Promise<QaapAgentTaskLoadResult> {
    const legacyIndexPath = options.legacyIndexPath ?? INDEX_PATH;
    await sweepOrphanedTempFiles(legacyIndexPath);

    const store = resolveRunnerTaskStore(ctx, options);
    const state = getTaskPersistState(ctx);

    if (store.hasData()) {
        const loaded = store.loadAll();
        const rawTaskMap = new Map<string, QaapAgentTask>();
        for (const task of loaded.tasks) {
            if (task?.id) {
                rawTaskMap.set(task.id, task);
            }
        }
        const metaJson = JSON.stringify(loaded.meta);
        state.lastPersistedTasks = rawTaskMap;
        state.lastPersistedQueuedRequests = new Map(Object.entries(loaded.meta.queuedRequests));
        state.lastPersistedRecoveryState = loaded.meta.recoveryState;
        state.lastMetaJson = metaJson;

        ctx.restorePersistedIndex({
            version: TASK_INDEX_VERSION,
            tasks: loaded.tasks,
            queuedRequests: loaded.meta.queuedRequests,
        });
        return {
            source: 'sqlite',
            taskCount: ctx.tasks.size,
        };
    }

    let raw: string;
    try {
        raw = await fsp.readFile(legacyIndexPath, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            state.lastPersistedTasks = new Map();
            state.lastPersistedQueuedRequests = new Map();
            state.lastPersistedRecoveryState = undefined;
            state.lastMetaJson = undefined;
            return { source: 'empty', taskCount: 0 };
        }
        throw error;
    }

    const parsed = JSON.parse(raw) as unknown;
    ctx.restorePersistedIndex(parsed);

    const meta: PersistedAgentTaskMeta = {
        version: TASK_INDEX_VERSION,
        recoveryState: 'ready',
        queuedRequests: buildQueuedRequestsRecord(ctx.tasks, ctx.queuedCreateRequests),
    };
    store.importLegacyAndMarkMigrated([...ctx.tasks.values()], meta, legacyIndexPath);

    state.lastPersistedTasks = new Map(ctx.tasks);
    state.lastPersistedQueuedRequests = snapshotActiveQueuedRequests(ctx.queuedCreateRequests, ctx.tasks);
    state.lastPersistedRecoveryState = 'ready';
    state.lastMetaJson = JSON.stringify(meta);

    return {
        source: 'legacy',
        taskCount: ctx.tasks.size,
    };
}
