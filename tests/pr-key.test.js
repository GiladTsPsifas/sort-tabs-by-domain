/**
 * GitHub PR HTML → Jira key (branch name / body browse link).
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  jiraKeyFromGithubPullHtml,
  jiraKeyForRouting,
  jiraKeysFromText,
} = require("./helpers/common.js");

describe("jiraKeyFromGithubPullHtml", () => {
  it("reads ACME-AI branch from headRefName JSON", () => {
    const html = `"headRefName":"ACME-AI-10101-add-login-check"`;
    assert.equal(jiraKeyFromGithubPullHtml(html), "ACME-10101");
  });

  it("reads branch from data-clipboard-text", () => {
    const html =
      '<clipboard-copy data-clipboard-text="ACME-AI-10101-fix-typo"></clipboard-copy>';
    assert.equal(jiraKeyFromGithubPullHtml(html), "ACME-10101");
  });

  it("reads branch from head-ref element", () => {
    const html =
      '<span class="commit-ref head-ref css-truncate-target">ACME-10320-add-chart</span>';
    assert.equal(jiraKeyFromGithubPullHtml(html), "ACME-10320");
  });

  it("falls back to atlassian browse link in the body", () => {
    const html =
      '<a href="https://acme.atlassian.net/browse/ACME-10101">ACME-10101</a>';
    assert.equal(jiraKeyFromGithubPullHtml(html), "ACME-10101");
  });

  it("prefers headRefName over a body browse link", () => {
    const html =
      `"headRefName":"ACME-AI-10101-branch"` +
      `<a href="https://acme.atlassian.net/browse/ACME-99999">x</a>`;
    assert.equal(jiraKeyFromGithubPullHtml(html), "ACME-10101");
  });

  it("returns null when no key is present", () => {
    assert.equal(jiraKeyFromGithubPullHtml(""), null);
    assert.equal(jiraKeyFromGithubPullHtml("<html>no ticket here</html>"), null);
  });
});

describe("jiraKeyForRouting still ignores PR files URL without title key", () => {
  it("returns null for PR 1061-style URL + conventional title", () => {
    const url =
      "https://github.com/acme/web-app/pull/1061/files";
    const title =
      "refactor(login): move token check to shared helper · Pull Request #1061 · acme/web-app";
    assert.equal(jiraKeyForRouting(url, title), null);
  });
});

describe("jira project allowlist (CVE / ISO false positives)", () => {
  it("drops CVE-2024 and ISO-8601 with default projects", () => {
    assert.deepEqual(jiraKeysFromText("fix: remediate CVE-2024-12345"), []);
    assert.deepEqual(jiraKeysFromText("uses ISO-8601 dates"), []);
  });

  it("still extracts ACME-10101", () => {
    assert.deepEqual(jiraKeysFromText("ACME-10101-add-login"), [
      "ACME-10101",
    ]);
    assert.deepEqual(
      jiraKeysFromText("ACME-AI-10101-branch"),
      ["ACME-10101"]
    );
  });

  it("respects an explicit projects list", () => {
    assert.deepEqual(
      jiraKeysFromText("CVE-2024-12345 and ACME-9999", {
        projects: ["CVE"],
      }),
      ["CVE-2024"]
    );
  });
});
