/**
 * Generate installation commands for MCP servers.
 * Supports Claude Desktop, Cursor, Claude Code, Cline, Windsurf, VS Code, and generic configurations.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { RegistryEnvVar, RegistryRemoteHeader, RemoteAuthentication } from './types.js';
import { findServerByNameOrSlug } from './search.js';
import { usableRemoteUrl } from './remote-url.js';
import { declaredRemoteAuthenticationForRow, planRemoteHeaders, remoteHeadersForRow, remoteTransportForRow, type RemoteTransport } from './remote-headers.js';
import { CLIENTS, buildRemoteServerEntry, type ClientType } from './clients.js';
import { fixedPackageArgs, fixedRuntimeArgs, isRunnableRegistryType, officialEnvVars, omittedOfficialEnvNames, runtimeArgsNamePackage, parsePackageEnvVars, selectBundleAlternative, type LocalInstallRow } from './local-packages.js';

export type { ClientType } from './clients.js';

export interface InstallConfig {
  client: ClientType;
  serverName: string;
  configFilePath: string;
  config: Record<string, unknown>;
  instructions: string;
  postInstallNote: string;
  envVarsNeeded: RegistryEnvVar[];
  remoteHeaders?: RegistryRemoteHeader[];
  remoteHeadersKnown?: boolean;
  remoteAuthentication?: RemoteAuthentication;
}

/**
 * Coerce a registry-provided value into something that can sit in a config
 * file. Anything that is not a scalar (objects, arrays, null, NaN) is dropped
 * so the caller falls through to the next preference instead of emitting
 * `[object Object]`.
 */
function envValueToString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : undefined;
  if (typeof value === 'boolean') return String(value);
  return undefined;
}

/**
 * Value to put in the `env` block of a generated config. Secrets always get a
 * placeholder the user must replace; everything else prefers a concrete value
 * published by the registry (`default`, then `placeholder`) and falls back to
 * `<VALUE>`. Descriptions are prose and belong in the "Required environment
 * variables" section, never in the JSON snippet.
 */
export function envPlaceholderValue(v: RegistryEnvVar): string {
  if (v.isSecret) return '<YOUR_VALUE>';
  return envValueToString(v.default) ?? envValueToString(v.placeholder) ?? '<VALUE>';
}

/** Build the `env` map of a generated config from registry env var definitions. */
export function buildEnvPlaceholders(envVars: RegistryEnvVar[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const v of envVars) {
    env[v.name] = envPlaceholderValue(v);
  }
  return env;
}

/**
 * Shown when a server has neither a known package nor a remote MCP endpoint.
 * A directory listing page (listing_url) is never offered as an MCP URL.
 */
export const NO_INSTALL_METHOD_NOTE =
  'No install method known: no package and no remote MCP endpoint is published for this server. See its listing or repository for setup instructions.';

/** Shown for `variant: 'local'` when the server publishes no package but is hosted. */
export const NO_LOCAL_PACKAGE_NOTE =
  'No local package is published for this server; it is hosted. Request variant "remote" for its config.';

