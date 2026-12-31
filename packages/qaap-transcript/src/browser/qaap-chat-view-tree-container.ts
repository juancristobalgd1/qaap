// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createTreeContainer, TreeProps } from '@theia/core/lib/browser';
import { interfaces } from '@theia/core/shared/inversify';
import { ChatFindHighlighter } from '@theia/ai-chat-ui/lib/browser/chat-find/chat-find-highlighter';
import { ChatFindWidget } from '@theia/ai-chat-ui/lib/browser/chat-find/chat-find-widget';
import { QaapChatViewTreeWidget } from './qaap-chat-view-tree-widget';

const QAAP_CHAT_VIEW_TREE_PROPS = {
    multiSelect: false,
    search: false,
} as TreeProps;

export function createQaapChatViewTreeWidget(parent: interfaces.Container): QaapChatViewTreeWidget {
    const child = createTreeContainer(parent, {
        props: QAAP_CHAT_VIEW_TREE_PROPS,
        widget: QaapChatViewTreeWidget,
    });
    child.bind(ChatFindWidget).toSelf().inSingletonScope();
    child.bind(ChatFindHighlighter).toSelf().inSingletonScope();
    return child.get(QaapChatViewTreeWidget);
}
