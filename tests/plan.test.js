/**
 * Pure family-window merge planner.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

// common exports familySortKey / compareFamilyWindowsByTicket used by plan.js
require("./helpers/common.js");
const { planFamilyWindows, pickPrimaryWindow } = require("../lib/plan.js");

describe("pickPrimaryWindow", () => {
  it("picks most tabs; ties go to lowest windowId", () => {
    const primary = pickPrimaryWindow([
      { windowId: 5, tabCount: 2 },
      { windowId: 3, tabCount: 4 },
      { windowId: 1, tabCount: 4 },
    ]);
    assert.equal(primary.windowId, 1);
  });
});

describe("planFamilyWindows", () => {
  it("merges two windows for the same family into one primary", () => {
    const plans = planFamilyWindows(
      [
        {
          id: 10,
          tabs: [
            { id: 101, routingKey: "ACME-10001" },
            { id: 102, routingKey: "ACME-10001" },
          ],
        },
        {
          id: 20,
          tabs: [{ id: 201, routingKey: "ACME-10001" }],
        },
      ],
      { "ACME-10001": "ACME-10001" }
    );
    assert.equal(plans.length, 1);
    assert.equal(plans[0].rootKey, "ACME-10001");
    assert.equal(plans[0].primaryWindowId, 10);
    assert.deepEqual(plans[0].mergeFromWindowIds, [20]);
    assert.equal(plans[0].tabIds.length, 3);
  });

  it("merges stray ACME 10320 window into the 10320 family via keyToRoot", () => {
    const plans = planFamilyWindows(
      [
        {
          id: 1,
          tabs: [{ id: 11, routingKey: "ACME-10320" }],
        },
        {
          id: 2,
          tabs: [{ id: 22, routingKey: "ACME-10320" }],
        },
      ],
      {
        "ACME-10320": "ACME-10320",
      }
    );
    assert.equal(plans.length, 1);
    assert.equal(plans[0].primaryWindowId, 1);
    assert.deepEqual(plans[0].mergeFromWindowIds, [2]);
  });

  it("leaves personal windows alone (no routingKey)", () => {
    const plans = planFamilyWindows(
      [
        {
          id: 1,
          tabs: [
            { id: 11, routingKey: "ACME-9001" },
            { id: 12, routingKey: null },
          ],
        },
        {
          id: 2,
          tabs: [
            { id: 21, routingKey: null },
            { id: 22, routingKey: null },
          ],
        },
        {
          id: 3,
          tabs: [{ id: 31, routingKey: null }],
        },
      ],
      { "ACME-9001": "ACME-9001" }
    );
    assert.equal(plans.length, 1);
    assert.equal(plans[0].rootKey, "ACME-9001");
    assert.equal(plans[0].primaryWindowId, 1);
    assert.deepEqual(plans[0].mergeFromWindowIds, []);
  });

  it("ignores windows that only look like Google 22 mk (no routingKey)", () => {
    const plans = planFamilyWindows(
      [
        {
          id: 9,
          tabs: [{ id: 91, routingKey: null }],
        },
      ],
      {}
    );
    assert.deepEqual(plans, []);
  });

  it("collapses digit-only and ACME-NNNN via familySortKey", () => {
    const plans = planFamilyWindows(
      [
        {
          id: 1,
          tabs: [{ id: 11, routingKey: "10001" }],
        },
        {
          id: 2,
          tabs: [{ id: 22, routingKey: "ACME-10001" }],
        },
      ],
      {
        10001: "ACME-10001",
        "ACME-10001": "ACME-10001",
      }
    );
    assert.equal(plans.length, 1);
    assert.equal(plans[0].rootKey, "ACME-10001");
    assert.ok(plans[0].mergeFromWindowIds.length === 1);
  });
});

describe("minimized duplicate windows (Dock showed same title twice, one with diamond)", () => {
  it("merges a minimized twin into the visible window", () => {
    const plans = planFamilyWindows(
      [
        { id: 1, minimized: false, tabs: [{ id: 11, routingKey: "ACME-9001" }] },
        {
          id: 2,
          minimized: true,
          tabs: [
            { id: 21, routingKey: "ACME-9001" },
            { id: 22, routingKey: "ACME-9001" },
          ],
        },
      ],
      { "ACME-9001": "ACME-9001" }
    );
    assert.equal(plans.length, 1);
    // Visible wins even with fewer tabs — never resurrect the hidden window.
    assert.equal(plans[0].primaryWindowId, 1);
    assert.deepEqual(plans[0].mergeFromWindowIds, [2]);
    assert.equal(plans[0].tabIds.length, 3);
  });

  it("pickPrimaryWindow prefers visible over minimized", () => {
    const p = pickPrimaryWindow([
      { windowId: 1, tabCount: 9, minimized: true },
      { windowId: 2, tabCount: 1, minimized: false },
    ]);
    assert.equal(p.windowId, 2);
  });

  it("still merges when every duplicate is minimized (lowest id, most tabs)", () => {
    const plans = planFamilyWindows(
      [
        { id: 5, minimized: true, tabs: [{ id: 51, routingKey: "ACME-9001" }] },
        { id: 3, minimized: true, tabs: [{ id: 31, routingKey: "ACME-9001" }] },
      ],
      { "ACME-9001": "ACME-9001" }
    );
    assert.equal(plans[0].primaryWindowId, 3);
    assert.deepEqual(plans[0].mergeFromWindowIds, [5]);
  });
});
