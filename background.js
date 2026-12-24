/**
 * On toolbar click (current window):
 * 1. Snapshot for undo (60s).
 * 2. Close URL duplicates using configurable normalization rules.
 * 3. Close finished work: Done Jira issue tabs, closed/merged GitHub PR tabs.
 * 4. Sort unpinned: hostname → path → title.
 *
 * Live (optional): tabs whose URL/title name a Jira key move into that
 * ticket’s window (create window if needed). Chrome cannot rename OS titles.
 *
 * Undo: Ctrl/Cmd+Shift+Y while badge shows "U".
 * Options: right-click extension → Options.
 */

importScripts(
  "common.js",
  "lib/lock.js",
  "lib/plan.js",
  "lib/cleanup.js",
  "lib/focus.js"
);

const UNDO_TTL_MS = 60_000;
/** windowId → undo snapshot (one per window; Sort-all sorts many at once) */
const STORAGE_KEY = "undo_snapshots";
const TICKET_WINDOWS_KEY = "ticket_windows";
/** v2: links are one hop only (v1 entries chained through epic links). */
const FAMILY_CACHE_KEY = "jira_family_cache_v2";
const LEGACY_FAMILY_CACHE_KEY = "jira_family_cache";
/** windowId → { title, key } — fixed Dock/window name while that family window lives */
const PINNED_WINDOW_TITLES_KEY = "pinned_window_titles";
const ROUTE_DEBOUNCE_MS = 400;
/** Hard stop for one Sort-all run so the toast can never spin for hours. */
const SORT_ALL_BUDGET_MS = 5 * 60_000;
const EMPTY_WINDOW_CLEANUP_MS = 800;
const FAMILY_CACHE_TTL_MS = 10 * 60_000;
/**
 * Older family entries are still used for the instant early move (and
 * refreshed in the background); the route after load still re-checks fresh.
 */
const FAMILY_CACHE_STALE_OK_MS = 7 * 24 * 60 * 60_000;
/** Early move: how long to wait for Jira when the family is not cached. */
const EARLY_LOOKUP_BUDGET_MS = 2500;
const FAMILY_CACHE_MAX_ENTRIES = 500;
/** Skip live routing + title pin storms while a bulk sort runs */
let suppressLiveWork = false;
/** @type {Map<number, ReturnType<typeof setTimeout>>} */
const routeTimers = new Map();
/** @type {ReturnType<typeof setTimeout> | null} */
let emptyWindowCleanupTimer = null;
/** nested beginWorking/endWorking */
let workingDepth = 0;
let workingPulseStep = 0;
/** @type {ReturnType<typeof setInterval> | null} */
let workingPulseTimer = null;
/** tab id that shows the sticky thinking toast */
let thinkingToastTabId = null;
/** tabIds currently being moved — ignore their onUpdated noise */
const routingTabIds = new Set();
/** How long to ignore onUpdated after we move a tab (ms) */
const ROUTING_IGNORE_MS = 2500;
/** @type {Map<string, Promise<JiraIssueRelations>>} */
const issueRelationInflight = new Map();

/** Mutex: sort vs live route never move tabs at the same time */
const opLock = createOpLock();
/** Preferred window to focus after arrange (user's starter window) */
let arrangeFocusWindowId = null;

// Sticky tab + self-change window live in lib/focus.js (focusState singleton).
const {
  setStickyUserTab,
  getStickyUserTabId,
  clearStickyUserTab,
  markSelfChange,
  shouldAcceptUserActivation,
} = focusState;

/**
 * Ignore tab onUpdated/onCreated routing briefly after we move it.
 * @param {number} tabId
 */
function markRoutingTab(tabId) {
  if (tabId == null) {
    return;
  }
  routingTabIds.add(tabId);
  setTimeout(() => routingTabIds.delete(tabId), ROUTING_IGNORE_MS);
}

function domainKey(url) {
  if (!url) {
    return "~";
  }
  try {
    const u = new URL(url);
    if (u.protocol === "http:" || u.protocol === "https:") {
      return u.hostname.toLowerCase();
    }
  } catch (_) {
    // ignore
  }
  return "~";
}

function pathKey(url) {
  if (!url) {
    return "";
  }
  try {
    const u = new URL(url);
    if (u.protocol === "http:" || u.protocol === "https:") {
      return (u.pathname + u.search).toLowerCase();
    }
  } catch (_) {
    // ignore
  }
  return "";
}

function tabSnapshot(tab) {
  return {
    url: tab.url || "",
    index: tab.index,
    pinned: Boolean(tab.pinned),
    active: Boolean(tab.active),
  };
}

function compareTabs(a, b) {
  const da = domainKey(a.url);
  const db = domainKey(b.url);
  if (da !== db) {
    return da.localeCompare(db);
  }
  const pa = pathKey(a.url);
  const pb = pathKey(b.url);
  if (pa !== pb) {
    return pa.localeCompare(pb);
  }
  const ta = (a.title || "").toLowerCase();
  const tb = (b.title || "").toLowerCase();
  if (ta !== tb) {
    return ta.localeCompare(tb);
  }
  return a.index - b.index;
}

/**
 * Prefer active tab, else shorter URL (no trailing slash / fewer junk params),
 * else leftmost.
 * @param {chrome.tabs.Tab[]} unpinned
 * @param {number | undefined} activeTabId
 * @returns {chrome.tabs.Tab}
 */
function pickKeepTab(unpinned, activeTabId) {
  const active = unpinned.find((t) => t.id === activeTabId);
  if (active) {
    return active;
  }
  return unpinned.reduce((best, t) => {
    const a = best.url || "";
    const b = t.url || "";
    if (b.length !== a.length) {
      return b.length < a.length ? t : best;
    }
    return t.index < best.index ? t : best;
  });
}

/**
 * Close duplicate tabs by normalized key under dedupe settings.
 * Never closes pinned. Returns closed-tab snapshots for undo.
 * @param {chrome.tabs.Tab[]} tabs
 * @param {number | undefined} activeTabId
 * @param {DedupeSettings} settings
 * @returns {Promise<{ closed: object[], entries: { reason: string, label: string }[] }>}
 */
async function closeNormalizedUrlDuplicates(tabs, activeTabId, settings) {
  /** @type {Map<string, chrome.tabs.Tab[]>} */
  const byKey = new Map();

  for (const tab of tabs) {
    const url = tab.url;
    if (!url) {
      continue;
    }
    const key = normalizeUrlForDedupe(url, settings);
    const list = byKey.get(key);
    if (list) {
      list.push(tab);
    } else {
      byKey.set(key, [tab]);
    }
  }

  /** @type {chrome.tabs.Tab[]} */
  const toClose = [];

  for (const group of byKey.values()) {
    if (group.length < 2) {
      continue;
    }

    const pinned = group.filter((t) => t.pinned);
    const unpinned = group.filter((t) => !t.pinned);

    if (pinned.length > 0) {
      for (const t of unpinned) {
        toClose.push(t);
      }
      continue;
    }

    const keep = pickKeepTab(unpinned, activeTabId);
    for (const t of unpinned) {
      if (t.id !== keep.id) {
        toClose.push(t);
      }
    }
  }

  if (toClose.length === 0) {
    return { closed: [], entries: [] };
  }

  const ids = toClose.map((t) => t.id).filter((id) => id != null);
  const closed = toClose.map(tabSnapshot);
  const entries = toClose.map((t) => closedEntry(t, "Duplicate"));
  markSelfChange();
  await chrome.tabs.remove(ids);
  return { closed, entries };
}

async function clearUndoBadge(windowId) {
  try {
    await chrome.action.setBadgeText({ text: "", windowId });
  } catch (_) {
    await chrome.action.setBadgeText({ text: "" });
  }
}

async function setUndoBadge(windowId) {
  try {
    await chrome.action.setBadgeBackgroundColor({ color: "#20788C", windowId });
    await chrome.action.setBadgeText({ text: "U", windowId });
  } catch (_) {
    await chrome.action.setBadgeBackgroundColor({ color: "#20788C" });
    await chrome.action.setBadgeText({ text: "U" });
  }
}

/**
 * @returns {Promise<Record<string, any>>} windowId → snapshot
 */
async function loadUndoSnapshots() {
  const data = await chrome.storage.session.get(STORAGE_KEY);
  const map = data[STORAGE_KEY];
  return map && typeof map === "object" ? map : {};
}

/**
 * Drop expired snapshots (and their "U" badges).
 * @returns {Promise<Record<string, any>>}
 */
async function pruneUndoSnapshots() {
  const map = await loadUndoSnapshots();
  const now = Date.now();
  let changed = false;
  for (const [id, snap] of Object.entries(map)) {
    if (!snap || now > snap.expiresAt) {
      delete map[id];
      changed = true;
      await clearUndoBadge(Number(id));
    }
  }
  if (changed) {
    await chrome.storage.session.set({ [STORAGE_KEY]: map });
  }
  return map;
}

/**
 * One snapshot per window. A single shared slot meant Sort-all (which sorts
 * every window in parallel) kept only whichever window finished last.
 */
async function saveUndoSnapshot(snapshot) {
  const map = await pruneUndoSnapshots();
  map[String(snapshot.windowId)] = snapshot;
  await chrome.storage.session.set({ [STORAGE_KEY]: map });
  await setUndoBadge(snapshot.windowId);
  const alarmName = `clear-undo:${snapshot.windowId}`;
  await chrome.alarms.clear(alarmName);
  await chrome.alarms.create(alarmName, {
    when: snapshot.expiresAt,
  });
}

/**
 * This window's snapshot, else the most recent one (restored into ITS window).
 * @param {number | null | undefined} preferredWindowId
 */
async function getUndoSnapshot(preferredWindowId) {
  const map = await pruneUndoSnapshots();
  if (preferredWindowId != null && map[String(preferredWindowId)]) {
    return map[String(preferredWindowId)];
  }
  let newest = null;
  for (const snap of Object.values(map)) {
    if (!newest || snap.expiresAt > newest.expiresAt) {
      newest = snap;
    }
  }
  return newest;
}

async function clearUndoSnapshot(windowId) {
  const map = await loadUndoSnapshots();
  if (map[String(windowId)]) {
    delete map[String(windowId)];
    await chrome.storage.session.set({ [STORAGE_KEY]: map });
  }
  await chrome.alarms.clear(`clear-undo:${windowId}`);
  await clearUndoBadge(windowId);
}

async function undoLastRun(preferredWindowId) {
  const snap = await getUndoSnapshot(preferredWindowId);
  if (!snap) {
    console.info("No undo available");
    return false;
  }

  // Restore into the window that was sorted — not whichever window has focus
  // when the shortcut is pressed. Only if that window is gone, reopen the
  // closed tabs in the current window (and leave its tab order alone).
  let windowId = snap.windowId;
  let sameWindow = true;
  try {
    await chrome.windows.get(windowId);
  } catch (_) {
    windowId = preferredWindowId ?? windowId;
    sameWindow = false;
  }

  const closed = [...(snap.closed || [])].sort((a, b) => a.index - b.index);
  // Tabs we reopen are not new user tabs: no early route / switch-to-existing.
  undoRestoreUntil = Date.now() + 2000;
  for (const t of closed) {
    if (!t.url) {
      continue;
    }
    try {
      await chrome.tabs.create({
        windowId,
        url: t.url,
        active: false,
        pinned: Boolean(t.pinned),
        index: Math.max(0, t.index),
      });
    } catch (err) {
      console.warn("Undo recreate tab failed:", t.url, err);
    }
  }
  undoRestoreUntil = Date.now() + 500;

  const current = sameWindow ? await chrome.tabs.query({ windowId }) : [];
  /** @type {Map<string, chrome.tabs.Tab[]>} */
  const pool = new Map();
  for (const tab of current) {
    // Just-recreated tabs have no committed url yet — only pendingUrl.
    const key = tab.url || tab.pendingUrl || "";
    const list = pool.get(key);
    if (list) {
      list.push(tab);
    } else {
      pool.set(key, [tab]);
    }
  }

  const orderedIds = [];
  for (const desired of snap.order || []) {
    const key = desired.url || "";
    const list = pool.get(key);
    if (!list || list.length === 0) {
      continue;
    }
    let idx = list.findIndex((t) => Boolean(t.pinned) === Boolean(desired.pinned));
    if (idx < 0) {
      idx = 0;
    }
    const [picked] = list.splice(idx, 1);
    if (picked?.id != null) {
      orderedIds.push(picked.id);
    }
  }

  if (orderedIds.length) {
    markSelfChange();
    await chrome.tabs.move(orderedIds, { index: 0 });
  }

  const activeDesired = sameWindow ? (snap.order || []).find((t) => t.active) : null;
  if (activeDesired?.url) {
    const now = await chrome.tabs.query({ windowId });
    const match = now.find((t) => (t.url || t.pendingUrl) === activeDesired.url);
    if (match?.id != null) {
      try {
        await chrome.tabs.update(match.id, { active: true });
      } catch (_) {
        // ignore
      }
    }
  }

  await clearUndoSnapshot(snap.windowId);
  return true;
}

/**
 * @param {string} canonical
 * @param {number} number
 * @returns {Promise<"OPEN" | "CLOSED" | "MERGED" | "DRAFT" | null>}
 */
async function fetchGithubPullState(canonical, number) {
  const res = await fetch(canonical, {
    credentials: "include",
    redirect: "follow",
    signal: AbortSignal.timeout(8000),
    headers: { Accept: "text/html" },
  });
  if (!res.ok) {
    return null;
  }
  const html = await res.text();
  return githubPullStateFromHtml(html, number);
}

const PR_JIRA_KEYS_STORAGE = "pr_jira_keys";
/** A PR's head branch / ticket practically never changes. */
const PR_JIRA_KEY_TTL_MS = 30 * 24 * 60 * 60_000;
/** "No key found" can change (PR body edited) — re-check sooner. */
const PR_JIRA_KEY_MISS_TTL_MS = 10 * 60_000;

/**
 * @param {{ key: string | null, at: number } | null | undefined} entry
 * @returns {boolean}
 */
function prKeyEntryFresh(entry) {
  if (!entry) {
    return false;
  }
  const ttl = entry.key ? PR_JIRA_KEY_TTL_MS : PR_JIRA_KEY_MISS_TTL_MS;
  return Date.now() - (entry.at || 0) < ttl;
}
/** @type {Map<string, { key: string | null, at: number }>} */
const prJiraKeyMemory = new Map();
/** @type {Map<string, Promise<string | null>>} */
const prJiraKeyInflight = new Map();

/**
 * Cache-only Jira key for a GitHub PR canonical URL (no fetch).
 * @param {string} canonical
 * @returns {string | null}
 */
function prJiraKeyCached(canonical) {
  if (!canonical) {
    return null;
  }
  const mem = prJiraKeyMemory.get(canonical);
  if (prKeyEntryFresh(mem)) {
    return mem.key;
  }
  return null;
}

/**
 * Persist PR → Jira key (including null = "no key found") for the TTL window.
 * @param {string} canonical
 * @param {string | null} key
 */
async function rememberPrJiraKey(canonical, key) {
  const entry = { key, at: Date.now() };
  prJiraKeyMemory.set(canonical, entry);
  try {
    const data = await chrome.storage.local.get(PR_JIRA_KEYS_STORAGE);
    const map =
      data[PR_JIRA_KEYS_STORAGE] && typeof data[PR_JIRA_KEYS_STORAGE] === "object"
        ? data[PR_JIRA_KEYS_STORAGE]
        : {};
    map[canonical] = entry;
    const entries = Object.entries(map);
    if (entries.length > 500) {
      entries.sort((a, b) => (a[1]?.at || 0) - (b[1]?.at || 0));
      const keep = Object.fromEntries(entries.slice(entries.length - 500));
      await chrome.storage.local.set({ [PR_JIRA_KEYS_STORAGE]: keep });
    } else {
      await chrome.storage.local.set({ [PR_JIRA_KEYS_STORAGE]: map });
    }
  } catch (_) {
    // ignore storage failures
  }
}

/**
 * Load a persisted PR → Jira key if still fresh.
 * @param {string} canonical
 * @returns {Promise<string | null | undefined>} undefined = miss
 */
async function loadPrJiraKey(canonical) {
  const memHit = prJiraKeyMemory.get(canonical);
  if (prKeyEntryFresh(memHit)) {
    return memHit.key;
  }
  try {
    const data = await chrome.storage.local.get(PR_JIRA_KEYS_STORAGE);
    const map = data[PR_JIRA_KEYS_STORAGE];
    const hit = map && typeof map === "object" ? map[canonical] : null;
    if (prKeyEntryFresh(hit)) {
      prJiraKeyMemory.set(canonical, { key: hit.key ?? null, at: hit.at });
      return hit.key ?? null;
    }
  } catch (_) {
    // ignore
  }
  return undefined;
}

/**
 * Fetch GitHub PR HTML and extract a Jira key from the branch / body.
 * @param {string} canonical
 * @returns {Promise<string | null>}
 */
