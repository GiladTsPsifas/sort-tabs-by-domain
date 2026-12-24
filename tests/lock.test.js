/**
 * Op lock: exclusive jobs + pending route queue during sort.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createOpLock } = require("../lib/lock.js");

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

describe("createOpLock / runExclusive", () => {
  it("runs jobs one at a time", async () => {
    const lock = createOpLock();
    /** @type {string[]} */
    const order = [];

    const a = lock.runExclusive("a", async () => {
      order.push("a-start");
      await delay(40);
      order.push("a-end");
      return "A";
    });
    const b = lock.runExclusive("b", async () => {
      order.push("b-start");
      await delay(10);
      order.push("b-end");
      return "B";
    });

    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra, "A");
    assert.equal(rb, "B");
    assert.deepEqual(order, ["a-start", "a-end", "b-start", "b-end"]);
  });

  it("isBusy while a job holds the lock", async () => {
    const lock = createOpLock();
    let sawBusy = false;
    const job = lock.runExclusive("job", async () => {
      await delay(30);
      return 1;
    });
    await delay(5);
    sawBusy = lock.isBusy();
    await job;
    assert.equal(sawBusy, true);
    assert.equal(lock.isBusy(), false);
  });

  it("queues live route tab ids during sort and flushes after", async () => {
    const lock = createOpLock();
    /** @type {number[]} */
    const routed = [];

    const sort = lock.runExclusive("sort", async () => {
      // Live routes arrive mid-sort → queue, do not run.
      if (lock.isBusy()) {
        lock.queuePendingRouteTab(42);
        lock.queuePendingRouteTab(43);
      }
      await delay(20);
    });

    await delay(5);
    assert.equal(lock.isBusy(), true);
    assert.deepEqual(lock.peekPendingRouteTabs().sort(), [42, 43]);

    await sort;
    assert.equal(lock.isBusy(), false);

    const pending = lock.takePendingRouteTabs();
    for (const id of pending) {
      await lock.runExclusive("route", async () => {
        routed.push(id);
      });
    }
    assert.deepEqual(routed.sort((a, b) => a - b), [42, 43]);
    assert.deepEqual(lock.takePendingRouteTabs(), []);
  });

  it("keeps the chain alive after a rejected job", async () => {
    const lock = createOpLock();
    await assert.rejects(
      () =>
        lock.runExclusive("boom", async () => {
          throw new Error("fail");
        }),
      /fail/
    );
    const ok = await lock.runExclusive("ok", async () => "yes");
    assert.equal(ok, "yes");
  });
});
