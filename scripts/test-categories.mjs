import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'mcpf-categories-test-'));
process.env.MCPFINDER_DATA_DIR = dir;

const {
  initDatabase, categorizeServer, assignCategories, getServersByCategory, listCategories,
  syncOfficialRegistry, syncGlamaRegistry, updateSyncLog,
} =
  await import('../packages/core/dist/index.js');

// Whole words only: substrings no longer match.
assert.deepEqual(categorizeServer('acme/mailer', 'Send email from AI agents'), ['communication']);
assert.ok(!categorizeServer('acme/x', 'A digital legit tool').includes('git'));
assert.ok(!categorizeServer('acme/x', 'Read emails').includes('ai'));

// The registry namespace says nothing about the server.
assert.ok(!categorizeServer('io.github.acme/weather', 'Weather forecasts').includes('git'));
assert.ok(categorizeServer('io.github.acme/github-issues', 'Manage issues').includes('git'));

// Word forms and phrases.
assert.ok(categorizeServer('acme/x', 'Deploying containers to Kubernetes').includes('cloud'));
assert.ok(categorizeServer('acme/x', 'Read and write files').includes('filesystem'));
assert.ok(categorizeServer('acme/x', 'Scraping product pages').includes('web'));
assert.ok(categorizeServer('acme/x', 'Run a web search').includes('search'));
assert.ok(!categorizeServer('acme/x', 'Search your tickets').includes('search'));
assert.ok(categorizeServer('acme/x', 'Accept Stripe payments').includes('finance'));
assert.deepEqual(categorizeServer('acme/x', 'Global tsunami events from NOAA'), ['other']);

// A keyword's e-less stem only takes vowel-initial suffixes.
assert.ok(!categorizeServer('acme/x', 'Get a user by ID').includes('dev-tools'));
assert.ok(!categorizeServer('acme/x', 'Strip HTML tags').includes('finance'));
assert.ok(!categorizeServer('acme/x', 'Parse a CV').includes('security'));
assert.ok(categorizeServer('acme/x', 'Scraping product pages').includes('web'));
assert.ok(categorizeServer('acme/x', 'Data encryption at rest').includes('security'));

// assignCategories stores the same result in the categories column.
const db = initDatabase();
const insert = db.prepare(`
  INSERT INTO servers (id, slug, name, description, status, sources, raw_data, env_vars, source, last_synced_at, updated_at)
  VALUES (@id, @id, @name, @description, 'active', '["official"]', '{}', '[]', 'official', @now, @now)
`);
const now = new Date().toISOString();
insert.run({ id: 'a', name: 'io.github.acme/pg', description: 'Query a PostgreSQL database', now });
insert.run({ id: 'b', name: 'acme/mailer', description: 'Send email via SMTP', now });
insert.run({ id: 'c', name: 'acme/tsunami', description: 'Global tsunami events', now });
assert.equal(assignCategories(db), 3);
const stored = Object.fromEntries(
  db.prepare('SELECT id, categories FROM servers').all().map((r) => [r.id, JSON.parse(r.categories)]),
);
assert.deepEqual(stored.a, ['database']);
assert.deepEqual(stored.b, ['communication']);
assert.deepEqual(stored.c, ['other']);

// Browsing uses the same rule.
assert.deepEqual(getServersByCategory(db, 'database').map((r) => r.name), ['io.github.acme/pg']);
assert.deepEqual(getServersByCategory(db, 'ai'), []);
assert.deepEqual(getServersByCategory(db, 'no-such-category'), []);
assert.deepEqual(getServersByCategory(db, 'other').map((r) => r.name), ['acme/tsunami']);
assert.deepEqual(listCategories(db).map((c) => c.name).sort(), ['communication', 'database', 'other']);
assert.deepEqual(listCategories(db).find((c) => c.name === 'other'), { name: 'other', count: 1, keywords: [] });

