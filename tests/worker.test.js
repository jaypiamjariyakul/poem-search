const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");

function loadWorkerHelpers() {
  const workerPath = path.join(ROOT, "site", "search.worker.js");
  const code = fs.readFileSync(workerPath, "utf8");
  const ctx = vm.createContext({
    importScripts: () => {},
    postMessage: () => {},
    fetch: () => new Promise(() => {}),
    initSqlJs: () => new Promise(() => {}),
    self: { addEventListener: () => {} },
  });
  vm.runInContext(code, ctx, { filename: workerPath });
  return {
    translateQuery: vm.runInContext("translateQuery", ctx),
    buildSqlStr: vm.runInContext("buildSqlStr", ctx),
  };
}

function queryRows(db, sql, params = []) {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject());
    }
    return rows;
  } finally {
    stmt.free();
  }
}

test("translateQuery handles boolean, De Morgan, phrase, and edge-case syntax", () => {
  const { translateQuery } = loadWorkerHelpers();

  const cases = [
    ["", "empty", ""],
    ["   ,  ", "empty", ""],
    ["self-reproach and or not", "match", '"self-reproach" AND "and" AND "or" AND "not"'],
    ["love -(war OR death)", "match", '"love" NOT ("war" OR "death")'],
    ["love -(war AND death)", "match", '"love" NOT ("war" AND "death")'],
    ["love -(-war OR death)", "match", '"love" AND ("war" NOT "death")'],
    ["-death OR -war", "exclude_all", '"death" AND "war"'],
    ['foo"bar"', "match", '"foo" AND "bar"'],
    ["Title - Poet", "match", '"Title" AND "Poet"'],
    ['poet:"Christina Rossetti"', "match", 'poet:"Christina Rossetti"'],
  ];

  for (const [input, mode, fts] of cases) {
    const out = translateQuery(input);
    assert.equal(out.mode, mode, `mode mismatch for ${input}`);
    assert.equal(out.fts, fts, `fts mismatch for ${input}`);
  }

  assert.throws(() => translateQuery("a OR -b"), /Cannot combine OR/);
  assert.throws(() => translateQuery("--death"), /Double hyphen/);
  assert.throws(() => translateQuery("*"), /Wildcard/);
  assert.throws(() => translateQuery("poet:-Name"), /before poet:/);
  assert.throws(() => translateQuery('"unclosed'), /Unclosed double quote/);
  assert.throws(() => translateQuery("a )"), /Unexpected "\)"/);
  assert.throws(() => translateQuery("a (b"), /Unclosed "\("/);
  assert.throws(() => translateQuery("a AND"), /Expected a search term/);
  assert.throws(() => translateQuery("AND"), /Unexpected "AND"/);
});

test("buildSqlStr enforces clause rules and omits trailing semicolons", () => {
  const { buildSqlStr } = loadWorkerHelpers();

  assert.throws(() => buildSqlStr({ SELECT: "   " }), /SELECT/);
  assert.throws(() => buildSqlStr({ SELECT: "*", JOIN_TABLE: "poems" }), /JOIN_TABLE/);
  assert.throws(() => buildSqlStr({ SELECT: "*", HAVING: "COUNT(*) > 1" }), /HAVING/);

  const joined = buildSqlStr({
    SELECT: "p.id",
    FROM: "poems_fts",
    JOIN_TABLE: "poems p",
    JOIN_ON: "p.id = poems_fts.rowid",
  });
  assert.equal(
    joined,
    "SELECT p.id FROM poems_fts JOIN poems p ON p.id = poems_fts.rowid"
  );
  assert.equal(joined.endsWith(";"), false);
});

