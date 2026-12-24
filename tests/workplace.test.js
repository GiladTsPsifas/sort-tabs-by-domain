/**
 * The extension must work for any workplace: the values come from
 * config.local.json or the options page, never from the code.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { loadWorker, ROOT, ORIGIN, LABEL_PATH, ACME } = require("./helpers/worker.js");

const plain = (v) => JSON.parse(JSON.stringify(v));
const sortAll = async (w) => {
  w.chrome.contextMenus.onClicked.fire({ menuItemId: "sort-all-tabs" });
  await w.advance(20_000);
};
const labels = (w) => w.allTabs.filter((t) => t.url.startsWith(LABEL_PATH)).map((t) => new URL(t.url).searchParams);

describe("nothing set up yet", () => {
  it("Jira links are tickets; a key in some title is not", () => {
    const { ctx } = loadWorker({ config: null });
    assert.equal(ctx.jiraKeyForRouting("https://any-company.atlassian.net/browse/WEB-7", ""), "WEB-7");
    assert.equal(ctx.jiraKeyForRouting("https://github.com/x/y/pull/1", "Fix CVE-2024 and WEB-7"), null);
  });

  it("Sort works, and learns the Jira address from an open Jira tab", async () => {
    const site = "https://any-company.atlassian.net";
    const w = loadWorker({
      config: null, virtualTime: true, issues: { "WEB-7": { parent: "WEB-1" }, "WEB-1": { epic: true } },
      windows: [{ id: 1, focused: true }],
      tabs: [
        { id: 11, windowId: 1, index: 0, url: "https://news.example/", active: true },
        { id: 12, windowId: 1, index: 1, url: `${site}/browse/WEB-7` },
      ],
    });
    await sortAll(w);
    assert.ok(w.calls.fetch.some((u) => u.startsWith(`${site}/rest/api/3/issue/WEB-7`)));
    assert.deepEqual(labels(w).map((p) => p.get("key")), ["WEB-1"]);
    assert.equal(labels(w)[0].get("label"), "WEB-1 - summary");
    assert.equal(w.find(11).windowId, 1);
  });

  it("without any Jira address, nothing is requested from a made-up one", async () => {
    const w = loadWorker({
      config: null, virtualTime: true, windows: [{ id: 1, focused: true }],
      tabs: [{ id: 11, windowId: 1, index: 0, url: "https://github.com/x/y/pull/1", title: "Fix WEB-7", active: true }],
    });
    await sortAll(w);
    assert.ok(!w.calls.fetch.some((u) => u.includes("/rest/")), String(w.calls.fetch));
  });

  it("a first install opens the options page, an update or a configured install does not", async () => {
    for (const [config, reason, opened] of [[null, "install", 1], [null, "update", 0], [ACME, "install", 0]]) {
      const w = loadWorker({ config, virtualTime: true });
      w.chrome.runtime.onInstalled.fire({ reason });
      await w.advance(10);
      assert.equal(w.calls.optionsOpened, opened, `${reason}, ${config ? "configured" : "not configured"}`);
    }
  });
});

describe("several projects that share ticket numbers", () => {
  it("WEB-123 and OPS-123 get their own windows, names and groups", async () => {
    const w = loadWorker({
      config: { ...ACME, jiraProjectKeys: ["WEB", "OPS"], ticketMinDigits: 1 }, virtualTime: true,
      issues: { "WEB-123": {}, "OPS-123": {} },
      windows: [{ id: 1, focused: true }],
      tabs: [
        { id: 11, windowId: 1, index: 0, url: "https://news.example/", active: true },
        { id: 12, windowId: 1, index: 1, url: `${ORIGIN}/browse/WEB-123` },
        { id: 13, windowId: 1, index: 2, url: `${ORIGIN}/browse/OPS-123` },
      ],
    });
    await sortAll(w);
    assert.notEqual(w.find(12).windowId, w.find(13).windowId);
    assert.deepEqual(labels(w).map((p) => p.get("key")).sort(), ["OPS-123", "WEB-123"]);
    assert.deepEqual([...w.groups.values()].map((g) => g.title).sort(), ["OPS-123", "WEB-123"]);
  });

  it("a label from an older version (number only) is understood when there is one project", () => {
    const one = loadWorker().ctx;
    assert.equal(one.ticketKeyFromLabelUrl(`${LABEL_PATH}?key=2001&label=2001`), "ACME-2001");
    assert.equal(one.ticketDisplayName("ACME-2001"), "2001");
    const two = loadWorker({ config: { ...ACME, jiraProjectKeys: ["WEB", "OPS"] } }).ctx;
    assert.equal(two.ticketDisplayName("OPS-2001"), "OPS-2001");
  });
});

describe("a self-hosted Jira", () => {
  const site = "https://jira.corp.example/tools";
  const config = { jiraSiteUrl: `${site}/`, jiraProjectKeys: ["WEB"] };

  it("its links are tickets and its older API is used", async () => {
    const w = loadWorker({ config, issues: { "WEB-7": { parent: "WEB-1" }, "WEB-1": { epic: true } } });
    assert.equal(w.ctx.jiraKeyForRouting(`${site}/browse/WEB-7`, ""), "WEB-7");
    assert.equal(w.ctx.jiraKeyForRouting("https://other.corp.example/browse/WEB-7", ""), null);
    assert.equal(w.ctx.jiraOriginFromUrl(`${site}/browse/WEB-7`), site);
    assert.equal(await w.ctx.resolveFamilyRoot(site, "WEB-7"), "WEB-1");
    assert.ok(w.calls.fetch.includes(`${site}/rest/api/2/issue/WEB-7?fields=parent,issuelinks,summary,issuetype`));
  });
});

describe("where settings come from", () => {
  it("the options page wins over the file, the file over the defaults", async () => {
    const w = loadWorker({ virtualTime: true });
    const first = await w.ctx.loadSettings();
    assert.deepEqual(plain(first.jiraProjectKeys), ["ACME"]);
    await w.ctx.saveSettings({ ...first, jiraProjectKeys: "web, ops", stripWww: true });
    assert.deepEqual(plain(w.store.sync.settings), { stripWww: true, jiraProjectKeys: ["WEB", "OPS"] }, "only changes are stored");
    const next = await w.ctx.loadSettings();
    assert.deepEqual(plain(next.jiraProjectKeys), ["WEB", "OPS"]);
    assert.equal(next.jiraSiteUrl, ORIGIN, "still from the file");
  });

  it("other entries in the file are not copied into the browser", async () => {
    const w = loadWorker({ virtualTime: true, config: { ...ACME, privateWords: ["secret"] } });
    await w.ctx.loadSettings();
    assert.equal(w.store.local.workplace_config.privateWords, undefined);
    assert.equal(w.store.local.workplace_config.jiraSiteUrl, ORIGIN);
  });

  it("odd values are cleaned up instead of breaking anything", () => {
    const { ctx } = loadWorker();
    const s = ctx.mergeSettings({ jiraSiteUrl: "acme.atlassian.net/jira/boards", jiraProjectKeys: "web,, a.b ,WEB", ticketMinDigits: "x", branchInfixes: null, nonsense: 1 });
    assert.equal(s.jiraSiteUrl, ORIGIN);
    assert.deepEqual(plain(s.jiraProjectKeys), ["WEB"]);
    assert.equal(s.ticketMinDigits, 1);
    assert.equal(s.nonsense, undefined);
    assert.equal(ctx.mergeSettings({ jiraSiteUrl: "not a url at all" }).jiraSiteUrl, "");
  });

  it("the branch infix only counts when configured", () => {
    assert.deepEqual(plain(loadWorker().ctx.jiraKeysFromText("ACME-AI-2001-fix")), ["ACME-2001"]);
    assert.deepEqual(plain(loadWorker({ config: { ...ACME, branchInfixes: [] } }).ctx.jiraKeysFromText("ACME-AI-2001-fix")), []);
  });

  it("config.example.json is valid and names only real settings", () => {
    const example = JSON.parse(fs.readFileSync(path.join(ROOT, "config.example.json"), "utf8"));
    const { DEFAULT_SETTINGS } = require("../common.js");
    for (const name of Object.keys(example)) assert.ok(name in DEFAULT_SETTINGS, name);
  });
});

describe("no workplace details in the repo", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  it("web pages cannot read the config file", () => {
    assert.ok(!JSON.stringify(manifest.web_accessible_resources || []).includes("config"));
  });

  const file = path.join(ROOT, "config.local.json");
  const skip = fs.existsSync(file) ? false : "no config.local.json here, so nothing to compare with";
  it("nothing from config.local.json appears in files git would publish", { skip }, () => {
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" })
      .split("\n").filter((f) => f && fs.existsSync(path.join(ROOT, f)) && !/\.(png|jpg|ico)$/.test(f));
    assert.ok(!files.includes("config.local.json"), "config.local.json must stay ignored by git");
    const words = [...(config.privateWords || [])];
    if (config.jiraSiteUrl) words.push(new URL(config.jiraSiteUrl).hostname);
    const found = [];
    for (const f of files) {
      if (f === "LICENSE") continue; // the copyright holder
      const text = fs.readFileSync(path.join(ROOT, f), "utf8").replace(/github\.com\/\w+\/sort-tabs-by-domain/g, "");
      for (const word of words) if (text.toLowerCase().includes(word.toLowerCase())) found.push(`${f}: ${word}`);
      for (const key of config.jiraProjectKeys || []) if (new RegExp(`\\b${key}[- ]\\d`).test(text)) found.push(`${f}: ${key} ticket`);
    }
    assert.deepEqual(found, []);
  });
});