async function fetchJiraKeyFromGithubPull(canonical) {
  const inflight = prJiraKeyInflight.get(canonical);
  if (inflight) {
    return inflight;
  }
  const pending = (async () => {
    const cached = await loadPrJiraKey(canonical);
    if (cached !== undefined) {
      return cached;
    }
    try {
      const res = await fetch(canonical, {
        credentials: "include",
        redirect: "follow",
        signal: AbortSignal.timeout(8000),
        headers: { Accept: "text/html" },
      });
      if (!res.ok) {
        return null;
      }
      // Signed out of the GitHub org (SSO / login page): not an answer — do not
      // remember "no ticket" for this PR.
      if (res.redirected && !githubPullIdentity(res.url || "")) {
        return null;
      }
      const html = await res.text();
      if (/<title>\s*Sign in to /i.test(html)) {
        return null;
      }
      const key = jiraKeyFromGithubPullHtml(html);
      await rememberPrJiraKey(canonical, key);
      return key;
    } catch (err) {
      console.warn("GitHub PR Jira key lookup failed:", canonical, err);
      return null;
    } finally {
      prJiraKeyInflight.delete(canonical);
    }
  })();
  prJiraKeyInflight.set(canonical, pending);
  return pending;
}

/**
 * Routing key for a tab: URL/title first; for GitHub PRs with no key in the
 * title, fetch the PR page and read the head branch / body (cached).
 * @param {chrome.tabs.Tab} tab
 * @param {{ fetch?: boolean }} [opts] fetch=false → cache-only for PR HTML
 * @returns {Promise<string | null>}
 */
async function routingKeyForTab(tab, opts) {
  const url = tab?.url || "";
  const title = tab?.title || "";
  const settings = await loadSettings();
  const projects = settings.jiraProjectKeys;
  const fromText = jiraKeyForRouting(url, title, { projects });
  if (fromText) {
    return fromText;
  }
  const identity = githubPullIdentity(url);
  if (!identity) {
    return null;
  }
  if (opts && opts.fetch === false) {
    const cached = await loadPrJiraKey(identity.canonical);
    return cached === undefined ? null : cached;
  }
  return fetchJiraKeyFromGithubPull(identity.canonical);
}

/**
 * Jira's address: from the first Jira tab, else the configured one ("" = unknown).
 * @param {chrome.tabs.Tab[]} tabs
 * @returns {string}
 */
function jiraOriginForTabs(tabs) {
  for (const tab of tabs) {
    const origin = jiraOriginFromUrl(tab.url || "");
    if (origin) {
      return origin;
    }
  }
  return defaultJiraOrigin();
}

/**
 * REST address of one issue. Self-hosted Jira only has version 2.
 * @param {string} origin
 * @param {string} key
 * @returns {string}
 */
function jiraIssueApi(origin, key) {
  const version = hostMatchesDomain(new URL(origin).hostname, "atlassian.net") ? 3 : 2;
  return `${origin}/rest/api/${version}/issue/${encodeURIComponent(key)}`;
}

/**
 * @param {string} origin
 * @param {string} key
 * @returns {Promise<boolean | null>} true when status category is done
 */
async function fetchJiraIssueIsDone(origin, key) {
  if (!origin) {
    return null;
  }
  const url = `${jiraIssueApi(origin, key)}?fields=status`;
  const res = await fetch(url, {
    credentials: "include",
    redirect: "follow",
    signal: AbortSignal.timeout(8000),
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    return null;
  }
  const data = await res.json();
  return data?.fields?.status?.statusCategory?.key === "done";
}

/**
 * Close unpinned tabs for finished Jira issues and closed/merged GitHub PRs.
 * Lookup failure leaves the tab open.
 *
 * @param {chrome.tabs.Tab[]} tabs
 * @param {DedupeSettings} settings
 * @returns {Promise<{ closed: object[], entries: { reason: string, label: string }[] }>}
 */
async function closeFinishedWorkTabs(tabs, settings) {
  if (!settings.closeClosedJira) {
    return { closed: [], entries: [] };
  }

  /** @type {Map<string, Promise<"OPEN" | "CLOSED" | "MERGED" | "DRAFT" | null>>} */
  const pullStates = new Map();
  /** @type {Map<string, Promise<boolean | null>>} */
  const jiraDone = new Map();

  /**
   * @param {{ canonical: string, number: number }} identity
   */
  function pullState(identity) {
    let pending = pullStates.get(identity.canonical);
    if (!pending) {
      pending = fetchGithubPullState(identity.canonical, identity.number).catch((err) => {
        console.warn("GitHub PR state lookup failed:", identity.canonical, err);
        return null;
      });
      pullStates.set(identity.canonical, pending);
    }
    return pending;
  }

  /**
   * @param {string} origin
   * @param {string} key
   */
  function issueIsDone(origin, key) {
    const cacheKey = `${origin} ${key}`;
    let pending = jiraDone.get(cacheKey);
    if (!pending) {
      pending = fetchJiraIssueIsDone(origin, key).catch((err) => {
        console.warn("Jira status lookup failed:", key, err);
        return null;
      });
      jiraDone.set(cacheKey, pending);
    }
    return pending;
  }

  /** @type {chrome.tabs.Tab[]} */
  const candidates = tabs.filter((t) => t.id != null && t.url && !t.pinned);
  /** @type {{ tab: chrome.tabs.Tab, reason: string }[]} */
  const toClose = [];

  await mapPool(candidates, 4, async (tab) => {
    const url = tab.url || "";
    const identity = githubPullIdentity(url);
    if (identity) {
      const state = await pullState(identity);
      if (state === "MERGED") {
        toClose.push({ tab, reason: "PR merged" });
        return;
      }
      if (state === "CLOSED") {
        toClose.push({ tab, reason: "PR closed" });
        return;
      }
    }

    const keys = jiraKeysForTab(url, tab.title || "");
    if (!keys.length) {
      return;
    }
    const origin = jiraOriginFromUrl(url) || defaultJiraOrigin();
    for (const key of keys) {
      if (await issueIsDone(origin, key)) {
        toClose.push({ tab, reason: `Jira ${key} done` });
        return;
      }
    }
  });

  if (!toClose.length) {
    return { closed: [], entries: [] };
  }

  const ids = toClose.map((item) => item.tab.id).filter((id) => id != null);
  const closed = toClose.map((item) => tabSnapshot(item.tab));
  const entries = toClose.map((item) => closedEntry(item.tab, item.reason));
  markSelfChange();
  await chrome.tabs.remove(ids);
  return { closed, entries };
}

/**
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<R>} fn
 * @returns {Promise<void>}
 */
async function mapPool(items, limit, fn) {
  let next = 0;
  const workers = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < items.length) {
        const i = next;
        next += 1;
        await fn(items[i]);
      }
    })
  );
}

const TOAST_MAX_LINES = 8;

/**
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function clipText(text, max) {
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, max - 1)}…`;
}

/**
 * @param {chrome.tabs.Tab} tab
 * @returns {string}
 */
function tabLabel(tab) {
  const title = (tab.title || "").replace(/\s+/g, " ").trim();
  if (title && !/^new tab$/i.test(title)) {
    return clipText(title, 88);
  }
  const url = tab.url || "";
  try {
    const u = new URL(url);
    const path = u.pathname === "/" ? "" : u.pathname;
    return clipText(`${u.hostname}${path}`, 88);
  } catch (_) {
    return clipText(url || "tab", 88);
  }
}

/**
 * @param {chrome.tabs.Tab} tab
 * @param {string} reason
 * @returns {{ reason: string, label: string }}
 */
function closedEntry(tab, reason) {
  return { reason, label: tabLabel(tab) };
}

/**
 * Tab still on screen after closes. Prefer the tab that was active at click.
 * @param {number} windowId
 * @param {number | undefined} preferredTabId
 * @returns {Promise<number | null>}
 */
async function toastTargetTabId(windowId, preferredTabId) {
  const tabs =
    windowId != null && windowId >= 0
      ? await chrome.tabs.query({ windowId })
      : await chrome.tabs.query({ active: true, currentWindow: true });
  const usable = tabs.filter((tab) => tab.id != null && /^https?:/i.test(tab.url || ""));
  const preferred = usable.find((tab) => tab.id === preferredTabId);
  if (preferred?.id != null) {
    return preferred.id;
  }
  const active = usable.find((tab) => tab.active);
  if (active?.id != null) {
    return active.id;
  }
  return usable[0]?.id ?? null;
}

/**
 * @param {number} tabId
 * @param {{ title: string, lines: { reason: string, label: string }[] }} payload
 * @returns {Promise<void>}
 */
async function deliverClosedToast(tabId, payload) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "closed-toast", payload });
    return;
  } catch (_) {
    // Tab was open before the content script existed. Inject once, then retry.
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["toast.js"],
  });
  await chrome.tabs.sendMessage(tabId, { type: "closed-toast", payload });
}

/**
 * @param {number} browserWindowId
 * @param {number | undefined} preferredTabId
 * @param {{ reason: string, label: string }[]} entries
 */
async function showClosedToast(browserWindowId, preferredTabId, entries) {
  if (!entries.length) {
    return;
  }
  const shown = entries.slice(0, TOAST_MAX_LINES);
  const extra = entries.length - shown.length;
  /** @type {{ reason: string, label: string }[]} */
  const lines = shown.map((entry) => ({ reason: entry.reason, label: entry.label }));
  if (extra > 0) {
    lines.push({ reason: "", label: `and ${extra} more` });
  }
  const payload = {
    title: `Closed ${entries.length} tab${entries.length === 1 ? "" : "s"}`,
    lines,
  };

  const tabId = await toastTargetTabId(browserWindowId, preferredTabId);
  if (tabId == null) {
    console.warn("Closed-tabs toast skipped: no http(s) tab left in the window");
    return;
  }
  try {
    await deliverClosedToast(tabId, payload);
  } catch (err) {
    console.warn("Closed-tabs toast failed:", err);
  }
}

async function sortTabsInWindow(windowId, activeTabId) {
  const settings = await loadSettings();
  let tabs = await chrome.tabs.query({ windowId });
  const orderBefore = tabs.map(tabSnapshot);

  const dupes = await closeNormalizedUrlDuplicates(tabs, activeTabId, settings);

  tabs = await chrome.tabs.query({ windowId });
  const finished = await closeFinishedWorkTabs(tabs, settings);
  const closed = [...dupes.closed, ...finished.closed];

  tabs = await chrome.tabs.query({ windowId });
  const pinned = tabs.filter((t) => t.pinned);
  const rest = tabs.filter((t) => !t.pinned);

  rest.sort(compareTabs);

  const ids = rest.map((t) => t.id).filter((id) => id != null);
  if (ids.length) {
    markSelfChange();
    await chrome.tabs.move(ids, { index: pinned.length });
  }

  await saveUndoSnapshot({
    windowId,
    expiresAt: Date.now() + UNDO_TTL_MS,
    order: orderBefore,
    closed,
  });

  await showClosedToast(windowId, activeTabId, [...dupes.entries, ...finished.entries]);
}

/**
 * @param {number} tabId
 * @param {string} type
 * @param {object} [payload]
 */
async function deliverToastMessage(tabId, type, payload) {
  try {
    await chrome.tabs.sendMessage(tabId, { type, payload });
    return;
  } catch (_) {
    // inject
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["toast.js"],
    });
    await chrome.tabs.sendMessage(tabId, { type, payload });
  } catch (err) {
    console.warn("Thinking toast deliver failed:", err);
  }
}

/**
 * @param {chrome.tabs.Tab | null | undefined} tab
 * @param {string} title
 * @param {string} detail
 */
async function beginWorking(tab, title, detail) {
  workingDepth += 1;
  suppressLiveWork = true;
  if (workingDepth !== 1) {
    if (thinkingToastTabId != null) {
      await deliverToastMessage(thinkingToastTabId, "thinking-status", { title, detail });
    }
    return;
  }

  workingPulseStep = 0;
  // ASCII-only: Chrome badge often drops non-ASCII / braille glyphs.
  const spin = ["|", "/", "-", "\\"];
  try {
    await chrome.action.setBadgeBackgroundColor({ color: "#C47B2C" });
    await chrome.action.setBadgeText({ text: spin[0] });
    await chrome.action.setTitle({ title: title || "Working…" });
  } catch (_) {
    // ignore
  }
  if (workingPulseTimer) {
    clearInterval(workingPulseTimer);
  }
  workingPulseTimer = setInterval(() => {
    if (workingDepth <= 0) {
      return;
    }
    workingPulseStep = (workingPulseStep + 1) % spin.length;
    chrome.action.setBadgeText({ text: spin[workingPulseStep] }).catch(() => {});
  }, 120);

  const tabId =
    tab?.id != null && /^https?:/i.test(tab.url || "")
      ? tab.id
      : await toastTargetTabId(tab?.windowId, tab?.id);
  thinkingToastTabId = tabId;
  if (tabId != null) {
    await deliverToastMessage(tabId, "thinking-toast", {
      title: title || "Working",
      detail: detail || "Sorting and routing tabs",
    });
  }
}

/**
 * @param {string} [title]
 * @param {string} [detail]
 */
async function updateWorking(title, detail) {
  if (workingDepth <= 0) {
    return;
  }
  try {
    await chrome.action.setTitle({ title: title || "Working…" });
  } catch (_) {
    // ignore
  }
  if (thinkingToastTabId != null) {
    await deliverToastMessage(thinkingToastTabId, "thinking-status", {
      title: title || "Working",
      detail: detail || "",
    });
  }
}

async function endWorking() {
  workingDepth = Math.max(0, workingDepth - 1);
  if (workingDepth > 0) {
    return;
  }
  suppressLiveWork = false;
  if (workingPulseTimer) {
    clearInterval(workingPulseTimer);
    workingPulseTimer = null;
  }
  try {
    await chrome.action.setBadgeText({ text: "" });
    await chrome.action.setTitle({
      title: "Sort this window (right-click for Sort all tabs)",
    });
  } catch (_) {
    // ignore
  }
  if (thinkingToastTabId != null) {
    await deliverToastMessage(thinkingToastTabId, "thinking-done", {});
    thinkingToastTabId = null;
  }
}

/**
 * Family key of a window: ticket map or our label tab ONLY. A tab group's
 * title is not enough — a group can land in any window (that is how personal
 * windows were adopted and swallowed).
 * @param {chrome.windows.Window} win
 * @param {Record<string, number>} map
 * @returns {Promise<string | null>}
 */
async function familyKeyForWindow(win, map) {
  if (win.id == null) {
    return null;
  }
  for (const [key, windowId] of Object.entries(map)) {
    if (windowId === win.id) {
      return key;
    }
  }
  const labelPath = chrome.runtime.getURL("label.html");
  for (const tab of win.tabs || []) {
    const url = tab.url || tab.pendingUrl || "";
    if (!url.startsWith(labelPath)) {
      continue;
    }
    const key = ticketKeyFromLabelUrl(url);
    if (key) {
      return key;
    }
  }
  return null;
}

/**
 * Screen work area (excludes menu bar / Dock) — fill this, not OS fullscreen.
 * @returns {Promise<{ left: number, top: number, width: number, height: number } | null>}
 */
async function getPrimaryWorkArea() {
  try {
    if (!chrome.system?.display?.getInfo) {
      return null;
    }
    const displays = await chrome.system.display.getInfo();
    const primary = displays.find((d) => d.isPrimary) || displays[0];
    if (!primary?.workArea) {
      return null;
    }
    const { left, top, width, height } = primary.workArea;
    return { left, top, width, height };
  } catch (_) {
    return null;
  }
}

/**
 * Size a window to fill the screen work area (normal window, not fullscreen).
 * Bulk arrange only — never call on a live route for the user's window.
 * @param {number} windowId
 * @param {{ left: number, top: number, width: number, height: number } | null} [workArea]
 * @param {{ focused?: boolean }} [opts]
 */
async function fillScreenWindow(windowId, workArea, opts) {
  const area = workArea || (await getPrimaryWorkArea());
  try {
    if (area) {
      // Must be "normal" before setting bounds; then fill work area.
      await chrome.windows.update(windowId, {
        state: "normal",
        left: area.left,
        top: area.top,
        width: area.width,
        height: area.height,
        focused: Boolean(opts?.focused),
      });
      return;
    }
    // Fallback when system.display unavailable (still not fullscreen).
    await chrome.windows.update(windowId, {
      state: "maximized",
      focused: Boolean(opts?.focused),
    });
  } catch (err) {
    console.warn("Fill-screen window failed:", windowId, err);
  }
}

/**
 * Snapshot of a window's on-screen box (for creating a sibling in the same place).
 * @param {number} windowId
 * @returns {Promise<{ left: number, top: number, width: number, height: number, state: string } | null>}
 */
async function getWindowPlacement(windowId) {
  if (windowId == null) {
    return null;
  }
  try {
    const w = await chrome.windows.get(windowId);
    if (w?.left == null || w.top == null || w.width == null || w.height == null) {
      return null;
    }
    return {
      left: w.left,
      top: w.top,
      width: w.width,
      height: w.height,
      state: w.state || "normal",
    };
  } catch (_) {
    return null;
  }
}

/**
 * Detach a tab into a new window at the SAME screen position/size as its source.
 * Do not fillScreen — that jumps to the primary display.
 * @param {number} tabId
 * @param {number} sourceWindowId
 * @param {{ focused?: boolean }} [opts]
 * @returns {Promise<number | undefined>} new window id
 */
async function createWindowAtSourcePlacement(tabId, sourceWindowId, opts) {
  const place = await getWindowPlacement(sourceWindowId);
  /** @type {chrome.windows.CreateData} */
  const createProps = {
    tabId,
    focused: Boolean(opts?.focused),
  };
  if (place && place.state !== "minimized" && place.state !== "fullscreen") {
    createProps.left = place.left;
    createProps.top = place.top;
    createProps.width = place.width;
    createProps.height = place.height;
  }
  markSelfChange();
  const created = await chrome.windows.create(createProps);
  const newId = created?.id;
  // Chrome sometimes ignores create bounds; re-apply after create.
  if (newId != null && place && place.state !== "minimized") {
    try {
      const update = {
        focused: Boolean(opts?.focused),
      };
      if (place.state === "maximized") {
        update.state = "maximized";
      } else if (place.state !== "fullscreen") {
        update.state = "normal";
        update.left = place.left;
        update.top = place.top;
        update.width = place.width;
        update.height = place.height;
      }
      await chrome.windows.update(newId, update);
    } catch (_) {
      // ignore
    }
  }
  return newId;
}

