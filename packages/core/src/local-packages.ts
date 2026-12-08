import type { InstallPackage, McpServer, RegistryEnvVar } from './types.js';
import { parseRawEnvelope, rawPayloadForSource } from './raw-envelope.js';
import { usableRemoteUrl } from './remote-url.js';

export type LocalInstallRow = Pick<McpServer, 'registry_type' | 'package_identifier' | 'raw_data' | 'source'>
  & Partial<Pick<McpServer, 'has_remote' | 'remote_url'>>;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function officialServer(row: Pick<LocalInstallRow, 'raw_data' | 'source'>): Record<string, unknown> | undefined {
  const envelope = parseRawEnvelope(row.raw_data, row.source);
  const payload = envelope ? record(rawPayloadForSource(envelope, 'official')) : undefined;
  return record(payload?.server);
}

function officialPackages(row: LocalInstallRow): Record<string, unknown>[] {
  const packages = officialServer(row)?.packages;
  return Array.isArray(packages) ? packages.map(record).filter((pkg) => pkg !== undefined) : [];
}

/** Display title published in the Official Registry record (`server.title`), trimmed. */
export function officialTitle(row: Pick<LocalInstallRow, 'raw_data' | 'source'>): string | null {
  const title = officialServer(row)?.title;
  return typeof title === 'string' && title.trim() ? title.trim() : null;
}

export function isRunnableRegistryType(value: unknown): value is InstallPackage['registryType'] {
  return value === 'npm' || value === 'pypi' || value === 'oci';
}

export interface BundleAlternative {
  installPackage: InstallPackage;
  environmentVariables: RegistryEnvVar[];
  /** The raw Official package declaration (arguments, runtime hint, env vars). */
  officialPackage: Record<string, unknown>;
}

/**
 * Use the first Official stdio alternative when the primary MCPB has no hosted
 * alternative. `ignoreRemote` selects it even then (an explicit local request).
 */
export function selectBundleAlternative(row: LocalInstallRow, ignoreRemote = false): BundleAlternative | null {
  if (row.registry_type !== 'mcpb' || (!ignoreRemote && row.has_remote && usableRemoteUrl(row.remote_url))) return null;

  for (const pkg of officialPackages(row)) {
    const { registryType, identifier, environmentVariables } = pkg;
    if (!isRunnableRegistryType(registryType) || typeof identifier !== 'string' ||
      !identifier || identifier.startsWith('-') || /[\s\p{Cc}]/u.test(identifier)) continue;

    // A package launcher produces a stdio entry, so require a compatible declaration.
    if (record(pkg.transport)?.type !== 'stdio') continue;
    return {
      installPackage: {
        registryType,
        packageIdentifier: identifier,
        transportType: 'stdio',
      },
      environmentVariables: packageEnvVars(environmentVariables),
      officialPackage: pkg,
    };
  }
  return null;
}

function packageEnvVars(value: unknown): RegistryEnvVar[] {
  return Array.isArray(value) ? value.filter((item): item is RegistryEnvVar => {
    const input = record(item);
    return typeof input?.name === 'string' && input.name.length > 0;
  }) : [];
}

export function parsePackageEnvVars(raw: string): RegistryEnvVar[] {
  try {
    return packageEnvVars(JSON.parse(raw || '[]'));
  } catch {
    return [];
  }
}

/** The Official package declaration matching the row's selected package, if any. */
function selectedOfficialPackage(
  row: LocalInstallRow,
  alternative: BundleAlternative | null,
): Record<string, unknown> | undefined {
  return alternative ? alternative.officialPackage : officialPackages(row).find((pkg) =>
    pkg.registryType === row.registry_type && pkg.identifier === row.package_identifier);
}

/**
 * A registry value usable as a literal argv token: not secret, not a template
 * and free of placeholders or control characters that require user input.
 */
function fixedToken(arg: Record<string, unknown>, value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (arg.isSecret !== undefined && arg.isSecret !== false) return false;
  const variables = record(arg.variables);
  if (arg.variables !== undefined && (!variables || Object.keys(variables).length > 0)) return false;
  return !/[{}\p{Cc}]|<[^<>]+>/u.test(value);
}

