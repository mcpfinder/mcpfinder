import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { build } from 'esbuild-wasm';

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/index.ts', import.meta.url))],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  write: false,
});
const { default: worker } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`);

const endpoint = new URL('https://mcpfinder.dev/mcp');

function fixture() {
  const calls = [];
  const requests = [];
  const rateKeys = [];
  const env = {
    CATALOG: {
      async searchServers(input) {
        calls.push(['search', input]);
        return { text: 'Search results', data: { query: input.query, results: [], next_actions: [] } };
      },
      async getServerDetails(input) {
        calls.push(['details', input]);
        return { text: 'Server details', data: { found: true, server: { name: input.name }, next_actions: [] } };
      },
      async getInstallConfig(input) {
        calls.push(['install', input]);
        return { text: 'Setup notes', data: { found: true, installType: 'remote', next_actions: [] } };
      },
      async browseCategories(input) {
        calls.push(['browse', input]);
        return { text: 'Categories', data: { categories: [{ name: 'database', count: 1 }], next_actions: [] } };
      },
    },
    MCP_RATE_LIMIT: {
      async limit({ key }) {
        rateKeys.push(key);
        return { success: true };
      },
    },
  };
  const fetch = async (input, init) => {
    const request = new Request(input, init);
    const response = await worker.fetch(request, env);
    requests.push({ method: request.method, status: response.status });
    return response;
  };
  return { calls, env, fetch, rateKeys, requests };
}

function post(fixture, body, headers = {}) {
  return fixture.fetch(endpoint, {
    method: 'POST',
    duplex: 'half',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...headers,
    },
    body,
  });
}

test('a standard MCP client initializes, enumerates and calls the four catalog tools', async (t) => {
  const app = fixture();
  const client = new Client({ name: 'catalog-test', version: '1' });
  const transport = new StreamableHTTPClientTransport(endpoint, { fetch: app.fetch });
  t.after(() => client.close());

  await client.connect(transport);
  assert.equal(transport.sessionId, undefined);
  assert.equal(client.getServerVersion().name, 'mcpfinder');
  assert.deepEqual(app.requests.filter(r => r.method === 'POST').map(r => r.status), [200, 202]);

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), [
    'search_mcp_servers', 'get_server_details', 'get_install_config', 'browse_categories',
  ]);
  assert.deepEqual(tools.map(tool => tool.title), [
    'Search MCP servers', 'Get MCP server details', 'Get install config', 'Browse MCP server categories',
  ]);
  for (const tool of tools) {
    assert.deepEqual(tool.annotations, { title: tool.title, readOnlyHint: true, destructiveHint: false, openWorldHint: true });
    assert.equal(tool.outputSchema.type, 'object');
  }

  const search = await client.callTool({ name: 'search_mcp_servers', arguments: { query: 'linear', registrySource: 'glama' } });
  assert.deepEqual(search.structuredContent, { query: 'linear', results: [], next_actions: [] });
  assert.deepEqual(JSON.parse(search.content[1].text), search.structuredContent);
  const details = await client.callTool({ name: 'get_server_details', arguments: { name: 'app.linear/linear' } });
  assert.equal(details.structuredContent.server.name, 'app.linear/linear');
  const install = await client.callTool({ name: 'get_install_config', arguments: { name: 'app.linear/linear', variant: 'remote' } });
  assert.equal(install.structuredContent.installType, 'remote');
  const categories = await client.callTool({ name: 'browse_categories' });
  assert.deepEqual(categories.structuredContent.categories, [{ name: 'database', count: 1 }]);
  assert.deepEqual(app.calls, [
    ['search', { query: 'linear', limit: 10, transportType: 'any', registryType: 'any', registrySource: 'glama' }],
    ['details', { name: 'app.linear/linear' }],
    ['install', { name: 'app.linear/linear', platform: 'claude-desktop', variant: 'remote' }],
    ['browse', { limit: 20 }],
  ]);
});

test('invalid inputs never reach RPC and backend failures are distinct from missing entries', async (t) => {
  const app = fixture();
  app.env.CATALOG.getServerDetails = async () => { throw new Error('D1_INTERNAL'); };
  const client = new Client({ name: 'catalog-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(endpoint, { fetch: app.fetch }));

  const invalid = await client.callTool({ name: 'search_mcp_servers', arguments: { limit: 51 } });
  assert.equal(invalid.isError, true);
  assert.deepEqual(app.calls, []);
  const unavailable = await client.callTool({ name: 'get_server_details', arguments: { name: 'linear' } });
  assert.equal(unavailable.isError, true);
  assert.equal(unavailable.structuredContent, undefined);
  assert.match(unavailable.content[0].text, /temporarily unavailable.*retry/i);
  assert.doesNotMatch(unavailable.content[0].text, /D1_INTERNAL/);
});

test('browser clients from any origin get CORS preflight and headers without credentials', async () => {
  const app = fixture();
  const preflight = await app.fetch(endpoint, {
    method: 'OPTIONS',
    headers: { origin: 'https://claude.ai', 'access-control-request-method': 'POST' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
  assert.match(preflight.headers.get('access-control-allow-headers'), /Mcp-Protocol-Version/);
  assert.ok(Number(preflight.headers.get('access-control-max-age')) > 0);
  assert.equal(preflight.headers.get('access-control-allow-credentials'), null);
  assert.deepEqual(app.rateKeys, []);

  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'browser', version: '1' },
  } };
  const success = await post(app, JSON.stringify(init), { origin: 'https://claude.ai' });
  assert.equal(success.status, 200);
  assert.equal(success.headers.get('access-control-allow-origin'), '*');
  assert.match(success.headers.get('access-control-expose-headers'), /Mcp-Session-Id/);

  const error = await post(app, '{}', { origin: 'https://other.example', accept: 'text/plain' });
  assert.equal(error.status, 406);
  assert.equal(error.headers.get('access-control-allow-origin'), '*');
});

test('HTTP handling allows POST, rejects oversized requests, and rate-limits requests', async () => {
  const app = fixture();
  const get = await app.fetch(endpoint);
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');
  assert.equal(get.headers.get('access-control-allow-origin'), '*');

  assert.equal((await post(app, '{}', { accept: 'text/plain' })).status, 406);
  assert.equal((await post(app, '{}', { 'content-type': 'text/plain' })).status, 415);
  const invalidJson = await post(app, '{');
  assert.equal(invalidJson.status, 400);
  assert.equal((await invalidJson.json()).error.code, -32700);

  const tooLarge = await post(app, JSON.stringify('a'.repeat(65_536)), { origin: endpoint.origin });
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.headers.get('cache-control'), 'no-store');

  const declaredTooLarge = await post(app, '{}', { 'content-length': '65537' });
  assert.equal(declaredTooLarge.status, 413);
  const streamedBody = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(32_768));
      controller.enqueue(new Uint8Array(32_769));
      controller.close();
    },
  });
  assert.equal((await post(app, streamedBody)).status, 413);

  app.env.MCP_RATE_LIMIT.limit = async ({ key }) => {
    assert.equal(key, '203.0.113.42');
    return { success: false };
  };
  const denied = await post(app, '{}', { 'cf-connecting-ip': '203.0.113.42' });
  assert.equal(denied.status, 429);
  assert.equal(denied.headers.get('retry-after'), '60');
  assert.equal(denied.headers.get('access-control-allow-origin'), '*');
  assert.match(denied.headers.get('access-control-expose-headers'), /Retry-After/);
  assert.deepEqual(app.calls, []);
});

test('one rate-limit admission cannot dispatch a batch of catalog calls', async () => {
  const app = fixture();
  const batch = [1, 2].map(id => ({
    jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'search_mcp_servers', arguments: { query: 'linear' } },
  }));
  const response = await post(app, JSON.stringify(batch), { 'cf-connecting-ip': '203.0.113.42' });
  assert.equal(response.status, 400);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {
    jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: JSON-RPC batches are not supported' },
  });
  assert.deepEqual(app.rateKeys, ['203.0.113.42']);
  assert.deepEqual(app.calls, []);

  assert.equal((await post(app, JSON.stringify(batch[0]))).status, 200);
  assert.equal(app.calls.length, 1);
});

test('legacy MCP paths still return 410 and the snapshot manifest keeps its cache headers', async () => {
  const app = fixture();
  for (const path of ['/api/v1/mcp', '/api/v1/mcp/sse']) {
    assert.equal((await app.fetch(new URL(path, endpoint))).status, 410);
  }
  assert.equal((await app.fetch(new URL('/mcp-server-directories/', endpoint))).status, 404);

  app.env.MCP_DB_SNAPSHOTS = {
    async get(key) {
      assert.equal(key, 'manifest.json');
      return { etag: 'etag', text: async () => '{"serverCount":42}' };
    },
  };
  const response = await app.fetch(new URL('/api/v1/snapshot/manifest.json', endpoint));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'public, max-age=300');
  assert.deepEqual(await response.json(), { serverCount: 42 });
  assert.deepEqual(app.rateKeys, []);
});
