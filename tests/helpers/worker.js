/**
 * Loads the real service worker (background.js + importScripts) into a vm with
 * an in-memory model of Chrome. Not a test file.
 *
 * The model copies the Chrome behaviour that matters for "who ends up where":
 *  - tabs.group without a window creates the group in the FOCUSED window
 *  - a tab moved to another window leaves its group; a neighbour is activated
 *  - a window whose last tab leaves is closed
 *  - every change fires the matching tabs / windows events, also for changes
 *    the extension made itself (that is what makes bouncing possible)
 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..", "..");
const ORIGIN = "https://acme.atlassian.net";
/** The made-up workplace the tests run in (stands in for config.local.json). */
const ACME = { jiraSiteUrl: ORIGIN, jiraProjectKeys: ["ACME"], ticketMinDigits: 4, branchInfixes: ["AI"] };
const LABEL_PATH = "chrome-extension://test/label.html";

/**
 * @param {{
 *   issues?: Record<string, { epic?: boolean, parent?: string, links?: string[] }>,
 *   windows?: Array<{ id: number, focused?: boolean, state?: string }>,
 *   tabs?: Array<object>,
 *   local?: object,
 *   session?: object,
 *   fetchDelayMs?: number,
 *   groups?: Array<{ id: number, windowId: number, title: string }>,
 *   githubPages?: Record<string, { redirectTo?: string, html?: string }>,
 *   virtualTime?: boolean,  use advance(ms) instead of real waiting
 *   config?: object | null, config.local.json (null = there is none)
 *   source?: string,        background.js text to run (default: the real file)
 * }} [opts]
 */
