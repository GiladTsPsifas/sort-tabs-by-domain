/**
 * Sticky user-tab focus + self-change window.
 * Extension moves/closes activate a neighbour tab in Chrome; without a
 * self-change guard, onActivated overwrites stickyUserTabId and focus jumps.
 *
 * Loaded by background via importScripts; also required by Node tests.
 */

/**
 * @returns {{
 *   setStickyUserTab: (tabId: number | null | undefined) => void,
 *   getStickyUserTabId: () => number | null,
 *   markSelfChange: (ms?: number) => void,
 *   isSelfChangeActive: (now?: number) => boolean,
 *   shouldAcceptUserActivation: (opts?: { now?: number }) => boolean,
 *   _resetForTests: () => void,
 *   _setNowForTests: (fn: () => number) => void,
 * }}
 */
function createFocusState() {
  /** @type {number | null} */
  let stickyUserTabId = null;
  let selfChangeUntil = 0;
  /** @type {() => number} */
  let nowFn = () => Date.now();

  /**
   * @param {number | null | undefined} tabId
   */
  function setStickyUserTab(tabId) {
    if (tabId == null) {
      return;
    }
    stickyUserTabId = tabId;
  }

  function getStickyUserTabId() {
    return stickyUserTabId;
  }

  function clearStickyUserTab() {
    stickyUserTabId = null;
  }

  /**
   * Ignore onActivated sticky updates until this time (ms since epoch).
   * @param {number} [ms]
   */
  function markSelfChange(ms = 1500) {
    const until = nowFn() + ms;
    if (until > selfChangeUntil) {
      selfChangeUntil = until;
    }
  }

  /**
   * @param {number} [now]
   * @returns {boolean}
   */
  function isSelfChangeActive(now) {
    return (now ?? nowFn()) < selfChangeUntil;
  }

  /**
   * True when onActivated should treat this as a real user click.
   * @param {{ now?: number }} [opts]
   * @returns {boolean}
   */
  function shouldAcceptUserActivation(opts) {
    return !isSelfChangeActive(opts?.now);
  }

  function _resetForTests() {
    stickyUserTabId = null;
    selfChangeUntil = 0;
    nowFn = () => Date.now();
  }

  /**
   * @param {() => number} fn
   */
  function _setNowForTests(fn) {
    nowFn = fn;
  }

  return {
    setStickyUserTab,
    getStickyUserTabId,
    clearStickyUserTab,
    markSelfChange,
    isSelfChangeActive,
    shouldAcceptUserActivation,
    _resetForTests,
    _setNowForTests,
  };
}

/** Shared singleton for the service worker (and Node tests that want one). */
const focusState = createFocusState();

if (typeof module !== "undefined" && module.exports) {
  module.exports = { createFocusState, focusState };
}
