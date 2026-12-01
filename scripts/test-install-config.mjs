import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const dir = mkdtempSync(join(tmpdir(), 'mcpf-install-config-'));
process.env.MCPFINDER_DATA_DIR = dir;
const originalGlamaKey = process.env.GLAMA_API_KEY;

const {
  buildEnvPlaceholders,
  envPlaceholderValue,
  getInstallCommand,
  getServerDetails,
  looksLikeCredentialName,
  possibleUnlabeledSecrets,
  searchServers,
  initDatabase,
  syncGlamaRegistry,
} = await import('../packages/core/dist/index.js');

/**
 * Drive the built MCP server as a real stdio process and return the
 * `structuredContent` of one tool call. Speaks raw
 * newline-delimited JSON-RPC so the test needs no client SDK on the root
 * package's resolution path.
 */
async function callInstallConfigTool(dataDir, serverName, toolName = 'get_install_config', platform = 'claude-desktop') {
  const child = spawn(process.execPath, [resolve('.', 'packages/mcp-server/dist/cli.js')], {
    env: {
      ...process.env,
      MCPFINDER_DATA_DIR: dataDir,
      MCPFINDER_DISABLE_SNAPSHOT: '1',
      GLAMA_API_KEY: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.resume();
  const pending = new Map();
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const resolveResponse = pending.get(message.id);
    if (resolveResponse) {
      pending.delete(message.id);
      resolveResponse(message);
    }
  });
  const send = (payload) => child.stdin.write(`${JSON.stringify(payload)}\n`);
  const request = (id, method, params) =>
    new Promise((resolvePending, rejectPending) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectPending(new Error(`mcp-server did not answer ${method} in time`));
      }, 30_000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        if (message.error) rejectPending(new Error(`${method}: ${message.error.message}`));
        else resolvePending(message.result);
      });
      send({ jsonrpc: '2.0', id, method, params });
    });

  try {
    await request(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'mcpfinder-tests', version: '0.0.0' },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const result = await request(2, 'tools/call', {
      name: toolName,
      arguments: toolName === 'search_mcp_servers'
        ? { query: serverName }
        : { name: serverName, ...(toolName === 'get_install_config' ? { platform } : {}) },
    });
    assert.ok(!result.isError, result.content?.[0]?.text);
    // Attach the human-readable text so prose advisories can be asserted too.
    return { ...result.structuredContent, _text: result.content?.[0]?.text ?? '' };
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
  }
}

const insert = (db, overrides) => {
  db.prepare(`
    INSERT INTO servers (
      id, slug, name, description, version, registry_type, package_identifier,
      transport_type, repository_url, repository_source, published_at, updated_at,
      status, popularity_score, categories, keywords, remote_url, has_remote,
      last_synced_at, sources, raw_data, env_vars, source, use_count, verified, icon_url, listing_url
    ) VALUES (
      @id, @slug, @name, @description, @version, @registry_type, @package_identifier,
      @transport_type, @repository_url, @repository_source, @published_at, @updated_at,
      @status, @popularity_score, @categories, @keywords, @remote_url, @has_remote,
      @last_synced_at, @sources, @raw_data, @env_vars, @source, @use_count, @verified, @icon_url, @listing_url
    )
  `).run({
    id: overrides.id ?? overrides.name,
    slug: overrides.slug,
    name: overrides.name,
    description: 'test server',
    version: '1.0.0',
    registry_type: overrides.registry_type,
    package_identifier: overrides.package_identifier,
    transport_type: overrides.transport_type ?? 'stdio',
    repository_url: overrides.repository_url ?? null,
    repository_source: overrides.repository_source ?? null,
    published_at: null,
    updated_at: null,
    status: 'active',
    popularity_score: 0,
    categories: '[]',
    keywords: '[]',
    remote_url: overrides.remote_url ?? null,
    has_remote: overrides.remote_url ? 1 : 0,
    last_synced_at: new Date().toISOString(),
    sources: JSON.stringify(overrides.sources ?? ['official']),
    raw_data: JSON.stringify(overrides.raw_data ?? {}),
    env_vars: JSON.stringify(overrides.env_vars),
    source: overrides.source ?? 'official',
    use_count: 0,
    verified: 0,
    icon_url: null,
    listing_url: overrides.listing_url ?? null,
  });
};

// Registry env vars carry prose descriptions for humans and, sometimes, a
// concrete value. Only the concrete value belongs in the generated `env` block
// (GitHub issue #10) — a description there is a syntactically valid but
// semantically wrong config.
const envVars = [
  { name: 'API_URL', description: 'Base URL. Defaults to production.', default: 'https://api.example.com' },
  { name: 'REGION', description: 'Deployment region.', placeholder: 'us-east-1' },
  { name: 'PROFILE', description: 'Named profile to use.' },
  { name: 'API_KEY', description: 'Your API key.', isSecret: true, default: 'never-use-this' },
  { name: 'PREFIX', description: 'Path prefix.', default: '' },
  { name: 'PORT', description: 'Port to bind.', default: 8080 },
  { name: 'DEBUG', description: 'Verbose logging.', default: false },
  { name: 'OPTIONS', description: 'Structured options.', default: { a: 1 } },
  // Credential-looking but unlabelled (GitHub issue #23): advisory only.
  { name: 'FOO_API_KEY', description: 'Foo key.' },
];

