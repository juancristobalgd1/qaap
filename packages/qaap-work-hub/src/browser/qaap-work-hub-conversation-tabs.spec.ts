// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapConversationTabsModel, qaapConversationTabKey } from './qaap-work-hub-conversation-tabs';

describe('QaapConversationTabsModel (Work Hub header tabs)', () => {
    const keys = (model: QaapConversationTabsModel): string[] => model.tabs.map(qaapConversationTabKey);

    it('starts with one New chat tab on the idle composer', () => {
        const model = new QaapConversationTabsModel();
        expect(model.syncActive(undefined)).to.equal(true);
        expect(keys(model)).to.deep.equal(['new']);
        expect(model.active).to.equal('new');
        expect(model.syncActive(undefined)).to.equal(false);
    });

    it('turns the New chat tab into its conversation on the first send', () => {
        const model = new QaapConversationTabsModel();
        model.syncActive(undefined);
        model.syncActive('c1');
        expect(keys(model)).to.deep.equal(['conversation:c1']);
        expect(model.active).to.equal('conversation:c1');
    });

    it('opens another conversation in a new tab next to the active one, and refocuses an open one', () => {
        const model = new QaapConversationTabsModel();
        model.syncActive('c1');
        model.syncActive('c2');
        model.syncActive('c1');
        model.syncActive('c3');
        expect(keys(model)).to.deep.equal(['conversation:c1', 'conversation:c3', 'conversation:c2']);
        expect(model.active).to.equal('conversation:c3');
    });

    it('keeps a single New chat tab: "+" while one exists focuses it', () => {
        const model = new QaapConversationTabsModel();
        model.syncActive('c1');
        model.syncActive(undefined);
        model.syncActive('c1');
        model.syncActive(undefined);
        expect(keys(model)).to.deep.equal(['conversation:c1', 'new']);
        expect(model.active).to.equal('new');
    });

    it('closing the active tab shows its right neighbour, else the left one, else nothing', () => {
        const model = new QaapConversationTabsModel();
        model.syncActive('c1');
        model.syncActive('c2');
        model.syncActive('c3');
        model.syncActive('c2');
        expect(model.close('conversation:c2')).to.deep.equal({ next: { kind: 'conversation', id: 'c3' }, wasActive: true });
        expect(model.close('conversation:c3')).to.deep.equal({ next: { kind: 'conversation', id: 'c1' }, wasActive: true });
        expect(model.close('conversation:c1')).to.deep.equal({ next: undefined, wasActive: true });
        expect(model.tabs).to.deep.equal([]);
    });

    it('closing a background tab leaves the active one alone', () => {
        const model = new QaapConversationTabsModel();
        model.syncActive('c1');
        model.syncActive('c2');
        expect(model.close('conversation:c1')).to.deep.equal({ wasActive: false });
        expect(model.active).to.equal('conversation:c2');
    });

    it('drops the tab of a deleted conversation', () => {
        const model = new QaapConversationTabsModel();
        model.syncActive('c1');
        model.syncActive('c2');
        expect(model.prune(id => id !== 'c2')).to.equal(true);
        expect(keys(model)).to.deep.equal(['conversation:c1']);
        expect(model.active).to.equal('conversation:c1');
    });

    it('caps the strip by dropping the leftmost tabs that are not active', () => {
        const model = new QaapConversationTabsModel(3);
        for (const id of ['c1', 'c2', 'c3', 'c4']) {
            model.syncActive(id);
        }
        expect(keys(model)).to.deep.equal(['conversation:c2', 'conversation:c3', 'conversation:c4']);
        expect(model.active).to.equal('conversation:c4');
    });

    it('restores a stored strip, dropping malformed and duplicate tabs', () => {
        const model = new QaapConversationTabsModel();
        model.restore({
            tabs: [{ kind: 'conversation', id: 'c1' }, { kind: 'conversation', id: 'c1' }, { kind: 'conversation' }, { kind: 'new' }, 'junk'],
            active: 'new',
        });
        expect(keys(model)).to.deep.equal(['conversation:c1', 'new']);
        expect(model.active).to.equal('new');
        const fresh = new QaapConversationTabsModel();
        fresh.restore({ tabs: [{ kind: 'conversation', id: 'c9' }], active: 'conversation:gone' });
        expect(fresh.active).to.equal(undefined);
        fresh.restore('not an object');
        expect(keys(fresh)).to.deep.equal(['conversation:c9']);
    });
});
