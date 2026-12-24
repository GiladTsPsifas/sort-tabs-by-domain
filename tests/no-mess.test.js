/**
 * "This will not happen again": random days in the browser (helpers/simulate.js)
 * against the rules that must always hold:
 *  - personal tabs never move, get grouped, get closed; personal windows are
 *    never turned into ticket windows; the user's own groups stay as they are
 *  - a ticket group only lives in its own family's window, with only ticket tabs
 *  - once Jira works, Sort all gives one window per family, and a second Sort
 *    all moves nothing (no bouncing)
 *
 * A failure prints the seed and the exact steps; the same seed repeats the run.
 * More runs:  SIM_RUNS=3000 npm test
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadWorker, ROOT, ORIGIN, LABEL_PATH } = require("./helpers/worker.js");
const { makeBrowser } = require("./helpers/simulate.js");

const RUNS = Number(process.env.SIM_RUNS) || 60;
const STEPS = 15;
const background = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");

/** @returns {Promise<string | null>} what broke, or null */
async function playOneDay(seed, opts) {
  const day = makeBrowser(seed, opts);
  const { browser } = day;
  for (let i = 0; i < STEPS; i += 1) {
    await day.step();
    const broken = day.problems();
    if (broken.length) return day.report(broken);
  }
  // Jira is back and the short-lived "lookup failed" notes have expired.
  browser.state.jiraUp = true;
  browser.state.jiraFails = null;
  await browser.advance(11 * 60_000);
  await day.sortAll();
  const broken = [...day.problems(), ...day.problemsWhenSorted()];
  if (broken.length) return day.report(broken);

  const before = browser.calls.crossMoves.length;
  await browser.advance(120_000);
  await day.sortAll();
  const moved = browser.calls.crossMoves.slice(before);
  return moved.length ? day.report([`tabs still moving after everything was sorted: ${JSON.stringify(moved)}`]) : null;
}

describe(`random days in the browser (${RUNS} each)`, () => {
  for (const [name, opts] of [
    ["normal start", {}],
    ["starting from the Dec 24 mess", { messy: true }],
    ["Jira requests failing at random", { flakyJira: true }],
    ["messy start and Jira failing at random", { messy: true, flakyJira: true }],
    ["two projects with the same ticket numbers", { twoProjects: true, messy: true }],
  ]) {
    it(name, async () => {
      for (let seed = 1; seed <= RUNS; seed += 1) {
        const broken = await playOneDay(seed, opts);
        assert.equal(broken, null, broken ?? "");
      }
    });
  }
});

describe("the simulator really catches these bugs (each one put back on purpose)", () => {
  const cases = [
    ["new group created in the focused window",
      "chrome.tabs.group({ tabIds: toAdd, createProperties: { windowId } })",
      "chrome.tabs.group({ tabIds: toAdd })"],
    ["every tab in the window grouped",
      "      isRoutableTab(t) &&\n      tabBelongsToFamilyCached(t, familyRoot)",
      "      isRoutableTab(t)"],
    ["personal window with a ticket tab adopted",
      "    if (!homeIds.length) {\n      continue;\n    }",
      "    if (!homeIds.length) {\n      homeIds.push(plan.primaryWindowId);\n    }"],
    ["guessed family saved when Jira half-fails",
      "  if (visiting.incomplete) {\n    familyFailMemory",
      "  if (false) {\n    familyFailMemory"],
  ];
  for (const [name, good, bad] of cases) {
    it(name, async () => {
      assert.equal(background.split(good).length, 2, "code changed — update this test's snippet");
      const source = background.replace(good, () => bad);
      for (let seed = 1; seed <= 400; seed += 1) {
        if (await playOneDay(seed, { source, messy: true, flakyJira: true })) return;
      }
      assert.fail("the bug was put back and nothing noticed");
    });
  }
});