const expectedEnv = {
  API_URL: 'https://api.example.com',   // (a) default wins over description
  REGION: 'us-east-1',                  // (b) placeholder when there is no default
  PROFILE: '<VALUE>',                   // (c) neither — never the description
  API_KEY: '<YOUR_VALUE>',              // (d) secrets ignore their default
  PREFIX: '',                           // (e) empty default is a real value
  PORT: '8080',                         // non-string scalars become strings
  DEBUG: 'false',
  OPTIONS: '<VALUE>',                   // non-scalars never reach the config
  FOO_API_KEY: '<VALUE>',               // name heuristic never changes masking
};

// Unit level: the helper both install.ts paths and the MCP server share.
assert.deepEqual(buildEnvPlaceholders(envVars), expectedEnv);
assert.equal(envPlaceholderValue({ name: 'X', description: 'prose' }), '<VALUE>');
assert.equal(envPlaceholderValue({ name: 'X', isSecret: true }), '<YOUR_VALUE>');
assert.equal(envPlaceholderValue({ name: 'FOO_API_KEY' }), '<VALUE>');

// Credential-name heuristic (GitHub issue #23): precision over recall.
for (const name of [
  'GITHUB_TOKEN', 'OPENAI_API_KEY', 'STRIPE_SECRET_KEY', 'DB_PASSWORD', 'GOOGLE_CLIENT_SECRET',
  'WALLET_MNEMONIC', 'LND_MACAROON', 'AWS_SECRET_ACCESS_KEY', 'SLACK_BOT_TOKEN', 'openai-apikey',
  'REFRESH_TOKEN',
]) {
  assert.equal(looksLikeCredentialName(name), true, `${name} should look like a credential`);
}
for (const name of [
  'AUTOMOX_MCP_TOKEN_BUDGET', 'SHOPIFY_TOKEN_LEEWAY_SECONDS', 'GOOGLE_MERCHANTS_TOKEN_URL',
  'NG_TOKEN_SAVER_IDLE_MS', 'TURNSTILE_SITE_KEY', 'PUBLISHER_PUBLIC_URL', 'GOBOX_CLIENT_ID',
  'AGENTMEMORY_UTCP_AUTH_ENV', 'ASPOSE_WORDS_LICENSE_PATH', 'ROOT_PATH', 'LOG_LEVEL',
  'SSH_PRIVATE_KEY_FILE', 'STRIPE_PUBLIC_KEY', 'AWS_ACCESS_KEY_ID', 'SECRET_ID', 'SECRET_ARN',
  'TOKEN_EXPIRY', 'TOKEN_REFRESH_INTERVAL', 'PASSWORD_MIN_LENGTH', 'GOOGLE_APPLICATION_CREDENTIALS',
]) {
  assert.equal(looksLikeCredentialName(name), false, `${name} should not look like a credential`);
}
assert.deepEqual(possibleUnlabeledSecrets(envVars), ['FOO_API_KEY']);

// npm (npx) and pypi (uvx) install paths.
const db = initDatabase(join(dir, 'install-config.sqlite'));
insert(db, {
  name: 'io.example/npm-server',
  slug: 'npm-server',
  registry_type: 'npm',
  package_identifier: '@example/npm-server',
  env_vars: envVars,
});
insert(db, {
  name: 'io.example/pypi-server',
  slug: 'pypi-server',
  registry_type: 'pypi',
  package_identifier: 'example-pypi-server',
  env_vars: envVars,
});

for (const [slug, command] of [['npm-server', 'npx'], ['pypi-server', 'uvx']]) {
  const result = getInstallCommand(db, slug, 'claude-desktop');
  const serverConfig = result.config.mcpServers[slug];
  assert.equal(serverConfig.command, command);
  assert.deepEqual(serverConfig.env, expectedEnv, `${command} config env`);
  for (const v of envVars) {
    if (!v.description) continue;
    assert.ok(
      !JSON.stringify(serverConfig).includes(v.description),
      `${command} config must not embed the description of ${v.name}`,
    );
  }
  // The descriptions still reach the user as prose next to the snippet.
  assert.ok(result.envVarsNeeded.some((v) => v.description === 'Base URL. Defaults to production.'));
}

