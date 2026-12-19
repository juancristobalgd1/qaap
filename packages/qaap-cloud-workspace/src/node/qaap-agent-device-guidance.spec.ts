// *****************************************************************************
// Copyright (C) 2026 Qaap and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QAAP_AGENT_DEVICE_GUIDANCE, buildQaapAgentMcpGuidance } from './qaap-agent-delegation-launch';

type ToolPlan = Parameters<typeof buildQaapAgentMcpGuidance>[3];

describe('device guidance gating (buildQaapAgentMcpGuidance)', () => {

    it('is included when the device toolset is granted and there is no catalog mode', () => {
        expect(buildQaapAgentMcpGuidance(['device'])).to.contain(QAAP_AGENT_DEVICE_GUIDANCE);
    });

    it('is included when the device toolset is hot in the catalog plan', () => {
        const plan = { access: 'catalog', hot: ['device'] } as unknown as ToolPlan;
        expect(buildQaapAgentMcpGuidance(['device'], undefined, undefined, plan)).to.contain(QAAP_AGENT_DEVICE_GUIDANCE);
    });

    it('is left out when the device toolset is cold (on demand): its rules come with qaaq_tools describe', () => {
        const plan = { access: 'catalog', hot: ['delegate'] } as unknown as ToolPlan;
        expect(buildQaapAgentMcpGuidance(['device', 'delegate'], undefined, undefined, plan)).to.not.contain(QAAP_AGENT_DEVICE_GUIDANCE);
    });

    it('is never added without the device toolset', () => {
        expect(buildQaapAgentMcpGuidance(['delegate'])).to.not.contain(QAAP_AGENT_DEVICE_GUIDANCE);
    });
});
