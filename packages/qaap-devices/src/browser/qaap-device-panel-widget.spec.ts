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
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import {
    QAAP_WORK_HUB_ATTACH_COMPOSER_IMAGES_COMMAND,
    type QaapAttachComposerImageAttachment
} from '@theia/qaap-shared-core/lib/common/qaap-preview-feedback-context';
import type * as WidgetModule from './qaap-device-panel-widget';
import type { QaapDeviceInputRequest, QaapDeviceSessionInfo } from '../common/qaap-device-protocol';

describe('QaapDevicePanelWidget helpers & interactions', () => {
    let disableJSDOM: (() => void) | undefined;
    let mod: typeof WidgetModule;

    before(() => {
        disableJSDOM = enableJSDOM();
        if (typeof (globalThis as { DragEvent?: unknown }).DragEvent === 'undefined') {
            (globalThis as { DragEvent?: unknown }).DragEvent = window.Event;
        }
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('ignore-styles');
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        mod = require('./qaap-device-panel-widget') as typeof WidgetModule;
    });

    after(() => {
        disableJSDOM?.();
    });

    it('builds the expected Terminal log streaming command for iOS and Android', () => {
        expect(mod.buildDeviceLogsCommand({
            platform: 'ios',
            deviceId: '5766B994-5500-4522-84F5-BD5BAC2B9630'
        })).to.equal('xcrun simctl spawn 5766B994-5500-4522-84F5-BD5BAC2B9630 log stream --level=info');

        expect(mod.buildDeviceLogsCommand({
            platform: 'android',
            deviceId: 'Qaaq_Phone',
            serial: 'emulator-5554'
        })).to.equal('adb -s emulator-5554 logcat');

        expect(mod.buildDeviceLogsCommand({
            platform: 'android',
            deviceId: 'Qaaq_Phone'
        }, 'emulator-5556')).to.equal('adb -s emulator-5556 logcat');

        expect(mod.buildDeviceLogsCommand({
            platform: 'android',
            deviceId: 'Qaaq_Phone'
        })).to.equal(undefined);
    });

    it('extracts dropped package paths from Electron getPathForFile, legacy file.path, or file:// URIs', () => {
        const fakeFile = { name: 'Demo.app', path: '/Users/dev/Demo.app' } as unknown as File;
        expect(mod.extractDroppedPackagePath(
            { files: [fakeFile] as unknown as FileList, getData: () => '' },
            () => '/Users/dev/FromElectron.app'
        )).to.equal('/Users/dev/FromElectron.app');

        expect(mod.extractDroppedPackagePath(
            { files: [fakeFile] as unknown as FileList, getData: () => '' }
        )).to.equal('/Users/dev/Demo.app');

        expect(mod.extractDroppedPackagePath(
            { files: [] as unknown as FileList, getData: type => type === 'text/uri-list' ? 'file:///Users/dev/My%20App.apk\n' : '' }
        )).to.equal('/Users/dev/My App.apk');
    });

    it('detects editable and interactive keyboard targets so direct typing never hijacks inputs or buttons', () => {
        const input = document.createElement('input');
        const textarea = document.createElement('textarea');
        const button = document.createElement('button');
        const iconInsideButton = document.createElement('i');
        button.appendChild(iconInsideButton);
        const tab = document.createElement('div');
        tab.setAttribute('role', 'tab');
        const div = document.createElement('div');
        expect(mod.isEditableKeyboardTarget(input)).to.equal(true);
        expect(mod.isEditableKeyboardTarget(textarea)).to.equal(true);
        expect(mod.isEditableKeyboardTarget(button)).to.equal(true);
        expect(mod.isEditableKeyboardTarget(iconInsideButton)).to.equal(true);
        expect(mod.isEditableKeyboardTarget(tab)).to.equal(true);
        expect(mod.isEditableKeyboardTarget(div)).to.equal(false);
    });

    it('forwards direct typing with debounce, Enter, Backspace, paste, click-outside menu close, and 1-click attach to chat', async () => {
        const inputs: QaapDeviceInputRequest[] = [];
        const attachedCommands: Array<{ id: string; args: unknown[] }> = [];
        const terminalCommands: Array<{ title: string; command: string }> = [];
        const installedPaths: string[] = [];

        const session: QaapDeviceSessionInfo = {
            sessionId: 's-1',
            conversationId: 'qaaq-device-panel',
            hostId: 'local',
            deviceId: 'IOS-UDID-1',
            platform: 'ios',
            name: 'iPhone 17',
            bootedByQaaq: false,
            openedAt: Date.now()
        };

        const widget = new mod.QaapDevicePanelWidget();
        Object.assign(widget, {
            client: {
                config: async () => ({ enabled: true, platforms: [] }),
                list: async () => ({ enabled: true, hosts: [], devices: [], open: [session] }),
                input: async (req: QaapDeviceInputRequest) => { inputs.push(req); },
                screenshot: async () => ({
                    deviceId: session.deviceId,
                    image: { data: 'aGVsbG8=', mimeType: 'image/png' as const }
                }),
                listApps: async () => ({ deviceId: session.deviceId, apps: [{ id: 'com.example.app', name: 'Demo' }] }),
                appAction: async () => undefined,
                installApp: async (req: { deviceId: string; path: string }) => {
                    installedPaths.push(req.path);
                    return { deviceId: req.deviceId, installed: true, appName: 'Demo.app' };
                },
                streamUrl: (id: string) => `/stream?deviceId=${id}`
            },
            commands: {
                executeCommand: async (id: string, ...args: unknown[]) => {
                    attachedCommands.push({ id, args });
                    return true;
                }
            },
            config: { enabled: true, platforms: [] },
            openSessions: [session],
            selectedDeviceId: session.deviceId
        });
        widget.setTerminalRunner(async (title, command) => {
            terminalCommands.push({ title, command });
            return true;
        });

        try {
            // 1. Direct typing batches consecutive keys and flushes with Enter.
            const keyEvent = (key: string, target: EventTarget = widget.node): KeyboardEvent => ({
                key,
                target,
                metaKey: false,
                ctrlKey: false,
                altKey: false,
                isComposing: false,
                preventDefault: () => undefined
            } as unknown as KeyboardEvent);

            widget['onNodeKeyDown'](keyEvent('h'));
            widget['onNodeKeyDown'](keyEvent('i'));
            widget['onNodeKeyDown'](keyEvent('!'));
            widget['onNodeKeyDown'](keyEvent('Backspace')); // removes buffered '!'
            widget['onNodeKeyDown'](keyEvent('Enter')); // flushes 'hi' with submit: true
            await widget['directInputQueue'];
            expect(inputs).to.deep.equal([
                { deviceId: 'IOS-UDID-1', kind: 'text', text: 'hi', submit: true }
            ]);

            // Empty buffer Backspace forwards key: 'backspace'.
            widget['onNodeKeyDown'](keyEvent('Backspace'));
            await widget['directInputQueue'];
            expect(inputs[1]).to.deep.equal({ deviceId: 'IOS-UDID-1', kind: 'key', key: 'backspace' });

            // Typing inside an <input> is NOT forwarded.
            const inputEl = document.createElement('input');
            widget['onNodeKeyDown'](keyEvent('z', inputEl));
            await new Promise(resolve => setTimeout(resolve, mod.QAAP_DEVICE_DIRECT_TYPE_DEBOUNCE_MS + 30));
            await widget['directInputQueue'];
            expect(inputs).to.have.length(2);

            // Paste forwards clipboard plain text.
            widget['onNodePaste']({
                target: widget.node,
                clipboardData: { getData: () => 'pasted-token' },
                preventDefault: () => undefined
            } as unknown as ClipboardEvent);
            await widget['directInputQueue'];
            expect(inputs[2]).to.deep.equal({ deviceId: 'IOS-UDID-1', kind: 'text', text: 'pasted-token' });

            // 2. Click outside closes activeMenu.
            widget['activeMenu'] = 'apps';
            const outside = document.createElement('div');
            widget['onDocumentPointerDown']({ target: outside } as unknown as PointerEvent);
            expect(widget['activeMenu']).to.equal(undefined);

            // 3. Attach screenshot to chat invokes QAAP_WORK_HUB_ATTACH_COMPOSER_IMAGES_COMMAND with PNG payload.
            widget['onAttachScreenshotToChat']();
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(attachedCommands).to.have.length(1);
            expect(attachedCommands[0].id).to.equal(QAAP_WORK_HUB_ATTACH_COMPOSER_IMAGES_COMMAND);
            const [attachments] = attachedCommands[0].args as [QaapAttachComposerImageAttachment[]];
            expect(attachments).to.have.length(1);
            expect(attachments[0].mimeType).to.equal('image/png');
            expect(attachments[0].data).to.equal('aGVsbG8=');

            // 4. View logs in Terminal runs simctl log stream.
            widget['onViewLogsInTerminal']();
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(terminalCommands).to.deep.equal([{
                title: 'Logs · iPhone 17',
                command: 'xcrun simctl spawn IOS-UDID-1 log stream --level=info'
            }]);

            // 5. Drag-and-drop .app installs on iOS.
            widget['onFrameDrop']({
                preventDefault: () => undefined,
                dataTransfer: {
                    files: [{ name: 'Demo.app', path: '/tmp/Demo.app' }],
                    getData: () => ''
                }
            } as unknown as import('@theia/core/shared/react').DragEvent<HTMLDivElement>);
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(installedPaths).to.deep.equal(['/tmp/Demo.app']);
        } finally {
            widget['clearTransientTimers']();
        }
    });
});
