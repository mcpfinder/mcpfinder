import { rawPayloadForSource, type RawEnvelope } from './raw-envelope.js';
import { firstUsableRemoteUrl } from './remote-url.js';

interface DiscoveryTool {
  name: string;
  description?: string;
}

interface DiscoveryIdentity {
  serverId: string;
  endpoint: string;
  version: string;
}

interface RemoteDiscovery extends DiscoveryIdentity {
  sourceUrl: string;
  agentCardUrl?: string;
  tools: DiscoveryTool[];
  skillKeywords: string[];
}

interface StoredRemoteDiscovery extends RemoteDiscovery {
  addedKeywords: string[];
}

/** Bind publisher discovery metadata to both the selected row and its current Official declaration. */
export function matchesRemoteDiscovery(
  row: Partial<Record<'id' | 'name' | 'source' | 'version' | 'remote_url' | 'has_remote', unknown>>,
  envelope: RawEnvelope,
  { serverId, endpoint, version }: DiscoveryIdentity,
): boolean {
  if (row.id !== serverId || row.name !== serverId || row.source !== 'official' ||
    row.remote_url !== endpoint || row.has_remote !== 1 || row.version !== version) return false;

  const official = rawPayloadForSource(envelope, 'official') as {
    server?: { name?: unknown; version?: unknown; remotes?: unknown };
  } | undefined;
  const server = official?.server;
  return server?.name === serverId && server.version === version && firstUsableRemoteUrl(server.remotes) === endpoint;
}

export function readRemoteDiscovery(envelope: RawEnvelope): StoredRemoteDiscovery | null {
  const card = envelope.remoteDiscovery as Partial<StoredRemoteDiscovery> | undefined;
  if (!card || typeof card.serverId !== 'string' || typeof card.version !== 'string' ||
    typeof card.endpoint !== 'string' || !Array.isArray(card.tools) ||
    !card.tools.every((tool) => tool && typeof tool.name === 'string' && tool.name &&
      (tool.description === undefined || typeof tool.description === 'string')) ||
    !Array.isArray(card.skillKeywords) || !card.skillKeywords.every((value) => typeof value === 'string') ||
    !Array.isArray(card.addedKeywords) || !card.addedKeywords.every((value) => typeof value === 'string')) return null;

  const endpoint = URL.parse(card.endpoint);
  if (endpoint?.protocol !== 'https:' || !isPublisherUrl(card.sourceUrl, endpoint.origin) ||
    (card.agentCardUrl !== undefined && !isPublisherUrl(card.agentCardUrl, endpoint.origin))) return null;
  return card as StoredRemoteDiscovery;
}

function isPublisherUrl(value: unknown, origin: string): boolean {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  return url?.origin === origin && !url.username && !url.password;
}

/** Keep phrases intact for FTS and track the additions for incomplete registry envelopes. */
export function applyDiscoveryKeywords(
  envelope: RawEnvelope,
  baseKeywords: string[],
  card: RemoteDiscovery,
): string[] {
  const keywords = new Set(baseKeywords);
  const phrases = [...card.tools.flatMap(({ name, description }) => [name, description]), ...card.skillKeywords];
  const addedKeywords: string[] = [];
  for (const phrase of phrases) {
    if (!phrase || keywords.has(phrase)) continue;
    addedKeywords.push(phrase);
    keywords.add(phrase);
  }
  envelope.remoteDiscovery = { ...card, addedKeywords };
  return [...keywords];
}
