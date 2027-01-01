/*====================================================
 * ts/search.worker.ts (emits site/search.worker.js)
 *
 * Classic Web Worker for client-side poetry search.
 * Downloads meta.json and poems.sqlite.gz, decompresses
 * when needed, and executes SQLite FTS5 + direct poet
 * lookups off the main thread via sql.js (WASM).
 *
 * Cross-file invariants:
 * - Must run as a classic worker (importScripts fails
 *   in ES module workers).
 * - Output must stay in site/: resolves ./vendor/*,
 *   ./meta.json, and ./poems.sqlite.gz relative to this
 *   script URL.
 * - MARK_START/MARK_END (\u0001, \u0002) must match
 *   MARK_CHARS in scripts/build_db.py and highlightHtml
 *   in ts/app.ts.
 * - SEARCH_COLUMNS order must match poems_fts indices
 *   in scripts/build_db.py: 0=poet, 1=title, 2=text.
 * - Vendored sql-wasm.wasm must include ENABLE_FTS5.
 *
 * Message protocol: defined in ts/types.d.ts.
 *====================================================*/

//====================================================
// Setup, imports, and cross-file constants
//====================================================

importScripts("./vendor/sql-wasm.js");

const MARK_START = "\u0001";
const MARK_END = "\u0002";

const SEARCH_COLUMNS: readonly SearchColumn[] = ["poet", "title", "text"];
const DEFAULT_LIMIT = 50;

let db: SqlJsDatabase | null = null;

function send(msg: WorkerOutMessage): void {
  postMessage(msg);
}

//====================================================
// SQL, validation, and value helpers
//====================================================

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function assertMetaJson(raw: unknown): MetaJson {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("meta.json did not parse to an object.");
  }
  const m = raw as Record<string, unknown>;
  if (
    typeof m.hash !== "string" ||
    !m.hash ||
    typeof m.poems !== "number" ||
    !Number.isFinite(m.poems) ||
    typeof m.poets !== "number" ||
    !Number.isFinite(m.poets) ||
    typeof m.bytes_raw !== "number" ||
    !Number.isFinite(m.bytes_raw) ||
    typeof m.bytes_gz !== "number" ||
    !Number.isFinite(m.bytes_gz)
  ) {
    throw new Error("meta.json is missing required fields or has invalid types.");
  }
  return {
    hash: m.hash,
    poems: m.poems,
    poets: m.poets,
    bytes_raw: m.bytes_raw,
    bytes_gz: m.bytes_gz,
  };
}

function queryAll<T = Record<string, unknown>>(
  sql: string,
  params: SqlBindParam[] = []
): T[] {
  if (!db) {
    throw new Error("Database is not loaded yet.");
  }
  const stmt = db.prepare(sql);
  try {
    stmt.bind(params);
    const rows: T[] = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject() as T);
    }
    return rows;
  } finally {
    // Prepared statements live on the WASM heap and are not garbage-collected.
    stmt.free();
  }
}

function queryTotal(sql: string, params: SqlBindParam[]): number {
  const rows = queryAll(sql, params);
  const row = rows[0];
  if (!row || typeof row.total !== "number") {
    throw new Error("Count query returned an invalid result.");
  }
  return row.total;
}

// Used only for pure-exclusion queries, where SQLite's FTS5 snippet() is unavailable.
function makeExcerpt(text: string, maxLen = 220): string {
  if (text.length <= maxLen) {
    return text;
  }
  const slice = text.slice(0, maxLen);
  const lastBreak = Math.max(
    slice.lastIndexOf(" "),
    slice.lastIndexOf("\n"),
    slice.lastIndexOf("\t")
  );
  const cut = lastBreak > maxLen * 0.5 ? slice.slice(0, lastBreak) : slice;
  return cut.trimEnd() + "...";
}

function clampNonNegInt({
  val,
  fallback = 0,
}: {
  val?: number;
  fallback?: number;
}): number {
  if (val === undefined) {
    return fallback;
  }
  // Clamping avoids negative SQLite LIMIT values, which SQLite treats as unlimited.
  return Number.isFinite(val) ? Math.max(0, Math.floor(val)) : fallback;
}

function clampNan(val: number): number {
  return val || 0;
}

//====================================================
// Query tokenizer
//====================================================

type QueryToken =
  | { kind: "paren"; val: "(" | ")" }
  | { kind: "op"; val: "AND" | "OR" | "NOT" }
  | { kind: "term"; expr: string };

