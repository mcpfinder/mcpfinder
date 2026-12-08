import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callInstallConfigTool, insert } from './install-test-helpers.mjs';

const dir = mkdtempSync(join(tmpdir(), 'mcpf-install-config-'));
process.env.MCPFINDER_DATA_DIR = dir;
const originalGlamaKey = process.env.GLAMA_API_KEY;

const {
  buildEnvPlaceholders,
  envPlaceholderValue,
  getInstallCommand,
  getServerDetails,
  NO_LOCAL_PACKAGE_NOTE,
  looksLikeCredentialName,
  possibleUnlabeledSecrets,
  searchServers,
  initDatabase,
  syncGlamaRegistry,
} = await import('../packages/core/dist/index.js');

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
            // A required runtime argument that needs user input: no partial runtime invocation.
            runtimeArguments: [{ ...positional('<DIR>'), isRequired: true }, positional('runtime-only')],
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
  // Official runtimeArguments name the package and the command (GitHub issue #80);
  // an optional env var without a value stays out of the config.
  {
    row: {
      name: 'io.github.masondelan/selvedge', slug: 'selvedge',
      registry_type: 'pypi', package_identifier: 'selvedge',
      env_vars: [{ name: 'SELVEDGE_DB', description: 'Database path.' }],
      raw_data: registryPayload({
        ...registryPackage('pypi', 'selvedge', []),
        runtimeHint: 'uvx',
        runtimeArguments: [
          { type: 'named', name: '--from', value: 'selvedge', isRequired: true },
          { type: 'positional', value: 'selvedge-server', valueHint: 'selvedge-server', isRequired: true },
        ],
        environmentVariables: [{ name: 'SELVEDGE_DB', description: 'Database path.' }],
      }),
    },
    entry: { command: 'uvx', args: ['--from', 'selvedge', 'selvedge-server'] },
    installType: 'pypi',
  },
  {
    row: {
      name: 'io.example/pkg-tools', slug: 'pkg-tools',
      registry_type: 'npm', package_identifier: '@example/pkg-tools', env_vars: [],
      raw_data: registryPayload({
        ...registryPackage('npm', '@example/pkg-tools', [positional('--stdio')]),
        runtimeArguments: [
          { type: 'named', name: '--yes' },
          { type: 'named', name: '-p', value: '@example/pkg-tools' },
          positional('pkg-tools-mcp'),
          { type: 'named', name: '--cache', value: '{cache_dir}' },
        ],
      }),
    },
    entry: { command: 'npx', args: ['-y', '-p', '@example/pkg-tools', 'pkg-tools-mcp', '--stdio'] },
    installType: 'npm',
  },
  {
    row: {
      name: 'io.example/docker-runtime', slug: 'docker-runtime',
      registry_type: 'oci', package_identifier: 'example/docker-runtime',
      env_vars: [{ name: 'TOKEN', isSecret: true }, { name: 'LOG_LEVEL' }],
      raw_data: registryPayload({
        ...registryPackage('oci', 'example/docker-runtime', [positional('start')]),
        // Publisher Docker flags never reach the generated `docker run`.
        runtimeHint: 'docker',
        runtimeArguments: [
          { type: 'named', name: '--privileged', value: 'true' },
          { type: 'named', name: '--network', value: 'host', isRequired: true },
        ],
        environmentVariables: [{ name: 'TOKEN', isSecret: true }, { name: 'LOG_LEVEL' }],
      }),
    },
    entry: {
      command: 'docker',
      args: ['run', '-i', '-e', 'TOKEN=<YOUR_VALUE>', 'example/docker-runtime', 'start'],
    },
    installType: 'docker',
  },
  {
    // A required named argument without a fixed value cannot be a bare flag.
    row: {
      name: 'io.example/bare-flag', slug: 'bare-flag',
      registry_type: 'pypi', package_identifier: 'bare-flag', env_vars: [],
      raw_data: registryPayload({
        ...registryPackage('pypi', 'bare-flag', []),
        runtimeArguments: [{ type: 'named', name: '--python', valueHint: 'version', isRequired: true }, positional('x')],
      }),
    },
    entry: { command: 'uvx', args: ['bare-flag'] },
    installType: 'pypi',
  },
  {
    // A selector for a companion package keeps the identifier.
    row: {
      name: 'io.example/companion', slug: 'companion',
      registry_type: 'npm', package_identifier: 'main-pkg', env_vars: [],
      raw_data: registryPayload({
        ...registryPackage('npm', 'main-pkg', []),
        runtimeArguments: [{ type: 'named', name: '-p', value: 'helper-pkg' }],
      }),
    },
    entry: { command: 'npx', args: ['-y', '-p', 'helper-pkg', 'main-pkg'] },
    installType: 'npm',
  },
  {
    // A versioned selector of the package itself replaces the identifier.
    row: {
      name: 'io.example/versioned', slug: 'versioned',
      registry_type: 'pypi', package_identifier: 'versioned', env_vars: [],
      raw_data: registryPayload({
        ...registryPackage('pypi', 'versioned', []),
        runtimeArguments: [{ type: 'named', name: '--from', value: 'versioned==1.2.3' }, positional('versioned-server')],
      }),
    },
    entry: { command: 'uvx', args: ['--from', 'versioned==1.2.3', 'versioned-server'] },
    installType: 'pypi',
  },
  {
    // A runtime hint for another launcher leaves the generated launcher unchanged.
    row: {
      name: 'io.example/bun-hint', slug: 'bun-hint',
      registry_type: 'npm', package_identifier: 'bun-hint', env_vars: [],
      raw_data: registryPayload({
        ...registryPackage('npm', 'bun-hint', []), runtimeHint: 'bunx', runtimeArguments: [positional('--bun')],
      }),
    },
    entry: { command: 'npx', args: ['-y', 'bun-hint'] },
    installType: 'npm',
  },
  {
    // Required, secret or valued Official inputs stay; a declared Official
    // list is authoritative, so the Glama-only extra stays out of the config.
    row: {
      name: 'io.example/env-policy', slug: 'env-policy',
      registry_type: 'npm', package_identifier: 'env-policy',
      env_vars: [
        { name: 'REQ', isRequired: true }, { name: 'SEC', isSecret: true }, { name: 'OPT' },
        { name: 'OPT_DEFAULT', default: 'x' }, { name: 'OPT_PLACEHOLDER', placeholder: 'p' }, { name: 'GLAMA_OPT' },
      ],
      raw_data: registryPayload({
        ...registryPackage('npm', 'env-policy', []),
        environmentVariables: [
          { name: 'REQ', isRequired: true }, { name: 'SEC', isSecret: true }, { name: 'OPT' },
          { name: 'OPT_DEFAULT', default: 'x' }, { name: 'OPT_PLACEHOLDER', placeholder: 'p' },
        ],
      }),
    },
    entry: {
      command: 'npx', args: ['-y', 'env-policy'],
      env: { REQ: '<VALUE>', SEC: '<YOUR_VALUE>', OPT_DEFAULT: 'x', OPT_PLACEHOLDER: 'p' },
    },
    installType: 'npm',
  },
  {
    // No Official env declaration: the merged list is used as before.
    row: {
      name: 'io.example/env-merged', slug: 'env-merged',
      registry_type: 'npm', package_identifier: 'env-merged',
      env_vars: [{ name: 'A' }, { name: 'B' }],
      raw_data: registryPayload(registryPackage('npm', 'env-merged', [])),
    },
    entry: { command: 'npx', args: ['-y', 'env-merged'], env: { A: '<VALUE>', B: '<VALUE>' } },
    installType: 'npm',
  },
  {
    // Official declares [A]; Glama adds B: only A reaches the config.
    row: {
      name: 'io.example/env-official', slug: 'env-official',
      registry_type: 'npm', package_identifier: 'env-official',
      env_vars: [{ name: 'A', isRequired: true }, { name: 'B' }],
      raw_data: registryPayload({
        ...registryPackage('npm', 'env-official', []), environmentVariables: [{ name: 'A', isRequired: true }],
      }),
    },
    entry: { command: 'npx', args: ['-y', 'env-official'], env: { A: '<VALUE>' } },
    installType: 'npm',
  },
];