function loadWorker({
  issues = {}, windows = [], tabs = [], local = {}, session = {}, fetchDelayMs = 0,
  groups: initialGroups = [], githubPages = {}, virtualTime = false, source = null, config = ACME,
} = {}) {
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const store = { local: clone(local), session: clone(session), sync: {} };
  const area = (obj) => ({
    get: async (k) => {
      if (k == null) return clone(obj);
      const out = {};
      for (const key of [].concat(k)) if (key in obj) out[key] = clone(obj[key]);
      return out;
    },
    set: async (o) => { Object.assign(obj, clone(o)); },
    remove: async (k) => { for (const key of [].concat(k)) delete obj[key]; },
  });

  // ---- events (listeners are dropped when the worker restarts) ----
  const events = [];
  const event = () => {
    const fns = [];
    const e = { addListener: (fn) => fns.push(fn), fire: (...a) => fns.map((fn) => fn(...a)), fns };
    events.push(e);
    return e;
  };
  /** Chrome delivers events asynchronously. */
  const emit = (e, ...args) => queueMicrotask(() => e.fire(...args));

  // ---- clock ----
  let clock = Date.now();
  let timerSeq = 1;
  /** `chrome: true` = Chrome's own work (a page loading), survives a worker restart. */
  /** @type {Map<number, { at: number, fn: Function, every?: number, chrome?: boolean }>} */
  const timers = new Map();
  const vSetTimeout = (fn, ms = 0) => { const id = timerSeq++; timers.set(id, { at: clock + ms, fn }); return id; };
  const vSetInterval = (fn, ms) => { const id = timerSeq++; timers.set(id, { at: clock + ms, fn, every: ms }); return id; };
  const vClear = (id) => { timers.delete(id); };
  const unref = (t) => { t.unref?.(); return t; };
  const time = virtualTime
    ? { setTimeout: vSetTimeout, clearTimeout: vClear, setInterval: vSetInterval, clearInterval: vClear }
    : {
        setTimeout: (fn, ms) => unref(setTimeout(fn, ms)), clearTimeout,
        setInterval: (fn, ms) => unref(setInterval(fn, ms)), clearInterval,
      };
  /** Everything in the model resolves on microtasks, so one macrotask drains it. */
  const drain = () => new Promise((r) => setImmediate(r));

  /** Virtual time only: run timers up to `ms` from now, in order. */
  async function advance(ms) {
    const end = clock + ms;
    await drain();
    for (;;) {
      let next = null;
      for (const [id, t] of timers) if (t.at <= end && (!next || t.at < next.t.at)) next = { id, t };
      if (!next) break;
      clock = Math.max(clock, next.t.at);
      if (next.t.every) next.t.at = clock + next.t.every;
      else timers.delete(next.id);
      next.t.fn();
      await drain();
    }
    clock = end;
    await drain();
  }

  // ---- tabs / windows / groups ----
  const calls = { getAll: 0, fetch: [], windowFocus: [], removed: [], windowCreate: 0, crossMoves: [], groupInCurrentWindow: 0, optionsOpened: 0 };
  const warnings = [];
  const state = {
    focusedWindowId: (windows.find((w) => w.focused) || windows[0] || {}).id ?? null,
    jiraUp: true,
    /** @type {null | ((key: string) => boolean)} true → this one request fails */
    jiraFails: null,
  };
  let nextTabId = 1000;
  let nextGroupId = 900;
  let nextWindowId = 5000;
  const allTabs = tabs.map((t) => ({ pinned: false, active: false, incognito: false, groupId: -1, ...t }));
  /** @type {Map<number, { id: number, state: string }>} */
  const wins = new Map(windows.map((w) => [w.id, { id: w.id, state: w.state || "normal" }]));
  const groups = new Map(initialGroups.map((g) => [g.id, { ...g }]));

  const find = (id) => allTabs.find((t) => t.id === id);
  const need = (id) => { const t = find(id); if (!t) throw new Error("No tab with id: " + id); return t; };
  const needWin = (id) => { const w = wins.get(id); if (!w) throw new Error("No window with id: " + id); return w; };
  /** Pinned tabs always come first. */
  const inWindow = (windowId) =>
    allTabs.filter((t) => t.windowId === windowId)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.index - b.index);
  const reindex = (windowId) => inWindow(windowId).forEach((t, i) => { t.index = i; });
  const pruneGroups = () => {
    for (const id of [...groups.keys()]) if (!allTabs.some((t) => t.groupId === id)) groups.delete(id);
  };

  function focusWindow(id) {
    if (state.focusedWindowId === id) return;
    state.focusedWindowId = id;
    emit(chrome.windows.onFocusChanged, id ?? -1);
  }
  function activate(t) {
    if (t.active) return;
    for (const o of inWindow(t.windowId)) o.active = false;
    t.active = true;
    emit(chrome.tabs.onActivated, { tabId: t.id, windowId: t.windowId });
  }
  /** After tabs left `windowId`: close it if empty, else make sure one tab is active. */
  function afterLeave(windowId) {
    const rest = inWindow(windowId);
    if (!rest.length) {
      if (wins.delete(windowId)) {
        emit(chrome.windows.onRemoved, windowId);
        if (state.focusedWindowId === windowId) focusWindow([...wins.keys()][0] ?? null);
      }
      return;
    }
    reindex(windowId);
    if (!rest.some((t) => t.active)) activate(rest[rest.length - 1]);
  }
  /** Put a tab in another window (Chrome: leaves its group, not active there). */
  function transfer(t, targetId, index) {
    const from = t.windowId;
    emit(chrome.tabs.onDetached, t.id, { oldWindowId: from, oldPosition: t.index });
    const lonely = !inWindow(targetId).length;
    t.windowId = targetId;
    t.index = index;
    t.active = false;
    t.groupId = -1;
    calls.crossMoves.push({ tabId: t.id, from, to: targetId });
    reindex(targetId);
    emit(chrome.tabs.onAttached, t.id, { newWindowId: targetId, newPosition: t.index });
    if (lonely) activate(t);
    afterLeave(from);
  }

  const chrome = {
    runtime: {
      getURL: (p) => `chrome-extension://test/${p}`, onInstalled: event(), onMessage: event(),
      openOptionsPage: async () => { calls.optionsOpened += 1; },
    },
    storage: { local: area(store.local), session: area(store.session), sync: area(store.sync) },
    contextMenus: { removeAll: async () => {}, create() {}, onClicked: event() },
    action: { onClicked: event(), setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    commands: { onCommand: event() },
    alarms: { onAlarm: event(), clear: async () => true, create: async () => {} },
    scripting: { executeScript: async () => [] },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      get: async (id) => { const g = groups.get(id); if (!g) throw new Error("No group with id: " + id); return { ...g }; },
      update: async (id, props) => { const g = groups.get(id); if (!g) throw new Error("No group with id: " + id); Object.assign(g, props); return { ...g }; },
      query: async (q = {}) => [...groups.values()].filter((g) => q.windowId == null || g.windowId === q.windowId).map((g) => ({ ...g })),
    },
    tabs: {
      onUpdated: event(), onCreated: event(), onActivated: event(), onDetached: event(),
      onRemoved: event(), onAttached: event(),
      sendMessage: async () => {},
      query: async (q = {}) => {
        let list = q.windowId != null ? inWindow(q.windowId) : [...allTabs];
        if (q.lastFocusedWindow || q.currentWindow) list = list.filter((t) => t.windowId === state.focusedWindowId);
        if (q.active) list = list.filter((t) => t.active);
        return list.map((t) => ({ ...t }));
      },
      get: async (id) => ({ ...need(id) }),
      // Like Chrome: a just-created tab has not committed — url "" + pendingUrl.
      create: async ({ windowId = state.focusedWindowId, url, index = 1e9, pinned = false, active = true }) => {
        needWin(windowId);
        const t = { id: nextTabId++, windowId, url: "", pendingUrl: url, pinned, active: false, incognito: false, groupId: -1, index: index - 0.5 };
        allTabs.push(t);
        reindex(windowId);
        emit(chrome.tabs.onCreated, { ...t, active });
        if (active) activate(t);
        // Extension pages commit at once.
        if (virtualTime && String(url).startsWith("chrome-extension:")) timers.set(timerSeq++, { at: clock + 5, fn: () => finishLoad(t.id), chrome: true });
        return { ...t };
      },
      move: async (ids, { index, windowId }) => {
        const list = [].concat(ids).map(need);
        const target = windowId ?? list[0].windowId;
        needWin(target);
        const at = index < 0 ? 1e9 : index;
        list.forEach((t, i) => {
          if (t.windowId !== target) transfer(t, target, at + i * 1e-3 - 0.5);
        });
        const rest = inWindow(target).filter((t) => !list.includes(t));
        rest.splice(index < 0 ? rest.length : index, 0, ...list);
        rest.forEach((t, i) => { t.index = i; });
        reindex(target);
        pruneGroups();
        const out = list.map((t) => ({ ...t }));
        return Array.isArray(ids) ? out : out[0];
      },
      update: async (id, props) => {
        const t = need(id);
        const { active, url, pinned, ...rest } = props;
        Object.assign(t, rest);
        if (pinned != null && pinned !== t.pinned) {
          t.pinned = pinned;
          if (pinned) t.groupId = -1;
          reindex(t.windowId);
          pruneGroups();
        }
        if (url != null) {
          t.url = url;
          emit(chrome.tabs.onUpdated, id, { status: "loading", url }, { ...t });
        }
        if (active) activate(t);
        return { ...t };
      },
      remove: async (ids) => {
        for (const id of [].concat(ids)) {
          const t = need(id);
          allTabs.splice(allTabs.indexOf(t), 1);
          calls.removed.push(id);
          emit(chrome.tabs.onRemoved, id, { windowId: t.windowId });
          afterLeave(t.windowId);
        }
        pruneGroups();
      },
      // Chrome: with no groupId, the new group is created in createProperties.windowId
      // or else the CURRENT (focused) window, and the tabs are moved there.
      group: async ({ tabIds, groupId, createProperties }) => {
        const list = [].concat(tabIds).map(need);
        let gid = groupId;
        if (gid == null) {
          if (createProperties?.windowId == null) calls.groupInCurrentWindow += 1;
          gid = nextGroupId++;
          groups.set(gid, { id: gid, windowId: createProperties?.windowId ?? state.focusedWindowId, title: "" });
        }
        const g = groups.get(gid);
        if (!g) throw new Error("No group with id: " + gid);
        for (const t of list) {
          t.pinned = false; // Chrome silently unpins
          if (t.windowId !== g.windowId) transfer(t, g.windowId, 1e9);
          t.groupId = gid;
        }
        pruneGroups();
        return gid;
      },
    },
    windows: {
      onRemoved: event(), onFocusChanged: event(),
      WINDOW_ID_NONE: -1,
      get: async (id) => ({ ...needWin(id), focused: id === state.focusedWindowId }),
      getAll: async () => {
        calls.getAll += 1;
        return [...wins.values()].map((w) => ({
          ...w, type: "normal", focused: w.id === state.focusedWindowId,
          tabs: inWindow(w.id).map((t) => ({ ...t })),
        }));
      },
      getLastFocused: async () => ({ id: state.focusedWindowId }),
      update: async (id, props) => {
        const w = needWin(id);
        if (props.state) w.state = props.state;
        if (props.focused) {
          if (w.state === "minimized") w.state = "normal";
          calls.windowFocus.push(id);
          focusWindow(id);
        }
        return { ...w };
      },
      create: async ({ tabId, focused } = {}) => {
        calls.windowCreate += 1;
        const id = nextWindowId++;
        wins.set(id, { id, state: "normal" });
        if (tabId != null) {
          transfer(need(tabId), id, 0);
          pruneGroups();
        }
        if (focused) focusWindow(id);
        return { id };
      },
      remove: async (id) => {
        needWin(id);
        for (const t of inWindow(id)) {
          allTabs.splice(allTabs.indexOf(t), 1);
          calls.removed.push(t.id);
          emit(chrome.tabs.onRemoved, t.id, { windowId: id, isWindowClosing: true });
        }
        wins.delete(id);
        pruneGroups();
        emit(chrome.windows.onRemoved, id);
        if (state.focusedWindowId === id) focusWindow([...wins.keys()][0] ?? null);
      },
    },
  };

  // ---- network ----
  const respond = (data, ok = true) => ({ ok, json: async () => data, text: async () => "" });
  const fetchImpl = async (url) => {
    if (String(url).startsWith("chrome-extension://test/")) {
      if (String(url).endsWith("/config.local.json") && config) return respond(config);
      throw new TypeError("Failed to fetch"); // Chrome's answer for a missing file
    }
    calls.fetch.push(String(url));
    if (fetchDelayMs) await new Promise((r) => time.setTimeout(r, fetchDelayMs));
    const page = githubPages[String(url)];
    if (page) {
      return {
        ok: true,
        redirected: Boolean(page.redirectTo),
        url: page.redirectTo || String(url),
        text: async () => page.html || "",
        json: async () => { throw new Error("not json"); },
      };
    }
    const m = String(url).match(/\/rest\/api\/[23]\/issue\/([^?]+)/);
    if (!m) return respond(null, false);
    if (!state.jiraUp) throw new TypeError("Failed to fetch");
    const key = decodeURIComponent(m[1]);
    if (state.jiraFails?.(key)) throw new TypeError("Failed to fetch");
    const issue = issues[key];
    if (!issue) return respond(null, false);
    return respond({
      fields: {
        summary: `${key} summary`,
        status: { statusCategory: { key: "indeterminate" } },
        parent: issue.parent ? { key: issue.parent } : undefined,
        issuetype: { name: issue.epic ? "Epic" : "Task", hierarchyLevel: issue.epic ? 1 : 0 },
        issuelinks: (issue.links || []).map((k) => ({ outwardIssue: { key: k } })),
      },
    });
  };

  // ---- the service worker ----
  let ctx;
  function boot() {
    for (const e of events) e.fns.length = 0;
    for (const [id, t] of timers) if (!t.chrome) timers.delete(id);
    ctx = {
      chrome, fetch: fetchImpl, location: { protocol: "chrome-extension:" }, AbortSignal, URL, URLSearchParams, ...time,
      console: virtualTime
        ? { ...console, info() {}, warn: (...a) => warnings.push(a.map(String).join(" ")), error: (...a) => warnings.push(a.map(String).join(" ")) }
        : console,
    };
    ctx.self = ctx;
    vm.createContext(ctx);
    if (virtualTime) {
      ctx.__now = () => clock;
      vm.runInContext("Date.now = () => __now();", ctx);
    }
    ctx.importScripts = (...files) => {
      for (const f of files) vm.runInContext(fs.readFileSync(path.join(ROOT, f), "utf8"), ctx, { filename: f });
    };
    vm.runInContext(source ?? fs.readFileSync(path.join(ROOT, "background.js"), "utf8"), ctx, { filename: "background.js" });
    // Tests that call a plain helper directly get the settings right away. With
    // virtualTime nothing helps: the code must load them itself, as in Chrome.
    if (!virtualTime) ctx.applySettings(config || {});
  }
  boot();

  // ---- things the user / Chrome does ----
  /** Open a tab (e.g. from a link). */
  function openTab({ windowId, url, title, active = true }) {
    needWin(windowId);
    if (active) for (const o of inWindow(windowId)) o.active = false;
    const t = { id: nextTabId++, windowId, url: "", pendingUrl: url, title, pinned: false, active, incognito: false, groupId: -1, index: inWindow(windowId).length };
    allTabs.push(t);
    chrome.tabs.onCreated.fire({ ...t });
    if (active) emit(chrome.tabs.onActivated, { tabId: t.id, windowId });
    return t.id;
  }

  /** The page finished loading (Chrome fires onUpdated complete). */
  function finishLoad(tabId) {
    const t = find(tabId);
    if (!t) return;
    t.url = t.url || t.pendingUrl;
    delete t.pendingUrl;
    t.status = "complete";
    chrome.tabs.onUpdated.fire(tabId, { status: "complete" }, { ...t });
  }

  /** Real time only: let queued promises / the op lock drain. */
  const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

  return {
    get ctx() { return ctx; },
    chrome, store, calls, warnings, state, allTabs, groups, wins, inWindow, find,
    openTab, finishLoad, settle, advance,
    /** User clicks a tab. */
    clickTab(id) { const t = need(id); focusWindow(t.windowId); activate(t); },
    /** User brings a window to the front. */
    focusWindow,
    closeTab: (id) => chrome.tabs.remove(id),
    /** Chrome stopped the idle worker and starts it again: memory gone, storage kept. */
    restartWorker: boot,
    /** Extension reloaded: storage.session is cleared too. */
    reloadExtension() { for (const k of Object.keys(store.session)) delete store.session[k]; boot(); },
    run: (code) => vm.runInContext(code, ctx),
  };
}

module.exports = { loadWorker, ROOT, ORIGIN, LABEL_PATH, ACME };
