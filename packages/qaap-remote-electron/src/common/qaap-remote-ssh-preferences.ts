// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { PreferenceContribution, PreferenceSchema } from '@theia/core/lib/common/preferences/preference-schema';

/** Shows "Open SSH server…" in the project picker of the desktop app. */
export const QAAP_REMOTE_SSH_ENABLED_PREFERENCE = 'qaap.remote.ssh.enabled';

export const QaapRemoteSshPreferenceSchema: PreferenceSchema = {
    properties: {
        [QAAP_REMOTE_SSH_ENABLED_PREFERENCE]: {
            type: 'boolean',
            default: true,
            description: nls.localize(
                'qaap/remote/ssh/enabled',
                'Show "Open SSH server…" in the project picker, which lists the hosts of your SSH config and opens the chosen one in a new window. Desktop app only.'
            )
        }
    }
};

export const QaapRemoteSshPreferenceContribution: PreferenceContribution = { schema: QaapRemoteSshPreferenceSchema };