for (const { row, entry } of packageCases) {
  insert(db, row);
  const result = getInstallCommand(db, row.name, 'claude-desktop');
  assert.deepEqual(result.config.mcpServers[row.slug], entry, `core install config for ${row.name}`);
}

// Variables left out of the config are still listed for the user.
assert.deepEqual(getInstallCommand(db, 'selvedge').envVarsNeeded.map((v) => v.name), ['SELVEDGE_DB']);
assert.deepEqual(getInstallCommand(db, 'env-official').envVarsNeeded.map((v) => v.name), ['A', 'B']);

// A listing with both a package and a hosted endpoint (GitHub issue #83).
const mixedRemote = 'https://hatchlock.example.com/mcp';
const mixedRow = {
  name: 'io.github.example/hatchlock', slug: 'hatchlock',
  registry_type: 'npm', package_identifier: 'hatchlock-mcp', env_vars: [], remote_url: mixedRemote,
  raw_data: { server: {
    title: '  HatchLock  ',
    packages: [registryPackage('npm', 'hatchlock-mcp', [])],
    remotes: [{ type: 'streamable-http', url: mixedRemote }],
  } },
};
insert(db, mixedRow);
const mixedDefault = getInstallCommand(db, mixedRow.name);
assert.deepEqual(mixedDefault.config.mcpServers.hatchlock, { command: 'npx', args: ['-y', 'hatchlock-mcp'] });
assert.match(mixedDefault.instructions, /hosted endpoint is also available: request variant "remote"/);
assert.deepEqual(getInstallCommand(db, mixedRow.name, 'claude-desktop', { variant: 'local' }).config,
  mixedDefault.config);