// Published positional values are individual argv tokens (GitHub issue #26).
const positional = (value) => ({ type: 'positional', value });
const registryPackage = (registryType, identifier, packageArguments) => ({
  registryType, identifier, packageArguments, transport: { type: 'stdio' },
});
const registryPayload = (...packages) => ({ server: { packages } });
const boxEnvironment = [{ name: 'BOX_API_KEY', isSecret: true }];
const runnerPackage = {
  ...registryPackage('pypi', 'aifordable-runner-mcp', [positional('serve')]),
  transport: { type: 'streamable-http', url: 'http://127.0.0.1:8000/mcp' },
};
const packageCases = [
  {
    row: {
      name: 'io.github.Xeno-CI/box', slug: 'io-github-xeno-ci-box',
      registry_type: 'npm', package_identifier: '@xenoci/box', env_vars: boxEnvironment,
      raw_data: registryPayload(registryPackage('npm', '@xenoci/box', [positional('mcp')])),
    },
    entry: { command: 'npx', args: ['-y', '@xenoci/box', 'mcp'], env: { BOX_API_KEY: '<YOUR_VALUE>' } },
    installType: 'npm',
  },
  {
    row: {
      name: 'io.github.Blacksp1d3r/runner-mcp', slug: 'io-github-blacksp1d3r-runner-mcp',
      registry_type: 'pypi', package_identifier: 'aifordable-runner-mcp', env_vars: [],
      transport_type: 'streamable-http', sources: ['glama', 'official'],
      raw_data: {
        primarySource: 'official', primary: registryPayload(runnerPackage), bySource: { glama: {} },
      },
    },
    entry: { command: 'uvx', args: ['aifordable-runner-mcp', 'serve'] },
    installType: 'pypi',
  },
  {
    row: {
      name: 'io.example/legacy-package', slug: 'legacy-package',
      registry_type: 'npm', package_identifier: 'legacy-package', env_vars: [],
      raw_data: {
        primarySource: 'official',
        primary: registryPayload(registryPackage('npm', 'legacy-package', [positional('stale')])),
        bySource: { official: registryPayload(
          null,
          registryPackage('pypi', 'legacy-package', [positional('wrong-type')]),
          registryPackage('npm', 'other-package', [positional('wrong-identifier')]),
          {
            ...registryPackage('npm', 'legacy-package', [
              positional('--stdio'),
              null,
              { type: 'named', name: '--named-flag', value: 'ignored' },
              { type: 'positional', valueHint: 'PATH', default: 'ignored', placeholder: 'ignored' },
              { ...positional('private-value'), isSecret: true },
              { ...positional('invalid-secret-marker'), isSecret: 'false' },
              { ...positional('variable-value'), variables: { TOKEN: { isSecret: true } } },
              { ...positional('invalid-variable-map'), variables: [] },
              positional('{profile}'),
              positional('<PROFILE>'),
              positional('contains\0nul'),
              positional({ invalid: true }),
              { ...positional('profile with spaces'), variables: {} },
            ]),
            runtimeArguments: [positional('runtime-only')],
          },
        ) },
      },
    },
    entry: { command: 'npx', args: ['-y', 'legacy-package', '--stdio', 'profile with spaces'] },
    installType: 'npm',
  },
  {
    row: {
      name: 'io.example/oci-server', slug: 'oci-server',
      registry_type: 'oci', package_identifier: 'example/oci-server', env_vars: envVars,
      source: 'glama', sources: ['glama', 'official'],
      raw_data: {
        primarySource: 'glama', primary: {}, bySource: {
          official: registryPayload(registryPackage('oci', 'example/oci-server', [positional('start')])),
        },
      },
    },
    entry: {
      command: 'docker',
      args: ['run', '-i', ...envVars.flatMap((v) => ['-e', `${v.name}=<YOUR_VALUE>`]), 'example/oci-server', 'start'],
    },
    installType: 'docker',
  },
  {
    row: {
      name: 'io.example/unmatched-package', slug: 'unmatched-package',
      registry_type: 'npm', package_identifier: 'unmatched-package', env_vars: [],
      source: 'glama', sources: ['glama', 'official'],
      raw_data: {
        primarySource: 'glama',
        primary: registryPayload(registryPackage('npm', 'unmatched-package', [positional('unofficial')])),
        bySource: { official: registryPayload(registryPackage('npm', 'other-package', [positional('mismatch')])) },
      },
    },
    entry: { command: 'npx', args: ['-y', 'unmatched-package'] },
    installType: 'npm',
  },
];

for (const { row, entry } of packageCases) {
  insert(db, row);
  const result = getInstallCommand(db, row.name, 'claude-desktop');
  assert.deepEqual(result.config.mcpServers[row.slug], entry, `core install config for ${row.name}`);
}

