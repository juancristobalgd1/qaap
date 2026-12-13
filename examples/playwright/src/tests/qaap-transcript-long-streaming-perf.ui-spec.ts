// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect, test, type Page } from '@playwright/test';
import { TheiaAppLoader } from '../theia-app-loader';
import { TheiaWorkspace } from '../theia-workspace';
import { QAAP_WORK_HUB_PERF_PROBE_SESSION_KEY } from '../qaap-work-hub-perf-probe-support';
import * as path from 'path';

const MOBILE_VIEWPORT = { width: 375, height: 812 };
const SAMPLE_FILES = path.join(path.resolve(__dirname, '../../src/tests/resources'), 'sample-files1');

interface TranscriptPerfSample {
    readonly durationMs: number;
    readonly frameCount: number;
    readonly droppedFrameCount: number;
    readonly maxFrameGapMs: number;
    readonly longTaskCount: number;
    readonly longTaskDurationMs: number;
    readonly longTaskEntries: readonly { readonly startTime: number; readonly duration: number }[];
    readonly maxTickCallMs: number;
    readonly p95TickCallMs: number;
    readonly slowTickCount: number;
    readonly renderedRowCount: number;
    readonly virtualized: boolean;
    readonly initialTranscriptRenderMetrics?: Record<string, number | boolean>;
    readonly transcriptRenderMetrics: Record<string, number | boolean>;
    readonly usedJsHeapSize?: number;
}

interface TranscriptViewportSample {
    readonly scrollTop: number;
    readonly rowIds: readonly string[];
    readonly visibleRows: readonly { readonly id: string; readonly top: number }[];
}

async function dismissMobileTutorial(page: Page): Promise<void> {
    const skip = page.locator('button').filter({ hasText: /^skip$/i }).first();
    if (await skip.count()) {
        await skip.click();
    }
}

async function enableWorkHubPerfProbe(page: Page): Promise<void> {
    await page.evaluate((key: string) => {
        window.sessionStorage.setItem(key, '1');
    }, QAAP_WORK_HUB_PERF_PROBE_SESSION_KEY);
    await page.reload({ waitUntil: 'domcontentloaded' });
}

async function waitForWorkHubPerfProbe(page: Page): Promise<void> {
    await expect.poll(async () => page.evaluate(
        key => typeof window.__qaapWorkHubPerfProbe !== 'undefined'
            && window.sessionStorage.getItem(key) === '1',
        QAAP_WORK_HUB_PERF_PROBE_SESSION_KEY,
    ), { timeout: 60_000 }).toBe(true);
}

async function flushAnimationFrames(page: Page, frames = 3): Promise<void> {
    await page.evaluate(async (count: number) => {
        for (let i = 0; i < count; i++) {
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        }
    }, frames);
}

async function waitForStableTranscriptLayout(page: Page): Promise<TranscriptViewportSample> {
    return page.evaluate(async () => {
        const scroller = document.querySelector<HTMLElement>(
            '.theia-mobile-agent-transcript.theia-mod-virtual-scroll',
        );
        if (!scroller) {
            throw new Error('Virtual transcript scroller is unavailable');
        }
        const read = (): TranscriptViewportSample => {
            const bounds = scroller.getBoundingClientRect();
            const rows = [...scroller.querySelectorAll<HTMLElement>('[data-transcript-message-id]')];
            return {
                scrollTop: Math.round(scroller.scrollTop * 100) / 100,
                rowIds: rows.map(row => row.getAttribute('data-transcript-message-id') ?? ''),
                visibleRows: rows.flatMap(row => {
                    const rect = row.getBoundingClientRect();
                    const id = row.getAttribute('data-transcript-message-id');
                    return id && rect.bottom > bounds.top && rect.top < bounds.bottom
                        ? [{ id, top: Math.round(rect.top * 100) / 100 }]
                        : [];
                }),
            };
        };

        let previous = '';
        let stableFrames = 0;
        let sample = read();
        // Wait on actual layout frames so ResizeObserver and virtual row measurements can settle.
        for (let frame = 0; frame < 240 && stableFrames < 3; frame++) {
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
            sample = read();
            const signature = JSON.stringify(sample);
            stableFrames = signature === previous ? stableFrames + 1 : 0;
            previous = signature;
        }
        if (stableFrames < 3) {
            throw new Error('Virtual transcript layout did not stabilize');
        }
        return sample;
    });
}

