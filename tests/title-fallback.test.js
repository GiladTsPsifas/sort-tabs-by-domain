/**
 * Window / label name must still contain "NNNN - ticket name" when Jira is
 * logged out (every Atlassian tab then says "Atlassian Cloud Notifications").
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  isUsableTicketSummary,
  summaryFromTabTitle,
  summaryFromLabelUrl,
  pickBestSummary,
  formatTicketWindowTitle,
} = require("./helpers/common.js");

describe("logged-out Atlassian titles are never ticket names", () => {
  it("rejects login / notification page titles", () => {
    assert.equal(isUsableTicketSummary("Atlassian Cloud Notifications"), false);
    assert.equal(isUsableTicketSummary("Log in with Atlassian account"), false);
    assert.equal(isUsableTicketSummary(""), false);
    assert.equal(isUsableTicketSummary("use shared package code"), true);
  });
});

describe("summaryFromTabTitle", () => {
  it("reads Jira bracket titles", () => {
    assert.equal(
      summaryFromTabTitle("[ACME-10001] use shared package code - Jira", "ACME-10001"),
      "use shared package code"
    );
  });

  it("reads our rewritten `NNNN - summary` titles", () => {
    assert.equal(
      summaryFromTabTitle("10001 - use shared package code", "ACME-10001"),
      "use shared package code"
    );
  });

  it("ignores GitHub PR titles and login pages", () => {
    assert.equal(
      summaryFromTabTitle(
        "ACME 10001 Mail service: add retry · acme/mail",
        "ACME-10001"
      ),
      null
    );
    assert.equal(
      summaryFromTabTitle("Atlassian Cloud Notifications", "ACME-10001"),
      null
    );
  });

  it("does not match another ticket number", () => {
    assert.equal(summaryFromTabTitle("10002 - other thing", "ACME-10001"), null);
  });
});

describe("summaryFromLabelUrl / pickBestSummary", () => {
  it("keeps the summary already on the label tab", () => {
    const url =
      "chrome-extension://abc/label.html?key=10001&label=" +
      encodeURIComponent("10001 - use shared package code");
    assert.equal(summaryFromLabelUrl(url, "ACME-10001"), "use shared package code");
  });

  it("number-only label has no summary", () => {
    const url = "chrome-extension://abc/label.html?key=10001&label=10001";
    assert.equal(summaryFromLabelUrl(url, "ACME-10001"), null);
  });

  it("falls back in order: live → stored → label → tabs, skipping junk", () => {
    assert.equal(
      pickBestSummary([null, "Atlassian Cloud Notifications", "stored name", "tab name"]),
      "stored name"
    );
    assert.equal(pickBestSummary([null, null, null, null]), null);
  });

  it("logged-out result still yields `NNNN - name`, never bare number when a name is known", () => {
    const summary = pickBestSummary([null, "use shared package code"]);
    assert.equal(
      formatTicketWindowTitle({ key: "ACME-10001", summary }),
      "10001 - use shared package code"
    );
  });
});

describe("source contracts (background.js)", () => {
  const background = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");

  it("label tab uses resolveTicketSummary (not Jira-only)", () => {
    const m = background.match(
      /async function ensureTicketLabelTab\([\s\S]*?\n\}\n/
    );
    assert.ok(m, "ensureTicketLabelTab not found");
    assert.match(m[0], /resolveTicketSummary\(/);
  });

  it("navigation clears pinnedTitleApplied so pin is re-injected", () => {
    assert.match(
      background,
      /changeInfo\.status === "loading"[\s\S]{0,80}pinnedTitleApplied\.delete\(tabId\)/
    );
  });

  it("empty (logged-out) summaries are not memoized", () => {
    assert.match(background, /isUsableTicketSummary\(entry\.summary\)/);
  });
});

describe("duplicate family windows (background.js contracts)", () => {
  const bg = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");

  it("consolidateFamilyWindows does not skip minimized windows", () => {
    const m = bg.match(/async function consolidateFamilyWindows\(\) \{([\s\S]*?)\n\}\n/);
    assert.ok(m, "consolidateFamilyWindows not found");
    assert.equal(
      /state\s*===\s*["']minimized["']\s*\)\s*\{\s*continue/.test(m[1]),
      false,
      "minimized windows must be included or hidden twins stay"
    );
    assert.match(m[1], /minimized:\s*win\.state\s*===\s*["']minimized["']/);
  });

  it("existingFamilyWindowId adopts a labeled window when the map is empty", () => {
    assert.match(bg, /function findWindowByFamilyLabel\s*\(/);
    assert.match(bg, /findWindowByFamilyLabel\(familyRoot\)/);
  });
});

describe("stale family title pins (leftover window twin)", () => {
  const bg = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");

  it("arrange audits pins outside family windows", () => {
    assert.match(bg, /async function clearStalePinsOutsideFamilyWindows\s*\(/);
    assert.match(bg, /clearStalePinsOutsideFamilyWindows\(\s*new Set\(/);
  });

  it("pin injection remembers the original title so clearing can restore it", () => {
    assert.match(bg, /__tabSorterOrigTitle/);
    assert.match(bg, /async function clearPinnedTitle\s*\(/);
  });
});

describe("title pin observer (flip-flop regression)", () => {
  const bg = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");

  it("observer reads window.__tabSorterTitlePin, not a stale closure", () => {
    const m = bg.match(/async function injectPinnedTitle[\s\S]*?const apply = \(\) => \{([\s\S]*?)\n        \};/);
    assert.ok(m, "apply() not found");
    assert.match(m[1], /window\.__tabSorterTitlePin/);
    assert.equal(/document\.title\s*!==\s*pinned\b/.test(m[1]), false);
  });
});