function tokenLabel(tok: QueryToken): string {
  return tok.kind === "term" ? tok.expr : tok.val;
}

function isIgnoredSeparator(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ",";
}

function isSeparator(ch: string): boolean {
  return isIgnoredSeparator(ch) || ch === "(" || ch === ")" || ch === "|";
}

// Double-quoting every term keeps hyphens (e.g. self-reproach) and lowercase
// and/or/not from being parsed as FTS5 syntax.
function ftsQuote(text: string, isPrefix = false): string {
  return `"${text.replaceAll('"', '""')}"${isPrefix ? "*" : ""}`;
}

function quoteFtsWord(word: string): string {
  if (/^\*+$/.test(word)) {
    throw new Error('Wildcard "*" must follow a word (e.g. death*).');
  }
  const isPrefix = word.endsWith("*");
  const core = isPrefix ? word.slice(0, -1) : word;
  if (!core || core.endsWith("*")) {
    throw new Error(`Invalid wildcard term "${word}".`);
  }
  return ftsQuote(core, isPrefix);
}

function tokenizeQuery(raw: string): QueryToken[] {
  const tokens: QueryToken[] = [];
  let i = 0;

  while (i < raw.length) {
    const ch = raw.charAt(i);

    if (isIgnoredSeparator(ch)) {
      i++;
      continue;
    }

    if (ch === "(" || ch === ")") {
      tokens.push({ kind: "paren", val: ch });
      i++;
      continue;
    }

    if (ch === "|") {
      tokens.push({ kind: "op", val: "OR" });
      i++;
      continue;
    }

    if (
      ch === "-" &&
      i + 1 < raw.length &&
      (raw.charAt(i + 1) === "(" || !isSeparator(raw.charAt(i + 1)))
    ) {
      if (raw.charAt(i + 1) === "-") {
        throw new Error('Double hyphen "--" is not valid negation.');
      }
      tokens.push({ kind: "op", val: "NOT" });
      i++;
      continue;
    }

    let col: SearchColumn | null = null;
    for (const name of SEARCH_COLUMNS) {
      const prefix = name + ":";
      if (raw.slice(i, i + prefix.length).toLowerCase() === prefix) {
        col = name;
        i += prefix.length;
        break;
      }
    }

    if (col !== null) {
      if (i >= raw.length || isSeparator(raw.charAt(i))) {
        throw new Error(`Missing search term after ${col}:`);
      }
      if (raw.charAt(i) === "-") {
        throw new Error(`Put "-" before ${col}: (e.g. -${col}:Name).`);
      }
    }

    let expr: string;
    if (raw.charAt(i) === '"') {
      const closeIndex = raw.indexOf('"', i + 1);
      if (closeIndex === -1) {
        throw new Error("Unclosed double quote in search query.");
      }
      const inner = raw.slice(i + 1, closeIndex);
      i = closeIndex + 1;

      const isPrefix = i < raw.length && raw.charAt(i) === "*";
      if (isPrefix) {
        i++;
      }

      if (inner === "") {
        if (col !== null) {
          throw new Error(`Missing search term after ${col}:`);
        }
        if (isPrefix) {
          throw new Error('Wildcard "*" must follow a word or phrase.');
        }
        continue;
      }
      expr = ftsQuote(inner, isPrefix);
    } else {
      const start = i;
      // Stop on '"' so unspaced inputs like foo"bar" split cleanly into two terms
      // without adding '"' to isSeparator (which would reject poet:"Name").
      while (i < raw.length && !isSeparator(raw.charAt(i)) && raw.charAt(i) !== '"') {
        i++;
      }
      const word = raw.slice(start, i);

      // Ignore standalone "-" (e.g. pasted "Title - Poet") because unicode61 drops it.
      if (col === null && word === "-") {
        continue;
      }
      if (col === null && (word === "AND" || word === "OR" || word === "NOT")) {
        tokens.push({ kind: "op", val: word });
        continue;
      }
      expr = quoteFtsWord(word);
    }

    tokens.push({ kind: "term", expr: col !== null ? `${col}:${expr}` : expr });
  }

  return tokens;
}

//====================================================
// Boolean AST parser and FTS5 compiler
//====================================================

type AstNode =
  | { type: "term"; neg: boolean; expr: string }
  | { type: "and" | "or"; items: AstNode[] };

type TranslatedQuery =
  | { mode: "empty"; fts: "" }
  | { mode: "exclude_all"; fts: string }
  | { mode: "match"; fts: string };

