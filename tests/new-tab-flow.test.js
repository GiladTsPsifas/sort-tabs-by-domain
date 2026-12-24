/**
 * Opening a link in a new tab:
 *  - known family → the tab moves before its page loads (no Jira/GitHub wait)
 *  - page already open → switch to the existing tab, close the new one
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadWorker, ORIGIN, ACME } = require("./helpers/worker.js");

const now = Date.now();
/** ACME-2002 is a task in epic ACME-2001, whose family window is window 2. */
const knownFamily = {
  local: {
    jira_family_cache_v2: {
      "ACME-2002": { root: "ACME-2001", at: now },
      "ACME-2001": { root: "ACME-2001", at: now },
    },
  },
  session: { ticket_windows: { "ACME-2001": 2 } },
};
const twoWindows = (extraTabs = []) => ({
  ...knownFamily,
  windows: [{ id: 1, focused: true }, { id: 2 }],
  tabs: [
    { id: 11, windowId: 1, index: 0, url: "https://mail.example/", active: true },
    { id: 21, windowId: 2, index: 0, url: `${ORIGIN}/browse/ACME-2001` , active: true },
    ...extraTabs,
  ],
});

describe("early route: move before the page loads", () => {
  it("a link to a known family moves at once and focus follows", async () => {
    const w = loadWorker(twoWindows());
    const id = w.openTab({ windowId: 1, url: `${ORIGIN}/browse/ACME-2002` });
    await w.settle();
    const tab = w.find(id);
    assert.equal(tab.windowId, 2, "moved into the family window");
    assert.equal(tab.url, "", "moved while still loading");
    assert.equal(tab.active, true);
    assert.equal(w.state.focusedWindowId, 2, "followed into the family window");
    assert.deepEqual(w.calls.fetch, [], "no Jira / GitHub request on the fast path");
  });

  it("a background (⌘-click) tab moves quietly without stealing focus", async () => {
    const w = loadWorker(twoWindows());
    const id = w.openTab({ windowId: 1, url: `${ORIGIN}/browse/ACME-2002`, active: false });
    await w.settle();
    assert.equal(w.find(id).windowId, 2);
    assert.equal(w.state.focusedWindowId, 1, "focus stays where the user is");
  });

  it("a family with no window yet is left for the normal route", async () => {
    const w = loadWorker(twoWindows());
    const id = w.openTab({ windowId: 1, url: `${ORIGIN}/browse/ACME-9999` });
    await w.settle();
    assert.equal(w.find(id).windowId, 1);
  });

  it("cold cache: asks Jira right away and moves before the page has loaded", async () => {
    const w = loadWorker({
      ...twoWindows(),
      local: {},
      issues: { "ACME-2001": { epic: true }, "ACME-2002": { parent: "ACME-2001" } },
      fetchDelayMs: 50,
    });
    const id = w.openTab({ windowId: 1, url: `${ORIGIN}/browse/ACME-2002` });
    await w.settle(250);
    assert.equal(w.find(id).windowId, 2);
    assert.ok(w.find(id).pendingUrl, "still loading when it moved");
    assert.equal(
      w.calls.fetch.filter((u) => u.includes("/rest/agile/")).length,
      0,
      "no extra agile request for the epic"
    );
  });

  it("an old (expired) cache entry still moves instantly and is refreshed", async () => {
    const w = loadWorker({
      ...twoWindows(),
      local: {
        jira_family_cache_v2: { "ACME-2002": { root: "ACME-2001", at: now - 2 * 3600_000 } },
      },
      issues: { "ACME-2001": { epic: true }, "ACME-2002": { parent: "ACME-2001" } },
      fetchDelayMs: 1000,
    });
    const id = w.openTab({ windowId: 1, url: `${ORIGIN}/browse/ACME-2002` });
    await w.settle(60);
    assert.equal(w.find(id).windowId, 2, "moved without waiting for Jira");
    assert.ok(w.calls.fetch.some((u) => u.includes("ACME-2002")), "refresh started");
  });

  it("a non-ticket link is not touched", async () => {
    const w = loadWorker(twoWindows());
    const id = w.openTab({ windowId: 1, url: "https://news.example/story" });
    await w.settle();
    assert.equal(w.find(id).windowId, 1);
    assert.deepEqual(w.calls.removed, []);
  });
});

