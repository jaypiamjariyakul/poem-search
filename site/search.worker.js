/* global initSqlJs */
// --- 1. Load SQLite WASM inside the worker ---
// Running downloads, decompression, and SQL queries off the main thread keeps
// the page responsive while the index loads or searches run.
importScripts("./vendor/sql-wasm.js");

const MARK_START = "\u0001";
const MARK_END = "\u0002";
const SEARCH_COLUMNS = ["poet", "title", "text"];

let db = null;


// --- 2. SQL and excerpt helpers ---
function queryAll(sql, params = []) {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject());
    }
    return rows;
  } finally {
    // Always free compiled statements inside the WASM heap, even on errors.
    stmt.free();
  }
}

// Trim pure-exclusion excerpts cleanly at a word boundary when truncated.
function makeExcerpt(text, maxLen = 220) {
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


// --- 3. Tokenizer ---
function isSeparator(ch) {
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "," || // Commas act like implicit AND, matching classic search syntax.
    ch === "(" ||
    ch === ")" ||
    ch === "|"
  );
}

function quoteFtsWord(word) {
  // Reject bare "*" / "**" and internal trailing stars like "foo**".
  if (/^\*+$/.test(word)) {
    throw new Error('Wildcard "*" must follow a word (e.g. death*).');
  }
  const isPrefix = word.endsWith("*");
  const core = isPrefix ? word.slice(0, -1) : word;
  if (core === "" || core.endsWith("*")) {
    throw new Error(`Invalid wildcard term "${word}".`);
  }
  const escaped = core.replaceAll('"', '""');
  return `"${escaped}"${isPrefix ? "*" : ""}`;
}

function tokenizeQuery(raw) {
  const tokens = [];
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];

    // Skip whitespace and commas.
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ",") {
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

    // Leading "-" acts as NOT before a word, phrase, column filter, or "(".
    if (ch === "-" && i + 1 < raw.length && (raw[i + 1] === "(" || !isSeparator(raw[i + 1]))) {
      if (raw[i + 1] === "-") {
        throw new Error('Double hyphen "--" is not valid negation.');
      }
      tokens.push({ kind: "op", val: "NOT" });
      i++;
      continue;
    }

    // Case-insensitive column prefix: poet:, title:, or text:
    let col = null;
    for (const name of SEARCH_COLUMNS) {
      const prefix = name + ":";
      if (raw.slice(i, i + prefix.length).toLowerCase() === prefix) {
        col = name;
        i += prefix.length;
        break;
      }
    }

    if (col !== null) {
      if (i >= raw.length || isSeparator(raw[i])) {
        throw new Error(`Missing search term after ${col}:`);
      }
      if (raw[i] === "-") {
        throw new Error(`Put "-" before ${col}: (e.g. -${col}:Name).`);
      }
    }

    let expr;
    if (raw[i] === '"') {
      const closeIndex = raw.indexOf('"', i + 1);
      if (closeIndex === -1) {
        throw new Error("Unclosed double quote in search query.");
      }
      const inner = raw.slice(i + 1, closeIndex);
      i = closeIndex + 1;

      let isPrefix = false;
      if (i < raw.length && raw[i] === "*") {
        isPrefix = true;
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
      expr = `"${inner.replaceAll('"', '""')}"${isPrefix ? "*" : ""}`;
    } else {
      const start = i;
      while (i < raw.length && !isSeparator(raw[i])) {
        i++;
      }
      const word = raw.slice(start, i);

      // Only ALL-CAPS AND / OR / NOT act as operators so lowercase poem words work normally.
      if (col === null && (word === "AND" || word === "OR" || word === "NOT")) {
        tokens.push({ kind: "op", val: word });
        continue;
      }

      expr = quoteFtsWord(word);
    }

    if (col !== null) {
      expr = `${col}:${expr}`;
    }

    tokens.push({ kind: "term", expr: expr });
  }

  return tokens;
}