// Push negation down to leaves via De Morgan's laws. compilePositive may call
// this a second time on a pure-negated group to restore it after NOT:
//   love -(war AND death) -> love NOT ("war" AND "death")
function negateNode(node: AstNode): AstNode {
  if (node.type === "term") {
    return { type: "term", neg: !node.neg, expr: node.expr };
  }
  const op: "and" | "or" = node.type === "and" ? "or" : "and";
  return { type: op, items: node.items.map(negateNode) };
}

function isPureNeg(node: AstNode): boolean {
  if (node.type === "term") {
    return node.neg;
  }
  return node.items.every(isPureNeg);
}

function parseTokens(tokens: QueryToken[]): AstNode {
  let pos = 0;
  const peek = (): QueryToken | null => tokens[pos] ?? null;
  const consume = (): QueryToken => {
    const tok = tokens[pos];
    if (tok === undefined) {
      throw new Error("Internal error: unexpected end of tokens.");
    }
    pos++;
    return tok;
  };

  function parseOr(): AstNode {
    const first = parseAnd();
    const items: AstNode[] = [first];
    while (true) {
      const next = peek();
      if (next?.kind !== "op" || next.val !== "OR") {
        break;
      }
      consume();
      items.push(parseAnd());
    }
    return items.length === 1 ? first : { type: "or", items };
  }

  function parseAnd(): AstNode {
    const first = parseUnary();
    const items: AstNode[] = [first];
    while (true) {
      const next = peek();
      if (!next) {
        break;
      }
      if ((next.kind === "paren" && next.val === ")") || (next.kind === "op" && next.val === "OR")) {
        break;
      }
      if (next.kind === "op" && next.val === "AND") {
        consume();
      }
      items.push(parseUnary());
    }
    return items.length === 1 ? first : { type: "and", items };
  }

  function parseUnary(): AstNode {
    const tok = peek();
    if (!tok) {
      throw new Error("Expected a search term at the end of the query.");
    }
    if (tok.kind === "op" && tok.val === "NOT") {
      consume();
      return negateNode(parseUnary());
    }
    return parsePrimary();
  }

  function parsePrimary(): AstNode {
    const tok = peek();
    if (!tok) {
      throw new Error("Expected a search term at the end of the query.");
    }
    if (tok.kind === "paren" && tok.val === "(") {
      consume();
      const afterOpen = peek();
      if (afterOpen?.kind === "paren" && afterOpen.val === ")") {
        throw new Error("Empty parentheses () are not allowed.");
      }
      const node = parseOr();
      const closeTok = peek();
      if (closeTok?.kind !== "paren" || closeTok.val !== ")") {
        throw new Error('Unclosed "(" in search query.');
      }
      consume();
      return node;
    }
    if (tok.kind === "term") {
      consume();
      return { type: "term", neg: false, expr: tok.expr };
    }
    throw new Error(`Unexpected "${tokenLabel(tok)}" in search query.`);
  }

  const root = parseOr();
  const leftover = peek();
  if (leftover) {
    throw new Error(`Unexpected "${tokenLabel(leftover)}" in search query.`);
  }
  return root;
}

function compilePositive(node: AstNode, isTop = false): string {
  if (node.type === "term") {
    if (node.neg) {
      throw new Error("A negated term cannot stand alone here.");
    }
    return node.expr;
  }

  if (node.type === "or") {
    if (node.items.some(isPureNeg)) {
      throw new Error(
        'Cannot combine OR with an exclusion (like "a OR -b"). Put exclusions outside the OR group, or use spaces/AND.'
      );
    }
    const inner = node.items.map((child) => compilePositive(child)).join(" OR ");
    return isTop ? inner : `(${inner})`;
  }

  // FTS5 requires positive terms before NOT.
  const pos: string[] = [];
  const neg: string[] = [];
  for (const child of node.items) {
    if (isPureNeg(child)) {
      neg.push(compilePositive(negateNode(child)));
    } else {
      pos.push(compilePositive(child));
    }
  }
  if (pos.length === 0) {
    throw new Error("Internal error: pure-negated group passed to compilePositive.");
  }

  let inner = pos.join(" AND ");
  for (const n of neg) {
    inner += ` NOT ${n}`;
  }
  return isTop ? inner : `(${inner})`;
}