describe("Dec 24, replayed: outage, restart, then a normal day", () => {
  it("Work and Home come out exactly as they went in", async () => {
    const issues = {
      "ACME-10259": { epic: true }, "ACME-10478": { parent: "ACME-10259" }, "ACME-10479": { parent: "ACME-10259" },
      "ACME-10483": { epic: true }, "ACME-10480": { parent: "ACME-10483" }, "ACME-10485": { parent: "ACME-10483" },
    };
    const keys = Object.keys(issues);
    const WORK = 1;
    const HOME = 2;
    const mine = [
      { id: 11, windowId: WORK, index: 0, url: "https://mail.google.com/mail/u/0/", title: "Inbox", active: true },
      { id: 12, windowId: WORK, index: 1, url: "https://jenkins.example/job/1", title: "jenkins" },
      { id: 13, windowId: WORK, index: 2, url: "chrome://extensions/", title: "Extensions" },
      { id: 21, windowId: HOME, index: 0, url: "https://www.reddit.com/", title: "reddit", active: true },
      { id: 22, windowId: HOME, index: 1, url: "https://www.instagram.com/", title: "Instagram" },
    ];
    const w = loadWorker({
      issues, virtualTime: true, fetchDelayMs: 40,
      windows: [{ id: WORK, focused: true }, { id: HOME }],
      tabs: [...mine, ...keys.map((k, i) => ({ id: 100 + i, windowId: i % 2 ? HOME : WORK, index: 10 + i, url: `${ORIGIN}/browse/${k}`, title: k }))],
    });
    const check = (when) => {
      for (const t of mine) {
        assert.equal(w.find(t.id)?.windowId, t.windowId, `${t.title} moved (${when})`);
        assert.equal(w.find(t.id).groupId, -1, `${t.title} grouped (${when})`);
      }
    };
    const sortAll = async () => {
      w.chrome.contextMenus.onClicked.fire({ menuItemId: "sort-all-tabs" });
      await w.advance(20_000);
    };
    w.state.jiraUp = false;
    await sortAll();
    check("Sort all during the outage");
    assert.equal(w.calls.windowCreate, 0, "no windows invented while Jira is unreachable");
    for (const t of [...w.allTabs]) { w.clickTab(t.id); await w.advance(3000); }
    check("clicking around during the outage");
    assert.equal(w.calls.windowCreate, 0);

    w.restartWorker();
    w.state.jiraUp = true;
    await w.advance(120_000);
    await sortAll();
    check("Sort all after Jira is back");
    const labels = w.allTabs.filter((t) => t.url.startsWith(LABEL_PATH)).map((t) => new URL(t.url).searchParams.get("key")).sort();
    assert.deepEqual(labels, ["ACME-10259", "ACME-10483"], "one window per epic, not one per ticket");
  });
});

describe("bugs the simulator found", () => {
  it("a story whose epic could not be looked up is not saved as the family", async () => {
    const issues = { "ACME-2001": { epic: true }, "ACME-2002": { parent: "ACME-2001" }, "ACME-2004": { parent: "ACME-2002" } };
    const w = loadWorker({ issues, virtualTime: true });
    w.state.jiraFails = (key) => key === "ACME-2002";
    await w.ctx.resolveFamilyRoot(ORIGIN, "ACME-2004");
    await w.advance(100);
    assert.equal(w.store.local.jira_family_cache_v2?.["ACME-2004"], undefined, "a guess must not be saved");
    assert.equal(w.ctx.familyLookupFailed("ACME-2004"), true, "so no window is opened for it");
    w.state.jiraFails = null;
    await w.advance(61_000);
    assert.equal(await w.ctx.resolveFamilyRoot(ORIGIN, "ACME-2004"), "ACME-2001");
  });

  it("a tab with no address yet is not routed by its title", () => {
    const { jiraKeyForRouting } = require("./helpers/common.js");
    assert.equal(jiraKeyForRouting("", "ACME-10445 - Google Search"), null);
    assert.equal(jiraKeyForRouting(`${ORIGIN}/browse/ACME-10445`, ""), "ACME-10445");
  });

  it("naming a window twice in a row leaves one label tab", async () => {
    const w = loadWorker({
      issues: { "ACME-2001": { epic: true } }, virtualTime: true,
      windows: [{ id: 1, focused: true }],
      tabs: [{ id: 11, windowId: 1, index: 0, url: `${ORIGIN}/browse/ACME-2001`, active: true }],
    });
    await w.ctx.ensureTicketLabelTab("ACME-2001", 1, ORIGIN);
    await w.ctx.ensureTicketLabelTab("ACME-2001", 1, ORIGIN); // first label is still loading
    await w.advance(1000);
    assert.equal(w.inWindow(1).filter((t) => t.url.startsWith(LABEL_PATH)).length, 1);
  });
});

describe("source contract", () => {
  it("every chrome.tabs.group call names a group or a window", () => {
    const found = [...background.matchAll(/chrome\.tabs\.group\(([^;]*)\);/g)].map((m) => m[1]);
    assert.ok(found.length >= 1);
    for (const args of found) assert.match(args, /\bgroupId\b|createProperties:\s*\{\s*windowId/, `chrome.tabs.group(${args})`);
  });
});
