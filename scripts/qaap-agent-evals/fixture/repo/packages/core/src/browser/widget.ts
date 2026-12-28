// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

export abstract class BaseWidget {

    readonly node: HTMLElement;

    constructor(doc: Document) {
        this.node = doc.createElement('div');
    }

    abstract update(): void;
}
