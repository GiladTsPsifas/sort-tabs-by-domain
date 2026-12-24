/**
 * Rewrite Jira browse titles for the Dock (number only with one configured
 * project, else the full key):
 * `[ACME-10445] [bug] - code base blah - Jira` → `10445 - [bug] - code base blah`
 * Uses the real ticket summary from the page — does not invent/inject issue type.
 * No polling: MutationObserver + popstate/hashchange only (lighter CPU).
 */
(async function shortenJiraTitle() {
  await loadSettings(); // common.js
  if (!isJiraHost(location.hostname)) {
    return; // some other site with /browse/ in its address
  }
  let scheduled = false;

  function apply() {
    try {
      // Family-window pin wins — keep Dock/window title stable.
      if (window.__tabSorterTitlePin) {
        if (document.title !== window.__tabSorterTitlePin) {
          document.title = window.__tabSorterTitlePin;
        }
        return;
      }
      const [key] = jiraIssueKeysFromUrl(location.href);
      if (!key) {
        return;
      }
      const name = ticketDisplayName(key);

      const bracket = document.title.match(
        /^\[([A-Z][A-Z0-9]+)-(\d+)\]\s*(.+?)(?:\s*-\s*Jira)?\s*$/i
      );
      let summary = "";
      if (bracket) {
        summary = bracket[3].trim();
      } else {
        const heading = document.querySelector(
          '[data-testid="issue.views.issue-base.foundation.summary.heading"], h1'
        );
        if (heading && heading.textContent) {
          summary = heading.textContent.replace(/\s+/g, " ").trim();
        }
      }

      if (!summary) {
        return;
      }

      // Strip key prefix if the heading still has it.
      summary = summary
        .replace(new RegExp(`^\\[?${escapeRegExp(key)}\\]?\\s*[-:]?\\s*`, "i"), "")
        .replace(new RegExp(`^${escapeRegExp(name)}\\s*-\\s*`), "")
        .trim();

      const next = `${name} - ${summary}`;
      if (document.title !== next) {
        document.title = next;
      }
    } catch (_) {
      // ignore
    }
  }

  function scheduleApply() {
    if (scheduled) {
      return;
    }
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      apply();
    }, 200);
  }

  apply();
  setTimeout(apply, 800);
  setTimeout(apply, 2000);

  const titleEl = document.querySelector("title");
  if (titleEl && typeof MutationObserver !== "undefined") {
    new MutationObserver(scheduleApply).observe(titleEl, {
      childList: true,
      characterData: true,
      subtree: true,
    });
  }

  window.addEventListener("popstate", scheduleApply);
  window.addEventListener("hashchange", scheduleApply);
  // Note: wrapping history.pushState in the content-script isolated world
  // never sees the page's own calls — the <title> MutationObserver covers SPA nav.
})().catch(() => {});
