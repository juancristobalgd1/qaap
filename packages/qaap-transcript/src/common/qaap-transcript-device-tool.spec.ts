// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    formatQaapTranscriptDeviceToolDetail,
    parseQaapTranscriptDeviceScreenshotId,
    parseQaapTranscriptDeviceToolOperation,
} from './qaap-transcript-device-tool';

describe('qaap-transcript-device-tool', () => {

    it('recognizes the device tools under every harness naming, and nothing else', () => {
        expect(parseQaapTranscriptDeviceToolOperation('qaaq_262cafde1e00d889_device_screenshot')).to.equal('screenshot');
        expect(parseQaapTranscriptDeviceToolOperation('mcp__qaaq-1a2b__device_run')).to.equal('run');
        expect(parseQaapTranscriptDeviceToolOperation('device_open')).to.equal('open');
        expect(parseQaapTranscriptDeviceToolOperation('Bash')).to.equal(undefined);
        expect(parseQaapTranscriptDeviceToolOperation('my_device_runner')).to.equal(undefined);
        expect(parseQaapTranscriptDeviceToolOperation(undefined)).to.equal(undefined);
    });

    it('reads the kept screenshot id from the text result', () => {
        const id = '0c9d2a5e-7f3b-4c1d-9e8a-1b2c3d4e5f60';
        expect(parseQaapTranscriptDeviceScreenshotId(JSON.stringify({ deviceId: 'X', screenshotId: id }, undefined, 2))).to.equal(id);
        expect(parseQaapTranscriptDeviceScreenshotId('{"deviceId":"X"}')).to.equal(undefined);
        expect(parseQaapTranscriptDeviceScreenshotId('{"screenshotId":"../../etc/passwd-aaaaaaaaaaaaaaaaaaaaa"}')).to.equal(undefined);
    });

    it('formats a short detail from the arguments', () => {
        expect(formatQaapTranscriptDeviceToolDetail('run', '{"args":["press","@e4","--settle"]}')).to.equal('press @e4 --settle');
        expect(formatQaapTranscriptDeviceToolDetail('open', '{"platform":"ios"}')).to.equal('open ios');
        expect(formatQaapTranscriptDeviceToolDetail('screenshot', '{}')).to.equal('screenshot');
        expect(formatQaapTranscriptDeviceToolDetail('run', 'not json')).to.equal('run');
    });

    it('recognizes device_flow and device_find under every harness naming', () => {
        expect(parseQaapTranscriptDeviceToolOperation('qaaq_262cafde1e00d889_device_flow')).to.equal('flow');
        expect(parseQaapTranscriptDeviceToolOperation('mcp__qaaq-1a2b__device_find')).to.equal('find');
        expect(parseQaapTranscriptDeviceToolOperation('my_device_flower')).to.equal(undefined);
    });

    it('formats a device_flow as its steps and a device_find as its query', () => {
        const args = JSON.stringify({
            steps: [{ op: 'open', app: 'Settings' }, { op: 'tap', target: 'General' }, { op: 'wait', selector: 'label="Save"' }, { op: 'home' }],
        });
        expect(formatQaapTranscriptDeviceToolDetail('flow', args)).to.equal('open Settings → tap General → wait label="Save" → home');
        expect(formatQaapTranscriptDeviceToolDetail('flow', 'not json')).to.equal('flow');
        expect(formatQaapTranscriptDeviceToolDetail('find', '{"query":"Wi-Fi"}')).to.equal('find Wi-Fi');
        expect(formatQaapTranscriptDeviceToolDetail('find', '{}')).to.equal('find');
        const long = JSON.stringify({ steps: Array.from({ length: 30 }, () => ({ op: 'tap', target: 'A very long label of an element' })) });
        const detail = formatQaapTranscriptDeviceToolDetail('flow', long);
        expect(detail.length).to.equal(160);
        expect(detail.endsWith('…')).to.equal(true);
    });
});