/** Fixed argv tokens from the selected Official package. */
export function fixedPackageArgs(row: LocalInstallRow, alternative: BundleAlternative | null): string[] {
  const packageArguments = selectedOfficialPackage(row, alternative)?.packageArguments;
  if (!Array.isArray(packageArguments)) return [];

  const args: string[] = [];
  for (const raw of packageArguments) {
    const arg = record(raw);
    if (arg?.type !== 'positional' || !fixedToken(arg, arg.value)) continue;
    args.push(arg.value);
  }
  return args;
}

const LAUNCHERS = { npm: 'npx', pypi: 'uvx' } as const;

/**
 * Fixed launcher arguments from the selected Official package's
 * `runtimeArguments`, e.g. uvx `--from selvedge selvedge-server`. Only used
 * for npm (npx) and PyPI (uvx) when `runtimeHint` is absent or names that
 * launcher. Never for OCI: publisher flags such as `--privileged` or host
 * mounts must not reach a generated `docker run`. A named argument needs a
 * fixed `value`; a bare flag could be a value-taking option missing its value.
 * Returns null (use the plain launcher) when there are none or when a required
 * argument cannot be rendered as a fixed token, so a partial runtime
 * invocation is never emitted.
 */
export function fixedRuntimeArgs(row: LocalInstallRow, alternative: BundleAlternative | null): string[] | null {
  const pkg = selectedOfficialPackage(row, alternative);
  const type = pkg?.registryType;
  if (!pkg || (type !== 'npm' && type !== 'pypi') || !Array.isArray(pkg.runtimeArguments)) return null;
  if (pkg.runtimeHint !== undefined && pkg.runtimeHint !== LAUNCHERS[type]) return null;

  const args: string[] = [];
  for (const raw of pkg.runtimeArguments) {
    const arg = record(raw);
    if (!arg) continue;
    let tokens: string[] | null = null;
    if (arg.type === 'positional' && fixedToken(arg, arg.value)) {
      tokens = [arg.value];
    } else if (arg.type === 'named' && fixedToken(arg, arg.name) && arg.name.startsWith('-') &&
      !/\s/.test(arg.name) && fixedToken(arg, arg.value)) {
      tokens = [arg.name, arg.value];
    }
    if (tokens) args.push(...tokens);
    else if (arg.isRequired === true) return null;
  }
  return args.length > 0 ? args : null;
}

/**
 * Whether launcher runtime args already select `packageId` itself (uvx
 * `--from`, npx `-p`/`--package`), optionally with a version suffix
 * (`pkg@1.2.3`, `pkg==1.2.3`). A selector naming a companion package does not.
 */
export function runtimeArgsNamePackage(type: InstallPackage['registryType'], args: string[], packageId: string): boolean {
  const flags = type === 'pypi' ? ['--from'] : type === 'npm' ? ['-p', '--package'] : [];
  const namesPackage = (value: string | undefined) => value !== undefined && (value === packageId ||
    (value.startsWith(packageId) && (type === 'pypi' ? /^(==|@)/ : /^@/).test(value.slice(packageId.length))));
  return args.some((arg, i) => (flags.includes(arg) && namesPackage(args[i + 1])) ||
    flags.some((flag) => flag.startsWith('--') && arg.startsWith(`${flag}=`) && namesPackage(arg.slice(flag.length + 1))));
}

/**
 * The selected Official package's own env var list when it declares one
 * (even empty). It is authoritative for the generated config: variables only
 * other sources add are listed for the user but not put into `env`.
 */
export function officialEnvVars(row: LocalInstallRow, alternative: BundleAlternative | null): RegistryEnvVar[] | null {
  const declared = selectedOfficialPackage(row, alternative)?.environmentVariables;
  return Array.isArray(declared) ? packageEnvVars(declared) : null;
}

/**
 * True for an env var the Official package declares as optional, non-secret
 * and without a concrete default/placeholder value. Such a variable is left
 * out of the generated `env` block (copying `<VALUE>` literally would set it),
 * but still listed for the user. Only the Official declaration decides:
 * Glama schemas often omit `required` even for credentials.
 */
export function omittedOfficialEnvNames(row: LocalInstallRow, alternative: BundleAlternative | null): Set<string> {
  const declared = selectedOfficialPackage(row, alternative)?.environmentVariables;
  return new Set(packageEnvVars(declared).filter((v) => v.isRequired !== true && v.isSecret !== true &&
    !hasConcreteValue(v.default) && !hasConcreteValue(v.placeholder)).map((v) => v.name));
}

function hasConcreteValue(value: unknown): boolean {
  return typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value));
}