// The SDK client validates the wire response against the advertised schema.
const requireFromServer = createRequire(new URL('../packages/mcp-server/package.json', import.meta.url));
const { Client } = requireFromServer('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = requireFromServer('@modelcontextprotocol/sdk/client/stdio.js');
const client = new Client({ name: 'category-check', version: '1.0.0' });
updateSyncLog(db, 'official', 3);
try {
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../packages/mcp-server/dist/cli.js', import.meta.url))],
    env: { MCPFINDER_DATA_DIR: dir, MCPFINDER_DISABLE_SNAPSHOT: '1', GLAMA_API_KEY: '' },
  }));
  const { tools } = await client.listTools();
  // The stdio server exposes the same titled, read-only tool contracts as the hosted Worker.
  for (const tool of tools) {
    assert.ok(tool.title);
    assert.deepEqual(tool.annotations, { title: tool.title, readOnlyHint: true, destructiveHint: false, openWorldHint: true });
  }
  assert.equal(tools.length, 4);
  const expected = listCategories(db).map(({ name, count }) => ({ name, count }));
  assert.equal(expected.length, 3);
  const result = await client.callTool({ name: 'browse_categories' });
  assert.deepEqual(result.structuredContent.categories, expected);
  assert.deepEqual(result.structuredContent.next_actions, expected.map(({ name }) => `browse_categories(category="${name}")`));
  for (const { name, count } of expected) {
    assert.ok(result.content[0].text.includes(`- **${name}** (${count} servers)`));
  }
  assert.equal(result.structuredContent.glamaAttribution, undefined);

  const glamaUrl = 'https://glama.ai/mcp/servers/acme/guard(v2)?source=mcp&ref=example#listing';
  const mergedUrl = 'https://www.glama.ai/mcp/servers/acme-merge/';
  const invalidUrl = 'https://glama.ai.example.com/mcp/servers/acme/invalid';
  const nestedUrl = 'https://glama.ai/mcp/servers/@acme/guard/tools/search';
  const connectorUrl = 'https://glama.ai/mcp/connectors/acme-merge/tools';
  const officialUrl = 'https://glama.ai/mcp/servers/acme/official-only';
  const provenanceFixtures = [
    { id: 'glama', sources: ['glama'], url: glamaUrl, packageId: '@acme/guard' },
    { id: 'merged', sources: ['official', 'glama'], url: mergedUrl, packageId: null },
    { id: 'legacy', sources: ['glama'], url: null, packageId: null },
    { id: 'invalid', sources: ['glama'], url: invalidUrl, packageId: null },
    { id: 'nested', sources: ['glama'], url: nestedUrl, packageId: null },
    { id: 'connector', sources: ['glama'], url: connectorUrl, packageId: null },
    { id: 'official-only', sources: ['official'], url: officialUrl, packageId: null },
  ];
  const provenanceInsert = db.prepare(`
    INSERT INTO servers (
      id, slug, name, description, status, sources, source, categories, listing_url,
      package_identifier, registry_type, transport_type, last_synced_at, updated_at
    ) VALUES (?, ?, ?, 'MCP security fixture guard', 'active', ?, ?, '["security"]', ?, ?, 'npm', 'stdio', ?, ?)
  `);
  for (const { id, sources, url, packageId } of provenanceFixtures) {
    provenanceInsert.run(id, id, `acme/${id}`, JSON.stringify(sources), sources[0], url, packageId, now, now);
  }

  async function callTool(name, args) {
    const reply = await client.callTool({ name, arguments: args });
    assert.ok(!reply.isError, reply.content[0].text);
    assert.deepEqual(JSON.parse(reply.content[1].text), reply.structuredContent);
    return reply;
  }

  function checkCredit(reply, urls) {
    const text = reply.content[0].text;
    assert.equal(reply.structuredContent.glamaAttribution, 'https://glama.ai');
    assert.equal(text.split('MCP data from [Glama](https://glama.ai)').length - 1, 1);
    assert.equal(text.split('[View on Glama]').length - 1, urls.length);
    for (const url of urls) assert.ok(text.includes(`[View on Glama](<${url.replaceAll('&', '&amp;')}>)`));
  }

  for (const [tool, args] of [
    ['search_mcp_servers', { query: 'fixture guard' }],
    ['browse_categories', { category: 'security' }],
  ]) {
    const reply = await callTool(tool, args);
    checkCredit(reply, [glamaUrl, mergedUrl]);
    assert.deepEqual(Object.fromEntries(reply.structuredContent.results.map(
      (row) => [row.name, row.glamaListingUrl],
    )), {
      'acme/glama': glamaUrl,
      'acme/merged': mergedUrl,
      'acme/legacy': undefined,
      'acme/invalid': undefined,
      'acme/nested': undefined,
      'acme/connector': undefined,
      'acme/official-only': undefined,
    });
  }

  const mixed = await callTool('get_server_details', { name: 'acme/merged' });
  checkCredit(mixed, [mergedUrl]);
  assert.equal(mixed.structuredContent.server.glamaListingUrl, mergedUrl);
  assert.equal(mixed.structuredContent.server.listingUrl, mergedUrl);
  assert.doesNotMatch(mixed.content[0].text, /\*\*Listing:\*\*/);

  for (const name of ['acme/legacy', 'acme/invalid', 'acme/nested', 'acme/connector']) {
    const reply = await callTool('get_server_details', { name });
    checkCredit(reply, []);
    assert.equal(reply.structuredContent.server.glamaListingUrl, undefined);
  }

  const config = await callTool('get_install_config', { name: 'acme/glama', platform: 'vscode' });
  checkCredit(config, [glamaUrl]);
  assert.equal(config.structuredContent.glamaListingUrl, glamaUrl);
  assert.deepEqual(config.structuredContent.config, {
    servers: { glama: { command: 'npx', args: ['-y', '@acme/guard'] } },
  });
  for (const variant of [undefined, 'remote']) {
    const reply = await callTool('get_install_config', { name: 'acme/merged', variant });
    checkCredit(reply, [mergedUrl]);
    assert.equal(reply.structuredContent.autoInstallable, false);
    assert.equal(reply.structuredContent.glamaListingUrl, mergedUrl);
  }

  const official = await callTool('get_server_details', { name: 'acme/official-only' });
  assert.equal(official.structuredContent.glamaAttribution, undefined);
  assert.equal(official.structuredContent.server.glamaListingUrl, undefined);
  assert.ok(official.content[0].text.includes(`**Listing:** ${officialUrl}`));

  const empty = await callTool('search_mcp_servers', { query: 'glamaattributionunmatchedquery' });
  assert.deepEqual(empty.structuredContent.results, []);
  assert.equal(empty.structuredContent.glamaAttribution, undefined);
} finally {
  await client.close();
}

