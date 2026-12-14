// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    QAAP_AGENT_ATTACHMENT_MAX_FILE_BYTES,
    QAAP_AGENT_ATTACHMENT_MAX_IMAGE_BYTES,
    type QaapAgentAttachmentRef,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import { QaapAgentAttachmentStore } from './qaap-agent-attachment-store';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg-body')]);
const GIF = Buffer.from('GIF89a-gif-body');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from('VP8 body')]);
const OWNER = 'alice';
const HOUR = 60 * 60 * 1000;

/** Store rooted at a temp directory; `quotaBytes` lowers the per-owner quota for the eviction specs. */
class TestAttachmentStore extends QaapAgentAttachmentStore {
    constructor(protected readonly dir: string, quotaBytes?: number) {
        super();
        if (quotaBytes !== undefined) {
            this.ownerQuotaBytes = quotaBytes;
        }
    }

    protected override configRoot(): string {
        return this.dir;
    }
}

function saveFile(store: TestAttachmentStore, name: string, bytes: Buffer, now?: number, declaredType = 'text/plain'): QaapAgentAttachmentRef {
    const result = store.save({ ownerKey: OWNER, name, declaredType, bytes }, now);
    if (!result.ok) {
        throw new Error(`save failed: ${result.status} ${result.error}`);
    }
    return result.ref;
}

