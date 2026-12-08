#!/usr/bin/env node
/**
 * MCPfinder MCP Server
 * Your AI's app store for MCP tools — discover and install MCP servers on demand.
 * Aggregates the Official MCP Registry and Glama into a fast, searchable index.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  initDatabase,
  getCatalogDbPath,
  syncOfficialRegistry,
  syncGlamaRegistry,
  isSyncNeeded,
  getServerCount,
  searchServers,
  getServerDetails,
  getRemoteInstallComplexity,
  listCategories,
  getServersByCategory,
  buildLocalServerEntry,
  getBundleInstallGuidance,
  type InstallVariant,
  planRemoteHeaders,
  looksLikeCredentialName,
  possibleUnlabeledSecrets,
  usableRemoteUrl,
  findServerByNameOrSlug,
  remoteTransportForRow,
  buildRemoteServerEntry,
  CLIENTS,
  NO_INSTALL_METHOD_NOTE,
  NO_LOCAL_PACKAGE_NOTE,
  selectBundleAlternative,
} from '@mcpfinder/core';
import { createCatalog } from './catalog.js';
import { reportSyncResults } from './sync-report.js';
import { settleSequentially } from './sync-orchestration.js';

const pkg = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'),
) as { version: string };

// Bootstrap from the hosted snapshot in the background. Downloading tens of
// megabytes before `server.connect` would blow past the client's handshake
// timeout, so the server starts on whatever DB it has and swaps in the snapshot
// when it lands. Disable with MCPFINDER_DISABLE_SNAPSHOT=1; override the URL
// with MCPFINDER_SNAPSHOT_BASE.
// `nominalDbPath` names the family of snapshot files in the data dir; the
// pointer beside it selects the one this install currently serves from.
const nominalDbPath = getCatalogDbPath();
const catalog = createCatalog({
  dbPath: nominalDbPath,
  openDb: (path) => initDatabase(path),
  getDb: () => db,
  setDb: (next) => {
    db = next;
  },
  // Never switch handles out from under a running registry sync.
  quiesce: async () => {
    if (inFlightSync) await inFlightSync.catch(() => {});
  },
});

// Initialize database (created empty on a cold start; a snapshot supersedes it).
// The path comes from the catalog, which resolved the pointer once — resolving
// it a second time here could open a different file than the one it tracks.
let db = initDatabase(catalog.currentDbPath);
catalog.start();

// Create MCP server
const server = new McpServer({
  name: 'mcpfinder',
  version: pkg.version,
});

// ─── Platform Configuration ─────────────────────────────────────────────────

// Paths, top-level keys and notes come from core `CLIENTS`.
type Platform = 'claude-desktop' | 'cursor' | 'claude-code' | 'cline' | 'windsurf' | 'vscode';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function formatUseCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return String(count);
}

function sourceBadges(sources: string[]): string {
  const badges: string[] = [];
  if (sources.includes('official')) badges.push('📦 Official');
  if (sources.includes('glama')) badges.push('🔍 Glama');
  return badges.length > 0 ? badges.join(' | ') : '';
}

// Returns a CallToolResult with both a human-readable text block and a
// machine-readable `structuredContent` field. Clients that understand the
// MCP 2025-12-11 spec can read structuredContent directly; older clients
// fall back to the text block.
function makeTextResponse(text: string, structuredContent?: Record<string, unknown>) {
  const result: {
    content: Array<{ type: 'text'; text: string }>;
    structuredContent?: Record<string, unknown>;
  } = {
    content: [{ type: 'text' as const, text }],
  };
  
  if (structuredContent) {
    result.structuredContent = structuredContent;
    // Also inject it into the text block so clients without structuredContent support can read it
    result.content.push({
      type: 'text' as const,
      text: JSON.stringify(structuredContent, null, 2),
    });
  }
  
  return result;
}

// Tracks an in-flight sync so concurrent calls coalesce into one network fetch.
let inFlightSync: Promise<void> | null = null;

function runSync(): Promise<void> {
  if (inFlightSync) return inFlightSync;
  // A snapshot is downloading or being switched in: skip this round. The fresh
  // snapshot makes the crawl unnecessary, and running one now would either be
  // discarded by the switch or force it to wait for a full sequential sync.
  if (catalog.isBusy()) return Promise.resolve();
  inFlightSync = (async () => {
    const results = await settleSequentially([
      () => syncOfficialRegistry(db),
      () => syncGlamaRegistry(db),
    ]);
    const counts = reportSyncResults(results);
    process.stderr.write(
      `[mcpfinder] Synced: Official=${counts[0]}, Glama=${counts[1]} (${getServerCount(db)} total)\n`,
    );
  })().finally(() => {
    inFlightSync = null;
  });
  return inFlightSync;
}

// Gate every tool call on a usable DB, then keep the data reasonably fresh.
//
// Returns a notice when the snapshot download is still running and there is
// nothing to serve — a bounded, readable answer beats hanging until the client
// times out. Blocks on a live sync only when the DB is empty and no snapshot is
// coming (first run with snapshots disabled). When data exists but is stale,
// the refresh runs in the background so tool calls return immediately with
// last-known-good results — tens of thousands of registry records take longer
// than the SDK's default 60s tool-call timeout.
async function ensureSync(): Promise<string | null> {
  const notice = await catalog.waitUntilUsable();
  if (notice) return notice;

  const count = getServerCount(db);
  if (count === 0) {
    await runSync();
    return null;
  }
  if (isSyncNeeded(db)) void runSync();
  return null;
}

// ─── Output schemas (permissive — let record-shaped nested data through) ────

/** Advisory for env vars the registry did not mark secret but whose name looks like a credential. */
function credentialAdvisory(v: { name: string; isSecret?: boolean }): string {
  return !v.isSecret && looksLikeCredentialName(v.name)
    ? ' — looks like a credential (not marked secret by the registry); treat it as one'
    : '';
}

