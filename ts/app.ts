// Helper for required page elements: verifies both presence and element subclass.
function requireEl<T extends HTMLElement>(id: string, ctor: abstract new () => T): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required element #${id}`);
  }
  if (!(el instanceof ctor)) {
    throw new Error(`Element #${id} is not a ${ctor.name}`);
  }
  return el;
}

// Mini script to get the copyright year.
requireEl("site-copyright-year", HTMLSpanElement).textContent = String(
  new Date().getFullYear()
);

// --- 2. Elements and page state ---
const PAGE_SIZE = 50;

const form = requireEl("search-form", HTMLFormElement);
const input = requireEl("q", HTMLInputElement);
const statusEl = requireEl("status", HTMLParagraphElement);
const browseEl = requireEl("browse", HTMLDetailsElement);
const poetTreeEl = requireEl("poet-tree", HTMLDivElement);
const resultsEl = requireEl("results", HTMLDivElement);
const moreBtn = requireEl("more", HTMLButtonElement);
const themeBtn = requireEl("theme-toggle", HTMLButtonElement);

//====================================================
// 2b. Theme toggle (Auto -> Light -> Dark -> Auto)
//====================================================
type ThemeMode = "auto" | "light" | "dark";

const THEME_KEY = "theme";
const THEME_NAMES: Record<ThemeMode, string> = {
  auto: "Auto",
  light: "Light",
  dark: "Dark",
};

function nextTheme(mode: ThemeMode): ThemeMode {
  switch (mode) {
    case "auto":
      return "light";
    case "light":
      return "dark";
    case "dark":
      return "auto";
  }
}

function getSavedTheme(): ThemeMode {
  try {
    const val = localStorage.getItem(THEME_KEY);
    return val === "light" || val === "dark" ? val : "auto";
  } catch {
    return "auto";
  }
}

// Keep in-memory state so cycling still works if localStorage is blocked.
let currentTheme: ThemeMode = getSavedTheme();

function applyTheme(mode: ThemeMode): void {
  if (mode === "light" || mode === "dark") {
    document.documentElement.dataset.theme = mode;
  } else {
    delete document.documentElement.dataset.theme;
  }
  const next = nextTheme(mode);
  themeBtn.textContent = `Theme: ${THEME_NAMES[mode]}`;
  themeBtn.setAttribute(
    "aria-label",
    `Theme: ${THEME_NAMES[mode]}. Switch to ${THEME_NAMES[next]}.`
  );
}

applyTheme(currentTheme);
themeBtn.hidden = false;

themeBtn.addEventListener("click", function () {
  const next = nextTheme(currentTheme);
  currentTheme = next;
  try {
    if (next === "auto") {
      localStorage.removeItem(THEME_KEY);
    } else {
      localStorage.setItem(THEME_KEY, next);
    }
  } catch {
    // Storage unavailable; keep the choice in memory for this tab.
  }
  applyTheme(next);
});

window.addEventListener("storage", function (event: StorageEvent) {
  if (event.key === THEME_KEY || event.key === null) {
    currentTheme = getSavedTheme();
    applyTheme(currentTheme);
  }
});

let workerReady = false;
// Track hard load failures so later form submits don't overwrite the error
// with "Still loading index; search queued...".
let workerFailed = false;
let workerError = "";
let currentQuery = "";
let currentOffset = 0;
let readyStatusText = "Loading index...";
// Track query string separately so hash-only Back/Forward skips re-querying.
let lastSearch = window.location.search;
// Monotonic ID attached to every search/poet request so out-of-order worker
// replies from superseded actions are silently ignored.
let latestRequestId = 0;

// --- 3. Check the address bar for an initial ?poet=... or ?q=... ---
// Lets shared/bookmarked links auto-run once the worker finishes loading.
// ?poet= wins if both query parameters appear; leave #q blank in that case
// so the input box does not imply a text filter is active.
const urlParams = new URLSearchParams(window.location.search);
let pendingPoet = (urlParams.get("poet") || "").trim();
let pendingQuery = pendingPoet ? "" : (urlParams.get("q") || "").trim();
if (pendingQuery) {
  input.value = pendingQuery;
}

// --- 4. Start the background Web Worker ---
const worker = new Worker("./search.worker.js");

function sendToWorker(msg: WorkerInMessage): void {
  worker.postMessage(msg);
}