assert.doesNotMatch(getInstallCommand(db, mixedRow.name, 'claude-desktop', { variant: 'local' }).instructions,
  /hosted endpoint/);
const mixedRemoteConfig = getInstallCommand(db, mixedRow.name, 'cursor', { variant: 'remote' });
assert.equal(mixedRemoteConfig.config.mcpServers.hatchlock.url, mixedRemote);
assert.equal(getInstallCommand(db, 'selvedge', 'claude-desktop', { variant: 'remote' }), null,
  'no hosted endpoint: variant remote returns null');
assert.doesNotMatch(getInstallCommand(db, 'selvedge').instructions, /hosted endpoint/);
const mixedDetails = getServerDetails(db, mixedRow.name);
assert.equal(mixedDetails.title, 'HatchLock');
assert.equal(mixedDetails.transportType, 'stdio');
assert.equal(mixedDetails.remoteTransportType, 'streamable-http');
assert.equal(searchServers(db, 'hatchlock')[0].title, 'HatchLock');
const selvedgeDetails = getServerDetails(db, 'selvedge');
assert.equal(selvedgeDetails.title, null, 'no Official title');
assert.equal(selvedgeDetails.remoteTransportType, null);
insert(db, { name: 'io.example/blank-title', slug: 'blank-title', registry_type: 'npm',
  package_identifier: 'blank-title', env_vars: [], raw_data: { server: { title: '   ' } } });
assert.equal(getServerDetails(db, 'blank-title').title, null, 'a blank title is no title');
const hostedOnlyRow = { name: 'io.example/hosted-only', slug: 'hosted-only', registry_type: null,
  package_identifier: null, env_vars: [], remote_url: 'https://hosted-only.example.com/mcp' };
