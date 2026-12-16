// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QAAP_PLUGINS_API_PATH } from '../common/qaap-plugin-types';

export function createQaapPluginIcon(url: string | undefined, className: string, fallbackCodicon = 'codicon-extensions'): HTMLElement {
    const fallback = document.createElement('span');
    fallback.className = `${className} qaap-plugin-icon-fallback codicon ${fallbackCodicon}`;
    fallback.setAttribute('aria-hidden', 'true');
    if (!url || !(url.startsWith(`${QAAP_PLUGINS_API_PATH}/icons/`) || /^https:\/\//i.test(url))) {
        return fallback;
    }
    const image = document.createElement('img');
    image.className = className;
    image.loading = 'lazy';
    image.referrerPolicy = 'no-referrer';
    image.alt = '';
    image.src = url;
    image.addEventListener('error', () => image.replaceWith(fallback), { once: true });
    return image;
}