// MCPB metadata points to a desktop extension (GitHub issue #71).
const bundleRow = {
  name: 'io.github.example/ai-answer-guard', slug: 'ai-answer-guard',
  registry_type: 'mcpb',
  package_identifier: 'https://github.com/example/ai-answer-guard/releases/download/v1/answer-guard.mcpb',
  repository_url: 'https://github.com/example/ai-answer-guard',
  listing_url: 'https://glama.ai/mcp/servers/example/ai-answer-guard',
  env_vars: [],
};
const bundleInputs = [{ name: 'BUNDLE_TOKEN', isSecret: true }];
const alternateInputs = [{ name: 'ALT_REGION', default: 'eu' }];
const nonStdioBundlePackages = [
  { ...registryPackage('mcpb', bundleRow.package_identifier, [positional('bundle-only')]), environmentVariables: bundleInputs },
  registryPackage('nuget', 'Example.Extension', []),
  registryPackage('npm', '', []),
  { ...registryPackage('npm', '@example/http-alternate', []), transport: { type: 'streamable-http', url: 'http://127.0.0.1:8000/mcp' } },
  { ...registryPackage('oci', 'example/sse-alternate', []), transport: { type: 'sse', url: 'http://127.0.0.1:8000/events' } },
  { registryType: 'npm', identifier: '@example/missing-transport' },
  { ...registryPackage('pypi', 'unknown-transport', []), transport: { type: 'unknown' } },
];
const bundlePackages = [
  ...nonStdioBundlePackages,
  { ...registryPackage('npm', '@example/bundle-alternate', [positional('serve')]), environmentVariables: alternateInputs },
  registryPackage('pypi', 'another-alternate', [positional('wrong-launcher')]),
];
const nonStdioBundleRow = {
  ...bundleRow, name: 'io.example/non-stdio-bundle', slug: 'non-stdio-bundle',
  raw_data: registryPayload(...nonStdioBundlePackages),
};
const alternateBundleRow = {
  ...bundleRow, name: 'io.example/alternate-bundle', slug: 'alternate-bundle', env_vars: bundleInputs,
  source: 'glama', sources: ['glama', 'official'],
  raw_data: {
    primarySource: 'glama',
    primary: registryPayload(registryPackage('npm', 'unofficial-package', [positional('unofficial')])),
    bySource: { official: registryPayload(...bundlePackages) },
  },
};
const alternatePackage = { registryType: 'npm', packageIdentifier: '@example/bundle-alternate', transportType: 'stdio' };
const alternateEntry = { command: 'npx', args: ['-y', alternatePackage.packageIdentifier, 'serve'], env: { ALT_REGION: 'eu' } };
const remoteBundleRow = {
  ...bundleRow, name: 'io.example/hosted-bundle', slug: 'hosted-bundle',
  remote_url: 'https://mcp.example.com/mcp',
  raw_data: { server: { packages: bundlePackages, remotes: [{ type: 'streamable-http', url: 'https://mcp.example.com/mcp' }] } },
};
const invalidBundleRows = [
  'https://user:password@downloads.example.com/extension.mcpb',
  'https://@downloads.example.com/extension.mcpb',
  'http://downloads.example.com/extension.mcpb',
  'https:downloads.example.com/extension.mcpb',
  'https://downloads.example.com/extension?file=extension.mcpb',
  'https://glama.ai/mcp/servers/example/extension.mcpb',
  'https://server.smithery.ai/extension.mcpb',
].map((package_identifier, idx) => ({
  ...bundleRow, name: `io.example/invalid-bundle-${idx}`, slug: `invalid-bundle-${idx}`, package_identifier,
}));
for (const row of [bundleRow, nonStdioBundleRow, alternateBundleRow, remoteBundleRow, ...invalidBundleRows]) insert(db, row);

const bundleConfig = getInstallCommand(db, bundleRow.name, 'claude-desktop');
assert.equal(bundleConfig.config.bundleUrl, bundleRow.package_identifier);
assert.equal(bundleConfig.config.packageIdentifier, bundleRow.package_identifier);
assert.equal(bundleConfig.config.mcpServers, undefined);
assert.equal(bundleConfig.configFilePath, '');
assert.match(bundleConfig.instructions, /Advanced settings.*Install Extension/);
const unsupportedBundle = getInstallCommand(db, bundleRow.name, 'cursor');
assert.equal(unsupportedBundle.config.bundleUrl, undefined);
assert.equal(unsupportedBundle.config.mcpServers, undefined);
assert.match(unsupportedBundle.instructions, /MCPB import is unavailable for Cursor/);
assert.ok(unsupportedBundle.instructions.includes(bundleRow.repository_url));
assert.ok(unsupportedBundle.instructions.includes(bundleRow.listing_url));
for (const row of invalidBundleRows) {
  const invalid = getInstallCommand(db, row.name, 'claude-desktop');
  assert.equal(invalid.config.bundleUrl, undefined, row.name);
  assert.equal(invalid.config.mcpServers, undefined, row.name);
  assert.match(invalid.instructions, /lacks a usable HTTPS .mcpb download/);
  assert.ok(!invalid.instructions.includes(row.package_identifier), row.name);
}
const bundleWarning = 'bundle-import-required';
for (const bundle of [
  searchServers(db, 'ai-answer-guard').find((result) => result.name === bundleRow.name),
  getServerDetails(db, bundleRow.name),
  getServerDetails(db, nonStdioBundleRow.name),
]) {
  assert.ok(bundle.warningFlags.includes(bundleWarning));
  assert.equal(bundle.installComplexity, 'medium');
  assert.equal(bundle.hasRemote, false);
  assert.equal(bundle.installPackage, undefined);
}
const nonStdioBundle = getInstallCommand(db, nonStdioBundleRow.name, 'claude-desktop');
assert.equal(nonStdioBundle.config.bundleUrl, bundleRow.package_identifier);
assert.equal(nonStdioBundle.config.mcpServers, undefined);
for (const client of ['claude-desktop', 'cursor']) {
  const alternate = getInstallCommand(db, alternateBundleRow.name, client);
  assert.deepEqual(alternate.config.mcpServers[alternateBundleRow.slug], alternateEntry);
  assert.deepEqual(alternate.envVarsNeeded, alternateInputs);
}
const alternateDetails = getServerDetails(db, alternateBundleRow.name);
assert.deepEqual(alternateDetails.environmentVariables, alternateInputs);
for (const bundle of [
  searchServers(db, 'alternate-bundle').find((result) => result.name === alternateBundleRow.name),
  alternateDetails,
]) {
  assert.equal(bundle.registryType, 'mcpb');
  assert.equal(bundle.packageIdentifier, bundleRow.package_identifier);
  assert.deepEqual(bundle.installPackage, alternatePackage);
  assert.ok(!bundle.warningFlags.includes(bundleWarning));
  assert.equal(bundle.installComplexity, 'low');
  assert.equal(bundle.secretCount, 0);
  assert.equal(bundle.trustSignals.requiresSecrets, false);
}
const remoteBundleConfig = getInstallCommand(db, remoteBundleRow.name, 'cursor');
assert.equal(remoteBundleConfig.config.mcpServers['hosted-bundle'].url, remoteBundleRow.remote_url);
assert.equal(remoteBundleConfig.config.bundleUrl, undefined);
for (const bundle of [
  searchServers(db, 'hosted-bundle').find((result) => result.name === remoteBundleRow.name),
  getServerDetails(db, remoteBundleRow.name),
]) {
  assert.ok(!bundle.warningFlags.includes(bundleWarning));
  assert.equal(bundle.installComplexity, 'low');
  assert.equal(bundle.hasRemote, true);
  assert.equal(bundle.installPackage, undefined);
}
db.close();

