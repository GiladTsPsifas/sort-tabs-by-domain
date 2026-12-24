/**
 * Pure predicates for empty / label-only window cleanup (no Chrome APIs).
 * Loaded by background via importScripts; also required by Node tests.
 */

/**
 * Label tab, blank, or new-tab filler — not real work content.
 * A tab with pendingUrl is still loading → never disposable.
 *
 * @param {{ url?: string, pendingUrl?: string } | null | undefined} tab
 * @param {string} [labelPath] chrome.runtime.getURL("label.html")
 * @returns {boolean}
 */
function isDisposableTab(tab, labelPath) {
  if (tab?.pendingUrl) {
    return false;
  }
  const url = tab?.url || "";
  if (!url || url === "about:blank") {
    return true;
  }
  if (labelPath && url.startsWith(labelPath)) {
    return true;
  }
  if (/^chrome:\/\/(newtab|new-tab-page|welcome|startpageshared)\b/i.test(url)) {
    return true;
  }
  if (/^edge:\/\/(newtab|ntp)\b/i.test(url)) {
    return true;
  }
  return false;
}

/**
 * True when this window should be closed by cleanup.
 *
 * Only close emptied family windows (have a label tab, no real work tabs).
 * Never close a New-Tab-only window, a window that is still loading
 * (pendingUrl), the keepWindowId, or the focused window.
 *
 * @param {Array<{ url?: string, pendingUrl?: string }>} tabs
 * @param {{
 *   labelPath?: string,
 *   windowId?: number | null,
 *   keepWindowId?: number | null,
 *   focusedWindowId?: number | null,
 * }} [opts]
 * @returns {boolean}
 */
function shouldCloseWindow(tabs, opts) {
  const windowId = opts?.windowId;
  const keepWindowId = opts?.keepWindowId;
  const focusedWindowId = opts?.focusedWindowId;
  const labelPath = opts?.labelPath || "";

  if (windowId != null && keepWindowId != null && windowId === keepWindowId) {
    return false;
  }
  if (
    windowId != null &&
    focusedWindowId != null &&
    windowId === focusedWindowId
  ) {
    return false;
  }

  const list = tabs || [];
  if (!list.length) {
    return true;
  }

  const hasLabel = Boolean(
    labelPath && list.some((t) => (t?.url || "").startsWith(labelPath))
  );
  // New-Tab-only / blank windows are user windows — leave them alone.
  if (!hasLabel) {
    return false;
  }

  return list.every((t) => isDisposableTab(t, labelPath));
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { isDisposableTab, shouldCloseWindow };
}