// --- 5. Text-escaping and highlight helpers ---
function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// Escape poem text FIRST, then convert \u0001/\u0002 sentinels into <mark> tags
// so stray angle brackets in poem text can never inject HTML.
function highlightHtml(text: string): string {
  return escapeHtml(text)
    .replaceAll("\u0001", "<mark>")
    .replaceAll("\u0002", "</mark>");
}

// --- 6. Rendering helpers ---
function makeResultHtml(item: SearchResultRow): string {
  const datesText = item.dates ? ` (${escapeHtml(item.dates)})` : "";
  const idAttr = escapeHtml(`${item.poet_id}/${item.poem_id}`);
  const idHash = `${encodeURIComponent(item.poet_id)}/${encodeURIComponent(item.poem_id)}`;

  return `
    <article id="${idAttr}">
      <p>
        <strong>${highlightHtml(item.title_hl)}</strong> &mdash; ${highlightHtml(item.poet_hl)}${datesText}
        <small class="poem-actions">[<a href="#${idHash}">link</a>] [<button type="button" class="print-btn" aria-label="Print poem">print</button>]</small>
      </p>
      <pre class="result-snippet">${highlightHtml(item.snippet)}</pre>
      <details>
        <summary>Read full poem</summary>
        <pre>${escapeHtml(item.text)}</pre>
      </details>
      <hr>
    </article>
  `;
}

// Group the worker's pre-sorted poetList by folder letter using Map (which
// preserves SQLite's ORDER BY letter, poet order).
function renderPoetTree(poetList: PoetSummary[]): void {
  const groups = new Map<string, PoetSummary[]>();
  for (const p of poetList) {
    let list = groups.get(p.letter);
    if (!list) {
      list = [];
      groups.set(p.letter, list);
    }
    list.push(p);
  }

  if (groups.size === 0) {
    poetTreeEl.innerHTML = "<p>No poets found.</p>";
    return;
  }

  let html = "";
  for (const [letter, poets] of groups) {
    let items = "";
    for (const p of poets) {
      const datesText = p.dates ? ` (${escapeHtml(p.dates)})` : "";
      const href = `?poet=${encodeURIComponent(p.poet_id)}`;
      items += `<li><a href="${href}" data-poet="${escapeHtml(p.poet_id)}">${escapeHtml(p.poet)}</a>${datesText} [${p.count}]</li>`;
    }
    html += `<details><summary>${escapeHtml(letter)} (${poets.length})</summary><ul>${items}</ul></details>`;
  }
  poetTreeEl.innerHTML = html;
}

function makePoetPoemHtml(item: PoemRow): string {
  const datesText = item.dates ? ` (${escapeHtml(item.dates)})` : "";
  const idAttr = escapeHtml(`${item.poet_id}/${item.poem_id}`);
  const idHash = `${encodeURIComponent(item.poet_id)}/${encodeURIComponent(item.poem_id)}`;
  const title = item.title || "(Untitled)";

  return `
    <article id="${idAttr}">
      <p class="print-header">
        <strong>${escapeHtml(title)}</strong> &mdash; ${escapeHtml(item.poet)}${datesText}
      </p>
      <details>
        <summary>${escapeHtml(title)}</summary>
        <p class="poem-actions"><small>[<a href="#${idHash}">link</a>] [<button type="button" class="print-btn" aria-label="Print poem">print</button>]</small></p>
        <pre>${escapeHtml(item.text)}</pre>
      </details>
    </article>
  `;
}

function scrollToHashTarget(): void {
  if (window.location.hash.length <= 1) {
    return;
  }
  try {
    const targetId = decodeURIComponent(window.location.hash.slice(1));
    const target = document.getElementById(targetId);
    if (target) {
      const details = target.querySelector("details");
      if (details) {
        details.open = true;
      }
      target.scrollIntoView();
    }
  } catch {
    // Ignore malformed percent-encoding in the URL hash.
  }
}

// --- 7. Send search and poet-browse requests to the worker ---
function syncUrl(url: URL, pushHistory: boolean): void {
  if (pushHistory && url.href !== window.location.href) {
    window.history.pushState(null, "", url);
  } else {
    window.history.replaceState(null, "", url);
  }
  lastSearch = window.location.search;
}

interface RunSearchOptions {
  offset?: number;
  clearHash?: boolean;
  pushHistory?: boolean;
}

