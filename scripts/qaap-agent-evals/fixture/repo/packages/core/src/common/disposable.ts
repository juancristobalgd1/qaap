// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

export interface Disposable {
    dispose(): void;
}

export class DisposableCollection implements Disposable {

    protected readonly items: Disposable[] = [];

    push(item: Disposable): void {
        this.items.push(item);
    }

    dispose(): void {
        while (this.items.length > 0) {
            this.items.pop()!.dispose();
        }
    }
}
