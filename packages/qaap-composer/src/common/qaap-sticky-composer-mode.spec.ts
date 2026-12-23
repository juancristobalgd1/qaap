// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    applyBackendInteractionModeToPrompt,
    defaultComposerModeId,
    describeComposerInteractionMode,
    QAAP_BACKEND_INTERACTION_MODES,
    reconcileComposerModeId,
    resolveBackendInteractionModeSystemInstruction,
    resolveStickyComposerModes,
} from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-mode';

describe('qaap-sticky-composer-mode', () => {

    it('applyBackendInteractionModeToPrompt leaves agent mode unchanged', () => {
        expect(applyBackendInteractionModeToPrompt('fix tests', 'agent')).to.equal('fix tests');
        expect(applyBackendInteractionModeToPrompt('fix tests', undefined)).to.equal('fix tests');
    });

    it('keeps the plan request unchanged as user content', () => {
        expect(applyBackendInteractionModeToPrompt('refactor auth', 'plan')).to.equal('refactor auth');
        expect(applyBackendInteractionModeToPrompt('  refactor auth  ', 'plan')).to.equal('  refactor auth  ');
    });

    it('provides Plan instructions separately from user content', () => {
        expect(resolveBackendInteractionModeSystemInstruction('plan')).to.contain('The user selected Plan mode.');
        expect(resolveBackendInteractionModeSystemInstruction('agent')).to.equal(undefined);
        // Codex reads files only through its shell: forbidding it made the plan blind.
        const codex = resolveBackendInteractionModeSystemInstruction('plan', { shell: true });
        expect(codex).to.contain('Do not modify files').and.to.contain('rg, grep').and.not.to.contain('run shell commands');
    });

    it('resolveStickyComposerModes always exposes QAIQ product modes', () => {
        expect(resolveStickyComposerModes('qaiq', undefined).map(mode => mode.id))
            .to.deep.equal(['agent', 'plan']);
    });

    it('describeComposerInteractionMode explains active plan mode', () => {
        expect(describeComposerInteractionMode('agent')).to.equal(undefined);
        expect(describeComposerInteractionMode('plan')).to.contain('Plan mode');
    });

    it('describes Plan with the agent selected for the composer', () => {
        const banner = describeComposerInteractionMode('plan', 'OpenCode');
        expect(banner).to.contain('OpenCode will draft a plan');
        expect(banner).not.to.contain('QAIQ');
    });

    it('reconcileComposerModeId falls back to default', () => {
        expect(reconcileComposerModeId('missing', QAAP_BACKEND_INTERACTION_MODES, undefined))
            .to.equal(defaultComposerModeId(QAAP_BACKEND_INTERACTION_MODES));
    });
});