function runSearch(
  rawQuery: string,
  { offset = 0, clearHash = false, pushHistory = true }: RunSearchOptions
): void {
  const q = rawQuery.trim();
  if (!q) {
    return;
  }

  currentQuery = q;
  currentOffset = offset;

  if (offset === 0) {
    const url = new URL(window.location.href);
    url.searchParams.set("q", q);
    url.searchParams.delete("poet");
    if (clearHash) {
      url.hash = "";
    }
    syncUrl(url, pushHistory);
  }

  if (workerFailed) {
    statusEl.textContent = `Error: ${workerError} (reload the page to retry)`;
    return;
  }

  if (!workerReady) {
    pendingQuery = q;
    pendingPoet = "";
    statusEl.textContent = "Still loading index; search queued...";
    return;
  }

  moreBtn.hidden = true;
  const requestId = ++latestRequestId;
  sendToWorker({
    type: "search",
    id: requestId,
    q,
    limit: PAGE_SIZE,
    offset,
  });
}

function runPoetBrowse(poetId: string, clearHash: boolean, pushHistory = true): void {
  const id = poetId.trim();
  if (!id) {
    return;
  }

  currentQuery = "";
  currentOffset = 0;

  const url = new URL(window.location.href);
  url.searchParams.set("poet", id);
  url.searchParams.delete("q");
  if (clearHash) {
    url.hash = "";
  }
  syncUrl(url, pushHistory);

  if (workerFailed) {
    statusEl.textContent = `Error: ${workerError} (reload the page to retry)`;
    return;
  }

  if (!workerReady) {
    pendingPoet = id;
    pendingQuery = "";
    statusEl.textContent = "Still loading index; poet view queued...";
    return;
  }

  moreBtn.hidden = true;
  const requestId = ++latestRequestId;
  sendToWorker({
    type: "poet",
    id: requestId,
    poet_id: id,
  });
}

// --- 8. Wire up form submit, "Show more", and poet-tree clicks ---
form.addEventListener("submit", function (event: SubmitEvent) {
  event.preventDefault();
  runSearch(input.value, { clearHash: true });
});

moreBtn.addEventListener("click", function () {
  runSearch(currentQuery, { offset: currentOffset + PAGE_SIZE });
});

// Restore DOM on `afterprint` (not `finally`) so async print previews capture the isolated DOM.
let activePrintCleanup: (() => void) | null = null;

function printPoem(article: HTMLElement): void {
  if (activePrintCleanup) {
    activePrintCleanup();
  }

  const details = article.querySelector("details");
  const wasOpen = details ? details.open : false;

  if (details) {
    details.open = true;
  }
  document.body.classList.add("printing-poem");
  article.classList.add("print-target");

  function cleanup(): void {
    window.removeEventListener("afterprint", cleanup);
    document.body.classList.remove("printing-poem");
    article.classList.remove("print-target");
    if (details) {
      details.open = wasOpen;
    }
    activePrintCleanup = null;
  }

  activePrintCleanup = cleanup;
  window.addEventListener("afterprint", cleanup);
  window.print();
}

resultsEl.addEventListener("click", function (event: MouseEvent) {
  if (!(event.target instanceof Element)) {
    throw new Error("Expected click event target to be an Element.");
  }
  const btn = event.target.closest("button.print-btn");
  if (!btn) {
    return;
  }
  const article = btn.closest<HTMLElement>("article");
  if (!article) {
    throw new Error("Print button is not inside an <article> element.");
  }
  printPoem(article);
});

poetTreeEl.addEventListener("click", function (event: MouseEvent) {
  if (!(event.target instanceof Element)) {
    throw new Error("Expected click event target to be an Element.");
  }
  const link = event.target.closest<HTMLAnchorElement>("a[data-poet]");
  if (!link) {
    return;
  }
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
    return;
  }
  event.preventDefault();
  const poetId = link.dataset.poet;
  if (!poetId) {
    throw new Error("Clicked poet link is missing a non-empty data-poet attribute.");
  }
  browseEl.open = false;
  runPoetBrowse(poetId, true);
});

