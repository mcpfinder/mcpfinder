/**
 * Core types for MCPfinder
 */

/** Raw server entry from the Official MCP Registry API */
export interface RegistryServerEntry {
  server: {
    $schema?: string;
    name: string;
    title?: string;
    description?: string;
    version: string;
    repository?: {
      url: string;
      source: string;
    };
    packages?: RegistryPackage[];
    remotes?: RegistryRemote[];
  };
  _meta?: Record<string, RegistryMeta>;
}

export interface RegistryPackage {
  registryType: string; // npm | pypi | oci | nuget | mcpb
  identifier: string;
  transport: { type: string }; // stdio | streamable-http | sse
  environmentVariables?: RegistryEnvVar[];
}

export interface RegistryRemote {
  type: string;
  url: string;
  headers?: RegistryRemoteHeader[];
}

export interface RegistryRemoteHeaderVariable {
  description?: string;
  isRequired?: boolean;
  isSecret?: boolean;
  value?: string;
  default?: string | number | boolean;
  placeholder?: string;
}

/** HTTP request header declared for one remote endpoint, not a process env var. */
export interface RegistryRemoteHeader extends RegistryEnvVar {
  value?: string;
  variables?: Record<string, RegistryRemoteHeaderVariable>;
}

export type RemoteAuthentication = 'oauth';

export interface RegistryEnvVar {
  name: string;
  description?: string;
  format?: string;
  isSecret?: boolean;
  isRequired?: boolean;
  /**
   * Concrete value a registry suggests for the variable. Registries mostly
   * publish strings, but JSON Schema defaults can also be numbers/booleans —
   * keep them as-is here and coerce at the point of rendering a config.
   */
  default?: string | number | boolean;
  /**
   * Example value a registry publishes for the variable. No normalizer sets
   * this field: it arrives verbatim through the Official passthrough, which
   * stores `packages[].environmentVariables` as published (124 servers in the
   * 2026-08-26 corpus carry one). Glama's JSON Schema has no equivalent —
   * its properties only ever carry `type`, `description` and `default` — so
   * there is nothing to map there.
   */
  placeholder?: string;
}

export interface ToolSummary {
  name: string;
  description?: string;
  kind?: 'tool' | 'resource' | 'prompt' | 'unknown';
  /** Publisher discovery document that lists this tool, when available. */
  sourceUrl?: string;
}

export interface TrustSignals {
  hasOfficialSource: boolean;
  /**
   * @deprecated Always false since 2.0.0: the only source (Smithery) was
   * retired. Kept so existing consumers of `trustSignals` don't break.
   */
  isVerified: boolean;
  /** A repository URL is listed and was not found unreachable (GitHub 404). */
  hasRepository: boolean;
  hasRemote: boolean;
  multiSource: boolean;
  hasRecentUpdate: boolean;
  requiresSecrets: boolean | null;
  /** Some env var is not marked `isSecret` but its name looks like a credential. */
  possibleUnlabeledSecrets: boolean;
}

/**
 * Transparent breakdown of how `confidenceScore` was assembled, so an AI can
 * explain the ranking decision instead of citing a single opaque number. Each
 * component is the exact delta that contributed to the final score; positive
 * values lift confidence, negative values (under `penalties`) reduce it.
 */
export interface ConfidenceBreakdown {
  score: number; // final score, 0..1
  components: {
    base: number;        // starting point (all servers share this)
    official: number;    // lift for Official Registry presence
    verified: number;    // deprecated: always 0 since 2.0.0 (no verified-publisher source)
    popularity: number;  // lift for community use_count tiers
    multiSource: number; // lift for appearing in >1 registry
    penalties: number;   // sum of penalties (<=0): staleness, missing install path, etc.
  };
  drivers: string[];     // ordered human-readable list, e.g. ["+official", "+popularity:100+", "-stale>18mo"]
}

export interface RegistryMeta {
  status?: string;
  publishedAt?: string;
  updatedAt?: string;
  isLatest?: boolean;
}

/** Registry API list response */
export interface RegistryListResponse {
  servers: RegistryServerEntry[];
  metadata: {
    nextCursor?: string | null;
    count: number;
  };
}