// --- 4. Boolean AST parser and FTS5 compiler ---
// Applies De Morgan's laws so leading negations (-death love), group negations
// (love -(war OR death)), and pure-exclusion OR queries (-death OR -war) all
// translate to exact SQLite FTS5 syntax.
function negateNode(node) {
  if (node.type === "term") {
    return { type: "term", neg: !node.neg, expr: node.expr };
  }
  if (node.type === "and") {
    return { type: "or", items: node.items.map(negateNode) };
  }
  return { type: "and", items: node.items.map(negateNode) };
}

function isPureNeg(node) {
  if (node.type === "term") {
    return node.neg;
  }
  return node.items.every(isPureNeg);
}

function parseTokens(tokens) {
  let pos = 0;
  const peek = () => (pos < tokens.length ? tokens[pos] : null);
  const consume = () => tokens[pos++];

  function parseOr() {
    const items = [parseAnd()];
    while (peek() && peek().kind === "op" && peek().val === "OR") {
      consume();
      items.push(parseAnd());
    }
    return items.length === 1 ? items[0] : { type: "or", items: items };
  }

  function parseAnd() {
    const items = [parseUnary()];
    while (peek()) {
      const next = peek();
      if (next.kind === "paren" && next.val === ")") {
        break;
      }
      if (next.kind === "op" && next.val === "OR") {
        break;
      }
      if (next.kind === "op" && next.val === "AND") {
        consume();
      }
      items.push(parseUnary());
    }
    return items.length === 1 ? items[0] : { type: "and", items: items };
  }

  function parseUnary() {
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

  function parsePrimary() {
    const tok = peek();
    if (!tok) {
      throw new Error("Expected a search term at the end of the query.");
    }
    if (tok.kind === "paren" && tok.val === "(") {
      consume();
      if (peek() && peek().kind === "paren" && peek().val === ")") {
        throw new Error("Empty parentheses () are not allowed.");
      }
      const node = parseOr();
      if (!peek() || peek().kind !== "paren" || peek().val !== ")") {
        throw new Error('Unclosed "(" in search query.');
      }
      consume();
      return node;
    }
    if (tok.kind === "term") {
      consume();
      return { type: "term", neg: false, expr: tok.expr };
    }
    throw new Error(`Unexpected "${tok.val}" in search query.`);
  }

  const root = parseOr();
  if (peek()) {
    throw new Error(`Unexpected "${peek().val}" in search query.`);
  }
  return root;
}

function compilePositive(node, isTop = false) {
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

  // FTS5 requires positive terms before NOT, and explicit AND around parenthesized groups.
  const pos = [];
  const neg = [];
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

function translateQuery(raw) {
  const tokens = tokenizeQuery(raw);
  if (tokens.length === 0) {
    return { mode: "empty", fts: "" };
  }

  const root = parseTokens(tokens);
  // Pure-exclusion queries cannot run directly in FTS5; invert them in SQL with NOT IN.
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


// --- 5. Download, decompress, and open poems.sqlite.gz ---
async function init() {
  postMessage({ type: "progress", text: "Loading metadata..." });
  const metaRes = await fetch("./meta.json", { cache: "no-cache" });
  if (!metaRes.ok) {
    throw new Error(`Failed to fetch meta.json (HTTP ${metaRes.status})`);
  }
  const meta = await metaRes.json();

  const SQL = await initSqlJs({
    locateFile: (file) => `./vendor/${file}`,
  });

  // Append ?v=<hash> so browsers bust cached indexes whenever the corpus changes.
  const dbRes = await fetch(`./poems.sqlite.gz?v=${encodeURIComponent(meta.hash)}`);
  if (!dbRes.ok) {
    throw new Error(`Failed to fetch poems.sqlite.gz (HTTP ${dbRes.status})`);
  }

  let blob;
  if (dbRes.body) {
    // If a proxy transparently decompresses .gz in transit, Content-Length reflects
    // compressed wire size while reader.read() delivers larger bytes — fall back to MB.
    const contentEncoding = dbRes.headers.get("Content-Encoding");
    const rawLen = Number(dbRes.headers.get("Content-Length")) || 0;
    const expectedBytes = contentEncoding ? 0 : (rawLen || meta.bytes_gz || 0);

    const reader = dbRes.body.getReader();
    const chunks = [];
    let loadedBytes = 0;

    while (true) {
      const result = await reader.read();
      if (result.done) {
        break;
      }
      chunks.push(result.value);
      loadedBytes += result.value.byteLength;

      if (expectedBytes > 0 && loadedBytes <= expectedBytes) {
        const pct = Math.round((loadedBytes / expectedBytes) * 100);
        postMessage({ type: "progress", text: `Loading index: ${pct}%` });
      } else {
        const mb = (loadedBytes / (1024 * 1024)).toFixed(1);
        postMessage({ type: "progress", text: `Loading index: ${mb} MB` });
      }
    }
    blob = new Blob(chunks);
  } else {
    blob = await dbRes.blob();
  }

  // Sniff gzip magic bytes (0x1F 0x8B) so this works with or without proxy decompression.
  const firstTwoBytes = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  const isGzipped = firstTwoBytes[0] === 0x1f && firstTwoBytes[1] === 0x8b;

  let dbBuffer;
  if (isGzipped) {
    postMessage({ type: "progress", text: "Decompressing index..." });
    const decompressedStream = blob.stream().pipeThrough(new DecompressionStream("gzip"));
    dbBuffer = await new Response(decompressedStream).arrayBuffer();
  } else {
    dbBuffer = await blob.arrayBuffer();
  }

  db = new SQL.Database(new Uint8Array(dbBuffer));

  const check = queryAll("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS ok");
  if (!check[0] || !check[0].ok) {
    throw new Error("Loaded SQLite WASM build does not have FTS5 enabled.");
  }

  // Build the "Browse by poet" summary list once at startup straight from `poems`,
  // avoiding an extra JSON asset or fetch. build_db.py enforces unique `poet_id`
  // values (with one letter, display name, and dates string per poet), so this
  // GROUP BY yields one row per poet ordered by src/ folder letter, then display
  // name (case-insensitive), with `poet_id` breaking ties deterministically.
  const poetList = queryAll(
    `SELECT letter, poet_id, poet, dates, COUNT(*) AS count
     FROM poems
     GROUP BY letter, poet_id, poet, dates
     ORDER BY letter, poet COLLATE NOCASE, poet_id`
  );

  // Piggyback `poetList` onto `ready` so the UI populates the browse tree as soon
  // as the database finishes loading.
  postMessage({
    type: "ready",
    poems: meta.poems,
    poets: meta.poets,
    poetList: poetList,
  });
}


// --- 6. Handle search and poet-browse requests ---
self.addEventListener("message", function (event) {
  const data = event.data;

  // Accept both full-text searches ("search") and direct poet listings ("poet").
  if (!data || (data.type !== "search" && data.type !== "poet")) {
    postMessage({ type: "error", message: `Unknown worker command: ${data && data.type}` });
    return;
  }

  if (!db) {
    postMessage({ type: "error", id: data.id, message: "Database is not loaded yet." });
    return;
  }

  // Direct poet lookup path: queries the base `poems` table by `poet_id` instead
  // of running FTS5 `poet:"Name"`. That hits the leading column of build_db.py's
  // UNIQUE (poet_id, poem_id) index, avoids name-token collisions if poets ever
  // share name words, and skips BM25 scoring/highlighting overhead.
  if (data.type === "poet") {
    try {
      const poetId = typeof data.poet_id === "string" ? data.poet_id.trim() : "";
      if (!poetId) {
        throw new Error("Missing poet_id.");
      }

      // Return every poem for the poet sorted alphabetically by title (with `id`
      // as a deterministic tie-breaker for duplicate titles or untitled pieces).
      const rows = queryAll(
        `SELECT poet_id, poem_id, poet, dates, title, text
         FROM poems
         WHERE poet_id = ?
         ORDER BY title COLLATE NOCASE, id`,
        [poetId]
      );

      // Leave `poet` and `dates` empty when no rows match (e.g. an invalid ?poet=
      // URL parameter) so index.html can render a clean not-found message. Echo
      // `data.id` so rapid clicks or competing searches discard stale replies.
      postMessage({
        type: "poet_results",
        id: data.id,
        poet_id: poetId,
        poet: rows.length > 0 ? rows[0].poet : "",
        dates: rows.length > 0 ? rows[0].dates : "",
        rows: rows,
      });
    } catch (err) {
      postMessage({
        type: "error",
        id: data.id,
        message: `${err.message} (poet: ${data.poet_id})`,
      });
    }
    return;
  }

  // Full-text search path.
  const limit = Number(data.limit) || 50;
  const offset = Number(data.offset) || 0;

  try {
    const parsed = translateQuery(data.q);

    if (parsed.mode === "empty") {
      postMessage({
        type: "results",
        id: data.id,
        q: data.q,
        total: 0,
        offset: 0,
        rows: [],
      });
      return;
    }

    let total;
    let rows;

    if (parsed.mode === "exclude_all") {
      // Pure exclusion query (e.g. "-death"): return poems NOT matched by FTS5,
      // sorted deterministically with `id` as tie-breaker for pagination.
      const countRows = queryAll(
        "SELECT COUNT(*) AS total FROM poems WHERE id NOT IN (SELECT rowid FROM poems_fts WHERE poems_fts MATCH ?)",
        [parsed.fts]
      );
      total = countRows[0].total;

      rows = queryAll(
        `SELECT poet_id, poem_id, poet, dates, title, text,
                poet AS poet_hl,
                title AS title_hl
         FROM poems
         WHERE id NOT IN (SELECT rowid FROM poems_fts WHERE poems_fts MATCH ?)
         ORDER BY poet COLLATE NOCASE, title COLLATE NOCASE, id
         LIMIT ? OFFSET ?`,
        [parsed.fts, limit, offset]
      );
      for (const row of rows) {
        row.snippet = makeExcerpt(row.text, 220);
      }
    } else {
      // Standard FTS5 query. Column indices match build_db.py: 0=poet, 1=title, 2=text.
      // `bm25()` returns negative scores where more negative = stronger match, so
      // ascending order puts the best matches first; `p.id` stabilizes pagination ties.
      const countRows = queryAll(
        "SELECT COUNT(*) AS total FROM poems_fts WHERE poems_fts MATCH ?",
        [parsed.fts]
      );
      total = countRows[0].total;

      rows = queryAll(
        `SELECT p.poet_id, p.poem_id, p.poet, p.dates, p.title, p.text,
                highlight(poems_fts, 0, ?, ?) AS poet_hl,
                highlight(poems_fts, 1, ?, ?) AS title_hl,
                snippet(poems_fts, 2, ?, ?, '...', 24) AS snippet
         FROM poems_fts
         JOIN poems p ON p.id = poems_fts.rowid
         WHERE poems_fts MATCH ?
         ORDER BY bm25(poems_fts), p.id
         LIMIT ? OFFSET ?`,
        [
          MARK_START, MARK_END,
          MARK_START, MARK_END,
          MARK_START, MARK_END,
          parsed.fts,
          limit,
          offset,
        ]
      );
    }

    postMessage({
      type: "results",
      id: data.id,
      q: data.q,
      total: total,
      offset: offset,
      rows: rows,
    });
  } catch (err) {
    postMessage({
      type: "error",
      id: data.id,
      message: `${err.message} (query: ${data.q})`,
    });
  }
});

init().catch(function (err) {
  postMessage({ type: "error", message: err.message });
});