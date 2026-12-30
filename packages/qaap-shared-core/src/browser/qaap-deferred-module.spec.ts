// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapDeferredModule } from './qaap-deferred-module';

/** An import the test can resolve or reject on demand, counting how many times it was started. */
function controlledLoad<T>(): { load: () => Promise<T>, starts: () => number, resolve: (value: T) => void, reject: (reason: unknown) => void } {
    let starts = 0;
    let resolveLoad: (value: T) => void = () => undefined;
    let rejectLoad: (reason: unknown) => void = () => undefined;
    return {
        load: () => {
            starts += 1;
            return new Promise<T>((resolve, reject) => {
                resolveLoad = resolve;
                rejectLoad = reject;
            });
        },
        starts: () => starts,
        resolve: value => resolveLoad(value),
        reject: reason => rejectLoad(reason),
    };
}

describe('QaapDeferredModule', () => {

    it('normal open: loads once and serves the same module afterwards without a new import', async () => {
        const control = controlledLoad<{ name: string }>();
        const deferred = new QaapDeferredModule(control.load);
        expect(deferred.peek()).to.equal(undefined);

        const first = deferred.get();
        control.resolve({ name: 'page' });
        const module = await first;

        expect(module.name).to.equal('page');
        expect(deferred.peek()).to.equal(module);
        expect(control.starts()).to.equal(1);
        expect(await deferred.get()).to.equal(module);
        expect(control.starts()).to.equal(1);
    });

    it('concurrent opens (double click): every caller shares one in-flight import', async () => {
        const control = controlledLoad<{ name: string }>();
        const deferred = new QaapDeferredModule(control.load);

        const callers = [deferred.get(), deferred.get(), deferred.get()];
        control.resolve({ name: 'page' });
        const modules = await Promise.all(callers);

        expect(control.starts()).to.equal(1);
        expect(modules[0]).to.equal(modules[1]);
        expect(modules[1]).to.equal(modules[2]);
    });

    it('failed load is not cached: the next call starts a new import and can succeed', async () => {
        const control = controlledLoad<{ name: string }>();
        const deferred = new QaapDeferredModule(control.load);

        const failing = deferred.get();
        control.reject(new TypeError('Failed to fetch dynamically imported module'));
        let caught: unknown;
        try {
            await failing;
        } catch (error) {
            caught = error;
        }
        expect(caught).to.be.instanceOf(TypeError);
        expect(deferred.peek()).to.equal(undefined);

        const retry = deferred.get();
        expect(control.starts()).to.equal(2);
        control.resolve({ name: 'page' });
        expect((await retry).name).to.equal('page');
        expect(deferred.peek()?.name).to.equal('page');
    });

    it('a retry while the first import still runs does not start a second one', async () => {
        const control = controlledLoad<{ name: string }>();
        const deferred = new QaapDeferredModule(control.load);
        const first = deferred.get();
        const second = deferred.get();
        expect(control.starts()).to.equal(1);
        control.resolve({ name: 'page' });
        expect(await first).to.equal(await second);
    });

    it('after a failure, the retry becomes the shared promise for later callers', async () => {
        const control = controlledLoad<{ name: string }>();
        const deferred = new QaapDeferredModule(control.load);
        const failing = deferred.get();
        control.reject(new Error('offline'));
        await failing.catch(() => undefined);

        const retry = deferred.get();
        expect(deferred.get()).to.equal(retry);
        expect(control.starts()).to.equal(2);
        control.resolve({ name: 'page' });
        await retry;
    });
});