/**
 * Detect family root for a window from map/label/group or any routable tab.
 * @param {chrome.windows.Window} win
 * @param {Record<string, number>} map
 * @param {string} origin
 * @returns {Promise<string | null>}
 */
async function detectFamilyRootForWindow(win, map, origin) {
  const mapped = await familyKeyForWindow(win, map);
  if (mapped) {
    if (/^[A-Z][A-Z0-9]+-\d+$/i.test(mapped)) {
      try {
        return await resolveFamilyRoot(origin, mapped);
      } catch (_) {
        return mapped.toUpperCase();
      }
    }
    // Digits-only label: prefer map entry that points at this window.
    for (const [key, windowId] of Object.entries(map)) {
      if (windowId === win.id) {
        return key;
      }
    }
    return mapped;
  }
  // No map entry / label: NOT a family window, even if it holds a ticket tab.
  // (Guessing from "any ticket tab in it" made every personal window with one
  // Jira tab a family window: label added, all its tabs grouped.)
  return null;
}

/**
 * Merge duplicate / unpinned family windows into one per root, then pin titles.
 * Uses pure planFamilyWindows for merge decisions.
 * @returns {Promise<{ windowId: number, key: string }[]>}
 */
async function consolidateFamilyWindows() {
  await loadSettings();
  let map = await pruneTicketWindows();
  const windows = await chrome.windows.getAll({
    populate: true,
    windowTypes: ["normal"],
  });
  const origin = jiraOriginForTabs(windows.flatMap((win) => win.tabs || []));

  // Warm family cache from storage once before planning.
  await loadFamilyCache();

  /** @type {Map<string, string>} */
  const keyToRoot = new Map();
  /** windowId → family sort key of the family whose home it is (or null) */
  /** @type {Map<number, string | null>} */
  const homeSortKeyByWindow = new Map();
  /** @type {Array<{ id: number, minimized: boolean, tabs: Array<{ id: number, routingKey: string | null }> }>} */
  const planInput = [];

  for (const win of windows) {
    // Minimized windows MUST be included: skipping them left a hidden twin of
    // every family window (Dock showed the same title twice, one with ◇).
    if (win.id == null || win.incognito) {
      continue;
    }
    // Family home only via ticket map / label tab.
    const mappedRoot = await detectFamilyRootForWindow(win, map, origin);
    homeSortKeyByWindow.set(win.id, mappedRoot ? familySortKey(mappedRoot) : null);
    /** @type {Array<{ id: number, routingKey: string | null }>} */
    const tabs = [];
    for (const tab of win.tabs || []) {
      if (tab.id == null) {
        continue;
      }
      // Cache-only: do not fetch PR HTML during consolidate (avoid storms).
      let routingKey = await routingKeyForTab(tab, { fetch: false });
      if (!routingKey && mappedRoot && isRoutableTab(tab)) {
        // Keep label/group-detected family membership for non-keyed tabs.
        routingKey = mappedRoot;
      }
      if (routingKey) {
        const upper = String(routingKey).toUpperCase();
        if (!keyToRoot.has(upper)) {
          try {
            keyToRoot.set(upper, await resolveFamilyRoot(origin, upper));
          } catch (_) {
            keyToRoot.set(upper, upper);
          }
        }
      }
      tabs.push({ id: tab.id, routingKey });
    }
    if (mappedRoot && !tabs.some((t) => t.routingKey)) {
      // Label-only window: synthesize a synthetic tab so the planner keeps it.
      const upper = String(mappedRoot).toUpperCase();
      if (!keyToRoot.has(upper)) {
        keyToRoot.set(upper, upper);
      }
      tabs.push({ id: -win.id, routingKey: mappedRoot });
    }
    planInput.push({
      id: win.id,
      minimized: win.state === "minimized",
      tabs,
    });
  }

  const plans = planFamilyWindows(planInput, keyToRoot);
  /** @type {{ windowId: number, key: string }[]} */
  const survivors = [];

  for (const plan of plans) {
    const primaryKey = plan.rootKey;
    const planWindowIds = [plan.primaryWindowId, ...plan.mergeFromWindowIds];
    // Only a window that already IS this family's home may be named or receive
    // tabs here. A personal window (or another family's window) holding a tab
    // of this family is never adopted — that tab is routed on its own.
    const homeIds = planWindowIds.filter(
      (id) => homeSortKeyByWindow.get(id) === plan.sortKey
    );
    if (!homeIds.length) {
      continue;
    }
    if (plan.mergeFromWindowIds.length) {
      // Only THIS family's tabs. A merge-from window can be another family's
      // home that just holds one stray tab of this family; taking every
      // routable tab from it dragged that whole family (and unrelated tabs)
      // into this window. Same-family twin windows are merged by
      // gatherTabsIntoTicketWindow's label-twin pass.
      const planTabIds = new Set(plan.tabIds.filter((id) => id > 0));
      const memberTabs = [];
      const windowIds = [plan.primaryWindowId, ...plan.mergeFromWindowIds];
      for (const windowId of windowIds) {
        try {
          const tabs = await chrome.tabs.query({ windowId });
          for (const t of tabs) {
            if (t.id != null && planTabIds.has(t.id) && isRoutableTab(t)) {
              memberTabs.push(t);
            }
          }
        } catch (_) {
          // ignore
        }
      }
      const seed =
        memberTabs.find((t) => homeIds.includes(t.windowId)) ||
        memberTabs[0];
      if (seed) {
        try {
          await gatherTabsIntoTicketWindow(primaryKey, seed, memberTabs, {
            skipCleanup: true,
          });
        } catch (err) {
          console.warn("Consolidate family failed:", primaryKey, err);
        }
      }
    } else {
      try {
        await ensureEpicWindowName(primaryKey, homeIds[0], origin);
      } catch (err) {
        console.warn("Ensure family name failed:", primaryKey, err);
      }
    }

    map = await pruneTicketWindows();
    const home =
      (await existingFamilyWindowId(map, primaryKey, origin)) || homeIds[0];
    survivors.push({ windowId: home, key: primaryKey });
  }

  // Inside the op lock (arrange runs from sort) — call the inner directly.
  await closeEmptyOrLabelOnlyWindowsInner(null);
  return survivors;
}

/**
 * Fill family windows, merge dups, re-pin Dock titles.
 * Focus initiator window once (or lowest ticket) — no focus cycle.
 */
async function arrangeWindowsByTicketNumber() {
  const survivors = await consolidateFamilyWindows();
  const workArea = await getPrimaryWorkArea();

  /** @type {{ windowId: number, key: string }[]} */
  let labeled = survivors;
  if (!labeled.length) {
    const map = await pruneTicketWindows();
    const windows = await chrome.windows.getAll({
      populate: true,
      windowTypes: ["normal"],
    });
    labeled = [];
    for (const win of windows) {
      if (win.id == null || win.incognito) {
        continue;
      }
      const key = await familyKeyForWindow(win, map);
      if (key) {
        labeled.push({ windowId: win.id, key });
      }
    }
  }

  const seen = new Set();
  labeled = labeled.filter((item) => {
    if (seen.has(item.windowId)) {
      return false;
    }
    seen.add(item.windowId);
    return true;
  });

  if (!labeled.length) {
    return;
  }

  labeled.sort(compareFamilyWindowsByTicket);

  // Minimized family windows stay minimized (fill/focus would restore them).
  /** @type {Set<number>} */
  const minimizedIds = new Set();
  for (const item of labeled) {
    try {
      const w = await chrome.windows.get(item.windowId);
      if (w.state === "minimized") {
        minimizedIds.add(item.windowId);
      }
    } catch (_) {
      // gone
    }
  }

  for (let i = 0; i < labeled.length; i += 1) {
    if (minimizedIds.has(labeled[i].windowId)) {
      continue;
    }
    try {
      await fillScreenWindow(labeled[i].windowId, workArea, { focused: false });
    } catch (_) {
      // ignore
    }
  }

  for (const item of labeled) {
    try {
      const pinned = await resolvePinnedWindowTitle(item.windowId);
      const title =
        pinned?.title ||
        formatTicketWindowTitle({ key: item.key, summary: null });
      await pinFamilyWindowTitle(item.windowId, title, item.key);
    } catch (_) {
      // ignore
    }
  }

  // Leftover non-family windows must not keep a family title (Dock twin).
  try {
    await clearStalePinsOutsideFamilyWindows(
      new Set(labeled.map((l) => l.windowId))
    );
  } catch (err) {
    console.warn("Stale pin audit failed:", err);
  }

  // Dock sorts by title; only re-focus a window that is ALREADY front.
  // Background / minimized family windows stay back while still being sorted.
  const preferred = arrangeFocusWindowId;
  const visible = labeled.filter((l) => !minimizedIds.has(l.windowId));
  const focusId =
    preferred != null && visible.some((l) => l.windowId === preferred)
      ? preferred
      : visible[0]?.windowId;
  if (focusId != null && (await windowMayReceiveFocus(focusId))) {
    try {
      await chrome.windows.update(focusId, { focused: true });
    } catch (_) {
      // ignore
    }
  }
}

/**
 * Flush live routes that arrived while a bulk sort held the lock.
 */
async function flushPendingRoutes() {
  for (let guard = 0; guard < 20; guard += 1) {
    const ids = opLock.takePendingRouteTabs();
    if (!ids.length) {
      return;
    }
    for (const tabId of ids) {
      try {
        const tab = await chrome.tabs.get(tabId);
        await routeTabToTicketWindow(tab);
      } catch (_) {
        // tab closed or route skipped
      }
    }
  }
}

/**
 * Sort + optional family gather for one window (toolbar click / context menu).
 * @param {chrome.tabs.Tab} tab
 */
async function sortThisWindow(tab) {
  if (tab.windowId == null) {
    return;
  }
  return opLock.runExclusive("sortThisWindow", async () => {
    arrangeFocusWindowId = tab.windowId;
    await beginWorking(tab, "Working", "Sorting this window…");
    try {
      const settings = await loadSettings();
      let windowId = tab.windowId;
      if (settings.autoRouteByTicket) {
        const key = await routingKeyForTab(tab);
        if (key) {
          await updateWorking("Working", `Routing family for ${key}…`);
          windowId = await gatherTabsIntoTicketWindow(key, tab);
        }
      }
      await updateWorking("Working", "Sorting tabs…");
      await sortTabsInWindow(windowId, tab.id);
      await updateWorking("Working", "Ordering windows by ticket…");
      await arrangeWindowsByTicketNumber();
    } finally {
      await endWorking();
      arrangeFocusWindowId = null;
    }
  }).then(async (result) => {
    await flushPendingRoutes();
    return result;
  });
}

/**
 * Resolve many keys → family roots in parallel (capped).
 * @param {string} origin
 * @param {string[]} keys
 * @returns {Promise<Map<string, string>>}
 */
async function resolveFamilyRootsParallel(origin, keys) {
  /** @type {Map<string, string>} */
  const out = new Map();
  const unique = [...new Set(keys.map((k) => String(k).toUpperCase()))];
  const concurrency = 6;
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, unique.length) }, async () => {
      while (next < unique.length) {
        const i = next;
        next += 1;
        const key = unique[i];
        try {
          out.set(key, await resolveFamilyRoot(origin, key));
        } catch (_) {
          out.set(key, key);
        }
      }
    })
  );
  return out;
}

/**
 * Route every open Jira-keyed tab into its epic/family window, then sort those windows.
 */
async function sortAllTabsByFamily() {
  return opLock
    .runExclusive("sortAllTabsByFamily", async () => {
      const [active] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      arrangeFocusWindowId = active?.windowId ?? null;
      await beginWorking(active, "Working", "Scanning tabs…");
      const sortAllDeadline = Date.now() + SORT_ALL_BUDGET_MS;
      const budgetBlown = () => Date.now() > sortAllDeadline;
      try {
        const settings = await loadSettings();
        const allTabs = await chrome.tabs.query({});

        const origin = jiraOriginForTabs(allTabs);

        if (!settings.autoRouteByTicket) {
          const windowIds = [
            ...new Set(allTabs.map((t) => t.windowId).filter((id) => id != null)),
          ];
          await updateWorking("Working", `Sorting ${windowIds.length} windows…`);
          await Promise.all(windowIds.map((windowId) => sortTabsInWindow(windowId)));
          return;
        }

        /** @type {Map<number, string>} tabId → primary key */
        const tabKey = new Map();
        /** @type {string[]} */
        const keys = [];
        const routable = allTabs.filter((t) => isRoutableTab(t) && t.id != null);
        // Parallel key scan (capped) — sequential PR-HTML fetches here stalled
        // sort-all for minutes with many PR tabs.
        let nextTab = 0;
        const scanConcurrency = 6;
        await Promise.all(
          Array.from(
            { length: Math.min(scanConcurrency, routable.length) },
            async () => {
              while (nextTab < routable.length) {
                const tab = routable[nextTab];
                nextTab += 1;
                try {
                  const key = await routingKeyForTab(tab);
                  if (key) {
                    tabKey.set(tab.id, key);
                    keys.push(key);
                  }
                } catch (_) {
                  // skip tab
                }
              }
            }
          )
        );

        await updateWorking("Working", `Resolving ${keys.length} Jira families…`);
        const keyToRoot = await resolveFamilyRootsParallel(origin, keys);

        /** @type {Map<string, chrome.tabs.Tab[]>} */
        const tabsByRoot = new Map();
        for (const tab of allTabs) {
          if (tab.id == null || !tabKey.has(tab.id)) {
            continue;
          }
          const root = keyToRoot.get(tabKey.get(tab.id)) || tabKey.get(tab.id);
          const list = tabsByRoot.get(root) || [];
          list.push(tab);
          tabsByRoot.set(root, list);
        }

        const roots = [...tabsByRoot.keys()].sort((a, b) => {
          return compareFamilyWindowsByTicket({ key: a }, { key: b });
        });

        await updateWorking("Working", `Routing ${roots.length} windows…`);
        /** @type {number[]} */
        const windowIds = [];
        let done = 0;
        for (const root of roots) {
          if (budgetBlown()) {
            console.warn("Sort-all budget exceeded — stopping early");
            break;
          }
          done += 1;
          const members = tabsByRoot.get(root) || [];
          const seed = pickSeedTab(members, members[0] || active, root);
          if (!seed) {
            continue;
          }
          await updateWorking(
            "Working",
            `Routing ${ticketDisplayName(root)} (${done}/${roots.length})…`
          );
          try {
            const windowId = await gatherTabsIntoTicketWindow(root, seed, members, {
              skipCleanup: true,
            });
            windowIds.push(windowId);
          } catch (err) {
            console.warn("Sort-all family gather failed:", root, err);
          }
        }

        await updateWorking("Working", "Sorting tabs…");
        await Promise.all(
          [...new Set(windowIds)].map((windowId) =>
            sortTabsInWindow(windowId).catch((err) => {
              console.warn("Sort-all window sort failed:", windowId, err);
            })
          )
        );

        await updateWorking("Working", "Cleanup…");
        await closeEmptyOrLabelOnlyWindowsInner(null);
        await arrangeWindowsByTicketNumber();
      } finally {
        await endWorking();
        arrangeFocusWindowId = null;
      }
    })
    .then(async (result) => {
      await flushPendingRoutes();
      return result;
    });
}

chrome.action.onClicked.addListener(async (tab) => {
  try {
    await sortThisWindow(tab);
  } catch (err) {
    console.error("Sort Tabs by Domain failed:", err);
  }
});

/**
 * Right-click the extension icon (or a page) → Sort this window / Sort all tabs.
 */
async function ensureContextMenus() {
  try {
    await chrome.contextMenus.removeAll();
  } catch (_) {
    // ignore
  }
  chrome.contextMenus.create({
    id: "sort-this-window",
    title: "Sort this window",
    contexts: ["action", "page"],
  });
  chrome.contextMenus.create({
    id: "sort-all-tabs",
    title: "Sort all tabs (by Jira family)",
    contexts: ["action", "page"],
  });
}

