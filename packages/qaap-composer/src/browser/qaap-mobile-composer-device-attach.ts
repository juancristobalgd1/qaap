// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { AIVariableResolutionRequest } from '@theia/ai-core';
import { FILE_VARIABLE } from '@theia/ai-core/lib/browser/file-variable-contribution';
import { IMAGE_CONTEXT_VARIABLE } from '@theia/ai-chat/lib/common/image-context-variable';
import { URI, generateUuid } from '@theia/core';
import { FileUploadService } from '@theia/filesystem/lib/common/upload/file-upload';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import {
    buildComposerAttachmentContextArg,
    buildPendingComposerContextArg,
    type StickyComposerContextEntry,
} from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import {
    isQaapAgentAttachmentImageMime,
    type QaapAgentAttachmentRef,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import { uploadQaapAgentAttachment } from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-client';
import { isImageAttachmentFileName } from '../common/qaap-sticky-composer-attachment-utils';
import {
    normalizeAttachComposerImages,
    type QaapAttachComposerImageAttachment,
} from '@theia/qaap-shared-core/lib/common/qaap-preview-feedback-context';
import { downscaleComposerImageForUpload } from './qaap-composer-image-downscale';

export {
    blobToBase64,
    createImageContextFromDeviceFile,
} from '../common/qaap-mobile-composer-device-attach';

export interface MobileComposerAttachHandlers {
    appendOptimistic(entry: StickyComposerContextEntry): void;
    /**
     * Settles a pending chip. `attachment` is set for a file uploaded outside the project: the chip keeps the ref and
     * the request only names its id (see {@link composerAttachmentRequest}).
     */
    finalizeOptimistic(id: string, request: AIVariableResolutionRequest, attachment?: QaapAgentAttachmentRef): void;
    /**
     * Drops a pending attachment chip. `error` carries the real upload failure (or `undefined` when the
     * upload resolved without a request) so the surface can surface the concrete reason instead of the
     * opaque generic message — critical on mobile, where there is no console to inspect.
     */
    removeOptimistic(id: string, error?: unknown): void;
    /** Writes a skill into the composer's text. */
    insertComposerSkill?: (skillName: string) => void;
    /** Ids (`name@marketplace`) of the plugins already attached to this composer's next message. */
    attachedPluginIds?: () => ReadonlySet<string>;
    /** Attaches a plugin to (or removes it from) this composer's next message; its text shows it. */
    setComposerPlugin?: (plugin: { readonly id: string; readonly name: string; readonly iconUrl?: string }, attached: boolean) => void;
    /** A server of the user was switched on or off for this composer's conversation: its name joins or leaves the text. */
    setComposerMcp?: (server: NonNullable<StickyComposerContextEntry['mcp']>, attached: boolean) => void;
    /**
     * Directory the composer is bound to. Device files no longer go there (they are uploaded to the attachment store);
     * kept so the composer's other attach paths keep their existing context.
     */
    readonly uploadTargetDir?: URI;
    /**
     * Where this composer keeps its user MCP switches (`QaapUserMcpAttachmentStore` scope): the project before a
     * conversation exists, the conversation afterwards. Without it the MCP menu offers no per-conversation switches.
     */
    readonly userMcpScope?: string;
}

export interface MobileComposerDeviceAttachServices {
    readonly fileUploadService: FileUploadService;
    readonly fileService: FileService;
    readonly workspaceService: WorkspaceService;
}

export function pickFilesFromDevice(options: {
    accept?: string;
    multiple?: boolean;
}): Promise<File[]> {
    return new Promise(resolve => {
        const input = document.createElement('input');
        input.type = 'file';
        input.multiple = options.multiple ?? true;
        if (options.accept) {
            input.accept = options.accept;
        }
        input.style.display = 'none';
        document.body.append(input);

        const finish = (files: File[]): void => {
            input.remove();
            resolve(files);
        };

        input.addEventListener('change', () => {
            finish(input.files ? Array.from(input.files) : []);
        });

        input.click();
    });
}

/** Attachment folders older than this are removed (their chips in old transcripts then show no thumbnail). */
export const QAAP_COMPOSER_ATTACHMENT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Folders already pruned this session: the sweep runs at most once per project per page load. */
const prunedAttachmentDirs = new Set<string>();

/**
 * Legacy cleanup of `.qaap-attachments/<id>/` folders written by older builds. New attachments are never written into
 * the project, so nothing calls this any more. Removes folders last modified more than
 * {@link QAAP_COMPOSER_ATTACHMENT_MAX_AGE_MS} ago. Best effort: a failure only means nothing was pruned this time.
 */
export async function pruneOldComposerAttachments(
    dir: URI,
    fileService: Pick<FileService, 'resolve' | 'delete'>,
    now: number = Date.now(),
): Promise<number> {
    const key = dir.toString();
    if (prunedAttachmentDirs.has(key)) {
        return 0;
    }
    prunedAttachmentDirs.add(key);
    let removed = 0;
    try {
        const stat = await fileService.resolve(dir, { resolveMetadata: true });
        for (const child of stat.children ?? []) {
            if (!child.isDirectory || typeof child.mtime !== 'number' || now - child.mtime <= QAAP_COMPOSER_ATTACHMENT_MAX_AGE_MS) {
                continue;
            }
            try {
                await fileService.delete(child.resource, { recursive: true });
                removed++;
            } catch {
                // Keep going: one locked folder must not stop the sweep.
            }
        }
    } catch {
        // No folder yet, or the backend refused the listing: nothing to prune.
    }
    return removed;
}

/** Tests only: forget which folders were pruned this session. */
export function resetComposerAttachmentPruneStateForTests(): void {
    prunedAttachmentDirs.clear();
}

/**
 * Uploads one device file to the attachment store (outside the project). An over-cap image is re-encoded first.
 * Rejects with the upload error; the caller decides how the chip shows it.
 */
async function uploadComposerDeviceFile(file: Blob, fileName: string): Promise<QaapAgentAttachmentRef> {
    const prepared = await downscaleComposerImageForUpload(file, fileName);
    return uploadQaapAgentAttachment(prepared.blob, prepared.name);
}

/**
 * The request an uploaded attachment carries: its variable says image or file, its arg only names the attachment id.
 * The send path lifts that id into the message body; the prompt text never gets a path for it.
 */
export function composerAttachmentRequest(ref: QaapAgentAttachmentRef): AIVariableResolutionRequest {
    return {
        variable: isQaapAgentAttachmentImageMime(ref.mimeType) ? IMAGE_CONTEXT_VARIABLE : FILE_VARIABLE,
        arg: buildComposerAttachmentContextArg(ref.id),
    };
}

function uniqueInlineImageName(name: string): string {
    const trimmed = name.trim() || 'preview-screenshot.png';
    const stamp = Date.now().toString(36);
    const dot = trimmed.lastIndexOf('.');
    return dot > 0 ? `${trimmed.slice(0, dot)}-${stamp}${trimmed.slice(dot)}` : `${trimmed}-${stamp}`;
}

function inlineImageToFile(image: QaapAttachComposerImageAttachment): File | undefined {
    try {
        const binary = atob(image.data);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return new File([bytes], uniqueInlineImageName(image.name), { type: image.mimeType.trim() || 'image/png' });
    } catch {
        return undefined;
    }
}

/**
 * Uploads inline base64 images (annotate-toolbar screenshots) to the attachment store and returns one attachment
 * request per image. Rejects with the first upload error: the send then surfaces it instead of dropping the image.
 */
export async function uploadInlineComposerImages(
    images: readonly QaapAttachComposerImageAttachment[],
): Promise<AIVariableResolutionRequest[]> {
    const requests: AIVariableResolutionRequest[] = [];
    for (const image of normalizeAttachComposerImages(images)) {
        const file = inlineImageToFile(image);
        if (!file) {
            continue;
        }
        requests.push(composerAttachmentRequest(await uploadComposerDeviceFile(file, file.name)));
    }
    return requests;
}

/** Uploads device files picked from the file picker; returns one attachment request per file. */
export async function createFileContextFromDeviceFiles(files: readonly File[]): Promise<AIVariableResolutionRequest[]> {
    const requests: AIVariableResolutionRequest[] = [];
    for (const file of files) {
        requests.push(composerAttachmentRequest(await uploadComposerDeviceFile(file, file.name)));
    }
    return requests;
}

function createPendingFileEntry(file: File): StickyComposerContextEntry {
    const id = generateUuid();
    const isImage = isImageAttachmentFileName(file.name);
    return {
        id,
        pending: true,
        displayName: file.name,
        localPreviewSrc: isImage ? URL.createObjectURL(file) : undefined,
        request: {
            variable: isImage ? IMAGE_CONTEXT_VARIABLE : FILE_VARIABLE,
            arg: buildPendingComposerContextArg(id),
        },
    };
}

/**
 * Adds a pending chip per dropped or picked file, then uploads each to the attachment store (images and other files
 * alike; nothing is written into the project). A failed upload removes its chip and shows the real error.
 */
export function attachDeviceFilesOptimistic(
    files: readonly File[],
    services: MobileComposerDeviceAttachServices,
    handlers: MobileComposerAttachHandlers,
): void {
    for (const file of files) {
        const entry = createPendingFileEntry(file);
        // Append the optimistic chip FIRST so the user sees the file land immediately, before the upload starts.
        handlers.appendOptimistic(entry);
        void uploadComposerDeviceFile(file, file.name)
            .then(ref => handlers.finalizeOptimistic(entry.id, composerAttachmentRequest(ref), ref))
            .catch(error => handlers.removeOptimistic(entry.id, error));
    }
}

export async function attachDeviceImagesFromPicker(): Promise<AIVariableResolutionRequest[]> {
    const files = await pickFilesFromDevice({ accept: 'image/*,.svg,image/svg+xml', multiple: true });
    if (files.length === 0) {
        return [];
    }
    return createFileContextFromDeviceFiles(files);
}

export async function attachDeviceFilesFromPicker(
    services: MobileComposerDeviceAttachServices,
): Promise<AIVariableResolutionRequest[]> {
    const files = await pickFilesFromDevice({ multiple: true });
    return createFileContextFromDeviceFiles(files);
}