describe('QaapAgentAttachmentStore', () => {
    let dir: string;
    let store: TestAttachmentStore;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-attachments-'));
        store = new TestAttachmentStore(dir);
    });

    afterEach(() => {
        store.close();
        QaapSqliteConnectionRegistry.shared.closeUnder(dir);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    describe('ownerKey', () => {
        it('lower-cases a login and rejects names that cannot be a directory', () => {
            expect(QaapAgentAttachmentStore.ownerKey('Alice-1')).to.equal('alice-1');
            expect(QaapAgentAttachmentStore.ownerKey('../etc')).to.equal(undefined);
            expect(QaapAgentAttachmentStore.ownerKey('')).to.equal(undefined);
            expect(QaapAgentAttachmentStore.ownerKey(undefined)).to.equal(undefined);
            expect(QaapAgentAttachmentStore.ownerKey('a'.repeat(65))).to.equal(undefined);
        });
    });

    describe('save', () => {
        it('sniffs PNG, JPEG, GIF and WebP from the bytes and ignores the declared type', () => {
            const cases: Array<[Buffer, string, string]> = [
                [PNG, 'image/png', 'png'],
                [JPEG, 'image/jpeg', 'jpg'],
                [GIF, 'image/gif', 'gif'],
                [WEBP, 'image/webp', 'webp'],
            ];
            for (const [bytes, mimeType, ext] of cases) {
                const ref = saveFile(store, `pic.${ext}`, bytes, undefined, 'image/svg+xml');
                const record = store.get(ref.id)!;
                expect(record.kind).to.equal('image');
                expect(record.mimeType).to.equal(mimeType);
                expect(record.ext).to.equal(ext);
                expect(ref.size).to.equal(bytes.length);
            }
        });

        it('keeps a generic file as a file with a safe extension and a sanitised declared type', () => {
            const ref = saveFile(store, 'notes.TXT', Buffer.from('hello'), undefined, 'Text/Plain');
            const record = store.get(ref.id)!;
            expect(record.kind).to.equal('file');
            expect(record.mimeType).to.equal('text/plain');
            expect(record.ext).to.equal('txt');
            expect(record.ownerKey).to.equal(OWNER);

            const odd = saveFile(store, 'data.x!y', Buffer.from('odd'), undefined, 'not a type');
            expect(store.get(odd.id)!.ext).to.equal('bin');
            expect(store.get(odd.id)!.mimeType).to.equal('application/octet-stream');
        });

        it('stores a declared image that is not PNG, JPEG, GIF or WebP (SVG, HEIC, spoofed PNG) as a plain file', () => {
            const svg = saveFile(store, 'x.svg', Buffer.from('<svg onload="x()"/>'), undefined, 'image/svg+xml');
            expect(store.get(svg.id)).to.include({ kind: 'file', mimeType: 'image/svg+xml', ext: 'svg' });
            const heic = saveFile(store, 'photo.heic', Buffer.from('ftypheic'), undefined, 'image/heic');
            expect(store.get(heic.id)).to.include({ kind: 'file', mimeType: 'image/heic', ext: 'heic' });
            const spoofed = saveFile(store, 'x.png', Buffer.from('not really a png'), undefined, 'image/png');
            expect(store.get(spoofed.id)).to.include({ kind: 'file', ext: 'png' });
            expect(store.get(spoofed.id)!.mimeType).to.equal('image/png');
        });

        it('sanitises the declared type of an unsniffable image before storing it', () => {
            const ref = saveFile(store, 'x.avif', Buffer.from('avif-bytes'), undefined, 'Image/AVIF; charset=x');
            expect(store.get(ref.id)!.mimeType).to.equal('application/octet-stream');
        });

        it('answers 413 for an image over the image cap and for a file over the file cap', () => {
            const bigImage = Buffer.concat([PNG, Buffer.alloc(QAAP_AGENT_ATTACHMENT_MAX_IMAGE_BYTES)]);
            expect(store.save({ ownerKey: OWNER, name: 'big.png', bytes: bigImage })).to.deep.include({ ok: false, status: 413 });
            const bigFile = Buffer.alloc(QAAP_AGENT_ATTACHMENT_MAX_FILE_BYTES + 1, 'a');
            expect(store.save({ ownerKey: OWNER, name: 'big.pdf', declaredType: 'application/pdf', bytes: bigFile })).to.deep.include({ ok: false, status: 413 });
        });

        it('answers 400 for an empty body', () => {
            expect(store.save({ ownerKey: OWNER, name: 'empty.txt', bytes: Buffer.alloc(0) })).to.deep.include({ ok: false, status: 400 });
        });
    });

    describe('owner scoping and message resolution', () => {
        it('answers a foreign owner exactly like a missing id', () => {
            const ref = saveFile(store, 'a.txt', Buffer.from('a'));
            expect(store.getOwned(ref.id, 'bob')).to.equal(undefined);
            expect(store.getOwned(ref.id, OWNER)).to.not.equal(undefined);
            expect(store.resolveForMessage([ref.id], 'bob')).to.deep.include({ ok: false, status: 404 });
            expect(store.resolveForMessage(['f'.repeat(32)], OWNER)).to.deep.include({ ok: false, status: 404 });
        });

        it('refuses more than the per-message count, before any lookup', () => {
            const ids = Array.from({ length: 9 }, (_, index) => index.toString(16).padStart(32, '0'));
            expect(store.resolveForMessage(ids, OWNER)).to.deep.include({ ok: false, status: 400 });
        });

        it('refuses a message whose attachments exceed the per-message size', () => {
            const size = 7 * 1024 * 1024;
            const ids = [0, 1, 2].map(index => saveFile(store, `part${index}.bin`, Buffer.alloc(size, index)).id);
            expect(store.resolveForMessage(ids, OWNER)).to.deep.include({ ok: false, status: 413 });
        });

        it('builds the refs from the stored records, in the given order', () => {
            const first = saveFile(store, 'one.txt', Buffer.from('1'));
            const second = saveFile(store, 'two.png', PNG);
            const result = store.resolveForMessage([second.id, first.id], OWNER);
            expect(result).to.deep.equal({ ok: true, refs: [second, first] });
        });
    });

    describe('stored files', () => {
        it('creates files with mode 0600 and directories with mode 0700', function (): void {
            if (process.platform === 'win32') {
                this.skip();
            }
            const ref = saveFile(store, 'a.txt', Buffer.from('a'));
            const file = store.absolutePath(store.get(ref.id)!);
            expect(fs.statSync(file).mode & 0o777).to.equal(0o600);
            expect(fs.statSync(path.join(dir, 'agent-attachments')).mode & 0o777).to.equal(0o700);
            expect(fs.statSync(path.join(dir, 'agent-attachments', OWNER)).mode & 0o777).to.equal(0o700);
        });

        it('serves the verified bytes', () => {
            const ref = saveFile(store, 'pic.png', PNG);
            expect(store.readVerified(store.get(ref.id)!)?.equals(PNG)).to.equal(true);
        });

        it('refuses a file replaced by a symlink', function (): void {
            if (process.platform === 'win32') {
                this.skip();
            }
            const ref = saveFile(store, 'a.txt', Buffer.from('original'));
            const file = store.absolutePath(store.get(ref.id)!);
            const other = path.join(dir, 'other.txt');
            fs.writeFileSync(other, 'original');
            fs.unlinkSync(file);
            fs.symlinkSync(other, file);
            expect(store.readVerified(store.get(ref.id)!)).to.equal(undefined);
        });

        it('refuses a file whose bytes no longer match the recorded SHA-256', () => {
            const ref = saveFile(store, 'a.txt', Buffer.from('original'));
            fs.writeFileSync(store.absolutePath(store.get(ref.id)!), 'tampered');
            expect(store.readVerified(store.get(ref.id)!)).to.equal(undefined);
        });

        it('refuses a file whose size differs from the record', () => {
            const ref = saveFile(store, 'a.txt', Buffer.from('original'));
            fs.appendFileSync(store.absolutePath(store.get(ref.id)!), '!');
            expect(store.readVerified(store.get(ref.id)!)).to.equal(undefined);
        });

        it('refuses a file that has been removed', () => {
            const ref = saveFile(store, 'a.txt', Buffer.from('original'));
            fs.unlinkSync(store.absolutePath(store.get(ref.id)!));
            expect(store.readVerified(store.get(ref.id)!)).to.equal(undefined);
        });

        it('refuses everything when the owner directory has been swapped for a symlink', function (): void {
            if (process.platform === 'win32') {
                this.skip();
            }
            const ref = saveFile(store, 'a.txt', Buffer.from('original'));
            const ownerDirectory = path.join(dir, 'agent-attachments', OWNER);
            const moved = path.join(dir, 'moved-owner');
            fs.renameSync(ownerDirectory, moved);
            fs.symlinkSync(moved, ownerDirectory);
            expect(store.readVerified(store.get(ref.id)!)).to.equal(undefined);
        });

        it('refuses a file replaced by a FIFO without blocking the read', function (): void {
            if (process.platform === 'win32') {
                this.skip();
            }
            const mkfifo = spawnSync('mkfifo', [path.join(dir, 'probe-fifo')]);
            if (mkfifo.status !== 0) {
                this.skip();
            }
            fs.unlinkSync(path.join(dir, 'probe-fifo'));
            const ref = saveFile(store, 'a.txt', Buffer.from('original'));
            const file = store.absolutePath(store.get(ref.id)!);
            fs.unlinkSync(file);
            spawnSync('mkfifo', [file]);
            const started = Date.now();
            expect(store.readVerified(store.get(ref.id)!)).to.equal(undefined);
            expect(Date.now() - started).to.be.lessThan(2000);
        });
    });

    describe('quota', () => {
        it('evicts the oldest unbound attachment to fit, and answers 507 when only bound ones are left', () => {
            store.close();
            store = new TestAttachmentStore(dir, 1000);
            const a = saveFile(store, 'a.txt', Buffer.alloc(400, 'a'), 1000);
            const aFile = store.absolutePath(store.get(a.id)!);
            const b = saveFile(store, 'b.txt', Buffer.alloc(400, 'b'), 2000);
            const c = saveFile(store, 'c.txt', Buffer.alloc(400, 'c'), 3000);

            expect(store.get(a.id)).to.equal(undefined);
            expect(fs.existsSync(aFile)).to.equal(false);
            expect(store.get(b.id)).to.not.equal(undefined);
            expect(store.get(c.id)).to.not.equal(undefined);

            store.bind('conv-1', [b.id, c.id]);
            const refused = store.save({ ownerKey: OWNER, name: 'd.txt', bytes: Buffer.alloc(400, 'd') }, 4000);
            expect(refused).to.deep.include({ ok: false, status: 507 });
        });
    });

    describe('conversation binding', () => {
        it('binds idempotently and keeps the file while any conversation references it', () => {
            const ref = saveFile(store, 'x.txt', Buffer.from('x'));
            const file = store.absolutePath(store.get(ref.id)!);
            store.bind('A', [ref.id]);
            store.bind('A', [ref.id]);
            store.bind('B', [ref.id]);
            expect(store.get(ref.id)!.conversationIds).to.deep.equal(['A', 'B']);

            store.releaseConversation('A');
            expect(store.get(ref.id)!.conversationIds).to.deep.equal(['B']);
            expect(fs.existsSync(file)).to.equal(true);

            store.releaseConversation('B');
            expect(store.get(ref.id)).to.equal(undefined);
            expect(fs.existsSync(file)).to.equal(false);
        });
    });

    describe('sweep', () => {
        it('removes unbound attachments older than 24 h and keeps bound ones and their files', () => {
            const created = 1000;
            const unbound = saveFile(store, 'u.txt', Buffer.from('u'), created);
            const bound = saveFile(store, 'b.txt', Buffer.from('b'), created);
            store.bind('conv', [bound.id]);
            const unboundFile = store.absolutePath(store.get(unbound.id)!);
            const boundFile = store.absolutePath(store.get(bound.id)!);

            store.sweep(created + 25 * HOUR);

            expect(store.get(unbound.id)).to.equal(undefined);
            expect(fs.existsSync(unboundFile)).to.equal(false);
            expect(store.get(bound.id)).to.not.equal(undefined);
            expect(fs.existsSync(boundFile)).to.equal(true);
        });

        it('removes old files that no record refers to, and leaves recent or known ones', () => {
            const ref = saveFile(store, 'k.txt', Buffer.from('k'));
            const known = store.absolutePath(store.get(ref.id)!);
            const orphan = path.join(dir, 'agent-attachments', OWNER, 'orphan.bin');
            fs.writeFileSync(orphan, 'stale');
            fs.utimesSync(orphan, 1, 1);

            store.sweep(Date.now());

            expect(fs.existsSync(orphan)).to.equal(false);
            expect(fs.existsSync(known)).to.equal(true);
        });
    });

    describe('prompt lines and image paths', () => {
        it('names the stored path of an image and says when the file is gone', () => {
            const ref = saveFile(store, 'pic.png', PNG);
            const file = store.absolutePath(store.get(ref.id)!);

            const [line] = store.promptLines([ref], OWNER);
            expect(line).to.contain('Attached image');
            expect(line).to.contain(file);
            expect(store.imagePaths([ref], OWNER)).to.deep.equal([file]);

            fs.unlinkSync(file);
            expect(store.promptLines([ref], OWNER)[0]).to.contain('is no longer available');
            expect(store.imagePaths([ref], OWNER)).to.deep.equal([]);
        });

        it('gives a foreign owner no path and no image, exactly like a missing attachment', () => {
            const ref = saveFile(store, 'pic.png', PNG);
            const file = store.absolutePath(store.get(ref.id)!);

            const [line] = store.promptLines([ref], 'bob');
            expect(line).to.contain('is no longer available');
            expect(line).to.not.contain(file);
            expect(store.imagePaths([ref], 'bob')).to.deep.equal([]);
            expect(store.imagePaths([ref], 'not a login!')).to.deep.equal([]);
        });

        it('excludes an image the agent could not be granted read access to', () => {
            (store as unknown as { tenantSpawn: unknown }).tenantSpawn = {
                grantAgentAttachmentDirectoryAccess: (): boolean => true,
                grantAgentAttachmentFileAccess: (): boolean => false,
            };
            const ref = saveFile(store, 'pic.png', PNG);
            expect(store.get(ref.id)!.agentReadable).to.equal(false);
            expect(store.imagePaths([ref], OWNER)).to.deep.equal([]);
            expect(store.promptLines([ref], OWNER)[0]).to.contain('Attached image');
        });

        it('names the owner directory only when it is a real directory', () => {
            expect(store.agentReadDirectory(OWNER)).to.equal(undefined);
            saveFile(store, 'a.txt', Buffer.from('a'));
            expect(store.agentReadDirectory(OWNER)).to.equal(path.join(dir, 'agent-attachments', OWNER));
            expect(store.agentReadDirectory('not a login!')).to.equal(undefined);
        });
    });
});
