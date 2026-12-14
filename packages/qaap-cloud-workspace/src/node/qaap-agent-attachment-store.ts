// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    QAAP_AGENT_ATTACHMENT_MAX_FILE_BYTES,
    QAAP_AGENT_ATTACHMENT_MAX_IMAGE_BYTES,
    QAAP_AGENT_ATTACHMENT_MAX_MESSAGE_BYTES,
    QAAP_AGENT_ATTACHMENT_MAX_PER_MESSAGE,
    formatQaapAgentAttachmentPromptLine,
    isQaapAgentAttachmentId,
    type QaapAgentAttachmentRef,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import { sanitizeComposerAttachmentFileName } from '@theia/qaap-shared-core/lib/common/qaap-composer-attachment-store';
import { QaapTenantSpawnService } from './qaap-tenant-spawn-service';
import { QaapTaskSandboxService } from './qaap-task-sandbox';

/** Metadata of one stored attachment. The bytes live in `<rootDirectory>/<ownerKey>/<id>.<ext>`, never in a project. */
export interface QaapAgentAttachmentRecord extends QaapAgentAttachmentRef {
    readonly ownerKey: string;
    readonly kind: 'image' | 'file';
    /** File extension of the stored file: lower-case, `[a-z0-9]{1,10}`. */
    readonly ext: string;
    /** SHA-256 of the bytes, hex. Checked on every read. */
    readonly sha256: string;
    readonly createdAt: number;
    /** Conversations that reference the attachment. Empty while unbound (composer draft). */
    readonly conversationIds: string[];
    /** Whether the agent uid could read the file: the result of its grant at save time (true when no grant is needed). */
    readonly agentReadable: boolean;
}

export interface QaapAgentAttachmentSaveInput {
    readonly ownerKey: string;
    /** The owner's login as authenticated (case kept): the agent grant resolves the identity its agents run as from it. */
    readonly ownerLogin?: string;
    readonly name: string;
    readonly declaredType?: string;
    readonly bytes: Buffer;
}

export type QaapAgentAttachmentSaveResult =
    | { readonly ok: true; readonly ref: QaapAgentAttachmentRef }
    | { readonly ok: false; readonly status: number; readonly error: string };

export type QaapAgentAttachmentResolveResult =
    | { readonly ok: true; readonly refs: QaapAgentAttachmentRef[] }
    | { readonly ok: false; readonly status: number; readonly error: string };