ensureContextMenus();
chrome.runtime.onInstalled.addListener(async (details) => {
  ensureContextMenus();
  // First install and nothing set up yet: show where to enter the Jira address.
  if (details?.reason === "install" && !(await loadSettings()).jiraSiteUrl) {
    await chrome.runtime.openOptionsPage();
  }
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  try {
    if (info.menuItemId === "sort-this-window") {
      const target =
        tab ||
        (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
      if (target) {
        await sortThisWindow(target);
      }
      return;
    }
    if (info.menuItemId === "sort-all-tabs") {
      await sortAllTabsByFamily();
    }
  } catch (err) {
    console.error("Context menu action failed:", err);
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "undo-last-run") {
    return;
  }
  try {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    await undoLastRun(active?.windowId);
  } catch (err) {
    console.error("Undo failed:", err);
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== "clear-undo" && !alarm.name.startsWith("clear-undo:")) {
    return;
  }
  await pruneUndoSnapshots();
});

/**
 * @returns {Promise<Record<string, number>>}
 */
async function loadTicketWindows() {
  const data = await chrome.storage.session.get(TICKET_WINDOWS_KEY);
  const map = data[TICKET_WINDOWS_KEY];
  return map && typeof map === "object" ? map : {};
}

/**
 * @param {Record<string, number>} map
 */
async function saveTicketWindows(map) {
  await chrome.storage.session.set({ [TICKET_WINDOWS_KEY]: map });
}

/**
 * @param {string} key
 * @param {number} windowId
 */
async function rememberTicketWindow(key, windowId) {
  const map = await loadTicketWindows();
  map[key] = windowId;
  await saveTicketWindows(map);
}

/**
 * Drop stale window ids; forget keys whose window closed.
 * @returns {Promise<Record<string, number>>}
 */
async function pruneTicketWindows() {
  const map = await loadTicketWindows();
  /** @type {Record<string, number>} */
  const next = {};
  for (const [key, windowId] of Object.entries(map)) {
    try {
      await chrome.windows.get(windowId);
      next[key] = windowId;
    } catch (_) {
      // window gone
    }
  }
  const prevKeys = Object.keys(map);
  const nextKeys = Object.keys(next);
  const changed =
    prevKeys.length !== nextKeys.length ||
    prevKeys.some((k) => map[k] !== next[k]);
  if (changed) {
    await saveTicketWindows(next);
  }
  return next;
}

/**
 * @param {chrome.tabs.Tab} tab
 * @returns {boolean}
 */
function isRoutableTab(tab) {
  if (!tab || tab.id == null || tab.windowId == null) {
    return false;
  }
  if (tab.pinned || tab.incognito) {
    return false;
  }
  const url = tab.url || "";
  if (!url || /^(chrome|chrome-extension|edge|about|devtools):/i.test(url)) {
    return false;
  }
  if (url === "chrome://newtab/" || url.startsWith("chrome://new-tab-page")) {
    return false;
  }
  return /^https?:/i.test(url);
}

/**
 * Collapse duplicate label.html tabs in every normal window (one label each).
 */
async function dedupeLabelTabsEverywhere() {
  const windows = await chrome.windows.getAll({
    populate: true,
    windowTypes: ["normal"],
  });
  for (const w of windows) {
    if (w.id == null) {
      continue;
    }
    await dedupeLabelTabsInWindow(w.id, null);
  }
}

/**
 * Close emptied family windows (label + no real work tabs).
 * Never closes New-Tab-only windows, loading windows, the focused window,
 * or the last normal window. Optionally keep one window (the family home).
 * @param {number | null | undefined} keepWindowId
 */
async function closeEmptyOrLabelOnlyWindowsInner(keepWindowId) {
  await dedupeLabelTabsEverywhere();
  const windows = await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] });
  const labelPath = chrome.runtime.getURL("label.html");
  /** @type {number | null} */
  let focusedWindowId = null;
  try {
    const focused = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    focusedWindowId = focused?.id ?? null;
  } catch (_) {
    // ignore
  }

  const closable = windows.filter((w) => {
    if (w.id == null || w.incognito) {
      return false;
    }
    return shouldCloseWindow(w.tabs || [], {
      labelPath,
      windowId: w.id,
      keepWindowId,
      focusedWindowId,
    });
  });

  // Always leave at least one normal window open.
  const remainingAfter = windows.length - closable.length;
  let toClose = closable;
  if (remainingAfter < 1 && closable.length) {
    toClose = closable.slice(0, -1);
  }

  for (const w of toClose) {
    try {
      markSelfChange();
      await chrome.windows.remove(w.id);
    } catch (err) {
      console.warn("Close empty/label-only window failed:", w.id, err);
    }
  }

  if (toClose.length) {
    await pruneTicketWindows();
  }
}

/**
 * Scheduled cleanup: ALWAYS waits for the op lock so it never runs mid-sort.
 * (isBusy() is also true while ANOTHER flow holds the lock, so using it to
 * detect "nested" let the timer run unlocked during a sort.) Code already
 * inside the lock calls closeEmptyOrLabelOnlyWindowsInner directly.
 * @param {number | null} keepWindowId
 */
async function closeEmptyOrLabelOnlyWindows(keepWindowId) {
  return opLock
    .runExclusive("cleanup", () => closeEmptyOrLabelOnlyWindowsInner(keepWindowId))
    .then(async (result) => {
      await flushPendingRoutes();
      return result;
    });
}

function scheduleEmptyWindowCleanup(keepWindowId) {
  if (emptyWindowCleanupTimer) {
    clearTimeout(emptyWindowCleanupTimer);
  }
  emptyWindowCleanupTimer = setTimeout(() => {
    emptyWindowCleanupTimer = null;
    closeEmptyOrLabelOnlyWindows(keepWindowId).catch((err) => {
      console.warn("Empty window cleanup failed:", err);
    });
  }, EMPTY_WINDOW_CLEANUP_MS);
}

/**
 * If this window is already claimed by another family root, do not steal it.
 * @param {Record<string, number>} map
 * @param {string} familyRoot
 * @param {number} windowId
 * @returns {boolean}
 */
function windowOwnedByOtherTicket(map, familyRoot, windowId) {
  for (const [otherKey, otherId] of Object.entries(map)) {
    if (otherId === windowId && otherKey !== familyRoot) {
      return true;
    }
  }
  return false;
}

/**
 * @typedef {{ ok: boolean, partial?: boolean, parentKey: string | null, epicKey: string | null, links: string[], summary: string | null, issueType: string | null, isEpicLevel: boolean }} JiraIssueRelations
 */

/**
 * @param {string} origin
 * @param {string} key
 * @returns {Promise<JiraIssueRelations>}
 */
async function fetchJiraIssueRelations(origin, key) {
  const cacheKey = `${origin} ${key}`;
  const inflight = issueRelationInflight.get(cacheKey);
  if (inflight) {
    return inflight;
  }

  const pending = (async () => {
    /** @type {JiraIssueRelations} */
    const failed = {
      ok: false,
      parentKey: null,
      epicKey: null,
      links: [],
      summary: null,
      issueType: null,
      isEpicLevel: false,
    };
    try {
      if (!origin) {
        return failed; // Jira address not known yet
      }
      const url = `${jiraIssueApi(origin, key)}?fields=parent,issuelinks,summary,issuetype`;
      const res = await fetch(url, {
        credentials: "include",
        redirect: "follow",
        signal: AbortSignal.timeout(2500),
        headers: { Accept: "application/json" },
      });
      if (!res.ok) {
        return failed;
      }
      const data = await res.json();
      const parentKey = data?.fields?.parent?.key
        ? String(data.fields.parent.key).toUpperCase()
        : null;
      /** @type {string[]} */
      const links = [];
      for (const link of data?.fields?.issuelinks || []) {
        const other = link.outwardIssue || link.inwardIssue;
        if (other?.key) {
          links.push(String(other.key).toUpperCase());
        }
      }
      const summary = data?.fields?.summary
        ? String(data.fields.summary)
        : null;
      const issueType = data?.fields?.issuetype?.name
        ? String(data.fields.issuetype.name)
        : null;
      // Epic or higher (hierarchyLevel >= 1). Name check covers older payloads.
      const hierarchyLevel = Number(data?.fields?.issuetype?.hierarchyLevel);
      const isEpicLevel =
        (Number.isFinite(hierarchyLevel) && hierarchyLevel >= 1) ||
        /^epic$/i.test(issueType || "");

      // Skip slow agile call when parent already answers “which epic/family?”.
      let epicKey = null;
      /** true = the epic could not be asked about (network), so it is unknown */
      let partial = false;
      // Epics have no epic: skip the extra request (it was on nearly every
      // lookup, since the family root is usually an epic).
      if (!parentKey && !isEpicLevel) {
        try {
          const agileRes = await fetch(
            `${origin}/rest/agile/1.0/issue/${encodeURIComponent(key)}`,
            {
              credentials: "include",
              redirect: "follow",
              signal: AbortSignal.timeout(2500),
              headers: { Accept: "application/json" },
            }
          );
          if (agileRes.ok) {
            const agile = await agileRes.json();
            if (agile?.fields?.epic?.key) {
              epicKey = String(agile.fields.epic.key).toUpperCase();
            }
          }
        } catch (_) {
          partial = true;
        }
      }

      return { ok: true, partial, parentKey, epicKey, links, summary, issueType, isEpicLevel };
    } catch (err) {
      console.warn("Jira issue relations lookup failed:", key, err);
      return failed;
    } finally {
      issueRelationInflight.delete(cacheKey);
    }
  })();

  issueRelationInflight.set(cacheKey, pending);
  return pending;
}

/** @type {Map<string, { summary: string | null, issueType: string | null, at: number }>} */
const issueTitleMemory = new Map();

/**
 * @param {string} origin
 * @param {string} key
 * @returns {Promise<{ summary: string | null, issueType: string | null }>}
 */
async function fetchIssueTitleParts(origin, key) {
  const normalized = String(key).toUpperCase();
  const hit = issueTitleMemory.get(normalized);
  if (hit && Date.now() - hit.at < FAMILY_CACHE_TTL_MS) {
    return { summary: hit.summary, issueType: hit.issueType };
  }
  const rel = await fetchJiraIssueRelations(origin, normalized);
  const entry = {
    summary: rel.summary,
    issueType: rel.issueType,
    at: Date.now(),
  };
  // Never memoize "no summary" (logged out) — retry once Jira works again.
  if (isUsableTicketSummary(entry.summary)) {
    issueTitleMemory.set(normalized, entry);
    rememberTicketSummary(normalized, entry.summary).catch(() => {});
  }
  return { summary: entry.summary, issueType: entry.issueType };
}

const TICKET_SUMMARIES_KEY = "ticket_summaries";
const TICKET_SUMMARIES_MAX = 300;
/** @type {Record<string, { summary: string, at: number }> | null} */
let ticketSummariesLocal = null;

/**
 * @returns {Promise<Record<string, { summary: string, at: number }>>}
 */
async function loadTicketSummaries() {
  if (ticketSummariesLocal) {
    return ticketSummariesLocal;
  }
  try {
    const data = await chrome.storage.local.get(TICKET_SUMMARIES_KEY);
    const map = data[TICKET_SUMMARIES_KEY];
    ticketSummariesLocal = map && typeof map === "object" ? map : {};
  } catch (_) {
    ticketSummariesLocal = {};
  }
  return ticketSummariesLocal;
}

/**
 * Last known ticket name. Older versions stored it under the bare number,
 * which is only safe to read when there is a single project.
 * @param {string} key
 * @returns {Promise<string | null>}
 */
async function storedTicketSummary(key) {
  const map = await loadTicketSummaries();
  const legacy = onlyProject() ? map[ticketDisplayName(key)] : null;
  return (map[normalizeTicketKey(key)] || legacy)?.summary || null;
}

/**
 * Persist last known ticket name (survives Jira logout / Chrome restart).
 * @param {string} key
 * @param {string} summary
 */
async function rememberTicketSummary(key, summary) {
  if (!isUsableTicketSummary(summary)) {
    return;
  }
  const map = await loadTicketSummaries();
  const full = normalizeTicketKey(key);
  if (map[full]?.summary === summary) {
    return;
  }
  map[full] = { summary, at: Date.now() };
  const entries = Object.entries(map);
  if (entries.length > TICKET_SUMMARIES_MAX) {
    entries.sort((a, b) => (a[1]?.at || 0) - (b[1]?.at || 0));
    ticketSummariesLocal = Object.fromEntries(
      entries.slice(entries.length - TICKET_SUMMARIES_MAX)
    );
  }
  await chrome.storage.local.set({ [TICKET_SUMMARIES_KEY]: ticketSummariesLocal });
}

/**
 * Best ticket name even when Jira is logged out:
 * live Jira → persisted → existing label tab → Jira-style titles of open tabs.
 * @param {string} origin
 * @param {string} key
 * @param {number} windowId
 * @returns {Promise<string | null>}
 */
async function resolveTicketSummary(origin, key, windowId) {
  /** @type {string | null} */
  let live = null;
  try {
    live = (await fetchIssueTitleParts(origin, key)).summary;
  } catch (_) {
    // logged out / offline
  }
  const stored = await storedTicketSummary(key);

  /** @type {chrome.tabs.Tab[]} */
  let windowTabs = [];
  try {
    windowTabs = await chrome.tabs.query({ windowId });
  } catch (_) {
    // ignore
  }
  const labelPath = chrome.runtime.getURL("label.html");
  const fromLabel = windowTabs
    .filter((t) => (t.url || "").startsWith(labelPath))
    .map((t) => summaryFromLabelUrl(t.url || "", key))
    .find(Boolean);
  const allTabs = await chrome.tabs.query({});
  const fromTabs = allTabs
    .filter((t) => !(t.url || "").startsWith(labelPath))
    .map((t) => summaryFromTabTitle(t.title || "", key))
    .find(Boolean);

  const best = pickBestSummary([live, stored, fromLabel, fromTabs]);
  if (best && best !== stored) {
    rememberTicketSummary(key, best).catch(() => {});
  }
  return best;
}

/** In-memory family roots (front cache; survives for SW lifetime). */
const familyRootMemory = new Map();
/** Recent Jira lookup failures — skip refetch for a short window (no storage). */
const FAMILY_FAIL_TTL_MS = 60_000;
/** @type {Map<string, number>} key → failedAt ms */
const familyFailMemory = new Map();
/** @type {Record<string, { root: string, at: number }> | null} */
let familyCacheLocal = null;
/** @type {Promise<Record<string, { root: string, at: number }>> | null} */
let familyCacheLoadPromise = null;
/** Concurrent resolveFamilyRoot(origin, key) share one fetch. */
/** @type {Map<string, Promise<string>>} */
const familyRootInflight = new Map();

/**
 * Cap + drop oldest entries from a family cache map.
 * @param {Record<string, { root: string, at: number }>} map
 * @returns {Record<string, { root: string, at: number }>}
 */
function trimFamilyCache(map) {
  const entries = Object.entries(map || {});
  if (entries.length <= FAMILY_CACHE_MAX_ENTRIES) {
    return map;
  }
  entries.sort((a, b) => (a[1]?.at || 0) - (b[1]?.at || 0));
  const keep = entries.slice(entries.length - FAMILY_CACHE_MAX_ENTRIES);
  /** @type {Record<string, { root: string, at: number }>} */
  const next = {};
  for (const [k, v] of keep) {
    next[k] = v;
  }
  return next;
}

/**
 * @returns {Promise<Record<string, { root: string, at: number }>>}
 */
async function loadFamilyCache() {
  if (familyCacheLocal) {
    return familyCacheLocal;
  }
  if (familyCacheLoadPromise) {
    return familyCacheLoadPromise;
  }
  familyCacheLoadPromise = (async () => {
    try {
      // Prefer local (survives Chrome restart); migrate from session once.
      const localData = await chrome.storage.local.get(FAMILY_CACHE_KEY);
      let map = localData[FAMILY_CACHE_KEY];
      if (!map || typeof map !== "object") {
        const sessionData = await chrome.storage.session.get(FAMILY_CACHE_KEY);
        map = sessionData[FAMILY_CACHE_KEY];
        if (map && typeof map === "object") {
          await chrome.storage.local.set({ [FAMILY_CACHE_KEY]: map });
          chrome.storage.session.remove(FAMILY_CACHE_KEY).catch(() => {});
        }
      }
      familyCacheLocal = map && typeof map === "object" ? map : {};
      chrome.storage.local.remove(LEGACY_FAMILY_CACHE_KEY).catch(() => {});
    } catch (_) {
      familyCacheLocal = {};
    }
    return familyCacheLocal;
  })();
  try {
    return await familyCacheLoadPromise;
  } finally {
    familyCacheLoadPromise = null;
  }
}

/**
 * @param {Record<string, { root: string, at: number }>} map
 */
async function saveFamilyCache(map) {
  const trimmed = trimFamilyCache(map);
  familyCacheLocal = trimmed;
  await chrome.storage.local.set({ [FAMILY_CACHE_KEY]: trimmed });
}

/**
 * Cache-only family root (no Jira fetch). Used by live-route straggler scans.
 * @param {string} key
 * @returns {string | null}
 */
function rootForKeyStale(key) {
  const normalized = String(key || "").toUpperCase();
  if (!normalized) {
    return null;
  }
  const mem = familyRootMemory.get(normalized);
  const local = familyCacheLocal ? familyCacheLocal[normalized] : null;
  const hit = [mem, local]
    .filter((e) => e?.root)
    .sort((a, b) => (b.at || 0) - (a.at || 0))[0];
  if (hit && Date.now() - (hit.at || 0) < FAMILY_CACHE_STALE_OK_MS) {
    return hit.root;
  }
  return null;
}

/**
 * True when Jira could not be asked about this key just now and nothing at all
 * is known about it — routing must not invent a new family window for it.
 * @param {string} key
 * @returns {boolean}
 */
function familyLookupFailed(key) {
  const normalized = String(key || "").toUpperCase();
  const failAt = familyFailMemory.get(normalized);
  return (
    failAt != null &&
    Date.now() - failAt < FAMILY_FAIL_TTL_MS &&
    !rootForKeyStale(normalized)
  );
}

/**
 * Cache-only family root (no Jira fetch), fresh entries only.
 * @param {string} key
 * @returns {string | null}
 */