test("worker SQL query shapes execute cleanly in sql.js-fts5", async () => {
  const { translateQuery, buildSqlStr } = loadWorkerHelpers();
  const initSqlJs = require(path.join(ROOT, "site", "vendor", "sql-wasm.js"));
  const wasmBinary = new Uint8Array(
    fs.readFileSync(path.join(ROOT, "site", "vendor", "sql-wasm.wasm"))
  );
  const SQL = await initSqlJs({ wasmBinary });
  const db = new SQL.Database();

  try {
    db.exec(`
      CREATE TABLE poems (
        id INTEGER PRIMARY KEY,
        letter TEXT NOT NULL,
        poet_id TEXT NOT NULL,
        poem_id TEXT NOT NULL,
        poet TEXT NOT NULL,
        dates TEXT NOT NULL,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        UNIQUE (poet_id, poem_id)
      );
      CREATE VIRTUAL TABLE poems_fts USING fts5(
        poet, title, text,
        content='poems',
        content_rowid='id',
        tokenize='unicode61'
      );
    `);

    const insert = db.prepare(
      "INSERT INTO poems (letter, poet_id, poem_id, poet, dates, title, text) VALUES (?, ?, ?, ?, ?, ?, ?)"
    );
    insert.run(["B", "william_blake", "the_tyger", "William Blake", "1757\u20131827", "The Tyger", "Tyger Tyger, burning bright"]);
    insert.run(["R", "christina_rossetti", "remember", "Christina Rossetti", "1830\u20131894", "Remember", "Remember me when I am gone away"]);
    insert.free();
    db.exec("INSERT INTO poems_fts(poems_fts) VALUES('rebuild')");

    // ENABLE_FTS5 check
    const ftsCheck = queryRows(db, buildSqlStr({ SELECT: "sqlite_compileoption_used('ENABLE_FTS5') AS ok" }));
    assert.equal(ftsCheck[0].ok, 1);

    // poetList
    const poetList = queryRows(
      db,
      buildSqlStr({
        SELECT: "letter, poet_id, poet, dates, COUNT(*) AS count",
        FROM: "poems",
        GROUP_BY: "letter, poet_id, poet, dates",
        ORDER_BY: "letter, poet COLLATE NOCASE, poet_id",
      })
    );
    assert.equal(poetList.length, 2);
    assert.equal(poetList[0].poet_id, "william_blake");

    // handlePoet
    const byPoet = queryRows(
      db,
      buildSqlStr({
        SELECT: "poet_id, poem_id, poet, dates, title, text",
        FROM: "poems",
        WHERE: "poet_id = ?",
        ORDER_BY: "title COLLATE NOCASE, id",
      }),
      ["william_blake"]
    );
    assert.equal(byPoet.length, 1);
    assert.equal(byPoet[0].poem_id, "the_tyger");

    // exclude_all
    const excl = translateQuery("-tyger");
    const exclTotal = queryRows(
      db,
      buildSqlStr({
        SELECT: "COUNT(*) AS total",
        FROM: "poems",
        WHERE: `id NOT IN (${buildSqlStr({ SELECT: "rowid", FROM: "poems_fts", WHERE: "poems_fts MATCH ?" })})`,
      }),
      [excl.fts]
    );
    assert.equal(exclTotal[0].total, 1);

    const exclRows = queryRows(
      db,
      buildSqlStr({
        SELECT: "poet_id, poem_id, poet, dates, title, text, poet AS poet_hl, title AS title_hl",
        FROM: "poems",
        WHERE: `id NOT IN (${buildSqlStr({ SELECT: "rowid", FROM: "poems_fts", WHERE: "poems_fts MATCH ?" })})`,
        ORDER_BY: "poet COLLATE NOCASE, title COLLATE NOCASE, id",
        LIMIT: "? OFFSET ?",
      }),
      [excl.fts, 50, 0]
    );
    assert.equal(exclRows[0].poem_id, "remember");

    // match
    const match = translateQuery("remember");
    const matchTotal = queryRows(
      db,
      buildSqlStr({ SELECT: "COUNT(*) AS total", FROM: "poems_fts", WHERE: "poems_fts MATCH ?" }),
      [match.fts]
    );
    assert.equal(matchTotal[0].total, 1);

    const matchRows = queryRows(
      db,
      buildSqlStr({
        SELECT      : `p.poet_id, p.poem_id, p.poet, p.dates, p.title, p.text,
                      highlight(poems_fts, 0, ?, ?) AS poet_hl,
                      highlight(poems_fts, 1, ?, ?) AS title_hl,
                      snippet(poems_fts, 2, ?, ?, '...', 24) AS snippet`,
        FROM        : "poems_fts",
        JOIN_TABLE  : "poems p",
        JOIN_ON     : "p.id = poems_fts.rowid",
        WHERE       : "poems_fts MATCH ?",
        ORDER_BY    : "bm25(poems_fts), p.id",
        LIMIT       : "? OFFSET ?",
      }),
      ["\u0001", "\u0002", "\u0001", "\u0002", "\u0001", "\u0002", match.fts, 50, 0]
    );
    assert.equal(matchRows[0].title_hl, "\u0001Remember\u0002");
    assert.ok(matchRows[0].snippet.includes("\u0001Remember\u0002"));
  } finally {
    db.close();
  }
});