import assert from 'node:assert/strict';
import { getServerDetails, initDatabase, searchServers, syncOfficialRegistry } from '../packages/core/dist/index.js';
import { mergeServerData } from '../packages/core/dist/server-merge.js';
import { enrichAssetFareDiscovery } from './assetfare-discovery.mjs';

const id = 'io.github.assetfare/assetfare';
const endpoint = 'https://api.assetfare.dev/mcp';
const mcpCardUrl = 'https://api.assetfare.dev/.well-known/mcp/server-card.json';
const agentCardUrl = 'https://api.assetfare.dev/.well-known/agent-card.json';
const queries = ['cross-chain route quote', 'Solana Base swap quote', 'bridge crypto quote'];
const tool = { name: 'assetfare_v2_quote', description: 'Get an exact-amount route quote' };
const skill = { name: 'Cross-chain route', tags: ['bridge', 'crypto', 'swap', 'quote', 'Solana', 'Base'] };

export async function runAssetFareDiscoveryChecks() {
  const db = initDatabase(':memory:');
  try {
    const sync = (version, urls = [endpoint]) => syncOfficialRegistry(db, {
      fetchImpl: async () => Response.json({
        servers: [{ server: {
          name: id, version, description: 'Unsigned execution plans',
          remotes: urls.map((url) => ({ url, type: 'streamable-http' })),
        } }],
        metadata: { count: 1 },
      }),
    });
    await sync('1.0.0');

    const rowData = () => db.prepare('SELECT raw_data, keywords FROM servers WHERE id = ?').get(id);
    const searchForAssetFare = (query) => searchServers(db, query).find((row) => row.name === id);
    const assertAbsent = () => {
      assert.equal(getServerDetails(db, id)?.capabilityCount, 0);
      assert.equal(JSON.parse(rowData().raw_data).remoteDiscovery, undefined);
      for (const query of queries) assert.equal(searchForAssetFare(query), undefined, query);
    };
    const calls = [];
    const warnings = [];
    const enrich = (version, unavailableUrl) => enrichAssetFareDiscovery(db, {
      fetchImpl: async (url, options) => {
        assert.ok(url === mcpCardUrl || url === agentCardUrl);
        assert.equal(options.method, 'GET');
        assert.equal(options.redirect, 'error');
        assert.equal(options.credentials, 'omit');
        assert.deepEqual(options.headers, { accept: 'application/json' });
        assert.ok(options.signal instanceof AbortSignal);
        calls.push(url);
        if (url === unavailableUrl) throw new Error('test card unavailable');
        return Response.json(url === mcpCardUrl
          ? { serverInfo: { version }, tools: [tool] }
          : { version: '2.0.0', skills: [skill] });
      },
      warn: (warning) => warnings.push(warning),
    });

    assertAbsent();
    assert.equal(await enrich('stale'), 0);
    assert.equal(await enrich('1.0.0', mcpCardUrl), 0);
    assert.deepEqual(calls, [mcpCardUrl, mcpCardUrl]);
    assert.match(warnings[0], /version differs/);
    assert.match(warnings[1], /card unavailable/);
    assertAbsent();

    const writeKeywords = db.prepare('UPDATE servers SET keywords = ? WHERE id = ?');
    const originalKeywords = rowData().keywords;
    writeKeywords.run('{', id);
    assert.equal(await enrich('1.0.0'), 0);
    assert.equal(calls.length, 2, 'invalid catalog keywords skip outbound requests');
    assert.match(warnings.at(-1), /invalid catalog keywords/);
    writeKeywords.run(originalKeywords, id);

    assert.equal(await enrich('1.0.0'), 1);
    assert.deepEqual(calls.slice(-2), [mcpCardUrl, agentCardUrl]);
    const detail = getServerDetails(db, id);
    assert.deepEqual(detail?.sources, ['official']);
    assert.equal(detail?.trustSignals.hasOfficialSource, true);
    assert.equal(detail?.trustSignals.multiSource, false);
    assert.equal(detail?.verified, false);
    assert.deepEqual(detail?.toolsExposed, [{ ...tool, kind: 'tool', sourceUrl: mcpCardUrl }]);
    for (const query of queries) assert.equal(searchForAssetFare(query)?.capabilityCount, 1, query);
    const enrichedRow = rowData();
    assert.ok(JSON.parse(enrichedRow.keywords).includes(tool.description));
    assert.ok(JSON.parse(enrichedRow.keywords).includes(skill.name));
    assert.equal(await enrich('1.0.0'), 1);
    assert.equal(await enrich('1.0.0', agentCardUrl), 1);
    assert.deepEqual(rowData(), enrichedRow, 'unchanged cards and transient failures preserve prior metadata');

    const writeRawData = db.prepare('UPDATE servers SET raw_data = ? WHERE id = ?');
    const malformedDiscovery = JSON.parse(enrichedRow.raw_data);
    malformedDiscovery.primary.tools = [{ name: 'registry_tool' }];
    malformedDiscovery.remoteDiscovery.tools = [null];
    writeRawData.run(JSON.stringify(malformedDiscovery), id);
    assert.deepEqual(getServerDetails(db, id)?.toolsExposed.map(({ name }) => name), ['registry_tool']);
    writeRawData.run(enrichedRow.raw_data, id);

    await sync('1.0.0');
    mergeServerData(db, id, {
      source: 'glama',
      raw_data: JSON.stringify({ name: 'assetfare', description: 'Directory description' }),
    });
    assert.deepEqual(getServerDetails(db, id)?.toolsExposed, detail.toolsExposed);
    for (const query of queries) assert.equal(searchForAssetFare(query)?.capabilityCount, 1, query);

    await sync('1.0.1');
    assertAbsent();
    assert.equal(await enrich('1.0.1'), 1);
    await sync('1.0.1', ['https://other.example/mcp', endpoint]);
    assertAbsent();
    const numberOfCalls = calls.length;
    assert.equal(await enrich('1.0.1'), 0);
    assert.equal(calls.length, numberOfCalls, 'secondary endpoint match must never authorize a fetch');
  } finally {
    db.close();
  }
}
