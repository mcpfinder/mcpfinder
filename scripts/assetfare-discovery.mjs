import {
  applyDiscoveryKeywords,
  matchesRemoteDiscovery,
  readRemoteDiscovery,
} from '../packages/core/dist/remote-discovery.js';
import { parseRawEnvelope } from '../packages/core/dist/raw-envelope.js';

const ASSETFARE_ID = 'io.github.assetfare/assetfare';
const ASSETFARE_MCP_URL = 'https://api.assetfare.dev/mcp';
const ASSETFARE_MCP_CARD_URL = 'https://api.assetfare.dev/.well-known/mcp/server-card.json';
const ASSETFARE_AGENT_CARD_URL = 'https://api.assetfare.dev/.well-known/agent-card.json';
const MAX_CARD_BYTES = 256 * 1024;
const CARD_TIMEOUT_MS = 5_000;

async function fetchCard(url, fetchImpl) {
  const response = await fetchImpl(url, {
    method: 'GET',
    redirect: 'error',
    credentials: 'omit',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(CARD_TIMEOUT_MS),
  });
  if (!response.ok || response.redirected || !response.body) {
    await response.body?.cancel();
    throw new Error(`unexpected HTTP ${response.status}`);
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_CARD_BYTES) throw new Error('card exceeds byte limit');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('invalid card JSON');
  }
}

function mcpTools(card, version) {
  if (card?.serverInfo?.version !== version) throw new Error('MCP card version differs from the Official row');
  if (!Array.isArray(card.tools) || card.tools.length === 0 || card.tools.length > 64) {
    throw new Error('invalid MCP card tools');
  }
  const names = new Set();
  return card.tools.map((tool) => {
    const name = tool?.name;
    const description = tool?.description;
    if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(name) || names.has(name) ||
      (description !== undefined && (typeof description !== 'string' || description.length > 2048))) {
      throw new Error('invalid MCP card tool summary');
    }
    names.add(name);
    return description ? { name, description } : { name };
  });
}

function a2aSkillKeywords(card) {
  if (!Array.isArray(card?.skills) || card.skills.length === 0 || card.skills.length > 64) {
    throw new Error('invalid agent card skills');
  }
  return card.skills.flatMap((skill) => {
    if (!Array.isArray(skill?.tags) || skill.tags.length > 64) throw new Error('invalid agent card tags');
    const values = [skill.name, ...skill.tags];
    if (values.some((value) => typeof value !== 'string' || !value.trim() || value.length > 512)) {
      throw new Error('invalid agent card skill summary');
    }
    return values;
  });
}

/** Index only the publisher's two public discovery documents for this Official listing. */
export async function enrichAssetFareDiscovery(db, { fetchImpl = fetch, warn = console.warn } = {}) {
  const row = db.prepare(`
    SELECT id, name, source, version, remote_url, has_remote, raw_data, keywords
    FROM servers WHERE id = ?
  `).get(ASSETFARE_ID);
  if (!row || typeof row.version !== 'string' || !row.version) return 0;
  const envelope = parseRawEnvelope(row.raw_data, row.source);
  const identity = { serverId: ASSETFARE_ID, endpoint: ASSETFARE_MCP_URL, version: row.version };
  if (!envelope || !matchesRemoteDiscovery(row, envelope, identity)) return 0;

  let baseKeywords;
  const stored = readRemoteDiscovery(envelope);
  try {
    const keywords = JSON.parse(row.keywords);
    if (!Array.isArray(keywords) || keywords.some((value) => typeof value !== 'string')) {
      throw new Error('expected an array of keyword strings');
    }
    const priorAdditions = new Set(stored?.addedKeywords);
    baseKeywords = keywords.filter((value) => !priorAdditions.has(value));
  } catch {
    warn('AssetFare discovery skipped (invalid catalog keywords)');
    return 0;
  }

  let tools;
  try {
    tools = mcpTools(await fetchCard(ASSETFARE_MCP_CARD_URL, fetchImpl), identity.version);
  } catch (error) {
    warn(`AssetFare MCP card skipped (${error.message})`);
    return 0;
  }

  let skillKeywords = stored && matchesRemoteDiscovery(row, envelope, stored) &&
    stored.agentCardUrl === ASSETFARE_AGENT_CARD_URL ? stored.skillKeywords : [];
  try {
    skillKeywords = a2aSkillKeywords(await fetchCard(ASSETFARE_AGENT_CARD_URL, fetchImpl));
  } catch (error) {
    warn(`AssetFare agent card skipped (${error.message})`);
  }

  const keywords = JSON.stringify(applyDiscoveryKeywords(envelope, baseKeywords, {
    ...identity,
    sourceUrl: ASSETFARE_MCP_CARD_URL,
    ...(skillKeywords.length ? { agentCardUrl: ASSETFARE_AGENT_CARD_URL } : {}),
    tools,
    skillKeywords,
  }));
  const rawData = JSON.stringify(envelope);
  if (keywords === row.keywords && rawData === row.raw_data) return tools.length;

  const { changes } = db.prepare(`
    UPDATE servers SET keywords = ?, raw_data = ?
    WHERE id = ? AND name = ? AND source = ? AND version = ? AND remote_url = ?
      AND has_remote = 1 AND raw_data = ? AND keywords = ?
  `).run(keywords, rawData, row.id, row.name, row.source, row.version, row.remote_url, row.raw_data, row.keywords);
  return changes ? tools.length : 0;
}
