/**
 * Empty / label-only window cleanup predicates.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDisposableTab, shouldCloseWindow } = require("../lib/cleanup.js");

const LABEL = "chrome-extension://abc/label.html";

describe("isDisposableTab", () => {
  it("treats blank and new-tab as disposable", () => {
    assert.equal(isDisposableTab({ url: "" }, LABEL), true);
    assert.equal(isDisposableTab({ url: "about:blank" }, LABEL), true);
    assert.equal(isDisposableTab({ url: "chrome://newtab/" }, LABEL), true);
  });

  it("treats label tabs as disposable", () => {
    assert.equal(
      isDisposableTab({ url: `${LABEL}?key=10101&label=10101` }, LABEL),
      true
    );
  });

  it("never treats a still-loading tab as disposable", () => {
    assert.equal(
      isDisposableTab(
        { url: "", pendingUrl: "https://github.com/org/repo/pull/1" },
        LABEL
      ),
      false
    );
  });

  it("keeps real https tabs", () => {
    assert.equal(
      isDisposableTab({ url: "https://acme.atlassian.net/browse/ACME-1" }, LABEL),
      false
    );
  });
});

describe("shouldCloseWindow", () => {
  it("keeps New-Tab-only windows open", () => {
    assert.equal(
      shouldCloseWindow([{ url: "chrome://newtab/" }], {
        labelPath: LABEL,
        windowId: 1,
      }),
      false
    );
  });

  it("keeps a window with a pendingUrl tab open", () => {
    assert.equal(
      shouldCloseWindow(
        [
          { url: `${LABEL}?key=1`, pendingUrl: undefined },
          { url: "", pendingUrl: "https://example.com" },
        ],
        { labelPath: LABEL, windowId: 2 }
      ),
      false
    );
  });

  it("closes a label-only emptied family window", () => {
    assert.equal(
      shouldCloseWindow([{ url: `${LABEL}?key=10101&label=10101 - x` }], {
        labelPath: LABEL,
        windowId: 3,
      }),
      true
    );
  });

  it("never closes the focused or keep window", () => {
    const tabs = [{ url: `${LABEL}?key=1` }];
    assert.equal(
      shouldCloseWindow(tabs, {
        labelPath: LABEL,
        windowId: 9,
        focusedWindowId: 9,
      }),
      false
    );
    assert.equal(
      shouldCloseWindow(tabs, {
        labelPath: LABEL,
        windowId: 9,
        keepWindowId: 9,
      }),
      false
    );
  });

  it("closes an empty window (no tabs)", () => {
    assert.equal(
      shouldCloseWindow([], { labelPath: LABEL, windowId: 4 }),
      true
    );
  });
});