window.addEventListener("popstate", function () {
  if (window.location.search === lastSearch) {
    return;
  }
  lastSearch = window.location.search;
  browseEl.open = false;

  const params = new URLSearchParams(window.location.search);
  const poetId = (params.get("poet") || "").trim();
  const q = poetId ? "" : (params.get("q") || "").trim();

  if (poetId) {
    runPoetBrowse(poetId, false, false);
  } else if (q) {
    input.value = q;
    runSearch(q, { pushHistory: false });
  } else {
    latestRequestId++;
    currentQuery = "";
    currentOffset = 0;
    pendingPoet = "";
    pendingQuery = "";
    input.value = "";
    resultsEl.innerHTML = "";
    moreBtn.hidden = true;
    statusEl.textContent = workerFailed
      ? `Error: ${workerError} (reload the page to retry)`
      : readyStatusText;
  }
});

// --- 9. Handle worker messages and hard crashes ---
function handleUnknownMessage(msg: never): never {
  const type = (msg as { type?: unknown }).type;
  const text = `Unknown worker message type: ${String(type)}`;
  statusEl.textContent = text;
  throw new Error(text);
}

worker.addEventListener("error", function (event: ErrorEvent) {
  const detail = event.message || "failed to load or run search.worker.js";
  workerFailed = true;
  workerError = detail;
  statusEl.textContent = `Worker error: ${detail}`;
});

worker.addEventListener("message", function (event: MessageEvent<unknown>) {
  const raw = event.data;
  if (typeof raw !== "object" || raw === null || !("type" in raw) || typeof raw.type !== "string") {
    const text = "Worker sent a malformed message (missing string type).";
    statusEl.textContent = `Worker error: ${text}`;
    throw new Error(text);
  }

  const data = raw as WorkerOutMessage;
  switch (data.type) {
    case "progress":
      statusEl.textContent = data.text;
      return;

    case "ready": {
      if (!Array.isArray(data.poetList)) {
        const text = "Worker 'ready' message is missing poetList array.";
        statusEl.textContent = `Worker error: ${text}`;
        throw new Error(text);
      }
      workerReady = true;
      readyStatusText = `Ready: ${data.poems.toLocaleString()} poems by ${data.poets.toLocaleString()} poets.`;
      statusEl.textContent = readyStatusText;
      renderPoetTree(data.poetList);

      if (pendingPoet) {
        const poetId = pendingPoet;
        pendingPoet = "";
        runPoetBrowse(poetId, false, false);
      } else if (pendingQuery) {
        const queryNow = pendingQuery;
        pendingQuery = "";
        runSearch(queryNow, { pushHistory: false });
      }
      return;
    }

    case "error":
      if (data.id !== undefined && data.id !== latestRequestId) {
        return;
      }
      if (!workerReady) {
        workerFailed = true;
        workerError = data.message;
      }
      statusEl.textContent = `Error: ${data.message}`;
      return;

    case "results": {
      if (data.id !== latestRequestId) {
        return;
      }

      let html = "";
      for (const item of data.rows) {
        html += makeResultHtml(item);
      }

      if (data.offset === 0) {
        resultsEl.innerHTML = html || "<p>No matches found.</p>";
        scrollToHashTarget();
      } else {
        resultsEl.insertAdjacentHTML("beforeend", html);
      }

      const shown = Math.min(data.offset + data.rows.length, data.total);
      statusEl.textContent = `Showing ${shown} of ${data.total} result(s) for: ${data.q}`;
      moreBtn.hidden = shown >= data.total;
      return;
    }

    case "poet_results": {
      if (data.id !== latestRequestId) {
        return;
      }

      if (data.rows.length === 0) {
        resultsEl.innerHTML = `<p>No poems found for poet: ${escapeHtml(data.poet_id)}</p>`;
        statusEl.textContent = `No poet found for: ${data.poet_id}`;
        moreBtn.hidden = true;
        return;
      }

      const datesText = data.dates ? ` (${escapeHtml(data.dates)})` : "";
      let html = `<h2>${escapeHtml(data.poet)}${datesText}</h2>`;
      for (const item of data.rows) {
        html += makePoetPoemHtml(item);
      }

      resultsEl.innerHTML = html;
      scrollToHashTarget();
      statusEl.textContent = `Showing ${data.rows.length} poem(s) by ${data.poet}${data.dates ? ` (${data.dates})` : ""}.`;
      moreBtn.hidden = true;
      return;
    }

    default:
      handleUnknownMessage(data);
  }
});