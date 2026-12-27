// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { attachComposerPlugin, type StickyComposerContextEntry } from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { MobileProjectsStickyComposerColumnUi, type MobileProjectsStickyComposerColumnHost } from './mobile-projects-sticky-composer-column-ui';

type ColumnOptions = Parameters<MobileProjectsStickyComposerColumnUi['buildStickyComposerColumn']>[0];

/**
 * While a turn runs, the composer input panel carries the working class that drives the border beam.
 * The beam itself is painted by the transcript stylesheet; this spec guards both halves.
 */
describe('sticky composer working effect', () => {
    let disableJSDOM: () => void;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
    });

    afterEach(() => {
        document.body.replaceChildren();
        disableJSDOM();
    });

    function buildColumn(working: boolean, beamIdle = false, context: StickyComposerContextEntry[] = []): HTMLElement {
        const host = {
            stickyComposerAgentsUi: {
                isAgentDisconnected: () => false,
                resolveModelLabel: () => '',
                resolveStickyComposerAgentModel: () => undefined,
                warmModelLabels: () => undefined,
            },
        } as unknown as MobileProjectsStickyComposerColumnHost;
        const options = {
            project: { id: 'p', uri: 'file:///p' },
            getContext: () => context,
            clearContext: () => undefined,
            removeContextItem: () => undefined,
            formatContextChip: () => ({ label: '', title: '' }),
            getDraft: () => '',
            setDraft: () => undefined,
            onAttach: () => undefined,
            onOpenAgentSheet: () => undefined,
            resolveAgentLabel: () => 'Claude',
            resolveAgentId: () => 'claude',
            canSubmit: true,
            isAgentWorking: () => working,
            isAgentBeamIdle: () => beamIdle,
        } as unknown as ColumnOptions;
        return new MobileProjectsStickyComposerColumnUi(host).buildStickyComposerColumn(options);
    }

    it('marks the input panel with the working class while a turn runs', () => {
        const column = buildColumn(true);
        const panel = column.querySelector('.theia-mobile-projects-sticky-composer-input-panel');
        expect(panel?.classList.contains('theia-mod-agent-working')).to.equal(true);
        expect(panel?.classList.contains('theia-mod-agent-working-idle')).to.equal(false);
    });

    it('switches to the idle beam class when the beam is idle during a turn', () => {
        const panel = buildColumn(true, true).querySelector('.theia-mobile-projects-sticky-composer-input-panel');
        expect(panel?.classList.contains('theia-mod-agent-working')).to.equal(false);
        expect(panel?.classList.contains('theia-mod-agent-working-idle')).to.equal(true);
    });

    it('gives Stop back as soon as the last plugin is deleted from the text', () => {
        const context: StickyComposerContextEntry[] = [];
        attachComposerPlugin(context, { id: 'demo@mkt', name: 'Demo' });
        const column = buildColumn(true, false, context);
        const send = column.querySelector<HTMLButtonElement>('.theia-mobile-projects-sticky-composer-send')!;
        expect(send.classList.contains('theia-mod-stop')).to.equal(false);
        const input = column.querySelector('textarea')!;
        input.value = '';
        input.dispatchEvent(new window.InputEvent('input', { inputType: 'deleteContentBackward', bubbles: true }));
        expect(context).to.have.length(0);
        expect(send.classList.contains('theia-mod-stop')).to.equal(true);
    });

    it('carries no working class when no turn runs', () => {
        const panel = buildColumn(false).querySelector('.theia-mobile-projects-sticky-composer-input-panel');
        expect(panel?.classList.contains('theia-mod-agent-working')).to.equal(false);
    });

    it('has its beam stylesheet rules in the transcript styles', () => {
        const css = fs.readFileSync(
            path.join(__dirname, '..', '..', '..', 'qaap-transcript', 'src', 'browser', 'style', 'mobile-workbench-transcript.css'),
            'utf8',
        );
        expect(css).to.match(/\.theia-mobile-projects-sticky-composer-input-panel\.theia-mod-agent-working\s+\.qaap-border-beam-bloom/);
        expect(css).to.match(/\.theia-mobile-projects-sticky-composer-card\.theia-mod-has-context:has\(\.theia-mobile-projects-sticky-composer-input-panel\.theia-mod-agent-working\)\s+\.qaap-card-beam-bloom/);
    });

    it('animates the beam with compositor properties only and keeps the animations off the composer host', () => {
        const css = fs.readFileSync(
            path.join(__dirname, '..', '..', '..', 'qaap-transcript', 'src', 'browser', 'style', 'mobile-workbench-transcript.css'),
            'utf8',
        );
        // An animated custom property repaints the beam on every frame (and an inherited one restyled the whole composer).
        const keyframes = [...css.matchAll(/@keyframes (qaap-border-beam-[\w-]+) \{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)];
        expect(keyframes.map(match => match[1]).sort()).to.deep.equal([
            'qaap-border-beam-counter-spin', 'qaap-border-beam-fade-in', 'qaap-border-beam-hue', 'qaap-border-beam-spin',
        ]);
        // Transform animations must be stepped: unstepped, each one asks for a main-thread frame on every display frame.
        const spins = [...css.matchAll(/animation: qaap-border-beam-(?:counter-)?spin ([^;]+);/g)].map(match => match[1]);
        expect(spins).to.deep.equal(['3.51s steps(117) infinite', '3.51s steps(117) infinite']);
        const hues = [...css.matchAll(/qaap-border-beam-hue (\d[^;,]*)[;,]/g)].map(match => match[1]);
        expect(hues).to.deep.equal(['12s steps(200) infinite']);
        const animated = keyframes.flatMap(match => [...match[2].matchAll(/^\s*([\w-]+):/gm)].map(declaration => declaration[1]));
        expect([...new Set(animated)].sort()).to.deep.equal(['filter', 'opacity', 'transform']);
        expect(css).to.not.match(/@property --qaap-border-beam/);
        const hostRule = css.match(/^\.theia-mobile-projects-sticky-composer-input-panel\.theia-mod-agent-working,[^{]*\{[^}]*\}/m);
        expect(hostRule, 'host rule').to.not.equal(null);
        expect(hostRule![0]).to.include('--qaap-beam-strength');
        expect(hostRule![0]).to.not.include('animation');
    });

    it('builds one set of beam layers on the input panel and one on the card', () => {
        const column = buildColumn(true);
        const panel = column.querySelector('.theia-mobile-projects-sticky-composer-input-panel')!;
        const card = column.querySelector('.theia-mobile-projects-sticky-composer-card')!;
        expect(panel.querySelectorAll(':scope > .qaap-border-beam-layer')).to.have.length(3);
        expect(card.querySelectorAll(':scope > .qaap-card-beam')).to.have.length(3);
    });

    // E2E 3 of "Move to <device>" (20 Dec): after the move the web composer is read-only (submit blocked), and the blocked
    // Send read "Stopping…" for good although nobody pressed Stop.
    it('reads "Stopping…" only for an unacknowledged Stop, not for a Send blocked because the conversation moved away', () => {
        let stopPending = false;
        let refreshSend: (() => void) | undefined;
        const host = {
            stickyComposerAgentsUi: {
                isAgentDisconnected: () => false,
                resolveModelLabel: () => '',
                resolveStickyComposerAgentModel: () => undefined,
                warmModelLabels: () => undefined,
            },
        } as unknown as MobileProjectsStickyComposerColumnHost;
        const column = new MobileProjectsStickyComposerColumnUi(host).buildStickyComposerColumn({
            project: { id: 'p', uri: 'file:///p' },
            getContext: () => [],
            clearContext: () => undefined,
            removeContextItem: () => undefined,
            formatContextChip: () => ({ label: '', title: '' }),
            getDraft: () => '',
            setDraft: () => undefined,
            onAttach: () => undefined,
            onOpenAgentSheet: () => undefined,
            resolveAgentLabel: () => 'Claude',
            resolveAgentId: () => 'claude',
            canSubmit: true,
            isAgentWorking: () => false,
            isSubmitBlocked: () => true,
            isStopPending: () => stopPending,
            onSendControlMounted: (refresh: () => void) => { refreshSend = refresh; },
        } as unknown as ColumnOptions);
        const sendBtn = column.querySelector<HTMLButtonElement>('.theia-mobile-projects-sticky-composer-send')!;
        refreshSend?.();
        expect(sendBtn.disabled).to.equal(true);
        expect(sendBtn.classList.contains('theia-mod-stopping')).to.equal(false);
        expect(sendBtn.getAttribute('aria-label')).to.not.equal('Stopping…');
        stopPending = true;
        refreshSend?.();
        expect(sendBtn.classList.contains('theia-mod-stopping')).to.equal(true);
        expect(sendBtn.getAttribute('aria-label')).to.equal('Stopping…');
    });

    it('shows the 1-tap Steer button only while working with a non-empty draft and dispatches onSubmitInterrupt', () => {
        const queued: string[] = [];
        const steered: string[] = [];
        let draft = '';
        let working = true;
        let refreshSend: (() => void) | undefined;
        const host = {
            stickyComposerAgentsUi: {
                isAgentDisconnected: () => false,
                resolveModelLabel: () => '',
                resolveStickyComposerAgentModel: () => undefined,
                warmModelLabels: () => undefined,
            },
        } as unknown as MobileProjectsStickyComposerColumnHost;
        const column = new MobileProjectsStickyComposerColumnUi(host).buildStickyComposerColumn({
            project: { id: 'p', uri: 'file:///p' },
            getContext: () => [],
            clearContext: () => undefined,
            removeContextItem: () => undefined,
            formatContextChip: () => ({ label: '', title: '' }),
            getDraft: () => draft,
            setDraft: (value: string) => { draft = value; },
            onAttach: () => undefined,
            onOpenAgentSheet: () => undefined,
            resolveAgentLabel: () => 'Claude',
            resolveAgentId: () => 'claude',
            canSubmit: true,
            isAgentWorking: () => working,
            onSubmit: (value: string) => { queued.push(value); },
            onSubmitInterrupt: (value: string) => { steered.push(value); },
            onSendControlMounted: (refresh: () => void) => { refreshSend = refresh; },
        } as unknown as ColumnOptions);
        const input = column.querySelector<HTMLTextAreaElement>('textarea')!;
        const steerBtn = column.querySelector<HTMLButtonElement>('.theia-mobile-projects-sticky-composer-steer')!;
        const sendBtn = column.querySelector<HTMLButtonElement>('.theia-mobile-projects-sticky-composer-send')!;

        // Empty while working: Steer is hidden.
        expect(steerBtn.hidden).to.equal(true);

        // Typing while working reveals Steer next to Queue.
        input.value = 'focus on the auth module instead';
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
        expect(steerBtn.hidden).to.equal(false);
        expect(sendBtn.title).to.include('Queue');

        // Clicking Steer interrupts and redirects immediately.
        steerBtn.click();
        expect(steered).to.deep.equal(['focus on the auth module instead']);
        expect(queued).to.deep.equal([]);
        expect(steerBtn.hidden).to.equal(true);

        // When idle, typing never shows Steer.
        working = false;
        input.value = 'normal message';
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
        refreshSend?.();
        expect(steerBtn.hidden).to.equal(true);
    });

    it('explains disabled Send and offers Install / Choose another model when the selected harness is not installed', () => {
        const connected: string[] = [];
        let openedPicker = 0;
        const host = {
            stickyComposerAgentsUi: {
                isAgentNotInstalled: () => true,
                isAgentDisconnected: () => true,
                resolveModelLabel: () => 'Big Pickle',
                resolveStickyComposerAgentModel: () => undefined,
                warmModelLabels: () => undefined,
            },
        } as unknown as MobileProjectsStickyComposerColumnHost;
        const column = new MobileProjectsStickyComposerColumnUi(host).buildStickyComposerColumn({
            project: { id: 'p', uri: 'file:///p', name: 'demo' },
            getContext: () => [],
            clearContext: () => undefined,
            removeContextItem: () => undefined,
            formatContextChip: () => ({ label: '', title: '' }),
            getDraft: () => '',
            setDraft: () => undefined,
            onAttach: () => undefined,
            onOpenAgentSheet: () => { openedPicker++; },
            onConnectAgent: (agentId: string) => { connected.push(agentId); },
            resolveAgentLabel: () => 'OpenCode',
            resolveAgentId: () => 'opencode',
            canSubmit: true,
            sendLabel: 'Send',
            onSubmit: () => undefined,
        } as unknown as ColumnOptions);

        const sendBtn = column.querySelector<HTMLButtonElement>('.theia-mobile-projects-sticky-composer-send')!;
        expect(sendBtn.disabled).to.equal(true);
        expect(sendBtn.title).to.equal('Install OpenCode or choose another model to send');
        expect(sendBtn.getAttribute('aria-label')).to.equal('Send');
        expect(sendBtn.getAttribute('aria-description')).to.equal('Install OpenCode or choose another model to send');

        const hint = column.querySelector<HTMLElement>('.qaap-composer-harness-hint')!;
        expect(hint.textContent).to.include('OpenCode is not installed.');
        const buttons = Array.from(hint.querySelectorAll<HTMLButtonElement>('.qaap-composer-harness-hint-action'));
        expect(buttons.map(button => button.textContent)).to.deep.equal(['Install OpenCode', 'Choose another model']);
        buttons[0].click();
        buttons[1].click();
        expect(connected).to.deep.equal(['opencode']);
        expect(openedPicker).to.equal(1);
    });

    it('offers Sign in and Choose another model when the selected harness is disconnected', () => {
        const connected: string[] = [];
        const host = {
            stickyComposerAgentsUi: {
                isAgentNotInstalled: () => false,
                isAgentDisconnected: () => true,
                resolveModelLabel: () => 'Opus',
                resolveStickyComposerAgentModel: () => undefined,
                warmModelLabels: () => undefined,
            },
        } as unknown as MobileProjectsStickyComposerColumnHost;
        const column = new MobileProjectsStickyComposerColumnUi(host).buildStickyComposerColumn({
            project: { id: 'p', uri: 'file:///p', name: 'demo' },
            getContext: () => [],
            clearContext: () => undefined,
            removeContextItem: () => undefined,
            formatContextChip: () => ({ label: '', title: '' }),
            getDraft: () => '',
            setDraft: () => undefined,
            onAttach: () => undefined,
            onOpenAgentSheet: () => undefined,
            onConnectAgent: (agentId: string) => { connected.push(agentId); },
            resolveAgentLabel: () => 'Claude Code',
            resolveAgentId: () => 'claude',
            canSubmit: true,
            sendLabel: 'Send',
            onSubmit: () => undefined,
        } as unknown as ColumnOptions);

        const sendBtn = column.querySelector<HTMLButtonElement>('.theia-mobile-projects-sticky-composer-send')!;
        expect(sendBtn.disabled).to.equal(true);
        expect(sendBtn.title).to.equal('Sign in to Claude Code or choose another model to send');

        const hint = column.querySelector<HTMLElement>('.qaap-composer-harness-hint')!;
        expect(hint.textContent).to.include('Claude Code is not connected.');
        const buttons = Array.from(hint.querySelectorAll<HTMLButtonElement>('.qaap-composer-harness-hint-action'));
        expect(buttons.map(button => button.textContent)).to.deep.equal(['Sign in', 'Choose another model']);
        buttons[0].click();
        expect(connected).to.deep.equal(['claude']);
    });
});