function rootForKeyCached(key) {
  const normalized = String(key || "").toUpperCase();
  if (!normalized) {
    return null;
  }
  const mem = familyRootMemory.get(normalized);
  if (mem && Date.now() - mem.at < FAMILY_CACHE_TTL_MS) {
    return mem.root;
  }
  if (familyCacheLocal) {
    const hit = familyCacheLocal[normalized];
    if (hit?.root && Date.now() - hit.at < FAMILY_CACHE_TTL_MS) {
      familyRootMemory.set(normalized, hit);
      return hit.root;
    }
  }
  return null;
}

/**
 * Epic / parent / linked-issue family root for window grouping.
 * Walks parent + epic, then one hop through issuelinks (blocks / relates).
 *
 * @param {string} origin
 * @param {string} key
 * @param {Set<string> & { incomplete?: boolean }} [visiting] incomplete: a lookup on the way failed
 * @returns {Promise<string>}
 */
async function resolveFamilyRoot(origin, key, visiting = new Set()) {
  const normalized = String(key).toUpperCase();
  if (!normalized) {
    return normalized;
  }
  if (visiting.has(normalized)) {
    return normalized;
  }

  const cached = rootForKeyCached(normalized);
  if (cached) {
    return cached;
  }

  // Top-level call: share one in-flight promise per key.
  if (visiting.size === 0) {
    const inflightKey = `${origin}::${normalized}`;
    const existing = familyRootInflight.get(inflightKey);
    if (existing) {
      return existing;
    }
    const promise = resolveFamilyRootUncached(origin, normalized, visiting).finally(
      () => {
        familyRootInflight.delete(inflightKey);
      }
    );
    familyRootInflight.set(inflightKey, promise);
    return promise;
  }

  return resolveFamilyRootUncached(origin, normalized, visiting);
}

/**
 * @param {string} origin
 * @param {string} normalized
 * @param {Set<string>} visiting
 * @returns {Promise<string>}
 */
async function resolveFamilyRootUncached(origin, normalized, visiting) {
  visiting.add(normalized);

  const cache = await loadFamilyCache();
  const hit = cache[normalized];
  if (hit?.root && Date.now() - hit.at < FAMILY_CACHE_TTL_MS) {
    familyRootMemory.set(normalized, hit);
    return hit.root;
  }

  const failAt = familyFailMemory.get(normalized);
  if (failAt != null && Date.now() - failAt < FAMILY_FAIL_TTL_MS) {
    // Recent failure — skip refetch; do not write storage.
    visiting.incomplete = true;
    return rootForKeyStale(normalized) || normalized;
  }

  const rel = await fetchJiraIssueRelations(origin, normalized);
  // Timeout / logged-out / network error: do NOT poison the cache with
  // root=self. Keep the last known family (even an old one) instead of making
  // every ticket its own family, and remember the failure briefly.
  if (!rel.ok) {
    familyFailMemory.set(normalized, Date.now());
    visiting.incomplete = true;
    return rootForKeyStale(normalized) || normalized;
  }
  familyFailMemory.delete(normalized);
  if (rel.partial) {
    visiting.incomplete = true;
  }

  let root = normalized;

  if (rel.parentKey) {
    root = await resolveFamilyRoot(origin, rel.parentKey, visiting);
  } else if (rel.epicKey) {
    root = await resolveFamilyRoot(origin, rel.epicKey, visiting);
  } else if (rel.links.length && !rel.isEpicLevel) {
    // ONE hop through links, only for a loose issue (no parent / epic and not
    // itself an epic). Epics never follow links: one "relates to" on an epic
    // used to fold that epic and all its children into another family. The
    // linked issue's family is walked through parent / epic only — never
    // through ITS links — so links cannot chain epic → epic → epic.
    const linkRels = await Promise.all(
      rel.links.slice(0, 8).map((linkKey) => fetchJiraIssueRelations(origin, linkKey))
    );
    for (const linkRel of linkRels) {
      if (!linkRel.ok) {
        continue;
      }
      const up = linkRel.parentKey || linkRel.epicKey;
      if (up) {
        root = await resolveParentChainRoot(origin, up, visiting);
        break;
      }
    }
    if (root === normalized && linkRels.some((linkRel) => !linkRel.ok)) {
      visiting.incomplete = true;
    }
  }

  // Jira answered for this ticket but not for one above it: `root` is only a
  // guess (e.g. the story instead of its epic). Saving it opened windows for
  // tickets that are not families. Treat it like any other failed lookup.
  if (visiting.incomplete) {
    familyFailMemory.set(normalized, Date.now());
    return rootForKeyStale(normalized) || root;
  }

  const entry = { root, at: Date.now() };
  familyRootMemory.set(normalized, entry);
  cache[normalized] = entry;
  saveFamilyCache(cache).catch(() => {});
  return root;
}

/** Parent/epic-only roots used by the single link hop. key → { root, at } */
const familyUpMemory = new Map();

/**
 * Walk parent / epic upward only (never issuelinks).
 * @param {string} origin
 * @param {string} key
 * @param {Set<string>} visiting
 * @returns {Promise<string>}
 */
async function resolveParentChainRoot(origin, key, visiting) {
  const start = String(key || "").toUpperCase();
  if (!start) {
    return start;
  }
  const hit = familyUpMemory.get(start);
  if (hit && Date.now() - hit.at < FAMILY_CACHE_TTL_MS) {
    return hit.root;
  }
  const seen = new Set(visiting);
  let current = start;
  for (let depth = 0; depth < 8; depth += 1) {
    if (seen.has(current)) {
      break;
    }
    seen.add(current);
    const rel = await fetchJiraIssueRelations(origin, current);
    if (!rel.ok || rel.partial) {
      // Unknown above this point — answer, but do not memoize a guess.
      visiting.incomplete = true;
      return current;
    }
    const up = rel.parentKey || rel.epicKey;
    if (!up) {
      break;
    }
    current = up;
  }
  familyUpMemory.set(start, { root: current, at: Date.now() });
  return current;
}

/**
 * Keys mentioned on a tab (URL / title / cached PR branch), for family matching.
 * Cache-only for GitHub PR HTML — never fetches here.
 * @param {chrome.tabs.Tab} tab
 * @returns {string[]}
 */
function tabTicketKeys(tab) {
  if (!tab) {
    return [];
  }
  // Same host rule as jiraKeyForRouting: a Google search for a key (URL and
  // title both name it) must not be gathered into that family's window.
  let hostname = "";
  try {
    hostname = new URL(tab.url || "").hostname;
  } catch (_) {
    return [];
  }
  if (!isJiraRoutingHost(hostname)) {
    return [];
  }
  const primary = jiraKeyForRouting(tab.url || "", tab.title || "");
  const fromUrl = jiraKeysFromText(tab.url || "", { allowLoose: false });
  const fromTitle = jiraKeysFromText(tab.title || "", { allowLoose: true });
  /** @type {Set<string>} */
  const keys = new Set();
  if (primary) {
    keys.add(primary);
  }
  for (const k of fromUrl) {
    keys.add(k);
  }
  for (const k of fromTitle) {
    keys.add(k);
  }
  if (!keys.size) {
    const identity = githubPullIdentity(tab.url || "");
    if (identity) {
      const cached = prJiraKeyCached(identity.canonical);
      if (cached) {
        keys.add(cached);
      }
    }
  }
  return [...keys];
}

/**
 * True when this tab belongs to the epic/family window (same Jira family root).
 * Cache-only: never fetches Jira — a miss just means the tab routes later via
 * its own route. Used inside per-tab scans so live routes/gathers cannot
 * stampede Jira fetches (that was the "thinking for hours" sort-all stall).
 * @param {chrome.tabs.Tab} tab
 * @param {string} familyRoot
 * @returns {boolean}
 */
function tabBelongsToFamilyCached(tab, familyRoot) {
  const keys = tabTicketKeys(tab);
  for (const key of keys) {
    if (key === familyRoot) {
      return true;
    }
    const root = rootForKeyCached(key);
    if (root === familyRoot) {
      return true;
    }
  }
  return false;
}

/**
 * True when this tab belongs to the epic/family window (same Jira family root).
 * @param {chrome.tabs.Tab} tab
 * @param {string} familyRoot
 * @param {string} origin
 * @returns {Promise<boolean>}
 */
async function tabBelongsToFamily(tab, familyRoot, origin) {
  const keys = tabTicketKeys(tab);
  if (!keys.length) {
    return false;
  }
  for (const key of keys) {
    if (key === familyRoot) {
      return true;
    }
    const root = await resolveFamilyRoot(origin, key);
    if (root === familyRoot) {
      return true;
    }
  }
  return false;
}

/**
 * Extension page so the window title bar shows the ticket when this tab is
 * active. Chrome cannot set an OS window title any other way.
 * @param {string} key
 * @returns {string}
 */
/**
 * @param {string} key
 * @param {string} windowTitle
 * @returns {string}
 */
function ticketLabelUrl(key, windowTitle) {
  const label = windowTitle || ticketDisplayName(key);
  return (
    chrome.runtime.getURL("label.html") +
    `?key=${encodeURIComponent(normalizeTicketKey(key))}&label=${encodeURIComponent(label)}`
  );
}

/**
 * @param {string} key family root (ACME-10445)
 * @param {number} windowId
 * @param {string} [origin]
 */
/**
 * All extension label tabs in a window (any key / summary variant).
 * @param {chrome.tabs.Tab[]} tabs
 * @returns {chrome.tabs.Tab[]}
 */
function labelTabsAmong(tabs) {
  const labelPath = chrome.runtime.getURL("label.html");
  // A label tab created a moment ago only has pendingUrl; missing it here
  // created a second label tab.
  return (tabs || []).filter((t) => (t.url || t.pendingUrl || "").startsWith(labelPath));
}

/**
 * Keep one label tab in the window; close the rest.
 * @param {number} windowId
 * @param {number | null | undefined} keepId prefer this tab if present
 * @returns {Promise<chrome.tabs.Tab | null>} survivor
 */
async function dedupeLabelTabsInWindow(windowId, keepId) {
  const tabs = await chrome.tabs.query({ windowId });
  const labels = labelTabsAmong(tabs);
  if (!labels.length) {
    return null;
  }
  let keep =
    (keepId != null && labels.find((t) => t.id === keepId)) ||
    labels.find((t) => t.pinned) ||
    labels[0];
  for (const t of labels) {
    if (t.id != null && t.id !== keep.id) {
      await closeTabQuietly(t.id);
    }
  }
  return keep;
}

async function ensureTicketLabelTab(key, windowId, origin) {
  const jiraOrigin = origin || defaultJiraOrigin();
  // Works logged out: falls back to stored name / label tab / Jira-style tab titles.
  const summary = await resolveTicketSummary(jiraOrigin, key, windowId);
  const windowTitle = formatTicketWindowTitle({ key, summary });

  const want = ticketLabelUrl(key, windowTitle);
  let existing = await dedupeLabelTabsInWindow(windowId, null);

  if (existing?.id != null) {
    if ((existing.pendingUrl || existing.url) !== want) {
      try {
        await chrome.tabs.update(existing.id, { url: want });
      } catch (_) {
        // ignore
      }
    }
    if (!existing.pinned) {
      try {
        await chrome.tabs.update(existing.id, { pinned: true });
      } catch (_) {
        // ignore
      }
    }
    try {
      markSelfChange();
      await chrome.tabs.move(existing.id, { index: 0 });
    } catch (_) {
      // ignore
    }
    // Race: another label may have appeared while we updated.
    await dedupeLabelTabsInWindow(windowId, existing.id);
    return windowTitle;
  }
  try {
    markSelfChange();
    const label = await chrome.tabs.create({
      windowId,
      url: want,
      pinned: true,
      active: false,
      index: 0,
    });
    if (label?.id != null) {
      routingTabIds.add(label.id);
      setTimeout(() => routingTabIds.delete(label.id), 2000);
      await dedupeLabelTabsInWindow(windowId, label.id);
    }
  } catch (err) {
    console.warn("Ticket label tab failed:", key, err);
  }
  return windowTitle;
}

/**
 * Name the window visually with the epic/family key:
 * 1) pinned label tab (OS title when that tab is active — Chrome has no window.title API)
 * 2) Chrome tab group titled with the epic key across all tabs in the window
 *
 * @param {string} familyRoot
 * @param {number} windowId
 */
/**
 * @param {string} familyRoot
 * @param {number} windowId
 * @param {string} [origin]
 */
/** @type {Record<string, { title: string, key: string }> | null} */
let pinnedTitlesLocal = null;

/**
 * Dock titles live in storage.session: it survives service-worker sleep and
 * is cleared when Chrome restarts. That is required — window ids restart
 * every browser session, so a storage.local record pinned an old family
 * title onto whatever unrelated window reused that id.
 * @returns {Promise<Record<string, { title: string, key: string }>>}
 */
async function loadPinnedWindowTitles() {
  if (pinnedTitlesLocal) {
    return pinnedTitlesLocal;
  }
  try {
    const sessionData = await chrome.storage.session.get(PINNED_WINDOW_TITLES_KEY);
    const map = sessionData[PINNED_WINDOW_TITLES_KEY];
    pinnedTitlesLocal = map && typeof map === "object" ? map : {};
    // Older builds kept these in storage.local; those window ids are from a
    // previous browser session and point at unrelated windows. Drop them.
    chrome.storage.local.remove(PINNED_WINDOW_TITLES_KEY).catch(() => {});
  } catch (_) {
    pinnedTitlesLocal = {};
  }
  return pinnedTitlesLocal;
}

/**
 * @param {Record<string, { title: string, key: string }>} map
 */
async function savePinnedWindowTitles(map) {
  pinnedTitlesLocal = map;
  await chrome.storage.session.set({ [PINNED_WINDOW_TITLES_KEY]: map });
}

/**
 * Remember the fixed window name for this Chrome window.
 * @param {number} windowId
 * @param {string} title
 * @param {string} key
 */
async function rememberPinnedWindowTitle(windowId, title, key) {
  if (windowId == null || !title) {
    return;
  }
  const map = await loadPinnedWindowTitles();
  map[String(windowId)] = { title, key };
  await savePinnedWindowTitles(map);
}

/**
 * Stored pin only (no recovery). Prefer resolvePinnedWindowTitle for apply.
 * @param {number} windowId
 * @returns {Promise<{ title: string, key: string } | null>}
 */
async function getPinnedWindowTitle(windowId) {
  if (windowId == null) {
    return null;
  }
  const map = await loadPinnedWindowTitles();
  return map[String(windowId)] || null;
}

/**
 * Family Dock title for a window: local pin → label tab → ticket map + summary.
 * Rebuilds after service-worker restarts so Window menu keeps `NNNN - …`.
 * @param {number} windowId
 * @returns {Promise<{ title: string, key: string } | null>}
 */
async function resolvePinnedWindowTitle(windowId) {
  if (windowId == null) {
    return null;
  }
  await loadSettings();
  const stored = await getPinnedWindowTitle(windowId);
  if (stored?.title && isFamilyDockTitle(stored.title)) {
    return stored;
  }

  /** @type {chrome.tabs.Tab[]} */
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ windowId });
  } catch (_) {
    return stored;
  }

  const labelPath = chrome.runtime.getURL("label.html");
  for (const tab of tabs) {
    const url = tab.url || "";
    if (!url.startsWith(labelPath)) {
      continue;
    }
    try {
      const u = new URL(url);
      const label = (u.searchParams.get("label") || "").trim();
      const labelKey = ticketKeyFromLabelUrl(url);
      if (label && isFamilyDockTitle(label)) {
        const key = labelKey || stored?.key || "";
        await rememberPinnedWindowTitle(windowId, label, key);
        return { title: label, key };
      }
      if (labelKey) {
        const key = labelKey;
        const summary =
          summaryFromLabelUrl(url, key) ||
          (await storedTicketSummary(key));
        const title = formatTicketWindowTitle({ key, summary });
        await rememberPinnedWindowTitle(windowId, title, key);
        return { title, key };
      }
    } catch (_) {
      // ignore
    }
  }

  const map = await loadTicketWindows();
  for (const [key, wid] of Object.entries(map)) {
    if (wid !== windowId) {
      continue;
    }
    const summary = await storedTicketSummary(key);
    const title = formatTicketWindowTitle({ key, summary });
    await rememberPinnedWindowTitle(windowId, title, key);
    return { title, key };
  }

  return stored?.title ? stored : null;
}

/**
 * Re-apply family Dock title onto the active tab (force when the tab title
 * drifted to raw GitHub / Atlassian notifications).
 * @param {number} windowId
 * @param {number} tabId
 */
async function ensureWindowTitlePinned(windowId, tabId) {
  if (windowId == null || tabId == null || suppressLiveWork || workingDepth > 0) {
    return;
  }
  const pinned = await resolvePinnedWindowTitle(windowId);
  if (!pinned?.title) {
    return;
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab?.title || !isFamilyDockTitle(tab.title)) {
      pinnedTitleApplied.delete(tabId);
    }
  } catch (_) {
    pinnedTitleApplied.delete(tabId);
  }
  await applyPinnedTitleToTab(tabId, pinned.title, { force: true });
  lastPinnedTabByWindow.set(windowId, tabId);
}

/**
 * Force the active tab's document.title to the family window name so the OS/Dock
 * title stays put when switching tabs (Chrome has no separate window-title API).
 * @param {number} tabId
 * @param {string} title
 */
/** @type {Map<number, string>} last pinned title per tab — skip redundant injects */
const pinnedTitleApplied = new Map();
/** windowId → tabId that currently carries the Dock title pin */
/** @type {Map<number, number>} */
const lastPinnedTabByWindow = new Map();
/** @type {ReturnType<typeof setTimeout> | null} */
let pinTitleDebounceTimer = null;
/** @type {{ tabId: number, title: string } | null} */
let pinTitlePending = null;