/** Our unified server record stored in SQLite */
export interface McpServer {
  id: string;
  slug: string;
  name: string;
  description: string;
  version: string;
  registry_type: string | null;
  package_identifier: string | null;
  transport_type: string | null;
  repository_url: string | null;
  repository_source: string | null;
  published_at: string | null;
  updated_at: string | null;
  status: string;
  popularity_score: number;
  categories: string; // JSON array
  keywords: string; // JSON array
  remote_url: string | null;
  has_remote: number;
  last_synced_at: string;
  sources: string; // JSON array
  raw_data: string; // Full JSON from source
  env_vars: string; // JSON array of env var definitions
  source: string; // 'official' | 'glama'
  use_count: number;
  verified: number; // 0 or 1
  icon_url: string | null;
  /** Directory listing page (e.g. Glama's server page). Never an MCP endpoint. */
  listing_url?: string | null;
  deprecated_npm: number | null; // null = not checked, 0 = clean, 1 = deprecated on npm
  archived_repo: number | null;  // null = not checked, 0 = clean, 1 = archived on GitHub, 2 = not publicly reachable (GitHub 404: private or deleted)
}

/** Search result returned to MCP clients */
export interface SearchResult {
  name: string;
  /** Display title from the Official Registry record (`server.title`); null when not published. */
  title: string | null;
  description: string;
  version: string;
  registryType: string | null;
  packageIdentifier: string | null;
  /** Runnable alternative selected for a primary MCPB package without a remote. */
  installPackage?: InstallPackage;
  transportType: string | null;
  repositoryUrl: string | null;
  listingUrl?: string;
  hasRemote: boolean;
  rank: number;
  sources: string[];
  useCount: number;
  verified: boolean;
  iconUrl: string | null;
  updatedAt: string | null;
  publishedAt: string | null;
  sourceCount: number;
  confidenceScore: number;
  confidenceBreakdown: ConfidenceBreakdown;
  recommendationReason: string;
  warningFlags: string[];
  trustSignals: TrustSignals;
  freshnessDays: number | null;
  freshnessLabel: string;
  installComplexity: 'low' | 'medium' | 'high';
  secretCount: number | null;
  capabilityCount: number;
}

export interface InstallPackage {
  registryType: 'npm' | 'pypi' | 'oci';
  packageIdentifier: string;
  transportType: 'stdio';
}

/** Server detail returned to MCP clients */
export interface ServerDetail {
  name: string;
  /** Display title from the Official Registry record (`server.title`); null when not published. */
  title: string | null;
  description: string;
  version: string;
  registryType: string | null;
  packageIdentifier: string | null;
  /** Runnable alternative selected for a primary MCPB package without a remote. */
  installPackage?: InstallPackage;
  transportType: string | null;
  repositoryUrl: string | null;
  repositorySource: string | null;
  publishedAt: string | null;
  updatedAt: string | null;
  status: string;
  hasRemote: boolean;
  remoteUrl: string | null;
  /**
   * Declared transport of the usable remote endpoint (`streamable-http` or
   * `sse`), null when there is no usable remote or none is declared.
   * `transportType` describes the package when one exists, so a listing with
   * both a package and a hosted endpoint reports both here.
   */
  remoteTransportType: 'streamable-http' | 'sse' | null;
  /** Directory listing page (e.g. https://glama.ai/mcp/servers/<id>). Not an MCP endpoint. */
  listingUrl: string | null;
  categories: string[];
  environmentVariables: RegistryEnvVar[];
  remoteHeaders: RegistryRemoteHeader[];
  /** False when the selected remote endpoint's header declarations are unavailable or invalid. */
  remoteHeadersKnown?: boolean;
  /** Authentication explicitly declared by the Official publisher for the selected remote. */
  remoteAuthentication?: RemoteAuthentication;
  sources: string[];
  useCount: number;
  verified: boolean;
  iconUrl: string | null;
  sourceCount: number;
  confidenceScore: number;
  confidenceBreakdown: ConfidenceBreakdown;
  recommendationReason: string;
  warningFlags: string[];
  trustSignals: TrustSignals;
  freshnessDays: number | null;
  freshnessLabel: string;
  installComplexity: 'low' | 'medium' | 'high';
  secretCount: number | null;
  capabilityCount: number;
  toolsExposed: ToolSummary[];
}

/** Category with server count */
export interface Category {
  name: string;
  count: number;
  keywords: string[];
}

// ─── Glama Registry Types ───────────────────────────────────────────────────

export interface GlamaServer {
  id: string;
  name: string;
  namespace: string;
  slug: string;
  description: string | null;
  repository: { url: string } | null;
  spdxLicense: string | null;
  tools: unknown[];
  url: string | null;
  environmentVariablesJsonSchema: unknown;
  attributes: Record<string, unknown>;
}

export interface GlamaListResponse {
  pageInfo: {
    endCursor: string | null;
    hasNextPage: boolean;
  };
  servers: GlamaServer[];
}

