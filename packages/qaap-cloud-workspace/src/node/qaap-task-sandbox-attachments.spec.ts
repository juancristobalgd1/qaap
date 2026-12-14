// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapTaskSandboxService } from './qaap-task-sandbox';

class AttachmentBindSandboxService extends QaapTaskSandboxService {
    protected override async gitBinds(): Promise<string[]> {
        return [];
    }
}

/** Direct-mode sandboxes see the owner's stored attachments read-only, at the path the agent prompt names. */
describe('QaapTaskSandboxService attachment directory bind', () => {
    let base: string;
    let ownerDirectory: string;

    beforeEach(() => {
        base = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-sandbox-attachments-'));
        ownerDirectory = path.join(base, 'agent-attachments', 'alice');
        fs.mkdirSync(ownerDirectory, { recursive: true });
    });

    afterEach(() => {
        fs.rmSync(base, { recursive: true, force: true });
    });

    const volumes = (args: readonly string[]): string[] =>
        args.flatMap((arg, index) => arg === '-v' && index + 1 < args.length ? [args[index + 1]] : []);

    const runArgs = (service: QaapTaskSandboxService, ownerLogin?: string): Promise<string[]> =>
        service.buildRunArgs('qaap-task-x', base, { kind: 'base' } as never, { taskId: 't1', cwd: base, ownerLogin } as never);

    it("binds the owner's attachment directory read-only at the same path", async () => {
        const service = new AttachmentBindSandboxService();
        const asked: Array<string | undefined> = [];
        service.setAgentAttachmentDirectoryResolver(login => {
            asked.push(login);
            return ownerDirectory;
        });
        const binds = volumes(await runArgs(service, 'Alice'));
        expect(asked).to.deep.equal(['Alice']);
        expect(binds).to.include(`${fs.realpathSync(ownerDirectory)}:${ownerDirectory}:ro`);
    });

    it('binds nothing without an owner, without a resolver, or when the directory is missing', async () => {
        const service = new AttachmentBindSandboxService();
        expect(volumes(await runArgs(service, 'alice')).some(bind => bind.includes('agent-attachments'))).to.equal(false);
        service.setAgentAttachmentDirectoryResolver(() => ownerDirectory);
        expect(volumes(await runArgs(service, undefined)).some(bind => bind.includes('agent-attachments'))).to.equal(false);
        service.setAgentAttachmentDirectoryResolver(() => path.join(base, 'missing'));
        expect(volumes(await runArgs(service, 'alice')).some(bind => bind.includes('agent-attachments') || bind.includes('missing'))).to.equal(false);
    });

    it('refuses a symlinked attachment directory', async function (): Promise<void> {
        if (process.platform === 'win32') {
            this.skip();
        }
        const link = path.join(base, 'agent-attachments', 'linked');
        fs.symlinkSync(ownerDirectory, link);
        const service = new AttachmentBindSandboxService();
        service.setAgentAttachmentDirectoryResolver(() => link);
        expect(volumes(await runArgs(service, 'alice')).some(bind => bind.includes('agent-attachments'))).to.equal(false);
    });
});