// Converts raw user syntax into an FTS5 MATCH string and query mode:
// - "love -(war OR death)" -> { mode: "match",       fts: '"love" NOT ("war" OR "death")' }
// - "-death OR -war"       -> { mode: "exclude_all", fts: '"death" AND "war"' }
// - ""                     -> { mode: "empty",       fts: "" }
function translateQuery(raw: string): TranslatedQuery {
  const tokens = tokenizeQuery(raw);
  if (tokens.length === 0) {
    return { mode: "empty", fts: "" };
  }

  const root = parseTokens(tokens);
  if (isPureNeg(root)) {
    return {
      mode: "exclude_all",
      fts: compilePositive(negateNode(root), true),
    };
  }
  return {
    mode: "match",
    fts: compilePositive(root, true),
  };
}

//====================================================
// Startup and index loading
//====================================================

async function fetchDatabase({
  url,
  fallbackBytes,
}: {
  url: string;
  fallbackBytes: number;
}): Promise<Uint8Array> {
  const res = await fetch(url);
  if (res.ok !== true) {
    throw new Error(`Failed to fetch poems.sqlite.gz (HTTP ${res.status})`);
  }

  let blob: Blob;
  if (!res.body) {
    blob = await res.blob();
  } else {
    // When a proxy transparently decompresses .gz, Content-Length reflects wire bytes
    // while reader.read() emits larger uncompressed bytes; zero expectedBytes to show MB.
    const encoding = res.headers.get("Content-Encoding");
    const rawLen = clampNan(Number(res.headers.get("Content-Length")));
    const expectedBytes =
      encoding && encoding !== "identity" ? 0 : clampNan(rawLen || fallbackBytes);

    const reader = res.body.getReader();
    const chunks: BlobPart[] = [];
    let loaded = 0;
    let lastProgress = "";

    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }

      // Cast keeps BlobPart compatible across TS 5.7+ ArrayBufferLike changes.
      chunks.push(chunk.value as BlobPart);
      loaded += chunk.value.byteLength;

      const label =
        expectedBytes > 0 && loaded <= expectedBytes
          ? `Loading index: ${Math.round((loaded / expectedBytes) * 100)}%`
          : `Loading index: ${(loaded / (1024 * 1024)).toFixed(1)} MB`;
      if (label !== lastProgress) {
        lastProgress = label;
        send({ type: "progress", text: label });
      }
    }

    // Concatenate chunks before sniffing magic bytes in case the first chunk is 1 byte.
    blob = new Blob(chunks);
  }

  // 0x1f 0x8b are gzip's magic bytes.
  const header = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  if (header[0] === 0x1f && header[1] === 0x8b) {
    send({ type: "progress", text: "Decompressing index..." });
    const stream = blob.stream().pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  return new Uint8Array(await blob.arrayBuffer());
}

//====================================================
// SQL assembly and message handlers
//====================================================

interface SqlParts {
  SELECT: string;
  FROM?: string;
  JOIN_TYPE?: string;
  JOIN_TABLE?: string;
  JOIN_ON?: string;
  WHERE?: string;
  GROUP_BY?: string;
  HAVING?: string;
  ORDER_BY?: string;
  LIMIT?: string;
}

function buildSqlStr({
  SELECT,
  FROM = "",
  JOIN_TYPE = "",
  JOIN_TABLE = "",
  JOIN_ON = "",
  WHERE = "",
  GROUP_BY = "",
  HAVING = "",
  ORDER_BY = "",
  LIMIT = "",
}: SqlParts): string {
  if (!SELECT.trim()) {
    throw new Error("Missing 'SELECT' clause.");
  }

  const hasJoinTable = Boolean(JOIN_TABLE.trim());
  if (hasJoinTable !== Boolean(JOIN_ON.trim())) {
    throw new Error("Both 'JOIN_TABLE' and 'JOIN_ON' must be provided together.");
  }
  if (HAVING.trim() && !GROUP_BY.trim()) {
    throw new Error("Provided 'HAVING' clause but missing 'GROUP BY' clause.");
  }

  const queryParts: string[] = [`SELECT ${SELECT.trim()}`];

  if (FROM.trim()) {
    queryParts.push(`FROM ${FROM.trim()}`);
  }
  if (hasJoinTable) {
    const joinPrefix = JOIN_TYPE.trim() ? `${JOIN_TYPE.trim()} JOIN` : "JOIN";
    queryParts.push(`${joinPrefix} ${JOIN_TABLE.trim()} ON ${JOIN_ON.trim()}`);
  }
  if (WHERE.trim()) {
    queryParts.push(`WHERE ${WHERE.trim()}`);
  }
  if (GROUP_BY.trim()) {
    queryParts.push(`GROUP BY ${GROUP_BY.trim()}`);
  }
  if (HAVING.trim()) {
    queryParts.push(`HAVING ${HAVING.trim()}`);
  }
  if (ORDER_BY.trim()) {
    queryParts.push(`ORDER BY ${ORDER_BY.trim()}`);
  }
  if (LIMIT.trim()) {
    queryParts.push(`LIMIT ${LIMIT.trim()}`);
  }

  return queryParts.join(" ");
}

