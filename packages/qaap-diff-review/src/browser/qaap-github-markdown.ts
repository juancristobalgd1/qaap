// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { withoutFileNameLinks } from '@theia/qaap-shared-core/lib/common/qaap-markdown-file-names';
import * as DOMPurify from '@theia/core/shared/dompurify';
import * as markdownit from '@theia/core/shared/markdown-it';

/** GitHub text mixes markdown and HTML (`<details>`, badges in `<sub>`), and a single line break is a line break. */
const markdown = withoutFileNameLinks(markdownit({ html: true, linkify: true, breaks: true }));

type Purifier = Pick<typeof DOMPurify, 'sanitize' | 'isSupported'>;

let purifier: Purifier | undefined;
let purifierWindow: unknown;

function currentPurifier(): Purifier {
    if (!purifier || purifierWindow !== window) {
        purifierWindow = window;
        purifier = DOMPurify.isSupported ? DOMPurify : (DOMPurify as unknown as (scope: Window) => Purifier)(window);
    }
    return purifier;
}

/** Writes text someone wrote on GitHub into `host`: only its content, never its styles, forms or ids. */
export function renderGithubMarkdown(host: HTMLElement, text: string): void {
    host.innerHTML = currentPurifier().sanitize(markdown.render(text), {
        FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'iframe', 'object', 'embed', 'svg', 'math', 'audio', 'video'],
        FORBID_ATTR: ['style', 'class', 'id', 'name'],
    });
    for (const link of Array.from(host.querySelectorAll('a'))) {
        // A plain link would replace the whole app.
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
    }
    for (const item of Array.from(host.querySelectorAll('li'))) {
        const first = item.firstChild?.nodeName === 'P' ? item.firstChild.firstChild : item.firstChild;
        const task = first?.nodeName === '#text' ? /^\[([ xX])\] /.exec(first.nodeValue ?? '') : undefined;
        if (first && task) {
            const box = document.createElement('span');
            box.className = `codicon ${task[1] === ' ' ? 'codicon-circle-large-outline' : 'codicon-pass-filled'} qaap-pr-task-box`;
            first.nodeValue = first.nodeValue!.slice(task[0].length);
            first.parentNode!.insertBefore(box, first);
            item.classList.add('qaap-pr-task');
        }
    }
}
