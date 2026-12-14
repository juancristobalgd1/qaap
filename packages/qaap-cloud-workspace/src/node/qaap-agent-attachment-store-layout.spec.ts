// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapAgentAttachmentStore } from './qaap-agent-attachment-store';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')]);

class LayoutTestAttachmentStore extends QaapAgentAttachmentStore {
    constructor(protected readonly dir: string) {
        super();
    }

    protected override configRoot(): string {
        return this.dir;
    }
}

/**
 * The owner attachment directory is handed to harnesses as an extra directory (`--add-dir`). It must only ever hold
 * files the backend wrote, named `<id>.<ext>`: no subdirectory (such as `.github/`) a harness could load configuration from.
 */
describe('QaapAgentAttachmentStore layout', () => {
    let dir: string;
    let store: LayoutTestAttachmentStore;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-attachments-layout-'));
        store = new LayoutTestAttachmentStore(dir);
    });

    afterEach(() => {
        store.close();
        QaapSqliteConnectionRegistry.shared.closeUnder(dir);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('keeps only owner directories under the root and only <id>.<ext> files inside them', () => {
        const uploads: Array<{ owner: string; name: string; type: string; bytes: Buffer }> = [
            { owner: 'alice', name: 'shot.png', type: 'image/png', bytes: PNG },
            { owner: 'alice', name: '../../.github/agents/evil.md', type: 'text/markdown', bytes: Buffer.from('# hi') },
            { owner: 'alice', name: '.github', type: 'application/octet-stream', bytes: Buffer.from('x') },
            { owner: 'bob', name: 'notes/inner/file.txt', type: 'text/plain', bytes: Buffer.from('notes') },
            { owner: 'bob', name: 'icon.svg', type: 'image/svg+xml', bytes: Buffer.from('<svg/>') },
        ];
        for (const upload of uploads) {
            const result = store.save({ ownerKey: upload.owner, name: upload.name, declaredType: upload.type, bytes: upload.bytes });
            expect(result.ok, upload.name).to.equal(true);
        }
        const root = path.join(dir, 'agent-attachments');
        const owners = fs.readdirSync(root, { withFileTypes: true });
        expect(owners.map(entry => entry.name).sort()).to.deep.equal(['alice', 'bob']);
        for (const owner of owners) {
            expect(owner.isDirectory(), owner.name).to.equal(true);
            const entries = fs.readdirSync(path.join(root, owner.name), { withFileTypes: true });
            expect(entries.length).to.be.greaterThan(0);
            for (const entry of entries) {
                expect(entry.isFile(), entry.name).to.equal(true);
                expect(entry.name).to.match(/^[a-f0-9]{32}\.[a-z0-9]{1,10}$/);
            }
        }
    });

    it('prepares the owner directory on demand for sandboxes created before the first attachment', () => {
        const directory = store.ensureAgentReadDirectory('Alice');
        expect(directory).to.equal(path.join(dir, 'agent-attachments', 'alice'));
        expect(fs.lstatSync(directory!).isDirectory()).to.equal(true);
        expect(store.ensureAgentReadDirectory(undefined)).to.equal(undefined);
        expect(store.ensureAgentReadDirectory('../etc')).to.equal(undefined);
    });
});