function handlePoet(data: Extract<WorkerInMessage, { type: "poet" }>): void {
  try {
    const poetId = data.poet_id.trim();

    // Hits build_db.py's UNIQUE (poet_id, poem_id) index directly, skipping FTS5 overhead.
    const rows = queryAll<PoemRow>(
      buildSqlStr({
        SELECT: "poet_id, poem_id, poet, dates, title, text",
        FROM: "poems",
        WHERE: "poet_id = ?",
        ORDER_BY: "title COLLATE NOCASE, id",
      }),
      [poetId]
    );

    const first = rows[0];
    // Empty poet/dates lets app.ts render a not-found state for invalid ?poet= links.
    send({
      type: "poet_results",
      id: data.id,
      poet_id: poetId,
      poet: first ? first.poet : "",
      dates: first ? first.dates : "",
      rows,
    });
  } catch (err) {
    send({
      type: "error",
      id: data.id,
      message: `${errorMessage(err)} (poet: ${data.poet_id})`,
    });
  }
}

function handleSearch(data: Extract<WorkerInMessage, { type: "search" }>): void {
  const limit = clampNonNegInt({
    val: data.limit,
    fallback: DEFAULT_LIMIT,
  });
  const offset = clampNonNegInt({ val: data.offset });

  try {
    const parsedQuery = translateQuery(data.q);

    if (parsedQuery.mode === "empty") {
      send({
        type: "results",
        id: data.id,
        q: data.q,
        total: 0,
        offset: 0,
        rows: [],
      });
      return;
    }

    let total: number;
    let rows: SearchResultRow[];

    if (parsedQuery.mode === "exclude_all") {
      total = queryTotal(
        buildSqlStr({
          SELECT: "COUNT(*) AS total",
          FROM: "poems",
          WHERE: `id NOT IN (${buildSqlStr({
            SELECT: "rowid",
            FROM: "poems_fts",
            WHERE: "poems_fts MATCH ?",
          })})`,
        }),
        [parsedQuery.fts]
      );

      const rawRows = queryAll<Omit<SearchResultRow, "snippet">>(
        buildSqlStr({
          SELECT: "poet_id, poem_id, poet, dates, title, text, poet AS poet_hl, title AS title_hl",
          FROM: "poems",
          WHERE: `id NOT IN (${buildSqlStr({
            SELECT: "rowid",
            FROM: "poems_fts",
            WHERE: "poems_fts MATCH ?",
          })})`,
          ORDER_BY: "poet COLLATE NOCASE, title COLLATE NOCASE, id",
          LIMIT: "? OFFSET ?",
        }),
        [parsedQuery.fts, limit, offset]
      );

      rows = rawRows.map((row) => ({
        ...row,
        snippet: makeExcerpt(row.text),
      }));
    } else {
      total = queryTotal(
        buildSqlStr({
          SELECT: "COUNT(*) AS total",
          FROM: "poems_fts",
          WHERE: "poems_fts MATCH ?",
        }),
        [parsedQuery.fts]
      );

      const queryParams: SqlBindParam[] = [
        MARK_START, MARK_END,
        MARK_START, MARK_END,
        MARK_START, MARK_END,
        parsedQuery.fts,
        limit,
        offset,
      ];
      // bm25() returns negative scores; more negative = stronger match.
      rows = queryAll<SearchResultRow>(
        buildSqlStr({
          SELECT: `p.poet_id, p.poem_id, p.poet, p.dates, p.title, p.text,
                   highlight(poems_fts, 0, ?, ?) AS poet_hl,
                   highlight(poems_fts, 1, ?, ?) AS title_hl,
                   snippet(poems_fts, 2, ?, ?, '...', 24) AS snippet`,
          FROM: "poems_fts",
          JOIN_TABLE: "poems p",
          JOIN_ON: "p.id = poems_fts.rowid",
          WHERE: "poems_fts MATCH ?",
          ORDER_BY: "bm25(poems_fts), p.id",
          LIMIT: "? OFFSET ?",
        }),
        queryParams
      );
    }

    send({
      type: "results",
      id: data.id,
      q: data.q,
      total,
      offset,
      rows,
    });
  } catch (err) {
    send({
      type: "error",
      id: data.id,
      message: `${errorMessage(err)} (query: ${data.q})`,
    });
  }
}

