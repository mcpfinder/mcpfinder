import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

/**
 * Drive the built MCP server as a real stdio process and return the
 * `structuredContent` of one tool call. Speaks raw
 * newline-delimited JSON-RPC so the test needs no client SDK on the root
 * package's resolution path.
 */
export async function callInstallConfigTool(dataDir, serverName, toolName = 'get_install_config', platform = 'claude-desktop', extra = {}) {
  const child = spawn(process.execPath, [resolve('.', 'packages/mcp-server/dist/cli.js')], {
    env: {
      ...process.env,
      MCPFINDER_DATA_DIR: dataDir,
      MCPFINDER_DISABLE_SNAPSHOT: '1',
      GLAMA_API_KEY: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.resume();
  const pending = new Map();
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const resolveResponse = pending.get(message.id);
    if (resolveResponse) {
      pending.delete(message.id);
      resolveResponse(message);
    }
  });
  const send = (payload) => child.stdin.write(`${JSON.stringify(payload)}\n`);
  const request = (id, method, params) =>
    new Promise((resolvePending, rejectPending) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectPending(new Error(`mcp-server did not answer ${method} in time`));
      }, 30_000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        if (message.error) rejectPending(new Error(`${method}: ${message.error.message}`));
        else resolvePending(message.result);
      });
      send({ jsonrpc: '2.0', id, method, params });
    });

  try {
    await request(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'mcpfinder-tests', version: '0.0.0' },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const result = await request(2, 'tools/call', {
      name: toolName,
      arguments: toolName === 'search_mcp_servers'
        ? { query: serverName }
        : { name: serverName, ...(toolName === 'get_install_config' ? { platform, ...extra } : {}) },
    });
    assert.ok(!result.isError, result.content?.[0]?.text);
    // Attach the human-readable text so prose advisories can be asserted too.
    return { ...result.structuredContent, _text: result.content?.[0]?.text ?? '' };
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
  }
}

export const insert = (db, overrides) => {
  db.prepare(`
    INSERT INTO servers (
      id, slug, name, description, version, registry_type, package_identifier,
      transport_type, repository_url, repository_source, published_at, updated_at,
      status, popularity_score, categories, keywords, remote_url, has_remote,
      last_synced_at, sources, raw_data, env_vars, source, use_count, verified, icon_url, listing_url
    ) VALUES (
      @id, @slug, @name, @description, @version, @registry_type, @package_identifier,
      @transport_type, @repository_url, @repository_source, @published_at, @updated_at,
      @status, @popularity_score, @categories, @keywords, @remote_url, @has_remote,
      @last_synced_at, @sources, @raw_data, @env_vars, @source, @use_count, @verified, @icon_url, @listing_url
    )
  `).run({
    id: overrides.id ?? overrides.name,
    slug: overrides.slug,
    name: overrides.name,
    description: 'test server',
    version: '1.0.0',
    registry_type: overrides.registry_type,
    package_identifier: overrides.package_identifier,
    transport_type: overrides.transport_type ?? 'stdio',
    repository_url: overrides.repository_url ?? null,
    repository_source: overrides.repository_source ?? null,
    published_at: null,
    updated_at: null,
    status: 'active',
    popularity_score: 0,
    categories: '[]',
    keywords: '[]',
    remote_url: overrides.remote_url ?? null,
    has_remote: overrides.remote_url ? 1 : 0,
    last_synced_at: new Date().toISOString(),
    sources: JSON.stringify(overrides.sources ?? ['official']),
    raw_data: JSON.stringify(overrides.raw_data ?? {}),
    env_vars: JSON.stringify(overrides.env_vars),
    source: overrides.source ?? 'official',
    use_count: 0,
    verified: 0,
    icon_url: null,
    listing_url: overrides.listing_url ?? null,
  });
};
