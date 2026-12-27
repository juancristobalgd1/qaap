// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as React from '@theia/core/shared/react';
import { MODE_DRAWS, resolvePreset, type OrbSize, type OrbState, type OrbTheme } from 'thinking-orbs';
import { QaapThinkingOrbTicker } from './qaap-thinking-orb-ticker';

export interface QaapThinkingOrbCanvasProps {
    readonly state: OrbState;
    readonly size: OrbSize;
    readonly speed: number;
    readonly paused: boolean;
    readonly theme: OrbTheme;
}

const ticker = new QaapThinkingOrbTicker();

const ARIA_LABELS: Record<OrbState, string> = {
    working: 'Working…',
    searching: 'Searching…',
    solving: 'Solving…',
    listening: 'Listening…',
    composing: 'Composing…',
    shaping: 'Shaping…',
};

/**
 * The orb of `thinking-orbs`, drawn with the library's own painters and presets. The library's
 * component redraws on every display frame (up to 120 a second); this one uses a shared ~33 fps loop
 * that runs only while the orb is on screen in a visible tab.
 */
export function QaapThinkingOrbCanvas({ state, size, speed, paused, theme }: QaapThinkingOrbCanvasProps): React.ReactElement {
    const ref = React.useRef<HTMLCanvasElement>(null);

    React.useEffect(() => {
        const canvas = ref.current;
        const context = canvas?.getContext('2d');
        if (!canvas || !context) {
            return undefined;
        }
        const ratio = Math.min(2, window.devicePixelRatio || 1);
        canvas.width = Math.round(size * ratio);
        canvas.height = Math.round(size * ratio);
        const preset = resolvePreset(state, size);
        const media = (query: string): MediaQueryList | undefined => window.matchMedia?.(query);
        const darkQuery = theme === 'auto' ? media('(prefers-color-scheme: dark)') : undefined;
        const motionQuery = media('(prefers-reduced-motion: reduce)');
        const paint = (time: number): void => {
            context.setTransform(ratio, 0, 0, ratio, 0, 0);
            context.clearRect(0, 0, size, size);
            const dark = theme === 'auto' ? darkQuery?.matches ?? true : theme === 'dark';
            MODE_DRAWS[preset.mode](context, size, time, dark, preset.opts);
        };
        const paintNow = (): void => paint(performance.now() / 1000 * preset.speed * speed);

        let unsubscribe: (() => void) | undefined;
        let onScreen = typeof IntersectionObserver === 'undefined';
        const stop = (): void => {
            unsubscribe?.();
            unsubscribe = undefined;
        };
        const update = (): void => {
            if (motionQuery?.matches) {
                stop();
                paint(0.6);
            } else if (paused || !onScreen || document.visibilityState === 'hidden') {
                stop();
            } else {
                unsubscribe ??= ticker.add(paintNow);
            }
        };

        if (motionQuery?.matches) {
            paint(0.6);
        } else {
            paintNow();
        }
        const intersection = typeof IntersectionObserver === 'undefined' ? undefined : new IntersectionObserver(entries => {
            onScreen = entries[entries.length - 1].isIntersecting;
            update();
        });
        intersection?.observe(canvas);
        document.addEventListener('visibilitychange', update);
        motionQuery?.addEventListener('change', update);
        darkQuery?.addEventListener('change', update);
        update();
        return () => {
            stop();
            intersection?.disconnect();
            document.removeEventListener('visibilitychange', update);
            motionQuery?.removeEventListener('change', update);
            darkQuery?.removeEventListener('change', update);
        };
    }, [state, size, speed, paused, theme]);

    return <canvas ref={ref} role='img' aria-label={ARIA_LABELS[state]} style={{ width: size, height: size, display: 'block' }} />;
}