/** A registry description can require a scheme even when its value template is absent. */
function remoteSecretHeaderHint(renderedValue: string | undefined, isSecret: boolean): string {
  if (!isSecret) return '';
  if (!renderedValue?.includes('<YOUR_VALUE>')) {
    return ' ⚠️ secret — complete the unresolved header template using the published format';
  }
  return renderedValue === '<YOUR_VALUE>'
    ? ' ⚠️ secret — replace <YOUR_VALUE> with the complete header value in the published format'
    : ' ⚠️ secret — replace <YOUR_VALUE> with the secret and keep the surrounding header text in JSON';
}

const nextActionsSchema = z.array(z.string());

// Every tool can answer "not ready yet". That state must stay distinguishable
// from a definitive negative: a structured-output consumer reading `found:
// false` concludes the server does not exist, when in truth the catalog is
// still downloading. So the preparing answer omits `found` entirely and says
// so in `status`, with a retry hint a caller can act on.
const statusSchema = z.enum(['ready', 'preparing']).optional();
const retryAfterSchema = z.number().optional();

/** Structured payload for a call that arrived before the catalog was usable. */
function preparingContent(fields: Record<string, unknown>): Record<string, unknown> {
  return { ...fields, status: 'preparing', retry_after_seconds: 5 };
}

const searchOutputSchema = {
  query: z.string(),
  results: z.array(z.record(z.string(), z.unknown())),
  status: statusSchema,
  retry_after_seconds: retryAfterSchema,
  next_actions: nextActionsSchema,
};

const detailsOutputSchema = {
  // Optional: absent means "no answer yet" (see `status`), not "not found".
  found: z.boolean().optional(),
  status: statusSchema,
  retry_after_seconds: retryAfterSchema,
  server: z.record(z.string(), z.unknown()).optional(),
  name: z.string().optional(),
  next_actions: nextActionsSchema,
};

const installOutputSchema = {
  // `name` is returned in the not-found path so the client knows which lookup failed.
  name: z.string().optional(),
  // Optional: absent means "no answer yet" (see `status`), not "not found".
  found: z.boolean().optional(),
  status: statusSchema,
  retry_after_seconds: retryAfterSchema,
  autoInstallable: z.boolean().optional(),
  server: z.string().optional(),
  platform: z.string().optional(),
  installType: z.string().optional(),
  // Set when no auto-config exists (installType 'none', 'unsupported', or 'mcpb').
  repositoryUrl: z.string().nullable().optional(),
  listingUrl: z.string().nullable().optional(),
  bundleUrl: z.string().optional(),
  configFilePath: z.record(z.string(), z.string()).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  envVarsNeeded: z.array(z.record(z.string(), z.unknown())).optional(),
  remoteHeaders: z.array(z.record(z.string(), z.unknown())).optional(),
  remoteHeadersKnown: z.boolean().optional(),
  remoteAuthentication: z.literal('oauth').optional(),
  safe_to_autoinstall: z.boolean().optional(),
  requires_user_secrets: z.boolean().nullable().optional(),
  possible_unlabeled_secrets: z.array(z.string()).optional(),
  warningFlags: z.array(z.string()).optional(),
  next_actions: nextActionsSchema,
};

