# Claude plugin: publishing and directory submission

`plugins/mcpfinder-claude/` is the Claude plugin for MCPfinder. It pairs the
hosted MCP server `https://mcpfinder.dev/mcp` with the `find-mcp-servers`
skill.

This file sits outside the plugin folder on purpose: everything inside that
folder is published and shipped to users.

## Where things are

| Place | Role |
| --- | --- |
| `plugins/mcpfinder-claude/` in this repository | Source of the plugin (source of truth) |
| <https://github.com/mcpfinder/mcpfinder-claude-plugin> | Public copy; the folder is the repository root |
| `landing/public/index.html` (install section), `landing/public/llms.txt` | Install steps for users |
| `landing/public/privacy/`, `landing/public/terms/` | Privacy policy and terms linked from the manifest |

The folder holds both `plugin.json` and a `marketplace.json` whose only plugin
has the source `./`. The public repository therefore works as a marketplace
(`claude plugin marketplace add mcpfinder/mcpfinder-claude-plugin`) and as a
single plugin folder for the Anthropic directory.

## Change and publish

1. Edit the files and bump `version` in `.claude-plugin/plugin.json`. The
   version pins what users receive, so an unchanged version means no update.
   This applies to every change, including an icon swap.
2. Keep `skills/find-mcp-servers/SKILL.md` in step with the tool contracts in
   `packages/mcp-server/src/tool-contracts.ts` and the hosted catalog answers.
3. Validate and try it locally in an isolated configuration:

   ```sh
   claude plugin validate ./plugins/mcpfinder-claude
   export CLAUDE_CONFIG_DIR="$(mktemp -d)"
   claude plugin marketplace add ./plugins/mcpfinder-claude
   claude plugin install mcpfinder@mcpfinder
   claude mcp list   # plugin:mcpfinder:mcpfinder ... Connected
   ```

4. Copy the folder to the public repository and push:

   ```sh
   git clone https://github.com/mcpfinder/mcpfinder-claude-plugin.git /tmp/mcpfinder-claude-plugin
   rsync -a --delete --exclude .git --exclude .DS_Store plugins/mcpfinder-claude/ /tmp/mcpfinder-claude-plugin/
   git -C /tmp/mcpfinder-claude-plugin add -A
   git -C /tmp/mcpfinder-claude-plugin commit -m "MCPfinder plugin for Claude <version>"
   git -C /tmp/mcpfinder-claude-plugin push
   ```

5. Install it from GitHub in a clean configuration
   (`claude plugin marketplace add mcpfinder/mcpfinder-claude-plugin`).

## Directory requirements check (2026-12-08)

- Remote server: Streamable HTTP at `https://mcpfinder.dev/mcp`, stateless,
  read-only, any Origin accepted with CORS (`api-worker/`).
- Authentication: none. The tools read a public catalog and hold no user data,
  so there is no OAuth or dynamic client registration.
- Tools: four read-only tools, each with `title`, `readOnlyHint: true`,
  `destructiveHint: false` and `openWorldHint: true`. Descriptions describe
  what each tool returns and contain no instructions that steer the model.
- Privacy policy <https://mcpfinder.dev/privacy/> and terms
  <https://mcpfinder.dev/terms/> are public.

## Anthropic directory submission

Two separate submissions at <https://claude.ai/directory/manage>:

1. **MCP connector** for `https://mcpfinder.dev/mcp`.
2. **Plugin bundle** for the public repository, paired with the connector.

| Portal field | Value |
| --- | --- |
| Repository | `mcpfinder/mcpfinder-claude-plugin` |
| Plugin path | blank (repository root) |
| Branch or tag | blank (default branch `main`) |
| Author and company name | MCPfinder |
| Contact email | `support@coderai.dev` |

The listing details are read from `plugin.json` and `README.md`.

## Directory validation notes

- `author.name`, `owner.name` and the listing's company name are
  "MCPfinder". Do not use "Coder AI": the portal refused it for AI Commander
  as confusable with "codex" (`NAME_CONFUSABLE`).
- The plugin icon is the "MF" lettermark at `.claude-plugin/icon.png`. The
  automatic policy check refused figurative icons for AI Commander
  (`DP_TAG_BOUNCE`) and accepted a lettermark. The plug-and-magnifier icon
  stays the site favicon.
- Warnings about `icon`, `documentationUrl`, `supportUrl`,
  `privacyPolicyUrl` and `termsOfServiceUrl` being unrecognized are expected:
  only the directory reads these fields.
- A refused version allows one appeal, and pushing a new version closes it.
  Do not push a plugin change while the appeal is open unless the change is
  needed anyway.
- The automatic name check strips the generic "mcp" prefix, so "MCPfinder",
  the plugin name `mcpfinder` and the GitHub owner `mcpfinder` match the
  unrelated listing "mcp-skills-finder" (`NAME_CONFUSABLE`,
  `PUBLISHER_CONFUSABLE`); `mcpfinder` is also flagged as close to
  "MCPBinder". This is a false positive for our own brand: answer it with an
  appeal carrying ownership proof, not a rename.
- Before changing a connector, delete the old custom connector in Settings →
  Connectors. The portal caches the tool list per connector, so after a tool
  description change it must be added again to capture the new list.

## Submission status (2026-12-08)

- **MCP connector** `https://mcpfinder.dev/mcp`: submitted. The automatic
  check refused the name ("too close to another listing"). Appeal
  CASE-7D42835F sent with ownership proof (mcpfinder.dev, the DNS-verified
  registry namespace `dev.mcpfinder`, the GitHub organization `mcpfinder`,
  npm `@mcpfinder/server`). Awaiting Anthropic. Appeal window until
  2027-06-08.
- **Plugin** v1.0.0 (`mcpfinder/mcpfinder-claude-plugin` @ `2014804`):
  submitted. The scan passed the technical checks and refused the name
  (`NAME_CONFUSABLE`, `PUBLISHER_CONFUSABLE`). Appeal CASE-AC0AF9D9 sent with
  the same proof. Awaiting Anthropic. If it is accepted, the version is
  published; otherwise open the plugin page and use "Request publishing" once
  the scan passes.

Both portal pages: <https://claude.ai/directory/manage>.
