/**
 * Search engine using SQLite FTS5 for MCP server discovery.
 *
 * Ranking formula, per candidate row (see `searchServers`):
 *   (5.0 for every query term found in the hosting-prefix-stripped name)
 *     * (0.4 + 0.6 * name_focus)
 * + fts_relevance * 0.3
 * + log(use_count + 1) * 0.2
 * + (3.0 if official | 1.5 if verified (always 0 since 2.0.0) | 0) * 0.15
 *
 * The name-match term dominates by design — a query word occurring in the name
 * is the strongest signal we have — which is exactly why it must not fire on
 * the reverse-DNS hosting prefix. See HOSTING_PREFIXES. `name_focus` (see
 * `nameFocus`) keeps it from being a constant across every name that merely
 * mentions the term: `x/postgres` outranks `x/postgres-grafana-stack-generator`.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { SqlParam } from './db.js';
import type {
  ConfidenceBreakdown,
  InstallPackage,
  McpServer,
  SearchResult,
  ServerDetail,
  ToolSummary,
  TrustSignals,
} from './types.js';
import { categorizeServer } from './categories.js';
import { looksLikeCredentialName } from './credential-hint.js';
import { isRunnableRegistryType, officialTitle, parsePackageEnvVars, selectBundleAlternative } from './local-packages.js';
import { extractTools } from './tool-summaries.js';
import { usableRemoteUrl } from './remote-url.js';
import { declaredRemoteAuthenticationForRow, declaredRemoteTransportForRow, planRemoteHeaders, remoteHeadersForRow } from './remote-headers.js';

/**
 * Whether a row has a remote MCP endpoint a client can use. Also refuses a
 * retired host or directory listing page an older catalog may still hold when
 * its open-time cleanup could not run (busy or read-only database).
 */
function hasUsableRemote(row: Pick<McpServer, 'has_remote' | 'remote_url'>): boolean {
  return row.has_remote === 1 && usableRemoteUrl(row.remote_url) !== null;
}

/** Match getInstallCommand's package-first selection by default. */
function usesRemoteInstall(row: McpServer, preferRemote = false): boolean {
  return hasUsableRemote(row) && (preferRemote || !row.package_identifier || !isRunnableRegistryType(row.registry_type));
}

function catalogTransportForRow(row: McpServer): string | null {
  return row.transport_type ?? (!row.package_identifier && row.has_remote === 1
    ? declaredRemoteTransportForRow(row)
    : null);
}

const remoteTransportRegistered = new WeakSet<DatabaseSync>();

/**
 * Snapshots store the package transport. Read the selected remote's declared
 * type for remote-only rows, even when the catalog is read-only. Only parse
 * registry metadata for remote transport filters and eligible candidates.
 */
function transportFilterSql(db: DatabaseSync, transportType?: string): string {
  if (!transportType || transportType === 'any') return '';
  if (transportType !== 'streamable-http' && transportType !== 'sse') {
    return ' AND s.transport_type = @transportType';
  }
  if (!remoteTransportRegistered.has(db)) {
    db.function('declared_remote_transport', { deterministic: true }, (rawData, source, remoteUrl) =>
      typeof rawData === 'string' && typeof remoteUrl === 'string'
        ? declaredRemoteTransportForRow({
          raw_data: rawData,
          source: typeof source === 'string' ? source : '',
          remote_url: remoteUrl,
        })
        : null);
    remoteTransportRegistered.add(db);
  }
  return ` AND CASE
    WHEN s.transport_type IS NULL AND NULLIF(s.package_identifier, '') IS NULL AND s.has_remote = 1
      THEN declared_remote_transport(s.raw_data, s.source, s.remote_url)
    ELSE s.transport_type
  END = @transportType`;
}

/**
 * Alias dictionary: common abbreviations → full terms.
 * Applied before FTS5 search to expand short queries.
 */
const SEARCH_ALIASES: Record<string, string> = {
  // SCM / Code
  gh: 'github',
  gl: 'gitlab',
  bb: 'bitbucket',
  git: 'git github',
  // Databases
  pg: 'postgres postgresql',
  db: 'database',
  mysql: 'mysql database',
  mongo: 'mongodb',
  redis: 'redis cache',
  sql: 'sql database',
  // Cloud / Infra
  k8s: 'kubernetes',
  aws: 'amazon aws',
  gcp: 'google cloud',
  az: 'azure microsoft',
  cf: 'cloudflare',
  // Languages / Runtimes
  js: 'javascript nodejs',
  ts: 'typescript',
  py: 'python',
  rb: 'ruby',
  rs: 'rust',
  // Communication
  email: 'email smtp gmail',
  msg: 'message messaging',
  // AI / ML
  llm: 'language model ai',
  ml: 'machine learning',
  cv: 'computer vision',
  // Common tools
  fs: 'filesystem file',
  ci: 'continuous integration',
  cd: 'continuous deployment',
  s3: 'amazon s3 storage',
};