const browseOutputSchema = {
  category: z.string().optional(),
  status: statusSchema,
  retry_after_seconds: retryAfterSchema,
  categories: z
    .array(z.object({ name: z.string(), count: z.number() }))
    .optional(),
  results: z.array(z.record(z.string(), z.unknown())).optional(),
  next_actions: nextActionsSchema,
};

// ─── Tool: search_mcp_servers ───────────────────────────────────────────────

server.registerTool(
  'search_mcp_servers',
  {
    description:
      'Call this first whenever the user needs a capability you do not already have. Use it when the user mentions an external service, a database, a filesystem, a SaaS tool, or asks "can you connect to X?". Examples: "connect to postgres" -> query "postgres"; "read my Slack" -> query "slack"; "browse local files" -> query "filesystem". If results are weak, retry with a broader term. After choosing a candidate, call get_server_details before recommending or installing it.',
    inputSchema: {
      query: z.string().default('').describe(
        'Search query — a keyword (e.g., "filesystem"), use case ("query databases"), or technology ("postgres"). ' +
          'Common aliases work: "gh" → github, "pg" → postgres, "k8s" → kubernetes, "db" → database. ' +
          'Leave empty to browse servers: Official Registry entries first, then the most recently updated.',
      ),
      limit: z.number().min(1).max(50).default(10).describe('Maximum results to return (default: 10, max: 50)'),
      transportType: z
        .enum(['stdio', 'streamable-http', 'sse', 'any'])
        .default('any')
        .describe('Filter by transport type'),
      registryType: z
        .enum(['npm', 'pypi', 'oci', 'any'])
        .default('any')
        .describe('Filter by package registry type'),
      registrySource: z
        .enum(['official', 'glama', 'any'])
        .default('any')
        .describe('Filter by registry source'),
    },
    outputSchema: searchOutputSchema,
  },
  async ({ query, limit, transportType, registryType, registrySource }) => {
    const preparing = await ensureSync();
    if (preparing) {
      return makeTextResponse(
        preparing,
        preparingContent({
          query,
          results: [],
          next_actions: [`search_mcp_servers(query="${query}")`],
        }),
      );
    }

    const results = searchServers(db, query, limit, {
      transportType: transportType === 'any' ? undefined : transportType,
      registryType: registryType === 'any' ? undefined : registryType,
      registrySource: registrySource === 'any' ? undefined : registrySource,
    }, { preferRemote: true });

    if (results.length === 0) {
      return makeTextResponse(
        `No servers found for "${query}". Try a broader term, a synonym, or browse categories.`,
        {
          query,
          results: [],
          next_actions: ['browse_categories()', 'search_mcp_servers(query="<broader term>")'],
        },
      );
    }

    const formatted = results
      .map((r) => {
        const badges = sourceBadges(r.sources);
        return (
          `${r.rank}. **${r.title ? `${r.title} (${r.name})` : r.name}** (v${r.version || 'n/a'})\n` +
          `   ${r.description}\n` +
          `   ${r.installPackage ? 'Primary package' : 'Package'}: ${r.packageIdentifier || 'N/A'} | Transport: ${r.transportType || 'N/A'}` +
          (r.installPackage ? ` | Install package: ${r.installPackage.packageIdentifier} (${r.installPackage.registryType})` : '') +
          (r.hasRemote ? ' | 🌐 Remote available' : '') +
          (r.warningFlags.includes('bundle-import-required') ? ' | Manual bundle import required' : '') +
          (badges ? `\n   ${badges}` : '')
        );
      })
      .join('\n\n');

    return makeTextResponse(
      query.trim()
        ? `Found ${results.length} MCP server(s) for "${query}":\n\n${formatted}\n\nCall get_server_details on the best candidate before recommending or installing it.`
        : `Top ${results.length} MCP servers (Official Registry first, then most recently updated):\n\n${formatted}\n\nCall get_server_details on a candidate before recommending or installing it.`,
      {
        query,
        results: results.map((r) => ({
          name: r.name,
          title: r.title,
          packageIdentifier: r.packageIdentifier,
          registryType: r.registryType,
          ...(r.installPackage ? { installPackage: r.installPackage } : {}),
          transportType: r.transportType,
          hasRemote: r.hasRemote,
          sources: r.sources,
          updatedAt: r.updatedAt,
          confidenceScore: r.confidenceScore,
          confidenceBreakdown: r.confidenceBreakdown,
          recommendationReason: r.recommendationReason,
          warningFlags: r.warningFlags,
          installComplexity: r.installComplexity,
        })),
        next_actions: results.slice(0, 3).map((r) => `get_server_details(name="${r.name}")`),
      },
    );
  },
);

