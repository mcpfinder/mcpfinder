/**
 * @mcpfinder/core — Shared types, database, sync engine, and search.
 */

// Types
export type {
  RegistryServerEntry,
  RegistryPackage,
  RegistryRemote,
  RegistryRemoteHeader,
  RegistryRemoteHeaderVariable,
  RemoteAuthentication,
  RegistryEnvVar,
  RegistryMeta,
  RegistryListResponse,
  McpServer,
  SearchResult,
  InstallPackage,
  ServerDetail,
  Category,
  ToolSummary,
  TrustSignals,
  ConfidenceBreakdown,
  GlamaServer,
  GlamaListResponse,
} from './types.js';

// Database
export {
  initDatabase,
  closeDatabase,
  checkpointWal,
  getDataDir,
  getCatalogDbPath,
  getLastSyncTimestamp,
  getLastSuccessfulSyncTimestamp,
  getSnapshotInstalledAt,
  markSnapshotInstalled,
  updateSyncLog,
  SNAPSHOT_SOURCE,
} from './db.js';

// Sync
export {
  syncOfficialRegistry,
  syncGlamaRegistry,
  isSyncNeeded,
  getServerCount,
  DEFAULT_SNAPSHOT_FRESH_MINUTES,
} from './sync.js';

// Snapshot bootstrap (fast cold-start)
export {
  bootstrapFromSnapshot,
  fetchSnapshotManifest,
  DEFAULT_SNAPSHOT_BASE,
  DEFAULT_MANIFEST_TIMEOUT_MS,
  DEFAULT_STALL_TIMEOUT_MS,
} from './snapshot.js';
export type { SnapshotManifest, BootstrapResult, BootstrapOptions } from './snapshot.js';
export type { PromoteOutcome } from './snapshot-install.js';
export {
  readSnapshotState,
  readSnapshotStateSync,
  writeSnapshotState,
  publishSnapshotState,
  reconcileSnapshotPointer,
  snapshotStatePath,
  resolveCurrentDbPath,
  pointerNamesStandIn,
  versionedDbPath,
  variantDbPath,
  sweepSnapshotFiles,
  isValidSha256,
  DEFAULT_RETAIN_HOURS,
  DEFAULT_DOWNLOAD_STALE_HOURS,
} from './snapshot-state.js';
export type { SnapshotState, SweepOptions, PublishOutcome } from './snapshot-state.js';

// Build-time enrichment (npm-deprecation / archived-repo probe)
export { enrichDeprecationFlags } from './enrich.js';
export {
  usableRemoteUrl,
  firstUsableRemoteUrl,
  isDirectoryListingUrl,
  normalizeRemoteUrlKey,
} from './remote-url.js';
export { mergeSameRemoteOfficialEntries } from './official-url-merge.js';
export type { OfficialUrlMergeResult } from './official-url-merge.js';
export { NO_INSTALL_METHOD_NOTE, NO_LOCAL_PACKAGE_NOTE } from './install.js';
export type { EnrichResult, DeprecationEnrichResult } from './enrich.js';

// Search
export { searchServers, getServerDetails, findServerByNameOrSlug, getRemoteInstallComplexity } from './search.js';

// Categories
export {
  extractKeywords,
  categorizeServer,
  listCategories,
  getServersByCategory,
  assignCategories,
} from './categories.js';

// Install
export { selectBundleAlternative } from './local-packages.js';
export { getInstallCommand, buildLocalServerEntry, getBundleInstallGuidance, buildEnvPlaceholders, envPlaceholderValue } from './install.js';
export type { InstallCommandOptions, InstallVariant } from './install.js';
export { planRemoteHeaders, remoteHeadersForRow, remoteTransportForRow } from './remote-headers.js';
export type { RemoteHeaderPlan, RemoteTransport } from './remote-headers.js';
export { CLIENTS, buildRemoteServerEntry } from './clients.js';
export type { ClientType, ClientInfo, RemoteEntry } from './clients.js';

// Credential-name hint (advisory only; never changes config values)
export { looksLikeCredentialName, possibleUnlabeledSecrets } from './credential-hint.js';
