// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type * as Dockerode from 'dockerode';
import { QaapToolchainVolumeCleaner } from './qaap-toolchain-volume-cleaner';

describe('QaapToolchainVolumeCleaner', () => {

    const NOW = Date.parse('2026-12-23T20:00:00Z');
    const OLD = '2026-12-01T10:00:00+01:00';
    const toolchain = { 'com.qaap.agent-toolchain': 'true', 'com.qaap.managed': 'true' };

    let namespace: string | undefined;
    beforeEach(() => {
        namespace = process.env.QAAP_DOCKER_NAMESPACE;
        delete process.env.QAAP_DOCKER_NAMESPACE;
    });
    afterEach(() => {
        if (namespace === undefined) {
            delete process.env.QAAP_DOCKER_NAMESPACE;
        } else {
            process.env.QAAP_DOCKER_NAMESPACE = namespace;
        }
    });

    it('removes only old toolchain volumes of this namespace that nothing uses', async () => {
        const removed: string[] = [];
        const docker = {
            listVolumes: async () => ({
                Volumes: [
                    { Name: 'old', Labels: toolchain, CreatedAt: OLD },
                    { Name: 'current', Labels: toolchain, CreatedAt: OLD },
                    { Name: 'mounted', Labels: toolchain, CreatedAt: OLD },
                    { Name: 'today', Labels: toolchain, CreatedAt: '2026-12-23T10:00:00Z' },
                    { Name: 'undated', Labels: toolchain },
                    { Name: 'staging', Labels: { ...toolchain, 'com.qaap.namespace': 'stg' }, CreatedAt: OLD },
                    // The daemon filters by label; a volume without it is kept even if it is listed.
                    { Name: 'user-data', Labels: {}, CreatedAt: OLD },
                    { Name: 'older', Labels: toolchain, CreatedAt: OLD },
                ],
            }),
            getVolume: (name: string) => ({
                remove: async () => {
                    if (name === 'mounted') {
                        throw Object.assign(new Error('volume is in use'), { statusCode: 409 });
                    }
                    removed.push(name);
                },
            }),
        } as unknown as Dockerode;
        const result = await new QaapToolchainVolumeCleaner(volume => volume === 'current').clean(docker, NOW);
        expect(removed).to.deep.equal(['old', 'older']);
        expect(result).to.deep.equal({ removed: 2, kept: 6 });
    });
});
