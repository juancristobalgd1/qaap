// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { spawnSync } from 'child_process';
import { AgentProcessIdentity, AgentProcessSignalOutcome, signalAgentProcess } from './qaap-agent-process-signal';

/**
 * One row of the process table. `startedAt` is the `lstart` text: together with `pid` it identifies a process
 * even after its pid has been reused.
 */
export interface AgentProcessRow {
    readonly pid: number;
    readonly ppid: number;
    readonly pgid: number;
    readonly startedAt: string;
}

/**
 * The live descendants of an agent, captured before its first signal. Once the agent leader dies, its children are
 * re-parented to init and can no longer be found by walking ppid, so later signals act on this snapshot.
 * `members` never contains the root; `rows` is the whole table the snapshot was taken from.
 */
export interface AgentDescendantSnapshot {
    readonly rootPid: number;
    readonly rootPgid: number | undefined;
    readonly members: readonly AgentProcessRow[];
    readonly rows: readonly AgentProcessRow[];
}

/** Upper bound on the descendants one snapshot follows (the same cap the sandbox exec server uses). */
const MAX_DESCENDANTS = 4096;
/** `ps` must answer within this, or the stop falls back to signalling the agent alone. */
const PROCESS_TABLE_TIMEOUT_MS = 1_000;
const PROCESS_TABLE_MAX_BUFFER = 8 * 1024 * 1024;
/** `pid ppid pgid lstart`: the start time is the rest of the line, because it contains spaces. */
const PROCESS_ROW_PATTERN = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S.*?)\s*$/;

/** Parses `ps -A -o pid=,ppid=,pgid=,lstart=` output, which has the same shape on macOS and procps. Other lines are skipped. */
export function parseProcessTable(text: string): AgentProcessRow[] {
    const rows: AgentProcessRow[] = [];
    for (const line of text.split('\n')) {
        const match = PROCESS_ROW_PATTERN.exec(line);
        if (match) {
            rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), startedAt: match[4] });
        }
    }
    return rows;
}

/**
 * The processes under `roots`, found by walking ppid breadth first. The roots, pid 0 and pid 1 are never included,
 * so a root of 1 cannot pull in every orphan on the machine.
 */
export function descendantRows(rows: readonly AgentProcessRow[], roots: readonly number[]): AgentProcessRow[] {
    const childrenByParent = new Map<number, AgentProcessRow[]>();
    for (const row of rows) {
        const siblings = childrenByParent.get(row.ppid);
        if (siblings) {
            siblings.push(row);
        } else {
            childrenByParent.set(row.ppid, [row]);
        }
    }
    const seen = new Set<number>([...roots, 0, 1]);
    const queue = roots.filter(pid => pid > 1);
    const result: AgentProcessRow[] = [];
    while (queue.length > 0 && result.length < MAX_DESCENDANTS) {
        const parent = queue.shift()!;
        for (const child of childrenByParent.get(parent) ?? []) {
            if (!seen.has(child.pid)) {
                seen.add(child.pid);
                result.push(child);
                queue.push(child.pid);
            }
        }
    }
    return result;
}

/** Captures the descendants of `rootPid` from a process table. A root that is pid 0, pid 1 or this process yields none. */
export function buildAgentDescendantSnapshot(rows: readonly AgentProcessRow[], rootPid: number): AgentDescendantSnapshot {
    if (rootPid <= 1 || rootPid === process.pid) {
        return { rootPid, rootPgid: undefined, members: [], rows };
    }
    return {
        rootPid,
        rootPgid: rows.find(row => row.pid === rootPid)?.pgid,
        members: descendantRows(rows, [rootPid]),
        rows,
    };
}

/**
 * The part of `snapshot` still running in `rows`: each member whose pid and start time both still match (a reused
 * pid is another process), plus every process now under a survivor, which catches children forked after the snapshot.
 */
