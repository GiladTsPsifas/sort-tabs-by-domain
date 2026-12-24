/**
 * Pure family-window grouping planner (no Chrome APIs).
 * Loaded by background via importScripts; also required by Node tests.
 *
 * Depends on familySortKey / compareFamilyWindowsByTicket from common.js
 * (globals via importScripts, or required below under Node).
 */

/** @type {(key: string) => string} */
let _familySortKey =
  typeof familySortKey === "function"
    ? familySortKey
    : (key) => String(key || "");
/** @type {(a: { key: string }, b: { key: string }) => number} */
let _compareFamilyWindowsByTicket =
  typeof compareFamilyWindowsByTicket === "function"
    ? compareFamilyWindowsByTicket
    : (a, b) =>
        String(a?.key || "").localeCompare(String(b?.key || ""), undefined, {
          numeric: true,
        });

if (typeof module !== "undefined" && module.exports) {
  try {
    const common = require("../common.js");
    if (typeof common.familySortKey === "function") {
      _familySortKey = common.familySortKey;
    }
    if (typeof common.compareFamilyWindowsByTicket === "function") {
      _compareFamilyWindowsByTicket = common.compareFamilyWindowsByTicket;
    }
  } catch (_) {
    // background importScripts path — common already loaded as globals
  }
}

/**
 * Pick the primary window: visible beats minimized (don't resurrect a hidden
 * window), then most tabs, then lowest windowId.
 * @param {{ windowId: number, tabCount: number, minimized?: boolean }[]} group
 * @returns {{ windowId: number, tabCount: number, minimized?: boolean } | null}
 */
function pickPrimaryWindow(group) {
  if (!group || !group.length) {
    return null;
  }
  const sorted = [...group].sort(
    (a, b) =>
      Number(Boolean(a.minimized)) - Number(Boolean(b.minimized)) ||
      b.tabCount - a.tabCount ||
      a.windowId - b.windowId
  );
  return sorted[0];
}

/**
 * Plan merges for family windows.
 *
 * @param {Array<{
 *   id: number,
 *   minimized?: boolean,
 *   tabs: Array<{ id: number, routingKey: string | null }>
 * }>} windows  Minimized windows MUST be included so duplicates merge.
 * @param {Record<string, string> | Map<string, string>} keyToRoot
 *   Maps issue key → family root (uppercase). Missing keys are treated as their own root.
 * @returns {Array<{
 *   rootKey: string,
 *   sortKey: string,
 *   primaryWindowId: number,
 *   mergeFromWindowIds: number[],
 *   tabIds: number[]
 * }>}
 */
function planFamilyWindows(windows, keyToRoot) {
  const lookup = (key) => {
    if (!key) {
      return null;
    }
    const k = String(key).toUpperCase();
    if (keyToRoot instanceof Map) {
      return keyToRoot.get(k) || k;
    }
    return keyToRoot[k] || k;
  };

  /** @type {Map<string, { rootKey: string, windows: Map<number, number[]>} >} */
  const bySort = new Map();
  /** @type {Map<number, boolean>} */
  const minimizedById = new Map();

  for (const win of windows || []) {
    if (win == null || win.id == null) {
      continue;
    }
    minimizedById.set(win.id, Boolean(win.minimized));
    /** @type {Map<string, number[]>} root → tab ids in this window */
    const rootsInWindow = new Map();
    for (const tab of win.tabs || []) {
      if (tab == null || tab.id == null || !tab.routingKey) {
        continue;
      }
      const root = lookup(tab.routingKey);
      if (!root) {
        continue;
      }
      const list = rootsInWindow.get(root) || [];
      list.push(tab.id);
      rootsInWindow.set(root, list);
    }
    for (const [root, tabIds] of rootsInWindow) {
      const sk = _familySortKey(root);
      let bucket = bySort.get(sk);
      if (!bucket) {
        bucket = { rootKey: root, windows: new Map() };
        bySort.set(sk, bucket);
      }
      // Prefer a full KEY- form root when collapsing digits-only.
      if (
        /^[A-Z][A-Z0-9]+-\d+$/i.test(root) &&
        !/^[A-Z][A-Z0-9]+-\d+$/i.test(bucket.rootKey)
      ) {
        bucket.rootKey = root;
      }
      const existing = bucket.windows.get(win.id) || [];
      bucket.windows.set(win.id, existing.concat(tabIds));
    }
  }

  /** @type {ReturnType<typeof planFamilyWindows>} */
  const plans = [];
  for (const [sortKey, bucket] of bySort) {
    const group = [...bucket.windows.entries()].map(([windowId, tabIds]) => ({
      windowId,
      tabCount: tabIds.length,
      minimized: minimizedById.get(windowId) || false,
      tabIds,
    }));
    const primary = pickPrimaryWindow(group);
    if (!primary) {
      continue;
    }
    const mergeFromWindowIds = group
      .map((g) => g.windowId)
      .filter((id) => id !== primary.windowId);
    const tabIds = group.flatMap((g) => g.tabIds);
    plans.push({
      rootKey: bucket.rootKey,
      sortKey,
      primaryWindowId: primary.windowId,
      mergeFromWindowIds,
      tabIds,
    });
  }

  plans.sort((a, b) =>
    _compareFamilyWindowsByTicket({ key: a.rootKey }, { key: b.rootKey })
  );

  return plans;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { planFamilyWindows, pickPrimaryWindow };
}