// ─── Tool: get_server_details ───────────────────────────────────────────────

server.registerTool(
  'get_server_details',
  {
    description:
      'Always call this before recommending or installing a server. It returns the metadata you need to judge safety and fit: install method, transport, local environment variables, remote HTTP headers and whether header metadata is known, source count, trust signals, warnings, and any discovered tools/capabilities. Use it to warn the user about secrets, stale projects, or weak metadata before calling get_install_config.',
    inputSchema: {
      name: z
        .string()
        .describe('Server name (e.g., "io.modelcontextprotocol/filesystem") or slug (e.g., "filesystem")'),
    },
    outputSchema: detailsOutputSchema,
  },
  async ({ name }) => {
    const preparing = await ensureSync();
    if (preparing) {
      return makeTextResponse(
        preparing,
        preparingContent({
          name,
          next_actions: [`get_server_details(name="${name}")`],
        }),
      );
    }

    const detail = getServerDetails(db, name);
    if (!detail) {
      return makeTextResponse(`Server "${name}" not found. Search first with search_mcp_servers.`, {
        name,
        found: false,
        next_actions: ['search_mcp_servers(query="<keyword>")'],
      });
    }

    const needsBundleImport = detail.warningFlags.includes('bundle-import-required');
    const installPackage = detail.installPackage;
    const selectedInstallType = detail.hasRemote ? 'remote'
      : installPackage?.registryType === 'oci' ? 'docker'
        : installPackage?.registryType ?? detail.registryType;
    const remotePlan = detail.hasRemote
      ? planRemoteHeaders(detail.remoteHeaders, detail.remoteHeadersKnown === true) : null;
    const selectedSecretCount = remotePlan ? remotePlan.requiredSecretCount : detail.secretCount;
    const selectedTrustSignals = remotePlan ? {
      ...detail.trustSignals,
      requiresSecrets: remotePlan.requiresUserSecrets,
      possibleUnlabeledSecrets: remotePlan.possibleUnlabeledSecrets.length > 0,
    } : detail.trustSignals;
    const selectedInstallComplexity = remotePlan
      ? getRemoteInstallComplexity(remotePlan.requiredSecretCount) : detail.installComplexity;
    const envSection =
      detail.environmentVariables.length > 0
        ? `\n\n**${detail.hasRemote ? 'Registry environment variable hints (not used for the remote URL)' : 'Environment Variables'}:**\n` +
          detail.environmentVariables
            .map(
              (v) =>
                `- \`${v.name}\`: ${v.description || 'No description'}${v.isSecret ? ' (secret)' : ''}${credentialAdvisory(v)}`,
            )
            .join('\n')
        : '';
    const plannedHeaders = remotePlan
      ? [...remotePlan.requiredHeaders, ...remotePlan.optionalHeaders] : [];
    const remoteHeaderSection = remotePlan && !remotePlan.known
      ? '\n\n**HTTP headers:** Metadata unavailable for this remote URL. Verify required HTTP headers with the publisher.'
      : remotePlan && plannedHeaders.length > 0
        ? '\n\n**HTTP headers for the selected remote URL:**\n' +
          plannedHeaders.map((h) => {
            const secret = h.isRequired
              ? remotePlan.requiredSecretHeaders.includes(h)
              : h.isSecret === true;
            const advisory = remotePlan.possibleUnlabeledSecrets.includes(h.name)
              ? ' (possible credential; registry did not mark it secret)' : '';
            return `- \`${h.name}\` (${h.isRequired ? 'required' : 'optional'}): ${h.description || 'No description'}${secret ? ' (secret)' : ''}${advisory}`;
          }).join('\n')
        : '';

    const badges = sourceBadges(detail.sources);
    const toolSection =
      detail.toolsExposed.length > 0
        ? '\n\n**Tools Exposed:**\n' +
          detail.toolsExposed
            .slice(0, 15)
            .map((tool) => `- \`${tool.name}\`${tool.description ? `: ${tool.description}` : ''}`)
            .join('\n')
        : '';
    const warningsSection =
      detail.warningFlags.length > 0 ? `**Warnings:** ${detail.warningFlags.join(', ')}` : '';
    const trustSection = [
      `**Freshness:** ${detail.freshnessLabel}${detail.freshnessDays !== null ? ` (${detail.freshnessDays}d)` : ''}`,
      `**Install Complexity:** ${selectedInstallComplexity}`,
      detail.hasRemote
        ? `**Required remote secret headers:** ${selectedSecretCount ?? 'unknown'}`
        : `**Secrets Required:** ${selectedSecretCount}`,
      `**Requires Secrets:** ${selectedTrustSignals.requiresSecrets === null ? 'unknown' : selectedTrustSignals.requiresSecrets ? 'yes' : 'no'}`,
      `**Possible Unlabeled Secrets:** ${selectedTrustSignals.possibleUnlabeledSecrets ? 'yes' : 'no'}`,
      `**Capabilities Discovered:** ${detail.capabilityCount}`,
      `**Trust Signals:** ${
        [
          selectedTrustSignals.hasOfficialSource ? 'official' : '',
          selectedTrustSignals.multiSource ? 'multi-source' : '',
          selectedTrustSignals.hasRepository ? 'repository' : '',
          selectedTrustSignals.hasRemote ? 'remote' : '',
          selectedTrustSignals.hasRecentUpdate ? 'recent-update' : '',
        ]
          .filter(Boolean)
          .join(', ') || 'none'
      }`,
    ].join('\n');

    const text = [
      `# ${detail.title ? `${detail.title} (${detail.name})` : detail.name}`,
      '',
      detail.description,
      '',
      `**Version:** ${detail.version || 'N/A'}`,
      `**Status:** ${detail.status}`,
      detail.hasRemote ? '**Default install method:** Remote HTTP' : '',
      needsBundleImport ? '**Install method:** Manual desktop extension import' : '',
      `**${installPackage ? 'Primary package' : detail.hasRemote ? 'Package (local alternative)' : 'Package'}:** ${detail.packageIdentifier || 'N/A'} (${detail.registryType || 'unknown'})`,
      installPackage ? `**Default install package:** ${installPackage.packageIdentifier} (${installPackage.registryType})` : '',
      `**${detail.hasRemote && detail.packageIdentifier ? 'Package transport' : 'Transport'}:** ${(installPackage ? installPackage.transportType : detail.transportType) || 'N/A'}`,
      `**Repository:** ${detail.repositoryUrl || 'N/A'}`,
      detail.hasRemote ? `**Remote URL:** ${detail.remoteUrl}` : '',
      detail.remoteTransportType ? `**Remote transport:** ${detail.remoteTransportType}` : '',
      detail.remoteAuthentication === 'oauth' ? '**Remote authentication:** OAuth sign-in (declared by the publisher).' : '',
      detail.listingUrl ? `**Listing:** ${detail.listingUrl}` : '',
      `**Published:** ${detail.publishedAt || 'N/A'}`,
      `**Updated:** ${detail.updatedAt || 'N/A'}`,
      detail.categories.length > 0 ? `**Categories:** ${detail.categories.join(', ')}` : '',
      badges ? `**Sources:** ${badges}` : '',
      `**Source Count:** ${detail.sourceCount}`,
      `**Confidence:** ${detail.confidenceScore}${
        detail.confidenceBreakdown?.drivers?.length
          ? ` (${detail.confidenceBreakdown.drivers.join(', ')})`
          : ''
      }`,
      `**Why recommended:** ${detail.recommendationReason}`,
      detail.useCount > 0 ? `**Popularity:** ${formatUseCount(detail.useCount)} uses` : '',
      trustSection,
      warningsSection,
      toolSection,
      remoteHeaderSection,
      envSection,
      '',
      'If this looks acceptable, call get_install_config for client-specific setup guidance.',
    ]
      .filter(Boolean)
      .join('\n');

    return makeTextResponse(text, {
      found: true,
      server: {
        name: detail.name,
        title: detail.title,
        registryType: detail.registryType,
        packageIdentifier: detail.packageIdentifier,
        transportType: detail.transportType,
        selectedInstallType,
        ...(installPackage ? { installPackage } : {}),
        repositoryUrl: detail.repositoryUrl,
        remoteUrl: detail.remoteUrl,
        remoteTransportType: detail.remoteTransportType,
        listingUrl: detail.listingUrl,
        categories: detail.categories,
        sources: detail.sources,
        sourceCount: detail.sourceCount,
        useCount: detail.useCount,
        verified: detail.verified,
        confidenceScore: detail.confidenceScore,
        confidenceBreakdown: detail.confidenceBreakdown,
        recommendationReason: detail.recommendationReason,
        warningFlags: detail.warningFlags,
        trustSignals: selectedTrustSignals,
        freshnessDays: detail.freshnessDays,
        freshnessLabel: detail.freshnessLabel,
        installComplexity: selectedInstallComplexity,
        secretCount: selectedSecretCount,
        capabilityCount: detail.capabilityCount,
        environmentVariables: detail.environmentVariables,
        remoteHeaders: plannedHeaders,
        ...(remotePlan ? { remoteHeadersKnown: remotePlan.known } : {}),
        ...(detail.remoteAuthentication ? { remoteAuthentication: detail.remoteAuthentication } : {}),
        toolsExposed: detail.toolsExposed,
      },
      next_actions: [`get_install_config(name="${detail.name}", platform="claude-desktop")`],
    });
  },
);

