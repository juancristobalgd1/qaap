// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ContainerModule } from '@theia/core/shared/inversify';
import { WidgetFactory } from '@theia/core/lib/browser';
import { QaapAiSkillsConfigurationWidget } from './qaap-ai-skills-configuration-widget';

/**
 * Mobile entry only (`qaapMobile.mobileOnly` of @theia/qaap-product). Settings embeds the Skills page by widget id;
 * on desktop `@theia/ai-ide` registers that factory, which the mobile entry leaves out, so the page stayed blank.
 */
export default new ContainerModule(bind => {
    bind(QaapAiSkillsConfigurationWidget).toSelf();
    bind(WidgetFactory)
        .toDynamicValue(ctx => ({
            id: QaapAiSkillsConfigurationWidget.ID,
            createWidget: () => ctx.container.get(QaapAiSkillsConfigurationWidget)
        }))
        .inSingletonScope();
});
