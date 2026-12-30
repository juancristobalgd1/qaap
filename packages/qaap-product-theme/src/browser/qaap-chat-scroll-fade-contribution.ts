// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { FrontendApplication } from '@theia/core/lib/browser/frontend-application';
import {
    CHAT_SCROLL_FADE_SCROLLER_SELECTOR,
    installChatScrollFade,
} from './qaap-chat-scroll-fade';

/**
 * Toggles top/bottom scroll-fade overlays on AI chat and mobile transcript scroll hosts.
 */
@injectable()
export class QaapChatScrollFadeContribution implements FrontendApplicationContribution {

    protected readonly toDispose = new DisposableCollection();
    protected readonly patched = new WeakSet<HTMLElement>();
    protected fadePatches = new DisposableCollection();
    protected observer: MutationObserver | undefined;

    onStart(_app: FrontendApplication): void {
        if (typeof document === 'undefined') {
            return;
        }
        this.fadePatches = new DisposableCollection();
        this.patchExisting(document.body);
        const ignoredContainerSelector = '.theia-mobile-agent-transcript-content, .monaco-editor, .xterm';
        this.observer = new MutationObserver(mutations => {
            const ignoredTargets = new Map<Node, boolean>();
            for (const mutation of mutations) {
                const target = mutation.target;
                let ignored = ignoredTargets.get(target);
                if (ignored === undefined) {
                    ignored = target instanceof Element
                        && (target.classList.contains('qaap-code-line')
                            || target.closest(ignoredContainerSelector) !== null);
                    ignoredTargets.set(target, ignored);
                }
                if (ignored) {
                    continue;
                }
                for (const node of mutation.addedNodes) {
                    if (node instanceof HTMLElement && !node.classList.contains('qaap-code-line')) {
                        this.patchExisting(node);
                    }
                }
                if (mutation.type === 'attributes' && target instanceof HTMLElement && !target.classList.contains('qaap-code-line')) {
                    this.patchAttributeTarget(target);
                }
            }
        });
        this.observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
        this.toDispose.push(Disposable.create(() => {
            this.observer?.disconnect();
            this.observer = undefined;
            this.fadePatches.dispose();
        }));
    }

    /**
     * Attribute changes (class/hidden toggles) fire constantly across the whole DOM.
     * Only the scroll-host selectors that depend on the element's OWN classes need a
     * `matches()` check; the single parent-dependent selector
     * (`.theia-mobile-projects.theia-mod-sticky-composer > .theia-mobile-projects-scroll`)
     * additionally needs a subtree scan when the target is a `.theia-mobile-projects`.
     * Skipping the querySelectorAll for unrelated class toggles avoids a per-frame
     * subtree sweep on every highlight/selection/active-state change in the app.
     */
    protected patchAttributeTarget(target: HTMLElement): void {
        if (target.matches(CHAT_SCROLL_FADE_SCROLLER_SELECTOR)) {
            this.patchElement(target);
        }
        if (target.classList.contains('theia-mobile-projects')) {
            target.querySelectorAll<HTMLElement>(CHAT_SCROLL_FADE_SCROLLER_SELECTOR).forEach(el => this.patchElement(el));
        }
    }

    onStop(_app: FrontendApplication): void {
        this.toDispose.dispose();
    }

    protected patchExisting(root: ParentNode): void {
        if (root instanceof HTMLElement && root.matches(CHAT_SCROLL_FADE_SCROLLER_SELECTOR)) {
            this.patchElement(root);
        }
        root.querySelectorAll<HTMLElement>(CHAT_SCROLL_FADE_SCROLLER_SELECTOR).forEach(el => this.patchElement(el));
    }

    protected patchElement(element: HTMLElement): void {
        if (this.patched.has(element) || !element.isConnected) {
            return;
        }
        this.patched.add(element);
        this.fadePatches.push(installChatScrollFade(element));
    }
}
