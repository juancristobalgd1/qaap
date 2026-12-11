// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as path from 'path';
import { archiveEntrySegments, isSamePath, isWithinDirectory } from './qaap-plugin-paths';

describe('qaap-plugin-paths', () => {

    describe('archiveEntrySegments', () => {

        it('splits a normalized archive path on the platform separator', () => {
            // What the archive extractor produces on Windows: segments joined with '\'.
            expect(archiveEntrySegments('top\\plugins\\demo\\SKILL.md', path.win32.sep))
                .to.deep.equal(['top', 'plugins', 'demo', 'SKILL.md']);
            expect(archiveEntrySegments('top/plugins/demo', path.posix.sep))
                .to.deep.equal(['top', 'plugins', 'demo']);
        });

        it('does not split a native Windows path on "/" alone', () => {
            // The bug: splitting the native form on '/' yields a single segment, so every entry looked outside the plugin.
            expect(archiveEntrySegments('top\\plugins\\demo', '/')).to.deep.equal(['top\\plugins\\demo']);
        });

        it('drops empty segments', () => {
            expect(archiveEntrySegments('top\\\\plugins\\', path.win32.sep)).to.deep.equal(['top', 'plugins']);
        });

        it('uses the current platform separator by default', () => {
            expect(archiveEntrySegments(['top', 'plugins'].join(path.sep))).to.deep.equal(['top', 'plugins']);
        });
    });

    describe('isWithinDirectory', () => {

        it('accepts a child, and the root itself by default, on win32 with any drive letter case', () => {
            const pathModule = path.win32;
            expect(isWithinDirectory('C:\\Users\\Runner\\cache', 'c:\\users\\runner\\cache\\alice\\x', { pathModule })).to.equal(true);
            expect(isWithinDirectory('C:\\cache', 'C:\\cache', { pathModule })).to.equal(true);
            expect(isWithinDirectory('C:\\cache', 'C:\\cache', { pathModule, includeRoot: false })).to.equal(false);
        });

        it('refuses a sibling that only shares the prefix, and an escape through "..", on win32', () => {
            const pathModule = path.win32;
            expect(isWithinDirectory('C:\\cache', 'C:\\cache2\\x', { pathModule })).to.equal(false);
            expect(isWithinDirectory('C:\\cache', 'C:\\cache\\..\\evil', { pathModule })).to.equal(false);
            expect(isWithinDirectory('C:\\cache', 'C:\\cache\\..cache\\x', { pathModule })).to.equal(true);
        });

        it('refuses another drive on win32', () => {
            expect(isWithinDirectory('C:\\cache', 'D:\\cache\\x', { pathModule: path.win32 })).to.equal(false);
        });

        it('keeps the same rules on POSIX', () => {
            const pathModule = path.posix;
            expect(isWithinDirectory('/srv/cache', '/srv/cache/alice', { pathModule })).to.equal(true);
            expect(isWithinDirectory('/srv/cache', '/srv/cache2/alice', { pathModule })).to.equal(false);
            expect(isWithinDirectory('/srv/cache', '/srv/Cache/alice', { pathModule })).to.equal(false);
            expect(isWithinDirectory('/srv/cache', '/srv/cache/../etc', { pathModule })).to.equal(false);
        });
    });

    describe('isSamePath', () => {

        it('compares case-insensitively on win32 only', () => {
            expect(isSamePath('C:\\Users\\Runner', 'c:\\users\\runner', path.win32)).to.equal(true);
            expect(isSamePath('/Users/Runner', '/users/runner', path.posix)).to.equal(false);
            expect(isSamePath('/Users/Runner', '/Users/Runner/', path.posix)).to.equal(true);
        });
    });
});
