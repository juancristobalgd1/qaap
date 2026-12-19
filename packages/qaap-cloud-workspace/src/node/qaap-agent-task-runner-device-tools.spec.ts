// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapDeviceServiceApi } from '@theia/qaap-devices/lib/common/qaap-device-protocol';
import { QAAP_BUILTIN_DEVICES_PLUGIN_ID } from '@theia/qaap-plugins/lib/common/qaap-builtin-plugins';
import type { QaapInstalledPluginsReader } from '@theia/qaap-plugins/lib/node/qaap-installed-plugins-reader';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';

describe('QaapAgentTaskRunner device tools gate', () => {

    interface WantsDeviceTools {
        wantsAgentDeviceTools(task: { ownerLogin?: string }): boolean;
    }

    function runnerWith(options: { enabled: boolean; disabledFor?: string[]; withReader?: boolean }): { wants: WantsDeviceTools; asked: string[] } {
        const asked: string[] = [];
        const runner = Object.create(QaapAgentTaskRunner.prototype) as QaapAgentTaskRunner;
        const devices = { isEnabled: (): boolean => options.enabled } as unknown as QaapDeviceServiceApi;
        const reader = options.withReader === false ? undefined : {
            isPluginEnabled: (owner: string | undefined, pluginId: string, defaultWhenUninstalled = false): boolean => {
                asked.push(`${owner}:${pluginId}:${defaultWhenUninstalled}`);
                return !(owner && options.disabledFor?.includes(owner));
            },
        } as unknown as QaapInstalledPluginsReader;
        Object.assign(runner, { devices, plugins: reader });
        return { wants: runner as unknown as WantsDeviceTools, asked };
    }

    it('gives no device tools when the device service is off, whatever the plugin says', () => {
        const { wants, asked } = runnerWith({ enabled: false });
        expect(wants.wantsAgentDeviceTools({ ownerLogin: 'alice' })).to.equal(false);
        expect(asked).to.deep.equal([]);
    });

    it('gives no device tools to an owner whose devices plugin is off', () => {
        const { wants, asked } = runnerWith({ enabled: true, disabledFor: ['bob'] });
        expect(wants.wantsAgentDeviceTools({ ownerLogin: 'bob' })).to.equal(false);
        expect(asked).to.deep.equal([`bob:${QAAP_BUILTIN_DEVICES_PLUGIN_ID}:true`]);
    });

    it('gives device tools to an owner whose devices plugin is on, asking for that owner', () => {
        const { wants, asked } = runnerWith({ enabled: true, disabledFor: ['bob'] });
        expect(wants.wantsAgentDeviceTools({ ownerLogin: 'alice' })).to.equal(true);
        expect(asked).to.deep.equal([`alice:${QAAP_BUILTIN_DEVICES_PLUGIN_ID}:true`]);
    });

    it('keeps the device tools on without a plugin reader, as the service alone decides', () => {
        const { wants } = runnerWith({ enabled: true, withReader: false });
        expect(wants.wantsAgentDeviceTools({ ownerLogin: 'bob' })).to.equal(true);
    });
});