/** Manual guidance for a selected MCPB package. The package URL is never a launcher. */
export function getBundleInstallGuidance(packageId: string | null, client: ClientType): {
  bundleUrl: string | null;
  instructions: string;
} {
  if (client !== 'claude-desktop') {
    return {
      bundleUrl: null,
      instructions: `MCPB import is unavailable for ${CLIENTS[client].displayName} through MCPfinder. Check the repository or listing for client-specific setup instructions.`,
    };
  }

  const url = packageId && /^https:\/\/[^/?#@]+\//i.test(packageId) && !/[\s\\\p{Cc}]/u.test(packageId)
    ? URL.parse(packageId)
    : null;
  if (!url || !url.pathname.toLowerCase().endsWith('.mcpb') || !usableRemoteUrl(url.href)) {
    return {
      bundleUrl: null,
      instructions: 'The registry metadata lacks a usable HTTPS .mcpb download. Check the repository or listing for setup instructions.',
    };
  }

  return {
    bundleUrl: url.href,
    instructions: `Download the .mcpb file from ${url.href}\n\nIn Claude Desktop, go to Settings > Desktop app and select Manage next to Extensions. Open Advanced settings, choose Install Extension… under Extension Developer, and select the downloaded file.`,
  };
}

/** Shared local launcher entry for the CLI and the stdio MCP tool. */
export function buildLocalServerEntry(
  row: LocalInstallRow,
  envVars: RegistryEnvVar[],
  alternative = selectBundleAlternative(row),
): {
  installType: 'npm' | 'pypi' | 'docker';
  entry: Record<string, unknown>;
  /** Listed env vars left out of the entry: optional Official ones without a value, and extras an Official declaration does not include. */
  omittedEnvVars: string[];
} | null {
  const type = alternative?.installPackage.registryType ?? row.registry_type;
  const packageId = alternative?.installPackage.packageIdentifier ?? row.package_identifier;
  if (!packageId || !isRunnableRegistryType(type)) return null;

  const runtimeArgs = fixedRuntimeArgs(row, alternative) ?? [];
  const args = [
    ...runtimeArgs,
    ...(runtimeArgsNamePackage(type, runtimeArgs, packageId) ? [] : [packageId]),
    ...fixedPackageArgs(row, alternative),
  ];
  // An Official env declaration wins over the merged list; then optional
  // Official variables without a value are left out.
  const omittedOptional = omittedOfficialEnvNames(row, alternative);
  const listed = alternative?.environmentVariables ?? envVars;
  const inputs = (officialEnvVars(row, alternative) ?? listed).filter((v) => !omittedOptional.has(v.name));
  const inConfig = new Set(inputs.map((v) => v.name));
  const omitted = listed.map((v) => v.name).filter((name) => !inConfig.has(name));
  if (type === 'oci') {
    const envFlags = inputs.flatMap((v) => ['-e', `${v.name}=<YOUR_VALUE>`]);
    return {
      installType: 'docker',
      entry: { command: 'docker', args: ['run', '-i', ...envFlags, ...args] },
      omittedEnvVars: omitted,
    };
  }

  const env = buildEnvPlaceholders(inputs);
  const entry: Record<string, unknown> = type === 'npm'
    // npx -y must precede everything else; drop a duplicate from runtime args.
    ? { command: 'npx', args: ['-y', ...args.filter((arg, i) => i >= runtimeArgs.length || (arg !== '-y' && arg !== '--yes'))] }
    : { command: 'uvx', args };
  if (Object.keys(env).length > 0) entry.env = env;
  return { installType: type, entry, omittedEnvVars: omitted };
}

const LOCAL_INSTALL_INSTRUCTIONS = {
  npm: undefined,
  pypi: 'Install via uvx (recommended) or pip.',
  docker: 'Run via Docker container.',
};

export type InstallVariant = 'local' | 'remote';

export interface InstallCommandOptions {
  /**
   * Which install method to generate for a listing that may publish both a
   * package and a hosted endpoint. Omitted: the local package when one is
   * runnable, otherwise the remote endpoint. `'local'`: never the remote
   * endpoint (the package entry, or the manual-guidance fallback).
   * `'remote'`: only the hosted endpoint; returns null when none is usable.
   */
  variant?: InstallVariant;
}

/**
 * Generate install configuration for a specific MCP server and client.
 * Returns null when the server is unknown, or for `variant: 'remote'` when it
 * has no usable remote endpoint.
 */
export function getInstallCommand(
  db: DatabaseSync,
  nameOrSlug: string,
  client: ClientType = 'claude-desktop',
  options: InstallCommandOptions = {},
): InstallConfig | null {
  const row = findServerByNameOrSlug(db, nameOrSlug);

  if (!row) return null;
  const { variant } = options;

  const alternative = selectBundleAlternative(row, variant === 'local');
  const envVars = alternative?.environmentVariables ?? parsePackageEnvVars(row.env_vars);

  const serverKey = row.slug || row.name.split('/').pop() || row.name;

  const local = variant === 'remote' ? null : buildLocalServerEntry(row, envVars, alternative);
  if (local) {
    const config = wrap(client, serverKey, local.entry);
    const meta = buildInstructions(config, client, LOCAL_INSTALL_INSTRUCTIONS[local.installType]);
    if (!variant && row.has_remote && usableRemoteUrl(row.remote_url)) {
      meta.instructions += '\n\nA hosted endpoint is also available: request variant "remote" for its config.';
    }
    return { client, serverName: serverKey, ...meta, config, envVarsNeeded: envVars };
  }

  const remoteUrl = row.has_remote && variant !== 'local' ? usableRemoteUrl(row.remote_url) : null;
  if (variant === 'remote' && !remoteUrl) return null;
  if (remoteUrl) {
    const remote = remoteHeadersForRow(row);
    return generateRemoteConfig(serverKey, remoteUrl, remoteTransportForRow(row), remote.headers, remote.known,
      declaredRemoteAuthenticationForRow(row), client);
  }

  const bundle = row.registry_type === 'mcpb' ? getBundleInstallGuidance(row.package_identifier, client) : null;
  const noPackage = !row.package_identifier;
  const noPackageNote = variant === 'local' && row.has_remote && usableRemoteUrl(row.remote_url)
    ? NO_LOCAL_PACKAGE_NOTE : NO_INSTALL_METHOD_NOTE;
  return {
    client,
    serverName: serverKey,
    configFilePath: bundle ? '' : CLIENTS[client].configPaths.mac,
    config: {
      note: bundle?.instructions ?? (noPackage
        ? noPackageNote
        : `Unable to generate auto-config for registry type ${row.registry_type || 'unknown'}. Check the repository for installation instructions.`),
      repositoryUrl: row.repository_url,
      listingUrl: row.listing_url ?? null,
      registryType: row.registry_type,
      packageIdentifier: row.package_identifier,
      ...(bundle?.bundleUrl ? { bundleUrl: bundle.bundleUrl } : {}),
    },
    instructions: [
      bundle?.instructions ?? (noPackage
        ? noPackageNote
        : `Could not auto-generate config (registry type: ${row.registry_type || 'unknown'}).`),
      row.repository_url ? `Repository: ${row.repository_url}` : null,
      row.listing_url ? `Listing: ${row.listing_url}` : null,
      !row.repository_url && !row.listing_url ? 'No repository or listing URL is known.' : null,
    ].filter(Boolean).join('\n'),
    postInstallNote: '',
    envVarsNeeded: envVars,
  };
}

function wrap(client: ClientType, serverKey: string, entry: Record<string, unknown>): Record<string, unknown> {
  return { [CLIENTS[client].topLevelKey]: { [serverKey]: entry } };
}

function buildInstructions(
  mcpConfig: Record<string, unknown>,
  client: ClientType,
  prefix?: string,
): { instructions: string; configFilePath: string; postInstallNote: string } {
  const info = CLIENTS[client];
  const { mac, windows, linux } = info.configPaths;
  const json = JSON.stringify(mcpConfig, null, 2);
  const prefixStr = prefix ? `${prefix}\n\n` : '';
  const otherPaths = [
    windows !== mac ? `On Windows: ${windows}` : null,
    linux !== mac ? `On Linux: ${linux}` : null,
    info.configNote ?? null,
  ].filter(Boolean);

  const instructions =
    `${prefixStr}Add to your ${info.displayName} config (${mac}):\n\n` +
    '```json\n' + json + '\n```' +
    (otherPaths.length ? `\n\n${otherPaths.join('\n')}` : '');

  return { instructions, configFilePath: mac, postInstallNote: info.postInstall };
}

function generateRemoteConfig(
  serverKey: string,
  remoteUrl: string,
  transport: RemoteTransport,
  remoteHeaders: RegistryRemoteHeader[],
  remoteHeadersKnown: boolean,
  remoteAuthentication: RemoteAuthentication | undefined,
  client: ClientType,
): InstallConfig {
  const plan = planRemoteHeaders(remoteHeaders, remoteHeadersKnown);
  const remote = buildRemoteServerEntry(client, serverKey, remoteUrl, transport, plan.headers, remoteAuthentication);
  const mcpConfig = wrap(client, serverKey, remote.entry);
  const meta = buildInstructions(mcpConfig, client, 'This is a hosted/remote MCP server — no local package installation needed.');
  const notes = [
    ...remote.notes,
    ...(!plan.known ? ['Remote HTTP header metadata is unavailable or invalid. Verify required HTTP headers before installing.'] : []),
    ...plan.requiredHeaders.map((h) => `- Required HTTP header ${h.name}: ${h.description || 'No description'}`),
    ...plan.optionalHeaders.map((h) => `- Optional HTTP header ${h.name}: ${h.description || 'No description'}`),
    ...(plan.possibleUnlabeledSecrets.length ? [`Possible unlabelled credentials in required HTTP headers: ${plan.possibleUnlabeledSecrets.join(', ')}. Verify whether values are needed.`] : []),
  ];
  return {
    client, serverName: serverKey, ...meta,
    instructions: notes.length ? `${meta.instructions}\n\n${notes.join('\n')}` : meta.instructions,
    postInstallNote: remote.postInstall,
    config: mcpConfig, envVarsNeeded: [], remoteHeaders, remoteHeadersKnown,
    ...(remoteAuthentication ? { remoteAuthentication } : {}),
  };
}
