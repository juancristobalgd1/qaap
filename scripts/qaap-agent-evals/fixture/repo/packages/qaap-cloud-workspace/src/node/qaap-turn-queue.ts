// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

export class TurnQueue {

    protected readonly turns: string[] = [];

    enqueue(turnId: string): void {
        if (!this.turns.includes(turnId)) {
            this.turns.push(turnId);
        }
    }

    next(): string | undefined {
        return this.turns.shift();
    }

    get size(): number {
        return this.turns.length;
    }
}
