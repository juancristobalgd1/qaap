// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Task families (`doc/qaap-move-to-device-handoff.md`): a conversation that fanned out parallel child tasks travels with all
 * of them. A family is the root conversation plus every conversation whose `parentConversationId` chain leads to it. Side
 * chats use `sideChatParentId` and are therefore never members.
 */
export interface QaapFamilyNode {
    readonly id: string;
    readonly parentConversationId?: string;
    readonly createdAt?: number;
}

/** Longest parent chain followed (a cycle or a runaway chain stops here). */
const MAX_FAMILY_DEPTH = 32;
/** Largest family that moves as one. A bigger one is refused, never cut down to a subset. */
export const QAAP_HANDOFF_MAX_FAMILY_SIZE = 24;
/** Safety bound of the walk itself (a runaway tree); {@link QAAP_HANDOFF_MAX_FAMILY_SIZE} is what a move accepts. */
const FAMILY_WALK_LIMIT = 500;

/** True when a family is too big to move as one (it is refused as a whole, so nothing moves as a silent subset). */
export function isQaapFamilyTooLarge(ids: readonly string[]): boolean {
    return ids.length > QAAP_HANDOFF_MAX_FAMILY_SIZE;
}

/** The root of the family `id` belongs to: follows `parentConversationId` while the parent exists. */
export function qaapFamilyRootId(get: (id: string) => QaapFamilyNode | undefined, id: string): string {
    let current = id;
    const seen = new Set<string>([id]);
    for (let depth = 0; depth < MAX_FAMILY_DEPTH; depth++) {
        const parent = get(current)?.parentConversationId;
        if (!parent || seen.has(parent) || !get(parent)) {
            return current;
        }
        seen.add(parent);
        current = parent;
    }
    return current;
}

/** The ids of the family of `id`: the root first, then its descendants breadth first (oldest first within a level). */
export function collectQaapFamilyIds(all: Iterable<QaapFamilyNode>, id: string): string[] {
    const nodes = new Map<string, QaapFamilyNode>();
    const children = new Map<string, QaapFamilyNode[]>();
    for (const node of all) {
        nodes.set(node.id, node);
        if (node.parentConversationId) {
            const siblings = children.get(node.parentConversationId);
            if (siblings) {
                siblings.push(node);
            } else {
                children.set(node.parentConversationId, [node]);
            }
        }
    }
    const root = qaapFamilyRootId(known => nodes.get(known), id);
    const ids = [root];
    const seen = new Set<string>(ids);
    for (let index = 0; index < ids.length && ids.length <= FAMILY_WALK_LIMIT; index++) {
        const next = [...(children.get(ids[index]) ?? [])].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
        for (const child of next) {
            if (!seen.has(child.id)) {
                seen.add(child.id);
                ids.push(child.id);
            }
        }
    }
    return ids;
}
