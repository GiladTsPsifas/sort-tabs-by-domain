/**
 * Chrome-like focus simulation: when the active tab is moved/closed, Chrome
 * activates a neighbour and fires onActivated. Without markSelfChange, sticky
 * would flip to that neighbour and assertStickyUserFocus would jump windows.
 */
const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const vm = require("node:vm");
const { createFocusState } = require("../lib/focus.js");

const ROOT = path.join(__dirname, "..");

/**
 * Minimal in-memory chrome.tabs / chrome.windows that fires onActivated when
 * the active tab leaves a window (move/close) — matching real Chrome.
 */
function createFakeChrome() {
  let nextTabId = 1;
  let nextWindowId = 1;
  /** @type {Map<number, { id: number, focused: boolean, tabs: object[] }>} */
  const windows = new Map();
  /** @type {((info: { tabId: number, windowId: number }) => void)[]} */
  const onActivated = [];
  /** @type {((tab: object) => void)[]} */
  const onCreated = [];
  /** @type {((tabId: number, change: object, tab: object) => void)[]} */
  const onUpdated = [];

  function allTabs() {
    /** @type {object[]} */
    const out = [];
    for (const w of windows.values()) {
      out.push(...w.tabs);
    }
    return out;
  }

  function getTab(tabId) {
    for (const w of windows.values()) {
      const t = w.tabs.find((x) => x.id === tabId);
      if (t) {
        return t;
      }
    }
    throw new Error(`No tab ${tabId}`);
  }

  function activateInWindow(windowId, tabId, { fire = true } = {}) {
    const w = windows.get(windowId);
    if (!w) {
      return;
    }
    for (const t of w.tabs) {
      t.active = t.id === tabId;
    }
    if (fire) {
      for (const fn of onActivated) {
        fn({ tabId, windowId });
      }
    }
  }

  /**
   * After active tab leaves, Chrome activates another tab in the source window.
   * @param {number} windowId
   * @param {number} removedTabId
   */
  function activateNeighbour(windowId, removedTabId) {
    const w = windows.get(windowId);
    if (!w || !w.tabs.length) {
      return;
    }
    const wasActive = w.tabs.every((t) => t.id !== removedTabId)
      ? false
      : true;
    // Caller already removed the tab; pick first remaining.
    const next = w.tabs[0];
    if (!next) {
      return;
    }
    // Only fire if the removed tab was active (Chrome behaviour).
    void wasActive;
    const hadActive = !w.tabs.some((t) => t.active);
    if (hadActive || w.tabs.every((t) => !t.active)) {
      activateInWindow(windowId, next.id, { fire: true });
    }
  }

  function createWindow({ focused = true, state = "normal", tabs: seedTabs = [] } = {}) {
    const id = nextWindowId++;
    /** @type {object[]} */
    const tabs = [];
    const w = { id, focused, state, tabs };
    windows.set(id, w);
    if (focused) {
      for (const other of windows.values()) {
        if (other.id !== id) {
          other.focused = false;
        }
      }
    }
    for (const seed of seedTabs) {
      const tab = {
        id: nextTabId++,
        windowId: id,
        url: seed.url || "about:blank",
        title: seed.title || "",
        active: Boolean(seed.active),
        pinned: Boolean(seed.pinned),
        index: tabs.length,
      };
      tabs.push(tab);
      for (const fn of onCreated) {
        fn(tab);
      }
    }
    if (tabs.length && !tabs.some((t) => t.active)) {
      tabs[0].active = true;
    }
    return w;
  }

  const chrome = {
    runtime: {
      getURL: (p) => `chrome-extension://test/${p}`,
      id: "test",
    },
    storage: {
      local: {
        _data: {},
        async get(keys) {
          if (keys == null) {
            return { ...this._data };
          }
          if (typeof keys === "string") {
            return { [keys]: this._data[keys] };
          }
          /** @type {Record<string, unknown>} */
          const out = {};
          for (const k of Array.isArray(keys) ? keys : Object.keys(keys)) {
            out[k] = this._data[k];
          }
          return out;
        },
        async set(obj) {
          Object.assign(this._data, obj);
        },
      },
      sync: {
        _data: {},
        async get(keys) {
          if (typeof keys === "string") {
            return { [keys]: this._data[keys] };
          }
          return {};
        },
        async set(obj) {
          Object.assign(this._data, obj);
        },
      },
    },
    tabs: {
      onActivated: { addListener: (fn) => onActivated.push(fn) },
      onCreated: { addListener: (fn) => onCreated.push(fn) },
      onUpdated: { addListener: (fn) => onUpdated.push(fn) },
      async query(query = {}) {
        let tabs = allTabs();
        if (query.windowId != null) {
          tabs = tabs.filter((t) => t.windowId === query.windowId);
        }
        if (query.active != null) {
          tabs = tabs.filter((t) => t.active === query.active);
        }
        return tabs.map((t) => ({ ...t }));
      },
      async get(tabId) {
        return { ...getTab(tabId) };
      },
      async update(tabId, props) {
        const tab = getTab(tabId);
        if (props.active) {
          activateInWindow(tab.windowId, tabId, { fire: true });
        }
        if (props.url != null) {
          tab.url = props.url;
        }
        if (props.pinned != null) {
          tab.pinned = props.pinned;
        }
        return { ...tab };
      },
      async move(tabIds, props) {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        for (const tabId of ids) {
          const tab = getTab(tabId);
          const fromId = tab.windowId;
          const fromWin = windows.get(fromId);
          const wasActive = tab.active;
          if (props.windowId != null && props.windowId !== fromId) {
            fromWin.tabs = fromWin.tabs.filter((t) => t.id !== tabId);
            for (let i = 0; i < fromWin.tabs.length; i++) {
              fromWin.tabs[i].index = i;
            }
            tab.windowId = props.windowId;
            tab.active = false;
            const dest = windows.get(props.windowId);
            dest.tabs.push(tab);
            tab.index = dest.tabs.length - 1;
            if (wasActive && fromWin.tabs.length) {
              // Chrome activates neighbour in the source window.
              activateInWindow(fromId, fromWin.tabs[0].id, { fire: true });
            }
          }
        }
        return ids.map((id) => ({ ...getTab(id) }));
      },
      async remove(tabIds) {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        for (const tabId of ids) {
          const tab = getTab(tabId);
          const w = windows.get(tab.windowId);
          const wasActive = tab.active;
          const wid = tab.windowId;
          w.tabs = w.tabs.filter((t) => t.id !== tabId);
          for (let i = 0; i < w.tabs.length; i++) {
            w.tabs[i].index = i;
          }
          if (wasActive && w.tabs.length) {
            activateInWindow(wid, w.tabs[0].id, { fire: true });
          }
        }
      },
      async create(props) {
        const w = windows.get(props.windowId) || [...windows.values()][0];
        const tab = {
          id: nextTabId++,
          windowId: w.id,
          url: props.url || "about:blank",
          title: props.title || "",
          active: props.active !== false,
          pinned: Boolean(props.pinned),
          index: w.tabs.length,
        };
        if (tab.active) {
          for (const t of w.tabs) {
            t.active = false;
          }
        }
        w.tabs.push(tab);
        for (const fn of onCreated) {
          fn(tab);
        }
        if (tab.active) {
          for (const fn of onActivated) {
            fn({ tabId: tab.id, windowId: w.id });
          }
        }
        return { ...tab };
      },
    },
    windows: {
      WINDOW_ID_NONE: -1,
      async get(windowId) {
        const w = windows.get(windowId);
        if (!w) {
          throw new Error(`No window ${windowId}`);
        }
        return {
          id: w.id,
          focused: w.focused,
          state: w.state || "normal",
          tabs: w.tabs.map((t) => ({ ...t })),
        };
      },
      async getAll() {
        return [...windows.values()].map((w) => ({
          id: w.id,
          focused: w.focused,
          state: w.state || "normal",
          tabs: w.tabs.map((t) => ({ ...t })),
        }));
      },
      async update(windowId, props) {
        const w = windows.get(windowId);
        if (!w) {
          return;
        }
        if (props.state != null) {
          w.state = props.state;
        }
        if (props.focused) {
          if (w.state === "minimized") {
            return { id: w.id, focused: w.focused, state: w.state };
          }
          for (const other of windows.values()) {
            other.focused = other.id === windowId;
          }
        }
        return { id: w.id, focused: w.focused, state: w.state };
      },
      async create(props) {
        const w = createWindow({ focused: props.focused !== false });
        if (props.tabId != null) {
          const tab = getTab(props.tabId);
          const from = windows.get(tab.windowId);
          const wasActive = tab.active;
          from.tabs = from.tabs.filter((t) => t.id !== tab.id);
          if (wasActive && from.tabs.length) {
            activateInWindow(from.id, from.tabs[0].id, { fire: true });
          }
          tab.windowId = w.id;
          tab.active = true;
          w.tabs.push(tab);
        }
        return { id: w.id, focused: w.focused };
      },
      async remove(windowId) {
        windows.delete(windowId);
      },
      _createWindow: createWindow,
      _windows: windows,
    },
  };

  return chrome;
}

