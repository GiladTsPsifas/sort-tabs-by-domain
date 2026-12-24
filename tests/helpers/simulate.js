/**
 * Random but repeatable "day in the browser": a mix of personal and ticket
 * tabs, random user actions, Jira going up and down — and the rules that must
 * hold after every step. Not a test file.
 */
const { loadWorker, ORIGIN, LABEL_PATH, ACME } = require("./worker.js");

/** Small seeded random generator: the same seed always gives the same run. */
function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    chance: (p) => next() < p,
    int: (n) => Math.floor(next() * n),
    pick: (list) => list[Math.floor(next() * list.length)],
  };
}

/** Epic → stories → sub-tasks, plus one loose ticket. */
const ISSUES = {
  "ACME-2001": { epic: true }, "ACME-2002": { parent: "ACME-2001" }, "ACME-2003": { parent: "ACME-2001" },
  "ACME-2004": { parent: "ACME-2002" },
  "ACME-3001": { epic: true }, "ACME-3002": { parent: "ACME-3001" }, "ACME-3003": { parent: "ACME-3001" },
  "ACME-4001": { epic: true }, "ACME-4002": { parent: "ACME-4001" },
  "ACME-5001": {},
};
/** A second project that reuses the same numbers: nothing may mix them up. */
const OPS_ISSUES = {
  "OPS-2001": { epic: true }, "OPS-2002": { parent: "OPS-2001" }, "OPS-2003": { parent: "OPS-2001" },
  "OPS-4002": {}, "OPS-5001": {},
};
const ALL_ISSUES = { ...ISSUES, ...OPS_ISSUES };
const rootOf = (key) => (ALL_ISSUES[key]?.parent ? rootOf(ALL_ISSUES[key].parent) : key);

const ticketPage = (key) => ({ url: `${ORIGIN}/browse/${key}`, title: `[${key}] ${key} summary - Jira` });
const prPage = (key) => {
  const [project, num] = key.split("-");
  return {
    url: `https://github.com/acme/${project}/pull/${num}`,
    title: `${project} ${num} fix by me · Pull Request #${num} · acme/${project}`,
  };
};
const PERSONAL_SITES = ["mail.google.com/mail/u", "www.reddit.com/r", "www.instagram.com/p", "www.google.com/search", "docs.example/d"];

/** Real ticket of a tab, or null for a personal tab. */
function keyOfTab(t) {
  const url = t.url || t.pendingUrl || "";
  const m = url.match(/\/browse\/([A-Z]+)-(\d+)/) || url.match(/github\.com\/acme\/([A-Z]+)\/pull\/(\d+)/);
  return m ? `${m[1]}-${m[2]}` : null;
}
const isLabel = (t) => (t.url || t.pendingUrl || "").startsWith(LABEL_PATH);
const labelKey = (t) => new URL(t.url || t.pendingUrl).searchParams.get("key");

/**
 * @param {number} seed
 * @param {{ source?: string, messy?: boolean, flakyJira?: boolean, twoProjects?: boolean }} [opts]
 *   twoProjects: ACME and OPS, with colliding ticket numbers
 *   messy: start from the Dec 24 state (number-titled groups in personal windows)
 */
