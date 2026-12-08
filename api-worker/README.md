# api-worker

Cloudflare Worker serving MCPfinder over Streamable HTTP and hosting the
snapshot support endpoints. Local clients can also use `npx -y @mcpfinder/server`.

## Endpoints

- `POST /mcp` — stateless Streamable HTTP for the four catalog tools. The
  endpoint is public and does not require sign-in. Use `https://mcpfinder.dev/mcp`
  without a trailing slash or query string. The exact Cloudflare route leaves
  `/mcp-server-*` landing pages routed to the website. Requests from any
  `Origin` are accepted: every response carries `Access-Control-Allow-Origin: *`
  (no credentials), and `OPTIONS /mcp` answers CORS preflight with `204` without
  consuming the rate limit. Other methods return `405`.
- `GET /api` and `GET /api/` — HTML info page listing the support endpoints below. Both spellings are registered in `src/index.ts`. The slashless form (also with a query string) reaches this Worker through the route `mcpfinder.dev/api*` in `wrangler.toml`. The former route `mcpfinder.dev/api/*` required the literal `/api/` prefix, so it missed slashless `/api`. An exact route `mcpfinder.dev/api` would not do either, because route matching includes the query string and it would miss `/api?query`. Note that `mcpfinder.dev/api*` also sends other paths starting with `/api` (e.g. `/api-docs`) to this Worker, which answers them with a plain 404.
- `GET /api/v1/snapshot/manifest.json` — metadata for the latest published SQLite snapshot
- `GET /api/v1/snapshot/data.sqlite.gz?sha=<sha256>` — exact immutable SQLite snapshot selected by the manifest
- `GET /api/v1/snapshot/data.sqlite.gz` — durable current fallback, also compatible with older manifests
- `GET /api/v1/snapshot/data.sqlite.br?sha=<brotli sha256>` — brotli copy of the snapshot; `sha` is required and comes from the manifest's `brotli` block
- `GET /.well-known/mcp-registry-auth` — served elsewhere for MCP Registry publisher proof
- `/api/v1/mcp` and `/api/v1/mcp/sse` — retired endpoints that return `410`.

Each MCP POST carries a single JSON-RPC message and is capped at 64 KiB.
The approximate Cloudflare limit is 240 requests per minute per source IP and
location. JSON-RPC batches return `400` before any catalog call. A failed catalog
call is reported as a retryable MCP tool error. The Worker reads the precomputed
catalog through the private `findmcp` service binding and never installs a
third-party server or calls its endpoint.

## Running locally

```bash
pnpm install --frozen-lockfile
pnpm --filter cloudflare-workers-openapi test
cd api-worker
pnpm exec wrangler dev -c wrangler.toml -c ../../findmcp-landing/wrangler.jsonc
```

Run the sibling project's local D1 setup for a populated catalog. The two
configs let local Wrangler resolve the named catalog entrypoint.

## Deploying

Deploy `findmcp` with its named `CatalogEntrypoint` first, with the current
catalog projection populated. Then deploy `mcp-api-worker` using its config.

```bash
npx wrangler deploy -c wrangler.toml
```

Always pass `-c wrangler.toml` explicitly.

The same explicit config is used by `npm run cf-typegen`. `wrangler.toml` is
the sole Worker configuration and declares `[triggers] crons = []`: this
request-only Worker must not own a scheduled trigger. Snapshot scheduling lives
only in GitHub Actions, where the last-known-good quality gate runs before R2
upload.

Snapshot databases are stored under immutable
`snapshots/<sha256>.sqlite.gz` keys. The mutable `manifest.json` pointer is
uploaded only after immutable preflight, so a failed publication cannot break
the previous manifest/DB pair. The legacy `data.sqlite.gz` durable-current copy
is refreshed after the manifest publish, followed by
`data.sqlite.gz.sha256` as the final commit marker. Historical immutable
objects remain available throughout the 30-day retention window for cached
manifests.

CI preflights a newly uploaded object through this Worker and verifies the
response SHA-256 before publishing the new manifest pointer. Transient network,
404, 429, and 5xx failures get at most three bounded retries; integrity or
address mismatches fail immediately, and each attempt times out across the full
response body. Content-addressed
objects are retained for 30 days, far beyond the five-minute manifest cache;
the lifecycle rule is prefix-scoped and does not cover `manifest.json` or the
legacy `data.sqlite.gz`.

When an immutable object has expired, the Worker consults the bounded current
manifest and bounded commit marker. It uses `data.sqlite.gz` only when the
requested SHA, manifest SHA, and marker SHA are identical. It never substitutes
the current DB for a different historical SHA; missing/malformed/mismatched
proof fails safe with 404 without reading the durable DB. Thus a failed final
upload cannot expose stale bytes under a newly published SHA. The verified
current manifest/marker proof (including a negative or malformed result) is
coalesced and cached inside each Worker isolate for five minutes. Snapshot-SHA
404 responses carry the same five-minute public cache lifetime, so unrelated
unknown SHA requests do not repeatedly read both proof objects from R2.
R2 read failures are not negative-cached: the Worker returns a controlled 503
without public cache headers, clears the in-flight load, and retries storage on
the next request.

Apply the reviewed lifecycle configuration explicitly (this is not part of a
Worker deploy):

```bash
pnpm --filter cloudflare-workers-openapi r2:lifecycle:apply
```

`r2-lifecycle.json` also preserves the 7-day abort rule for incomplete
multipart uploads.

## Bindings

- `MCP_DB_SNAPSHOTS` — R2 bucket containing `manifest.json`, immutable `snapshots/*` objects, durable `data.sqlite.gz`, and its `.sha256` commit marker
- `CATALOG` — private service binding to the `CatalogEntrypoint` entrypoint on the `findmcp` Worker
- `MCP_RATE_LIMIT` — rate-limiting binding for anonymous MCP requests
