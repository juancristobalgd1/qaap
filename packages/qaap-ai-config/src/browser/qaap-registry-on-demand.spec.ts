// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
let disableJSDOM = enableJSDOM();
try {
    FrontendApplicationConfigProvider.get();
} catch {
    FrontendApplicationConfigProvider.set({});
}

import { expect } from 'chai';
import { Container, interfaces } from '@theia/core/shared/inversify';
import { Emitter, ILogger, MessageService, PreferenceService } from '@theia/core';
import { MockLogger } from '@theia/core/lib/common/test/mock-logger';
import { RegistryAutoUpdatePolicy } from '@theia/ai-registry/lib/browser/auto-update/registry-auto-update-policy';
import { ContextMenuRenderer } from '@theia/core/lib/browser/context-menu-renderer';
import { PluginRegistryEntryResolver, PluginRegistryEntryResolverImpl } from '@theia/ai-registry/lib/common/plugin/plugin-registry-entry-resolver';
import { HoverService } from '@theia/core/lib/browser';
import { BaseWidget } from '@theia/core/lib/browser/widgets/widget';
import { WidgetManager } from '@theia/core/lib/browser/widget-manager';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { Widget } from '@theia/core/shared/@lumino/widgets';
import { BackendRequestService, RequestContext } from '@theia/core/shared/@theia/request';
import { MCPServerInstallDialogFactory } from '@theia/ai-mcp/lib/browser/mcp-server-install-dialog';
import { MCP_SERVERS_PREF } from '@theia/ai-mcp/lib/common/mcp-preferences';
import { AIRegistryConfiguration } from '@theia/ai-registry/lib/common/ai-registry-configuration';
import { MCPRegistryEntryResolver, MCPRegistryEntryResolverImpl } from '@theia/ai-registry/lib/common/mcp/mcp-registry-entry-resolver';
import { SkillRegistryEntryResolver, SkillRegistryEntryResolverImpl } from '@theia/ai-registry/lib/common/skill/skill-registry-entry-resolver';
import { RegistryFetchService } from '@theia/ai-registry/lib/common/registry-fetch-service';
import { RegistrySearchFilter } from '@theia/ai-registry/lib/common/registry-search-filter';
import { MCPExtensionsContribution } from '@theia/ai-registry/lib/browser/mcp/mcp-extensions-contribution';
import { MCPInstallService, MCPInstallServiceImpl } from '@theia/ai-registry/lib/browser/mcp/mcp-install-service';
import { SkillInstallService } from '@theia/ai-registry/lib/browser/skill/skill-install-service';
import { SkillInstallClientImpl } from '@theia/ai-registry/lib/browser/skill/skill-install-client';
import { MCPServerEditor } from '@theia/ai-mcp/lib/browser/mcp-server-editor';
import { VSXExtensionsContribution } from '@theia/vsx-registry/lib/browser/vsx-extensions-contribution';
import { VSXExtensionsSearchModel } from '@theia/vsx-registry/lib/browser/vsx-extensions-search-model';
import { QaapRegistryFetchService } from './qaap-registry-fetch-service';
import { QaapRegistryDemand } from './qaap-registry-on-demand';
import { QaapMcpExtensionsContribution, QaapSkillExtensionsContribution } from './qaap-registry-extensions-contributions';
import { QaapMcpRegistryUiBridge } from './qaap-mcp-registry-ui-bridge';

disableJSDOM();

function catalog(version: string): string {
    return JSON.stringify({
        mcp: [{
            serverId: 'io.example/server', name: 'Server', description: 'd', mcpRegistryVerified: true,
            approvals: [{ organizationId: 'o', date: '2026-01-01', version, installConfigs: [{ config: { servers: { example: { command: 'npx' } } } }] }]
        }],
        skills: []
    });
}

/** Each request stays pending until the test answers it. */
class FakeRequests {
    readonly pending: { respond(version: string, status?: number): Promise<void>; fail(): Promise<void> }[] = [];
    count = 0;

    request(options: { url: string }): Promise<RequestContext> {
        this.count++;
        return new Promise((resolve, reject) => this.pending.push({
            respond: (version, status = 200) => {
                resolve({ url: options.url, res: { headers: {}, statusCode: status }, buffer: new TextEncoder().encode(catalog(version)) });
                return settle();
            },
            fail: () => {
                reject(new Error('connection dropped'));
                return settle();
            }
        }));
    }

    next(): FakeRequests['pending'][number] {
        return this.pending.shift()!;
    }
}

