// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import URI from '@theia/core/lib/common/uri';
import { DisposableCollection, Emitter, Event } from '@theia/core/lib/common';
import { MonacoEditorProvider } from '@theia/monaco/lib/browser/monaco-editor-provider';

export interface TranscriptPreviewMonacoEditorOptions {
    focus?: boolean;
    initialText?: string;
    readOnly?: boolean;
}

export interface TranscriptPreviewMonacoEditor {
    getText(): string;
    focus(): void;
    layout(): void;
    save(): Promise<void>;
    dispose(): void;
    readonly readOnly: boolean;
    readonly onDidChangeContent: Event<void>;
    /**
     * Search inside the file (the inline editor has no find widget of its own): highlights every match of `query`
     * (plain text, case-insensitive) and returns how many there are. An empty query clears the highlights.
     */
    search?(query: string): number;
    /** Selects and scrolls to match `index` of the last {@link search}, marking it as the current one. */
    revealMatch?(index: number): void;
    /**
     * Fires with the new match count when the file text changed under an active search (an edit, or the shared model
     * reloading): matches are recomputed and repainted without moving the cursor, current one clamped.
     */
    readonly onDidChangeSearchMatches?: Event<number>;
}

/**
 * Embeds the same Monaco stack as the workbench editor ({@link MonacoEditorProvider.createSimpleInline})
 * against the real workspace file URI so language, TextMate grammar, and model sync match the IDE.
 */
export async function createTranscriptPreviewMonacoEditor(
    host: HTMLElement,
    resourcePath: string,
    editorProvider: MonacoEditorProvider,
    options?: TranscriptPreviewMonacoEditorOptions,
): Promise<TranscriptPreviewMonacoEditor> {
    const uri = new URI(resourcePath);
    const readOnly = options?.readOnly ?? false;
    const disposables = new DisposableCollection();
    const onDidChangeContentEmitter = new Emitter<void>();
    disposables.push(onDidChangeContentEmitter);

    const editor = await editorProvider.createSimpleInline(uri, host, {
        readOnly,
        automaticLayout: true,
        scrollBeyondLastLine: false,
        scrollBeyondLastColumn: 0,
        lineNumbers: 'on',
        folding: true,
        minimap: { enabled: false },
        wordWrap: 'off',
        renderLineHighlight: readOnly ? 'none' : 'all',
        glyphMargin: false,
        overviewRulerLanes: readOnly ? 0 : 2,
        scrollbar: {
            vertical: 'auto',
            horizontal: 'auto',
            verticalScrollbarSize: 10,
            horizontalScrollbarSize: 10,
        },
    });
    disposables.push(editor);

    const model = editor.document.textEditorModel;
    // The model is shared with any IDE editor open on the same file: never overwrite its unsaved edits with the
    // text read from disk (that also marked the shared document dirty for no reason).
    if (options?.initialText !== undefined && !editor.document.dirty && model.getValue() !== options.initialText) {
        model.setValue(options.initialText);
    }

    if (!readOnly) {
        disposables.push(editor.onDocumentContentChanged(() => {
            onDidChangeContentEmitter.fire(undefined);
        }));
    }

    const layoutToHost = (): void => {
        const width = host.clientWidth;
        const height = host.clientHeight;
        if (width > 0 && height > 0) {
            editor.setSize({ width, height });
        }
    };
    // `createSimpleInline` builds an inline editor that grows with its text: `SimpleMonacoEditor.refresh()`
    // (on every content, model or configuration change) lays it out at `getContentHeight()`. In the Files
    // view the editor fills a fixed pane and scrolls, so that re-sized it to the whole file (8640px for
    // ~480 lines) after the first layout: nothing left to scroll while the pane clipped the rest. Keep its
    // refreshes on the pane size instead.
    (editor as unknown as { autoresize(): void }).autoresize = layoutToHost;

    // In-file search: Monaco's own find highlight classes, so matches look like the IDE's.
    let matches: ReturnType<typeof model.findMatches> = [];
    let matchDecorations: string[] = [];
    let searchQuery = '';
    let currentMatch = -1;
    const onDidChangeSearchMatchesEmitter = new Emitter<number>();
    disposables.push(onDidChangeSearchMatchesEmitter);
    const findAll = (query: string): ReturnType<typeof model.findMatches> =>
        query ? model.findMatches(query, false, false, false, null, false, 5000) : [];
    // Ranges move with every edit: refresh the matches of an active search so highlights and counts stay true.
    disposables.push(model.onDidChangeContent(() => {
        if (!searchQuery) {
            return;
        }
        matches = findAll(searchQuery);
        currentMatch = Math.min(currentMatch, matches.length - 1);
        paintMatches(currentMatch);
        onDidChangeSearchMatchesEmitter.fire(matches.length);
    }));
    const paintMatches = (current: number): void => {
        matchDecorations = editor.getControl().deltaDecorations(matchDecorations, matches.map((match, index) => ({
            range: match.range,
            options: { description: 'qaap-files-preview-find', className: index === current ? 'currentFindMatch' : 'findMatch', stickiness: 1 },
        })));
    };

    if (options?.focus) {
        editor.focus();
    }
    window.requestAnimationFrame(layoutToHost);

    return {
        readOnly,
        getText: () => model.getValue(),
        focus: () => editor.focus(),
        layout: layoutToHost,
        save: () => editor.document.save(),
        dispose: () => disposables.dispose(),
        onDidChangeContent: onDidChangeContentEmitter.event,
        onDidChangeSearchMatches: onDidChangeSearchMatchesEmitter.event,
        search: query => {
            searchQuery = query;
            matches = findAll(query);
            currentMatch = -1;
            paintMatches(-1);
            return matches.length;
        },
        revealMatch: index => {
            const match = matches[index];
            if (!match) {
                return;
            }
            currentMatch = index;
            paintMatches(index);
            const control = editor.getControl();
            control.setSelection(match.range);
            control.revealRangeInCenterIfOutsideViewport(match.range);
        },
    };
}