/**
 * Inject title pin into a tab (no setInterval).
 * @param {number} tabId
 * @param {string} title
 */
async function injectPinnedTitle(tabId, title) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (pinned) => {
        if (window.__tabSorterOrigTitle === undefined && document.title !== pinned) {
          window.__tabSorterOrigTitle = document.title;
        }
        window.__tabSorterTitlePin = pinned;
        // A tab open since an older build may still have that build's pin,
        // under another prefix, enforcing an old title.
        for (const name of Object.keys(window)) {
          if (/^__\w+TitlePin(Observer)?$/.test(name) && !name.startsWith("__tabSorter")) {
            window[name]?.disconnect?.();
            delete window[name];
          }
        }
        // Read the CURRENT pin each time. A closure over `pinned` made the
        // first observer keep enforcing the old title after a re-pin, fighting
        // title-shorten.js and flipping the tab name in a loop.
        const apply = () => {
          try {
            const want = window.__tabSorterTitlePin;
            if (want && document.title !== want) {
              document.title = want;
            }
          } catch (_) {
            // ignore
          }
        };
        apply();
        if (window.__tabSorterTitlePinTimer) {
          clearInterval(window.__tabSorterTitlePinTimer);
          window.__tabSorterTitlePinTimer = null;
        }
        if (!window.__tabSorterTitlePinObserver) {
          let scheduled = false;
          const obs = new MutationObserver(() => {
            if (scheduled) {
              return;
            }
            scheduled = true;
            setTimeout(() => {
              scheduled = false;
              apply();
            }, 250);
          });
          window.__tabSorterTitlePinObserver = obs;
          const el = document.querySelector("title");
          if (el) {
            obs.observe(el, { childList: true, characterData: true, subtree: true });
          }
        } else {
          apply();
        }
      },
      args: [title],
    });
    pinnedTitleApplied.set(tabId, title);
  } catch (_) {
    // Restricted URLs
  }
}

/**
 * Lightweight title pin: no setInterval. Observer only; debounced injects.
 * Use `{ force: true }` during sort so Dock titles still update (live pin stays off).
 * @param {number} tabId
 * @param {string} title
 * @param {{ force?: boolean }} [opts]
 */
async function applyPinnedTitleToTab(tabId, title, opts) {
  if (tabId == null || !title) {
    return;
  }
  const force = Boolean(opts?.force);
  if (
    !shouldPinWindowTitle({
      force,
      suppressLiveWork,
      workingDepth,
    })
  ) {
    return;
  }
  if (pinnedTitleApplied.get(tabId) === title) {
    return;
  }
  if (force) {
    await injectPinnedTitle(tabId, title);
    return;
  }
  pinTitlePending = { tabId, title };
  if (pinTitleDebounceTimer) {
    clearTimeout(pinTitleDebounceTimer);
  }
  pinTitleDebounceTimer = setTimeout(async () => {
    pinTitleDebounceTimer = null;
    const job = pinTitlePending;
    pinTitlePending = null;
    if (
      !job ||
      !shouldPinWindowTitle({
        force: false,
        suppressLiveWork,
        workingDepth,
      })
    ) {
      return;
    }
    if (pinnedTitleApplied.get(job.tabId) === job.title) {
      return;
    }
    await injectPinnedTitle(job.tabId, job.title);
  }, 200);
}

/**
 * Pin title onto the active tab in a family window (and remember it).
 * @param {number} windowId
 * @param {string} title
 * @param {string} key
 */
async function pinFamilyWindowTitle(windowId, title, key) {
  await rememberPinnedWindowTitle(windowId, title, key);
  try {
    const [active] = await chrome.tabs.query({ active: true, windowId });
    if (active?.id != null) {
      const prev = lastPinnedTabByWindow.get(windowId);
      if (prev != null && prev !== active.id) {
        await clearPinnedTitle(prev);
      }
      // force: pin must land during bulk sort (Dock sorts by these titles).
      await applyPinnedTitleToTab(active.id, title, { force: true });
      lastPinnedTabByWindow.set(windowId, active.id);
    }
  } catch (_) {
    // ignore
  }
}

/**
 * Remove our title pin from a tab (the pin lives in the page, so it follows the
 * tab / outlives the window that owned it).
 * @param {number} tabId
 */
async function clearPinnedTitle(tabId) {
  pinnedTitleApplied.delete(tabId);
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        if (!window.__tabSorterTitlePin) {
          return;
        }
        delete window.__tabSorterTitlePin;
        try {
          window.__tabSorterTitlePinObserver?.disconnect();
        } catch (_) {
          // ignore
        }
        delete window.__tabSorterTitlePinObserver;
        try {
          document.title = window.__tabSorterOrigTitle || location.hostname;
        } catch (_) {
          // ignore
        }
        delete window.__tabSorterOrigTitle;
      },
    });
  } catch (_) {
    // restricted URL / tab gone
  }
}

/**
 * Stale-pin audit. A pin is injected into a tab's page, not the window, so a
 * leftover window (e.g. one with a Chrome-pinned tab after its family tabs were
 * merged away) keeps wearing the family title and shows up as a duplicate in
 * the Dock. Drop pins + records for every window that is not a family home.
 * @param {Set<number>} homeWindowIds
 */
async function clearStalePinsOutsideFamilyWindows(homeWindowIds) {
  const windows = await chrome.windows.getAll({
    populate: true,
    windowTypes: ["normal"],
  });
  const records = await loadPinnedWindowTitles();
  let recordsChanged = false;
  for (const win of windows) {
    if (win.id == null || win.incognito || homeWindowIds.has(win.id)) {
      continue;
    }
    if (records[String(win.id)]) {
      delete records[String(win.id)];
      recordsChanged = true;
    }
    for (const tab of win.tabs || []) {
      if (tab.id != null && /^https?:/i.test(tab.url || "")) {
        await clearPinnedTitle(tab.id);
      }
    }
  }
  if (recordsChanged) {
    await savePinnedWindowTitles(records);
  }
}

async function ensureEpicWindowName(familyRoot, windowId, origin) {
  const windowTitle = await ensureTicketLabelTab(familyRoot, windowId, origin);
  await pinFamilyWindowTitle(windowId, windowTitle, familyRoot);
  // Tab group chip is short (number only); full title lives on the label tab / Dock.
  const groupTitle = ticketDisplayName(familyRoot);
  const NONE = chrome.tabGroups.TAB_GROUP_ID_NONE;

  const tabs = await chrome.tabs.query({ windowId });
  await loadFamilyCache();
  // Only this family's own tabs go in its group — never every tab in the window
  // (that swallowed Gmail, personal tabs and chrome://extensions into ticket
  // groups). Pinned tabs (label.html) cannot be grouped.
  const members = tabs.filter(
    (t) =>
      t.id != null &&
      !t.pinned &&
      isRoutableTab(t) &&
      tabBelongsToFamilyCached(t, familyRoot)
  );
  if (!members.length) {
    return windowTitle;
  }

  try {
    /** @type {Map<number, string>} groupId → title, for groups in this window */
    const titles = new Map();
    for (const t of tabs) {
      if (t.groupId == null || t.groupId === NONE || titles.has(t.groupId)) {
        continue;
      }
      try {
        titles.set(t.groupId, String((await chrome.tabGroups.get(t.groupId)).title || "").trim());
      } catch (_) {
        titles.set(t.groupId, "");
      }
    }
    /** @type {number | undefined} reuse this family's group when the window has one */
    let groupId;
    for (const [id, title] of titles) {
      if (title === groupTitle) {
        groupId = id;
        break;
      }
    }
    // Groups we made are titled with a ticket number; the user's own named
    // groups are never taken apart.
    const isOurGroup = (id) => isTicketGroupTitle(titles.get(id));
    const toAdd = members
      .filter(
        (t) =>
          t.groupId == null ||
          t.groupId === NONE ||
          (t.groupId !== groupId && isOurGroup(t.groupId))
      )
      .map((t) => t.id);

    if (groupId == null) {
      if (!toAdd.length) {
        return windowTitle;
      }
      // ALWAYS name the window: without it Chrome creates the new group in the
      // CURRENT (focused) window and pulls these tabs there — that is how every
      // family's tabs ended up as groups inside whatever window was in front.
      groupId = await chrome.tabs.group({ tabIds: toAdd, createProperties: { windowId } });
    } else if (toAdd.length) {
      await chrome.tabs.group({ tabIds: toAdd, groupId });
    }

    await chrome.tabGroups.update(groupId, {
      title: groupTitle,
      collapsed: false,
    });
  } catch (err) {
    console.warn("Epic tab group naming failed:", familyRoot, err);
  }
  return windowTitle;
}

/**
 * Prefer the family-root (epic) browse tab, else any Jira issue, else a PR.
 * @param {chrome.tabs.Tab[]} tabs
 * @param {chrome.tabs.Tab} fallback
 * @param {string} [familyRoot]
 * @returns {chrome.tabs.Tab}
 */
function pickSeedTab(tabs, fallback, familyRoot) {
  if (familyRoot) {
    const rootBrowse = tabs.find((t) =>
      jiraIssueKeysFromUrl(t.url || "").includes(familyRoot)
    );
    if (rootBrowse) {
      return rootBrowse;
    }
  }
  const browse = tabs.find((t) => jiraIssueKeysFromUrl(t.url || "").length > 0);
  if (browse) {
    return browse;
  }
  const pr = tabs.find((t) => githubPullIdentity(t.url || ""));
  if (pr) {
    return pr;
  }
  return fallback;
}

/**
 * Every normal window whose label tab names this family (visible + minimized).
 * @param {string} familyRoot
 * @returns {Promise<number[]>}
 */
async function findAllWindowsByFamilyLabel(familyRoot) {
  const root = normalizeTicketKey(familyRoot);
  const labelPath = chrome.runtime.getURL("label.html");
  const windows = await chrome.windows.getAll({
    populate: true,
    windowTypes: ["normal"],
  });
  /** @type {number[]} */
  const ids = [];
  for (const win of windows) {
    if (win.id == null || win.incognito) {
      continue;
    }
    for (const tab of win.tabs || []) {
      const url = tab.url || tab.pendingUrl || "";
      if (!url.startsWith(labelPath)) {
        continue;
      }
      if (ticketKeyFromLabelUrl(url) !== root) {
        continue;
      }
      ids.push(win.id);
      break;
    }
  }
  return ids;
}

/**
 * Window (any state, including minimized) whose label tab names this family.
 * Prefers a visible window.
 * @param {string} familyRoot
 * @returns {Promise<number | undefined>}
 */
async function findWindowByFamilyLabel(familyRoot) {
  const ids = await findAllWindowsByFamilyLabel(familyRoot);
  if (!ids.length) {
    return undefined;
  }
  for (const windowId of ids) {
    try {
      const win = await chrome.windows.get(windowId);
      if (win.state !== "minimized") {
        return windowId;
      }
    } catch (_) {
      // gone
    }
  }
  return ids[0];
}

/**
 * Real work tab that should move with a family window (https, including pinned).
 * Label / new-tab / chrome pages stay out.
 * @param {chrome.tabs.Tab} tab
 * @returns {boolean}
 */
function isFamilyContentTab(tab) {
  if (!tab || tab.id == null || tab.windowId == null || tab.incognito) {
    return false;
  }
  const url = tab.url || "";
  const labelPath = chrome.runtime.getURL("label.html");
  if (!url || url.startsWith(labelPath)) {
    return false;
  }
  if (/^(chrome|chrome-extension|edge|about|devtools):/i.test(url)) {
    return false;
  }
  if (url === "chrome://newtab/" || url.startsWith("chrome://new-tab-page")) {
    return false;
  }
  return /^https?:/i.test(url);
}

/**
 * Prefer an existing window already mapped to this family (root or a member key).
 * Prefers the window that already has the epic/root browse tab.
 * @param {Record<string, number>} map
 * @param {string} familyRoot
 * @param {string} origin
 * @returns {Promise<number | undefined>}
 */
async function existingFamilyWindowId(map, familyRoot, origin) {
  /** @type {Set<number>} */
  const candidates = new Set();

  const direct = map[familyRoot];
  if (direct != null) {
    try {
      await chrome.windows.get(direct);
      candidates.add(direct);
    } catch (_) {
      // stale
    }
  }

  for (const [mappedKey, windowId] of Object.entries(map)) {
    if (mappedKey === familyRoot) {
      continue;
    }
    try {
      await chrome.windows.get(windowId);
    } catch (_) {
      continue;
    }
    const root = await resolveFamilyRoot(origin, mappedKey);
    if (root === familyRoot) {
      candidates.add(windowId);
    }
  }

  if (!candidates.size) {
    // Map empty (Chrome restart / service-worker reset) or window not mapped:
    // adopt an existing window that already carries this family's label tab,
    // minimized or not. Otherwise a second window gets created.
    const labeled = await findWindowByFamilyLabel(familyRoot);
    if (labeled != null) {
      return labeled;
    }
    return undefined;
  }

  /** @type {number | undefined} */
  let fallback;
  for (const windowId of candidates) {
    fallback = fallback ?? windowId;
    const tabs = await chrome.tabs.query({ windowId });
    if (tabs.some((t) => jiraIssueKeysFromUrl(t.url || "").includes(familyRoot))) {
      return windowId;
    }
  }
  return fallback;
}

/**
 * Point the family root (and drop stale leaf keys) at one window.
 * @param {string} familyRoot
 * @param {number} windowId
 * @param {string} origin
 */
async function rememberFamilyWindow(familyRoot, windowId, origin) {
  const map = await pruneTicketWindows();
  /** @type {Record<string, number>} */
  const next = { ...map, [familyRoot]: windowId };
  for (const mappedKey of Object.keys(map)) {
    if (mappedKey === familyRoot) {
      continue;
    }
    if (map[mappedKey] === windowId) {
      // Leaf that already shared this window — collapse to root only.
      delete next[mappedKey];
      continue;
    }
    const root = await resolveFamilyRoot(origin, mappedKey);
    if (root === familyRoot) {
      delete next[mappedKey];
    }
  }
  next[familyRoot] = windowId;
  await saveTicketWindows(next);
}

/**
 * If the user is looking at this tab, follow it into the destination window.
 * @param {chrome.tabs.Tab | null | undefined} tab
 * @returns {Promise<number | null>} tabId to keep focused, or null
 */
async function resolveFollowTabId(tab) {
  if (tab?.id == null) {
    return null;
  }
  try {
    const [focused] = await chrome.tabs.query({
      active: true,
      lastFocusedWindow: true,
    });
    // Only follow when this tab is active in the last-focused window —
    // an active tab in a background window must not steal focus.
    if (focused?.id === tab.id) {
      return tab.id;
    }
  } catch (_) {
    // ignore
  }
  return null;
}

/**
 * True only when this window is already the frontmost normal/maximized window.
 * Background and minimized windows must still receive tab moves, but must not
 * steal OS focus ("quiet background sort").
 * @param {number} windowId
 * @returns {Promise<boolean>}
 */
async function windowMayReceiveFocus(windowId) {
  if (windowId == null) {
    return false;
  }
  try {
    const w = await chrome.windows.get(windowId);
    if (!w || w.state === "minimized") {
      return false;
    }
    return Boolean(w.focused);
  } catch (_) {
    return false;
  }
}

/**
 * After a move, make a tab active in its window.
 * Quiet by default: only raise a window that is already front.
 * Sticky follow (`followSticky: true`) always raises — otherwise the user is
 * left staring at the neighbour tab after their opened tab moves away.
 * markSelfChange so onActivated does not overwrite sticky from our focus.
 * @param {number} windowId
 * @param {number} tabId
 * @param {{ followSticky?: boolean }} [opts]
 */
async function focusTabInWindow(windowId, tabId, opts) {
  markSelfChange();
  try {
    await chrome.tabs.update(tabId, { active: true });
  } catch (_) {
    // tab may have closed
    return;
  }
  const followSticky = Boolean(opts?.followSticky);
  if (!followSticky && !(await windowMayReceiveFocus(windowId))) {
    return;
  }
  try {
    // followSticky may restore a minimized family window so the opened tab is visible.
    await chrome.windows.update(windowId, { focused: true });
  } catch (_) {
    // ignore
  }
}

/**
 * Put the user back on the tab they opened/clicked, wherever it lives now.
 * Always follow that tab (raise its window) — quiet sort must not strand the
 * user on the previous neighbour after a route/gather.
 * Call once at end of gather (+ delayed re-assert after cleanup).
 * @returns {Promise<boolean>}
 */
async function assertStickyUserFocus() {
  const stickyId = getStickyUserTabId();
  if (stickyId == null) {
    return false;
  }
  try {
    const tab = await chrome.tabs.get(stickyId);
    if (tab?.id == null || tab.windowId == null) {
      return false;
    }
    await focusTabInWindow(tab.windowId, tab.id, { followSticky: true });
    return true;
  } catch (_) {
    clearStickyUserTab();
    return false;
  }
}

/**
 * Focus sticky now, then once more ~150ms later (cleanup may close a window).
 * @returns {Promise<boolean>}
 */
async function assertStickyUserFocusWithRetry() {
  const ok = await assertStickyUserFocus();
  setTimeout(() => {
    void assertStickyUserFocus();
  }, 150);
  return ok;
}

/**
 * True when two tabs are the same page under dedupe rules (URL / same PR / same
 * Jira browse key / label tabs).
 * @param {chrome.tabs.Tab} a
 * @param {chrome.tabs.Tab} b
 * @param {DedupeSettings} settings
 * @returns {boolean}
 */
