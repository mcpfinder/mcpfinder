import { z } from 'zod';

const nextActionsSchema = z.array(z.string());
const glamaAttributionSchema = z.literal('https://glama.ai').optional();

// A temporarily unavailable local catalog is distinct from a definitive miss.
const statusSchema = z.enum(['ready', 'preparing']).optional();
const retryAfterSchema = z.number().optional();

function presentation(title: string) {
  return { title, annotations: { title, readOnlyHint: true, destructiveHint: false, openWorldHint: true } };
}

export const searchTool = {
  description:
    'Searches the public MCP server catalog by keyword, technology, or use case. Results include sources, confidence signals, and warnings.',
  ...presentation('Search MCP servers'),
  inputSchema: {
    query: z.string().default('').describe(
      'Search query — a keyword (e.g., "filesystem"), use case ("query databases"), or technology ("postgres"). ' +
        'Common aliases work: "gh" → github, "pg" → postgres, "k8s" → kubernetes, "db" → database. ' +
        'Leave empty to browse servers: Official Registry entries first, then the most recently updated.',
    ),
    limit: z.number().min(1).max(50).default(10).describe('Maximum results to return (default: 10, max: 50)'),
    transportType: z.enum(['stdio', 'streamable-http', 'sse', 'any']).default('any').describe('Filter by transport type'),
    registryType: z.enum(['npm', 'pypi', 'oci', 'any']).default('any').describe('Filter by package registry type'),
    registrySource: z.enum(['official', 'glama', 'any']).default('any').describe('Filter by registry source'),
  },
  outputSchema: {
    query: z.string(),
    results: z.array(z.record(z.string(), z.unknown())),
    glamaAttribution: glamaAttributionSchema,
    status: statusSchema,
    retry_after_seconds: retryAfterSchema,
    next_actions: nextActionsSchema,
  },
};

const serverName = z.string().describe('Catalog server name (e.g., "io.github.github/github-mcp-server")');

export const detailsTool = {
  description:
    'Returns a public MCP catalog listing: publisher and registry sources, supported transport and tools, known credential requirements, and catalog warnings. Covers catalog metadata only, not records or actions inside the listed service.',
  ...presentation('Get MCP server details'),
  inputSchema: { name: serverName },
  outputSchema: {
    // Absent while the local snapshot is being prepared.
    found: z.boolean().optional(),
    status: statusSchema,
    retry_after_seconds: retryAfterSchema,
    server: z.record(z.string(), z.unknown()).optional(),
    name: z.string().optional(),
    glamaAttribution: glamaAttributionSchema,
    next_actions: nextActionsSchema,
  },
};

const platformSchema = z.enum(['claude-desktop', 'cursor', 'claude-code', 'cline', 'windsurf', 'vscode']);
export type Platform = z.infer<typeof platformSchema>;

export const installTool = {
  description:
    'Generates a client-specific configuration snippet or manual setup guidance for a cataloged MCP server, for the user to apply. Includes local environment variables or remote header requirements, publisher-declared OAuth guidance, and manual setup guidance for MCPB desktop extensions. Unknown remote header requirements need manual verification. It does not edit local files or install anything.',
  ...presentation('Get install config'),
  inputSchema: {
    name: serverName,
    platform: platformSchema.default('claude-desktop').describe('Target platform for install config'),
    variant: z
      .enum(['local', 'remote'])
      .optional()
      .describe('For listings with both a package and a hosted endpoint: "local" for the package config, "remote" for the hosted endpoint. Omit for the default choice (hosted endpoint first).'),
  },
  outputSchema: {
    name: z.string().optional(),
    found: z.boolean().optional(),
    status: statusSchema,
    retry_after_seconds: retryAfterSchema,
    autoInstallable: z.boolean().optional(),
    server: z.string().optional(),
    platform: z.string().optional(),
    installType: z.string().optional(),
    repositoryUrl: z.string().nullable().optional(),
    listingUrl: z.string().nullable().optional(),
    glamaListingUrl: z.string().optional(),
    glamaAttribution: glamaAttributionSchema,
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
  },
};

export const browseTool = {
  description:
    'Browses the public MCP server catalog by category. Without a category it lists category counts; with a category it lists matching servers.',
  ...presentation('Browse MCP server categories'),
  inputSchema: {
    category: z.string().optional().describe('Optional category name; omit to list all categories'),
    limit: z.number().min(1).max(50).default(20).describe('Maximum results when category is provided (default: 20, max: 50)'),
  },
  outputSchema: {
    category: z.string().optional(),
    status: statusSchema,
    retry_after_seconds: retryAfterSchema,
    categories: z.array(z.object({ name: z.string(), count: z.number() })).optional(),
    results: z.array(z.record(z.string(), z.unknown())).optional(),
    glamaAttribution: glamaAttributionSchema,
    next_actions: nextActionsSchema,
  },
};

export type SearchInput = z.output<z.ZodObject<typeof searchTool.inputSchema>>;
export type DetailsInput = z.output<z.ZodObject<typeof detailsTool.inputSchema>>;
export type InstallInput = z.output<z.ZodObject<typeof installTool.inputSchema>>;
export type BrowseInput = z.output<z.ZodObject<typeof browseTool.inputSchema>>;
