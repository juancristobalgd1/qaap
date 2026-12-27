// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * The looping decorations shown while an agent works advance in steps of this many milliseconds
 * (their `steps()` timing functions are written for it). With an IntersectionObserver in the page,
 * Chromium gives a transform animation a main-thread frame whenever its value changes: stepped on one
 * shared grid that is ~33 frames a second in total, instead of one per display refresh.
 */
export const QAAP_ANIMATION_GRID_MS = 30;