export function survivingAgentDescendants(snapshot: AgentDescendantSnapshot, rows: readonly AgentProcessRow[]): AgentDescendantSnapshot {
    const byPid = new Map<number, AgentProcessRow>(rows.map(row => [row.pid, row]));
    const survivors: AgentProcessRow[] = [];
    for (const member of snapshot.members) {
        const current = byPid.get(member.pid);
        if (current !== undefined && current.startedAt === member.startedAt) {
            survivors.push(current);
        }
    }
    const seen = new Set<number>();
    const members: AgentProcessRow[] = [];
    for (const entry of [...survivors, ...descendantRows(rows, survivors.map(survivor => survivor.pid))]) {
        if (!seen.has(entry.pid)) {
            seen.add(entry.pid);
            members.push(entry);
        }
    }
    return { rootPid: snapshot.rootPid, rootPgid: snapshot.rootPgid, members, rows };
}

/**
 * The signal targets for the descendants outside the agent's own group, which the agent group signal never reaches.
 * A foreign group is signalled as a group (`-pgid`) only when its leader is a member and every process in it is a
 * member, so no unrelated process is reached through it. Otherwise each member is signalled by pid. Members of the
 * agent's group are left to the group signal. The backend's own group, the backend and pids 0 and 1 are never targets.
 * Without the backend's group in the table, no group is signalled at all.
 */
export function descendantSignalTargets(snapshot: AgentDescendantSnapshot, ownPid: number = process.pid): number[] {
    const memberPids = new Set(snapshot.members.map(member => member.pid));
    const ownGroup = snapshot.rows.find(row => row.pid === ownPid)?.pgid;
    const membersByGroup = new Map<number, AgentProcessRow[]>();
    for (const member of snapshot.members) {
        if (member.pid === ownPid || member.pid <= 1 || member.pgid <= 1 || member.pgid === snapshot.rootPgid || member.pgid === ownGroup) {
            continue;
        }
        const group = membersByGroup.get(member.pgid);
        if (group) {
            group.push(member);
        } else {
            membersByGroup.set(member.pgid, [member]);
        }
    }
    const targets = new Set<number>();
    for (const [pgid, groupMembers] of membersByGroup) {
        const groupIsOnlyMembers = snapshot.rows.every(row => row.pgid !== pgid || memberPids.has(row.pid));
        if (ownGroup !== undefined && memberPids.has(pgid) && groupIsOnlyMembers) {
            targets.add(-pgid);
        } else {
            for (const member of groupMembers) {
                targets.add(member.pid);
            }
        }
    }
    return [...targets];
}

/** Lists every process with `ps`; `undefined` on Windows or when `ps` fails, so the caller signals the agent alone as before. */
export function readProcessTable(): AgentProcessRow[] | undefined {
    if (process.platform === 'win32') {
        return undefined;
    }
    try {
        const result = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,lstart='], {
            encoding: 'utf8', timeout: PROCESS_TABLE_TIMEOUT_MS, maxBuffer: PROCESS_TABLE_MAX_BUFFER,
            env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'],
        });
        if (result.status !== 0 || !result.stdout) {
            return undefined;
        }
        return parseProcessTable(result.stdout);
    } catch {
        return undefined;
    }
}

/** Captures the live descendants of `rootPid` before the first signal; `undefined` when the process table cannot be read. */
export function takeAgentDescendantSnapshot(rootPid: number): AgentDescendantSnapshot | undefined {
    const rows = readProcessTable();
    return rows ? buildAgentDescendantSnapshot(rows, rootPid) : undefined;
}

/** Re-reads the table for the SIGKILL escalation: the survivors and the children that appeared since the snapshot. */
export function refreshAgentDescendantSnapshot(snapshot: AgentDescendantSnapshot): AgentDescendantSnapshot | undefined {
    const rows = readProcessTable();
    return rows ? survivingAgentDescendants(snapshot, rows) : undefined;
}

/**
 * Delivers `signal` to the snapshot's descendant targets as the agent `identity` (the EPERM relay is the same one the
 * agent group uses). Failures are logged: the agent group outcome decides whether the stop itself failed.
 */
export function signalAgentDescendants(snapshot: AgentDescendantSnapshot, signal: NodeJS.Signals, identity: AgentProcessIdentity | undefined): void {
    for (const target of descendantSignalTargets(snapshot)) {
        const outcome: AgentProcessSignalOutcome = signalAgentProcess(target, signal, identity);
        if (outcome === 'failed') {
            console.warn(`[qaap-agent-process] could not deliver ${signal} to descendant ${target}: it may still be running`);
        }
    }
}
