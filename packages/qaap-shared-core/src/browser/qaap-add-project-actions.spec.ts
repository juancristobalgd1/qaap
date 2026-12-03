// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapAddProjectAction, QaapAddProjectActionRegistry } from './qaap-add-project-actions';

describe('QaapAddProjectActionRegistry', () => {

    const action = (id: string, order?: number): QaapAddProjectAction => ({
        id,
        label: id,
        iconClass: 'codicon-remote',
        order,
        run: () => undefined
    });

    it('is empty until something registers (the browser app registers nothing)', () => {
        expect(new QaapAddProjectActionRegistry().getActions()).to.deep.equal([]);
    });

    it('orders by `order`, keeping registration order for ties', () => {
        const registry = new QaapAddProjectActionRegistry();
        registry.register(action('late', 10));
        registry.register(action('first'));
        registry.register(action('second'));
        expect(registry.getActions().map(entry => entry.id)).to.deep.equal(['first', 'second', 'late']);
    });

    it('fires onDidChange on register and dispose, and a replaced action survives the old disposable', () => {
        const registry = new QaapAddProjectActionRegistry();
        let changes = 0;
        registry.onDidChange(() => changes++);
        const first = registry.register(action('a'));
        const replacement = action('a');
        const second = registry.register(replacement);
        expect(changes).to.equal(2);
        first.dispose();
        expect(registry.getActions()).to.deep.equal([replacement]);
        expect(changes).to.equal(2);
        second.dispose();
        expect(registry.getActions()).to.deep.equal([]);
        expect(changes).to.equal(3);
    });
});
