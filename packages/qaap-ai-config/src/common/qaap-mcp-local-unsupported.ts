// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';

/** Stable code of the refusal to run a user-configured local (stdio) MCP server on a hosted / per-tenant backend. */
export const QAAP_MCP_LOCAL_UNSUPPORTED_CODE = 'qaap-mcp/local-unsupported';

export namespace QaapMcpLocalUnsupported {

    /** User-facing text, without the code. */
    export function message(): string {
        return nls.localize('theia/qaapAiConfig/mcpLocalUnsupported', 'Local MCP servers are not available on qaaq.dev');
    }

    /** Error with the stable {@link QAAP_MCP_LOCAL_UNSUPPORTED_CODE}, also kept in the message so it survives RPC. */
    export function error(): Error {
        return Object.assign(new Error(`${message()} [${QAAP_MCP_LOCAL_UNSUPPORTED_CODE}]`), { code: QAAP_MCP_LOCAL_UNSUPPORTED_CODE });
    }
}