// ─── Tool: get_install_config ───────────────────────────────────────────────

async function buildInstallConfigResponse(name: string, platform: Platform, variant?: InstallVariant) {
  const variantArg = variant ? `, variant="${variant}"` : '';
  const preparing = await ensureSync();
  if (preparing) {
    return makeTextResponse(
      preparing,
      preparingContent({
        name,
        next_actions: [`get_install_config(name="${name}", platform="${platform}"${variantArg})`],
      }),
    );
  }

  const detail = getServerDetails(db, name);
  if (!detail) {
    return makeTextResponse(`Server "${name}" not found. Try searching with search_mcp_servers first.`, {
      server: name,
      found: false,
      next_actions: ['search_mcp_servers(query="<keyword>")'],
    });
  }

  const serverKey = detail.name.includes('/') ? detail.name.split('/').pop() || detail.name : detail.name;
  const row = findServerByNameOrSlug(db, name);
  // Without a remote this is the default alternative; with one it serves an
  // explicit local request and the "also available" note.
  const localAlternative = row ? selectBundleAlternative(row, true) : null;
  const envVars = localAlternative?.environmentVariables ?? (detail.environmentVariables || []);
  const remotePlan = planRemoteHeaders(detail.remoteHeaders, detail.remoteHeadersKnown === true);
  const platformInfo = CLIENTS[platform];
  // Never hand out a URL on a retired host (see core remote-url.ts), even if an
  // older catalog still has one on the row.
  const usableRemote = detail.hasRemote ? usableRemoteUrl(detail.remoteUrl) : null;
  const remoteUrl = variant === 'local' ? null : usableRemote;
  if (variant === 'remote' && !remoteUrl) {
    return makeTextResponse(
      `${detail.name} has no hosted endpoint. Call get_install_config without variant for its local install config.`,
      {
        found: true,
        autoInstallable: false,
        server: detail.name,
        platform,
        installType: 'none',
        repositoryUrl: detail.repositoryUrl,
        listingUrl: detail.listingUrl,
        warningFlags: detail.warningFlags,
        next_actions: [`get_install_config(name="${detail.name}", platform="${platform}")`],
      },
    );
  }
  const localEntry = row ? buildLocalServerEntry(row, envVars, localAlternative) : null;
  const local = remoteUrl ? null : localEntry;
  // A listing can publish both; mention the method the default did not pick.
  const alternativeNote = !variant && remoteUrl && localEntry
    ? 'A local package is also available: call get_install_config with variant: "local" for that config.'
    : null;

  let serverConfig: Record<string, unknown>;
  let installType: string;
  let omittedEnvVars: string[] = [];
  let remoteNotes: string[] = [];
  let postInstall = platformInfo.postInstall;

  if (remoteUrl) {
    const transport = row ? remoteTransportForRow(row) : 'http';
    const remote = buildRemoteServerEntry(platform, serverKey, remoteUrl, transport, remotePlan.headers, detail.remoteAuthentication);
    serverConfig = remote.entry;
    remoteNotes = remote.notes;
    postInstall = remote.postInstall;
    installType = 'remote';
  } else if (local) {
    serverConfig = local.entry;
    installType = local.installType;
    omittedEnvVars = local.omittedEnvVars;
  } else {
    const bundle = detail.registryType === 'mcpb' ? getBundleInstallGuidance(detail.packageIdentifier, platform) : null;
    const noPackage = !detail.packageIdentifier;
    const fallbackLines = [
      `# Install ${detail.name} on ${platformInfo.displayName}`,
      '',
      bundle?.instructions ?? (noPackage
        ? (variant === 'local' && usableRemote ? NO_LOCAL_PACKAGE_NOTE : NO_INSTALL_METHOD_NOTE)
        : `Auto-config is not available for this server (registry type: ${detail.registryType || 'unknown'}).`),
      '',
      detail.repositoryUrl
        ? `Check the repository for manual install instructions: ${detail.repositoryUrl}`
        : 'No repository URL available.',
    ];
    if (detail.listingUrl) fallbackLines.push(`Directory listing: ${detail.listingUrl}`);
    if (envVars.length > 0) {
      fallbackLines.push('', bundle ? '**Registry environment variable hints:**' : '**Required environment variables:**');
      for (const v of envVars) {
        fallbackLines.push(
          `- \`${v.name}\`: ${v.description || 'No description'}${v.isSecret ? ' (secret)' : ''}${credentialAdvisory(v)}`,
        );
      }
    }
    return makeTextResponse(fallbackLines.join('\n'), {
      found: true,
      autoInstallable: false,
      installType: bundle?.bundleUrl ? 'mcpb' : bundle || !noPackage ? 'unsupported' : 'none',
      repositoryUrl: detail.repositoryUrl,
      listingUrl: detail.listingUrl,
      ...(bundle ? { safe_to_autoinstall: false } : {}),
      ...(bundle?.bundleUrl ? { bundleUrl: bundle.bundleUrl } : {}),
      possible_unlabeled_secrets: possibleUnlabeledSecrets(envVars),
      warningFlags: detail.warningFlags,
      next_actions: [],
    });
  }

  const wrapper: Record<string, unknown> = {
    [platformInfo.topLevelKey]: { [serverKey]: serverConfig },
  };
  const snippet = JSON.stringify(wrapper, null, 2);

  const configPath = `  macOS: ${platformInfo.configPaths.mac}\n  Windows: ${platformInfo.configPaths.windows}\n  Linux: ${platformInfo.configPaths.linux}` +
    (platformInfo.configNote ? `\n\n${platformInfo.configNote}` : '');

  const sections: string[] = [
    `# Install ${detail.name} on ${platformInfo.displayName}`,
    '',
    installType === 'remote'
      ? 'Hosted/remote server. No local package install is needed.'
      : `Local server run via ${installType === 'npm' ? 'npx' : installType === 'pypi' ? 'uvx' : 'docker'}.`,
    ...(alternativeNote ? ['', alternativeNote] : []),
    '',
    '## Config file',
    configPath,
    '',
    '## JSON to add',
    '```json',
    snippet,
    '```',
  ];

  if (remoteUrl) {
    if (remoteNotes.length > 0) sections.push('', '## Notes', ...remoteNotes);
    if (!remotePlan.known) {
      sections.push('', '## HTTP headers',
        'Header metadata is unavailable for this remote URL. Verify required HTTP headers before installing.');
    }
    if (remotePlan.requiredHeaders.length > 0) {
      sections.push('', '## Required HTTP headers');
      for (const h of remotePlan.requiredHeaders) {
        const isSecret = remotePlan.requiredSecretHeaders.includes(h);
        const advisory = remotePlan.possibleUnlabeledSecrets.includes(h.name)
          ? ' — possible credential; registry did not mark it secret' : '';
        sections.push(`- \`${h.name}\`: ${h.description || 'No description'}${remoteSecretHeaderHint(remotePlan.headers[h.name], isSecret)}${advisory}`);
      }
    }
    if (remotePlan.optionalHeaders.length > 0) {
      sections.push('', '## Optional HTTP headers');
      for (const h of remotePlan.optionalHeaders) {
        sections.push(`- \`${h.name}\`: ${h.description || 'No description'}${h.isSecret ? ' (secret)' : ''}`);
      }
    }
  } else if (envVars.length > 0) {
    sections.push('', '## Required environment variables');
    for (const v of envVars) {
      sections.push(
        `- \`${v.name}\`: ${v.description || 'No description'}${v.isSecret ? ' ⚠️ secret — replace <YOUR_VALUE> with your actual value' : ''}${omittedEnvVars.includes(v.name) ? ' (not set in the config above; add it only if you need it)' : ''}${credentialAdvisory(v)}`,
      );
    }
  }

  sections.push('', '## After adding the config', postInstall);

  return makeTextResponse(sections.join('\n'), {
    found: true,
    autoInstallable: true,
    server: detail.name,
    platform,
    installType,
    configFilePath: platformInfo.configPaths,
    config: wrapper,
    envVarsNeeded: remoteUrl ? [] : envVars,
    remoteHeaders: remoteUrl ? [...remotePlan.requiredHeaders, ...remotePlan.optionalHeaders] : [],
    ...(remoteUrl ? { remoteHeadersKnown: remotePlan.known } : {}),
    ...(remoteUrl && detail.remoteAuthentication ? { remoteAuthentication: detail.remoteAuthentication } : {}),
    safe_to_autoinstall: remoteUrl ? remotePlan.safeToAutoinstall : envVars.length === 0,
    requires_user_secrets: remoteUrl ? remotePlan.requiresUserSecrets : envVars.some((v) => v.isSecret),
    possible_unlabeled_secrets: remoteUrl ? remotePlan.possibleUnlabeledSecrets : possibleUnlabeledSecrets(envVars),
    warningFlags: detail.warningFlags,
    next_actions: [],
  });
}

