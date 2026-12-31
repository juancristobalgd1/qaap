/********************************************************************************
 * Copyright (C) 2022 TypeFox and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the Eclipse Public License v. 2.0 which is available at
 * http://www.eclipse.org/legal/epl-2.0.
 *
 * This Source Code may also be made available under the following Secondary
 * Licenses when the conditions for such availability set forth in the Eclipse
 * Public License v. 2.0 are satisfied: GNU General Public License, version 2
 * with the GNU Classpath Exception which is available at
 * https://www.gnu.org/software/classpath/license.html.
 *
 * SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
 ********************************************************************************/

// Default imports resolve to the real Node module objects. With `esModuleInterop`, a namespace
// import (`import * as http`) is a read-only copy with getter-only properties, and the
// `Object.assign(http, …)` patches below would throw "Cannot set property … which has only a getter".
import http from 'http';
import https from 'https';
import tls from 'tls';

import {
    createHttpPatch,
    createProxyResolver,
    createTlsPatch,
    loadSystemCertificates,
    Log,
    LogLevel,
    ProxyAgentParams,
    ProxySupportSetting,
    ResolveProxyWithRequest,
} from '@vscode/proxy-agent';
import { PreferenceRegistryExtImpl } from '../../plugin/preference-registry.js';
import { WorkspaceExtImpl } from '../../plugin/workspace.js';
import Module, { syncBuiltinESMExports } from 'node:module';

export function connectProxyResolver(workspaceExt: WorkspaceExtImpl, configProvider: PreferenceRegistryExtImpl): void {
    const params = createPluginHostProxyAgentParams(workspaceExt, configProvider);
    const resolveProxy = createProxyResolver(params);
    const lookup = createPatchedModules(params, resolveProxy.resolveProxyWithRequest);
    configureModuleLoading(lookup);
}

export function createPluginHostProxyAgentParams(
    workspaceExt: WorkspaceExtImpl,
    configProvider: PreferenceRegistryExtImpl
): ProxyAgentParams {
    const log: Log = {
        trace: () => undefined,
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
    };
    const params: ProxyAgentParams = {
        resolveProxy: async url => workspaceExt.resolveProxy(url),
        getProxyURL: () => configProvider.getConfiguration('http').get<string>('proxy'),
        getProxySupport: () => configProvider.getConfiguration('http').get<ProxySupportSetting>('proxySupport') ?? 'override',
        getNoProxyConfig: () => configProvider.getConfiguration('http').get<string[]>('noProxy') ?? [],
        isAdditionalFetchSupportEnabled: () => false,
        isWebSocketPatchEnabled: () => false,
        addCertificatesV1: () => !!configProvider.getConfiguration('http').get<boolean>('systemCertificates'),
        addCertificatesV2: () => false,
        loadSystemCertificatesFromNode: () => true,
        loadAdditionalCertificates: () => loadSystemCertificates(params),
        log,
        getLogLevel: () => LogLevel.Off,
        proxyResolveTelemetry: () => { },
        isUseHostProxyEnabled: () => true,
        env: process.env,
    };
    return params;
}

interface PatchedModules {
    http: typeof http;
    https: typeof https;
    tls: typeof tls;
}

function createPatchedModules(params: ProxyAgentParams, resolveProxy: ResolveProxyWithRequest): PatchedModules {
    const patchedModules = {
        http: Object.assign(http, createHttpPatch(params, http, resolveProxy)),
        https: Object.assign(https, createHttpPatch(params, https, resolveProxy)),
        tls: Object.assign(tls, createTlsPatch(params, tls))
    };
    // Updates the named exports of the patched modules for ES modules, e.g. plugins that are ES modules.
    syncBuiltinESMExports();
    return patchedModules;
}

function configureModuleLoading(lookup: PatchedModules): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const node_module: any = Module;
    const original = node_module._load;
    node_module._load = function (request: string): typeof tls | typeof http | typeof https {
        if (request === 'tls') {
            return lookup.tls;
        }

        if (request !== 'http' && request !== 'https') {
            return original.apply(this, arguments);
        }

        // Create a shallow copy of the http(s) module to work around extensions that apply changes to the modules
        // See for more info: https://github.com/microsoft/vscode/issues/93167
        return { ...lookup[request] };
    };
}