async function measureTranscriptStreaming(page: Page, ticks: number, intervalMs: number): Promise<TranscriptPerfSample> {
    return page.evaluate(async ({ ticks: tickCount, interval }: { ticks: number; interval: number }) => {
        const api = window.__qaapWorkHubPerfProbe;
        api?.resetMetrics();

        const frameGaps: number[] = [];
        let lastFrameAt = performance.now();
        let frameHandle = 0;
        let running = true;
        const sampleFrame = (now: number): void => {
            if (!running) {
                return;
            }
            frameGaps.push(now - lastFrameAt);
            lastFrameAt = now;
            frameHandle = requestAnimationFrame(sampleFrame);
        };

        let longTaskCount = 0;
        let longTaskDurationMs = 0;
        const longTaskEntries: { startTime: number; duration: number }[] = [];
        const longTaskObserver = typeof PerformanceObserver !== 'undefined'
            && PerformanceObserver.supportedEntryTypes.includes('longtask')
            ? new PerformanceObserver(list => {
                for (const entry of list.getEntries()) {
                    longTaskCount++;
                    longTaskDurationMs += entry.duration;
                    longTaskEntries.push({ startTime: entry.startTime, duration: entry.duration });
                }
            })
            : undefined;
        longTaskObserver?.observe({ type: 'longtask', buffered: false });
        frameHandle = requestAnimationFrame(sampleFrame);

        const startedAt = performance.now();
        const tickDurations: number[] = [];
        for (let tick = 0; tick < tickCount; tick++) {
            const tickStartedAt = performance.now();
            api?.tickLongTranscriptForProbe({ charsPerTick: 180 });
            tickDurations.push(performance.now() - tickStartedAt);
            await new Promise<void>(resolve => window.setTimeout(resolve, interval));
        }
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        const durationMs = performance.now() - startedAt;

        running = false;
        cancelAnimationFrame(frameHandle);
        longTaskObserver?.disconnect();

        const metrics = api?.getMetrics();
        const memory = (performance as Performance & {
            memory?: { readonly usedJSHeapSize?: number };
        }).memory;
        const sortedTickDurations = [...tickDurations].sort((left, right) => left - right);
        const p95TickIndex = Math.min(sortedTickDurations.length - 1, Math.floor(sortedTickDurations.length * 0.95));
        return {
            durationMs,
            frameCount: frameGaps.length,
            droppedFrameCount: frameGaps.filter(gap => gap > 50).length,
            maxFrameGapMs: frameGaps.length > 0 ? Math.max(...frameGaps) : 0,
            longTaskCount,
            longTaskDurationMs,
            longTaskEntries,
            maxTickCallMs: tickDurations.length > 0 ? Math.max(...tickDurations) : 0,
            p95TickCallMs: sortedTickDurations.length > 0 ? sortedTickDurations[p95TickIndex] : 0,
            slowTickCount: tickDurations.filter(duration => duration > 16.7).length,
            renderedRowCount: document.querySelectorAll('[data-transcript-message-id]').length,
            virtualized: document.querySelector('.theia-mobile-agent-transcript.theia-mod-virtual-scroll') !== null,
            transcriptRenderMetrics: metrics?.transcriptRenderMetrics ?? {},
            usedJsHeapSize: memory?.usedJSHeapSize,
        };
    }, { ticks, interval: intervalMs });
}

