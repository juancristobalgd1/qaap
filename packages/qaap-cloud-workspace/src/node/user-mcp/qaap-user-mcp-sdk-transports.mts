// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// Re-export the SDK's ESM constructors from this bridge. @theia/ai-mcp is also ESM, so its
// instanceof checks in connectTransport must see these exact constructor identities.
export { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
export { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
export { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