/**
 * Hosting prefix: the leading reverse-DNS segment of a server name. It is a
 * namespace saying *where the server's code is hosted* — `io.github.<owner>/`
 * marks a server published from a GitHub repository, `ai.smithery/` one hosted
 * on Smithery — and it is assigned by the Official registry, which owns the
 * reverse-DNS namespace. It is not the registry a server was found in
 * (`io.github.*` entries all come from Official), and it says nothing about
 * what the server does.
 *
 * The owner segment deliberately stays: `com.cloudflare/...` really is
 * Cloudflare's, and a query for an owner (`cyanheads`) has to keep working.
 * There is, after this change, no way to search *by* the hosting namespace:
 * `registrySource` is an official|glama enum matched against the
 * `sources` column and no value of it selects `io.github.*`.
 *
 * Why this matters, measured on the published snapshot of 2026-08-27 (89,840
 * rows — the same corpus the timings further down were taken on): 19.6% of it
 * (17,636 rows) is named `io.github.%`, so for the query "github" 94.0% of the
 * 19,129 FTS hits collected the full name-match boost — 98.0% of them purely
 * through that prefix. A boost that fires on almost every candidate is a
 * constant, and the ranking collapses onto whatever noise is left. Stripping
 * the prefix before the name test restores it to a signal.
 *
 * Single source of truth for both the SQL and the JS path. `field` is load
 * bearing, not documentation: slugs come out of `slugify()`, which collapses
 * every non-alphanumeric run to a dash, so a dotted prefix can never occur in
 * a slug and a dashed one can never occur in a name. Applying the dashed forms
 * to names would demote a legitimate server actually called `io-github-...`.
 */
const HOSTING_PREFIXES: readonly { prefix: string; field: 'name' | 'slug' }[] = [
  { prefix: 'io.github.', field: 'name' },
  { prefix: 'ai.smithery/', field: 'name' },
  { prefix: 'ai.smithery.', field: 'name' },
  { prefix: 'io-github-', field: 'slug' },
  { prefix: 'ai-smithery-', field: 'slug' },
];

