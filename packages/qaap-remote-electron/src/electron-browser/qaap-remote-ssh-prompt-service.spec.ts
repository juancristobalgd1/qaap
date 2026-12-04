// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapHostKeyConfirmationRequest, QaapHostKeyRefusal, QaapRemoteSshPromptClient, QaapSshInputRequest } from '../common/qaap-remote-ssh-prompts';
import { QaapRemoteSshPromptService } from './qaap-remote-ssh-prompt-service';

describe('qaap remote ssh prompt service', () => {

    interface QuickInputCall { options: { title?: string; prompt?: string; password?: boolean; validateInput?(value: string): Promise<unknown> }; }

    let quickInputs: QuickInputCall[];
    let errors: string[];
    let quickInputAnswer: string | undefined;
    let service: QaapRemoteSshPromptService;
    const request: QaapHostKeyConfirmationRequest = { host: 'example.com', port: 2222, keyType: 'ssh-ed25519', fingerprint: 'SHA256:abc' };

    beforeEach(() => {
        quickInputs = [];
        errors = [];
        quickInputAnswer = 'from-quick-input';
        service = new QaapRemoteSshPromptService();
        Object.assign(service, {
            quickInputService: {
                input: async (options: QuickInputCall['options']) => {
                    quickInputs.push({ options });
                    return quickInputAnswer;
                }
            },
            messageService: { error: (message: string) => { errors.push(message); } }
        });
    });

    function recordingHandler(): { handler: QaapRemoteSshPromptClient; calls: string[] } {
        const calls: string[] = [];
        return {
            calls,
            handler: {
                askInput: async (input: QaapSshInputRequest) => { calls.push(`input:${input.title}`); return 'from-dialog'; },
                askHostKeyConfirmation: async (hostKey: QaapHostKeyConfirmationRequest) => { calls.push(`hostKey:${hostKey.fingerprint}`); return 'yes'; },
                notifyHostKeyRefused: async (refusal: QaapHostKeyRefusal) => { calls.push(`refused:${refusal.kind}`); },
                reportProgress: async update => { calls.push(`progress:${update.step}`); }
            }
        };
    }

    it('sends the questions to the attached dialog and not to the quick input', async () => {
        const { handler, calls } = recordingHandler();
        service.attach(handler);
        expect(await service.client.askInput({ title: 'Passphrase', secret: true })).to.equal('from-dialog');
        expect(await service.client.askHostKeyConfirmation(request)).to.equal('yes');
        await service.client.notifyHostKeyRefused({ kind: 'changed', host: 'h', port: 22, keyType: 'k', fingerprint: 'f' });
        expect(calls).to.deep.equal(['input:Passphrase', 'hostKey:SHA256:abc', 'refused:changed']);
        expect(quickInputs).to.have.length(0);
        expect(errors).to.have.length(0);
    });

    it('falls back to the quick input and notifications once the dialog detaches (Theia\'s own SSH commands)', async () => {
        const { handler, calls } = recordingHandler();
        const attachment = service.attach(handler);
        attachment.dispose();
        expect(await service.client.askInput({ title: 'Passphrase', secret: true })).to.equal('from-quick-input');
        expect(quickInputs[0].options).to.deep.include({ title: 'Passphrase', password: true });
        await service.client.notifyHostKeyRefused({
            kind: 'changed', host: 'example.com', port: 22, keyType: 'ssh-ed25519', fingerprint: 'SHA256:new', knownFingerprints: ['SHA256:old']
        });
        expect(errors).to.have.length(1);
        expect(errors[0]).to.contain('REMOTE HOST IDENTIFICATION HAS CHANGED for example.com');
        expect(errors[0]).to.contain('SHA256:old');
        expect(calls).to.have.length(0);
    });

    it('asks the host-key question in the quick input like OpenSSH: the fingerprint, and only yes or the fingerprint passes the validation', async () => {
        await service.client.askHostKeyConfirmation({ ...request, knownKeyTypes: ['ssh-rsa'] });
        const { options } = quickInputs[0];
        expect(options.title).to.equal('Are you sure you want to continue connecting?');
        expect(options.prompt).to.contain('SHA256:abc');
        expect(options.prompt).to.contain('example.com:2222');
        expect(options.prompt).to.contain('WARNING');
        expect(options.prompt).to.contain('man-in-the-middle');
        expect(options.prompt).to.contain('Type "yes"');
        const validate = options.validateInput!;
        expect(await validate('yes')).to.equal(undefined);
        expect(await validate(' no ')).to.equal(undefined);
        expect(await validate('SHA256:abc')).to.equal(undefined);
        expect(await validate('')).to.be.a('string');
        expect(await validate('maybe')).to.be.a('string');
    });

    it('a dialog that detaches does not remove a newer one', async () => {
        const first = recordingHandler();
        const second = recordingHandler();
        const firstAttachment = service.attach(first.handler);
        service.attach(second.handler);
        firstAttachment.dispose();
        await service.client.askInput({ title: 'x', secret: false });
        expect(second.calls).to.deep.equal(['input:x']);
    });

    it('shows progress in the attached dialog, and drops it without one (Theia\'s notification covers that case)', async () => {
        await service.client.reportProgress({ step: 'identifying' });
        const { handler, calls } = recordingHandler();
        service.attach(handler);
        await service.client.reportProgress({ step: 'uploading', percent: 5 });
        expect(calls).to.deep.equal(['progress:uploading']);
    });

    it('exposes only the questions and the progress to the backend', () => {
        expect(Object.keys(service.client).sort()).to.deep.equal(['askHostKeyConfirmation', 'askInput', 'notifyHostKeyRefused', 'reportProgress']);
    });
});
