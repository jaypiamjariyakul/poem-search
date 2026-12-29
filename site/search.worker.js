/* global initSqlJs */

/*
This runs SQLite WASM off the main thread, streams ./poems.sqlite.gz?v=<hash> with a percentage readout, checks gzip magic bytes before using DecompressionStream("gzip")
  (so it works whether or not a future self-hosted server auto-inflates .gz), verifies ENABLE_FTS5 is compiled in, and translates Google/Mojeek-style queries—including
  lowercase or/not as literal words, "phrases", prefix*, poet:/title:/text:, hyphens inside words, and standalone exclusions like -death.
*/
importScripts("./vendor/sql-wasm.js");

const M1 = "\u0001";
const M2 = "\u0002";
const COLUMNS = new Set(["poet", "title", "text"]);
let db = null;

function queryAll(sql, params = []) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free();
  return rows;
}

function quoteFtsTerm(term) {
  const isPrefix = term.length > 1 && term.endsWith("*");
  const core = (isPrefix ? term.slice(0, -1) : term).replaceAll('"', '""');
  return `"${core}"${isPrefix ? "*" : ""}`;
}

function translateQuery(raw) {
  const re = /(-)?(?:(poet|title|text):)?("[^"]*"|[^\s,()|]+)|[()|]/g;
  const tokens = [];
  let m;

  while ((m = re.exec(raw)) !== null) {
    if (m[0] === "(" || m[0] === ")") {
      tokens.push({ kind: "paren", val: m[0] });
    } else if (m[0] === "|") {
      tokens.push({ kind: "op", val: "OR" });
    } else {
      const neg = Boolean(m[1]);
      const col = m[2] && COLUMNS.has(m[2]) ? m[2] : null;
      const body = m[3];

      if (!neg && !col && (body === "AND" || body === "OR" || body === "NOT")) {
        tokens.push({ kind: "op", val: body });
        continue;
      }

      let expr;
      if (body.startsWith('"') && body.endsWith('"') && body.length >= 2) {
        const inner = body.slice(1, -1).replaceAll('"', '""');
        if (!inner) continue;
        expr = `"${inner}"`;
      } else {
        expr = quoteFtsTerm(body);
      }
      if (col) expr = `${col}:${expr}`;
      tokens.push({ kind: "term", neg, expr });
    }
  }

  // Fold explicit NOT operators onto the following term
  const normalized = [];
  let flip = false;
  for (const t of tokens) {
    if (t.kind === "op" && t.val === "NOT") {
      flip = !flip;
    } else if (t.kind === "term") {
      normalized.push({ ...t, neg: flip ? !t.neg : t.neg });
      flip = false;
    } else {
      if (t.kind === "op" && normalized.length && normalized[normalized.length - 1].kind === "op") {
        normalized[normalized.length - 1] = t;
      } else {
        normalized.push(t);
      }
      flip = false;
    }
  }

  while (normalized.length && normalized[0].kind === "op") normalized.shift();
  while (normalized.length && normalized[normalized.length - 1].kind === "op") normalized.pop();
  if (!normalized.length) return { mode: "empty", fts: "" };

  const termTokens = normalized.filter((t) => t.kind === "term");
  const hasPositive = termTokens.some((t) => !t.neg);
  if (!hasPositive && termTokens.length > 0 && !normalized.some((t) => t.kind === "paren")) {
    return {
      mode: "exclude_all",
      fts: termTokens.map((t) => t.expr).join(" OR "),
    };
  }

  const out = [];
  for (const t of normalized) {
    if (t.kind === "op" || t.kind === "paren") out.push(t.val);
    else if (t.neg) out.push("NOT", t.expr);
    else out.push(t.expr);
  }
  return { mode: "match", fts: out.join(" ") };
}

async function init() {
  postMessage({ type: "progress", text: "Loading metadata..." });
  const metaRes = await fetch("./meta.json", { cache: "no-cache" });
  if (!metaRes.ok) throw new Error(`Failed to fetch meta.json (${metaRes.status})`);
  const meta = await metaRes.json();

  const SQL = await initSqlJs({ locateFile: (file) => `./vendor/${file}` });

  const dbRes = await fetch(`./poems.sqlite.gz?v=${encodeURIComponent(meta.hash)}`);
  if (!dbRes.ok) throw new Error(`Failed to fetch poems.sqlite.gz (${dbRes.status})`);

  const total = Number(dbRes.headers.get("Content-Length")) || meta.bytes_gz || 0;
  const reader = dbRes.body.getReader();
  const chunks = [];
  let loaded = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    const msg = total > 0
      ? `Loading index: ${Math.min(100, Math.round((loaded / total) * 100))}%`
      : `Loading index: ${(loaded / 1048576).toFixed(1)} MB`;
    postMessage({ type: "progress", text: msg });
  }

  const blob = new Blob(chunks);
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  let buffer;
  if (head[0] === 0x1f && head[1] === 0x8b) {
    postMessage({ type: "progress", text: "Decompressing index..." });
    buffer = await new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  } else {
    buffer = await blob.arrayBuffer();
  }

  db = new SQL.Database(new Uint8Array(buffer));
  const ftsCheck = queryAll("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS ok");
  if (!ftsCheck[0]?.ok) {
    throw new Error("Loaded SQLite WASM build does not have FTS5 enabled.");
  }

  postMessage({ type: "ready", poems: meta.poems, poets: meta.poets });
}

self.addEventListener("message", ({ data }) => {
  if (data.type !== "search" || !db) return;

  try {
    const parsed = translateQuery(data.q);
    if (parsed.mode === "empty") {
      postMessage({ type: "results", q: data.q, total: 0, offset: 0, rows: [] });
      return;
    }

    let total, rows;
    if (parsed.mode === "exclude_all") {
      total = queryAll(
        "SELECT COUNT(*) AS total FROM poems WHERE id NOT IN (SELECT rowid FROM poems_fts WHERE poems_fts MATCH ?)",
        [parsed.fts]
      )[0].total;
      rows = queryAll(
        `SELECT poem_id, poet, dates, title, text,
                poet AS poet_hl, title AS title_hl,
                substr(text, 1, 220) AS snippet
        FROM poems
        WHERE id NOT IN (SELECT rowid FROM poems_fts WHERE poems_fts MATCH ?)
        ORDER BY poet, title
        LIMIT ? OFFSET ?`,
        [parsed.fts, data.limit, data.offset]
      );
    } else {
      total = queryAll(
        "SELECT COUNT(*) AS total FROM poems_fts WHERE poems_fts MATCH ?",
        [parsed.fts]
      )[0].total;
      rows = queryAll(
        `SELECT p.poem_id, p.poet, p.dates, p.title, p.text,
                highlight(poems_fts, 0, ?, ?) AS poet_hl,
                highlight(poems_fts, 1, ?, ?) AS title_hl,
                snippet(poems_fts, 2, ?, ?, '...', 24) AS snippet
        FROM poems_fts
        JOIN poems p ON p.id = poems_fts.rowid
        WHERE poems_fts MATCH ?
        ORDER BY bm25(poems_fts)
        LIMIT ? OFFSET ?`,
        [M1, M2, M1, M2, M1, M2, parsed.fts, data.limit, data.offset]
      );
    }

    postMessage({ type: "results", q: data.q, total, offset: data.offset, rows });
  } catch (err) {
    postMessage({ type: "error", message: `${err.message} (query: ${data.q})` });
  }
});

init().catch((err) => {
  postMessage({ type: "error", message: err.message });
});