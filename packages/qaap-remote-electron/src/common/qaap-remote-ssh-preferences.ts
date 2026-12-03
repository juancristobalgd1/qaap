// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { PreferenceContribution, PreferenceSchema } from '@theia/core/lib/common/preferences/preference-schema';

/** Shows the SSH "Servers" section in the Work Hub sidebar of the desktop app. */
export const QAAP_REMOTE_SSH_ENABLED_PREFERENCE = 'qaap.remote.ssh.enabled';

export const QaapRemoteSshPreferenceSchema: PreferenceSchema = {
    properties: {
        [QAAP_REMOTE_SSH_ENABLED_PREFERENCE]: {
            type: 'boolean',
            default: true,
            description: nls.localize(
                'qaap/remote/ssh/enabled',
                'List the hosts of your SSH config under Servers in the Work Hub sidebar, with a button that opens each one in a new window. Desktop app only.'
            )
        }
    }
};

export const QaapRemoteSshPreferenceContribution: PreferenceContribution = { schema: QaapRemoteSshPreferenceSchema };
