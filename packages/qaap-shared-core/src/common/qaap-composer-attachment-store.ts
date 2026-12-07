// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Where files dropped or picked into the composer are stored: a Qaap-owned folder at the project root, never the
 * project's own tree. Each attachment gets its own sub-folder (so two `screenshot.png` never collide and no user file
 * is ever overwritten), and the folder carries a `.gitignore` of `*`, so git ignores it entirely: attachments never
 * show up as changes, in commits or in the task PR. It stays inside the project so every harness can read it under its
 * normal sandbox and the tenant ownership rules.
 */
export const QAAP_COMPOSER_ATTACHMENTS_DIR = '.qaap-attachments';

/** Content of the folder's own `.gitignore`: ignore everything, including the `.gitignore` itself. */
export const QAAP_COMPOSER_ATTACHMENTS_GITIGNORE = '# Qaap composer attachments: not part of the project.\n*\n';

const UNSAFE_FILE_NAME_CHARS = /[\u0000-\u001f<>:"/\\|?*]+/g;

/** A plain file name for an attachment: no path segments, no control or reserved characters. */
export function sanitizeComposerAttachmentFileName(name: string): string {
    const base = name.split(/[/\\]/).pop() ?? '';
    const cleaned = base.replace(UNSAFE_FILE_NAME_CHARS, '-').replace(/^\.+/, '').trim().slice(0, 120);
    return cleaned || 'attachment';
}

/** Path of one attachment relative to the project root: `.qaap-attachments/<id>/<name>`. */
export function composerAttachmentRelativePath(id: string, name: string): string {
    const safeId = id.replace(/[^\w-]/g, '').slice(0, 32) || 'attachment';
    return `${QAAP_COMPOSER_ATTACHMENTS_DIR}/${safeId}/${sanitizeComposerAttachmentFileName(name)}`;
}
