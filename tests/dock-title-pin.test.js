/**
 * Regression: during bulk sort, Dock titles must still be pinned (force),
 * otherwise raw GitHub titles like "ACME 10320 …" sort under P and look
 * "unsorted" next to personal windows.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  formatTicketWindowTitle,
  familySortKey,
  compareFamilyWindowsByTicket,
  shouldPinWindowTitle,
  isFamilyDockTitle,
  jiraKeyForRouting,
} = require("./helpers/common.js");

const ROOT = path.join(__dirname, "..");

describe("shouldPinWindowTitle (bulk-sort regression)", () => {
  it("allows pin when idle", () => {
    assert.equal(
      shouldPinWindowTitle({
        force: false,
        suppressLiveWork: false,
        workingDepth: 0,
      }),
      true
    );
  });

  it("blocks live pin while sorting (avoid Chrome hang)", () => {
    assert.equal(
      shouldPinWindowTitle({
        force: false,
        suppressLiveWork: true,
        workingDepth: 0,
      }),
      false
    );
    assert.equal(
      shouldPinWindowTitle({
        force: false,
        suppressLiveWork: false,
        workingDepth: 2,
      }),
      false
    );
  });

  it("FORCE still pins during sort — Dock titles must update", () => {
    assert.equal(
      shouldPinWindowTitle({
        force: true,
        suppressLiveWork: true,
        workingDepth: 3,
      }),
      true,
      "pinFamilyWindowTitle must pass force:true during beginWorking"
    );
  });
});

describe("formatTicketWindowTitle / isFamilyDockTitle", () => {
  it("never starts with ACME- prefix", () => {
    const title = formatTicketWindowTitle({
      key: "ACME-10320",
      summary: "Weekly numbers page for reports",
    });
    assert.match(title, /^10320 -/);
    assert.ok(isFamilyDockTitle(title));
    assert.ok(!title.toUpperCase().startsWith("ACME"));
  });

  it("rejects raw GitHub PR titles as family Dock titles", () => {
    assert.equal(
      isFamilyDockTitle(
        "ACME 10320 Nightly build report #131 · acme/reports"
      ),
      false
    );
    assert.equal(isFamilyDockTitle("office"), false);
    assert.equal(isFamilyDockTitle("◇ hearthstone"), false);
  });
});

describe("Dock ordering by title shape", () => {
  it("pinned digit titles cluster before letter/personal titles", () => {
    const titles = [
      formatTicketWindowTitle({ key: "ACME-10452", summary: "Two builds" }),
      "office",
      formatTicketWindowTitle({ key: "ACME-9001", summary: "Old library" }),
      "ACME 10320 Nightly build report #131 · acme/reports",
      "OTP",
    ];
    const sorted = [...titles].sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" })
    );
    const pinned = sorted.filter((t) => isFamilyDockTitle(t));
    const firstPinnedIdx = sorted.findIndex((t) => isFamilyDockTitle(t));
    const lastPinnedIdx = sorted.length - 1 - [...sorted].reverse().findIndex((t) => isFamilyDockTitle(t));
    assert.equal(pinned.length, 2);
    // All pinned family titles form one contiguous block at the start (numeric).
    for (let i = firstPinnedIdx; i <= lastPinnedIdx; i += 1) {
      assert.ok(
        isFamilyDockTitle(sorted[i]),
        `expected contiguous pinned block, got ${sorted[i]} at ${i}`
      );
    }
    // Raw ACME GitHub title must NOT sit in the pinned block.
    assert.ok(!isFamilyDockTitle("ACME 10320 Nightly build report #131 · acme/reports"));
  });

  it("compareFamilyWindowsByTicket is numeric ascending", () => {
    const rows = [
      { key: "ACME-10452" },
      { key: "ACME-9001" },
      { key: "ACME-10001" },
      { key: "10320" },
    ];
    rows.sort(compareFamilyWindowsByTicket);
    assert.deepEqual(
      rows.map((r) => familySortKey(r.key)),
      ["ACME-9001", "ACME-10001", "ACME-10320", "ACME-10452"]
    );
  });

  it("familySortKey collapses ACME-10001 and 10001", () => {
    assert.equal(familySortKey("ACME-10001"), familySortKey("10001"));
  });
});

describe("jiraKeyForRouting (GitHub PR titles)", () => {
  it("extracts key from loose ACME NNNNN GitHub PR title", () => {
    const key = jiraKeyForRouting(
      "https://github.com/acme/reports/pull/131",
      "ACME 10320 Nightly build report #131 · acme/reports"
    );
    assert.equal(key, "ACME-10320");
  });

  it("ignores Google false positives like 22 mk", () => {
    const key = jiraKeyForRouting(
      "https://www.google.com/search?q=22+mk",
      "22 mk - Google Search"
    );
    assert.equal(key, null);
  });
});

describe("source contracts (must not regress in background.js)", () => {
  const background = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");

  it("pinFamilyWindowTitle forces pin during sort", () => {
    assert.match(
      background,
      /applyPinnedTitleToTab\([^)]*\{\s*force:\s*true\s*\}/,
      "pinFamilyWindowTitle must call applyPinnedTitleToTab(..., { force: true })"
    );
  });

  it("applyPinnedTitleToTab gates on shouldPinWindowTitle", () => {
    assert.match(
      background,
      /shouldPinWindowTitle\s*\(/,
      "applyPinnedTitleToTab must use shouldPinWindowTitle — do not hardcode suppress checks only"
    );
  });

  it("arrange sorts with compareFamilyWindowsByTicket", () => {
    assert.match(background, /compareFamilyWindowsByTicket/);
  });

  it("sortAllTabsByFamily and routeTabToTicketWindow use runExclusive", () => {
    assert.match(
      background,
      /runExclusive\s*\(\s*["']sortAllTabsByFamily["']/,
      "sortAllTabsByFamily must hold the op lock"
    );
    assert.match(
      background,
      /runExclusive\s*\(\s*["']routeTabToTicketWindow["']/,
      "routeTabToTicketWindow must hold the op lock"
    );
    assert.match(
      background,
      /runExclusive\s*\(\s*["']sortThisWindow["']/,
      "sortThisWindow must hold the op lock"
    );
  });

  it("keeps the new tab and drops the older duplicate (smooth routing)", () => {
    assert.match(
      background,
      /async function keepNewDropOlder\(/,
      "must prefer the newly opened tab over an older duplicate"
    );
    assert.doesNotMatch(
      background,
      /async function replaceWithExisting\(/,
      "old close-new-keep-old helper must be gone"
    );
    assert.match(
      background,
      /canClaimWindow\(seed\.windowId\)/,
      "must claim an empty seed window when there is no user-intent window"
    );
    assert.match(
      background,
      /userOwnsWindow/,
      "must keep the window the user opened (same screen/size) as family home"
    );
    assert.match(
      background,
      /createWindowAtSourcePlacement/,
      "new family windows must keep the source window placement — not fillScreen jump"
    );
    assert.doesNotMatch(
      background,
      /await fillScreenWindow\(targetWindowId/,
      "live gather must not fillScreen the user's destination window"
    );
  });

  it("merges twin family windows including pinned content tabs", () => {
    assert.match(
      background,
      /function isFamilyContentTab\(/,
      "must move pinned https tabs with the family"
    );
    assert.match(
      background,
      /findAllWindowsByFamilyLabel\(familyRoot\)/,
      "must detect label twins so 10001 does not stay in two windows"
    );
  });

  it("live-dedupes the same PR/URL across windows even without a Jira route", () => {
    assert.match(
      background,
      /async function closeOlderEquivalentTabs\(/,
      "must close older copies of the same PR/URL live"
    );
    assert.match(
      background,
      /function tabsAreEquivalent\(/,
      "must match PRs by canonical identity"
    );
  });

  it("sticky user tab keeps focus on what the user opened", () => {
    assert.match(
      background,
      /lib\/focus\.js/,
      "must load sticky + self-change from lib/focus.js"
    );
    assert.match(
      background,
      /markSelfChange/,
      "must mark self-change around moves/closes/focus"
    );
    assert.match(
      background,
      /async function assertStickyUserFocus\(/,
      "must re-focus the sticky tab after gather/cleanup"
    );
    assert.match(
      background,
      /assertStickyUserFocusWithRetry/,
      "gather must end with sticky focus + delayed re-assert"
    );
    assert.match(
      background,
      /shouldAcceptUserActivation/,
      "self-change activations must not overwrite sticky user tab"
    );
    assert.match(
      background,
      /const isUserIntent = tab\.id === getStickyUserTabId\(\)/,
      "straggler routes must not steal focus from the sticky tab"
    );
    assert.match(
      background,
      /async function windowMayReceiveFocus\(/,
      "must gate window raise on already-front (quiet background sort)"
    );
    assert.match(
      background,
      /followSticky:\s*true/,
      "sticky assert must follow the opened tab even into another window"
    );
    assert.match(
      background,
      /if \(!followSticky && !\(await windowMayReceiveFocus\(windowId\)\)\)/,
      "non-sticky focus must not pop background/minimized windows"
    );
    assert.match(
      background,
      /focused: follow/,
      "new family window follows the user-opened tab; quiet only for non-follow"
    );
    assert.match(
      background,
      /labelTwins\.some\(\(id\) => id !== homeId && id !== tab\.windowId\)/,
      "cross-window family label twins must fall through to gather (merge + dedupe)"
    );
    assert.match(
      background,
      /tabBelongsToFamilyCached\(t, familyRoot\)/,
      "gather matches scan must be cache-only (no per-tab Jira fetch storms)"
    );
    assert.match(
      background,
      /\(await canClaimWindow\(userWindowId\)\)/,
      "mixed windows (other tickets' tabs) must never be adopted as family home"
    );
    assert.match(
      background,
      /SORT_ALL_BUDGET_MS/,
      "sort-all must have a hard time budget so the toast cannot spin forever"
    );
    assert.match(
      background,
      /budgetBlown\(\)/,
      "sort-all root loop must bail when the budget is blown"
    );
  });

  it("keeps Dock titles in session storage (window ids restart per browser session) and recovers from label tabs", () => {
    assert.match(
      background,
      /storage\.session\.get\(PINNED_WINDOW_TITLES_KEY\)/,
      "pinned window titles must load from session storage"
    );
    assert.match(
      background,
      /storage\.session\.set\(\s*\{\s*\[PINNED_WINDOW_TITLES_KEY\]/,
      "pinned window titles must save to session storage"
    );
    assert.doesNotMatch(
      background,
      /storage\.local\.(get|set)\(\s*\{?\s*\[?PINNED_WINDOW_TITLES_KEY/,
      "storage.local outlives window ids — old titles land on unrelated windows after restart"
    );
    assert.match(
      background,
      /async function resolvePinnedWindowTitle\(/,
      "must rebuild Dock titles from label / ticket map after restart"
    );
    assert.match(
      background,
      /async function ensureWindowTitlePinned\(/,
      "must re-pin when the active tab title drifts off family form"
    );
  });

  it("onActivated clears the previous tab pin before pinning the new active tab", () => {
    const m = background.match(
      /chrome\.tabs\.onActivated\.addListener\(async \(activeInfo\) => \{([\s\S]*?)\n\}\);/
    );
    assert.ok(m, "onActivated listener not found");
    assert.match(
      m[1],
      /clearPinnedTitle\(prev\)/,
      "onActivated must clear the previous tab's pin"
    );
    assert.match(
      m[1],
      /lastPinnedTabByWindow/,
      "onActivated must track the last pinned tab per window"
    );
  });

  it("live routes are not dropped while the op lock is busy (only during bulk sort)", () => {
    const routeFn = background.match(
      /async function routeTabToTicketWindow\(tab\) \{([\s\S]*?)\nasync function /
    );
    assert.ok(routeFn, "routeTabToTicketWindow not found");
    assert.doesNotMatch(
      routeFn[1],
      /opLock\.isBusy\(\)/,
      "routeTabToTicketWindow must wait on the lock, not queue-and-drop on isBusy"
    );
    assert.match(
      routeFn[1],
      /workingDepth\s*>\s*0\s*\|\|\s*suppressLiveWork/,
      "routeTabToTicketWindow may only queue during bulk sort"
    );
    assert.match(
      background,
      /flushPendingRoutes\(\)/,
      "pending routes must be flushed (e.g. after cleanup)"
    );
  });

  it("arrangeWindowsByTicketNumber does not focus-cycle every family window", () => {
    // Extract arrangeWindowsByTicketNumber body (until next top-level async function).
    const m = background.match(
      /async function arrangeWindowsByTicketNumber\(\) \{([\s\S]*?)\nasync function /
    );
    assert.ok(m, "arrangeWindowsByTicketNumber not found");
    const body = m[1];
    assert.equal(
      /for\s*\([^)]*labeled\.length\s*-\s*1[^)]*\)/.test(body),
      false,
      "must not loop labeled.length-1 → 0 focusing every window"
    );
    assert.match(
      body,
      /chrome\.windows\.update\(\s*focusId/,
      "must focus a single focusId (initiator or lowest ticket)"
    );
  });

  it("uses storage.local for family cache and rootForKeyCached", () => {
    assert.match(background, /chrome\.storage\.local\.get\(FAMILY_CACHE_KEY\)/);
    assert.match(background, /chrome\.storage\.local\.set\(\{\s*\[FAMILY_CACHE_KEY\]/);
    assert.match(background, /function rootForKeyCached\s*\(/);
    assert.match(background, /importScripts\([^)]*lib\/plan\.js/);
    assert.match(background, /importScripts\([^)]*lib\/lock\.js/);
  });
});
