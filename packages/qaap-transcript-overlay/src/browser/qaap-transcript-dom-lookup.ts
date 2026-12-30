// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Lookups for code that runs on every streamed token. `querySelector(':scope > .x')` visits every descendant when
 * nothing matches, so on a long answer (17,000 nodes at 100 KB) each call costs as much as a small layout.
 */

/** Same result as `root.querySelectorAll(':scope > .className')`, reading only the children of `root`. */
export function qaapDirectChildrenByClass(root: Element, className: string): HTMLElement[] {
    const found: HTMLElement[] = [];
    for (let child = root.firstElementChild; child; child = child.nextElementSibling) {
        if (child.classList.contains(className)) {
            found.push(child as HTMLElement);
        }
    }
    return found;
}

/** Same result as `root.querySelector(':scope > .className')`, reading only the children of `root`. */
export function qaapDirectChildByClass(root: Element, className: string): HTMLElement | undefined {
    for (let child = root.firstElementChild; child; child = child.nextElementSibling) {
        if (child.classList.contains(className)) {
            return child as HTMLElement;
        }
    }
    return undefined;
}

/**
 * Same result as `root.querySelectorAll('.className')`. The browser keeps the answer of a class collection until the
 * DOM below `root` changes, so the repeated lookups of one refresh walk the subtree once instead of every time.
 */
export function qaapDescendantsByClass(root: Element, className: string): HTMLElement[] {
    return Array.from(root.getElementsByClassName(className)) as HTMLElement[];
}
