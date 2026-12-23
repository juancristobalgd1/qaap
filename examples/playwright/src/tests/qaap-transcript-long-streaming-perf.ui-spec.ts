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
    readonly lastMessageVisible: boolean;
    readonly lastMessageContainsLatestDelta: boolean;
}

interface TranscriptViewportSample {
    readonly scrollTop: number;
    readonly rows: readonly { readonly index: number; readonly id: string; readonly top: number; readonly visible: boolean }[];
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
            const rows = [...scroller.querySelectorAll<HTMLElement>('[data-virtual-index][data-transcript-message-id]')];
            return {
                scrollTop: Math.round(scroller.scrollTop * 100) / 100,
                rows: rows.map(row => {
                    const rect = row.getBoundingClientRect();
                    return {
                        index: Number(row.getAttribute('data-virtual-index')),
                        id: row.getAttribute('data-transcript-message-id') ?? '',
                        top: Math.round(rect.top * 100) / 100,
                        visible: rect.bottom > bounds.top && rect.top < bounds.bottom,
                    };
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

interface TranscriptStreamBelowReader {
    readonly row: { readonly index: number; readonly id: string; readonly top: number };
    readonly deltas: readonly { readonly scrollTop: number; readonly top: number; readonly indexes: readonly number[] }[];
    readonly metrics: Record<string, number | boolean>;
}

/** Streams into the last answer while the reader is higher up: what they read must not move, nor be rebuilt. */
async function streamBelowReader(page: Page, reading: TranscriptViewportSample, deltaCount: number): Promise<TranscriptStreamBelowReader> {
    const row = reading.rows.find(candidate => candidate.visible && candidate.index < reading.rows.at(-1)!.index)!;
    expect(row, 'a visible historical transcript row must be mounted').toBeDefined();
    const node = await page.evaluateHandle((index: number) =>
        document.querySelector<HTMLElement>(`.theia-mobile-agent-transcript.theia-mod-virtual-scroll [data-virtual-index="${index}"]`),
    row.index);
    expect(await node.evaluate(element => element instanceof HTMLElement),
        'the selected historical row must still be mounted when its node is captured').toBe(true);
    await page.evaluate(() => window.__qaapWorkHubPerfProbe?.resetMetrics());
    const readMetrics = (): Promise<Record<string, number | boolean>> => page.evaluate(() =>
        window.__qaapWorkHubPerfProbe?.getMetrics().transcriptRenderMetrics ?? {});
    const deltas: { scrollTop: number; top: number; indexes: number[] }[] = [];
    for (let delta = 0; delta < deltaCount; delta++) {
        await page.evaluate(() => window.__qaapWorkHubPerfProbe?.tickLongTranscriptForProbe({ charsPerTick: 180 }));
        const position = await waitForStableTranscriptLayout(page);
        expect((await readMetrics()).render_patch_last_agent ?? 0, `streaming delta ${delta + 1} must patch the live transcript`).toBeGreaterThan(delta);
        const evidence = await node.evaluate(element => ({
            sameNode: element instanceof HTMLElement && element.isConnected,
            top: element instanceof HTMLElement ? element.getBoundingClientRect().top : Number.NaN,
        }));
        expect(evidence.sameNode, `historical row ${row.id} must remain mounted`).toBe(true);
        expect(Math.abs(evidence.top - row.top), 'historical row must stay within one pixel').toBeLessThanOrEqual(1);
        const indexes = position.rows.map(candidate => candidate.index);
        expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
        expect(new Set(indexes).size).toBe(indexes.length);
        deltas.push({ scrollTop: position.scrollTop, top: Math.round(evidence.top * 100) / 100, indexes });
    }
    await node.dispose();
    return { row: { index: row.index, id: row.id, top: row.top }, deltas, metrics: await readMetrics() };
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
        const scroller = document.querySelector<HTMLElement>('.theia-mobile-agent-transcript.theia-mod-virtual-scroll');
        const lastMessage = scroller?.querySelector<HTMLElement>('[data-transcript-message-id="transcript-probe-message-159"]');
        const scrollerBounds = scroller?.getBoundingClientRect();
        const lastMessageBounds = lastMessage?.getBoundingClientRect();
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
            lastMessageVisible: !!scrollerBounds && !!lastMessageBounds
                && lastMessageBounds.bottom > scrollerBounds.top && lastMessageBounds.top < scrollerBounds.bottom,
            lastMessageContainsLatestDelta: lastMessage?.textContent.includes('Stream chunk 160') ?? false,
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
        // Exercise real upward scrolling on a moderate transcript before the long final
        // streaming row is created by the benchmark.
        await app.page.evaluate(() => {
            window.__qaapWorkHubPerfProbe?.renderLongTranscriptForProbe({ messageCount: 160, charsPerMessage: 180 });
        });
        await flushAnimationFrames(app.page, 5);
        const transcriptScroller = app.page.locator('.theia-mobile-agent-transcript.theia-mod-virtual-scroll');
        await expect(transcriptScroller).toHaveCount(1);
        const initialPosition = await waitForStableTranscriptLayout(app.page);
        const scrollerBox = await transcriptScroller.boundingBox();
        expect(scrollerBox, 'virtual transcript scroller must have visible geometry').not.toBeNull();
        expect(scrollerBox!.width).toBeGreaterThan(0);
        expect(scrollerBox!.height).toBeGreaterThan(0);
        const wheelPoint = { x: scrollerBox!.x + scrollerBox!.width / 2, y: scrollerBox!.y + scrollerBox!.height / 2 };
        const wheelHitsScroller = await app.page.evaluate(({ x, y }) => {
            const scroller = document.querySelector<HTMLElement>('.theia-mobile-agent-transcript.theia-mod-virtual-scroll');
            return !!scroller && scroller.contains(document.elementFromPoint(x, y));
        }, wheelPoint);
        expect(wheelHitsScroller, 'native wheel target must be inside the transcript scroller').toBe(true);
        await app.page.mouse.move(wheelPoint.x, wheelPoint.y);
        // A conversation opens at its last turn. Scroll down natively to the very end first, then move
        // up by more than the overscan (480 px), so the window has to mount earlier rows.
        await app.page.mouse.wheel(0, 3600);
        const detachedPosition = await waitForStableTranscriptLayout(app.page);
        expect(detachedPosition.scrollTop).toBeGreaterThan(initialPosition.scrollTop + 1);
        await app.page.mouse.wheel(0, -900);
        const readingPosition = await waitForStableTranscriptLayout(app.page);
        expect(readingPosition.scrollTop).toBeLessThan(detachedPosition.scrollTop - 1);
        const initiallyMountedIndexes = detachedPosition.rows.map(row => row.index);
        const readingIndexes = readingPosition.rows.map(row => row.index);
        expect(initiallyMountedIndexes.every(Number.isFinite)).toBe(true);
        expect(readingIndexes.every(Number.isFinite)).toBe(true);
        expect(initiallyMountedIndexes.length).toBeGreaterThan(0);
        expect(readingIndexes.length).toBeGreaterThan(0);
        expect(readingIndexes).toEqual([...readingIndexes].sort((a, b) => a - b));
        expect(new Set(readingIndexes).size).toBe(readingIndexes.length);
        expect(readingIndexes[0]).toBeLessThan(initiallyMountedIndexes[0]!);
        expect(readingIndexes.filter(index => initiallyMountedIndexes.includes(index)).length, 'the two virtual windows must overlap').toBeGreaterThan(0);

        // The answer that grows is still mounted below the reader (within the overscan).
        const nearTail = await streamBelowReader(app.page, readingPosition, 2);
        expect(nearTail.metrics.render_patch_last_agent_append_missing_row ?? 0).toBe(0);
        // Farther up it is not mounted any more: the other path of a streaming patch.
        await app.page.mouse.wheel(0, -900);
        const farPosition = await waitForStableTranscriptLayout(app.page);
        expect(farPosition.scrollTop).toBeLessThan(readingPosition.scrollTop - 1);
        const farFromTail = await streamBelowReader(app.page, farPosition, 2);
        expect(farFromTail.metrics.render_patch_last_agent_append_missing_row ?? 0).toBeGreaterThan(0);
        await app.page.evaluate(() => {
            const scroller = document.querySelector<HTMLElement>('.theia-mobile-agent-transcript.theia-mod-virtual-scroll');
            if (!scroller) {
                throw new Error('Virtual transcript scroller is unavailable at the end of the history deltas');
            }
            scroller.scrollTop = scroller.scrollHeight;
        });
        const tailPosition = await waitForStableTranscriptLayout(app.page);
        const latestHistorical = await app.page.evaluate(() => {
            const element = document.querySelector<HTMLElement>('[data-transcript-message-id="transcript-probe-message-159"]');
            const scroller = element?.closest<HTMLElement>('.theia-mobile-agent-transcript.theia-mod-virtual-scroll');
            const bounds = scroller?.getBoundingClientRect();
            const row = element?.getBoundingClientRect();
            return {
                text: element?.textContent ?? '',
                visible: !!bounds && !!row && row.bottom > bounds.top && row.top < bounds.bottom,
            };
        });
        expect(latestHistorical.text).toContain('Stream chunk 4');
        expect(latestHistorical.visible, 'the remounted latest message must be visible at the tail').toBe(true);
        expect(tailPosition.rows.some(row => row.id === 'transcript-probe-message-159' && row.visible)).toBe(true);
        await test.info().attach('qaap-transcript-scroll-stability.json', {
            body: JSON.stringify({
                initialPosition,
                detachedPosition,
                readingPosition,
                nearTail,
                farFromTail,
            }, undefined, 2),
            contentType: 'application/json',
        });

        await app.page.evaluate(() => window.__qaapWorkHubPerfProbe?.renderLongTranscriptForProbe({ messageCount: 160, charsPerMessage: 1000 }));
        await flushAnimationFrames(app.page, 5);
        await app.page.evaluate(() => {
            const scroller = document.querySelector<HTMLElement>('.theia-mobile-agent-transcript.theia-mod-virtual-scroll');
            if (!scroller) {
                throw new Error('Virtual transcript scroller is unavailable before the streaming benchmark');
            }
            scroller.scrollTop = scroller.scrollHeight;
        });
        const benchmarkTail = await waitForStableTranscriptLayout(app.page);
        expect(benchmarkTail.rows.some(row => row.id === 'transcript-probe-message-159' && row.visible),
            'the benchmark must start with the final streaming message visible').toBe(true);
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
        expect(sample.lastMessageVisible, 'the final message must remain visible during streaming measurement').toBe(true);
        expect(sample.lastMessageContainsLatestDelta).toBe(true);
        expect(
            Number(sample.transcriptRenderMetrics.render_patch_last_agent_in_place ?? 0)
            + Number(sample.transcriptRenderMetrics.render_patch_last_agent_replace ?? 0),
            'visible streaming deltas must patch or replace the mounted final row',
        ).toBeGreaterThan(0);
        expect(initialTranscriptRenderMetrics.render_full ?? 0).toBeGreaterThan(0);

        // Plain text should keep patching the already mounted row. Capture its identity
        // across every synchronous delta so a replace-and-remount regression is visible.
        await app.page.evaluate(() => {
            window.__qaapWorkHubPerfProbe?.renderLongTranscriptForProbe({
                messageCount: 160,
                charsPerMessage: 1000,
                plainText: true,
            });
            const scroller = document.querySelector<HTMLElement>('.theia-mobile-agent-transcript.theia-mod-virtual-scroll');
            if (scroller) {
                scroller.scrollTop = scroller.scrollHeight;
            }
        });
        await expect(app.page.locator('[data-transcript-message-id="transcript-probe-message-159"]')).toBeVisible();
        const plainTextTail = await waitForStableTranscriptLayout(app.page);
        expect(plainTextTail.rows.some(row => row.id === 'transcript-probe-message-159' && row.visible),
            'the plain text streaming row must be visible before deltas begin').toBe(true);
        await app.page.evaluate(() => window.__qaapWorkHubPerfProbe?.resetMetrics());
        const plainTextStreaming = await app.page.evaluate(() => {
            const api = window.__qaapWorkHubPerfProbe;
            const row = document.querySelector('[data-transcript-message-id="transcript-probe-message-159"]');
            if (!api || !row) {
                throw new Error('Plain text transcript row is unavailable');
            }
            let identityPreserved = true;
            for (let tick = 0; tick < 20; tick++) {
                api.tickLongTranscriptForProbe({ charsPerTick: 180 });
                identityPreserved = identityPreserved && row.isConnected
                    && document.querySelector('[data-transcript-message-id="transcript-probe-message-159"]') === row;
            }
            return { identityPreserved, metrics: api.getMetrics().transcriptRenderMetrics };
        });
        console.log(`[qaap-perf] transcript plain-text-streaming ${JSON.stringify(plainTextStreaming)}`);
        expect(plainTextStreaming.identityPreserved, 'plain text streaming must preserve the visible row node').toBe(true);
        expect(plainTextStreaming.metrics.render_patch_last_agent_in_place ?? 0).toBeGreaterThan(0);
        expect(plainTextStreaming.metrics.render_patch_last_agent_replace ?? 0).toBe(0);
        await expect.poll(async () => app.page.locator('[data-transcript-message-id="transcript-probe-message-159"]')
            .textContent(), { timeout: 15_000 }).toContain('Stream chunk 20');

        await app.page.close();
    });
});
