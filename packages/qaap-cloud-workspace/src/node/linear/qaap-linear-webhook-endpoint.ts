// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { raw } from 'body-parser';
import { QaapExpressRouteOrder } from '@theia/qaap-shared-core/lib/node/qaap-express-route-order';
import { QAAP_LINEAR_WEBHOOK_PATH } from '@theia/qaap-shared-core/lib/common/qaap-linear-integration-client';
import { QaapLinearConfig } from './qaap-linear-config';
import { QaapLinearTaskIntake } from './qaap-linear-task-intake';
import { parseQaapLinearWebhook, verifyQaapLinearWebhook } from './qaap-linear-webhook';

/** Agent session payloads are a few KB; Linear caps deliveries far below this. */
const WEBHOOK_MAX_BODY = '1mb';

/**
 * `POST /qaap/api/integrations/linear/webhook` on the control plane. The signature is checked on the raw bytes (the
 * route goes first, before any global `json()`), then Linear gets its 200 at once — it allows 5 s — and the work runs
 * after. Without `QAAP_LINEAR_WEBHOOK_SECRET` it answers 503; with the feature off, 404.
 */
@injectable()
export class QaapLinearWebhookEndpoint implements BackendApplicationContribution {

    @inject(QaapLinearConfig)
    protected readonly config: QaapLinearConfig;

    @inject(QaapLinearTaskIntake)
    protected readonly intake: QaapLinearTaskIntake;

    configure(app: Application): void {
        app.post(QAAP_LINEAR_WEBHOOK_PATH, raw({ type: () => true, limit: WEBHOOK_MAX_BODY }), (req, res) => this.handle(req, res));
        QaapExpressRouteOrder.moveLastRouteFirst(app, 'qaap-linear-webhook');
    }

    protected handle(req: Request, res: Response): void {
        if (!this.config.isEnabled()) {
            res.status(404).end();
            return;
        }
        const secret = this.config.webhookSecret();
        if (!secret) {
            res.status(503).json({ error: 'Linear webhooks are not configured.' });
            return;
        }
        // A body some other parser already consumed cannot be verified: fail closed.
        if (!Buffer.isBuffer(req.body)) {
            res.status(401).json({ error: 'Invalid webhook signature.' });
            return;
        }
        if (!verifyQaapLinearWebhook(secret, req.header('linear-signature'), req.body)) {
            res.status(401).json({ error: 'Invalid webhook signature.' });
            return;
        }
        let payload: unknown;
        try {
            payload = JSON.parse(req.body.toString('utf8'));
        } catch {
            res.status(400).json({ error: 'Invalid JSON.' });
            return;
        }
        const deliveryId = (req.header('linear-delivery') ?? '').trim().slice(0, 100);
        res.status(200).json({ ok: true });
        void this.intake.handle(parseQaapLinearWebhook(deliveryId, payload))
            .catch(error => console.warn(`[qaap-linear] delivery ${deliveryId} failed:`, error));
    }
}
