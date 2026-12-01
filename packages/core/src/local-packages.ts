import type { InstallPackage, McpServer, RegistryEnvVar } from './types.js';
import { parseRawEnvelope, rawPayloadForSource } from './raw-envelope.js';
import { usableRemoteUrl } from './remote-url.js';

export type LocalInstallRow = Pick<McpServer, 'registry_type' | 'package_identifier' | 'raw_data' | 'source'>
  & Partial<Pick<McpServer, 'has_remote' | 'remote_url'>>;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function officialPackages(row: LocalInstallRow): Record<string, unknown>[] {
  const envelope = parseRawEnvelope(row.raw_data, row.source);
  const payload = envelope ? record(rawPayloadForSource(envelope, 'official')) : undefined;
  const packages = record(payload?.server)?.packages;
  return Array.isArray(packages) ? packages.map(record).filter((pkg) => pkg !== undefined) : [];
}

export function isRunnableRegistryType(value: unknown): value is InstallPackage['registryType'] {
  return value === 'npm' || value === 'pypi' || value === 'oci';
}

export interface BundleAlternative {
  installPackage: InstallPackage;
  environmentVariables: RegistryEnvVar[];
  packageArguments: unknown;
}

/** Use the first Official stdio alternative when the primary MCPB has no hosted alternative. */
export function selectBundleAlternative(row: LocalInstallRow): BundleAlternative | null {
  if (row.registry_type !== 'mcpb' || (row.has_remote && usableRemoteUrl(row.remote_url))) return null;

  for (const pkg of officialPackages(row)) {
    const { registryType, identifier, environmentVariables, packageArguments } = pkg;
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
      packageArguments,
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

/** Fixed argv tokens from the selected Official package. */
export function fixedPackageArgs(row: LocalInstallRow, alternative: BundleAlternative | null): string[] {
  const packageArguments = alternative ? alternative.packageArguments : officialPackages(row).find((pkg) =>
    pkg.registryType === row.registry_type && pkg.identifier === row.package_identifier)?.packageArguments;
  if (!Array.isArray(packageArguments)) return [];

  const args: string[] = [];
  for (const raw of packageArguments) {
    const arg = record(raw);
    if (arg?.type !== 'positional' || typeof arg.value !== 'string') continue;
    if (arg.isSecret !== undefined && arg.isSecret !== false) continue;
    // Templates and values that require user input cannot be rendered as fixed tokens.
    const variables = record(arg.variables);
    if (arg.variables !== undefined && (!variables || Object.keys(variables).length > 0)) continue;
    if (/[{}\p{Cc}]|<[^<>]+>/u.test(arg.value)) continue;
    args.push(arg.value);
  }
  return args;
}