// The MCP server path: assert the config it actually emits, not the source
// text that produces it. The server is spawned as a real stdio MCP process
// over a seeded database, with snapshot bootstrap disabled and a fresh
// sync_log so no tool call reaches the network.
const serverDir = join(dir, 'mcp-server-home');
mkdirSync(serverDir, { recursive: true });
const serverDb = initDatabase(join(serverDir, 'data.db'));
for (const { row } of packageCases) insert(serverDb, row);
for (const row of [bundleRow, nonStdioBundleRow, alternateBundleRow, remoteBundleRow, invalidBundleRows[0]]) insert(serverDb, row);
insert(serverDb, {
  name: 'io.example/npm-server',
  slug: 'npm-server',
  registry_type: 'npm',
  package_identifier: '@example/npm-server',
  env_vars: envVars,
});
// No registry type and no remote: get_install_config takes the
// non-auto-installable fallback branch.
insert(serverDb, {
  name: 'io.example/manual-server',
  slug: 'manual-server',
  registry_type: null,
  package_identifier: null,
  env_vars: envVars,
});
serverDb.prepare(
  `INSERT INTO sync_log (source, last_synced_at, last_successful_at, server_count, status)
   VALUES ('official', ?, ?, 1, 'ok')`,
).run(new Date().toISOString(), new Date().toISOString());
serverDb.close();

for (const { row, entry, installType } of packageCases) {
  const result = await callInstallConfigTool(serverDir, row.name);
  assert.equal(result.installType, installType, `MCP install type for ${row.name}`);
  assert.deepEqual(result.config.mcpServers[row.name.split('/').pop()], entry, `MCP install config for ${row.name}`);
}

const bundleSearch = await callInstallConfigTool(serverDir, 'ai-answer-guard', 'search_mcp_servers');
assert.ok(bundleSearch.results[0].warningFlags.includes(bundleWarning));
assert.equal(bundleSearch.results[0].installComplexity, 'medium');
assert.match(bundleSearch._text, /Manual bundle import required/);

const bundleDetails = await callInstallConfigTool(serverDir, bundleRow.name, 'get_server_details');
assert.ok(bundleDetails.server.warningFlags.includes(bundleWarning));
assert.equal(bundleDetails.server.installComplexity, 'medium');
assert.equal(bundleDetails.server.remoteUrl, null);
assert.match(bundleDetails._text, /Manual desktop extension import/);

const bundleInstall = await callInstallConfigTool(serverDir, bundleRow.name);
assert.equal(bundleInstall.installType, 'mcpb');
assert.equal(bundleInstall.bundleUrl, bundleRow.package_identifier);
assert.match(bundleInstall._text, /Advanced settings.*Install Extension/);