function makeBrowser(seed, opts = {}) {
  const r = rng(seed);
  const issues = opts.twoProjects ? ALL_ISSUES : ISSUES;
  const config = opts.twoProjects ? { ...ACME, jiraProjectKeys: ["ACME", "OPS"] } : ACME;
  const KEYS = Object.keys(issues);
  /** What the extension should call a ticket on a group chip. */
  const chipName = (key) => (opts.twoProjects ? key : key.split("-")[1]);
  let id = 10;
  let serial = 0;
  const personal = () => {
    serial += 1;
    return { url: `https://${r.pick(PERSONAL_SITES)}/${seed}-${serial}`, title: r.chance(0.3) ? "ACME-2002 notes" : `Page ${serial}` };
  };
  const tabs = [];
  const groups = [];
  const windows = [{ id: 1, focused: true }, { id: 2 }];
  if (r.chance(0.4)) windows.push({ id: 3, state: "minimized" });
  for (const w of windows) {
    let index = 0;
    const add = (page, extra = {}) => tabs.push({ id: id++, windowId: w.id, index: index++, active: index === 1, ...page, ...extra });
    if (r.chance(0.4)) add(personal(), { pinned: true });
    const gid = w.id * 100;
    if (r.chance(0.5)) {
      groups.push({ id: gid, windowId: w.id, title: "Research" });
      add(personal(), { groupId: gid });
      add(personal(), { groupId: gid });
    }
    if (opts.messy) {
      groups.push({ id: gid + 1, windowId: w.id, title: chipName(r.pick(KEYS)) });
      add(personal(), { groupId: gid + 1 });
      add(ticketPage(r.pick(KEYS)), { groupId: gid + 1 });
    }
    add(personal());
    for (let i = r.int(3); i > 0; i -= 1) add((r.chance(0.5) ? ticketPage : prPage)(r.pick(KEYS)));
    add(personal());
  }
  const browser = loadWorker({ issues, config, windows, tabs, groups, virtualTime: true, fetchDelayMs: 40, source: opts.source });

  /** What the user owns and the extension must leave alone: tab id → place. */
  const mine = new Map();
  const claim = (t) => mine.set(t.id, { windowId: t.windowId, group: browser.groups.get(t.groupId)?.title ?? null, pinned: t.pinned });
  for (const t of browser.allTabs) if (!keyOfTab(t)) claim(t);
  /** Personal tabs opened inside a ticket window: may travel with it, nothing else. */
  const guests = new Set();
  const userGroups = new Set(groups.map((g) => g.id));
  const personalWindows = new Set(windows.map((w) => w.id));
  const log = [];

  /** Rules that hold at any time, whatever Jira does. */
  function problems() {
    const out = [];
    const { allTabs, inWindow, wins } = browser;
    const chip = (t) => browser.groups.get(t.groupId)?.title ?? null;
    for (const [tabId, was] of mine) {
      const t = browser.find(tabId);
      if (!t) { out.push(`personal tab ${tabId} was closed`); continue; }
      if (t.windowId !== was.windowId) out.push(`personal tab ${tabId} moved from window ${was.windowId} to ${t.windowId}`);
      if (chip(t) !== was.group) out.push(`personal tab ${tabId} went from group ${was.group} to ${chip(t)}`);
      if (t.pinned !== was.pinned) out.push(`personal tab ${tabId} pinned state changed`);
    }
    for (const tabId of guests) {
      const t = browser.find(tabId);
      if (!t) out.push(`personal tab ${tabId}, opened in a ticket window, was closed`);
      else if (chip(t) !== null) out.push(`personal tab ${tabId}, opened in a ticket window, was put in group ${chip(t)}`);
    }
    for (const w of wins.keys()) {
      const list = inWindow(w);
      const labels = list.filter(isLabel);
      if (labels.length > 1) out.push(`window ${w} has ${labels.length} label tabs`);
      if (labels.length && list.some((t) => mine.has(t.id))) out.push(`personal window ${w} was turned into family window ${labelKey(labels[0])}`);
      for (const l of labels) if (!KEYS.includes(labelKey(l))) out.push(`window ${w} is labelled with unknown ticket ${labelKey(l)}`);
    }
    for (const g of browser.groups.values()) {
      if (userGroups.has(g.id)) continue; // there before the extension ran
      const label = inWindow(g.windowId).find(isLabel);
      if (!label) out.push(`ticket group "${g.title}" is in window ${g.windowId}, which is not a family window`);
      else if (chipName(labelKey(label)) !== g.title) out.push(`ticket group "${g.title}" is in family window ${labelKey(label)}`);
      for (const t of allTabs) {
        if (t.groupId !== g.id) continue;
        const key = keyOfTab(t);
        if (!key) out.push(`non-ticket tab ${t.id} is in ticket group "${g.title}"`);
        else if (label && key.split("-")[0] !== labelKey(label).split("-")[0]) out.push(`${key} is in ticket group "${g.title}" of ${labelKey(label)}`);
      }
    }
    if (browser.calls.groupInCurrentWindow) out.push("a group was created without saying in which window");
    return out;
  }

  /** Extra rules once Jira works and everything has been sorted. */
  function problemsWhenSorted() {
    const out = [];
    const home = new Map();
    for (const w of browser.wins.keys()) {
      const label = browser.inWindow(w).find(isLabel);
      if (!label) continue;
      const n = labelKey(label);
      if (home.has(n)) out.push(`family ${n} has two windows`);
      home.set(n, w);
    }
    for (const t of browser.allTabs) {
      const key = keyOfTab(t);
      if (!key) continue;
      const root = rootOf(key);
      if (home.get(root) !== t.windowId) out.push(`${key} is in window ${t.windowId}, its family ${root} lives in ${home.get(root)}`);
    }
    for (const n of home.keys()) if (!KEYS.some((k) => rootOf(k) === n)) out.push(`window for ${n}, which is not a family of its own`);
    return out;
  }

  const actions = {
    async openTicket() {
      const key = r.pick(KEYS);
      const page = (r.chance(0.5) ? ticketPage : prPage)(key);
      const windowId = r.pick([...browser.wins.keys()]);
      const active = r.chance(0.6);
      log.push(`open ${page.url} in ${windowId}${active ? "" : " (background)"}`);
      const tabId = browser.openTab({ windowId, ...page, active });
      await browser.advance(r.pick([50, 300, 1500]));
      browser.finishLoad(tabId);
    },
    async openPersonal() {
      const windowId = r.pick([...browser.wins.keys()].filter((w) => personalWindows.has(w)));
      const page = personal();
      log.push(`open ${page.url} in ${windowId}`);
      const tabId = browser.openTab({ windowId, ...page, active: r.chance(0.6) });
      claim(browser.find(tabId));
      await browser.advance(200);
      browser.finishLoad(tabId);
    },
    async openPersonalInTicketWindow() {
      const list = [...browser.wins.keys()].filter((w) => browser.inWindow(w).some(isLabel));
      if (!list.length) return;
      const windowId = r.pick(list);
      const page = personal();
      log.push(`open ${page.url} in ticket window ${windowId}`);
      const tabId = browser.openTab({ windowId, ...page, active: r.chance(0.6) });
      guests.add(tabId);
      await browser.advance(200);
      browser.finishLoad(tabId);
    },
    async clickTab() {
      const t = r.pick(browser.allTabs);
      log.push(`click tab ${t.id} (${t.url || t.pendingUrl})`);
      browser.clickTab(t.id);
    },
    async switchWindow() {
      const w = r.pick([...browser.wins.keys()]);
      log.push(`focus window ${w}`);
      browser.focusWindow(w);
    },
    async closeTicketTab() {
      const list = browser.allTabs.filter((t) => keyOfTab(t));
      if (!list.length) return;
      const t = r.pick(list);
      log.push(`close tab ${t.id} (${t.url || t.pendingUrl})`);
      await browser.closeTab(t.id);
    },
    async sortWindow() {
      const t = browser.inWindow(browser.state.focusedWindowId).find((x) => x.active);
      if (!t) return;
      log.push(`Sort this window ${t.windowId}`);
      browser.chrome.action.onClicked.fire({ ...t });
    },
    async sortAll() {
      log.push("Sort all");
      browser.chrome.contextMenus.onClicked.fire({ menuItemId: "sort-all-tabs" });
    },
    async jira() {
      browser.state.jiraUp = !browser.state.jiraUp;
      log.push(`Jira ${browser.state.jiraUp ? "up" : "DOWN"}`);
    },
    async restart() {
      const reload = r.chance(0.4);
      log.push(reload ? "extension reloaded" : "worker restarted");
      if (reload) browser.reloadExtension();
      else browser.restartWorker();
    },
  };
  const deck = ["openTicket", "openTicket", "openTicket", "openPersonal", "openPersonalInTicketWindow", "clickTab", "clickTab", "switchWindow",
    "closeTicketTab", "sortWindow", "sortAll", "jira", "restart"];
  if (opts.flakyJira) browser.state.jiraFails = () => r.chance(0.3);

  return {
    browser, log, problems, problemsWhenSorted,
    /** One random user action, then time for the extension to react. */
    async step() {
      await actions[r.pick(deck)]();
      // Sometimes the next action comes while the extension is still busy.
      await browser.advance(r.chance(0.3) ? r.int(500) : 8000);
    },
    async sortAll() {
      await actions.sortAll();
      await browser.advance(20_000);
    },
    report: (list) => `seed ${seed}\n  ${log.join("\n  ")}\nBROKEN:\n  ${list.join("\n  ")}`,
  };
}

module.exports = { makeBrowser };
