/**
 * Regressions for the Dec 2026 review fixes, run against the real service
 * worker (background.js + its importScripts) inside a vm with a fake chrome.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { loadWorker, ROOT, ORIGIN } = require("./helpers/worker.js");

describe("family root: links are one hop, never from an epic, never chained", () => {
  const issues = {
    "ACME-1001": { epic: true, links: ["ACME-2002"] }, // epic A relates to a task in epic B
    "ACME-1002": { parent: "ACME-1001" },             // child of epic A
    "ACME-2001": { epic: true },                        // epic B
    "ACME-2002": { parent: "ACME-2001" },             // task in epic B
    "ACME-3001": { links: ["ACME-2002"] },            // loose task linked into epic B
    "ACME-4001": { links: ["ACME-4002"] },            // loose → loose → epic B
    "ACME-4002": { links: ["ACME-2002"] },
  };

  it("an epic with a link stays its own family (and so do its children)", async () => {
    const { ctx } = loadWorker({ issues });
    assert.equal(await ctx.resolveFamilyRoot(ORIGIN, "ACME-1001"), "ACME-1001");
    assert.equal(await ctx.resolveFamilyRoot(ORIGIN, "ACME-1002"), "ACME-1001");
  });

  it("a loose task still joins the family of the issue it links to", async () => {
    const { ctx } = loadWorker({ issues });
    assert.equal(await ctx.resolveFamilyRoot(ORIGIN, "ACME-3001"), "ACME-2001");
  });

  it("links do not chain through a second loose issue", async () => {
    const { ctx } = loadWorker({ issues });
    assert.equal(await ctx.resolveFamilyRoot(ORIGIN, "ACME-4001"), "ACME-4001");
  });
});

describe("tabTicketKeys ignores non-routing hosts", () => {
  it("a Google search naming a key is not part of the family", () => {
    const { ctx } = loadWorker();
    const google = {
      url: "https://www.google.com/search?q=ACME-10445",
      title: "ACME-10445 - Google Search",
    };
    assert.deepEqual([...ctx.tabTicketKeys(google)], []);
    assert.equal(ctx.tabBelongsToFamilyCached(google, "ACME-10445"), false);
  });

  it("a Jira tab still is", () => {
    const { ctx } = loadWorker();
    const jira = { url: `${ORIGIN}/browse/ACME-10445`, title: "x" };
    assert.deepEqual([...ctx.tabTicketKeys(jira)], ["ACME-10445"]);
  });
});

describe("undo", () => {
  const setup = () =>
    loadWorker({
      windows: [{ id: 1 }, { id: 2 }],
      tabs: [
        { id: 11, windowId: 1, index: 0, url: "https://b.example/" },
        { id: 12, windowId: 1, index: 1, url: "https://a.example/", active: true },
        { id: 21, windowId: 2, index: 0, url: "https://z.example/" },
        { id: 22, windowId: 2, index: 1, url: "https://y.example/" },
      ],
    });
  const urls = (w, list) => w.inWindow(list).map((t) => t.url || t.pendingUrl);
  const snapshotFor1 = () => ({
    windowId: 1,
    expiresAt: Date.now() + 60_000,
    // Before the sort: a, closed, b
    order: [
      { url: "https://a.example/", index: 0, pinned: false, active: true },
      { url: "https://closed.example/", index: 1, pinned: false, active: false },
      { url: "https://b.example/", index: 2, pinned: false, active: false },
    ],
    closed: [{ url: "https://closed.example/", index: 1, pinned: false, active: false }],
  });

  it("restores into the sorted window even when pressed in another window", async () => {
    const w = setup();
    await w.ctx.saveUndoSnapshot(snapshotFor1());
    assert.equal(await w.ctx.undoLastRun(2), true);
    assert.deepEqual(urls(w, 2), ["https://z.example/", "https://y.example/"], "window 2 untouched");
    assert.ok(urls(w, 1).includes("https://closed.example/"), "closed tab reopened in window 1");
  });

  it("puts the reopened (not yet loaded) tab back in its original position", async () => {
    const w = setup();
    await w.ctx.saveUndoSnapshot(snapshotFor1());
    await w.ctx.undoLastRun(1);
    assert.deepEqual(urls(w, 1), [
      "https://a.example/",
      "https://closed.example/",
      "https://b.example/",
    ]);
  });

  it("keeps one snapshot per window (Sort all)", async () => {
    const w = setup();
    await w.ctx.saveUndoSnapshot(snapshotFor1());
    await w.ctx.saveUndoSnapshot({
      windowId: 2,
      expiresAt: Date.now() + 60_000,
      order: [
        { url: "https://y.example/", index: 0, pinned: false, active: false },
        { url: "https://z.example/", index: 1, pinned: false, active: false },
      ],
      closed: [],
    });
    await w.ctx.undoLastRun(2);
    assert.deepEqual(urls(w, 2), ["https://y.example/", "https://z.example/"]);
    const left = await w.ctx.getUndoSnapshot(1);
    assert.equal(left?.windowId, 1, "window 1 can still be undone");
  });
});

describe("scheduled empty-window cleanup waits for the op lock", () => {
  it("does not run while another flow holds the lock", async () => {
    const w = loadWorker();
    let release;
    const held = w.run("opLock").runExclusive("sort", () => new Promise((r) => { release = r; }));
    await new Promise((r) => setImmediate(r));
    const cleanup = w.ctx.closeEmptyOrLabelOnlyWindows(null);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(w.calls.getAll, 0, "cleanup ran mid-sort");
    release();
    await held;
    await cleanup;
    assert.ok(w.calls.getAll > 0, "cleanup ran after the lock was released");
  });
});

describe("source contracts", () => {
  const background = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");
  it("consolidate only gathers the plan's own tabs", () => {
    assert.match(background, /planTabIds\.has\(t\.id\)/);
  });
  it("in-lock callers use the inner cleanup", () => {
    const fn = background.match(/async function closeEmptyOrLabelOnlyWindows\(keepWindowId\) \{([\s\S]*?)\n\}/);
    assert.ok(fn);
    assert.doesNotMatch(fn[1], /isBusy/);
  });
});

describe("host checks require a dot", () => {
  const { hostMatchesDomain, isJiraRoutingHost, jiraKeyForRouting } = require("./helpers/common.js");
  it("matches the domain and its subdomains only", () => {
    assert.equal(hostMatchesDomain("acme.atlassian.net", "atlassian.net"), true);
    assert.equal(hostMatchesDomain("atlassian.net", "atlassian.net"), true);
    assert.equal(hostMatchesDomain("evilatlassian.net", "atlassian.net"), false);
    assert.equal(isJiraRoutingHost("notslack.com"), false);
    assert.equal(isJiraRoutingHost("team.slack.com"), true);
    assert.equal(isJiraRoutingHost("us-east-1.console.aws.amazon.com"), true);
  });
  it("a look-alike Jira host is not a ticket", () => {
    assert.equal(jiraKeyForRouting("https://evilatlassian.net/browse/ACME-10445", ""), null);
    assert.equal(jiraKeyForRouting(`${ORIGIN}/browse/ACME-10445`, ""), "ACME-10445");
  });
});