describe("already open → switch to the existing tab", () => {
  const existing = { id: 22, windowId: 2, index: 1, url: `${ORIGIN}/browse/ACME-2002?focusedCommentId=7` };

  it("closes the new tab before it loads and focuses the existing one", async () => {
    const w = loadWorker(twoWindows([existing]));
    const id = w.openTab({ windowId: 1, url: `${ORIGIN}/browse/ACME-2002` });
    await w.settle();
    assert.equal(w.find(id), undefined, "new duplicate tab closed");
    assert.ok(w.find(22), "existing tab kept (scroll / drafts survive)");
    assert.equal(w.find(22).active, true);
    assert.equal(w.state.focusedWindowId, 2);
  });

  it("works for pages with no ticket too, including a pinned original", async () => {
    const w = loadWorker({
      windows: [{ id: 1, focused: true }],
      tabs: [
        { id: 11, windowId: 1, index: 0, url: "https://mail.example/#inbox", pinned: true },
        { id: 12, windowId: 1, index: 1, url: "https://docs.example/", active: true },
      ],
    });
    const id = w.openTab({ windowId: 1, url: "https://mail.example/#label/x" });
    await w.settle();
    assert.equal(w.find(id), undefined, "new tab closed");
    assert.ok(w.find(11), "pinned original kept");
    assert.equal(w.find(11).active, true);
  });

  it("a background duplicate is closed without moving focus", async () => {
    const w = loadWorker(twoWindows([existing]));
    const id = w.openTab({ windowId: 1, url: `${ORIGIN}/browse/ACME-2002`, active: false });
    await w.settle();
    assert.equal(w.find(id), undefined);
    assert.ok(w.find(22));
    assert.equal(w.state.focusedWindowId, 1);
    assert.equal(w.find(11).active, true);
  });

  it("also applies when the URL is only known after load (normal route)", async () => {
    const w = loadWorker(twoWindows([existing]));
    // Blank new tab (⌘T); the user then types a URL.
    const id = w.openTab({ windowId: 1, url: "" });
    await w.settle();
    Object.assign(w.find(id), { url: `${ORIGIN}/browse/ACME-2002`, pendingUrl: undefined });
    await w.ctx.routeTabToTicketWindowInner({ ...w.find(id) }, null);
    assert.equal(w.find(id), undefined, "new tab closed");
    assert.ok(w.find(22), "older tab kept");
  });

  it("a tab that is not new still keeps the old behaviour (navigated tab wins)", async () => {
    const w = loadWorker(twoWindows([
      existing,
      { id: 12, windowId: 1, index: 1, url: `${ORIGIN}/browse/ACME-2002` },
    ]));
    await w.ctx.routeTabToTicketWindowInner({ ...w.find(12) }, null);
    assert.ok(w.find(12));
    assert.equal(w.find(22), undefined);
  });

  it("tabs reopened by undo are not treated as new duplicates", async () => {
    const w = loadWorker(twoWindows([existing]));
    w.run("undoRestoreUntil = Date.now() + 2000");
    const id = w.openTab({ windowId: 1, url: `${ORIGIN}/browse/ACME-2002` });
    await w.settle();
    assert.ok(w.find(id), "restored tab not closed by switch-to-existing");
  });
});