self.addEventListener("message", function (event: MessageEvent<unknown>) {
  const raw = event.data;
  if (typeof raw !== "object" || raw === null) {
    send({
      type: "error",
      message: `Unknown worker command: ${String(raw)}`,
    });
    return;
  }

  const msg = raw as Record<string, unknown>;
  const id = typeof msg.id === "number" && Number.isFinite(msg.id) ? msg.id : undefined;

  if (msg.type !== "search" && msg.type !== "poet") {
    send({
      type: "error",
      id,
      message: `Unknown worker command: ${String(msg.type)}`,
    });
    return;
  }

  if (id === undefined) {
    send({
      type: "error",
      message: `Worker command "${msg.type}" is missing a numeric id.`,
    });
    return;
  }

  if (!db) {
    send({
      type: "error",
      id,
      message: "Database is not loaded yet.",
    });
    return;
  }

  if (msg.type === "poet") {
    if (typeof msg.poet_id !== "string" || !msg.poet_id.trim()) {
      send({
        type: "error",
        id,
        message: `Missing poet_id. (poet: ${String(msg.poet_id)})`,
      });
      return;
    }
    handlePoet({ type: "poet", id, poet_id: msg.poet_id });
  } else {
    if (typeof msg.q !== "string") {
      send({
        type: "error",
        id,
        message: "Expected string search query.",
      });
      return;
    }
    if (msg.limit !== undefined && typeof msg.limit !== "number") {
      send({
        type: "error",
        id,
        message: "Expected numeric search limit.",
      });
      return;
    }
    if (msg.offset !== undefined && typeof msg.offset !== "number") {
      send({
        type: "error",
        id,
        message: "Expected numeric search offset.",
      });
      return;
    }
    handleSearch({
      type: "search",
      id,
      q: msg.q,
      limit: msg.limit,
      offset: msg.offset,
    });
  }
});

//====================================================
// Initialization
//====================================================

async function init(): Promise<void> {
  send({
    type: "progress",
    text: "Loading metadata...",
  });

  // Start WASM loading alongside meta.json to save a cold-load round-trip.
  const sqlPromise = initSqlJs({
    locateFile: (file) => `./vendor/${file}`,
  });
  // Avoid unhandled rejection warning if meta.json fails before Promise.all awaits.
  sqlPromise.catch(() => {});

  const metaRes = await fetch("./meta.json", { cache: "no-cache" });
  if (metaRes.ok !== true) {
    throw new Error(`Cannot fetch "meta.json" (HTTP ${metaRes.status}).`);
  }
  const meta = assertMetaJson(await metaRes.json());

  const [SQL, dbBytes] = await Promise.all([
    sqlPromise,
    fetchDatabase({
      url: `./poems.sqlite.gz?v=${encodeURIComponent(meta.hash)}`,
      fallbackBytes: meta.bytes_gz,
    }),
  ]);
  db = new SQL.Database(dbBytes);

  const checkFts5Enabled = queryAll(
    buildSqlStr({
      SELECT: "sqlite_compileoption_used('ENABLE_FTS5') AS ok",
    })
  );
  const ftsRow = checkFts5Enabled[0];
  if (!ftsRow) {
    throw new Error("Cannot find 'ENABLE_FTS5' in loaded SQLite WASM build.");
  }
  if (ftsRow.ok !== 1) {
    throw new Error("Loaded SQLite WASM build does not have FTS5 enabled.");
  }

  const poetList = queryAll<PoetSummary>(
    buildSqlStr({
      SELECT: "letter, poet_id, poet, dates, COUNT(*) AS count",
      FROM: "poems",
      GROUP_BY: "letter, poet_id, poet, dates",
      ORDER_BY: "letter, poet COLLATE NOCASE, poet_id",
    })
  );

  send({
    type: "ready",
    poems: meta.poems,
    poets: meta.poets,
    poetList,
  });
}

init().catch((err: unknown) => {
  send({ type: "error", message: errorMessage(err) });
});