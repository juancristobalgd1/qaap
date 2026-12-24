// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as path from 'path';
import { QAAP_PACKAGED_GITHUB_CLIENT_ID, applyQaapPackagedRuntimeEnvironment, resolveQaapPackagedRuntimeEnvironment } from './qaap-packaged-runtime-environment';

const resourcesPath = path.join('/Applications', 'Qaap.app', 'Contents', 'Resources');
const pluginsDirectory = path.join(resourcesPath, 'plugins');

describe('resolveQaapPackagedRuntimeEnvironment', () => {

    it('adds nothing to a development run', () => {
        expect(resolveQaapPackagedRuntimeEnvironment({ isPackaged: false, resourcesPath, env: {}, directoryExists: () => true })).to.deep.equal({});
    });

    it('sets the desktop runtime, local mode and the bundled plugins for an installed build', () => {
        expect(resolveQaapPackagedRuntimeEnvironment({ isPackaged: true, resourcesPath, env: {}, directoryExists: () => true })).to.deep.equal({
            QAAP_DESKTOP: '1',
            QAAP_SKIP_AUTH: '1',
            QAAP_AGENT_PREVIEW_TOOLS: '1',
            QAAP_CLOUD_HANDOFF: '1',
            QAAP_PLUGINS: '1',
            QAAP_GITHUB_CLIENT_ID: QAAP_PACKAGED_GITHUB_CLIENT_ID,
            THEIA_DEFAULT_PLUGINS: `local-dir:${pluginsDirectory}`
        });
    });

    it('turns the plugin marketplace on by default, and leaves an explicit QAAP_PLUGINS value alone', () => {
        expect(resolveQaapPackagedRuntimeEnvironment({ isPackaged: true, resourcesPath, env: {}, directoryExists: () => false }).QAAP_PLUGINS).to.equal('1');
        expect(resolveQaapPackagedRuntimeEnvironment({ isPackaged: true, resourcesPath, env: { QAAP_PLUGINS: '0' }, directoryExists: () => false })).to.not.have.property('QAAP_PLUGINS');
        expect(resolveQaapPackagedRuntimeEnvironment({ isPackaged: true, resourcesPath, env: { QAAP_PLUGINS: '1' }, directoryExists: () => false })).to.not.have.property('QAAP_PLUGINS');
    });

    it('does not turn the plugin marketplace on for a development run', () => {
        expect(resolveQaapPackagedRuntimeEnvironment({ isPackaged: false, resourcesPath, env: {}, directoryExists: () => true })).to.not.have.property('QAAP_PLUGINS');
    });

    it('does not point at a plugins folder that is not there', () => {
        const additions = resolveQaapPackagedRuntimeEnvironment({ isPackaged: true, resourcesPath, env: {}, directoryExists: () => false });
        expect(additions).to.not.have.property('THEIA_DEFAULT_PLUGINS');
    });

    it('never overrides a variable the operator already set', () => {
        const additions = resolveQaapPackagedRuntimeEnvironment({
            isPackaged: true,
            resourcesPath,
            env: { QAAP_DESKTOP: 'true', QAAP_SKIP_AUTH: '0', QAAP_AGENT_PREVIEW_TOOLS: '0', QAAP_CLOUD_HANDOFF: '0', QAAP_PLUGINS: '0', QAAP_GITHUB_CLIENT_ID: 'own', THEIA_DEFAULT_PLUGINS: 'local-dir:/custom' },
            directoryExists: () => true
        });
        expect(additions).to.deep.equal({});
    });

    it('applies the additions to the given environment object', () => {
        const env: NodeJS.ProcessEnv = {};
        applyQaapPackagedRuntimeEnvironment({ isPackaged: true, resourcesPath, env, directoryExists: () => true });
        expect(env.QAAP_DESKTOP).to.equal('1');
        expect(env.QAAP_SKIP_AUTH).to.equal('1');
        expect(env.QAAP_AGENT_PREVIEW_TOOLS).to.equal('1');
        expect(env.QAAP_CLOUD_HANDOFF).to.equal('1');
        expect(env.QAAP_PLUGINS).to.equal('1');
    });
});
