/* global initSqlJs */
// --- 1. Load SQLite WASM inside the worker ---
// importScripts loads the vendored sql.js loader (placed in site/vendor/ by deploy.yml).
// Running it inside a Web Worker keeps downloading, decompressing, and searching
// off the main browser thread so the page never freezes.
importScripts("./vendor/sql-wasm.js");

// Invisible marker characters wrapped around matched words by SQLite FTS5.
// index.html escapes the poem text first, then swaps these markers into <mark> tags.
const MARK_START = "\u0001";
const MARK_END = "\u0002";

const SEARCH_COLUMNS = ["poet", "title", "text"];

// Filled in once init() finishes loading poems.sqlite.gz into memory.
let db = null;


// --- 2. Small helper to run a SQL query and get back plain JS objects ---
// Instead of repeating prepare -> bind -> step -> free everywhere, this returns
// an array like [{ poem_id: "zeus", title: "Zeus", ... }, ...].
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
    // Frees memory inside the WebAssembly heap even if a query throws an error.
    stmt.free();
  }
}


// --- 3. Break a user's search box text into plain tokens ---
// Replaces regex magic with a straightforward left-to-right loop over characters.
// Examples of tokens returned:
//   { kind: "paren", val: "(" }
//   { kind: "op",    val: "OR" }
//   { kind: "term",  neg: false, expr: 'poet:"Yuan Zhen"' }
function isSeparator(ch) {
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "," || // Commas act like spaces (implicit AND), matching classic Google
    ch === "(" ||
    ch === ")" ||
    ch === "|"
  );
}

function quoteFtsWord(word) {
  // Trailing * enables prefix matching (e.g. death* matches death, deaths, deathless).
  const isPrefix = word.length > 1 && word.endsWith("*");
  const core = isPrefix ? word.slice(0, -1) : word;
  // In SQLite FTS5, double quotes inside a quoted string are escaped by doubling them.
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

    // Parentheses for grouping expressions like (love OR death) -war.
    if (ch === "(" || ch === ")") {
      tokens.push({ kind: "paren", val: ch });
      i++;
      continue;
    }

    // Pipe | is shorthand for OR.
    if (ch === "|") {
      tokens.push({ kind: "op", val: "OR" });
      i++;
      continue;
    }

    // Optional leading minus (-) means exclude this term (e.g. -death, -"pale cheek").
    let neg = false;
    if (ch === "-" && i + 1 < raw.length && !isSeparator(raw[i + 1])) {
      neg = true;
      i++;
    }

    // Optional column filter: poet:, title:, or text:
    let col = null;
    for (const name of SEARCH_COLUMNS) {
      const prefix = name + ":";
      if (raw.startsWith(prefix, i)) {
        col = name;
        i += prefix.length;
        break;
      }
    }

    if (col !== null && (i >= raw.length || isSeparator(raw[i]))) {
      throw new Error(`Missing search term after ${col}:`);
    }

    // Read either a "quoted phrase" or a single word up to the next separator.
    let expr;
    if (raw[i] === '"') {
      const closeIndex = raw.indexOf('"', i + 1);
      if (closeIndex === -1) {
        throw new Error("Unclosed double quote in search query.");
      }
      const inner = raw.slice(i + 1, closeIndex);
      i = closeIndex + 1;

      if (inner === "") {
        continue; // Skip empty quotes ""
      }
      expr = `"${inner.replaceAll('"', '""')}"`;
    } else {
      const start = i;
      while (i < raw.length && !isSeparator(raw[i])) {
        i++;
      }
      const word = raw.slice(start, i);

      // Only ALL-CAPS AND / OR / NOT act as boolean operators, so lowercase words
      // like "or" and "not" in "to be or not to be" search as normal poem words.
      if (!neg && col === null && (word === "AND" || word === "OR" || word === "NOT")) {
        tokens.push({ kind: "op", val: word });
        continue;
      }

      expr = quoteFtsWord(word);
    }

    if (col !== null) {
      expr = `${col}:${expr}`;
    }

    tokens.push({ kind: "term", neg: neg, expr: expr });
  }

  return tokens;
}


// --- 4. Turn tokens into an FTS5 MATCH string (plus handle all-negative queries) ---
function translateQuery(raw) {
  const tokens = tokenizeQuery(raw);
  if (tokens.length === 0) {
    return { mode: "empty", fts: "" };
  }

  // Fold explicit NOT operators onto the term right after them so
  // "love NOT death" and "love -death" follow the exact same path.
  const normalized = [];
  let negateNext = false;

  for (const t of tokens) {
    if (t.kind === "op" && t.val === "NOT") {
      negateNext = !negateNext;
      continue;
    }

    if (negateNext) {
      if (t.kind !== "term") {
        throw new Error("NOT must be followed by a search term.");
      }
      normalized.push({ kind: "term", neg: !t.neg, expr: t.expr });
      negateNext = false;
    } else {
      normalized.push(t);
    }
  }

  if (negateNext) {
    throw new Error("NOT must be followed by a search term.");
  }

  // FTS5 cannot run a query made purely of exclusions like "-death" or "-death -war".
  // For that case, we match the excluded terms and invert the set in SQL with NOT IN.
  const termTokens = normalized.filter((t) => t.kind === "term");
  const hasPositiveTerm = termTokens.some((t) => !t.neg);
  const hasParens = normalized.some((t) => t.kind === "paren");

  if (!hasPositiveTerm && !hasParens) {
    return {
      mode: "exclude_all",
      fts: termTokens.map((t) => t.expr).join(" OR "),
    };
  }

  // Build the final FTS5 expression string.
  // Note: FTS5 treats "a NOT b" as valid, NOT "a AND NOT b", so we drop an "AND"
  // that sits immediately before a negated term (fixes both "a AND -b" and "a AND NOT b").
  // Cases FTS5 itself disallows (like "a OR -b" or "(-a)") will raise a clear error.
  const parts = [];
  for (const t of normalized) {
    if (t.kind === "op" || t.kind === "paren") {
      parts.push(t.val);
    } else if (t.neg) {
      if (parts.length > 0 && parts[parts.length - 1] === "AND") {
        parts.pop();
      }
      parts.push("NOT", t.expr);
    } else {
      parts.push(t.expr);
    }
  }

  return { mode: "match", fts: parts.join(" ") };
}


