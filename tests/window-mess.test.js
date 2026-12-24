/**
 * The Dec 24 "mess": family tabs pulled into the focused window as groups,
 * personal windows adopted and swallowed into ticket groups, and every ticket
 * becoming its own family while Jira was unreachable.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadWorker, ORIGIN } = require("./helpers/worker.js");

const LABEL = (num) => `chrome-extension://test/label.html?key=${num}&label=${num}`;
const now = Date.now();
const cache = (entries) => ({
  jira_family_cache_v2: Object.fromEntries(
    Object.entries(entries).map(([k, v]) => [k, { root: v.root, at: v.at ?? now }])
  ),
});
const issues = {
  "ACME-2001": { epic: true },
  "ACME-2002": { parent: "ACME-2001" },
  "ACME-2003": { parent: "ACME-2001" },
};

describe("grouping stays in the family's own window", () => {
  it("a family window that is not in front keeps its tabs (group created there)", async () => {
    const w = loadWorker({
      issues,
      windows: [{ id: 1, focused: true }, { id: 2 }],
      tabs: [
        { id: 11, windowId: 1, index: 0, url: "https://mail.google.com/mail/u/0/", active: true },
        { id: 20, windowId: 2, index: 0, url: LABEL(2001), pinned: true },
        { id: 21, windowId: 2, index: 1, url: `${ORIGIN}/browse/ACME-2002`, active: true },
        { id: 22, windowId: 2, index: 2, url: `${ORIGIN}/browse/ACME-2003` },
      ],
      local: cache({ "ACME-2002": { root: "ACME-2001" }, "ACME-2003": { root: "ACME-2001" } }),
    });
    await w.ctx.ensureEpicWindowName("ACME-2001", 2, ORIGIN);
    assert.equal(w.find(21).windowId, 2, "not pulled into the focused window");
    assert.equal(w.find(22).windowId, 2);
    const g = w.groups.get(w.find(21).groupId);
    assert.ok(g, "grouped");
    assert.equal(g.windowId, 2);
    assert.equal(g.title, "2001");
    assert.equal(w.find(11).groupId, -1, "focused window untouched");
  });

  it("only the family's tabs are grouped; the user's tabs and groups are left alone", async () => {
    const w = loadWorker({
      issues,
      windows: [{ id: 2, focused: true }],
      groups: [{ id: 50, windowId: 2, title: "Research" }],
      tabs: [
        { id: 20, windowId: 2, index: 0, url: LABEL(2001), pinned: true },
        { id: 21, windowId: 2, index: 1, url: `${ORIGIN}/browse/ACME-2002`, active: true },
        { id: 23, windowId: 2, index: 2, url: "https://mail.google.com/mail/u/0/" },
        { id: 24, windowId: 2, index: 3, url: "chrome://extensions/" },
        { id: 25, windowId: 2, index: 4, url: "https://docs.example/paper", groupId: 50 },
      ],
      local: cache({ "ACME-2002": { root: "ACME-2001" } }),
    });
    await w.ctx.ensureEpicWindowName("ACME-2001", 2, ORIGIN);
    assert.notEqual(w.find(21).groupId, -1);
    assert.equal(w.find(23).groupId, -1, "Gmail not grouped");
    assert.equal(w.find(24).groupId, -1, "chrome://extensions not grouped");
    assert.equal(w.find(25).groupId, 50, "user's own group untouched");
    assert.equal(w.groups.get(50).title, "Research");
  });

  it("a ticket tab sitting in another family's leftover number group is regrouped", async () => {
    const w = loadWorker({
      issues,
      windows: [{ id: 2, focused: true }],
      groups: [{ id: 60, windowId: 2, title: "2002" }],
      tabs: [
        { id: 20, windowId: 2, index: 0, url: LABEL(2001), pinned: true },
        { id: 21, windowId: 2, index: 1, url: `${ORIGIN}/browse/ACME-2002`, groupId: 60, active: true },
      ],
      local: cache({ "ACME-2002": { root: "ACME-2001" } }),
    });
    await w.ctx.ensureEpicWindowName("ACME-2001", 2, ORIGIN);
    assert.equal(w.groups.get(w.find(21).groupId).title, "2001");
  });
});

describe("personal windows are never adopted as family windows", () => {
  it("a group titled with a number does not make a window a family window", async () => {
    const w = loadWorker({
      windows: [{ id: 1 }],
      groups: [{ id: 70, windowId: 1, title: "10259" }],
      tabs: [{ id: 11, windowId: 1, index: 0, url: "https://mail.google.com/", groupId: 70 }],
    });
    const [win] = await w.chrome.windows.getAll({ populate: true });
    assert.equal(await w.ctx.familyKeyForWindow(win, {}), null);
    assert.equal(await w.ctx.detectFamilyRootForWindow(win, {}, ORIGIN), null);
  });

  it("Sort does not label or group a personal window that holds one ticket tab", async () => {
    const w = loadWorker({
      issues,
      windows: [{ id: 1, focused: true }],
      tabs: [
        { id: 11, windowId: 1, index: 0, url: "https://mail.google.com/", active: true },
        { id: 12, windowId: 1, index: 1, url: `${ORIGIN}/browse/ACME-2002` },
        { id: 13, windowId: 1, index: 2, url: "https://www.reddit.com/" },
      ],
      local: cache({ "ACME-2002": { root: "ACME-2001" } }),
    });
    await w.ctx.consolidateFamilyWindows();
    const tabsNow = w.inWindow(1);
    assert.ok(!tabsNow.some((t) => (t.url || t.pendingUrl || "").includes("label.html")), "no label tab added");
    assert.ok(tabsNow.every((t) => t.groupId === -1), "nothing grouped");
  });

  it("a stray ticket tab moves to its family window; the personal tabs stay ungrouped", async () => {
    const w = loadWorker({
      issues,
      windows: [{ id: 1, focused: true }, { id: 2 }],
      tabs: [
        { id: 11, windowId: 1, index: 0, url: "https://mail.google.com/", active: true },
        { id: 12, windowId: 1, index: 1, url: `${ORIGIN}/browse/ACME-2002` },
        { id: 20, windowId: 2, index: 0, url: LABEL(2001), pinned: true },
        { id: 21, windowId: 2, index: 1, url: `${ORIGIN}/browse/ACME-2001`, active: true },
      ],
      session: { ticket_windows: { "ACME-2001": 2 } },
      local: cache({ "ACME-2002": { root: "ACME-2001" }, "ACME-2001": { root: "ACME-2001" } }),
    });
    await w.ctx.consolidateFamilyWindows();
    assert.equal(w.find(12).windowId, 2, "ticket tab joined its family");
    assert.equal(w.find(11).windowId, 1);
    assert.equal(w.find(11).groupId, -1, "Gmail not grouped");
    assert.equal(w.groups.get(w.find(12).groupId)?.windowId, 2, "group lives in the family window");
  });
});

describe("Jira unreachable / signed out", () => {
  it("keeps the last known family instead of making each ticket its own", async () => {
    const w = loadWorker({
      issues: {}, // every Jira request fails
      local: cache({ "ACME-2002": { root: "ACME-2001", at: now - 2 * 86_400_000 } }),
    });
    assert.equal(await w.ctx.resolveFamilyRoot(ORIGIN, "ACME-2002"), "ACME-2001");
  });

  it("a never-seen ticket is left where it is (no new window, no group)", async () => {
    const w = loadWorker({
      issues: {},
      windows: [{ id: 1, focused: true }],
      tabs: [
        { id: 11, windowId: 1, index: 0, url: "https://mail.google.com/", active: true },
        { id: 12, windowId: 1, index: 1, url: `${ORIGIN}/browse/ACME-7777` },
      ],
    });
    await w.ctx.routeTabToTicketWindowInner({ ...w.find(12) }, "ACME-7777");
    assert.equal(w.find(12).windowId, 1);
    assert.equal(w.calls.windowCreate, 0);
    assert.equal(w.groups.size, 0);
  });

  it("once Jira answers again, the same ticket is routed normally", async () => {
    const w = loadWorker({
      issues: { "ACME-7777": {} },
      windows: [{ id: 1, focused: true }],
      tabs: [
        { id: 11, windowId: 1, index: 0, url: "https://mail.google.com/", active: true },
        { id: 12, windowId: 1, index: 1, url: `${ORIGIN}/browse/ACME-7777` },
      ],
    });
    await w.ctx.routeTabToTicketWindowInner({ ...w.find(12) }, "ACME-7777");
    assert.equal(w.calls.windowCreate, 1, "its own family window is created");
    assert.notEqual(w.find(12).windowId, 1);
    assert.equal(w.find(11).groupId, -1, "Gmail untouched");
  });
});

describe("GitHub sign-in page is not 'this PR has no ticket'", () => {
  const pr = "https://github.com/acme/repo/pull/9";
  it("an SSO redirect is not remembered", async () => {
    const w = loadWorker({
      githubPages: { [pr]: { redirectTo: "https://github.com/orgs/acme/sso?return_to=x", html: "<title>Sign in to acme</title>" } },
    });
    assert.equal(await w.ctx.fetchJiraKeyFromGithubPull(pr), null);
    assert.equal(await w.ctx.loadPrJiraKey(pr), undefined, "nothing cached — retried next time");
  });

  it("a real PR page with no ticket is remembered (briefly)", async () => {
    const w = loadWorker({ githubPages: { [pr]: { html: "<title>chore: bump deps</title>" } } });
    assert.equal(await w.ctx.fetchJiraKeyFromGithubPull(pr), null);
    assert.equal(await w.ctx.loadPrJiraKey(pr), null);
  });
});
