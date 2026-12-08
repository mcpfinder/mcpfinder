# MCPfinder for Claude

![MCPfinder icon](./.claude-plugin/icon.png)

MCPfinder lets Claude find the right MCP server when you need a capability it
does not have yet: a database, an API, Slack, GitHub, Notion, a browser or a
cloud provider. Claude searches a catalog of tens of thousands of public MCP
servers merged from the Official MCP Registry and Glama, compares candidates
by their trust signals, and gives you a ready-to-paste config for Claude
Code, Claude Desktop, Cursor, VS Code, Cline or Windsurf.

This plugin bundles two things:

- **The MCPfinder connector.** It points Claude at the hosted MCP server
  `https://mcpfinder.dev/mcp`. The tools are read-only and need no sign-in.
- **The `find-mcp-servers` skill.** It teaches Claude to search, inspect a
  candidate before recommending it, tell vendor servers from lookalikes,
  explain the credentials a server needs, and ask you before it changes a
  config.

## Get started

Install the plugin and ask Claude something like:

- "Find an MCP server for Postgres and give me the Claude Code config."
- "Is there an official Notion MCP server? What does it need to sign in?"
- "Compare the GitHub MCP servers and recommend one."
- "What MCP servers are there for monitoring?"

## Tools

| Tool | What it does |
| --- | --- |
| `search_mcp_servers` | Searches by keyword, technology or use case, with optional transport, package registry and source filters |
| `get_server_details` | Shows a listing's publisher, sources, transport, tools, credential requirements, freshness, trust signals and warnings |
| `get_install_config` | Generates the config for a chosen client, with the config file location and the credentials to fill in |
| `browse_categories` | Lists catalog categories with counts, or the top servers in one category |

## What this plugin runs and sends

- The plugin contains no executable code, hooks or scripts. It ships a
  manifest, an MCP server entry, one skill file, an icon and a license.
- It connects to one service, `https://mcpfinder.dev/mcp`. Tool calls carry
  search terms, server names, the client you chose and optional filters.
  Results carry public catalog metadata and config snippets.
- MCPfinder never installs or runs a server. It returns a config, and Claude
  asks you before it adds one to your client.
- The plugin stores no credentials, and MCPfinder needs no account.

See the [privacy policy](https://mcpfinder.dev/privacy/) and the
[terms of use](https://mcpfinder.dev/terms/). For help, open an issue at
<https://github.com/mcpfinder/mcpfinder/issues> or write to
`support@coderai.dev`.

## Install in Claude Code

```sh
claude plugin marketplace add mcpfinder/mcpfinder-claude-plugin
claude plugin install mcpfinder@mcpfinder
```

Inside a session the same steps are `/plugin marketplace add
mcpfinder/mcpfinder-claude-plugin` and `/plugin install mcpfinder@mcpfinder`.
Start a new session afterwards.

MCPfinder also runs as a local server with `npx -y @mcpfinder/server`. See
<https://github.com/mcpfinder/mcpfinder>.

## License

MIT. See [LICENSE](./LICENSE).