const cursorBundle = await callInstallConfigTool(serverDir, bundleRow.name, 'get_install_config', 'cursor');
assert.equal(cursorBundle.installType, 'unsupported');
assert.equal(cursorBundle.bundleUrl, undefined);
assert.match(cursorBundle._text, /MCPB import is unavailable for Cursor/);
const invalidBundle = await callInstallConfigTool(serverDir, invalidBundleRows[0].name);
assert.equal(invalidBundle.installType, 'unsupported');
assert.equal(invalidBundle.bundleUrl, undefined);
assert.ok(!invalidBundle._text.includes(invalidBundleRows[0].package_identifier));
for (const result of [bundleInstall, cursorBundle, invalidBundle]) {
  assert.equal(result.autoInstallable, false);
  assert.equal(result.safe_to_autoinstall, false);
  assert.equal(result.config, undefined);
  assert.equal(result.configFilePath, undefined);
  assert.equal(result.repositoryUrl, bundleRow.repository_url);
  assert.equal(result.listingUrl, bundleRow.listing_url);
  assert.ok(result.warningFlags.includes(bundleWarning));
}
const hostedBundle = await callInstallConfigTool(serverDir, remoteBundleRow.name, 'get_install_config', 'cursor');
assert.equal(hostedBundle.installType, 'remote');
assert.equal(hostedBundle.autoInstallable, true);
assert.equal(hostedBundle.bundleUrl, undefined);
assert.equal(hostedBundle.config.mcpServers['hosted-bundle'].url, remoteBundleRow.remote_url);

const alternateSearchResult = await callInstallConfigTool(serverDir, 'alternate-bundle', 'search_mcp_servers');
assert.deepEqual(alternateSearchResult.results[0].installPackage, alternatePackage);
assert.ok(!alternateSearchResult.results[0].warningFlags.includes(bundleWarning));
const alternateDetailResult = await callInstallConfigTool(serverDir, alternateBundleRow.name, 'get_server_details');
assert.equal(alternateDetailResult.server.registryType, 'mcpb');
assert.deepEqual(alternateDetailResult.server.installPackage, alternatePackage);
assert.equal(alternateDetailResult.server.selectedInstallType, 'npm');
assert.deepEqual(alternateDetailResult.server.environmentVariables, alternateInputs);
assert.match(alternateDetailResult._text, /Default install package.*@example\/bundle-alternate/);
const alternateInstallResult = await callInstallConfigTool(serverDir, alternateBundleRow.name, 'get_install_config', 'cursor');
assert.equal(alternateInstallResult.installType, 'npm');
assert.equal(alternateInstallResult.autoInstallable, true);
assert.deepEqual(alternateInstallResult.config.mcpServers[alternateBundleRow.slug], alternateEntry);
assert.deepEqual(alternateInstallResult.envVarsNeeded, alternateInputs);
assert.equal(alternateInstallResult.requires_user_secrets, false);
assert.ok(!alternateInstallResult.warningFlags.includes(bundleWarning));
const nonStdioInstall = await callInstallConfigTool(serverDir, nonStdioBundleRow.name);
assert.equal(nonStdioInstall.installType, 'mcpb');
assert.equal(nonStdioInstall.autoInstallable, false);
assert.ok(nonStdioInstall.warningFlags.includes(bundleWarning));

const installResult = await callInstallConfigTool(serverDir, 'npm-server');
assert.equal(installResult.installType, 'npm');
assert.deepEqual(
  installResult.config.mcpServers['npm-server'].env,
  expectedEnv,
  'mcp-server must emit the shared helper\'s env values',
);
assert.equal(installResult.requires_user_secrets, true, 'the secret must still be flagged');
assert.deepEqual(installResult.possible_unlabeled_secrets, ['FOO_API_KEY']);
const advisory = 'looks like a credential (not marked secret by the registry)';
const advisoryLines = installResult._text.split('\n').filter((line) => line.includes(advisory));
assert.equal(advisoryLines.length, 1, 'advisory only for unlabelled credential-like names');
assert.ok(advisoryLines[0].includes('`FOO_API_KEY`'));

const detailsResult = await callInstallConfigTool(serverDir, 'npm-server', 'get_server_details');
const detailAdvisoryLines = detailsResult._text.split('\n').filter((line) => line.includes(advisory));
assert.equal(detailAdvisoryLines.length, 1, 'details: advisory only for unlabelled credential-like names');
assert.ok(detailAdvisoryLines[0].includes('`FOO_API_KEY`'));
assert.ok(!detailAdvisoryLines[0].includes('`API_KEY`'), 'isSecret vars get no advisory');

const fallbackResult = await callInstallConfigTool(serverDir, 'manual-server');
assert.equal(fallbackResult.autoInstallable, false, 'manual-server should hit the fallback branch');
assert.deepEqual(fallbackResult.possible_unlabeled_secrets, ['FOO_API_KEY']);
const fallbackAdvisoryLines = fallbackResult._text.split('\n').filter((line) => line.includes(advisory));
assert.equal(fallbackAdvisoryLines.length, 1, 'fallback: advisory only for unlabelled credential-like names');
assert.ok(fallbackAdvisoryLines[0].includes('`FOO_API_KEY`'));
for (const v of envVars) {
  if (!v.description) continue;
  assert.ok(
    !JSON.stringify(installResult.config).includes(v.description),
    `mcp-server config must not embed the description of ${v.name}`,
  );
}

// Glama entries carry their env vars in a JSON schema — keep the fields the
// config generator needs instead of only name/description.
process.env.GLAMA_API_KEY = 'test-key';

