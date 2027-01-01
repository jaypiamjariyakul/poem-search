/*====================================================
 * ts/types.d.ts
 *
 * Shared ambient types for ts/app.ts and
 * ts/search.worker.ts. Keep free of import/export
 * statements so tsc emits classic (non-module) scripts.
 *====================================================*/

type SearchColumn = "poet" | "title" | "text";

interface MetaJson {
  hash      : string;
  poems     : number;
  poets     : number;
  bytes_raw : number;
  bytes_gz  : number;
}

interface PoetSummary {
  letter  : string;
  poet_id : string;
  poet    : string;
  dates   : string;
  count   : number;
}

interface PoemRow {
  poet_id : string;
  poem_id : string;
  poet    : string;
  dates   : string;
  title   : string;
  text    : string;
}

interface SearchResultRow extends PoemRow {
  poet_hl   : string;
  title_hl  : string;
  snippet   : string;
}

type WorkerInMessage =
  | { type: "search"; id: number; q: string; limit?: number; offset?: number }
  | { type: "poet"; id: number; poet_id: string };

type WorkerOutMessage = (
  | {
      type  : "progress";
      text  : string
  }
  | {
    type      : "ready";
    poems     : number;
    poets     : number;
    poetList  : PoetSummary[]
  }
  | {
      type    : "results";
      id      : number;
      q       : string;
      total   : number;
      offset  : number;
      rows    : SearchResultRow[];
  }
  | {
      type    : "poet_results";
      id      : number;
      poet_id : string;
      poet    : string;
      dates   : string;
      rows    : PoemRow[];
  }
  | {
    type: "error";
    id?: number;
    message: string
  }
);

/* Minimal ambient types for vendored site/vendor/sql-wasm.js */
type SqlBindParam = string | number | Uint8Array | null;

interface SqlJsStatement {
  bind(values?: SqlBindParam[]): boolean;
  step(): boolean;
  getAsObject(): Record<string, unknown>;
  free(): boolean;
}

interface SqlJsDatabase {
  prepare(sql: string): SqlJsStatement;
}

interface SqlJsStatic {
  Database: new (data?: Uint8Array) => SqlJsDatabase;
}

declare function initSqlJs(config: {
  locateFile(file: string): string;
}): Promise<SqlJsStatic>;