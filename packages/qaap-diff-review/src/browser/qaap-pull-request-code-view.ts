// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type {
    QaapGithubDiffLine,
    QaapGithubPullRequestDiffFile,
    QaapGithubPullRequestFilesResponse,
    QaapGithubPullRequestSummary,
} from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { getFileIconClass } from '@theia/qaap-shared-core/lib/common/qaap-file-icon-utils';

/** Files open by themselves until this many lines are on screen; the rest wait for a click. */
const AUTO_EXPANDED_LINES = 400;
/** Rows drawn of one file before "Show N more lines". */
const LINES_PER_STEP = 500;

export type QaapPullRequestFilesLoader = (pullRequest: QaapGithubPullRequestSummary) => Promise<QaapGithubPullRequestFilesResponse>;

function span(className: string, text?: string): HTMLElement {
    const element = document.createElement('span');
    element.className = className;
    if (text !== undefined) {
        element.textContent = text;
    }
    return element;
}

/**
 * The Code tab: every changed file with its whole diff. One element that lives as long as the detail, so opening a file or a
 * refresh of the pull request never moves what is being read.
 */
export class QaapPullRequestCodeView {

    readonly element = document.createElement('div');

    protected key = '';
    protected version = '';
    protected response: QaapGithubPullRequestFilesResponse | undefined;
    protected error: string | undefined;
    protected readonly expanded = new Set<string>();
    protected pullRequest: QaapGithubPullRequestSummary | undefined;

    constructor(protected readonly load: QaapPullRequestFilesLoader) {
        this.element.className = 'qaap-pr-code';
    }

    /** Shows the changes of `pullRequest`; they are read again only when it changed. */
    show(pullRequest: QaapGithubPullRequestSummary): void {
        const key = `${pullRequest.owner}/${pullRequest.repo}#${pullRequest.number}`;
        if (key !== this.key) {
            this.key = key;
            this.version = '';
            this.response = undefined;
            this.expanded.clear();
        }
        this.pullRequest = pullRequest;
        const version = [pullRequest.updatedAt, pullRequest.commits, pullRequest.adds, pullRequest.dels].join();
        if (version === this.version) {
            return;
        }
        this.version = version;
        void this.reload();
    }

    protected async reload(): Promise<void> {
        const { key, version, pullRequest } = this;
        if (!pullRequest) {
            return;
        }
        this.error = undefined;
        if (!this.response) {
            this.render();
        }
        let response: QaapGithubPullRequestFilesResponse | undefined;
        let failure: string | undefined;
        try {
            response = await this.load(pullRequest);
        } catch (error) {
            failure = error instanceof Error && error.message ? error.message : String(error);
        }
        if (key !== this.key || version !== this.version) {
            return;
        }
        if (!response) {
            // Asked again the next time it is shown; changes already on screen stay.
            this.version = '';
            if (!this.response) {
                this.error = failure;
                this.render();
            }
            return;
        }
        if (JSON.stringify(response) === JSON.stringify(this.response)) {
            return;
        }
        const first = !this.response;
        this.response = response;
        if (first) {
            let lines = 0;
            for (const file of response.files) {
                lines += file.lines.length;
                if (lines > AUTO_EXPANDED_LINES && this.expanded.size > 0) {
                    break;
                }
                this.expanded.add(file.path);
            }
        }
        this.render();
    }

    protected render(): void {
        if (this.error) {
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'qaap-pr-text-button';
            retry.textContent = nls.localizeByDefault('Retry');
            retry.addEventListener('click', () => void this.reload());
            const message = span('qaap-pr-muted qaap-pr-code-message', this.error);
            this.element.replaceChildren(message, retry);
            return;
        }
        if (!this.response) {
            const skeleton = document.createElement('div');
            skeleton.className = 'qaap-pr-code-skeleton';
            skeleton.setAttribute('aria-busy', 'true');
            skeleton.setAttribute('aria-label', nls.localize('qaap/pullRequests/codeLoading', 'Loading the changes…'));
            for (let index = 0; index < 4; index++) {
                skeleton.append(span('q-skeleton'));
            }
            this.element.replaceChildren(skeleton);
            return;
        }
        const { files, truncated } = this.response;
        if (files.length === 0) {
            this.element.replaceChildren(span('qaap-pr-muted qaap-pr-code-message', nls.localize('qaap/pullRequests/noChanges', 'No changed files.')));
            return;
        }
        const parts: HTMLElement[] = [this.createToolbar(files), ...files.map(file => this.createFile(file))];
        if (truncated) {
            parts.push(this.createGithubLink(nls.localize('qaap/pullRequests/moreFiles', 'There are more files. See all of them on GitHub')));
        }
        this.element.replaceChildren(...parts);
    }

    protected createToolbar(files: readonly QaapGithubPullRequestDiffFile[]): HTMLElement {
        const bar = document.createElement('div');
        bar.className = 'qaap-pr-code-toolbar';
        const summary = span('qaap-pr-diffstat');
        summary.append(
            span('', files.length === 1
                ? nls.localize('qaap/pullRequests/fileCountOne', '1 file')
                : nls.localize('qaap/pullRequests/fileCount', '{0} files', String(files.length))),
            span('qaap-pr-adds', `+${files.reduce((sum, file) => sum + file.adds, 0)}`),
            span('qaap-pr-dels', `−${files.reduce((sum, file) => sum + file.dels, 0)}`),
        );
        const allOpen = files.every(file => this.expanded.has(file.path));
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'qaap-pr-text-button';
        toggle.textContent = allOpen ? nls.localizeByDefault('Collapse All') : nls.localizeByDefault('Expand All');
        toggle.addEventListener('click', () => {
            this.expanded.clear();
            if (!allOpen) {
                files.forEach(file => this.expanded.add(file.path));
            }
            this.render();
        });
        bar.append(summary, toggle);
        return bar;
    }

