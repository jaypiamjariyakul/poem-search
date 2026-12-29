
// Mini script to get the copyright year.
document.getElementById("site-copyright-year").textContent = String(new Date().getFullYear());

// --- 2. Elements and page state ---
const PAGE_SIZE = 50;

const form = document.getElementById("search-form");
const input = document.getElementById("q");
const statusEl = document.getElementById("status");
const browseEl = document.getElementById("browse");
const poetTreeEl = document.getElementById("poet-tree");
const resultsEl = document.getElementById("results");
const moreBtn = document.getElementById("more");
const themeBtn = document.getElementById("theme-toggle");

//====================================================
// 2b. Theme toggle (Auto -> Light -> Dark -> Auto)
//====================================================
const THEME_KEY = "theme";
const THEME_MODES = ["auto", "light", "dark"];
const THEME_NAMES = { auto: "Auto", light: "Light", dark: "Dark" };

function getSavedTheme() {
  try {
    const val = localStorage.getItem(THEME_KEY);
    return val === "light" || val === "dark" ? val : "auto";
  } catch {
    return "auto";
  }
}

// Keep in-memory state so cycling still works if localStorage is blocked.
let currentTheme = getSavedTheme();

function applyTheme(mode) {
  if (mode === "light" || mode === "dark") {
    document.documentElement.dataset.theme = mode;
  } else {
    delete document.documentElement.dataset.theme;
  }
  const next = THEME_MODES[(THEME_MODES.indexOf(mode) + 1) % THEME_MODES.length];
  themeBtn.textContent = `Theme: ${THEME_NAMES[mode]}`;
  themeBtn.setAttribute(
    "aria-label",
    `Theme: ${THEME_NAMES[mode]}. Switch to ${THEME_NAMES[next]}.`
  );
}

applyTheme(currentTheme);
themeBtn.hidden = false;