server.registerTool(
  'get_install_config',
  {
    description:
      'Use this after get_server_details to generate a client-specific JSON config snippet (claude-desktop, cursor, claude-code, cline, windsurf, or vscode for VS Code\'s native .vscode/mcp.json), or manual setup guidance for an MCPB desktop extension. Results include paths, local env vars or remote HTTP headers (required and optional), OAuth sign-in guidance when the publisher declares it, restart guidance, and safety flags. Unknown header metadata requires manual verification and sets requires_user_secrets to null.',
    inputSchema: {
      name: z
        .string()
        .describe('Server name or slug (e.g., "filesystem", "io.modelcontextprotocol/filesystem")'),
      platform: z
        .enum(['claude-desktop', 'cursor', 'claude-code', 'cline', 'windsurf', 'vscode'])
        .default('claude-desktop')
        .describe('Target platform for install config'),
      variant: z
        .enum(['local', 'remote'])
        .optional()
        .describe('For listings with both a package and a hosted endpoint: "local" for the package config, "remote" for the hosted endpoint. Omit for the default choice (hosted endpoint first).'),
    },
    outputSchema: installOutputSchema,
  },
  async ({ name, platform, variant }) => buildInstallConfigResponse(name, platform, variant),
);

// ─── Tool: browse_categories ────────────────────────────────────────────────