test.describe('@qaap-mobile Transcript long-streaming performance', () => {

    test.use({ viewport: MOBILE_VIEWPORT });

    test('measures a virtualized long transcript under intense streaming', async ({ playwright, browser }) => {
        const ws = new TheiaWorkspace([SAMPLE_FILES]);
        const app = await TheiaAppLoader.load({ playwright, browser }, ws);
        await app.waitForShellAndInitialized();
        await enableWorkHubPerfProbe(app.page);
        await app.waitForShellAndInitialized();
        await dismissMobileTutorial(app.page);
        await expect(app.page.locator('.theia-mobile-projects-sticky-composer-input')).toBeVisible({ timeout: 60_000 });
        await waitForWorkHubPerfProbe(app.page);

        await app.page.evaluate(() => {
            window.__qaapWorkHubPerfProbe?.renderLongTranscriptForProbe({
                messageCount: 160,
                charsPerMessage: 1000,
            });
        });
        await expect(app.page.locator('[data-qaap-perf-probe="1"] > .theia-mobile-agent-transcript')).toHaveCount(1, { timeout: 15_000 });
        await flushAnimationFrames(app.page, 5);

        const initialTranscriptRenderMetrics = await app.page.evaluate(() =>
            window.__qaapWorkHubPerfProbe?.getMetrics().transcriptRenderMetrics ?? {},
        );
        const sample = await measureTranscriptStreaming(app.page, 160, 8);
        const report = { ...sample, initialTranscriptRenderMetrics };
        console.log(`[qaap-perf] transcript long-streaming ${JSON.stringify(report)}`);
        await test.info().attach('qaap-transcript-long-streaming-perf.json', {
            body: JSON.stringify(report, undefined, 2),
            contentType: 'application/json',
        });

        expect(sample.virtualized).toBe(true);
        expect(sample.renderedRowCount).toBeGreaterThan(0);
        expect(sample.transcriptRenderMetrics.render_patch_last_agent ?? 0).toBeGreaterThan(0);
        expect(initialTranscriptRenderMetrics.render_full ?? 0).toBeGreaterThan(0);

        const transcriptScroller = app.page.locator('.theia-mobile-agent-transcript.theia-mod-virtual-scroll');
        await expect(transcriptScroller).toHaveCount(1);
        const bottomPosition = await waitForStableTranscriptLayout(app.page);
        const scrollerBox = await transcriptScroller.boundingBox();
        expect(scrollerBox).not.toBeNull();
        await app.page.mouse.move(
            scrollerBox!.x + scrollerBox!.width / 2,
            scrollerBox!.y + scrollerBox!.height / 2,
        );
        // Use native wheel scrolling to exercise the reader's actual upward-scroll path.
        await app.page.mouse.wheel(0, -360);
        const readingPosition = await waitForStableTranscriptLayout(app.page);
        const scrollerIsScrolled = await transcriptScroller.evaluate(element => (element as HTMLElement).scrollTop > 0);
        expect(scrollerIsScrolled).toBe(true);

        const overlap = readingPosition.rowIds.filter(id => bottomPosition.rowIds.includes(id));
        expect(overlap.length).toBeGreaterThan(0);
        const numericIndexes = readingPosition.rowIds.map(id => Number(id.split('-').at(-1)));
        expect(numericIndexes.every(Number.isFinite)).toBe(true);
        expect(numericIndexes).toEqual([...numericIndexes].sort((left, right) => left - right));
        expect(readingPosition.visibleRows.length).toBeGreaterThan(0);

        const readingRowId = readingPosition.visibleRows[Math.floor(readingPosition.visibleRows.length / 2)]!.id;
        await app.page.evaluate(({ messageId }) => {
            const scroller = document.querySelector<HTMLElement>(
                '.theia-mobile-agent-transcript.theia-mod-virtual-scroll',
            );
            const anchor = [...(scroller?.querySelectorAll<HTMLElement>('[data-transcript-message-id]') ?? [])]
                .find(row => row.getAttribute('data-transcript-message-id') === messageId);
            if (!anchor) {
                throw new Error(`Reading row ${messageId} was not mounted`);
            }
            (window as Window & { __qaapTranscriptReadingAnchor?: HTMLElement }).__qaapTranscriptReadingAnchor = anchor;
            window.__qaapWorkHubPerfProbe?.resetMetrics();
            window.__qaapWorkHubPerfProbe?.tickLongTranscriptForProbe({ charsPerTick: 180 });
        }, { messageId: readingRowId });

        const afterDelta = await waitForStableTranscriptLayout(app.page);
        const afterDeltaIndexes = afterDelta.rowIds.map(id => Number(id.split('-').at(-1)));
        expect(afterDeltaIndexes.every(Number.isFinite)).toBe(true);
        expect(afterDeltaIndexes).toEqual([...afterDeltaIndexes].sort((left, right) => left - right));
        const stabilityEvidence = await app.page.evaluate(({ messageId }) => {
            const anchor = (window as Window & { __qaapTranscriptReadingAnchor?: HTMLElement }).__qaapTranscriptReadingAnchor;
            const liveAnchor = [...document.querySelectorAll<HTMLElement>('[data-transcript-message-id]')]
                .find(row => row.getAttribute('data-transcript-message-id') === messageId);
            const metrics = window.__qaapWorkHubPerfProbe?.getMetrics().transcriptRenderMetrics ?? {};
            const top = liveAnchor?.getBoundingClientRect().top;
            delete (window as Window & { __qaapTranscriptReadingAnchor?: HTMLElement }).__qaapTranscriptReadingAnchor;
            return {
                sameNode: !!anchor && anchor === liveAnchor && anchor.isConnected,
                top: top === undefined ? undefined : Math.round(top * 100) / 100,
                renderPatchLastAgent: metrics.render_patch_last_agent ?? 0,
            };
        }, {
            messageId: readingRowId,
        });
        expect(stabilityEvidence.sameNode).toBe(true);
        expect(stabilityEvidence.top).toBeDefined();
        expect(Math.abs(stabilityEvidence.top! - readingPosition.visibleRows.find(row => row.id === readingRowId)!.top)).toBeLessThanOrEqual(1);
        expect(stabilityEvidence.renderPatchLastAgent).toBeGreaterThan(0);

        const transcriptStabilityEvidence = {
            scrolledUp: scrollerIsScrolled,
            overlapRowIds: overlap,
            domRowIdsAfterScroll: readingPosition.rowIds,
            readingRowId,
            readingRowTopBeforeDelta: readingPosition.visibleRows.find(row => row.id === readingRowId)!.top,
            domRowIdsAfterDelta: afterDelta.rowIds,
            readingRowTopAfterDelta: stabilityEvidence.top,
            sameReadingNodeAfterDelta: stabilityEvidence.sameNode,
            renderPatchLastAgent: stabilityEvidence.renderPatchLastAgent,
        };
        await test.info().attach('qaap-transcript-scroll-stability.json', {
            body: JSON.stringify(transcriptStabilityEvidence, undefined, 2),
            contentType: 'application/json',
        });

        await app.page.close();
    });
});
