// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Where focus lands when the Work Hub chat view is activated: the composer input when the panel has one,
 * otherwise the widget root (`tabindex=-1`). Header controls such as the sessions history button are never
 * the target: activation is not a user request to focus them, and a programmatic focus shows their ring.
 */
export function resolveWorkHubChatFocusTarget(panelNode: ParentNode | undefined, rootNode: HTMLElement): HTMLElement {
    return panelNode?.querySelector<HTMLElement>('textarea:not(:disabled)') ?? rootNode;
}
