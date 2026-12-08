import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readRequestBody, requestBodyTooLargeMessage } from '@modelcontextprotocol/sdk/server/requestBody.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { isJsonContentType } from '@modelcontextprotocol/sdk/shared/mediaType.js';
import { ErrorCode, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import packageInfo from '../../../packages/mcp-server/package.json';
import {
  browseTool, detailsTool, installTool, searchTool,
  type BrowseInput, type DetailsInput, type InstallInput, type SearchInput,
} from '../../../packages/mcp-server/src/tool-contracts.js';

interface CatalogResult {
  text: string;
  data: Record<string, unknown>;
}

export interface CatalogService {
  searchServers(input: SearchInput): Promise<CatalogResult>;
  getServerDetails(input: DetailsInput): Promise<CatalogResult>;
  getInstallConfig(input: InstallInput): Promise<CatalogResult>;
  browseCategories(input: BrowseInput): Promise<CatalogResult>;
}

const MAX_BODY_BYTES = 64 * 1024;

async function catalogResult(call: () => Promise<CatalogResult>): Promise<CallToolResult> {
  try {
    const { text, data } = await call();
    return {
      content: [{ type: 'text', text }, { type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
    };
  } catch {
    console.error('[mcpfinder] Catalog RPC failed');
    return {
      isError: true,
      content: [{ type: 'text', text: 'The MCPfinder catalog is temporarily unavailable. Please retry shortly.' }],
    };
  }
}

function transportError(
  status: number,
  message: string,
  { headers, code = -32000 }: { headers?: HeadersInit; code?: number } = {},
): Response {
  return Response.json({ jsonrpc: '2.0', id: null, error: { code, message } }, { status, headers });
}

// Public, unauthenticated, cookie-less and sessionless: any origin may call it,
// so browser MCP clients work. Credentials are never allowed.
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, Mcp-Protocol-Version, Retry-After',
};
const PREFLIGHT_HEADERS = {
  ...CORS_HEADERS,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID, Authorization',
  'Access-Control-Max-Age': '86400',
};

export async function handleMcp(request: Request, catalog: CatalogService, rateLimiter: RateLimit): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: PREFLIGHT_HEADERS });
  const response = await handleMcpRequest(request, catalog, rateLimiter);
  for (const [name, value] of Object.entries(CORS_HEADERS)) response.headers.set(name, value);
  return response;
}

async function handleMcpRequest(request: Request, catalog: CatalogService, rateLimiter: RateLimit): Promise<Response> {
  // This read-only endpoint has no standalone event stream or session lifecycle.
  if (request.method !== 'POST') {
    return transportError(405, 'Method not allowed', { headers: { Allow: 'POST' } });
  }

  try {
    const key = request.headers.get('CF-Connecting-IP') ?? 'unknown';
    const { success } = await rateLimiter.limit({ key });
    if (!success) return transportError(429, 'Rate limit exceeded. Please retry shortly.', { headers: { 'Retry-After': '60' } });
  } catch {
    console.error('[mcpfinder] MCP rate limiter unavailable');
    return transportError(503, 'MCPfinder is temporarily unavailable. Please retry shortly.', { headers: { 'Retry-After': '5' } });
  }

  // Match the SDK's media checks before inspecting the body. The SDK still
  // validates the parsed JSON-RPC message and negotiated protocol version.
  const accept = request.headers.get('Accept');
  if (!accept?.includes('application/json') || !accept.includes('text/event-stream')) {
    return transportError(406, 'Not Acceptable: Client must accept both application/json and text/event-stream');
  }
  if (!isJsonContentType(request.headers.get('Content-Type'))) {
    return transportError(415, 'Unsupported Media Type: Content-Type must be application/json');
  }

  let parsedBody: unknown;
  try {
    const body = await readRequestBody(request, MAX_BODY_BYTES);
    if (body.tooLarge === true) return transportError(413, requestBodyTooLargeMessage(MAX_BODY_BYTES));
    parsedBody = JSON.parse(body.text);
  } catch {
    return transportError(400, 'Parse error: Invalid JSON', { code: ErrorCode.ParseError });
  }
  // Modern MCP carries one message per POST. Reject legacy SDK batches so one
  // rate-limit admission can never dispatch multiple catalog queries.
  if (Array.isArray(parsedBody)) {
    return transportError(400, 'Invalid Request: JSON-RPC batches are not supported', { code: ErrorCode.InvalidRequest });
  }

  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  const server = new McpServer({ name: 'mcpfinder', version: packageInfo.version });
  server.registerTool('search_mcp_servers', searchTool, input => catalogResult(() => catalog.searchServers(input)));
  server.registerTool('get_server_details', detailsTool, input => catalogResult(() => catalog.getServerDetails(input)));
  server.registerTool('get_install_config', installTool, input => catalogResult(() => catalog.getInstallConfig(input)));
  server.registerTool('browse_categories', browseTool, input => catalogResult(() => catalog.browseCategories(input)));

  await server.connect(transport);
  try {
    return await transport.handleRequest(request, { parsedBody });
  } finally {
    await server.close();
  }
}