describe("GitHub PR key from the tab's own page (no second download)", () => {
  const prUrl = "https://github.com/acme/repo/pull/77";

  it("pr-key.js reads the branch key from the loaded page", async () => {
    const fs = require("node:fs");
    const path = require("node:path");
    const vm = require("node:vm");
    const sent = [];
    const ctx = {
      location: { href: `${prUrl}/files` },
      document: {
        documentElement: { outerHTML: '<script>{"headRefName":"ACME-AI-10400-fix-login"}</script>' },
      },
      chrome: {
        runtime: { sendMessage: async (m) => { sent.push(m); } },
        storage: {
          sync: { get: async () => ({}) },
          local: { get: async () => ({ workplace_config: ACME }) }, // left there by the background
        },
      },
      URL,
    };
    vm.createContext(ctx);
    for (const f of ["common.js", "pr-key.js"]) {
      vm.runInContext(fs.readFileSync(path.join(__dirname, "..", f), "utf8"), ctx);
    }
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(JSON.parse(JSON.stringify(sent)), [
      { type: "pr-jira-key", canonical: prUrl, key: "ACME-10400" },
    ]);
  });

  it("the reported key is cached and a new PR tab moves at once", async () => {
    const w = loadWorker({
      ...twoWindows(),
      local: { jira_family_cache_v2: { "ACME-2002": { root: "ACME-2001", at: now } } },
    });
    const id = w.openTab({ windowId: 1, url: prUrl });
    await w.settle();
    assert.equal(w.find(id).windowId, 1, "no key yet — stays");
    w.chrome.runtime.onMessage.fire(
      { type: "pr-jira-key", canonical: prUrl, key: "ACME-2002" },
      { tab: { id, url: prUrl }, url: prUrl }
    );
    await w.settle();
    assert.equal(w.find(id).windowId, 2);
    assert.equal(w.ctx.prJiraKeyCached(prUrl), "ACME-2002");
    assert.ok(!w.calls.fetch.some((u) => u.startsWith("https://github.com")), "PR not downloaded again");
  });

  it("ignores a message whose PR does not match the sending tab", async () => {
    const w = loadWorker(twoWindows());
    const id = w.openTab({ windowId: 1, url: prUrl });
    await w.settle();
    w.chrome.runtime.onMessage.fire(
      { type: "pr-jira-key", canonical: "https://github.com/x/y/pull/1", key: "ACME-2002" },
      { tab: { id, url: prUrl }, url: prUrl }
    );
    await w.settle();
    assert.equal(w.ctx.prJiraKeyCached("https://github.com/x/y/pull/1"), null);
    assert.equal(w.find(id).windowId, 1);
  });
});

describe("a tab moved before it loaded", () => {
  it("joins its ticket group once it has loaded", async () => {
    const w = loadWorker({ ...twoWindows(), virtualTime: true, issues: { "ACME-2001": { epic: true }, "ACME-2002": { parent: "ACME-2001" } } });
    const id = w.openTab({ windowId: 1, url: `${ORIGIN}/browse/ACME-2002`, active: false });
    await w.advance(100);
    assert.equal(w.find(id).windowId, 2);
    w.finishLoad(id);
    await w.advance(3000);
    assert.equal(w.groups.get(w.find(id).groupId)?.title, "2001");
  });
});

describe("quality: the route after load still has the last word", () => {
  it("an outdated cached family is corrected once Jira answers", async () => {
    const w = loadWorker({
      windows: [{ id: 1, focused: true }, { id: 2 }, { id: 3 }],
      tabs: [
        { id: 11, windowId: 1, index: 0, url: "https://mail.example/", active: true },
        { id: 21, windowId: 2, index: 0, url: `${ORIGIN}/browse/ACME-2001`, active: true },
        { id: 31, windowId: 3, index: 0, url: `${ORIGIN}/browse/ACME-3001`, active: true },
      ],
      session: { ticket_windows: { "ACME-2001": 2, "ACME-3001": 3 } },
      // Cached last week: 2002 was under epic 2001. Since then it moved to 3001.
      local: { jira_family_cache_v2: { "ACME-2002": { root: "ACME-2001", at: Date.now() - 86_400_000 } } },
      issues: {
        "ACME-2001": { epic: true },
        "ACME-3001": { epic: true },
        "ACME-2002": { parent: "ACME-3001" },
      },
      fetchDelayMs: 20,
    });
    const id = w.openTab({ windowId: 1, url: `${ORIGIN}/browse/ACME-2002` });
    await w.settle(10);
    assert.equal(w.find(id).windowId, 2, "instant guess from the old cache");
    w.finishLoad(id);
    await w.settle(1200);
    assert.equal(w.find(id).windowId, 3, "corrected to the current family");
  });
});
