import { matchesRemoteDiscovery, readRemoteDiscovery } from './remote-discovery.js';
import { parseRawEnvelope, rawPayloads } from './raw-envelope.js';
import type { McpServer, ToolSummary } from './types.js';

export function extractTools(row: McpServer): ToolSummary[] {
  try {
    const envelope = parseRawEnvelope(row.raw_data || '{}', row.source);
    const sources = envelope
      ? rawPayloads(envelope).filter(
          (value): value is Record<string, unknown> => Boolean(value && typeof value === 'object'),
        )
      : [];
    const tools = new Map<string, ToolSummary>();

    for (const sourcePayload of sources) {
      for (const tool of extractToolSummariesFromPayload(sourcePayload)) {
        const prev = tools.get(tool.name);
        tools.set(tool.name, {
          name: tool.name,
          description: tool.description || prev?.description,
          kind: tool.kind || prev?.kind,
        });
      }
    }

    const card = envelope && readRemoteDiscovery(envelope);
    if (card && envelope && matchesRemoteDiscovery(row, envelope, card)) {
      for (const tool of card.tools) {
        tools.set(tool.name, {
          name: tool.name,
          description: tool.description || tools.get(tool.name)?.description,
          kind: 'tool',
          sourceUrl: card.sourceUrl,
        });
      }
    }

    return [...tools.values()];
  } catch {
    return [];
  }
}

function extractToolSummariesFromPayload(payload: Record<string, unknown>): ToolSummary[] {
  const found: ToolSummary[] = [];

  if (Array.isArray(payload.tools)) {
    for (const tool of payload.tools) {
      if (!tool || typeof tool !== 'object') continue;
      const record = tool as Record<string, unknown>;
      const name = typeof record.name === 'string'
        ? record.name
        : typeof record.id === 'string'
          ? record.id
          : null;
      if (!name) continue;
      found.push({
        name,
        description: typeof record.description === 'string' ? record.description : undefined,
        kind: 'tool',
      });
    }
  }

  if (Array.isArray(payload.capabilities)) {
    for (const capability of payload.capabilities) {
      if (!capability || typeof capability !== 'object') continue;
      const record = capability as Record<string, unknown>;
      const name = typeof record.name === 'string'
        ? record.name
        : typeof record.id === 'string'
          ? record.id
          : null;
      if (!name) continue;
      found.push({
        name,
        description: typeof record.description === 'string' ? record.description : undefined,
        kind: typeof record.type === 'string' && ['tool', 'resource', 'prompt'].includes(record.type)
          ? record.type as 'tool' | 'resource' | 'prompt'
          : 'unknown',
      });
    }
  }

  const meta = payload._meta;
  if (meta && typeof meta === 'object') {
    for (const value of Object.values(meta as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const metaRecord = value as Record<string, unknown>;
      if (Array.isArray(metaRecord.tools)) {
        for (const tool of metaRecord.tools) {
          if (typeof tool === 'string') {
            found.push({ name: tool, kind: 'tool' });
          } else if (tool && typeof tool === 'object') {
            const record = tool as Record<string, unknown>;
            const name = typeof record.name === 'string' ? record.name : null;
            if (!name) continue;
            found.push({
              name,
              description: typeof record.description === 'string' ? record.description : undefined,
              kind: 'tool',
            });
          }
        }
      }
      if (Array.isArray(metaRecord.toolHints)) {
        for (const hint of metaRecord.toolHints) {
          if (!hint || typeof hint !== 'object') continue;
          const record = hint as Record<string, unknown>;
          const name = typeof record.name === 'string' ? record.name : null;
          if (!name) continue;
          found.push({
            name,
            description: typeof record.description === 'string' ? record.description : undefined,
            kind: 'tool',
          });
        }
      }
    }
  }

  return found;
}