/**
 * Wire onActivated the way background.js does (gated by shouldAcceptUserActivation).
 * @param {ReturnType<typeof createFocusState>} focus
 * @param {ReturnType<typeof createFakeChrome>} chrome
 */
function wireStickyActivation(focus, chrome) {
  chrome.tabs.onActivated.addListener((activeInfo) => {
    if (focus.shouldAcceptUserActivation()) {
      focus.setStickyUserTab(activeInfo.tabId);
    }
  });
  chrome.tabs.onCreated.addListener((tab) => {
    if (tab.active) {
      focus.setStickyUserTab(tab.id);
    }
  });
}

/**
 * Mimic windowMayReceiveFocus (background contract).
 * @param {ReturnType<typeof createFakeChrome>} chrome
 * @param {number} windowId
 */
async function windowMayReceiveFocus(chrome, windowId) {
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
 * Mimic assertStickyUserFocus + markSelfChange around move (background contract).
 * Always follows the sticky tab (raise its window) so the user is not left on
 * the previous neighbour after a route.
 * @param {ReturnType<typeof createFocusState>} focus
 * @param {ReturnType<typeof createFakeChrome>} chrome
 */
async function assertStickyUserFocus(focus, chrome) {
  const stickyId = focus.getStickyUserTabId();
  if (stickyId == null) {
    return false;
  }
  const tab = await chrome.tabs.get(stickyId);
  focus.markSelfChange();
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  return true;
}

/**
 * Quiet focus helper used for non-sticky sorts (bulk arrange / stragglers).
 * @param {ReturnType<typeof createFakeChrome>} chrome
 * @param {number} windowId
 * @param {number} tabId
 */
async function quietFocusTabInWindow(chrome, windowId, tabId) {
  await chrome.tabs.update(tabId, { active: true });
  if (!(await windowMayReceiveFocus(chrome, windowId))) {
    return false;
  }
  await chrome.windows.update(windowId, { focused: true });
  return true;
}

/**
 * @param {ReturnType<typeof createFocusState>} focus
 * @param {ReturnType<typeof createFakeChrome>} chrome
 * @param {number} tabId
 * @param {number} targetWindowId
 */
async function moveTabWithSelfChange(focus, chrome, tabId, targetWindowId) {
  focus.markSelfChange();
  await chrome.tabs.move(tabId, { windowId: targetWindowId, index: -1 });
}

async function focusedActiveTab(chrome) {
  const wins = await chrome.windows.getAll();
  const focused = wins.find((w) => w.focused) || wins[0];
  const active = focused.tabs.find((t) => t.active);
  return { windowId: focused.id, tabId: active?.id ?? null, url: active?.url };
}

describe("focus-sim: sticky survives Chrome neighbour activation", () => {
  /** @type {ReturnType<typeof createFocusState>} */
  let focus;
  /** @type {ReturnType<typeof createFakeChrome>} */
  let chrome;

  beforeEach(() => {
    focus = createFocusState();
    chrome = createFakeChrome();
    wireStickyActivation(focus, chrome);
  });

  it("move PR tab into existing family window — stay on opened tab", async () => {
    // Window B = family already open; Window A = user opens PR.
    const familyB = chrome.windows._createWindow({
      focused: false,
      tabs: [
        {
          url: "https://acme.atlassian.net/browse/ACME-10101",
          title: "ACME-10101",
          active: true,
        },
      ],
    });
    const windowA = chrome.windows._createWindow({
      focused: true,
      tabs: [
        { url: "https://example.com/other", title: "other", active: true },
      ],
    });
    const pr = await chrome.tabs.create({
      windowId: windowA.id,
      url: "https://github.com/acme/packages/pull/320",
      active: true,
    });
    assert.equal(focus.getStickyUserTabId(), pr.id);

    // Extension moves PR into family B — Chrome activates neighbour in A.
    await moveTabWithSelfChange(focus, chrome, pr.id, familyB.id);
    // Sticky must still be the PR (not the neighbour in A).
    assert.equal(focus.getStickyUserTabId(), pr.id);

    await assertStickyUserFocus(focus, chrome);
    // Follow sticky into B — user must keep viewing the tab they opened.
    const land = await focusedActiveTab(chrome);
    assert.equal(land.tabId, pr.id);
    assert.equal(land.windowId, familyB.id);
    assert.match(land.url, /pull\/320/);
  });

  it("quiet sort: non-sticky focus does not pop background/minimized windows", async () => {
    const familyB = chrome.windows._createWindow({
      focused: false,
      state: "minimized",
      tabs: [
        {
          url: "https://acme.atlassian.net/browse/ACME-10101",
          active: true,
        },
      ],
    });
    const windowA = chrome.windows._createWindow({
      focused: true,
      tabs: [{ url: "https://example.com/home", active: true }],
    });
    const jira = familyB.tabs[0];
    // Straggler / bulk path: activate a tab in B without sticky-follow raise.
    const raised = await quietFocusTabInWindow(chrome, familyB.id, jira.id);
    assert.equal(raised, false);
    assert.equal(familyB.focused, false);
    assert.equal(familyB.state, "minimized");
    const land = await focusedActiveTab(chrome);
    assert.equal(land.windowId, windowA.id);
  });

  it("open PR in new empty window — prefer-new-window still sticky", async () => {
    const familyB = chrome.windows._createWindow({
      focused: false,
      tabs: [
        {
          url: "https://acme.atlassian.net/browse/ACME-10101",
          active: true,
        },
      ],
    });
    const fresh = chrome.windows._createWindow({
      focused: true,
      tabs: [],
    });
    // Empty window needs a tab first in our fake; create PR as only tab.
    const pr = await chrome.tabs.create({
      windowId: fresh.id,
      url: "https://github.com/acme/packages/pull/320",
      active: true,
    });
    assert.equal(focus.getStickyUserTabId(), pr.id);

    // Prefer-new-window path: claim fresh window as family home (no move out),
    // but still pull a straggler from B → neighbour activation noise elsewhere.
    const straggler = familyB.tabs[0];
    await moveTabWithSelfChange(focus, chrome, straggler.id, fresh.id);

    assert.equal(focus.getStickyUserTabId(), pr.id);
    await assertStickyUserFocus(focus, chrome);
    const land = await focusedActiveTab(chrome);
    assert.equal(land.tabId, pr.id);
    assert.equal(land.windowId, fresh.id);
  });

  it("concurrent other-family move — still stay on opened tab", async () => {
    const familyOther = chrome.windows._createWindow({
      focused: false,
      tabs: [
        {
          url: "https://acme.atlassian.net/browse/ACME-99999",
          active: true,
        },
      ],
    });
    const familyTarget = chrome.windows._createWindow({
      focused: false,
      tabs: [
        {
          url: "https://acme.atlassian.net/browse/ACME-10101",
          active: true,
        },
      ],
    });
    const windowA = chrome.windows._createWindow({
      focused: true,
      tabs: [
        { url: "https://example.com/a", active: true },
        {
          url: "https://github.com/acme/reports/pull/1",
          active: false,
        },
      ],
    });
    const pr = await chrome.tabs.create({
      windowId: windowA.id,
      url: "https://github.com/acme/packages/pull/320",
      active: true,
    });
    assert.equal(focus.getStickyUserTabId(), pr.id);

    // Other family's tab also moves while we move the sticky PR.
    const otherPr = windowA.tabs.find((t) => /acme\/reports/.test(t.url));
    await moveTabWithSelfChange(focus, chrome, otherPr.id, familyOther.id);
    await moveTabWithSelfChange(focus, chrome, pr.id, familyTarget.id);

    assert.equal(focus.getStickyUserTabId(), pr.id);
    await assertStickyUserFocus(focus, chrome);
    // Sticky follow raises the destination — keep viewing the opened PR.
    const land = await focusedActiveTab(chrome);
    assert.equal(land.tabId, pr.id);
    assert.equal(land.windowId, familyTarget.id);
  });

  it("user click afterwards updates sticky — no jump back", async () => {
    const familyB = chrome.windows._createWindow({
      focused: false,
      tabs: [
        {
          url: "https://acme.atlassian.net/browse/ACME-10101",
          active: true,
        },
      ],
    });
    const windowA = chrome.windows._createWindow({
      focused: true,
      tabs: [{ url: "https://example.com/home", active: true }],
    });
    const pr = await chrome.tabs.create({
      windowId: windowA.id,
      url: "https://github.com/acme/packages/pull/320",
      active: true,
    });
    await moveTabWithSelfChange(focus, chrome, pr.id, familyB.id);
    await assertStickyUserFocus(focus, chrome);
    assert.equal(focus.getStickyUserTabId(), pr.id);

    // Self-change window expired — user clicks the Jira tab in family B.
    focus._setNowForTests(() => Date.now() + 10_000);
    const jira = familyB.tabs.find((t) => /browse\/ACME-10101/.test(t.url));
    await chrome.tabs.update(jira.id, { active: true });
    // Mimic user bringing B forward when they click into it.
    await chrome.windows.update(familyB.id, { focused: true });
    assert.equal(focus.getStickyUserTabId(), jira.id);

    // Later assert follows NEW sticky; B is already front so raise is OK.
    await assertStickyUserFocus(focus, chrome);
    const land = await focusedActiveTab(chrome);
    assert.equal(land.tabId, jira.id);
    assert.match(land.url, /browse\/ACME-10101/);
    assert.equal(land.windowId, familyB.id);
  });
});

describe("focus-sim: never close sticky as duplicate", () => {
  it("keepNewDropOlder-style: if existing is sticky, close the new dup", async () => {
    const focus = createFocusState();
    const chrome = createFakeChrome();
    wireStickyActivation(focus, chrome);

    const w = chrome.windows._createWindow({
      focused: true,
      tabs: [
        {
          url: "https://github.com/acme/packages/pull/320",
          active: true,
        },
      ],
    });
    const existing = w.tabs[0];
    focus.setStickyUserTab(existing.id);

    const fresh = await chrome.tabs.create({
      windowId: w.id,
      url: "https://github.com/acme/packages/pull/320",
      active: true,
    });
    // Without guard, sticky would flip to fresh (active create). Reset to existing
    // to simulate "user was on existing" before a silent dup open.
    focus.setStickyUserTab(existing.id);

    // Mimic keepNewDropOlder sticky protection.
    const stickyId = focus.getStickyUserTabId();
    let survivor;
    if (existing.id === stickyId && fresh.id !== stickyId) {
      focus.markSelfChange();
      await chrome.tabs.remove(fresh.id);
      survivor = existing.id;
    } else {
      focus.markSelfChange();
      await chrome.tabs.remove(existing.id);
      survivor = fresh.id;
    }
    assert.equal(survivor, existing.id);
    assert.equal(focus.getStickyUserTabId(), existing.id);
    const remaining = await chrome.tabs.query({ windowId: w.id });
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].id, existing.id);
  });
});

