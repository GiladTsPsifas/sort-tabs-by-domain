/**
 * GitHub pull request pages: read the Jira key from the page this tab already
 * loaded (head branch, then body links) and hand it to the background, so
 * routing does not download the same PR a second time. Same parser as the
 * background fetch (common.js); if nothing is found, the background still
 * falls back to its own fetch.
 */
(async () => {
  try {
    await loadSettings(); // project keys and branch style
    const identity = githubPullIdentity(location.href);
    if (!identity) {
      return;
    }
    const key = jiraKeyFromGithubPullHtml(document.documentElement.outerHTML);
    if (!key) {
      return;
    }
    chrome.runtime
      .sendMessage({ type: "pr-jira-key", canonical: identity.canonical, key })
      .catch(() => {});
  } catch (_) {
    // never break the page
  }
})();