server.registerTool(
  'browse_categories',
  {
    description:
      'Single-call category browser for broad discovery. Call with no `category` to list all categories with counts; call with a `category` to get the highest-signal servers in that category. Prefer search_mcp_servers when the user names a concrete technology like Slack, Postgres, GitHub, or Notion; use this when discovery is domain-driven (database, filesystem, communication, security, ai, etc.).',
    inputSchema: {
      category: z
        .string()
        .optional()
        .describe('Optional category name; omit to list all categories'),
      limit: z
        .number()
        .min(1)
        .max(50)
        .default(20)
        .describe('Maximum results when category is provided (default: 20, max: 50)'),
    },
    outputSchema: browseOutputSchema,
  },
  async ({ category, limit }) => {
    const preparing = await ensureSync();
    if (preparing) {
      return makeTextResponse(
        preparing,
        preparingContent({
          category,
          results: [],
          next_actions: ['browse_categories()'],
        }),
      );
    }

    if (!category) {
      const categories = listCategories(db);
      if (categories.length === 0) {
        return makeTextResponse(
          'No categories found. The database may be empty; try search_mcp_servers to trigger a sync.',
          {
            categories: [],
            next_actions: ['search_mcp_servers(query="filesystem")'],
          },
        );
      }
      const formatted = categories
        .map((c: { name: string; count: number }) => `- **${c.name}** (${c.count} servers)`)
        .join('\n');
      return makeTextResponse(
        `MCP Server Categories:\n\n${formatted}\n\nCall browse_categories(category="<name>") to see top servers in a category.`,
        {
          categories,
          next_actions: categories.slice(0, 3).map((c) => `browse_categories(category="${c.name}")`),
        },
      );
    }

    const servers = getServersByCategory(db, category.toLowerCase(), limit);
    if (servers.length === 0) {
      return makeTextResponse(
        `No servers found in category "${category}". Call browse_categories() with no argument to list available categories.`,
        {
          category,
          results: [],
          next_actions: ['browse_categories()'],
        },
      );
    }

    const formatted = servers
      .map((s, idx) => `${idx + 1}. **${s.name}** (v${s.version})\n   ${s.description}`)
      .join('\n\n');
    return makeTextResponse(
      `Servers in category "${category}" (${servers.length}):\n\n${formatted}\n\nCall get_server_details on a candidate before installation.`,
      {
        category,
        results: servers,
        next_actions: servers.slice(0, 3).map((s) => `get_server_details(name="${s.name}")`),
      },
    );
  },
);

// ─── Start the server ───────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Kick off a background refresh after connecting so the first tool call
  // is served from the existing DB while a new snapshot lands.
  if (getServerCount(db) > 0 && isSyncNeeded(db)) void runSync();
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
