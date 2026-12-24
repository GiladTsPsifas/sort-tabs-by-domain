/**
 * Promise-chain mutex + pending tab-id queue for bulk sort vs live routing.
 * Loaded by background via importScripts; also required by Node tests.
 */

/**
 * @returns {{
 *   runExclusive: (name: string, fn: () => Promise<any>) => Promise<any>,
 *   isBusy: () => boolean,
 *   queuePendingRouteTab: (tabId: number) => void,
 *   takePendingRouteTabs: () => number[],
 *   peekPendingRouteTabs: () => number[],
 * }}
 */
function createOpLock() {
  /** @type {Promise<void>} */
  let tail = Promise.resolve();
  let depth = 0;
  /** @type {Set<number>} */
  const pendingRouteTabIds = new Set();

  /**
   * @param {string} _name
   * @param {() => Promise<any>} fn
   */
  function runExclusive(_name, fn) {
    const run = tail.then(async () => {
      depth += 1;
      try {
        return await fn();
      } finally {
        depth -= 1;
      }
    });
    // Keep the chain alive even if a job rejects.
    tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  function isBusy() {
    return depth > 0;
  }

  /**
   * @param {number} tabId
   */
  function queuePendingRouteTab(tabId) {
    if (tabId != null) {
      pendingRouteTabIds.add(tabId);
    }
  }

  function takePendingRouteTabs() {
    const ids = [...pendingRouteTabIds];
    pendingRouteTabIds.clear();
    return ids;
  }

  function peekPendingRouteTabs() {
    return [...pendingRouteTabIds];
  }

  return {
    runExclusive,
    isBusy,
    queuePendingRouteTab,
    takePendingRouteTabs,
    peekPendingRouteTabs,
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { createOpLock };
}
