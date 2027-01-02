// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// xterm and the widget base classes touch the DOM while loading; give them one only for the import.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { Emitter } from '@theia/core/lib/common/event';
import {
    QaapTerminalWidget,
    silenceDisposedXtermViewport,
    type TerminalWithXtermCore,
    type XtermViewportFrameTarget,
} from './qaap-terminal-widget';
import { QAAP_PREVIEW_TERMINAL_KIND } from './qaap-preview-terminal-lifecycle';
import { hasQaapUnrenderedOutput } from './qaap-terminal-unrendered-output';

disableImportJSDOM();

/** The widget members the specs drive, plus the xterm writes the fake recorded. */
interface QaapTerminalWidgetHarness {
    write(data: string): void;
    readonly qaapUnrenderedOutput: string;
    readonly onOutputEmitter: Emitter<string>;
    readonly written: string[];
}

/** A widget with only the state `write` touches, without constructing xterm or the DI graph. */
function widgetState(kind: string, opened: boolean = false): QaapTerminalWidgetHarness {
    const state = Object.create(QaapTerminalWidget.prototype) as object;
    const written: string[] = [];
    Object.assign(state, {
        termOpened: opened,
        initialData: '',
        terminalKind: kind,
        term: { write: (data: string) => written.push(data) },
        _currentTerminalOutput: [],
        onOutputEmitter: new Emitter<string>(),
        written,
    });
    return state as QaapTerminalWidgetHarness;
}

describe('QaapTerminalWidget', () => {

    it('reports the output of a hidden preview terminal before its widget is opened', () => {
        const widget = widgetState(QAAP_PREVIEW_TERMINAL_KIND);
        const outputs: string[] = [];
        widget.onOutputEmitter.event(data => outputs.push(data));

        widget.write('sh: vite: command not found\r\n');

        expect(outputs).to.deep.equal(['sh: vite: command not found\r\n']);
        expect(widget.qaapUnrenderedOutput).to.equal('sh: vite: command not found\r\n');
        expect(hasQaapUnrenderedOutput(widget)).to.equal(true);
        // Still kept for upstream to replay into xterm when the widget opens.
        expect(widget.written).to.deep.equal([]);
    });

    it('leaves other hidden terminals with the upstream behaviour', () => {
        const widget = widgetState('user');
        const outputs: string[] = [];
        widget.onOutputEmitter.event(data => outputs.push(data));

        widget.write('hello');

        expect(outputs).to.deep.equal([]);
        expect(widget.qaapUnrenderedOutput).to.equal('hello');
    });

    it('does not report an opened terminal twice: xterm parsing reports it upstream', () => {
        const widget = widgetState(QAAP_PREVIEW_TERMINAL_KIND, true);
        const outputs: string[] = [];
        widget.onOutputEmitter.event(data => outputs.push(data));

        widget.write('ready');

        expect(outputs).to.deep.equal([]);
        expect(widget.written).to.deep.equal(['ready']);
        expect(widget.qaapUnrenderedOutput).to.equal('');
    });
});

/**
 * An xterm viewport as the frames see it: its constructor requests a frame that calls `syncScrollArea`,
 * which requests a second frame calling `_innerRefresh`, which reads the renderer (gone once disposed).
 */
interface FakeXterm {
    readonly term: TerminalWithXtermCore;
    readonly viewport: XtermViewportFrameTarget;
    readonly frames: (() => void)[];
    readonly errors: unknown[];
    readonly refreshes: number;
    dispose(): void;
}

function xtermWithViewport(): FakeXterm {
    const frames: (() => void)[] = [];
    const errors: unknown[] = [];
    let renderer: { dimensions: number } | undefined = { dimensions: 1 };
    let refreshes = 0;
    const viewport: XtermViewportFrameTarget = {
        syncScrollArea: () => {
            frames.push(() => viewport._innerRefresh());
        },
        _innerRefresh: () => {
            refreshes++;
            if (!renderer) {
                throw new TypeError('Cannot read properties of undefined (reading \'dimensions\')');
            }
        },
        _smoothScroll: () => undefined,
    };
    frames.push(() => viewport.syncScrollArea());
    const core: { _isDisposed: boolean; viewport: XtermViewportFrameTarget } = { _isDisposed: false, viewport };
    return {
        term: { term: { _core: core } },
        viewport,
        frames,
        errors,
        get refreshes(): number {
            return refreshes;
        },
        dispose(): void {
            renderer = undefined;
            core._isDisposed = true;
        },
    };
}

/** Runs the requested frames one after another, as the browser does, and records what they throw. */
function runFrames(frames: (() => void)[], errors: unknown[]): void {
    while (frames.length > 0) {
        const frame = frames.shift()!;
        try {
            frame();
        } catch (error) {
            errors.push(error);
        }
    }
}

describe('silenceDisposedXtermViewport', () => {

    it('a terminal disposed before its first frame runs does not throw from the frame it requested', () => {
        const xterm = xtermWithViewport();
        // Disposed between creation and the first frame: the widget silences the viewport on dispose.
        xterm.dispose();
        silenceDisposedXtermViewport(xterm.term);

        runFrames(xterm.frames, xterm.errors);

        expect(xterm.errors).to.deep.equal([]);
    });

    it('a terminal disposed before its first frame throws from the second frame without the silence', () => {
        const xterm = xtermWithViewport();
        xterm.dispose();

        runFrames(xterm.frames, xterm.errors);

        expect(xterm.errors).to.have.length(1);
        expect(String(xterm.errors[0])).to.contain('dimensions');
    });

    it('a live terminal is not silenced and keeps refreshing', () => {
        const xterm = xtermWithViewport();
        const original = xterm.viewport._innerRefresh;

        silenceDisposedXtermViewport(xterm.term);
        runFrames(xterm.frames, xterm.errors);

        expect(xterm.errors).to.deep.equal([]);
        expect(xterm.refreshes).to.equal(1);
        expect(xterm.viewport._innerRefresh).to.equal(original);
    });
});
