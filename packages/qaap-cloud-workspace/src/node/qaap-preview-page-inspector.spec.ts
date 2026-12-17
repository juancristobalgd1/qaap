// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapPreviewPageInspector, resolveQaapPreviewViewport, type QaapPreviewResolvedViewport } from './qaap-preview-page-inspector';

interface FakePage {
    readonly sizes: { width: number; height: number }[];
    isClosed(): boolean;
    setViewportSize(size: { width: number; height: number }): Promise<void>;
}

function fakePage(): FakePage {
    const sizes: { width: number; height: number }[] = [];
    return {
        sizes,
        isClosed: () => false,
        setViewportSize: async size => { sizes.push(size); },
    };
}

/** Exposes the live-session plumbing without launching Chromium: a session is seeded with a fake page. */
class TestInspector extends QaapPreviewPageInspector {
    seed(key: string, origin: string, page: FakePage, viewport: QaapPreviewResolvedViewport): void {
        this.sessions.set(key, {
            key,
            origin,
            browser: undefined,
            context: undefined,
            page,
            cleanupEnv: async () => undefined,
            viewport,
            consoleEntries: [],
            lastUsedAt: Date.now(),
            idleTimer: setTimeout(() => undefined, 0),
        });
    }

    viewportOf(key: string): QaapPreviewResolvedViewport | undefined {
        return this.sessions.get(key)?.viewport;
    }

    ensure(key: string, baseUrl: string, viewport?: QaapPreviewResolvedViewport): Promise<unknown> {
        return this.ensureLiveSession(key, baseUrl, viewport);
    }
}

describe('qaap-preview-page-inspector viewport', () => {
    describe('resolveQaapPreviewViewport', () => {
        it('returns undefined when nothing is requested, so existing sessions keep their size', () => {
            expect(resolveQaapPreviewViewport({})).to.equal(undefined);
        });

        it('keeps the preset sizes without width and height', () => {
            expect(resolveQaapPreviewViewport({ viewport: 'desktop' })).to.deep.equal({ mode: 'desktop', width: 1280, height: 900 });
            expect(resolveQaapPreviewViewport({ viewport: 'mobile' })).to.deep.equal({ mode: 'mobile', width: 390, height: 844 });
        });

        it('lets an exact width and height win over the preset, keeping the preset mode', () => {
            expect(resolveQaapPreviewViewport({ width: 516, height: 601 })).to.deep.equal({ mode: 'desktop', width: 516, height: 601 });
            expect(resolveQaapPreviewViewport({ viewport: 'mobile', width: 516, height: 601 }))
                .to.deep.equal({ mode: 'mobile', width: 516, height: 601 });
        });

        it('ignores a lone width or height', () => {
            expect(resolveQaapPreviewViewport({ width: 516 })).to.equal(undefined);
            expect(resolveQaapPreviewViewport({ viewport: 'mobile', height: 601 })).to.deep.equal({ mode: 'mobile', width: 390, height: 844 });
        });
    });

    describe('live session resize', () => {
        let inspector: TestInspector;

        beforeEach(() => {
            inspector = new TestInspector();
        });

        afterEach(async () => {
            await inspector.dispose();
        });

        it('applies an exact size to an existing session', async () => {
            const page = fakePage();
            inspector.seed('s1', 'http://127.0.0.1:5173', page, { mode: 'desktop', width: 1280, height: 900 });
            await inspector.ensure('s1', 'http://127.0.0.1:5173/', resolveQaapPreviewViewport({ width: 516, height: 601 }));
            expect(page.sizes).to.deep.equal([{ width: 516, height: 601 }]);
            expect(inspector.viewportOf('s1')).to.deep.equal({ mode: 'desktop', width: 516, height: 601 });
        });

        it('does not resize when the session already has the requested size, or when nothing is requested', async () => {
            const page = fakePage();
            inspector.seed('s1', 'http://127.0.0.1:5173', page, { mode: 'desktop', width: 516, height: 601 });
            await inspector.ensure('s1', 'http://127.0.0.1:5173/', resolveQaapPreviewViewport({ width: 516, height: 601 }));
            await inspector.ensure('s1', 'http://127.0.0.1:5173/', resolveQaapPreviewViewport({}));
            expect(page.sizes).to.deep.equal([]);
        });

        it('goes back to the preset size when a preset is requested after an exact size', async () => {
            const page = fakePage();
            inspector.seed('s1', 'http://127.0.0.1:5173', page, { mode: 'desktop', width: 516, height: 601 });
            await inspector.ensure('s1', 'http://127.0.0.1:5173/', resolveQaapPreviewViewport({ viewport: 'desktop' }));
            expect(page.sizes).to.deep.equal([{ width: 1280, height: 900 }]);
        });
    });
});