const OWNER_KEY_PATTERN = /^[a-z0-9_][a-z0-9_-]{0,63}$/;
const DECLARED_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i;
const EXTENSION_PATTERN = /^[a-z0-9]{1,10}$/;
/** `O_NOFOLLOW` does not exist on Windows; there the open follows links and the lstat checks are the only guard. */
const NO_FOLLOW: number = (fs.constants as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
/** A FIFO swapped in for a stored file must not block the open of a read (the fstat check then refuses it). */
const NON_BLOCK: number = fs.constants.O_NONBLOCK ?? 0;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const refusal = (status: number, error: string): { readonly ok: false; readonly status: number; readonly error: string } => ({ ok: false, status, error });

const currentUid = (): number | undefined => typeof process.getuid === 'function' ? process.getuid() : undefined;

const sha256 = (bytes: Buffer): string => crypto.createHash('sha256').update(bytes).digest('hex');

/**
 * Composer attachments kept outside every project, per owner. The agent (agent uid, tenant container) only ever gets
 * READ access to them, granted per file after each save; the backend re-checks ownership, size and SHA-256 before it
 * reads or serves a file, so a file the agent could have swapped is never served.
 */
@injectable()
export class QaapAgentAttachmentStore {

    /** Per-owner cap of stored bytes (bound and unbound). */
    protected ownerQuotaBytes = 200 * 1024 * 1024;
    /** Unbound (never sent) attachments older than this are swept. */
    protected readonly unboundTtlMs = 24 * 60 * 60 * 1000;
    /** Files in an owner directory with no record are swept once they are this old. */
    protected readonly orphanFileAgeMs = 60 * 60 * 1000;
    protected readonly sweepIntervalMs = 60 * 60 * 1000;

    @inject(QaapTenantSpawnService) @optional()
    protected readonly tenantSpawn?: QaapTenantSpawnService;

    /** Direct-mode task sandboxes bind the owner's attachment directory read-only; the store prepares it for them. */
    @inject(QaapTaskSandboxService) @optional()
    protected readonly taskSandbox?: QaapTaskSandboxService;

    @postConstruct()
    protected registerTaskSandboxAttachmentDirectory(): void {
        this.taskSandbox?.setAgentAttachmentDirectoryResolver(ownerLogin => this.ensureAgentReadDirectory(ownerLogin));
    }

    protected sqliteStore: QaapSqliteStore | undefined;
    protected sweepTimer: NodeJS.Timeout | undefined;
    /** Owner directories whose agent read grant succeeded in this process (the grant runs once per directory). */
    protected readonly grantedOwnerDirectories = new Set<string>();

    /** Normalised owner directory name for a login, or `undefined` when the login cannot name a directory. */
    static ownerKey(login: string | undefined): string | undefined {
        const normalized = login?.toLowerCase();
        return normalized && OWNER_KEY_PATTERN.test(normalized) ? normalized : undefined;
    }

    protected configRoot(): string {
        return process.env.QAAP_TENANT_CONFIG_ROOT?.trim() || path.join(os.homedir(), '.qaap');
    }

    protected rootDirectory(): string {
        return path.join(this.configRoot(), 'agent-attachments');
    }

    /** Stores the bytes of one attachment. Sniffs the type from the magic bytes; the declared type is never trusted. */
    save(input: QaapAgentAttachmentSaveInput, now: number = Date.now()): QaapAgentAttachmentSaveResult {
        this.ensureSweepTimer();
        const owner = QaapAgentAttachmentStore.ownerKey(input.ownerKey);
        if (!owner) {
            return refusal(400, 'Invalid attachment owner.');
        }
        const bytes = input.bytes;
        if (bytes.length === 0) {
            return refusal(400, 'Attachment is empty.');
        }
        const name = sanitizeComposerAttachmentFileName(input.name);
        let kind: 'image' | 'file';
        let mimeType: string;
        let ext: string;
        const sniffed = this.sniffImage(bytes);
        if (sniffed) {
            if (bytes.length > QAAP_AGENT_ATTACHMENT_MAX_IMAGE_BYTES) {
                return refusal(413, 'Image exceeds the size limit.');
            }
            kind = 'image';
            mimeType = sniffed.mimeType;
            ext = sniffed.ext;
        } else {
            // A declared image whose bytes are not PNG, JPEG, GIF or WebP (SVG, HEIC, AVIF, ...) is stored as a plain file.
            if (bytes.length > QAAP_AGENT_ATTACHMENT_MAX_FILE_BYTES) {
                return refusal(413, 'File exceeds the size limit.');
            }
            kind = 'file';
            mimeType = this.declaredMimeType(input.declaredType) ?? 'application/octet-stream';
            ext = this.fileExtension(name);
        }

        const quotaFailure = this.makeRoomFor(owner, bytes.length);
        if (quotaFailure) {
            return quotaFailure;
        }
        const root = this.rootDirectory();
        const ownerDirectory = path.join(root, owner);
        let directoryReadable: boolean;
        try {
            directoryReadable = this.prepareDirectories(root, ownerDirectory, input.ownerLogin);
        } catch (error) {
            console.warn(`[qaap-agent-attachments] storage unavailable: ${error instanceof Error ? error.message : String(error)}`);
            return refusal(500, 'Attachment storage is unavailable.');
        }

        const id = crypto.randomBytes(16).toString('hex');
        const filePath = path.join(ownerDirectory, `${id}.${ext}`);
        try {
            // The agent grant goes through the same descriptor, before it is closed; the record is persisted after it.
            const agentReadable = this.writeNewFile(filePath, bytes, input.ownerLogin) && directoryReadable;
            const record: QaapAgentAttachmentRecord = {
                id,
                name,
                mimeType,
                size: bytes.length,
                ownerKey: owner,
                kind,
                ext,
                sha256: sha256(bytes),
                createdAt: now,
                conversationIds: [],
                agentReadable,
            };
            this.metadata().set(id, record);
        } catch (error) {
            this.discardFile(filePath);
            console.warn(`[qaap-agent-attachments] could not save attachment: ${error instanceof Error ? error.message : String(error)}`);
            return refusal(500, 'Attachment could not be saved.');
        }
        return { ok: true, ref: { id, name, mimeType, size: bytes.length } };
    }

    /** The record of an attachment id, whoever owns it. Use {@link getOwned} for anything a request can read. */
    get(id: string): QaapAgentAttachmentRecord | undefined {
        this.ensureSweepTimer();
        if (!isQaapAgentAttachmentId(id)) {
            return undefined;
        }
        return this.metadata().get<QaapAgentAttachmentRecord>(id);
    }

    /** The record of an attachment id, only when `ownerKey` owns it. Missing and foreign ids answer the same. */
    getOwned(id: string, ownerKey: string): QaapAgentAttachmentRecord | undefined {
        const owner = QaapAgentAttachmentStore.ownerKey(ownerKey);
        const record = owner ? this.get(id) : undefined;
        return record && record.ownerKey === owner ? record : undefined;
    }

    /** Absolute path of the stored file of a record. */
    absolutePath(record: QaapAgentAttachmentRecord): string {
        return path.join(this.rootDirectory(), record.ownerKey, `${record.id}.${record.ext}`);
    }

    /**
     * The bytes of a record, only when the file is a regular file owned by the backend, has the recorded size and
     * the recorded SHA-256. Anything else (a swapped file, a symlink, a truncated write) yields `undefined`.
     */
    readVerified(record: QaapAgentAttachmentRecord): Buffer | undefined {
        let fd: number | undefined;
        try {
            const root = this.rootDirectory();
            this.assertPrivateDirectory(root);
            this.assertPrivateDirectory(path.join(root, record.ownerKey));
            fd = fs.openSync(this.absolutePath(record), fs.constants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
            const stat = fs.fstatSync(fd);
            const uid = currentUid();
            if (!stat.isFile() || stat.size !== record.size || (uid !== undefined && stat.uid !== uid)) {
                throw new Error('file does not match its record');
            }
            const bytes = Buffer.alloc(record.size);
            let offset = 0;
            while (offset < bytes.length) {
                const read = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
                if (read <= 0) {
                    throw new Error('file is shorter than its record');
                }
                offset += read;
            }
            if (sha256(bytes) !== record.sha256) {
                throw new Error('file content does not match its record');
            }
            return bytes;
        } catch (error) {
            console.warn(`[qaap-agent-attachments] refused ${record.id}: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
        } finally {
            if (fd !== undefined) {
                try {
                    fs.closeSync(fd);
                } catch {
                    // Already closed.
                }
            }
        }
    }

    /**
     * Resolves the ids of one posted message to the refs the backend stores for them. Refs come from the stored records,
     * never from the client. A missing id and a foreign id answer the same 404.
     */
    resolveForMessage(ids: readonly string[], ownerKey: string): QaapAgentAttachmentResolveResult {
        if (ids.length > QAAP_AGENT_ATTACHMENT_MAX_PER_MESSAGE) {
            return refusal(400, 'Too many attachments on one message.');
        }
        const refs: QaapAgentAttachmentRef[] = [];
        let total = 0;
        for (const id of ids) {
            const record = this.getOwned(id, ownerKey);
            if (!record) {
                return refusal(404, 'Attachment not found.');
            }
            total += record.size;
            refs.push({ id: record.id, name: record.name, mimeType: record.mimeType, size: record.size });
        }
        if (total > QAAP_AGENT_ATTACHMENT_MAX_MESSAGE_BYTES) {
            return refusal(413, 'Attachments on one message exceed the size limit.');
        }
        return { ok: true, refs };
    }

    /** Records that a conversation references these attachments. Idempotent; many-to-many. */
    bind(conversationId: string, ids: readonly string[]): void {
        const store = this.metadata();
        store.withTransaction(() => {
            for (const id of ids) {
                const record = store.get<QaapAgentAttachmentRecord>(id);
                if (!record || record.conversationIds.includes(conversationId)) {
                    continue;
                }
                store.set(id, { ...record, conversationIds: [...record.conversationIds, conversationId] });
            }
        });
    }

    /** Forgets a conversation's references. An attachment no conversation references any more is deleted with its file. */
    releaseConversation(conversationId: string): void {
        const store = this.metadata();
        const removed: QaapAgentAttachmentRecord[] = [];
        store.withTransaction(() => {
            for (const record of this.allRecords()) {
                if (!record.conversationIds.includes(conversationId)) {
                    continue;
                }
                const remaining = record.conversationIds.filter(id => id !== conversationId);
                if (remaining.length === 0) {
                    store.delete(record.id);
                    removed.push(record);
                } else {
                    store.set(record.id, { ...record, conversationIds: remaining });
                }
            }
        });
        for (const record of removed) {
            this.unlinkRecordFile(record);
        }
    }

    /**
     * Removes unbound attachments older than 24 h, records whose file is gone, and files of owner directories that have
     * no record and are older than 1 h.
     */
    sweep(now: number = Date.now()): void {
        try {
            const known = new Set<string>();
            for (const record of this.allRecords()) {
                if (record.conversationIds.length === 0 && now - record.createdAt > this.unboundTtlMs) {
                    this.removeRecord(record);
                    continue;
                }
                const file = this.absolutePath(record);
                if (!this.isRegularFile(file)) {
                    this.metadata().delete(record.id);
                    continue;
                }
                known.add(file);
            }
            this.removeOrphanFiles(this.rootDirectory(), known, now);
        } catch (error) {
            console.warn(`[qaap-agent-attachments] sweep failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /** One prompt line per attachment. A foreign, missing or gone attachment gets a line without a path. */
    promptLines(refs: readonly QaapAgentAttachmentRef[], ownerKey: string): string[] {
        return refs.map(ref => {
            const record = this.getOwned(ref.id, ownerKey);
            return formatQaapAgentAttachmentPromptLine(ref, record ? this.existingPath(record) : undefined);
        });
    }

    /** Absolute paths of the image attachments of `refs` that `ownerKey` owns, whose files exist and that the agent can read. */
    imagePaths(refs: readonly QaapAgentAttachmentRef[], ownerKey: string): string[] {
        return refs.flatMap(ref => {
            const record = this.getOwned(ref.id, ownerKey);
            if (!record || record.kind !== 'image' || record.agentReadable !== true) {
                return [];
            }
            const file = this.absolutePath(record);
            return this.isRegularFile(file) ? [file] : [];
        });
    }

    /**
     * Absolute path of the owner's attachment directory when it exists as a real directory (not a link); `undefined`
     * otherwise. Harnesses add it as a read-only extra directory.
     */
    /**
     * Creates (when missing) and grants the owner's attachment directory, then returns it: a sandbox created before the
     * owner's first attachment still sees later ones. `undefined` when the login names no owner or preparation fails.
     */
    ensureAgentReadDirectory(ownerLogin: string | undefined): string | undefined {
        const owner = QaapAgentAttachmentStore.ownerKey(ownerLogin);
        if (!owner) {
            return undefined;
        }
        const root = this.rootDirectory();
        const ownerDirectory = path.join(root, owner);
        try {
            return this.prepareDirectories(root, ownerDirectory, ownerLogin) ? ownerDirectory : undefined;
        } catch (error) {
            console.warn(`[qaap-agent-attachments] owner directory unavailable: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
        }
    }

    agentReadDirectory(ownerKey: string): string | undefined {
        const owner = QaapAgentAttachmentStore.ownerKey(ownerKey);
        if (!owner) {
            return undefined;
        }
        const directory = path.join(this.rootDirectory(), owner);
        try {
            const stat = fs.lstatSync(directory);
            return stat.isDirectory() && !stat.isSymbolicLink() ? directory : undefined;
        } catch {
            return undefined;
        }
    }

    /** Stops the sweep timer and closes the database handle (specs; the process exit hook covers the rest). */
    close(): void {
        if (this.sweepTimer) {
            clearInterval(this.sweepTimer);
            this.sweepTimer = undefined;
        }
        this.sqliteStore?.close();
        this.sqliteStore = undefined;
    }

    protected metadata(): QaapSqliteStore {
        return this.sqliteStore ??= new QaapSqliteStore({
            databasePath: resolveQaapSqlitePath(path.join(this.configRoot(), 'agent-attachments.json')),
            namespace: 'agent-attachments',
        });
    }

    protected allRecords(): QaapAgentAttachmentRecord[] {
        return this.metadata().list<QaapAgentAttachmentRecord>().map(([, record]) => record);
    }

    protected ensureSweepTimer(): void {
        if (!this.sweepTimer) {
            this.sweepTimer = setInterval(() => this.sweep(), this.sweepIntervalMs);
            this.sweepTimer.unref();
        }
    }

    /** The stored file's path when the record's file exists; `undefined` otherwise. */
    protected existingPath(record: QaapAgentAttachmentRecord): string | undefined {
        const file = this.absolutePath(record);
        return this.isRegularFile(file) ? file : undefined;
    }

    /**
     * Frees room for `size` bytes in the owner's quota by evicting its unbound attachments, oldest first. Refuses with 507
     * (evicting nothing) when even evicting every unbound attachment would not fit.
     */
    protected makeRoomFor(owner: string, size: number): { readonly ok: false; readonly status: number; readonly error: string } | undefined {
        const owned = this.allRecords().filter(record => record.ownerKey === owner);
        let used = owned.reduce((sum, record) => sum + record.size, 0);
        if (used + size <= this.ownerQuotaBytes) {
            return undefined;
        }
        const unbound = owned.filter(record => record.conversationIds.length === 0).sort((a, b) => a.createdAt - b.createdAt);
        const reclaimable = unbound.reduce((sum, record) => sum + record.size, 0);
        if (used - reclaimable + size > this.ownerQuotaBytes) {
            return refusal(507, 'Attachment storage is full. Remove attachments from your messages and try again.');
        }
        for (const record of unbound) {
            if (used + size <= this.ownerQuotaBytes) {
                break;
            }
            this.removeRecord(record);
            used -= record.size;
        }
        return undefined;
    }

    /**
     * Creates the root and the owner directory with mode 0700 and refuses any that is not a plain directory of the
     * backend. Only "other" bits are ever stripped: the group bits carry the agent's read grant (the ACL mask, or the
     * agent group in group mode), and resetting them to 0700 on every save would revoke the agent's access to earlier
     * attachments until the next grant.
     */
    protected prepareDirectories(root: string, ownerDirectory: string, ownerLogin?: string): boolean {
        fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        fs.mkdirSync(ownerDirectory, { recursive: true, mode: 0o700 });
        for (const dir of [root, ownerDirectory]) {
            this.assertPrivateDirectory(dir);
            const mode = fs.lstatSync(dir).mode & 0o7777;
            if (process.platform !== 'win32' && (mode & 0o007) !== 0) {
                fs.chmodSync(dir, mode & ~0o007);
            }
        }
        return this.grantOwnerDirectory(root, ownerDirectory, ownerLogin);
    }

    /** The agent's read grant on the owner directory, made once per process; `false` leaves it to the next save. */
    protected grantOwnerDirectory(root: string, ownerDirectory: string, ownerLogin?: string): boolean {
        if (this.grantedOwnerDirectories.has(ownerDirectory)) {
            return true;
        }
        const granted = this.tenantSpawn?.grantAgentAttachmentDirectoryAccess(this.configRoot(), root, ownerDirectory, ownerLogin) ?? true;
        if (granted) {
            this.grantedOwnerDirectories.add(ownerDirectory);
        }
        return granted;
    }

    protected assertPrivateDirectory(dir: string): void {
        const stat = fs.lstatSync(dir);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
            throw new Error(`${dir} is not a plain directory`);
        }
        const uid = currentUid();
        if (uid !== undefined && stat.uid !== uid) {
            throw new Error(`${dir} is not owned by the backend`);
        }
    }

    /** Writes a new file, syncs it and grants the agent read access through the same descriptor. `true` when the agent can read it. */
    protected writeNewFile(filePath: string, bytes: Buffer, ownerLogin?: string): boolean {
        const fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW, 0o600);
        try {
            let offset = 0;
            while (offset < bytes.length) {
                offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
            }
            fs.fsyncSync(fd);
            return this.tenantSpawn?.grantAgentAttachmentFileAccess(fd, filePath, ownerLogin) ?? true;
        } finally {
            fs.closeSync(fd);
        }
    }

    protected removeRecord(record: QaapAgentAttachmentRecord): void {
        this.metadata().delete(record.id);
        this.unlinkRecordFile(record);
    }

    /** Deletes the file of a record after checking that its directories are still the backend's own. */
    protected unlinkRecordFile(record: QaapAgentAttachmentRecord): void {
        try {
            const root = this.rootDirectory();
            this.assertPrivateDirectory(root);
            this.assertPrivateDirectory(path.join(root, record.ownerKey));
            fs.unlinkSync(this.absolutePath(record));
        } catch {
            // Already gone, or the directory was replaced: the orphan sweep removes what is left.
        }
    }

    protected discardFile(filePath: string): void {
        try {
            fs.unlinkSync(filePath);
        } catch {
            // Nothing was written.
        }
    }

    protected removeOrphanFiles(root: string, known: ReadonlySet<string>, now: number): void {
        let owners: fs.Dirent[];
        try {
            owners = fs.readdirSync(root, { withFileTypes: true });
        } catch {
            return;
        }
        for (const owner of owners) {
            if (!owner.isDirectory()) {
                continue;
            }
            const ownerDirectory = path.join(root, owner.name);
            let entries: fs.Dirent[];
            try {
                entries = fs.readdirSync(ownerDirectory, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const entry of entries) {
                const file = path.join(ownerDirectory, entry.name);
                if (known.has(file) || !entry.isFile()) {
                    continue;
                }
                try {
                    if (now - fs.lstatSync(file).mtimeMs > this.orphanFileAgeMs) {
                        fs.unlinkSync(file);
                    }
                } catch {
                    // Removed concurrently.
                }
            }
        }
    }

    protected isRegularFile(file: string): boolean {
        try {
            return fs.lstatSync(file).isFile();
        } catch {
            return false;
        }
    }

    /** The image type of the magic bytes, or `undefined` when they are not PNG, JPEG, GIF or WebP. SVG is never one. */
    protected sniffImage(bytes: Buffer): { readonly mimeType: string; readonly ext: string } | undefined {
        if (bytes.length >= PNG_SIGNATURE.length && bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
            return { mimeType: 'image/png', ext: 'png' };
        }
        if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
            return { mimeType: 'image/jpeg', ext: 'jpg' };
        }
        const head = bytes.subarray(0, 6).toString('latin1');
        if (head === 'GIF87a' || head === 'GIF89a') {
            return { mimeType: 'image/gif', ext: 'gif' };
        }
        if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') {
            return { mimeType: 'image/webp', ext: 'webp' };
        }
        return undefined;
    }

    protected declaredMimeType(declared: string | undefined): string | undefined {
        const normalized = declared?.trim().toLowerCase();
        return normalized && DECLARED_TYPE_PATTERN.test(normalized) ? normalized : undefined;
    }

    protected fileExtension(name: string): string {
        const dot = name.lastIndexOf('.');
        const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
        return EXTENSION_PATTERN.test(extension) ? extension : 'bin';
    }
}