function settle(): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, 0));
}

describe('AI registry catalog loading', () => {

    before(() => disableJSDOM = enableJSDOM());
    after(() => disableJSDOM());

    let requests: FakeRequests;
    let widgets: Widget[];
    let preferences: Record<string, unknown>;
    let calls: string[];
    let container: Container;

    beforeEach(() => {
        requests = new FakeRequests();
        widgets = [];
        preferences = {};
        calls = [];
        container = new Container();
        const value = (id: interfaces.ServiceIdentifier<unknown>, fake: unknown) => container.bind(id).toConstantValue(fake);
        const single = <T>(id: interfaces.Newable<T>) => container.bind(id).toSelf().inSingletonScope();
        value(BackendRequestService, requests);
        single(AIRegistryConfiguration);
        container.bind(MCPRegistryEntryResolver).to(MCPRegistryEntryResolverImpl).inSingletonScope();
        container.bind(SkillRegistryEntryResolver).to(SkillRegistryEntryResolverImpl).inSingletonScope();
        container.bind(PluginRegistryEntryResolver).to(PluginRegistryEntryResolverImpl).inSingletonScope();
        value(ContextMenuRenderer, {});
        single(QaapRegistryFetchService);
        container.bind(RegistryFetchService).toService(QaapRegistryFetchService);
        value(WidgetManager, { onDidCreateWidget: new Emitter<unknown>().event, getWidgets: () => widgets });
        single(QaapRegistryDemand);
        value(PreferenceService, {
            get: (key: string, fallback: unknown) => preferences[key] ?? fallback,
            onPreferenceChanged: () => ({ dispose: () => undefined })
        });
        value(MCPServerEditor, {});
        value(RegistryAutoUpdatePolicy, { getMode: () => 'off' });
        single(MCPInstallServiceImpl);
        container.bind(MCPInstallService).toService(MCPInstallServiceImpl);
        single(RegistrySearchFilter);
        value(HoverService, {});
        value(MCPServerInstallDialogFactory, () => undefined);
        value(SkillInstallService, {
            listInstalledSkills: async () => { calls.push('listInstalledSkills'); return []; },
            classifyInstalledSkill: () => ({ kind: 'installed-user-added' })
        });
        value(MessageService, {});
        value(WindowService, {});
        const never = new Emitter<void>().event;
        value(SkillInstallClientImpl, { onDidChangeInstalledSkills: never, onDidStopWatching: never });
        container.bind(ILogger).to(MockLogger).inSingletonScope();
        value(VSXExtensionsContribution, { openView: async () => { calls.push('openView'); } });
        value(VSXExtensionsSearchModel, { query: '' });
        single(QaapMcpExtensionsContribution);
        single(QaapSkillExtensionsContribution);
        single(MCPExtensionsContribution);
        single(QaapMcpRegistryUiBridge);
    });

    afterEach(() => widgets.forEach(widget => widget.dispose()));

    const fetchService = () => container.get(QaapRegistryFetchService);
    const version = async (promise = fetchService().getEntries()) => (await promise)[0].version;

    function extensionsView(): Widget {
        // A Theia widget, like the real view: its `isVisible` is a flag set only after the message hooks ran.
        const widget = new BaseWidget();
        Widget.attach(widget, document.body);
        widget.hide();
        widgets.push(widget);
        return widget;
    }

    async function load(value = '1'): Promise<void> {
        const entries = fetchService().getEntries();
        await requests.next().respond(value);
        await entries;
    }

    it('downloads once for callers that ask while the first request is in flight', async () => {
        const all = Promise.all([fetchService().getEntries(), fetchService().getEntries(), fetchService().getSkillEntries()]);
        await settle();
        expect(requests.count).to.equal(1);
        await requests.next().respond('1');
        await all;
        await fetchService().getEntries();
        expect(requests.count).to.equal(1);
    });

    it('bypasses the cache and an older in-flight request on refresh, and never goes back to older data', async () => {
        const first = fetchService().getEntries();
        const refresh = fetchService().getEntries(true);
        const otherRefresh = fetchService().getSkillEntries(true);
        expect(requests.count).to.equal(2);
        const [older, newer] = [requests.next(), requests.next()];
        await newer.respond('new');
        await older.respond('old');
        expect(await version(refresh)).to.equal('new');
        expect(await version(first)).to.equal('new');
        await otherRefresh;
        expect(await version()).to.equal('new');
        const again = fetchService().getEntries(true);
        expect(requests.count).to.equal(3);
        await requests.next().respond('newest');
        expect(await version(again)).to.equal('newest');
    });

    it('does not cache a failed request, and a failed refresh keeps the catalog', async () => {
        for (const fail of [() => requests.next().fail(), () => requests.next().respond('x', 503)]) {
            const attempt = fetchService().getEntries().then(() => 'resolved', () => 'rejected');
            await fail();
            expect(await attempt).to.equal('rejected');
            expect(fetchService().hasFailed()).to.equal(true);
        }
        await load('1');
        expect(fetchService().hasFailed()).to.equal(false);
        const refresh = fetchService().getEntries(true).then(() => 'resolved', () => 'rejected');
        await requests.next().fail();
        expect(await refresh).to.equal('rejected');
        expect(fetchService().isLoaded()).to.equal(true);
        expect(fetchService().hasFailed()).to.equal(false);
    });

    it('downloads nothing while the bridge only exists, and loads when awaited', async () => {
        const bridge = container.get(QaapMcpRegistryUiBridge);
        await settle();
        expect(requests.count).to.equal(0);
        const ready = bridge.ready();
        await requests.next().respond('1');
        await ready;
        expect(bridge.hasServer('io.example/server')).to.equal(true);
        expect(bridge.getInstallEntry('io.example/server')?.localName).to.equal('example');
    });

    it('retries in ready() after a failed download', async () => {
        const bridge = container.get(QaapMcpRegistryUiBridge);
        const failed = bridge.ready();
        await requests.next().fail();
        await failed;
        expect(bridge.getInstallEntry('io.example/server')).to.equal(undefined);
        const retried = bridge.ready();
        await requests.next().respond('1');
        await retried;
        expect(bridge.hasServer('io.example/server')).to.equal(true);
    });

    it('opens the view before the catalog arrives and then focuses the server', async () => {
        const bridge = container.get(QaapMcpRegistryUiBridge);
        const opened = bridge.openRegistry('io.example/server');
        await settle();
        expect(calls).to.deep.equal(['openView']);
        await requests.next().respond('1');
        await opened;
        expect(container.get(VSXExtensionsSearchModel).query).to.equal('io.example/server');
    });

    it('downloads nothing for a hidden Extensions view', async () => {
        preferences[MCP_SERVERS_PREF] = { example: { command: 'npx' } };
        extensionsView();
        expect([...await container.get(QaapMcpExtensionsContribution).resolveInstalled()]).to.have.length(0);
        expect([...await container.get(QaapSkillExtensionsContribution).resolveInstalled()]).to.have.length(0);
        expect(requests.count).to.equal(0);
        expect(calls).to.deep.equal([]);
    });

    it('loads once when the view is shown, without holding back the section, then lists what upstream lists', async () => {
        preferences[MCP_SERVERS_PREF] = { example: { command: 'npx' } };
        const view = extensionsView();
        const mcp = container.get(QaapMcpExtensionsContribution);
        const skills = container.get(QaapSkillExtensionsContribution);
        let changes = 0;
        mcp.onDidChange(() => changes++);
        view.show();
        await settle();
        expect(changes).to.be.greaterThan(0);

        expect([...await mcp.resolveInstalled()]).to.have.length(0);
        expect([...await skills.resolveInstalled()]).to.have.length(0);
        expect(requests.count).to.equal(1);
        const before = changes;
        await requests.next().respond('1');
        expect(changes).to.be.greaterThan(before);

        const upstream = container.get(MCPExtensionsContribution);
        const rows = async (source: MCPExtensionsContribution) =>
            [...await source.resolveInstalled()].map(element => JSON.stringify(element, ['server', 'name', 'entry', 'serverId', 'state', 'kind']));
        expect(await rows(mcp)).to.have.length(1).and.to.deep.equal(await rows(upstream));
        expect(requests.count).to.equal(1);
    });

    it('renders what upstream renders offline once the download failed, retrying the request', async () => {
        preferences[MCP_SERVERS_PREF] = { example: { command: 'npx', registryMetadata: { serverId: 'gone' } } };
        extensionsView().show();
        const mcp = container.get(QaapMcpExtensionsContribution);
        let changes = 0;
        mcp.onDidChange(() => changes++);
        expect([...await mcp.resolveInstalled()]).to.have.length(0);
        await requests.next().fail();
        expect(changes).to.equal(1);
        const stale = mcp.resolveInstalled();
        await requests.next().fail();
        expect([...await stale]).to.have.length(1);
        expect(changes).to.equal(1);
        expect(requests.count).to.equal(2);
    });

});