// The prefixes are interpolated into SQL as LIKE literals, so a quote would
// break out of the string and `%`/`_` would silently widen the pattern. The
// list is a constant, so this can only ever fire during development.
for (const { prefix } of HOSTING_PREFIXES) {
  if (/['%_]/.test(prefix)) throw new Error(`unsafe hosting prefix: ${prefix}`);
}

/**
 * SQL expression yielding `column` with its hosting prefix removed. `substr` is
 * 1-indexed, so the first character past the prefix is at `length + 1` —
 * derived from the string rather than hand-counted, because a wrong offset
 * silently over- or under-trims every name in that namespace.
 *
 * Case handling is free here: SQLite `LIKE` is case-insensitive over ASCII.
 */
function hostingPrefixSql(column: string, field: 'name' | 'slug'): string {
  const whens = HOSTING_PREFIXES.filter((p) => p.field === field).map(
    (p) => `WHEN ${column} LIKE '${p.prefix}%' THEN substr(${column}, ${p.prefix.length + 1})`,
  );
  return `CASE ${whens.join(' ')} ELSE ${column} END`;
}

/**
 * JS counterpart of {@link hostingPrefixSql}, for the scoring in
 * `findServerByNameOrSlug`. Matches case-insensitively so the two paths agree
 * on `IO.GITHUB.Foo/Bar` — `String.startsWith` alone would no-op on it and the
 * agreement would rest on callers happening to lowercase first.
 */
function stripHostingPrefix(value: string, field: 'name' | 'slug'): string {
  const lower = value.toLowerCase();
  for (const p of HOSTING_PREFIXES) {
    if (p.field === field && lower.startsWith(p.prefix)) return value.slice(p.prefix.length);
  }
  return value;
}

/**
 * Find a server by name, slug, or fuzzy match.
 *
 * Lookup priority:
 * 1. Exact match (id, slug, name, suffix /query)
 * 2. Fuzzy substring match with smart ranking:
 *    - Exact word boundary match (e.g. /puppeteer) ranks highest
 *    - Closer to start of name ranks higher (puppeteer-xxx > xxx-puppeteer)
 *    - Higher popularity (use_count) breaks ties
 * 3. FTS5 fallback for best semantic match
 */
export function findServerByNameOrSlug(
  db: DatabaseSync,
  nameOrSlug: string,
): McpServer | undefined {
  // Reject empty/whitespace queries
  const query = nameOrSlug.trim();
  if (!query) return undefined;

  // 1. Exact match (id, slug, name, or name ending with /query)
  let row = db
    .prepare(
      `SELECT * FROM servers
       WHERE id = ?
          OR slug = ?
          OR name = ?
          OR name LIKE ?
       LIMIT 1`,
    )
    .get(query, query, query, `%/${query}`) as McpServer | undefined;

  if (row) return row;

  // 2. Fuzzy substring match with smart ranking
  //    Score: exact word boundary > prefix > early position > late position
  //    Within each tier, sort by popularity (use_count)
  const pattern = `%${query}%`;
  // Candidate selection has to use the same criterion as the scoring below,
  // otherwise fifty popular `io.github.*` rows matching on nothing but their
  // hosting prefix fill the window and push out the row we are looking for.
  // Rows whose stripped name/slug matches therefore sort first; rows matching
  // only through the prefix stay eligible (so a literal `io.github.foo` lookup
  // still resolves) but can never take a slot from a real match. With that
  // ordering the 50-row window is only ever consumed by genuine matches, so it
  // stays at 50 rather than being widened.
  const strippedMatch =
    `${hostingPrefixSql('name', 'name')} LIKE @pattern` +
    ` OR ${hostingPrefixSql('slug', 'slug')} LIKE @pattern`;
  const rows = db
    .prepare(
      `SELECT * FROM servers
       WHERE name LIKE @pattern COLLATE NOCASE
          OR slug LIKE @pattern COLLATE NOCASE
       ORDER BY CASE WHEN ${strippedMatch} THEN 0 ELSE 1 END,
                use_count DESC
       LIMIT 50`,
    )
    .all({ pattern }) as unknown as McpServer[];

  if (rows.length > 0) {
    const qLower = query.toLowerCase();

    // Score each match — lower is better
    const scored = rows.map((r) => {
      // Scored on the hosting-prefix-stripped forms for the same reason the FTS
      // boost is: `io-github-` in a slug is provenance, not a match on "github".
      const nameLower = stripHostingPrefix(r.name || '', 'name').toLowerCase();
      const slugLower = stripHostingPrefix(r.slug || '', 'slug').toLowerCase();

      // Check both name and slug, take best score
      let score = 1000;

      for (const field of [nameLower, slugLower]) {
        if (!field) continue;
        const pos = field.indexOf(qLower);
        if (pos === -1) continue;

        // Extract the last segment after / for name matching
        const lastSegment = field.includes('/') ? field.split('/').pop()! : field;
        const segPos = lastSegment.indexOf(qLower);

        if (lastSegment === qLower) {
          // Exact match on last segment: /puppeteer → best
          score = Math.min(score, 0);
        } else if (segPos === 0) {
          // Prefix of last segment: puppeteer-xxx → very good
          score = Math.min(score, 10);
        } else if (field.charAt(pos - 1) === '-' || field.charAt(pos - 1) === '_' || field.charAt(pos - 1) === '/') {
          // Word boundary match: xxx-puppeteer or xxx/puppeteer → good
          score = Math.min(score, 20 + pos);
        } else {
          // Substring match: xxxpuppeteerxxx → ok, rank by position
          score = Math.min(score, 50 + pos);
        }
      }

      return { server: r, score };
    });

    // Sort by score (lower = better), then use_count (higher = better), then shorter name (simpler = better)
    scored.sort((a, b) =>
      a.score - b.score
      || (b.server.use_count || 0) - (a.server.use_count || 0)
      || (a.server.name || '').length - (b.server.name || '').length
    );

    return scored[0].server;
  }

  // 3. FTS5 fallback — best single match
  const sanitized = formatFtsQuery(queryWords(query));
  if (sanitized) {
    row = db
      .prepare(
        `SELECT s.* FROM servers_fts fts
         JOIN servers s ON s.rowid = fts.rowid
         WHERE servers_fts MATCH @q
         ORDER BY rank
         LIMIT 1`,
      )
      .get({ q: sanitized }) as McpServer | undefined;

    if (row) return row;
  }

  return undefined;
}

/** Name tokens that say nothing about what a server does. */
const GENERIC_NAME_TOKENS = new Set(['mcp', 'server', 'servers', 'model', 'context', 'protocol']);

/** Lower-case alphanumeric runs: the tokenizer for both names and terms. */
function nameTokens(text: string): string[] {
  // One-character parts ("e-commerce" → `e`) are dropped on both sides: as a
  // query part, any token containing the letter would count as a match; as a
  // name token, it would dilute the focus of the server named for the term.
  return text.split(/[^\p{L}\p{N}\p{M}]+/u).filter((t) => t.length > 1);
}

/**
 * How much of a server's own name the query covers, in (0, 1]. `matchName` is
 * the lower-cased, hosting-prefix-stripped name; `termsJson` a JSON array of
 * query terms already split by `nameTokens`. Counts the leaf (after the last `/`) tokens that
 * contain a term — substring, like the LIKE boost — over all non-generic leaf
 * tokens. Without that, every name containing the term ties on the +5.0 boost
 * and BM25 length normalization lets short keyword-stuffed entries
 * (`postgres-grafana-stack-generator`) bury the real server.
 *
 * A term found only outside the leaf (`com.supabase/mcp` for "supabase": the
 * vendor's own server), or a leaf that is all generic tokens, counts as full
 * focus.
 */
function nameFocus(matchName: string, termsJson: string): number {
  const terms = JSON.parse(termsJson) as string[];
  const leaf = matchName.slice(matchName.lastIndexOf('/') + 1);
  const tokens = nameTokens(leaf).filter((t) => !GENERIC_NAME_TOKENS.has(t));
  const matched = tokens.filter((t) => terms.some((term) => t.includes(term))).length;
  return matched > 0 ? matched / tokens.length : 1;
}

/** Connections that already have `name_focus` registered. */
const focusRegistered = new WeakSet<DatabaseSync>();

function registerNameFocus(db: DatabaseSync): void {
  if (focusRegistered.has(db)) return;
  db.function('name_focus', { deterministic: true }, (name, terms) =>
    nameFocus(String(name ?? ''), String(terms)));
  focusRegistered.add(db);
}

/**
 * Expand a query using the alias dictionary.
 * Returns both the expanded query and whether aliases were used (for OR logic).
 * E.g., "gh issues" → { query: "github issues", hasAlias: true }
 */
function expandAliases(query: string): { query: string; hasAlias: boolean } {
  const words = query.toLowerCase().trim().split(/\s+/);
  let hasAlias = false;
  const expanded = words.map((w) => {
    if (SEARCH_ALIASES[w]) {
      hasAlias = true;
      return SEARCH_ALIASES[w];
    }
    return w;
  });
  return { query: expanded.join(' '), hasAlias };
}

const HAN_RUN = /(?:\p{Script=Han}\p{M}*)+/gu;
const QUERY_WORD = /[\p{L}\p{N}\p{M}_-]+/gu;
const mixedMatchRegistered = new WeakSet<DatabaseSync>();

/** A Latin term can match inside a mixed-script phrase or via FTS. */
function mixedPhraseFilterSql(
  db: DatabaseSync,
  query: string,
  ftsTerms: string[],
  hasAlias: boolean,
  params: Record<string, SqlParam>,
): string {
  const phraseMatches = new Map<string, string[]>();
  const phrasePredicates: string[] = [];
  const tokens = [...query.matchAll(QUERY_WORD)];
  const candidates = new Set(tokens.map(([word]) => word));
  // Only bridge whitespace at a script boundary. Punctuation still separates terms.
  for (let i = 1; i < tokens.length; i++) {
    const previous = tokens[i - 1];
    const current = tokens[i];
    const [left] = previous;
    const [right] = current;
    if (/^\s+$/u.test(query.slice(previous.index + left.length, current.index)) &&
      /\p{Script=Han}\p{M}*$/u.test(left) !== /^\p{Script=Han}/u.test(right)) {
      candidates.add(left + right);
    }
  }
  for (const word of candidates) {
    const separated = word.replace(HAN_RUN, ' ');
    if (word === separated) continue;
    const terms = queryWords(separated);
    if (!terms.length) continue;
    const key = `phrase${phrasePredicates.length}`;
    params[key] = word;
    const predicate = `contains_mixed_phrase(@${key}, s.name, s.description, s.keywords)`;
    phrasePredicates.push(predicate);
    for (const term of new Set(terms)) {
      const matches = phraseMatches.get(term) ?? [];
      matches.push(predicate);
      phraseMatches.set(term, matches);
    }
  }
  if (!phraseMatches.size) return '';

  if (!mixedMatchRegistered.has(db)) {
    db.function('contains_mixed_phrase', { deterministic: true }, (phrase, name, description, keywords) =>
      [name, description, keywords].some((field) =>
        typeof field === 'string' && field.toLowerCase().includes(String(phrase))) ? 1 : 0);
    mixedMatchRegistered.add(db);
  }
  const distinctTerms = [...new Set(ftsTerms)];
  if (hasAlias || distinctTerms.length === 1) return phrasePredicates.join(' OR ');

  return distinctTerms.map((term, i) => {
    const key = `word${i}`;
    params[key] = formatFtsQuery([term]);
    const ftsMatch = `s.rowid IN (SELECT rowid FROM servers_fts WHERE servers_fts MATCH @${key})`;
    return `(${[...(phraseMatches.get(term) ?? []), ftsMatch].join(' OR ')})`;
  }).join(' AND ');
}

interface SearchFilters {
  transportType?: string;
  registryType?: string;
  registrySource?: string;
}

function searchFilterSql(db: DatabaseSync, params: Record<string, SqlParam>, filters?: SearchFilters): string {
  let sql = transportFilterSql(db, filters?.transportType);
  if (sql && filters?.transportType) params.transportType = filters.transportType;

  if (filters?.registryType && filters.registryType !== 'any') {
    sql += ' AND s.registry_type = @registryType';
    params.registryType = filters.registryType;
  }
  if (filters?.registrySource && filters.registrySource !== 'any') {
    sql += ' AND s.sources LIKE @registrySource';
    params.registrySource = `%${filters.registrySource}%`;
  }
  return sql;
}

/**
 * Search for MCP servers using FTS5 and substring matching for Han phrases.
 * Searches across name, description, and keywords with multi-factor ranking.
 * Remote-first clients can request install estimates for the hosted endpoint.
 */
export function searchServers(
  db: DatabaseSync,
  query: string,
  limit: number = 10,
  filters?: SearchFilters,
  { preferRemote = false }: { preferRemote?: boolean } = {},
): SearchResult[] {
  if (!query.trim()) return getPopularServers(db, limit, filters, preferRemote);

  const { query: expandedQuery, hasAlias } = expandAliases(query);
  // unicode61 indexes unspaced Han text as a single token. Match Han runs
  // literally within each searchable column so existing snapshots work as-is.
  const hanTerms = [...new Set(expandedQuery.match(HAN_RUN))];
  const ftsTerms = queryWords(expandedQuery.replace(HAN_RUN, ' '));
  if (!ftsTerms.length && !hanTerms.length) return [];

  const nameMatchTerms = [...ftsTerms, ...hanTerms].filter((word) => word.length > 1);
  const params: Record<string, SqlParam> = { limit };
  const hanFilterSql = hanTerms.map((term, i) => {
    const key = `han${i}`;
    params[key] = term;
    return ` AND (instr(s.name, @${key}) > 0 OR instr(s.description, @${key}) > 0
      OR instr(s.keywords, @${key}) > 0)`;
  }).join('');

  let sourceSql = 'FROM servers s WHERE 1';
  let ftsRelevanceSql = '0';
  let textHitsCte = '';
  if (ftsTerms.length) {
    params.query = formatFtsQuery(ftsTerms, hasAlias);
    const fallback = hanTerms.length ? mixedPhraseFilterSql(db, expandedQuery, ftsTerms, hasAlias, params) : '';
    if (fallback) {
      textHitsCte = `text_hits AS MATERIALIZED (
        SELECT rowid, rank AS relevance FROM servers_fts WHERE servers_fts MATCH @query
      ),`;
      sourceSql = `FROM servers s LEFT JOIN text_hits t ON t.rowid = s.rowid
        WHERE (t.rowid IS NOT NULL OR (${fallback}))`;
      ftsRelevanceSql = 'COALESCE(-t.relevance, 0)';
    } else {
      sourceSql = `FROM servers_fts fts JOIN servers s ON s.rowid = fts.rowid
        WHERE servers_fts MATCH @query`;
      ftsRelevanceSql = '(rank * -1)';
    }
  }

  // Bind name-match parameters
  nameMatchTerms.forEach((term, i) => {
    params[`nm${i}`] = `%${term.toLowerCase()}%`;
  });

  // Filters narrow the candidate set, so they belong inside the CTE — every row
  // they drop is a row we neither strip nor score.
  const filterSql = searchFilterSql(db, params, filters);

  // The boost tests the name with its hosting prefix cut off — see
  // HOSTING_PREFIXES for why the leading namespace is not a capability.
  // The CTE gives that value a single *name*, so the expression is written
  // once here instead of once per term. It is not computed once per row: the
  // CTE is deliberately left inlinable, so the planner re-derives match_name
  // at each reference. That is the cheaper of the two plans for realistic term
  // counts — the measurements behind that choice are on the query below.
  const nameMatchClauses = nameMatchTerms.map((_, i) =>
    `CASE WHEN h.match_name LIKE @nm${i} THEN 5.0 ELSE 0 END`
  ).join(' + ');

  // The boost is scaled by how much of the name the query covers (nameFocus).
  // A CASE keeps the UDF off every row the LIKEs did not match — for a broad
  // query most hits — so it only runs where it can change the score.
  let nameScoreSql = '0';
  if (nameMatchTerms.length) {
    registerNameFocus(db);
    // Split terms like the leaf so "brave-search" matches `brave`, `search`.
    params.focusTerms = JSON.stringify(nameMatchTerms.flatMap((t) => nameTokens(t.toLowerCase())));
    nameScoreSql = `(SELECT CASE WHEN b > 0
        THEN b * (0.4 + 0.6 * name_focus(h.match_name, @focusTerms)) ELSE 0 END
      FROM (SELECT ${nameMatchClauses} AS b))`;
  }

  // A query whose every word is a single character leaves no terms to boost by,
  // and then nothing downstream reads match_name. Don't strip and lower-case a
  // name for all 19k hits of a broad query so that the outer SELECT can ignore
  // it — the column is only projected when a term will actually test it.
  const matchNameSql = nameMatchTerms.length
    ? `,\n             LOWER(${hostingPrefixSql('s.name', 'name')}) AS match_name`
    : '';

  // Multi-factor ranking:
  // - Name match boost (huge): does the query term appear in server NAME?
  //   Scaled by name focus, so a name *about* the term beats one that lists it.
  // - FTS5 rank for text relevance
  // - log(use_count + 1) for popularity
  // - Official registry boost
  //
  // `NOT MATERIALIZED` is a measurement, not a style choice. Timings on the
  // production snapshot (89,840 rows, node:sqlite, min of 9 runs), by number of
  // name-match terms — 1 and 2 terms are the alias-expanded shapes of the two
  // most common real queries:
  //
  //   query           | terms | MATERIALIZED | NOT MATERIALIZED | no hint
  //   ----------------+-------+--------------+------------------+--------
  //   github          |     1 |        56 ms |            39 ms |   40 ms
  //   git             |     2 |        62 ms |            48 ms |   49 ms
  //   pg fs           |     4 |        29 ms |            27 ms |   25 ms
  //   pg fs js ml     |     8 |        40 ms |            46 ms |   46 ms
  //
  // Read each row across, never down: the rows are different queries matching
  // different numbers of FTS hits, so the four-term row being faster than the
  // one-term row says nothing about term count — "github" alone matches 19,129
  // rows. What the table does show is that the winner flips somewhere between
  // the four- and eight-term query.
  //
  // The mechanism behind that flip: materializing forces the strip over every
  // FTS hit when the outer query keeps 10, a fixed cost paid once; inlining
  // re-derives match_name at each term reference, a cost that grows with the
  // term count. The dominant query is one word, so inlining wins where it
  // matters. No hint measures the
  // same — SQLite flattens a singly-referenced CTE by default — but the hint is
  // written out to state the intent: both forms are advisory, so this records
  // which plan was measured rather than guaranteeing the planner picks it.
  // Results are byte-identical across all three variants.
  const sql = `
    WITH ${textHitsCte} hits AS NOT MATERIALIZED (
      SELECT s.rowid AS server_rowid,
             ${ftsRelevanceSql} AS fts_relevance${matchNameSql}
      ${sourceSql}${hanFilterSql}${filterSql}
    )
    SELECT s.*,
           h.fts_relevance,
           (
             ${nameScoreSql} +
             h.fts_relevance * 0.3 +
             (CASE WHEN s.use_count > 0 THEN log(s.use_count + 1) ELSE 0 END) * 0.2 +
             (CASE WHEN s.sources LIKE '%official%' THEN 3.0
              WHEN s.verified = 1 THEN 1.5
              ELSE 0 END) * 0.15
           ) as combined_score
    FROM hits h
    JOIN servers s ON s.rowid = h.server_rowid
    ORDER BY combined_score DESC LIMIT @limit
  `;

  const rows = db.prepare(sql).all(params) as unknown as (McpServer & {
    fts_relevance: number;
    combined_score: number;
  })[];

  return rows.map((row, idx) => formatSearchResult(row, idx, preferRemote));
}

/**
 * Browse servers for an empty query / onboarding: Official first, then the
 * (currently empty) verified/use_count signals, then most recently updated.
 * Prioritizes: official > verified > high use_count > recent.
 */
function getPopularServers(
  db: DatabaseSync,
  limit: number,
  filters: SearchFilters | undefined,
  preferRemote: boolean,
): SearchResult[] {
  const params: Record<string, SqlParam> = { limit };
  const filterSql = searchFilterSql(db, params, filters);

  // Official first, then verified, then by popularity
  const sql = `SELECT s.* FROM servers s WHERE status = 'active'${filterSql} ORDER BY
    CASE WHEN sources LIKE '%official%' THEN 0 ELSE 1 END,
    CASE WHEN verified = 1 THEN 0 ELSE 1 END,
    use_count DESC,
    updated_at DESC NULLS LAST
    LIMIT @limit`;

  const rows = db.prepare(sql).all(params) as unknown as McpServer[];

  return rows.map((row, idx) => formatSearchResult(row, idx, preferRemote));
}

/**
 * Format a database row into a SearchResult.
 */
function formatSearchResult(row: McpServer, idx: number, preferRemote: boolean): SearchResult {
  let sources: string[] = [];
  try {
    sources = JSON.parse(row.sources || '[]');
  } catch {
    sources = [];
  }

  const alternative = selectBundleAlternative(row);
  const installPackage = alternative?.installPackage;
  const warningFlags = getWarningFlags(row, sources, installPackage);
  const confidenceBreakdown = getConfidenceBreakdown(row, sources, warningFlags);
  const confidenceScore = confidenceBreakdown.score;
  const toolsExposed = extractTools(row);
  const envVars = alternative?.environmentVariables ?? parsePackageEnvVars(row.env_vars);
  const remote = usesRemoteInstall(row, preferRemote) ? remoteHeadersForRow(row) : null;
  const remotePlan = remote ? planRemoteHeaders(remote.headers, remote.known) : null;
  const trustSignals = getTrustSignals(row, sources, envVars);
  if (remotePlan) {
    trustSignals.requiresSecrets = remotePlan.requiresUserSecrets;
    trustSignals.possibleUnlabeledSecrets = remotePlan.possibleUnlabeledSecrets.length > 0;
  }
  const freshnessDays = getFreshnessDays(row);

  return {
    name: row.name,
    title: officialTitle(row),
    description: row.description,
    version: row.version,
    registryType: row.registry_type,
    packageIdentifier: row.package_identifier,
    ...(installPackage ? { installPackage } : {}),
    transportType: catalogTransportForRow(row),
    repositoryUrl: row.repository_url,
    ...(row.listing_url ? { listingUrl: row.listing_url } : {}),
    hasRemote: hasUsableRemote(row),
    rank: idx + 1,
    sources,
    useCount: row.use_count || 0,
    verified: row.verified === 1,
    iconUrl: row.icon_url,
    updatedAt: row.updated_at,
    publishedAt: row.published_at,
    sourceCount: sources.length,
    confidenceScore,
    confidenceBreakdown,
    recommendationReason: getRecommendationReason(row, sources),
    warningFlags,
    trustSignals,
    freshnessDays,
    freshnessLabel: getFreshnessLabel(freshnessDays),
    installComplexity: remotePlan ? getRemoteInstallComplexity(remotePlan.requiredSecretCount)
      : getLocalInstallComplexity(row, envVars, toolsExposed, installPackage),
    secretCount: remotePlan ? remotePlan.requiredSecretCount : envVars.filter((v) => v.isSecret).length,
    capabilityCount: toolsExposed.length,
  };
}

/**
 * Get detailed information about a specific server by name or slug.
 */
export function getServerDetails(
  db: DatabaseSync,
  nameOrSlug: string,
): ServerDetail | null {
  const row = findServerByNameOrSlug(db, nameOrSlug);

  if (!row) return null;

  const alternative = selectBundleAlternative(row);
  const installPackage = alternative?.installPackage;
  const envVars = alternative?.environmentVariables ?? parsePackageEnvVars(row.env_vars);

  let categories: string[] = [];
  try {
    categories = JSON.parse(row.categories || '[]');
  } catch {
    categories = [];
  }
  if (categories.length === 0) {
    categories = categorizeServer(row.name, row.description);
  }

  let sources: string[] = [];
  try {
    sources = JSON.parse(row.sources || '[]');
  } catch {
    sources = [];
  }

  const warningFlags = getWarningFlags(row, sources, installPackage);
  const confidenceBreakdown = getConfidenceBreakdown(row, sources, warningFlags);
  const confidenceScore = confidenceBreakdown.score;
  const toolsExposed = extractTools(row);
  const hasRemote = hasUsableRemote(row);
  const remote = hasRemote ? remoteHeadersForRow(row) : { headers: [], known: false };
  const remoteAuthentication = hasRemote ? declaredRemoteAuthenticationForRow(row) : undefined;
  const remotePlan = usesRemoteInstall(row) ? planRemoteHeaders(remote.headers, remote.known) : null;
  const trustSignals = getTrustSignals(row, sources, envVars);
  if (remotePlan) {
    trustSignals.requiresSecrets = remotePlan.requiresUserSecrets;
    trustSignals.possibleUnlabeledSecrets = remotePlan.possibleUnlabeledSecrets.length > 0;
  }
  const freshnessDays = getFreshnessDays(row);
  const secretCount = remotePlan ? remotePlan.requiredSecretCount : envVars.filter((input) => input.isSecret).length;

  return {
    name: row.name,
    title: officialTitle(row),
    description: row.description,
    version: row.version,
    registryType: row.registry_type,
    packageIdentifier: row.package_identifier,
    ...(installPackage ? { installPackage } : {}),
    transportType: catalogTransportForRow(row),
    repositoryUrl: row.repository_url,
    repositorySource: row.repository_source,
    publishedAt: row.published_at,
    updatedAt: row.updated_at,
    status: row.status,
    hasRemote,
    remoteUrl: hasRemote ? row.remote_url : null,
    remoteTransportType: hasRemote ? declaredRemoteTransportForRow(row) : null,
    listingUrl: row.listing_url ?? null,
    categories,
    environmentVariables: envVars,
    remoteHeaders: remote.headers,
    ...(hasRemote ? { remoteHeadersKnown: remote.known } : {}),
    ...(remoteAuthentication ? { remoteAuthentication } : {}),
    sources,
    useCount: row.use_count || 0,
    verified: row.verified === 1,
    iconUrl: row.icon_url,
    sourceCount: sources.length,
    confidenceScore,
    confidenceBreakdown,
    recommendationReason: getRecommendationReason(row, sources),
    warningFlags,
    trustSignals,
    freshnessDays,
    freshnessLabel: getFreshnessLabel(freshnessDays),
    installComplexity: remotePlan ? getRemoteInstallComplexity(remotePlan.requiredSecretCount)
      : getLocalInstallComplexity(row, envVars, toolsExposed, installPackage),
    secretCount,
    capabilityCount: toolsExposed.length,
    toolsExposed,
  };
}

/** Retain Unicode words and the connectors used in names such as brave-search. */
function queryWords(query: string): string[] {
  return (query.match(QUERY_WORD) ?? [])
    .filter((word) => /[\p{L}\p{N}]/u.test(word));
}

/** Quote the words from queryWords so FTS5 reads them as text. */
function formatFtsQuery(words: string[], useOr = false): string {
  return words.map((word) => `"${word}"`).join(useOr ? ' OR ' : ' ');
}

function getRecommendationReason(row: McpServer, sources: string[]): string {
  if (sources.includes('official')) {
    return 'official registry presence and metadata completeness';
  }
  if ((row.use_count || 0) > 0) {
    return 'community usage and text relevance';
  }
  return 'text relevance and available metadata';
}

function getWarningFlags(row: McpServer, sources: string[], installPackage?: InstallPackage): string[] {
  const warnings: string[] = [];

  if (sources.length <= 1) warnings.push('single-source-only');
  if (!row.updated_at) warnings.push('missing-update-date');
  if (!row.repository_url) warnings.push('missing-repository-url');
  if (!installPackage && !hasUsableRemote(row)) {
    if (!row.package_identifier) warnings.push('install-method-unclear');
    if (row.registry_type === 'mcpb') warnings.push('bundle-import-required');
  }
  if (row.status && row.status !== 'active') warnings.push(`status:${row.status}`);

  // Build-time enrichment flags (null = never probed, 1 = flagged, 0 = clean;
  // archived_repo 2 = GitHub 404, i.e. private or deleted).
  if (row.deprecated_npm === 1) warnings.push('deprecated-npm');
  if (row.archived_repo === 1) warnings.push('archived-repo');
  if (row.archived_repo === 2) warnings.push('repo-unavailable');

  if (row.updated_at) {
    const updatedTime = Date.parse(row.updated_at);
    if (!Number.isNaN(updatedTime)) {
      const ageDays = (Date.now() - updatedTime) / (1000 * 60 * 60 * 24);
      if (ageDays > 540) warnings.push('stale-over-18-months');
      else if (ageDays > 365) warnings.push('stale-over-12-months');
    }
  }

  return warnings;
}

function getConfidenceBreakdown(
  row: McpServer,
  sources: string[],
  warningFlags: string[],
): ConfidenceBreakdown {
  const base = 0.4;
  const official = sources.includes('official') ? 0.2 : 0;
  // Deprecated component: no verified-publisher source since 2.0.0.
  const verified = 0;
  const useCount = row.use_count || 0;
  const popularity = useCount >= 100 ? 0.15 : useCount > 0 ? 0.1 : 0;
  const multiSource = sources.length > 1 ? 0.05 : 0;

  let penalties = 0;
  if (warningFlags.includes('stale-over-18-months')) penalties -= 0.15;
  if (warningFlags.includes('deprecated-npm')) penalties -= 0.2;
  if (warningFlags.includes('archived-repo')) penalties -= 0.1;
  if (warningFlags.includes('repo-unavailable')) penalties -= 0.05;
  if (warningFlags.includes('install-method-unclear')) penalties -= 0.1;
  if (warningFlags.includes('missing-repository-url')) penalties -= 0.05;

  const raw = base + official + verified + popularity + multiSource + penalties;
  const score = Math.max(0, Math.min(1, Number(raw.toFixed(2))));

  const drivers: string[] = [];
  if (official) drivers.push('+official');
  if (popularity >= 0.15) drivers.push('+popularity:100+uses');
  else if (popularity > 0) drivers.push('+popularity:any-use');
  if (multiSource) drivers.push('+multi-source');
  if (warningFlags.includes('deprecated-npm')) drivers.push('-deprecated-npm');
  if (warningFlags.includes('archived-repo')) drivers.push('-archived-repo');
  if (warningFlags.includes('repo-unavailable')) drivers.push('-repo-unavailable');
  if (warningFlags.includes('stale-over-18-months')) drivers.push('-stale>18mo');
  if (warningFlags.includes('install-method-unclear')) drivers.push('-install-unclear');
  if (warningFlags.includes('missing-repository-url')) drivers.push('-no-repo-url');

  return {
    score,
    components: {
      base,
      official,
      verified,
      popularity,
      multiSource,
      penalties: Number(penalties.toFixed(2)),
    },
    drivers,
  };
}

function getTrustSignals(
  row: McpServer,
  sources: string[],
  envVars: Array<{ name?: string; isSecret?: boolean }> = [],
): TrustSignals {
  const freshnessDays = getFreshnessDays(row);
  return {
    hasOfficialSource: sources.includes('official'),
    isVerified: false,
    hasRepository: Boolean(row.repository_url) && row.archived_repo !== 2,
    hasRemote: hasUsableRemote(row),
    multiSource: sources.length > 1,
    hasRecentUpdate: freshnessDays !== null && freshnessDays <= 180,
    requiresSecrets: envVars.some((envVar) => envVar.isSecret),
    possibleUnlabeledSecrets: envVars.some(
      (envVar) => !envVar.isSecret && looksLikeCredentialName(envVar.name ?? ''),
    ),
  };
}

function getFreshnessDays(row: McpServer): number | null {
  const candidate = row.updated_at || row.published_at;
  if (!candidate) return null;
  const time = Date.parse(candidate);
  if (Number.isNaN(time)) return null;
  return Math.max(0, Math.floor((Date.now() - time) / (1000 * 60 * 60 * 24)));
}

function getFreshnessLabel(freshnessDays: number | null): string {
  if (freshnessDays === null) return 'unknown';
  if (freshnessDays <= 30) return 'recent';
  if (freshnessDays <= 180) return 'active';
  if (freshnessDays <= 365) return 'aging';
  return 'stale';
}

export function getRemoteInstallComplexity(requiredSecretCount: number | null): SearchResult['installComplexity'] {
  if (requiredSecretCount === 0) return 'low';
  return requiredSecretCount === 1 ? 'medium' : 'high';
}

function getLocalInstallComplexity(
  row: McpServer,
  envVars: Array<{ isSecret?: boolean }> = [],
  toolsExposed: ToolSummary[] = [],
  installPackage?: InstallPackage,
): 'low' | 'medium' | 'high' {
  const secretCount = envVars.filter((envVar) => envVar.isSecret).length;
  if (secretCount >= 2) return 'high';
  if (!installPackage && !row.package_identifier) return 'high';
  const registryType = installPackage?.registryType ?? row.registry_type;
  if (registryType === 'oci' || registryType === 'mcpb') return 'medium';
  if (toolsExposed.length > 15 || secretCount === 1) return 'medium';
  return 'low';
}