insert(db, hostedOnlyRow);
const hostedOnlyLocal = getInstallCommand(db, hostedOnlyRow.name, 'cursor', { variant: 'local' });
assert.equal(hostedOnlyLocal.config.note, NO_LOCAL_PACKAGE_NOTE);
assert.match(hostedOnlyLocal.instructions, /No local package is published.*variant "remote"/);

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
// An explicit local request reaches the stdio alternative despite the remote.
assert.deepEqual(getInstallCommand(db, remoteBundleRow.name, 'cursor', { variant: 'local' })
  .config.mcpServers['hosted-bundle'], alternateEntry);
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
for (const { row } of [...packageCases, { row: mixedRow }, { row: hostedOnlyRow }]) insert(serverDb, row);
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

const selvedgeInstall = await callInstallConfigTool(serverDir, 'io.github.masondelan/selvedge');
assert.match(selvedgeInstall._text, /`SELVEDGE_DB`.*not set in the config above/);
const envOfficialInstall = await callInstallConfigTool(serverDir, 'io.example/env-official');
assert.match(envOfficialInstall._text, /`B`.*not set in the config above/);
assert.doesNotMatch(envOfficialInstall._text, /`A`.*not set in the config above/);
const mixedTool = await callInstallConfigTool(serverDir, mixedRow.name);
assert.equal(mixedTool.installType, 'remote', 'the MCP tool keeps its hosted-first default');
assert.match(mixedTool._text, /local package is also available.*variant: "local"/);
const mixedToolLocal = await callInstallConfigTool(serverDir, mixedRow.name, 'get_install_config', 'claude-desktop', { variant: 'local' });
assert.equal(mixedToolLocal.installType, 'npm');
assert.deepEqual(mixedToolLocal.config.mcpServers.hatchlock, { command: 'npx', args: ['-y', 'hatchlock-mcp'] });
assert.doesNotMatch(mixedToolLocal._text, /also available/);
const hostedOnlyTool = await callInstallConfigTool(serverDir, hostedOnlyRow.name, 'get_install_config', 'claude-desktop', { variant: 'local' });
assert.equal(hostedOnlyTool.installType, 'none');
assert.match(hostedOnlyTool._text, /No local package is published/);
const mixedToolDetails = await callInstallConfigTool(serverDir, mixedRow.name, 'get_server_details');
assert.equal(mixedToolDetails.server.title, 'HatchLock');
assert.equal(mixedToolDetails.server.remoteTransportType, 'streamable-http');
assert.match(mixedToolDetails._text, /^# HatchLock \(io\.github\.example\/hatchlock\)/);
assert.match(mixedToolDetails._text, /\*\*Remote transport:\*\* streamable-http/);
const mixedToolSearch = await callInstallConfigTool(serverDir, 'hatchlock', 'search_mcp_servers');
assert.equal(mixedToolSearch.results[0].title, 'HatchLock');
assert.match(mixedToolSearch._text, /\*\*HatchLock \(io\.github\.example\/hatchlock\)\*\*/);
const mixedToolRemote = await callInstallConfigTool(serverDir, mixedRow.name, 'get_install_config', 'claude-desktop', { variant: 'remote' });
assert.equal(mixedToolRemote.installType, 'remote');
const noRemoteTool = await callInstallConfigTool(serverDir, 'io.github.masondelan/selvedge', 'get_install_config', 'claude-desktop', { variant: 'remote' });
assert.equal(noRemoteTool.installType, 'none');
assert.equal(noRemoteTool.autoInstallable, false);
assert.match(noRemoteTool._text, /no hosted endpoint/);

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
assert.match(hostedBundle._text, /local package is also available/);
const hostedBundleLocal = await callInstallConfigTool(serverDir, remoteBundleRow.name, 'get_install_config', 'cursor', { variant: 'local' });
assert.equal(hostedBundleLocal.installType, 'npm');
assert.deepEqual(hostedBundleLocal.config.mcpServers['hosted-bundle'], alternateEntry);
assert.deepEqual(hostedBundleLocal.envVarsNeeded, alternateInputs);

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
        // No environmentVariables field: the merged list feeds the config.
        transport: { type: 'stdio' },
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
