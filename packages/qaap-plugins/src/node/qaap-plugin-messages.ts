// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { QaapPluginErrorCode } from '../common/qaap-plugin-types';

/**
 * The user-facing text of every refusal (`theia/qaap-plugins/<key>`). The `error` code is the stable contract for
 * programs; the messages of the services are for logs and tests and are never passed through.
 */
export namespace QaapPluginMessages {
    export function of(code: QaapPluginErrorCode): string {
        switch (code) {
            case 'unauthorized':
                return nls.localize('theia/qaap-plugins/signIn', 'Sign in first.');
            case 'api-token':
                return nls.localize('theia/qaap-plugins/apiToken', 'API tokens cannot manage plugins; sign in with the browser.');
            case 'cross-site':
                return nls.localize('theia/qaap-plugins/crossSite', 'Cross-site request refused.');
            case 'json-required':
                return nls.localize('theia/qaap-plugins/jsonRequired', 'Send the request as application/json.');
            case 'not-found':
                return nls.localize('theia/qaap-plugins/notFound', 'Not found.');
            case 'marketplace-exists':
                return nls.localize('theia/qaap-plugins/marketplaceExists', 'A marketplace with that name is already added.');
            case 'reserved-name':
                return nls.localize('theia/qaap-plugins/reservedName', 'That marketplace cannot be added or removed.');
            case 'unsupported-host':
                return nls.localize('theia/qaap-plugins/unsupportedHost', 'Only GitHub repositories are supported for now.');
            case 'local-sources-disabled':
                return nls.localize('theia/qaap-plugins/localSourcesDisabled', 'Local directories can only be added on the desktop app.');
            case 'unsupported-source':
                return nls.localize('theia/qaap-plugins/unsupportedSource', 'This plugin comes from a source this build cannot install yet.');
            case 'invalid-manifest':
                return nls.localize('theia/qaap-plugins/invalidManifest', 'The plugin or marketplace manifest is not valid.');
            case 'name-mismatch':
                return nls.localize('theia/qaap-plugins/nameMismatch', 'The manifest declares another name than the marketplace.');
            case 'fetch-failed':
                return nls.localize('theia/qaap-plugins/fetchFailed', 'GitHub could not provide the repository right now.');
            case 'limit-exceeded':
                return nls.localize('theia/qaap-plugins/limitExceeded', 'The plugin is larger than the allowed limits.');
            case 'not-installed':
                return nls.localize('theia/qaap-plugins/notInstalled', 'This plugin is not installed.');
            case 'already-installed':
                return nls.localize('theia/qaap-plugins/alreadyInstalled', 'This plugin is already installed.');
            case 'invalid-archive':
                return nls.localize('theia/qaap-plugins/invalidArchive', 'The plugin archive could not be read safely.');
            case 'refresh-failed':
                return nls.localize('theia/qaap-plugins/refreshFailed', 'The marketplace could not be read. Try again later.');
            case 'invalid-input':
            default:
                return nls.localize('theia/qaap-plugins/invalidInput', 'The request is not valid.');
        }
    }
}
