// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapDeferredModule } from '@theia/qaap-shared-core/lib/browser/qaap-deferred-module';

/**
 * Work Hub views that are not on the first screen. Their modules are loaded with `import()` the first time they open,
 * so the startup bundle does not carry them. The ESM build turns these `import()` calls into real lazy chunks: see
 * `qaapDeferredViewsPlugin` in `examples/browser/esbuild.mjs`. Every use goes through `get()` (or `peek()` for a view
 * that already loaded) and must handle a failed load.
 */
export const deferredPreferencesSheet = new QaapDeferredModule(() => import('./mobile-work-hub-preferences-sheet'));

export const deferredAutomationsPage = new QaapDeferredModule(() => import('./qaap-work-hub-automations-page'));

export const deferredIssuesPage = new QaapDeferredModule(() => import('./qaap-work-hub-issues-page'));