const glamaEntry = (repositoryUrl = null) => ({
  id: 'env-schema',
  name: 'env-schema',
  namespace: '',
  slug: 'env-schema',
  description: 'glama server with an env schema',
  repository: repositoryUrl ? { url: repositoryUrl } : null,
  spdxLicense: null,
  tools: [],
  url: null,
  environmentVariablesJsonSchema: {
    type: 'object',
    required: ['API_URL'],
    properties: {
      API_URL: {
        type: 'string',
        description: 'Base URL. Defaults to production.',
        default: 'https://api.example.com',
        format: 'uri',
      },
      API_KEY: { type: 'string', description: 'Your API key.', writeOnly: true },
      PROFILE: { type: 'string', description: 'Named profile to use.' },
    },
  },
  attributes: {},
});

const runGlamaSync = (database, entry) =>
  syncGlamaRegistry(database, {
    now: () => 0,
    sleep: async () => {},
    fetchImpl: async () => Response.json({
      servers: [entry],
      pageInfo: { hasNextPage: false, endCursor: null },
    }),
  });

const glamaSchemaEnvVars = [
  {
    name: 'API_URL',
    description: 'Base URL. Defaults to production.',
    format: 'uri',
    default: 'https://api.example.com',
    isRequired: true,
  },
  { name: 'API_KEY', description: 'Your API key.', isSecret: true },
  { name: 'PROFILE', description: 'Named profile to use.' },
];

const envVarsOf = (database, id) =>
  JSON.parse(database.prepare('SELECT env_vars FROM servers WHERE id = ?').get(id).env_vars);

// Fresh single-source insert.
const glamaDb = initDatabase(join(dir, 'glama-env-vars.sqlite'));
await runGlamaSync(glamaDb, glamaEntry());

assert.deepEqual(envVarsOf(glamaDb, 'glama:env-schema'), glamaSchemaEnvVars);
assert.deepEqual(buildEnvPlaceholders(envVarsOf(glamaDb, 'glama:env-schema')), {
  API_URL: 'https://api.example.com',
  API_KEY: '<YOUR_VALUE>',
  PROFILE: '<VALUE>',
});
glamaDb.close();

// (a) A Glama entry that deduplicates onto an existing Official row goes
// through the merge path, which rebuilds env vars from the stored raw
// payloads. That rebuild used to keep only name/description, silently undoing
// issue #10 and unmasking secrets for every merged server.
const repoUrl = 'https://github.com/example/env-schema';
const officialEnvVars = [{ name: 'LEGACY_VAR', description: 'Official-only variable.' }];
const mergeDb = initDatabase(join(dir, 'glama-merge.sqlite'));
insert(mergeDb, {
  name: 'io.example/env-schema',
  slug: 'env-schema',
  registry_type: 'npm',
  package_identifier: '@example/env-schema',
  repository_url: repoUrl,
  repository_source: 'github',
  env_vars: officialEnvVars,
  raw_data: {
    server: {
      name: 'io.example/env-schema',
      description: 'official row for the same server',
      version: '1.0.0',
      repository: { url: repoUrl, source: 'github' },
      packages: [{
        registryType: 'npm',
        identifier: '@example/env-schema',
        transport: { type: 'stdio' },
        environmentVariables: officialEnvVars,
      }],
    },
  },
});

await runGlamaSync(mergeDb, glamaEntry(repoUrl));

assert.equal(
  mergeDb.prepare('SELECT COUNT(*) AS count FROM servers').get().count,
  1,
  'the Glama entry must deduplicate onto the Official row',
);
const mergedRow = mergeDb.prepare('SELECT sources, env_vars FROM servers').get();
assert.deepEqual(JSON.parse(mergedRow.sources), ['glama', 'official']);
assert.deepEqual(
  JSON.parse(mergedRow.env_vars),
  [...officialEnvVars, ...glamaSchemaEnvVars],
  'a merged row must keep default/format/isSecret/isRequired from the Glama schema',
);

// (c) …and the config generated for the merged row still offers the concrete
// default and masks the writeOnly credential.
assert.deepEqual(
  getInstallCommand(mergeDb, 'env-schema', 'claude-desktop').config.mcpServers['env-schema'].env,
  {
    LEGACY_VAR: '<VALUE>',
    API_URL: 'https://api.example.com',
    API_KEY: '<YOUR_VALUE>',
    PROFILE: '<VALUE>',
  },
);
mergeDb.close();