// --- 5. Download, decompress, and open poems.sqlite.gz when the page loads ---
async function init() {
  // Fetch meta.json first (no-cache) so we get the latest build hash and counts.
  postMessage({ type: "progress", text: "Loading metadata..." });
  const metaRes = await fetch("./meta.json", { cache: "no-cache" });
  if (!metaRes.ok) {
    throw new Error(`Failed to fetch meta.json (HTTP ${metaRes.status})`);
  }
  const meta = await metaRes.json();

  // Initialize the SQLite WebAssembly engine.
  const SQL = await initSqlJs({
    locateFile: (file) => `./vendor/${file}`,
  });

  // ?v=<hash> busts stale browser caches whenever you push new poems and rebuild.
  const dbRes = await fetch(`./poems.sqlite.gz?v=${encodeURIComponent(meta.hash)}`);
  if (!dbRes.ok) {
    throw new Error(`Failed to fetch poems.sqlite.gz (HTTP ${dbRes.status})`);
  }

  // Stream the download chunk by chunk so we can show a real percentage readout.
  const expectedBytes = Number(dbRes.headers.get("Content-Length")) || meta.bytes_gz || 0;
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

    if (expectedBytes > 0) {
      const pct = Math.min(100, Math.round((loadedBytes / expectedBytes) * 100));
      postMessage({ type: "progress", text: `Loading index: ${pct}%` });
    } else {
      const mb = (loadedBytes / (1024 * 1024)).toFixed(1);
      postMessage({ type: "progress", text: `Loading index: ${mb} MB` });
    }
  }

  // Every gzip file starts with the two magic bytes 0x1F and 0x8B.
  // Checking them means this works whether the server sends raw .gz bytes or
  // transparently decompresses them in transit.
  const blob = new Blob(chunks);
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

  // Open the bytes as an in-memory SQLite database.
  db = new SQL.Database(new Uint8Array(dbBuffer));

  // Verify FTS5 is actually compiled into this WASM build before telling the UI we're ready.
  const check = queryAll("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS ok");
  if (!check[0] || !check[0].ok) {
    throw new Error("Loaded SQLite WASM build does not have FTS5 enabled.");
  }

  postMessage({ type: "ready", poems: meta.poems, poets: meta.poets });
}


// --- 6. Listen for search requests coming from index.html ---
self.addEventListener("message", function (event) {
  const data = event.data;

  if (data.type !== "search") {
    postMessage({ type: "error", message: `Unknown worker command: ${data.type}` });
    return;
  }

  if (!db) {
    postMessage({ type: "error", message: "Database is not loaded yet." });
    return;
  }

  try {
    const parsed = translateQuery(data.q);

    if (parsed.mode === "empty") {
      postMessage({ type: "results", q: data.q, total: 0, offset: 0, rows: [] });
      return;
    }

    let total;
    let rows;

    if (parsed.mode === "exclude_all") {
      // Pure exclusion query (e.g. "-death"): return every poem NOT matched by FTS5.
      const countRows = queryAll(
        "SELECT COUNT(*) AS total FROM poems WHERE id NOT IN (SELECT rowid FROM poems_fts WHERE poems_fts MATCH ?)",
        [parsed.fts]
      );
      total = countRows[0].total;

      rows = queryAll(
        `SELECT poet_id, poem_id, poet, dates, title, text,
                poet AS poet_hl,
                title AS title_hl,
                substr(text, 1, 220) AS snippet
         FROM poems
         WHERE id NOT IN (SELECT rowid FROM poems_fts WHERE poems_fts MATCH ?)
         ORDER BY poet, title
         LIMIT ? OFFSET ?`,
        [parsed.fts, data.limit, data.offset]
      );
    } else {
      // Standard FTS5 search. Column indices match build_db.py: 0=poet, 1=title, 2=text.
      // Note: if a query only matches poet: or title:, snippet() still shows the
      // opening ~24 words of the poem body (just without any highlight marks).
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
         ORDER BY bm25(poems_fts)
         LIMIT ? OFFSET ?`,
        [
          MARK_START, MARK_END,
          MARK_START, MARK_END,
          MARK_START, MARK_END,
          parsed.fts,
          data.limit,
          data.offset,
        ]
      );
    }

    postMessage({
      type: "results",
      q: data.q,
      total: total,
      offset: data.offset,
      rows: rows,
    });
  } catch (err) {
    postMessage({ type: "error", message: `${err.message} (query: ${data.q})` });
  }
});


// Kick off loading immediately when the worker is created.
init().catch(function (err) {
  postMessage({ type: "error", message: err.message });
});