function tabsAreEquivalent(a, b, settings) {
  if (!a?.url || !b?.url || a.id == null || b.id == null || a.id === b.id) {
    return false;
  }
  const labelPath = chrome.runtime.getURL("label.html");
  if (a.url.startsWith(labelPath) && b.url.startsWith(labelPath)) {
    return true;
  }
  if (normalizeUrlForDedupe(a.url, settings) === normalizeUrlForDedupe(b.url, settings)) {
    return true;
  }
  const aPr = githubPullIdentity(a.url);
  const bPr = githubPullIdentity(b.url);
  if (aPr && bPr && aPr.canonical === bPr.canonical) {
    return true;
  }
  const aJira = jiraIssueKeysFromUrl(a.url);
  const bJira = jiraIssueKeysFromUrl(b.url);
  if (aJira.length && bJira.length && aJira[0] === bJira[0]) {
    return true;
  }
  return false;
}

/**
 * Same page already open in window? (dedupe rules + same Jira browse key).
 * @param {chrome.tabs.Tab} tab
 * @param {number} windowId
 * @param {DedupeSettings} settings
 * @returns {Promise<chrome.tabs.Tab | null>}
 */
async function findEquivalentTabInWindow(tab, windowId, settings) {
  if (!tab?.url || windowId == null) {
    return null;
  }
  const tabs = await chrome.tabs.query({ windowId });
  for (const other of tabs) {
    if (tabsAreEquivalent(tab, other, settings)) {
      return other;
    }
  }
  return null;
}

/**
 * Live-dedupe: close every older/other copy of this tab across all windows.
 * Keeps `tab` (the one the user just opened / navigated). Runs even when there
 * is no Jira key — otherwise the same PR can stay open twice.
 * @param {chrome.tabs.Tab} tab
 * @param {DedupeSettings} settings
 * @returns {Promise<number>} how many tabs closed
 */
async function closeOlderEquivalentTabs(tab, settings) {
  if (!tab?.id || !tab.url) {
    return 0;
  }
  const stickyId = getStickyUserTabId();
  const allTabs = await chrome.tabs.query({});
  /** @type {chrome.tabs.Tab[]} */
  const dups = [];
  for (const other of allTabs) {
    if (!tabsAreEquivalent(tab, other, settings)) {
      continue;
    }
    // Skip chrome-internal / label-only noise unless both are labels.
    if (!isFamilyContentTab(other) && !isRoutableTab(other)) {
      const labelPath = chrome.runtime.getURL("label.html");
      if (!(tab.url.startsWith(labelPath) && (other.url || "").startsWith(labelPath))) {
        continue;
      }
    }
    dups.push(other);
  }
  let closed = 0;
  for (const dup of dups) {
    if (dup.id == null || dup.id === tab.id) {
      continue;
    }
    // Never close the sticky (user-opened) tab — close this tab instead if it is sticky.
    if (dup.id === stickyId) {
      if (tab.id !== stickyId) {
        await closeTabQuietly(tab.id);
        closed += 1;
      }
      continue;
    }
    await closeTabQuietly(dup.id);
    closed += 1;
  }
  return closed;
}

/**
 * Close a tab quietly (don't let onRemoved routing fight us).
 * @param {number} tabId
 */
async function closeTabQuietly(tabId) {
  markSelfChange();
  routingTabIds.add(tabId);
  try {
    await chrome.tabs.remove(tabId);
  } catch (_) {
    // already gone
  } finally {
    routingTabIds.delete(tabId);
  }
}

/**
 * Same PR/ticket already open: keep the NEW tab (what the user just opened),
 * move it into the family window if needed, then close the older duplicate.
 * Never closes the sticky user tab — if existing is sticky, close the new one.
 * @param {chrome.tabs.Tab} existing older tab already in the family window
 * @param {chrome.tabs.Tab} tab new tab the user opened
 * @param {number} windowId destination family window
 * @param {{ skipFocus?: boolean }} [opts] skipFocus unused; focus only at gather end
 * @returns {Promise<number | null>} surviving tab id
 */
async function keepNewDropOlder(existing, tab, windowId, opts) {
  void opts;
  if (tab?.id == null) {
    return existing?.id ?? null;
  }
  const stickyId = getStickyUserTabId();
  // If the older tab is what the user is viewing, keep it and drop the new dup.
  if (existing?.id != null && existing.id === stickyId && tab.id !== stickyId) {
    await closeTabQuietly(tab.id);
    return existing.id;
  }
  if (tab.windowId !== windowId) {
    markRoutingTab(tab.id);
    markSelfChange();
    try {
      await chrome.tabs.move(tab.id, { windowId, index: -1 });
    } catch (err) {
      console.warn("Move new tab into family window failed:", tab.id, err);
    }
  }
  // Focus only at gather end via assertStickyUserFocusWithRetry.
  if (existing?.id != null && existing.id !== tab.id) {
    // Prefer closing non-sticky; if somehow sticky is existing we already returned.
    if (existing.id === stickyId) {
      await closeTabQuietly(tab.id);
      return existing.id;
    }
    await closeTabQuietly(existing.id);
  }
  return tab.id;
}

/**
 * Create or reuse the window for a Jira family (epic + tasks + linked issues);
 * move every matching tab into it.
 * @param {string} key
 * @param {chrome.tabs.Tab} seedTab
 * @param {chrome.tabs.Tab[]} [prefetchedMatches] tabs already known to belong
 * @param {{ skipCleanup?: boolean, followTabId?: number | null }} [opts]
 * @returns {Promise<number>} windowId
 */
async function gatherTabsIntoTicketWindow(key, seedTab, prefetchedMatches, opts) {
  await loadSettings();
  let origin = jiraOriginFromUrl(seedTab.url || "");
  if (!origin) {
    const atlassianTabs = await chrome.tabs.query({});
    for (const t of atlassianTabs) {
      origin = jiraOriginFromUrl(t.url || "");
      if (origin) {
        break;
      }
    }
  }
  origin = origin || defaultJiraOrigin();
  const familyRoot = await resolveFamilyRoot(origin, key);

  const followTabId =
    opts && "followTabId" in opts
      ? opts.followTabId
      : await resolveFollowTabId(seedTab);

  // Hold sticky for the whole gather — long Jira/PR fetches can outlive a prior
  // markSelfChange window and let neighbour onActivated steal the opened tab.
  if (followTabId != null) {
    setStickyUserTab(followTabId);
    markSelfChange();
  }

  const map = await pruneTicketWindows();
  /** @type {chrome.tabs.Tab[]} */
  let matches;
  if (prefetchedMatches && prefetchedMatches.length) {
    matches = prefetchedMatches.filter((t) => t?.id != null);
  } else {
    matches = [];
    const allTabs = await chrome.tabs.query({});
    await loadFamilyCache();
    for (const t of allTabs) {
      if (!isRoutableTab(t) || t.id == null) {
        continue;
      }
      // Cache-only scan — fetching Jira per tab here made sort-all spin for
      // tens of minutes with many PR tabs. Misses route on their own later.
      if (tabBelongsToFamilyCached(t, familyRoot)) {
        matches.push(t);
      }
    }
  }
  if (!matches.length && seedTab?.id != null) {
    matches.push(seedTab);
  }

  const priorHomeId = await existingFamilyWindowId(map, familyRoot, origin);
  if (priorHomeId == null && familyLookupFailed(key)) {
    // Jira unreachable / signed out and this ticket was never seen: do not
    // invent a family window for it. Its tabs stay put; a later route or Sort
    // places them once Jira answers.
    return seedTab.windowId;
  }
  /** @type {number | null | undefined} */
  let targetWindowId = null;

  // Prefer keeping the user's tab as the move seed so create({tabId}) feels smooth.
  let seed = pickSeedTab(matches, seedTab, familyRoot);
  if (followTabId != null) {
    const followed = matches.find((t) => t.id === followTabId);
    if (followed) {
      seed = followed;
    }
  }

  /**
   * Can this window become the family home? (no foreign work tabs, not owned
   * by another ticket.) Used for non-user-intent / empty-window claim.
   * @param {number} windowId
   * @returns {Promise<boolean>}
   */
  async function canClaimWindow(windowId) {
    if (windowId == null || windowOwnedByOtherTicket(map, familyRoot, windowId)) {
      return false;
    }
    const windowTabs = await chrome.tabs.query({ windowId });
    const matchIds = new Set(matches.map((t) => t.id));
    const foreign = windowTabs.filter(
      (t) =>
        t.id != null &&
        t.id !== seed.id &&
        isFamilyContentTab(t) &&
        !matchIds.has(t.id)
    );
    return foreign.length === 0;
  }

  // Window-for-the-tab: the window that holds the tab the user opened stays
  // put (same screen / size) — but ONLY when that window has no other ticket's
  // tabs. Adopting a mixed window as family home pulled every family's tabs
  // into one shared window (9002/10452/10474/10318 together). Mixed windows
  // are never claimed: the family moves OUT to its own home and the opened
  // tab follows (sticky focus keeps it in view).
  const stickyTab =
    getStickyUserTabId() != null
      ? matches.find((t) => t.id === getStickyUserTabId()) ||
        (seedTab?.id === getStickyUserTabId() ? seedTab : null)
      : null;
  const userIntentTab =
    stickyTab ||
    (followTabId != null ? matches.find((t) => t.id === followTabId) || null : null);
  const userWindowId = userIntentTab?.windowId ?? null;
  const userOwnsWindow =
    userWindowId != null &&
    !windowOwnedByOtherTicket(map, familyRoot, userWindowId) &&
    (await canClaimWindow(userWindowId));

  if (userOwnsWindow) {
    targetWindowId = userWindowId;
    seed = userIntentTab || seed;
  } else if (priorHomeId != null) {
    // Straggler / no user window: reuse existing family home.
    targetWindowId = priorHomeId;
  } else if (await canClaimWindow(seed.windowId)) {
    targetWindowId = seed.windowId;
  } else {
    markRoutingTab(seed.id);
    try {
      const follow =
        seed.id === getStickyUserTabId() ||
        (followTabId != null && followTabId === seed.id);
      // Follow the tab the user opened into the new family window. Non-follow
      // creates stay quiet (background sort must not steal OS focus).
      // Keep the new window on the SAME monitor/box as the source — never
      // fillScreen to the primary display (that is what felt like a jump).
      targetWindowId = await createWindowAtSourcePlacement(seed.id, seed.windowId, {
        focused: follow,
      });
    } catch (err) {
      console.warn("Create family window failed:", familyRoot, err);
    }
  }

  if (targetWindowId == null) {
    throw new Error(`Failed to open window for ${familyRoot}`);
  }

  await rememberFamilyWindow(familyRoot, targetWindowId, origin);

  // Merge twin family windows (same label / prior home), including pinned tabs
  // that isRoutableTab would skip — otherwise 10001 stays in two windows.
  /** @type {Set<number>} */
  const twinWindowIds = new Set(await findAllWindowsByFamilyLabel(familyRoot));
  if (priorHomeId != null) {
    twinWindowIds.add(priorHomeId);
  }
  for (const fromId of twinWindowIds) {
    if (fromId === targetWindowId) {
      continue;
    }
    try {
      const twinTabs = await chrome.tabs.query({ windowId: fromId });
      for (const t of twinTabs) {
        if (!isFamilyContentTab(t) || t.id == null) {
          continue;
        }
        if (!matches.some((m) => m.id === t.id)) {
          matches.push(t);
        }
      }
    } catch (_) {
      // window gone
    }
  }

  const settings = await loadSettings();
  /** @type {number[]} */
  const toMove = [];
  // ONLY the sticky user tab may receive focus — never the epic seed / stragglers.
  let landOnTabId =
    getStickyUserTabId() != null &&
    (followTabId === getStickyUserTabId() ||
      matches.some((t) => t.id === getStickyUserTabId()) ||
      seedTab?.id === getStickyUserTabId())
      ? getStickyUserTabId()
      : followTabId === getStickyUserTabId()
        ? followTabId
        : null;

  for (const t of matches) {
    if (t.id == null) {
      continue;
    }
    const existing = await findEquivalentTabInWindow(t, targetWindowId, settings);
    if (existing?.id != null && existing.id !== t.id) {
      // Prefer the sticky user tab; else keep home / newer id.
      const keepIncoming =
        t.id === getStickyUserTabId() ||
        followTabId === t.id ||
        (t.id !== getStickyUserTabId() &&
          existing.id !== getStickyUserTabId() &&
          followTabId !== existing.id &&
          t.windowId === targetWindowId &&
          t.id > existing.id);

      if (keepIncoming) {
        const survivor = await keepNewDropOlder(existing, t, targetWindowId, {
          skipFocus: true,
        });
        if (t.id === getStickyUserTabId() && survivor != null) {
          landOnTabId = survivor;
        }
      } else {
        // Never close the sticky user tab as a "stray".
        if (t.id === getStickyUserTabId()) {
          continue;
        }
        await closeTabQuietly(t.id);
      }
      continue;
    }
    if (t.windowId === targetWindowId) {
      continue;
    }
    toMove.push(t.id);
  }

  for (const id of toMove) {
    markRoutingTab(id);
  }
  try {
    if (toMove.length) {
      markSelfChange();
      await chrome.tabs.move(toMove, { windowId: targetWindowId, index: -1 });
    }
  } catch (err) {
    // Fallback: move one-by-one if batch move fails across windows.
    console.warn("Batch move failed, falling back:", familyRoot, err);
    for (const id of toMove) {
      try {
        markSelfChange();
        await chrome.tabs.move(id, { windowId: targetWindowId, index: -1 });
      } catch (moveErr) {
        console.warn("Move into family window failed:", familyRoot, id, moveErr);
      }
    }
  }

  // Live route: bring the user to their tab now. Naming, grouping and cleanup
  // below can take a while (Jira summary, label tab) and must not delay it.
  if (landOnTabId != null && !suppressLiveWork && workingDepth === 0) {
    setStickyUserTab(landOnTabId);
    await assertStickyUserFocus();
  }

  await ensureEpicWindowName(familyRoot, targetWindowId, origin);

  // Ensure sticky points at the tab we intended to land on (if still open).
  if (landOnTabId != null) {
    setStickyUserTab(landOnTabId);
  }

  if (!opts?.skipCleanup) {
    // gather always runs inside the op lock — call the inner directly.
    await closeEmptyOrLabelOnlyWindowsInner(targetWindowId);
  }

  // One final focus (+ delayed re-assert) — never bounce mid-gather.
  await assertStickyUserFocusWithRetry();

  return targetWindowId;
}

/**
 * Move tab into its Jira family window (epic + tasks + links).
 * Also pulls other open tabs for the same family.
 * Queue only during bulk sort (suppressLiveWork / workingDepth). Otherwise
 * wait on the op lock so live routes are not dropped while cleanup/route runs.
 * Resolves the routing key (may fetch GitHub PR HTML) BEFORE taking the lock.
 * @param {chrome.tabs.Tab} tab
 */
async function routeTabToTicketWindow(tab) {
  if (workingDepth > 0 || suppressLiveWork) {
    if (tab?.id != null) {
      opLock.queuePendingRouteTab(tab.id);
    }
    return;
  }
  if (!tab?.id) {
    return;
  }
  // Fresh tab + PR key fetch outside the lock so an 8s HTML fetch does not
  // block other routes waiting on the mutex.
  let fresh;
  try {
    fresh = await chrome.tabs.get(tab.id);
  } catch (_) {
    return;
  }
  if (!isRoutableTab(fresh)) {
    return;
  }
  const settings = await loadSettings();
  // Resolve Jira key when auto-route is on (may fetch GitHub PR HTML).
  const key = settings.autoRouteByTicket
    ? await routingKeyForTab(fresh)
    : null;
  // Always take the lock: live URL/PR dedupe must run even with no Jira key
  // (e.g. two copies of the same pull/1278).
  return opLock.runExclusive("routeTabToTicketWindow", () =>
    routeTabToTicketWindowInner(fresh, key)
  );
}

/**
 * @param {chrome.tabs.Tab} tab
 * @param {string | null} key
 */
