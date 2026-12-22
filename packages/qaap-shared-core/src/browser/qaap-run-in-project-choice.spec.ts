// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapRunInProjectChoice, QaapRunInProjectChoiceStorage } from './qaap-run-in-project-choice';

class MemoryStorage implements QaapRunInProjectChoiceStorage {
    readonly items = new Map<string, string>();
    getItem(key: string): string | null {
        return this.items.get(key) ?? null;
    }
    setItem(key: string, value: string): void {
        this.items.set(key, value);
    }
    removeItem(key: string): void {
        this.items.delete(key);
    }
}

const MAC_ID = 'dev_mac-0001';
const PC_ID = 'dev_pc-00002';

describe('QaapRunInProjectChoice', () => {

    let storage: MemoryStorage;
    let choice: QaapRunInProjectChoice;

    beforeEach(() => {
        storage = new MemoryStorage();
        choice = new QaapRunInProjectChoice(() => storage);
    });

    it('has no choice until one is written', () => {
        expect(choice.read('project-a')).to.equal(undefined);
    });

    it('keeps the computer per project, so a reopened app still runs the project on the same Mac', () => {
        choice.write('project-a', MAC_ID);
        choice.write('project-b', PC_ID);
        const reopened = new QaapRunInProjectChoice(() => storage);
        expect(reopened.read('project-a')).to.deep.equal({ deviceId: MAC_ID });
        expect(reopened.read('project-b')).to.deep.equal({ deviceId: PC_ID });
    });

    it('keeps an explicit Cloud as a choice of its own, distinct from no choice', () => {
        choice.write('project-a', undefined);
        expect(choice.read('project-a')).to.deep.equal({ deviceId: undefined });
    });

    it('forgets one project only', () => {
        choice.write('project-a', MAC_ID);
        choice.write('project-b', PC_ID);
        choice.forget('project-a');
        expect(choice.read('project-a')).to.equal(undefined);
        expect(choice.read('project-b')).to.deep.equal({ deviceId: PC_ID });
    });

    it('does not trust a stored value that is not a device id, nor corrupt JSON', () => {
        storage.setItem('qaap.handoff.runInByProject', JSON.stringify({ 'project-a': 'not a valid id!!' }));
        expect(choice.read('project-a')).to.equal(undefined);
        storage.setItem('qaap.handoff.runInByProject', '{not json');
        expect(choice.read('project-a')).to.equal(undefined);
        storage.setItem('qaap.handoff.runInByProject', JSON.stringify(['array']));
        expect(choice.read('project-a')).to.equal(undefined);
    });

    it('does not save a value that is not a device id: nothing is stored for the project', () => {
        choice.write('project-a', 'bad value');
        expect(choice.read('project-a')).to.equal(undefined);
        expect(storage.items.size).to.equal(0);
    });

    it('does not throw when storage is blocked: the choice is simply not kept', () => {
        const blocked = new QaapRunInProjectChoice(() => {
            throw new Error('SecurityError: storage is disabled');
        });
        expect(() => blocked.write('project-a', MAC_ID)).to.not.throw();
        expect(blocked.read('project-a')).to.equal(undefined);
        expect(() => blocked.forget('project-a')).to.not.throw();
    });
});