    protected createFile(file: QaapGithubPullRequestDiffFile): HTMLElement {
        const section = document.createElement('section');
        section.className = `qaap-pr-file theia-mod-${file.status}`;
        const header = document.createElement('button');
        header.type = 'button';
        header.className = 'qaap-pr-file-header';
        const chevron = span('codicon');
        const slash = file.path.lastIndexOf('/') + 1;
        const path = span('qaap-pr-file-path');
        path.title = file.previousPath ? `${file.previousPath} → ${file.path}` : file.path;
        // The folder gives way first in a narrow panel; the file's own name stays readable.
        path.append(span('qaap-pr-file-folder', file.path.slice(0, slash)), span('qaap-pr-file-name', file.path.slice(slash)));
        header.append(chevron, span(`codicon ${getFileIconClass(file.path)} qaap-pr-file-icon`), path);
        header.querySelectorAll('.codicon').forEach(icon => icon.setAttribute('aria-hidden', 'true'));
        const status = this.describeStatus(file);
        if (status) {
            header.append(span('qaap-pr-file-status', status));
        }
        const stats = span('qaap-pr-diffstat');
        if (file.adds > 0) {
            stats.append(span('qaap-pr-adds', `+${file.adds}`));
        }
        if (file.dels > 0) {
            stats.append(span('qaap-pr-dels', `−${file.dels}`));
        }
        header.append(stats);
        section.append(header);
        const sync = (): void => {
            const open = this.expanded.has(file.path);
            chevron.className = `codicon ${open ? 'codicon-chevron-down' : 'codicon-chevron-right'}`;
            header.setAttribute('aria-expanded', String(open));
            if (open && section.childElementCount === 1) {
                section.append(this.createDiff(file));
            } else if (!open) {
                section.replaceChildren(header);
            }
        };
        header.addEventListener('click', () => {
            if (!this.expanded.delete(file.path)) {
                this.expanded.add(file.path);
            }
            sync();
        });
        sync();
        return section;
    }

    protected describeStatus(file: QaapGithubPullRequestDiffFile): string | undefined {
        switch (file.status) {
            case 'added': return nls.localize('qaap/pullRequests/fileAdded', 'New');
            case 'removed': return nls.localize('qaap/pullRequests/fileRemoved', 'Deleted');
            case 'renamed': return nls.localize('qaap/pullRequests/fileRenamed', 'Renamed');
            default: return undefined;
        }
    }

    protected createDiff(file: QaapGithubPullRequestDiffFile): HTMLElement {
        const body = document.createElement('div');
        body.className = 'qaap-pr-file-body';
        if (file.lines.length === 0) {
            const renamedOnly = file.status === 'renamed' && file.adds + file.dels === 0;
            body.append(renamedOnly
                ? span('qaap-pr-muted qaap-pr-code-message', nls.localize('qaap/pullRequests/renamedFrom', 'Renamed from {0}, with no other change.', file.previousPath ?? ''))
                : this.createGithubLink(nls.localize('qaap/pullRequests/noDiff', 'Binary or too large to show here. See it on GitHub')));
            return body;
        }
        const scroller = document.createElement('div');
        scroller.className = 'qaap-pr-diff';
        const rows = document.createElement('div');
        rows.className = 'qaap-pr-diff-rows';
        scroller.append(rows);
        body.append(scroller);
        // The first header only separates when it says where the lines are.
        const start = file.lines[0].t === 'hunk' && !file.lines[0].s ? 1 : 0;
        let drawn = start;
        const drawMore = (): void => {
            const next = file.lines.slice(drawn, drawn + LINES_PER_STEP);
            rows.append(...next.map(line => this.createLine(line)));
            drawn += next.length;
        };
        drawMore();
        if (drawn < file.lines.length) {
            const more = document.createElement('button');
            more.type = 'button';
            more.className = 'qaap-pr-text-button qaap-pr-diff-more';
            const label = (): void => {
                more.textContent = nls.localize('qaap/pullRequests/moreLines', 'Show {0} more lines', String(Math.min(LINES_PER_STEP, file.lines.length - drawn)));
            };
            label();
            more.addEventListener('click', () => {
                drawMore();
                if (drawn < file.lines.length) {
                    label();
                } else {
                    more.remove();
                }
            });
            body.append(more);
        }
        if (file.truncated) {
            body.append(this.createGithubLink(nls.localize('qaap/pullRequests/moreLinesOnGithub', 'This file is longer. See the rest on GitHub')));
        }
        return body;
    }

    protected createLine(line: QaapGithubDiffLine): HTMLElement {
        const row = document.createElement('div');
        row.className = `qaap-pr-diff-line theia-mod-${line.t}`;
        if (line.t === 'hunk') {
            row.append(span('qaap-pr-diff-gutter', '⋯'), span('qaap-pr-diff-code', line.s));
            return row;
        }
        const gutter = span('qaap-pr-diff-gutter');
        gutter.append(span('qaap-pr-diff-old', line.o === undefined ? '' : String(line.o)), span('qaap-pr-diff-new', line.n === undefined ? '' : String(line.n)));
        const code = document.createElement('code');
        code.className = 'qaap-pr-diff-code';
        code.textContent = line.s;
        row.append(gutter, span('qaap-pr-diff-sign', line.t === 'add' ? '+' : line.t === 'del' ? '−' : ' '), code);
        return row;
    }

    protected createGithubLink(text: string): HTMLElement {
        const link = document.createElement('a');
        link.className = 'qaap-pr-code-message';
        link.href = `${this.pullRequest?.htmlUrl ?? ''}/files`;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = text;
        return link;
    }
}
