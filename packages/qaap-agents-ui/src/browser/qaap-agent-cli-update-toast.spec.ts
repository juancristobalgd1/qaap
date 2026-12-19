// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';
import * as sinon from 'sinon';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { showAgentCliUpdateToast } from './qaap-agent-cli-update-toast';

describe('CLI update notice dismissal', () => {
    let disableJSDOM: (() => void) | undefined;
    before(() => { disableJSDOM = enableJSDOM(); });
    after(() => { disableJSDOM?.(); });
    afterEach(() => sinon.restore());

    it('schedules a passive collapse and pauses it while the user interacts or an update runs', () => {
        const schedule = sinon.stub(window, 'setTimeout').returns(1 as unknown as ReturnType<typeof window.setTimeout>);
        const clear = sinon.stub(window, 'clearTimeout');
        const dismissed = sinon.spy();
        const toast = showAgentCliUpdateToast({ id: 'codex', label: 'Codex', bin: 'codex', latestVersion: '1.0.0', updateAvailable: true, updateSupported: true }, {
            onCancel: () => undefined, onUpdate: () => undefined, onDismiss: dismissed
        });
        try {
            expect(schedule.calledWith(sinon.match.func, 8000)).to.equal(true);
            toast.root.dispatchEvent(new window.Event('pointerenter'));
            expect(clear.calledWith(1)).to.equal(true);
            const count = schedule.callCount;
            toast.setUpdating(true);
            toast.root.dispatchEvent(new window.Event('pointerleave'));
            expect(schedule.callCount).to.equal(count);
            expect(dismissed.called).to.equal(false);
        } finally {
            toast.dispose();
        }
    });

    it('folds into a chip on the idle timeout without calling dismiss or Later', () => {
        const schedule = sinon.stub(window, 'setTimeout').returns(1 as unknown as ReturnType<typeof window.setTimeout>);
        const dismissed = sinon.spy();
        const later = sinon.spy();
        const toast = showAgentCliUpdateToast({ id: 'codex', label: 'Codex', bin: 'codex', latestVersion: '1.0.0', updateAvailable: true, updateSupported: true }, {
            onCancel: later, onUpdate: () => undefined, onDismiss: dismissed,
        });
        try {
            expect(toast.root.classList.contains('qaap-mod-collapsed')).to.equal(false);
            // Fire the idle timer that the toast scheduled.
            const idleCallback = schedule.firstCall.args[0] as () => void;
            idleCallback();
            expect(toast.root.classList.contains('qaap-mod-collapsed')).to.equal(true);
            expect(dismissed.called).to.equal(false);
            expect(later.called).to.equal(false);
            expect(toast.root.querySelector('.qaap-agent-cli-update-toast-chip')?.getAttribute('aria-expanded')).to.equal('false');
        } finally {
            toast.dispose();
        }
    });

    it('expands the collapsed chip on click and restarts the idle timer', () => {
        const schedule = sinon.stub(window, 'setTimeout').returns(1 as unknown as ReturnType<typeof window.setTimeout>);
        const dismissed = sinon.spy();
        const toast = showAgentCliUpdateToast({ id: 'codex', label: 'Codex', bin: 'codex', latestVersion: '1.0.0', updateAvailable: true, updateSupported: true }, {
            onCancel: () => undefined, onUpdate: () => undefined, onDismiss: dismissed,
        });
        try {
            (schedule.firstCall.args[0] as () => void)();
            const chip = toast.root.querySelector<HTMLButtonElement>('.qaap-agent-cli-update-toast-chip');
            expect(chip).to.not.equal(null);
            const countBefore = schedule.callCount;
            chip!.click();
            expect(toast.root.classList.contains('qaap-mod-collapsed')).to.equal(false);
            expect(chip!.getAttribute('aria-expanded')).to.equal('true');
            expect(schedule.callCount).to.be.greaterThan(countBefore);
            expect(schedule.lastCall.args[1]).to.equal(8000);
            expect(dismissed.called).to.equal(false);
        } finally {
            toast.dispose();
        }
    });

    it('dismisses explicitly from the chip X (the only snoozing path in the chip)', () => {
        const schedule = sinon.stub(window, 'setTimeout').returns(1 as unknown as ReturnType<typeof window.setTimeout>);
        const dismissed = sinon.spy();
        const later = sinon.spy();
        const toast = showAgentCliUpdateToast({ id: 'codex', label: 'Codex', bin: 'codex', latestVersion: '1.0.0', updateAvailable: true, updateSupported: true }, {
            onCancel: later, onUpdate: () => undefined, onDismiss: dismissed,
        });
        try {
            (schedule.firstCall.args[0] as () => void)();
            toast.root.querySelector<HTMLButtonElement>('.qaap-agent-cli-update-toast-chip-close')?.click();
            expect(dismissed.calledOnce).to.equal(true);
            expect(later.called).to.equal(false);
        } finally {
            toast.dispose();
        }
    });

    it('mounts a single notice even when called again, and groups pending updates in the title', () => {
        const info = { id: 'codex', label: 'Codex', bin: 'codex', latestVersion: '1.0.0', updateAvailable: true, updateSupported: true };
        const handlers = { onCancel: () => undefined, onUpdate: () => undefined, onDismiss: () => undefined };
        const first = showAgentCliUpdateToast(info, handlers);
        const second = showAgentCliUpdateToast(info, handlers, { pendingCount: 3 });
        try {
            expect(document.querySelectorAll('.qaap-agent-cli-update-toast')).to.have.length(1);
            expect(second.root.querySelector('.qaap-agent-cli-update-toast-title')?.textContent).to.equal('3 CLI updates available');
        } finally {
            first.dispose();
            second.dispose();
        }
    });

    it('labels the non-destructive action Later and keeps it separate from Update', () => {
        const toast = showAgentCliUpdateToast({ id: 'codex', label: 'Codex', bin: 'codex', latestVersion: '1.0.0', updateAvailable: true, updateSupported: true }, {
            onCancel: () => undefined, onUpdate: () => undefined, onDismiss: () => undefined,
        });
        try {
            const labels = Array.from(toast.root.querySelectorAll<HTMLButtonElement>('.qaap-agent-cli-update-toast-action')).map(button => button.textContent);
            expect(labels).to.deep.equal(['Later', 'Update']);
        } finally {
            toast.dispose();
        }
    });

    it('dispatches the Update button to the update handler', () => {
        const onUpdate = sinon.spy();
        const toast = showAgentCliUpdateToast({ id: 'codex', label: 'Codex', bin: 'codex', latestVersion: '1.0.0', updateAvailable: true, updateSupported: true }, {
            onCancel: () => undefined, onUpdate, onDismiss: () => undefined,
        });
        try {
            toast.root.querySelector<HTMLButtonElement>('.qaap-agent-cli-update-toast-action.qaap-mod-primary')?.click();
            expect(onUpdate.calledOnce).to.equal(true);
        } finally {
            toast.dispose();
        }
    });

    it('declares mobile compact overrides after base close/subtitle rules and moves desktop Settings toast to bottom-right', () => {
        const css = fs.readFileSync(
            path.join(__dirname, '..', '..', 'src', 'browser', 'style', 'qaap-agent-cli-update-toast.css'),
            'utf8',
        );
        const baseCloseIdx = css.indexOf('.qaap-agent-cli-update-toast-close {');
        const baseSubtitleIdx = css.indexOf('.qaap-agent-cli-update-toast-subtitle {');
        const mobileMediaIdx = css.indexOf('@media (max-width: 767px)');
        expect(baseCloseIdx).to.be.greaterThan(-1);
        expect(baseSubtitleIdx).to.be.greaterThan(-1);
        expect(mobileMediaIdx).to.be.greaterThan(baseCloseIdx);
        expect(mobileMediaIdx).to.be.greaterThan(baseSubtitleIdx);
        expect(css).to.include('body.theia-mobile-mod-has-work-hub-preferences .qaap-agent-cli-update-toast');
    });
});