describe("focus-sim: lib/focus.js self-change gate", () => {
  it("shouldAcceptUserActivation false inside markSelfChange window", () => {
    const focus = createFocusState();
    let now = 1_000;
    focus._setNowForTests(() => now);
    focus.setStickyUserTab(42);
    focus.markSelfChange(1500);
    assert.equal(focus.shouldAcceptUserActivation({ now: 1_100 }), false);
    // Simulate neighbour onActivated during self-change — sticky unchanged.
    if (focus.shouldAcceptUserActivation({ now: 1_100 })) {
      focus.setStickyUserTab(99);
    }
    assert.equal(focus.getStickyUserTabId(), 42);
    now = 3_000;
    assert.equal(focus.shouldAcceptUserActivation({ now }), true);
    focus.setStickyUserTab(99);
    assert.equal(focus.getStickyUserTabId(), 99);
  });
});

describe("focus-sim: stub fetch for PR HTML + load focus via vm", () => {
  it("loads lib/focus.js through vm with importScripts-style sandbox", () => {
    const code = fs.readFileSync(path.join(ROOT, "lib/focus.js"), "utf8");
    const sandbox = {
      module: { exports: {} },
      exports: {},
      Date,
      console,
    };
    vm.runInNewContext(code, sandbox, { filename: "lib/focus.js" });
    const { createFocusState: cfs } = sandbox.module.exports;
    const f = cfs();
    f.setStickyUserTab(7);
    f.markSelfChange(500);
    assert.equal(f.getStickyUserTabId(), 7);
    assert.equal(f.isSelfChangeActive(Date.now()), true);
  });

  it("stub fetch returns Jira parent + packages#320 PR HTML", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("atlassian") || u.includes("jira")) {
        return {
          ok: true,
          async json() {
            return {
              key: "ACME-10101",
              fields: {
                summary: "packages bump",
                parent: { key: "ACME-10100" },
              },
            };
          },
          async text() {
            return "";
          },
        };
      }
      if (u.includes("pull/320") || u.includes("github")) {
        return {
          ok: true,
          async text() {
            return `"headRefName":"ACME-AI-10101-packages-bump"`;
          },
          async json() {
            return {};
          },
        };
      }
      return { ok: false, async text() { return ""; } };
    };
    try {
      const jira = await globalThis.fetch(
        "https://acme.atlassian.net/rest/api/3/issue/ACME-10101"
      );
      const body = await jira.json();
      assert.equal(body.fields.parent.key, "ACME-10100");
      const pr = await globalThis.fetch(
        "https://github.com/acme/packages/pull/320"
      );
      const html = await pr.text();
      assert.match(html, /ACME-AI-10101/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