themeBtn.addEventListener("click", function () {
  const next = THEME_MODES[(THEME_MODES.indexOf(currentTheme) + 1) % THEME_MODES.length];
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

window.addEventListener("storage", function (event) {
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


// --- 5. Text-escaping and highlight helpers ---
function escapeHtml(text) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// Escape poem text FIRST, then convert \u0001/\u0002 sentinels into <mark> tags
// so stray angle brackets in poem text can never inject HTML.
function highlightHtml(text) {
  return escapeHtml(text)
    .replaceAll("\u0001", "<mark>")
    .replaceAll("\u0002", "</mark>");
}


// --- 6. Rendering helpers ---
// Search hit card: shows highlighted title/poet, matched snippet, and a
// collapsed full-text disclosure.
function makeResultHtml(item) {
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
// preserves SQLite's ORDER BY letter, poet order). Real ?poet=... anchors
// keep middle-click / open-in-new-tab working natively while plain clicks
// get intercepted below to query the in-memory worker directly.
function renderPoetTree(poetList) {
  const groups = new Map();
  for (const p of poetList) {
    if (!groups.has(p.letter)) {
      groups.set(p.letter, []);
    }
    groups.get(p.letter).push(p);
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

// Per-poet browse entry: omits snippets since there is no search match and
// collapses every poem to just its title (falling back to "(Untitled)").
// [link] sits inside <details> above <pre> rather than inside <summary> so
// clicking it doesn't awkwardly toggle the disclosure in browsers.
function makePoetPoemHtml(item) {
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

// After initial search or poet results render, honor a #poet/poem deep link
// by expanding its <details> block and scrolling it into view.
function scrollToHashTarget() {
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
function syncUrl(url, pushHistory) {
  if (pushHistory && url.href !== window.location.href) {
    window.history.pushState(null, "", url);
  } else {
    window.history.replaceState(null, "", url);
  }
  lastSearch = window.location.search;
}

function runSearch(rawQuery, {
  offset      = 0,
  clearHash   = false,
  pushHistory = true
}) {
  const q = rawQuery.trim();
  if (!q) {
    return;
  }

  currentQuery = q;
  currentOffset = offset;

  // Sync the URL on a fresh search (remove ?poet= so the address bar matches
  // what's on screen). Only clear #... on user-triggered searches so initial
  // ?q=...#poet/poem links still jump to the target poem.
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

  // If the user submits before loading finishes, queue this search and drop
  // any queued initial ?poet= view.
  if (!workerReady) {
    pendingQuery = q;
    pendingPoet = "";
    statusEl.textContent = "Still loading index; search queued...";
    return;
  }

  moreBtn.hidden = true;
  const requestId = ++latestRequestId;
  worker.postMessage({
    type: "search",
    id: requestId,
    q: q,
    limit: PAGE_SIZE,
    offset: offset,
  });
}

// Request all poems for one poet directly by `poet_id`. Leaves whatever is
// typed in `#q` alone so users don't lose an in-progress search query.
function runPoetBrowse(poetId, clearHash, pushHistory = true) {
  const id = poetId.trim();
  if (!id) {
    return;
  }

  // Clear search pagination state so "Show more" cannot reuse an old query.
  currentQuery = "";
  currentOffset = 0;

  // Switch the URL to ?poet=<id> and drop ?q=; keep #... on initial deep links.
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

  // If triggered before the worker finishes loading, replace any queued search.
  if (!workerReady) {
    pendingPoet = id;
    pendingQuery = "";
    statusEl.textContent = "Still loading index; poet view queued...";
    return;
  }

  moreBtn.hidden = true;
  const requestId = ++latestRequestId;
  worker.postMessage({
    type: "poet",
    id: requestId,
    poet_id: id,
  });
}


// --- 8. Wire up form submit, "Show more", and poet-tree clicks ---
form.addEventListener("submit", function (event) {
  event.preventDefault();
  runSearch(input.value, { clearHash : true });
});

moreBtn.addEventListener("click", function () {
  runSearch(currentQuery, { offset : (currentOffset + PAGE_SIZE) });
});

// Single-poem print helper: temporarily expands the poem, isolates it via
// body.printing-poem, and restores everything on `afterprint` (not `finally`,
// so browsers with async print previews capture the isolated DOM).
let activePrintCleanup = null;

function printPoem(article) {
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

  function cleanup() {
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

// Delegated listener so appended "Show more" results work without rebinding.
resultsEl.addEventListener("click", function (event) {
  const btn = event.target.closest("button.print-btn");
  if (!btn) {
    return;
  }
  const article = btn.closest("article");
  if (article) {
    printPoem(article);
  }
});


// Single delegated listener handles all poet links inside the browse tree.
poetTreeEl.addEventListener("click", function (event) {
  const link = event.target.closest("a[data-poet]");
  if (!link) {
    return;
  }
  // Let modified or non-primary clicks (e.g. Ctrl/Cmd/middle-click) open
  // ?poet=... in a new tab/window using the browser's default link behavior.
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
    return;
  }
  event.preventDefault();
  // Collapse the outer directory to show the selected poet immediately; any
  // expanded letter folders stay open if the user reopens "Browse by poet".
  browseEl.open = false;
  runPoetBrowse(link.dataset.poet, true);
});

// Replay ?poet=, ?q=, or clean home state on browser Back/Forward.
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
    runSearch(q, { pushHistory : false });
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
worker.addEventListener("error", function (event) {
  const detail = event.message || "failed to load or run search.worker.js";
  workerFailed = true;
  workerError = detail;
  statusEl.textContent = `Worker error: ${detail}`;
});

worker.addEventListener("message", function (event) {
  const data = event.data;

  if (data.type === "progress") {
    statusEl.textContent = data.text;
    return;
  }

  if (data.type === "ready") {
    workerReady = true;
    readyStatusText = `Ready: ${data.poems.toLocaleString()} poems by ${data.poets.toLocaleString()} poets.`;
    statusEl.textContent = readyStatusText;
    // Populate the A-Z tree immediately, then execute whichever initial URL
    // action was queued (?poet= takes priority over ?q=). Pass clearHash=false
    // so #poet/poem deep links survive the initial render.
    renderPoetTree(data.poetList || []);

    if (pendingPoet) {
      const poetId = pendingPoet;
      pendingPoet = "";
      runPoetBrowse(poetId, false, false);
    } else if (pendingQuery) {
      const queryNow = pendingQuery;
      pendingQuery = "";
      runSearch(queryNow, {pushHistory : false});
    }
    return;
  }

  if (data.type === "error") {
    // Ignore errors from superseded search or poet requests.
    if (data.id !== undefined && data.id !== latestRequestId) {
      return;
    }
    if (!workerReady) {
      workerFailed = true;
      workerError = data.message;
    }
    statusEl.textContent = `Error: ${data.message}`;
    return;
  }

  if (data.type === "results") {
    // Ignore out-of-order responses from earlier requests.
    if (data.id !== undefined && data.id !== latestRequestId) {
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
      // Append without rebuilding existing DOM so open <details> stay open.
      resultsEl.insertAdjacentHTML("beforeend", html);
    }

    const shown = Math.min(data.offset + data.rows.length, data.total);
    statusEl.textContent = `Showing ${shown} of ${data.total} result(s) for: ${data.q}`;
    moreBtn.hidden = shown >= data.total;
    return;
  }

  if (data.type === "poet_results") {
    // Ignore stale poet responses if the user started a search or clicked another poet.
    if (data.id !== undefined && data.id !== latestRequestId) {
      return;
    }

    // Unknown ?poet= slug: show a clear empty state instead of a blank screen.
    if (data.rows.length === 0) {
      resultsEl.innerHTML = `<p>No poems found for poet: ${escapeHtml(data.poet_id)}</p>`;
      statusEl.textContent = `No poet found for: ${data.poet_id}`;
      moreBtn.hidden = true;
      return;
    }

    // Render the poet heading plus a collapsed <details> entry for every poem,
    // expand/scroll to any #poet/poem hash target, and keep "Show more" hidden
    // because all poems for a poet are loaded in one shot.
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

  statusEl.textContent = `Unknown worker message type: ${data.type}`;
});