// Limit keeps SQL LIMIT semantics: 0 → none, negative → all.
insert.run({ id: 'd', name: 'acme/mysql', description: 'MySQL database access', now });
assert.deepEqual(getServersByCategory(db, 'database', 0), []);
assert.equal(getServersByCategory(db, 'database', 1).length, 1);
assert.equal(getServersByCategory(db, 'database', -1).length, 2);

// Sync write paths that change a description clear stale stored categories,
// so getServerDetails falls back to categorizeServer.
const runtime = (body) => ({ fetchImpl: async () => Response.json(body), now: () => 0, sleep: async () => {} });
const officialFeed = (description) => ({
  servers: [{ server: {
    name: 'io.github.acme/thing', version: '1.0.0', description,
    repository: { url: 'https://github.com/acme/thing', source: 'github' },
  } }],
  metadata: { count: 1 },
});
const categoriesOf = (where) => JSON.parse(db.prepare(`SELECT categories FROM servers WHERE ${where}`).get().categories);
await syncOfficialRegistry(db, runtime(officialFeed('Send email')));
assignCategories(db);
const thing = "name = 'io.github.acme/thing'";
assert.deepEqual(categoriesOf(thing), ['communication']);
await syncOfficialRegistry(db, runtime(officialFeed('Send email')));
assert.deepEqual(categoriesOf(thing), ['communication'], 'unchanged description keeps categories');
await syncOfficialRegistry(db, runtime(officialFeed('Query a PostgreSQL database and more')));
assert.deepEqual(categoriesOf(thing), []);

// Merge path: a Glama entry for the same server carrying a longer description.
// The Official description wins, so the stored categories stay valid. (The
// merge path clearing categories on a real change is covered in
// snapshot-merge-checks.mjs.)
process.env.GLAMA_API_KEY ||= 'test-key';
assignCategories(db);
assert.deepEqual(categoriesOf(thing), ['database']);
await syncGlamaRegistry(db, runtime({
  servers: [{
    id: 'thing', name: 'thing', namespace: 'acme', slug: 'thing',
    description: 'Query a PostgreSQL database and send Slack messages to your team channels',
    repository: { url: 'https://github.com/acme/thing' }, spdxLicense: null, tools: [], url: null,
    environmentVariablesJsonSchema: null, attributes: {},
  }],
  pageInfo: { hasNextPage: false, endCursor: null },
}));
const merged = db.prepare(`SELECT description, categories FROM servers WHERE ${thing}`).get();
assert.equal(merged.description, 'Query a PostgreSQL database and more');
assert.deepEqual(JSON.parse(merged.categories), ['database']);

db.close();
rmSync(dir, { recursive: true, force: true });
console.log('category checks passed');