async function routeTabToTicketWindowInner(tab, key) {
  // Re-get: windowId / active may have changed while waiting on the lock.
  try {
    tab = await chrome.tabs.get(tab.id);
  } catch (_) {
    return;
  }
  const settings = await loadSettings();
  if (!isRoutableTab(tab)) {
    return;
  }

  // A NEW tab whose page is already open somewhere: switch to the existing tab
  // (keeps its scroll / drafts) and close the new one, like "Switch to tab".
  if (isNewTab(tab.id)) {
    newTabCreatedAt.delete(tab.id);
    const existing = await findOpenDuplicate(tab, settings);
    if (existing) {
      await switchToExistingTab(tab, existing);
      return;
    }
  }

  // Live-dedupe same PR / URL / Jira browse across every window. Keep this tab.
  await closeOlderEquivalentTabs(tab, settings);

  if (!settings.autoRouteByTicket) {
    return;
  }
  if (!key) {
    return;
  }

  const origin = jiraOriginFromUrl(tab.url || "") || defaultJiraOrigin();
  // Only fetch Jira for the tab that triggered the route.
  const familyRoot = await resolveFamilyRoot(origin, key);
  const map = await pruneTicketWindows();
  const homeId = await existingFamilyWindowId(map, familyRoot, origin);
  // Only "follow" (prefer-new-window + focus) when this IS the tab the user
  // opened/clicked. Straggler routes from our own moves must stay silent.
  const isUserIntent = tab.id === getStickyUserTabId();
  if (isUserIntent) {
    setStickyUserTab(tab.id);
  }
  const followTabId = isUserIntent ? tab.id : null;

  // Same-window duplicate: keep the tab the user opened, drop the older one.
  // A cross-window twin (label or mapped home in another window) ALWAYS goes
  // through gather so the family is merged + deduped into one window.
  if (homeId != null && tab.windowId === homeId) {
    if (tab.id != null) {
      const existing = await findEquivalentTabInWindow(tab, homeId, settings);
      if (existing?.id != null) {
        await keepNewDropOlder(existing, tab, homeId, {
          skipFocus: !isUserIntent,
        });
        if (isUserIntent) {
          await assertStickyUserFocus();
        }
        return;
      }
    }
    // Straggler / twin scan: other windows with this family's label, or tabs
    // whose cached root matches (pinned tabs included via label twin check).
    const labelTwins = await findAllWindowsByFamilyLabel(familyRoot);
    let straggler = labelTwins.some((id) => id !== homeId);
    if (!straggler) {
      await loadFamilyCache();
      const allTabs = await chrome.tabs.query({});
      for (const t of allTabs) {
        if ((!isRoutableTab(t) && !isFamilyContentTab(t)) || t.windowId === homeId) {
          continue;
        }
        const otherKey = await routingKeyForTab(t, { fetch: false });
        if (!otherKey) {
          continue;
        }
        const otherRoot = rootForKeyCached(otherKey);
        if (otherRoot && familySortKey(otherRoot) === familySortKey(familyRoot)) {
          straggler = true;
          break;
        }
      }
    }
    if (!straggler) {
      // Moved here before it had loaded: only now can it join the ticket group.
      if (earlyMovedTabs.delete(tab.id)) {
        await ensureEpicWindowName(familyRoot, homeId, origin);
      }
      return;
    }
  } else if (homeId != null && tab.id != null) {
    // Tab is not in the mapped home. If another window ALSO carries this
    // family's label, that is a twin — do not return early; gather must merge
    // every same-family window and dedupe tabs between them.
    const labelTwins = await findAllWindowsByFamilyLabel(familyRoot);
    if (labelTwins.some((id) => id !== homeId && id !== tab.windowId)) {
      // fall through to gather (merge twins)
    } else {
      const existing = await findEquivalentTabInWindow(tab, homeId, settings);
      if (existing?.id != null) {
        await keepNewDropOlder(existing, tab, homeId, {
          skipFocus: !isUserIntent,
        });
        if (isUserIntent) {
          await assertStickyUserFocus();
        }
        return;
      }
      // fall through to gather (pulls tab into the family home)
    }
  }

  try {
    await gatherTabsIntoTicketWindow(key, tab, undefined, { followTabId });
  } catch (err) {
    console.warn("Ticket family window route failed:", key, err);
  }
}

/** How long a just-opened tab counts as "new" for switch-to-existing. */
const NEW_TAB_TTL_MS = 60_000;
/** @type {Map<number, number>} tabId → created at (user-opened tabs only) */
const newTabCreatedAt = new Map();
/** Tabs moved into their family window before they loaded, not grouped yet. */
const earlyMovedTabs = new Set();
/** New tabs whose first URL has not been through the early route yet. */
const earlyRoutePending = new Set();
/** onCreated during an undo restore must not treat those tabs as new. */
let undoRestoreUntil = 0;

/**
 * @param {number | null | undefined} tabId
 * @returns {boolean}
 */
function isNewTab(tabId) {
  const at = tabId == null ? undefined : newTabCreatedAt.get(tabId);
  return at != null && Date.now() - at < NEW_TAB_TTL_MS;
}

/**
 * An already-open tab showing the same page (dedupe rules / same PR / same
 * Jira key). Prefers one in the same window, then an active one.
 * @param {chrome.tabs.Tab} tab  url may be the pending (not yet loaded) URL
 * @param {DedupeSettings} settings
 * @returns {Promise<chrome.tabs.Tab | null>}
 */
async function findOpenDuplicate(tab, settings) {
  if (!tab?.url || tab.incognito) {
    return null;
  }
  const labelPath = chrome.runtime.getURL("label.html");
  const all = await chrome.tabs.query({});
  const dups = all.filter(
    (o) =>
      o.id != null &&
      o.id !== tab.id &&
      !o.incognito &&
      /^https?:/i.test(o.url || "") &&
      !(o.url || "").startsWith(labelPath) &&
      tabsAreEquivalent(tab, o, settings)
  );
  if (!dups.length) {
    return null;
  }
  return (
    dups.find((o) => o.windowId === tab.windowId) ||
    dups.find((o) => o.active) ||
    dups[0]
  );
}

/**
 * Keep the existing tab, close the new duplicate. Focus moves to the existing
 * tab only when the new tab was in front (a background ⌘-click stays quiet).
 * @param {chrome.tabs.Tab} newTab
 * @param {chrome.tabs.Tab} existing
 */
async function switchToExistingTab(newTab, existing) {
  const inFront = (await resolveFollowTabId(newTab)) != null;
  if (inFront && existing.id != null && existing.windowId != null) {
    setStickyUserTab(existing.id);
    // Activate first, then close — no flash of a neighbour tab.
    await focusTabInWindow(existing.windowId, existing.id, { followSticky: true });
  }
  await closeTabQuietly(newTab.id);
}

/**
 * Route a just-opened tab BEFORE its page loads, from the URL alone (Jira
 * links, branch names, PRs seen before):
 *  1. page already open → switch to it, close the new tab;
 *  2. family known (cache, even if old) → move the tab now;
 *  3. else ask Jira right away, in parallel with the page load, and move as
 *     soon as it answers (up to EARLY_LOOKUP_BUDGET_MS). The answer also warms
 *     the cache for the normal route after load, which still has the last word.
 * Only moves into an existing family window; new windows are the normal route's job.
 * @param {number} tabId
 * @param {string} url  pending or first committed URL
 * @param {{ force?: boolean }} [opts] force: run even though the first-URL pass is done
 */
async function earlyRouteNewTab(tabId, url, opts) {
  if (!opts?.force && !earlyRoutePending.has(tabId)) {
    return;
  }
  if (!/^https?:/i.test(url || "")) {
    return;
  }
  earlyRoutePending.delete(tabId);
  if (suppressLiveWork || workingDepth > 0 || routingTabIds.has(tabId)) {
    return; // bulk sort / our own move: the normal route handles it
  }

  if (isNewTab(tabId)) {
    const switched = await opLock.runExclusive("earlySwitchToExisting", () =>
      earlySwitchToExisting(tabId, url)
    );
    if (switched) {
      return;
    }
  }

  const settings = await loadSettings();
  if (!settings.autoRouteByTicket) {
    return;
  }
  let key = jiraKeyForRouting(url, "", { projects: settings.jiraProjectKeys });
  if (!key) {
    const identity = githubPullIdentity(url);
    if (identity) {
      key = (await loadPrJiraKey(identity.canonical)) || null;
    }
  }
  if (!key) {
    return;
  }
  const root = await earlyFamilyRoot(jiraOriginFromUrl(url) || defaultJiraOrigin(), key);
  if (!root || familyLookupFailed(key)) {
    return;
  }
  await opLock.runExclusive("earlyMoveToFamily", () => earlyMoveToFamily(tabId, root));
}

/**
 * @param {number} tabId
 * @param {string} url
 * @returns {Promise<boolean>} true when the tab is gone (switched / closed)
 */
async function earlySwitchToExisting(tabId, url) {
  /** @type {chrome.tabs.Tab} */
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (_) {
    return true;
  }
  if (tab.pinned || tab.incognito || !isNewTab(tabId)) {
    return false;
  }
  const settings = await loadSettings();
  const probe = { ...tab, url: tab.url || url };
  const existing = await findOpenDuplicate(probe, settings);
  if (!existing) {
    return false;
  }
  newTabCreatedAt.delete(tabId);
  await switchToExistingTab(probe, existing);
  return true;
}

/**
 * Family root for the early move: fresh cache → a family window keyed by it →
 * older cache (refreshed in the background) → Jira, within the time budget.
 * @param {string} origin
 * @param {string} key
 * @returns {Promise<string | null>}
 */
async function earlyFamilyRoot(origin, key) {
  const upper = String(key).toUpperCase();
  await loadFamilyCache();
  const fresh = rootForKeyCached(upper);
  if (fresh) {
    return fresh;
  }
  const map = await loadTicketWindows();
  if (map[upper] != null) {
    return upper; // the key is itself a family root with a window
  }
  // Start the real lookup now either way: it refreshes an old entry and warms
  // the cache for the route after load.
  const lookup = resolveFamilyRoot(origin, upper).catch(() => null);
  const stale = rootForKeyStale(upper);
  if (stale) {
    return stale;
  }
  return Promise.race([
    lookup,
    new Promise((resolve) => setTimeout(() => resolve(null), EARLY_LOOKUP_BUDGET_MS)),
  ]);
}

/**
 * Move a new tab into its family's existing window (only if it has one).
 * @param {number} tabId
 * @param {string} root
 */
async function earlyMoveToFamily(tabId, root) {
  /** @type {chrome.tabs.Tab} */
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (_) {
    return;
  }
  if (tab.pinned || tab.incognito || tab.windowId == null) {
    return;
  }
  const map = await pruneTicketWindows();
  let homeId = map[root];
  if (homeId == null) {
    homeId = await findWindowByFamilyLabel(root);
  }
  if (homeId == null || homeId === tab.windowId) {
    return;
  }
  const follow = (await resolveFollowTabId(tab)) != null;
  if (follow) {
    setStickyUserTab(tabId);
  }
  markSelfChange();
  try {
    await chrome.tabs.move(tabId, { windowId: homeId, index: -1 });
  } catch (err) {
    console.warn("Early route move failed (normal route will retry):", tabId, err);
    return;
  }
  earlyMovedTabs.add(tabId);
  if (follow) {
    await focusTabInWindow(homeId, tabId, { followSticky: true });
  }
}

/**
 * Navigation in an existing tab: start the family lookup as soon as the URL is
 * known, so the route after load does not wait on Jira.
 * @param {string} url
 */
function prefetchFamilyForUrl(url) {
  loadSettings()
    .then(async (settings) => {
      if (!settings.autoRouteByTicket) {
        return;
      }
      const key = jiraKeyForRouting(url, "", { projects: settings.jiraProjectKeys });
      if (!key) {
        return;
      }
      await loadFamilyCache();
      if (rootForKeyCached(key.toUpperCase())) {
        return;
      }
      await resolveFamilyRoot(jiraOriginFromUrl(url) || defaultJiraOrigin(), key);
    })
    .catch(() => {});
}

/**
 * @param {number} tabId
 * @param {number} [delayMs]
 */
function scheduleRoute(tabId, delayMs = ROUTE_DEBOUNCE_MS) {
  const prev = routeTimers.get(tabId);
  if (prev) {
    clearTimeout(prev);
  }
  const timer = setTimeout(() => {
    routeTimers.delete(tabId);
    chrome.tabs
      .get(tabId)
      .then((tab) => routeTabToTicketWindow(tab))
      .catch(() => {
        // tab closed
      });
  }, delayMs);
  routeTimers.set(tabId, timer);
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // Navigation wipes the injected pin (window.__tabSorterTitlePin) — forget it so the
  // next apply really re-injects (e.g. Jira login page replacing the issue).
  if (changeInfo.status === "loading" || changeInfo.url) {
    pinnedTitleApplied.delete(tabId);
  }
  if (
    changeInfo.status === "complete" &&
    tab.active &&
    tab.windowId != null &&
    !suppressLiveWork &&
    workingDepth === 0
  ) {
    ensureWindowTitlePinned(tab.windowId, tabId).catch(() => {});
  }
  if (routingTabIds.has(tabId)) {
    return;
  }
  // New tab: route from the URL as soon as it is known, before the page loads.
  if (earlyRoutePending.has(tabId) && !suppressLiveWork && workingDepth === 0) {
    const earlyUrl =
      changeInfo.url ||
      (changeInfo.status === "loading" ? tab.pendingUrl || tab.url || "" : "");
    if (earlyUrl) {
      earlyRouteNewTab(tabId, earlyUrl).catch(() => {});
    }
  } else if (changeInfo.url && !suppressLiveWork && workingDepth === 0) {
    prefetchFamilyForUrl(changeInfo.url);
  }
  // Route on URL/complete only — not on every title change (pin was causing storms).
  if (!(changeInfo.url || changeInfo.status === "complete")) {
    return;
  }
  // Queue only during bulk sort. Do not drop when the op lock is busy — schedule
  // so the route waits its turn (cleanup/live route holding the lock).
  if (suppressLiveWork || workingDepth > 0) {
    opLock.queuePendingRouteTab(tabId);
    return;
  }
  scheduleRoute(tabId);
});

/**
 * pr-key.js (content script on GitHub PR pages) reports the Jira key it read
 * from the page itself, so routing does not download the same PR again.
 */
chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.type !== "pr-jira-key") {
    return;
  }
  const tab = sender?.tab;
  const identity = githubPullIdentity(sender?.url || tab?.url || "");
  if (tab?.id == null || !identity || identity.canonical !== message.canonical) {
    return;
  }
  loadSettings()
    .then(async () => {
      const [key] = jiraKeysFromText(String(message.key || ""), { allowLoose: false });
      if (!key) {
        return undefined;
      }
      if (prJiraKeyCached(identity.canonical) !== key) {
        await rememberPrJiraKey(identity.canonical, key);
      }
      if (isNewTab(tab.id)) {
        return earlyRouteNewTab(tab.id, identity.canonical, { force: true });
      }
      return undefined;
    })
    .catch(() => {});
});

chrome.tabs.onCreated.addListener((tab) => {
  if (tab.id == null) {
    return;
  }
  // Only sticky when the new tab is what the user is looking at (active).
  // Background Cmd+click must not steal focus from the current tab.
  if (tab.active) {
    setStickyUserTab(tab.id);
  }
  if (Date.now() >= undoRestoreUntil) {
    newTabCreatedAt.set(tab.id, Date.now());
    earlyRoutePending.add(tab.id);
  }
  if (suppressLiveWork || workingDepth > 0) {
    opLock.queuePendingRouteTab(tab.id);
    return;
  }
  // Link-opened tabs usually know their URL already (pendingUrl).
  const earlyUrl = tab.pendingUrl || tab.url || "";
  if (earlyUrl) {
    earlyRouteNewTab(tab.id, earlyUrl).catch(() => {});
  }
  scheduleRoute(tab.id, ROUTE_DEBOUNCE_MS + 200);
});

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  if (suppressLiveWork || workingDepth > 0) {
    return;
  }
  // Extension moves/closes/focus fire onActivated for a neighbour — ignore those.
  const acceptUser = shouldAcceptUserActivation();
  if (acceptUser) {
    setStickyUserTab(activeInfo.tabId);
  }
  const prev = lastPinnedTabByWindow.get(activeInfo.windowId);
  // Pin the new active tab first (so Dock never flashes a raw title), then
  // clear the previous tab's injected pin.
  await ensureWindowTitlePinned(activeInfo.windowId, activeInfo.tabId);
  if (prev != null && prev !== activeInfo.tabId) {
    await clearPinnedTitle(prev);
  }
  if (!(await resolvePinnedWindowTitle(activeInfo.windowId)) && prev != null) {
    lastPinnedTabByWindow.delete(activeInfo.windowId);
  }
  // Skip scheduling a route for self-caused activations (avoids focus fights).
  if (!acceptUser) {
    return;
  }
  // Clicking a tab also live-dedupes (e.g. two copies of the same PR already open).
  if (!opLock.isBusy()) {
    scheduleRoute(activeInfo.tabId, ROUTE_DEBOUNCE_MS);
  } else {
    opLock.queuePendingRouteTab(activeInfo.tabId);
  }
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE || suppressLiveWork || workingDepth > 0) {
    return;
  }
  chrome.tabs
    .query({ active: true, windowId })
    .then(([active]) => {
      if (active?.id != null) {
        return ensureWindowTitlePinned(windowId, active.id);
      }
      return undefined;
    })
    .catch(() => {});
});

chrome.tabs.onDetached.addListener((tabId) => {
  pinnedTitleApplied.delete(tabId);
  for (const [windowId, pinnedTabId] of lastPinnedTabByWindow) {
    if (pinnedTabId === tabId) {
      lastPinnedTabByWindow.delete(windowId);
    }
  }
  clearPinnedTitle(tabId).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  pinnedTitleApplied.delete(tabId);
  newTabCreatedAt.delete(tabId);
  earlyRoutePending.delete(tabId);
  earlyMovedTabs.delete(tabId);
  for (const [windowId, pinnedTabId] of lastPinnedTabByWindow) {
    if (pinnedTabId === tabId) {
      lastPinnedTabByWindow.delete(windowId);
    }
  }
  scheduleEmptyWindowCleanup(null);
});

chrome.tabs.onAttached.addListener(() => {
  scheduleEmptyWindowCleanup(null);
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  const map = await loadTicketWindows();
  let changed = false;
  for (const [key, id] of Object.entries(map)) {
    if (id === windowId) {
      delete map[key];
      changed = true;
    }
  }
  if (changed) {
    await saveTicketWindows(map);
  }
  const pinned = await loadPinnedWindowTitles();
  if (pinned[String(windowId)]) {
    delete pinned[String(windowId)];
    await savePinnedWindowTitles(pinned);
  }
});
