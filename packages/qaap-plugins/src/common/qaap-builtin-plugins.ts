// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QAAP_PLUGIN_ID_SEPARATOR } from './qaap-plugin-types';
import {
    QAAP_BROWSER_PLUGIN_ID,
    QAAP_BROWSER_PLUGIN_NAME,
    QAAP_BUILTIN_MARKETPLACE,
    QAAP_DIVE_PLUGIN_ID,
    QAAP_DIVE_PLUGIN_NAME,
} from './qaap-browser-plugin';

/** Plugin name of Qaaq Devices: iOS Simulator and Android Emulator for agents and the live Device panel. */
export const QAAP_BUILTIN_DEVICES_PLUGIN_NAME = 'qaaq-devices';

/** Stable plugin id of Qaaq Devices (`qaaq-devices@qaaq-builtin`). */
export const QAAP_BUILTIN_DEVICES_PLUGIN_ID = `${QAAP_BUILTIN_DEVICES_PLUGIN_NAME}${QAAP_PLUGIN_ID_SEPARATOR}${QAAP_BUILTIN_MARKETPLACE}`;

/** Exclusive group of the built-in browser drivers: enabling one disables the others of the same group. */
export type QaapBuiltinPluginExclusiveGroup = 'browser-driver';

/** Static description of one built-in plugin that ships with Qaaq and can be toggled per owner. */
export interface QaapBuiltinPluginDescriptor {
    readonly id: string;
    readonly name: string;
    readonly displayName: string;
    /** English default; the node layer localizes it. */
    readonly description: string;
    readonly defaultEnabled: boolean;
    /** Built-ins sharing a group are mutually exclusive when enabled. Built-ins without a group are independent. */
    readonly exclusiveGroup?: QaapBuiltinPluginExclusiveGroup;
    /** Codicon class shown next to the plugin in the marketplace. */
    readonly codicon: string;
    /** File extension of the bundled icon in `src/icons/qaaq-builtin/`. */
    readonly iconExtension: 'png' | 'svg';
    readonly keywords: readonly string[];
    /** MCP servers the plugin contributes, shown in its details. */
    readonly mcpServers: readonly string[];
}

const BROWSER_KEYWORDS: readonly string[] = ['browser', 'preview', 'playwright', 'automation', 'skydive', 'qaaqdive', 'flow'];

/** Every built-in plugin, in catalog order. Browser drivers keep their group; Devices is independent. */
export const QAAP_BUILTIN_PLUGINS: readonly QaapBuiltinPluginDescriptor[] = [
    {
        id: QAAP_BROWSER_PLUGIN_ID,
        name: QAAP_BROWSER_PLUGIN_NAME,
        displayName: 'Qaaq Browser',
        description: 'Drives Qaaq\'s integrated Preview browser for agents (snapshots, navigation, clicks, JS evaluation, console logs, and visual verification). Disable or switch to QaaqDive while keeping the Preview tab and dev server running.',
        defaultEnabled: true,
        exclusiveGroup: 'browser-driver',
        codicon: 'codicon-browser',
        iconExtension: 'png',
        keywords: BROWSER_KEYWORDS,
        mcpServers: ['qaaq-browser'],
    },
    {
        id: QAAP_DIVE_PLUGIN_ID,
        name: QAAP_DIVE_PLUGIN_NAME,
        displayName: 'QaaqDive',
        description: 'Instant, zero-turn browser automation driver for Qaaq\'s integrated Preview. Lets the active harness chain multi-step flows (goto, fill, click, select, press, scroll, wait, assert) in a single call using semantic target labels and Qaaq\'s live cursor — no voice or external apps.',
        defaultEnabled: false,
        exclusiveGroup: 'browser-driver',
        codicon: 'codicon-browser',
        iconExtension: 'png',
        keywords: BROWSER_KEYWORDS,
        mcpServers: ['qaaqdive'],
    },
    {
        id: QAAP_BUILTIN_DEVICES_PLUGIN_ID,
        name: QAAP_BUILTIN_DEVICES_PLUGIN_NAME,
        displayName: 'Qaaq Devices',
        description: 'Instant, single-turn iOS Simulator and Android Emulator driver (DeviceDive): live Device panel plus zero-screenshot multi-step flows (device_flow) using semantic labels.',
        defaultEnabled: true,
        codicon: 'codicon-device-mobile',
        iconExtension: 'png',
        keywords: ['device', 'simulator', 'emulator', 'ios', 'android', 'mobile', 'flow', 'devicedive', 'qaaqdive'],
        mcpServers: [],
    },
];

/** Finds the built-in descriptor of a plugin id, or `undefined` when the id is not a built-in. */
export function findQaapBuiltinPlugin(id: string): QaapBuiltinPluginDescriptor | undefined {
    return QAAP_BUILTIN_PLUGINS.find(plugin => plugin.id === id);
}

export function isQaapBuiltinPluginId(id: string): boolean {
    return findQaapBuiltinPlugin(id) !== undefined;
}

/** The other built-in plugins of the same exclusive group as `id`; empty when `id` has no group. */
export function qaapBuiltinExclusiveSiblingIds(id: string): string[] {
    const group = findQaapBuiltinPlugin(id)?.exclusiveGroup;
    if (!group) {
        return [];
    }
    return QAAP_BUILTIN_PLUGINS
        .filter(plugin => plugin.exclusiveGroup === group && plugin.id !== id)
        .map(plugin => plugin.id);
}