// (b) Refreshing a legacy multi-source row (Glama primary, Smithery merged in
// before Smithery stopped being a source) takes the same rebuild path and must
// not degrade the fields: the retired source's slice is ignored, not trusted.
const refreshDb = initDatabase(join(dir, 'glama-refresh.sqlite'));
insert(refreshDb, {
  id: 'glama:env-schema',
  name: 'env-schema',
  slug: 'env-schema',
  registry_type: null,
  package_identifier: null,
  source: 'glama',
  sources: ['glama', 'smithery'],
  // A variable and a remote only the retired Smithery slice ever supplied:
  // the refresh must drop both instead of keeping the legacy row frozen.
  env_vars: [...glamaSchemaEnvVars, { name: 'OLD_KEY', description: 'from smithery', isRequired: false, isSecret: true }],
  remote_url: 'https://server.smithery.ai/example/env-schema',
  raw_data: {
    primarySource: 'glama',
    primary: glamaEntry(),
    bySource: {
      smithery: {
        qualifiedName: 'example/env-schema',
        displayName: 'env-schema',
        description: 'smithery view of the same server',
        useCount: 5,
        verified: true,
        remote: false,
        isDeployed: false,
        iconUrl: null,
        homepage: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    },
  },
});

await runGlamaSync(refreshDb, glamaEntry());

assert.deepEqual(
  envVarsOf(refreshDb, 'glama:env-schema'),
  glamaSchemaEnvVars,
  'refreshing a multi-source row must preserve the schema-derived fields',
);
assert.deepEqual(
  { ...refreshDb.prepare("SELECT sources, remote_url, has_remote FROM servers WHERE id = 'glama:env-schema'").get() },
  { sources: '["glama"]', remote_url: null, has_remote: 0 },
  'a refresh drops the retired source and its remote',
);
assert.deepEqual(buildEnvPlaceholders(envVarsOf(refreshDb, 'glama:env-schema')), {
  API_URL: 'https://api.example.com',
  API_KEY: '<YOUR_VALUE>',
  PROFILE: '<VALUE>',
});
refreshDb.close();

// Remote URLs on retired hosts (Smithery's proxy / registry / run.tools stop
// working on 2026-10-31). A catalog built before Smithery was dropped still
// holds them: reopening it clears them, and the install path refuses one even
// if it is still on a row.
const retiredPath = join(dir, 'retired-remotes.sqlite');
const retiredDb = initDatabase(retiredPath);
insert(retiredDb, { name: 'io.example/smithery-only', slug: 'smithery-only', registry_type: null, package_identifier: null, env_vars: [], sources: ['smithery'], source: 'smithery', remote_url: 'https://registry.smithery.ai/servers/example/smithery-only' });
insert(retiredDb, { name: 'io.example/proxied', slug: 'proxied', registry_type: null, package_identifier: null, env_vars: [], remote_url: 'https://server.smithery.ai/example/mcp', sources: ['official', 'smithery'] });
insert(retiredDb, { name: 'io.example/smithery-first', slug: 'smithery-first', registry_type: null, package_identifier: null, env_vars: [], sources: ['official', 'smithery'], source: 'smithery' });
retiredDb.prepare("UPDATE servers SET use_count = 1234, verified = 1, icon_url = 'https://api.smithery.ai/servers/x/icon' WHERE slug = 'proxied'").run();
retiredDb.prepare("INSERT OR REPLACE INTO sync_log (source, last_synced_at, server_count, status) VALUES ('smithery', '2026-10-01T00:00:00Z', 1, 'ok')").run();
insert(retiredDb, { name: 'io.example/runtools', slug: 'runtools', registry_type: null, package_identifier: null, env_vars: [], remote_url: 'https://linear.run.tools' });
insert(retiredDb, { name: 'io.example/vendor', slug: 'vendor', registry_type: null, package_identifier: null, env_vars: [], remote_url: 'https://mcp.example.com/mcp?via=smithery.ai' });

// Read-time guard, before any reopen.
const guarded = getInstallCommand(retiredDb, 'proxied', 'claude-desktop');
assert.ok(!JSON.stringify(guarded).includes('smithery.ai'), 'install config must not offer a retired remote');
assert.equal(
  getInstallCommand(retiredDb, 'vendor', 'cursor').config.mcpServers.vendor.url,
  'https://mcp.example.com/mcp?via=smithery.ai',
  'only the host decides, not a substring elsewhere in the URL',
);
retiredDb.close();

const reopened = initDatabase(retiredPath);
const remotes = Object.fromEntries(
  reopened.prepare('SELECT slug, remote_url, has_remote FROM servers').all().map((r) => [r.slug, [r.remote_url, r.has_remote]]),
);
assert.equal(remotes['smithery-only'], undefined, 'a Smithery-only legacy row is removed on open');
assert.deepEqual(remotes.proxied, [null, 0]);
assert.deepEqual(remotes.runtools, [null, 0]);
assert.deepEqual(remotes.vendor, ['https://mcp.example.com/mcp?via=smithery.ai', 1]);
assert.deepEqual(
  { ...reopened.prepare("SELECT sources, use_count, verified, icon_url FROM servers WHERE slug = 'proxied'").get() },
  { sources: '["official"]', use_count: 0, verified: 0, icon_url: null },
  'legacy Smithery provenance and signals are cleared on open',
);
assert.equal(reopened.prepare("SELECT COUNT(*) AS n FROM sync_log WHERE source = 'smithery'").get().n, 0);
assert.deepEqual(
  { ...reopened.prepare("SELECT source, sources FROM servers WHERE slug = 'smithery-first'").get() },
  { source: 'official', sources: '["official"]' },
  'a row Smithery inserted first is handed to a live source',
);
reopened.close();

if (originalGlamaKey === undefined) delete process.env.GLAMA_API_KEY;
else process.env.GLAMA_API_KEY = originalGlamaKey;
rmSync(dir, { recursive: true, force: true });

console.log('install config checks passed');
