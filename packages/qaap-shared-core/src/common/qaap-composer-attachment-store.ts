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
const MAX_FILE_NAME_LENGTH = 120;
const MAX_EXTENSION_LENGTH = 16;

/**
 * A plain file name for an attachment: no path segments, no control or reserved characters, at most 120 characters.
 * A long name is shortened before its extension, so `.png` & co. survive (image detection and MIME use it).
 */
export function sanitizeComposerAttachmentFileName(name: string): string {
    const base = name.split(/[/\\]/).pop() ?? '';
    const cleaned = base.replace(UNSAFE_FILE_NAME_CHARS, '-').replace(/^\.+/, '').trim();
    if (!cleaned) {
        return 'attachment';
    }
    if (cleaned.length <= MAX_FILE_NAME_LENGTH) {
        return cleaned;
    }
    const dot = cleaned.lastIndexOf('.');
    const extension = dot > 0 && cleaned.length - dot <= MAX_EXTENSION_LENGTH ? cleaned.slice(dot) : '';
    return cleaned.slice(0, MAX_FILE_NAME_LENGTH - extension.length).trimEnd() + extension;
}

/** Path of one attachment relative to the project root: `.qaap-attachments/<id>/<name>`. */
export function composerAttachmentRelativePath(id: string, name: string): string {
    const safeId = id.replace(/[^\w-]/g, '').slice(0, 32) || 'attachment';
    return `${QAAP_COMPOSER_ATTACHMENTS_DIR}/${safeId}/${sanitizeComposerAttachmentFileName(name)}`;
}
