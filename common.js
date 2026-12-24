/**
 * Shared settings + URL normalization for dedupe.
 * Loaded by background (importScripts) and options page (<script>).
 */

/** @type {const} */
const SETTINGS_STORAGE_KEY = "settings";

/**
 * Your workplace's values (Jira address, project keys, …). Not in the repo:
 * copy config.example.json to config.local.json (ignored by git), or fill them
 * in on the options page.
 */
const WORKPLACE_CONFIG_FILE = "config.local.json";
/** Copy of that file for content scripts, which cannot read it themselves. */
const WORKPLACE_CONFIG_STORAGE_KEY = "workplace_config";

/** Built-in tracking / analytics query keys (lowercase). */
const TRACKING_PARAM_KEYS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_id",
  "utm_cid",
  "utm_reader",
  "utm_name",
  "utm_social",
  "utm_social-type",
  "fbclid",
  "gclid",
  "gclsrc",
  "dclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "igshid",
  "twclid",
  "_ga",
  "_gl",
  "yclid",
  "ymclid",
  "vero_conv",
  "vero_id",
  "wickedid",
  "hsa_cam",
  "hsa_grp",
  "hsa_mt",
  "hsa_src",
  "hsa_ad",
  "hsa_acc",
  "hsa_net",
  "hsa_kw",
  "hsa_tgt",
  "hsa_ver",
  "mkt_tok",
  "oly_anon_id",
  "oly_enc_id",
  "rb_clickid",
  "s_kwcid",
  "ref",
  "ref_src",
  "ref_url",
  "spm",
  "scm",
  "from",
  "source",
  "si", // YouTube share
];

/**
 * Default dedupe rules. Safe stack enabled; aggressive options off.
 * @typedef {object} DedupeSettings
 * @property {boolean} stripTrailingSlash
 * @property {boolean} ignoreHash
 * @property {boolean} stripTrackingParams
 * @property {boolean} ignoreAllQuery
 * @property {boolean} ignoreHttpHttps
 * @property {boolean} stripWww
 * @property {boolean} sortQueryParams
 * @property {boolean} lowercaseHost
 * @property {boolean} samePullRequest
 * @property {boolean} sameJiraBoard
 * @property {boolean} sameJiraIssue
 * @property {boolean} closeClosedJira
 * @property {boolean} autoRouteByTicket
 * @property {string} jiraSiteUrl      e.g. "https://your-company.atlassian.net"; "" = learn from open Jira tabs
 * @property {string[]} jiraProjectKeys  e.g. ["WEB", "OPS"]; empty = only Jira links count as tickets
 * @property {number} ticketMinDigits    shortest ticket number, to skip false matches
 * @property {string[]} branchInfixes    ["AI"]: branch WEB-AI-123-… means ticket WEB-123
 * @property {string[]} ticketSites      sites (besides Jira) whose tabs may name a ticket
 */
const DEFAULT_SETTINGS = {
  stripTrailingSlash: true,
  ignoreHash: true,
  stripTrackingParams: true,
  ignoreAllQuery: false,
  ignoreHttpHttps: true,
  stripWww: false,
  sortQueryParams: true,
  lowercaseHost: true,
  samePullRequest: true,
  sameJiraBoard: true,
  sameJiraIssue: true,
  closeClosedJira: true,
  autoRouteByTicket: true,
  jiraSiteUrl: "",
  jiraProjectKeys: [],
  ticketMinDigits: 1,
  branchInfixes: [],
  ticketSites: [
    "github.com",
    "gitlab.com",
    "slack.com",
    "slack-edge.com",
    "console.aws.amazon.com",
    "amazonaws.com",
  ],
};

/**
 * Settings the plain (non-async) helpers below read. Set by loadSettings();
 * every flow loads the settings before it looks at tabs.
 * @type {DedupeSettings}
 */
let activeSettings = DEFAULT_SETTINGS;

/** @param {Partial<DedupeSettings> | null | undefined} settings */
function applySettings(settings) {
  activeSettings = mergeSettings(settings);
}

/** @param {string} text */
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True when `hostname` is `domain` itself or a subdomain of it.
 * `acme.atlassian.net` → true; `evilatlassian.net` → false.
 * @param {string} hostname
 * @param {string} domain
 * @returns {boolean}
 */
function hostMatchesDomain(hostname, domain) {
  const h = String(hostname || "").toLowerCase();
  const d = String(domain || "").toLowerCase();
  return Boolean(d) && (h === d || h.endsWith(`.${d}`));
}

/** Jira's address when no Jira tab says otherwise ("" = not configured). */
function defaultJiraOrigin() {
  return activeSettings.jiraSiteUrl;
}

/**
 * Atlassian cloud, or the configured (possibly self-hosted) Jira.
 * @param {string} hostname
 * @returns {boolean}
 */
function isJiraHost(hostname) {
  if (hostMatchesDomain(hostname, "atlassian.net")) {
    return true;
  }
  try {
    return (
      Boolean(activeSettings.jiraSiteUrl) &&
      new URL(activeSettings.jiraSiteUrl).hostname === String(hostname || "").toLowerCase()
    );
  } catch (_) {
    return false;
  }
}

/** The one configured project, or null when there are none or several. */
function onlyProject() {
  const list = activeSettings.jiraProjectKeys;
  return list.length === 1 ? list[0] : null;
}

/**
 * Full ticket key. With one configured project a bare number means that
 * project (labels of older versions held only the number).
 * @param {string} key
 * @returns {string}
 */
function normalizeTicketKey(key) {
  const k = String(key || "").trim().toUpperCase();
  const project = onlyProject();
  return project && /^\d+$/.test(k) ? `${project}-${k}` : k;
}

/**
 * Short name for window titles and group chips: just the number when only one
 * project is configured, else the full key (two projects can share a number).
 * @param {string} key
 * @returns {string}
 */
function ticketDisplayName(key) {
  const k = normalizeTicketKey(key);
  const project = onlyProject();
  return project && k.startsWith(`${project}-`) ? k.slice(project.length + 1) : k;
}

/**
 * @param {string} key
 * @returns {number}
 */
function ticketNumber(key) {
  const m = String(key || "").match(/(\d+)\s*$/);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

/**
 * Dock / window title: `10445 - <Jira summary>` (see ticketDisplayName).
 * Summary is the ticket name as written in Jira (may already include tags
 * like `[bug]`); we do not inject issuetype.
 * @param {{ key: string, summary?: string | null }} info
 * @returns {string}
 */
function formatTicketWindowTitle(info) {
  const num = ticketDisplayName(info.key);
  let summary = (info.summary || "").replace(/\s+/g, " ").trim();
  // Drop accidental project / key prefix if API or page title echoed it.
  const full = escapeRegExp(normalizeTicketKey(info.key));
  summary = summary.replace(new RegExp(`^\\[?${full}\\]?\\s*[-:]?\\s*`, "i"), "");
  let title = summary ? `${num} - ${summary}` : num;
  if (title.length > 110) {
    title = `${title.slice(0, 107)}…`;
  }
  return title;
}

/** Titles Atlassian shows when logged out / errored — never use as a ticket name. */
const NON_TICKET_TITLE_RE =
  /^(atlassian cloud|atlassian|log in|login|sign in|jira|page not found|error|there was a problem|access denied|new tab)\b/i;

/**
 * @param {string | null | undefined} summary
 * @returns {boolean}
 */
function isUsableTicketSummary(summary) {
  const s = String(summary || "").replace(/\s+/g, " ").trim();
  return s.length >= 3 && !NON_TICKET_TITLE_RE.test(s);
}

/**
 * Ticket name from a tab title, without Jira API (works when logged out):
 * `[ACME-10001] summary - Jira` or our rewritten `10001 - summary`.
 * GitHub PR titles (`ACME 10001 … · org/repo`) are NOT ticket names.
 * @param {string} title
 * @param {string} key
 * @returns {string | null}
 */
function summaryFromTabTitle(title, key) {
  const full = normalizeTicketKey(key);
  const t = String(title || "").replace(/\s+/g, " ").trim();
  if (!full || !t || t.includes(" · ")) {
    return null;
  }
  // `[KEY] summary` (separator optional) or our own `N - summary` (separator required).
  const re = new RegExp(
    `^(?:\\[${escapeRegExp(full)}\\]\\s*[-:–]?|${escapeRegExp(ticketDisplayName(full))}\\s*[-:–])\\s*(.+?)(?:\\s*-\\s*Jira)?$`,
    "i"
  );
  const m = t.match(re);
  const summary = m ? m[1].trim() : "";
  return isUsableTicketSummary(summary) ? summary : null;
}

/**
 * Summary stored in our label tab URL (`?key=10001&label=10001 - summary`).
 * @param {string} url
 * @param {string} key
 * @returns {string | null}
 */
function summaryFromLabelUrl(url, key) {
  try {
    const label = new URL(url).searchParams.get("label") || "";
    const name = escapeRegExp(ticketDisplayName(key));
    const m = label.match(new RegExp(`^${name}\\s*-\\s*(.+)$`, "i"));
    const summary = m ? m[1].trim() : "";
    return isUsableTicketSummary(summary) ? summary : null;
  } catch (_) {
    return null;
  }
}

/**
 * Ticket named by one of our label tabs, or null.
 * @param {string} url
 * @returns {string | null}
 */
function ticketKeyFromLabelUrl(url) {
  try {
    return normalizeTicketKey(new URL(url).searchParams.get("key") || "") || null;
  } catch (_) {
    return null;
  }
}

/**
 * First usable summary from ordered candidates (fresh Jira → cache → label → tabs).
 * @param {(string | null | undefined)[]} candidates
 * @returns {string | null}
 */
function pickBestSummary(candidates) {
  for (const c of candidates) {
    if (isUsableTicketSummary(c)) {
      return String(c).replace(/\s+/g, " ").trim();
    }
  }
  return null;
}

/**
 * Identity of a family for grouping: the full key.
 * @param {string} key
 * @returns {string}
 */
function familySortKey(key) {
  return normalizeTicketKey(key);
}

/**
 * Sort family windows by project, then ticket number (Dock / z-order helper).
 * @param {{ key: string }} a
 * @param {{ key: string }} b
 * @returns {number}
 */
function compareFamilyWindowsByTicket(a, b) {
  const ka = normalizeTicketKey(a?.key);
  const kb = normalizeTicketKey(b?.key);
  return (
    ka.replace(/-?\d+$/, "").localeCompare(kb.replace(/-?\d+$/, "")) ||
    ticketNumber(ka) - ticketNumber(kb) ||
    ka.localeCompare(kb)
  );
}

/**
 * Whether to inject a Dock/window title pin right now.
 *
 * CRITICAL: bulk sort sets suppressLiveWork / workingDepth > 0. Live pin must
 * stay off then (avoids Chrome hang), but intentional pins from
 * pinFamilyWindowTitle / arrange MUST pass force:true or Dock keeps raw
 * GitHub titles like "ACME 10320 …" and sorts them under P.
 *
 * @param {{ force?: boolean, suppressLiveWork?: boolean, workingDepth?: number }} state
 * @returns {boolean}
 */
function shouldPinWindowTitle(state) {
  if (state && state.force) {
    return true;
  }
  if (state && (state.suppressLiveWork || (state.workingDepth || 0) > 0)) {
    return false;
  }
  return true;
}

/**
 * True when a Dock title looks like our family pin (`10445 - …`), not a raw
 * GitHub/Jira chrome title (`ACME 10320 …` / `[ACME-10320] …`).
 * @param {string} title
 * @returns {boolean}
 */
function isFamilyDockTitle(title) {
  const num = `\\d{${activeSettings.ticketMinDigits},}`;
  const name = onlyProject() ? num : `[A-Z][A-Z0-9]+-${num}`;
  return new RegExp(`^${name}\\s*-`).test(String(title || "").trim());
}

/**
 * True when a tab group's title is one we give: a ticket number or key.
 * @param {string} title
 * @returns {boolean}
 */
function isTicketGroupTitle(title) {
  return /^(?:[A-Z][A-Z0-9]+-)?\d+$/.test(String(title || "").trim());
}

/** Jira board UI-only query keys (keep filters like assignee). */
const JIRA_BOARD_UI_PARAM_KEYS = [
  "selectedissue",
  "selectedissueindex",
  "atlorigin",
];

/**
 * Collapse PR/MR view subpaths so one ticket/PR = one tab for dedupe.
 * GitHub: /owner/repo/pull/121/changes → /owner/repo/pull/121
 * GitLab: /group/proj/-/merge_requests/45/diffs → …/merge_requests/45
 *
 * @param {string} pathname
 * @returns {string}
 */
function collapsePullRequestPath(pathname) {
  if (!pathname) {
    return pathname;
  }
  // github.com / ghe: /{owner}/{repo}/pull/{n}[/…]
  let m = pathname.match(/^(\/[^/]+\/[^/]+\/pull\/\d+)(?:\/.*)?$/i);
  if (m) {
    return m[1];
  }
  // gitlab: /…/-/merge_requests/{n}[/…]
  m = pathname.match(/^(.+\/-\/merge_requests\/\d+)(?:\/.*)?$/i);
  if (m) {
    return m[1];
  }
  return pathname;
}

/**
 * Jira Software board: /jira/software/.../boards/60
 *
 * @param {string} pathname
 * @returns {boolean}
 */
function isJiraBoardPath(pathname) {
  return /\/boards\/\d+\/?$/i.test(pathname || "");
}

/**
 * Jira issue browse page: /browse/ACME-10305
 * (query like issueKey / subProduct is UI chrome — ticket key is the identity.)
 *
 * @param {string} pathname
 * @returns {boolean}
 */
function isJiraBrowseIssuePath(pathname) {
  return /^\/browse\/[A-Z][A-Z0-9]+-\d+\/?$/i.test(pathname || "");
}

/**
 * Drop board chrome params so board + selectedIssue ≡ same board.
 *
 * @param {URL} u
 */
function stripJiraBoardUiParams(u) {
  if (!u.search) {
    return;
  }
  const params = new URLSearchParams(u.search);
  const drop = new Set(JIRA_BOARD_UI_PARAM_KEYS);
  for (const key of [...params.keys()]) {
    if (drop.has(key.toLowerCase())) {
      params.delete(key);
    }
  }
  u.search = params.toString() ? `?${params.toString()}` : "";
}

/**
 * List from storage, a config file or comma-separated options text.
 * @param {unknown} value
 * @returns {string[]}
 */
function toList(value) {
  const list = Array.isArray(value) ? value : String(value ?? "").split(/[,\s]+/);
  return [...new Set(list.map((v) => String(v ?? "").trim()).filter(Boolean))];
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function normalizeJiraProjectKeys(value) {
  return [
    ...new Set(toList(value).map((v) => v.toUpperCase()).filter((v) => /^[A-Z][A-Z0-9]+$/.test(v))),
  ];
}

/**
 * "your-company.atlassian.net/jira/…" → "https://your-company.atlassian.net".
 * A self-hosted Jira may live under a path, which is kept.
 * @param {unknown} value
 * @returns {string} "" when empty or not an address
 */
function normalizeJiraSiteUrl(value) {
  const text = String(value ?? "").trim();
  if (!text) {
    return "";
  }
  try {
    const u = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    if (hostMatchesDomain(u.hostname, "atlassian.net")) {
      return u.origin;
    }
    return u.origin + u.pathname.replace(/\/(?:browse|secure|projects|issues)(?:\/.*)?$/, "").replace(/\/+$/, "");
  } catch (_) {
    return "";
  }
}

/**
 * Defaults + `stored`, every value cleaned up; unknown names are dropped.
 * @param {Partial<DedupeSettings> | null | undefined} stored
 * @returns {DedupeSettings}
 */
function mergeSettings(stored) {
  const merged = { ...DEFAULT_SETTINGS };
  for (const name of Object.keys(DEFAULT_SETTINGS)) {
    if (stored && typeof stored === "object" && stored[name] != null) {
      merged[name] = stored[name];
    }
  }
  merged.jiraSiteUrl = normalizeJiraSiteUrl(merged.jiraSiteUrl);
  merged.jiraProjectKeys = normalizeJiraProjectKeys(merged.jiraProjectKeys);
  merged.branchInfixes = normalizeJiraProjectKeys(merged.branchInfixes);
  merged.ticketSites = toList(merged.ticketSites).map((v) => v.toLowerCase());
  merged.ticketMinDigits = Math.min(9, Math.max(1, Math.floor(Number(merged.ticketMinDigits)) || 1));
  return merged;
}

/** @type {DedupeSettings | null} in-memory copy; cleared when settings change */
let settingsMemo = null;
/** @type {Promise<Partial<DedupeSettings>> | null} */
let workplaceConfigPromise = null;
if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (
      (areaName === "sync" && changes[SETTINGS_STORAGE_KEY]) ||
      (areaName === "local" && changes[WORKPLACE_CONFIG_STORAGE_KEY])
    ) {
      settingsMemo = null;
    }
  });
}

/**
 * Values from config.local.json ({} when there is none). Extension pages and
 * the background read the file and leave a copy in storage; content scripts
 * read that copy, so the file is never readable by web pages.
 * @returns {Promise<Partial<DedupeSettings>>}
 */
async function loadWorkplaceConfig() {
  const inExtension =
    typeof location !== "undefined" && location.protocol === "chrome-extension:";
  if (!inExtension) {
    const data = await chrome.storage.local.get(WORKPLACE_CONFIG_STORAGE_KEY);
    return data[WORKPLACE_CONFIG_STORAGE_KEY] || {};
  }
  workplaceConfigPromise =
    workplaceConfigPromise ||
    (async () => {
      /** @type {Partial<DedupeSettings>} */
      let config = {};
      try {
        const res = await fetch(chrome.runtime.getURL(WORKPLACE_CONFIG_FILE));
        if (res.ok) {
          config = await res.json();
        }
      } catch (err) {
        // No file is normal; a file with a typo is worth a line in the console.
        if (err instanceof SyntaxError) {
          console.error(`${WORKPLACE_CONFIG_FILE} is not valid JSON:`, err.message);
        }
      }
      const known = Object.fromEntries(
        Object.keys(DEFAULT_SETTINGS)
          .filter((name) => config && config[name] != null)
          .map((name) => [name, config[name]])
      );
      const data = await chrome.storage.local.get(WORKPLACE_CONFIG_STORAGE_KEY);
      if (JSON.stringify(data[WORKPLACE_CONFIG_STORAGE_KEY] || {}) !== JSON.stringify(known)) {
        await chrome.storage.local.set({ [WORKPLACE_CONFIG_STORAGE_KEY]: known });
      }
      return known;
    })();
  return workplaceConfigPromise;
}

/**
 * Defaults ← config.local.json ← what was changed on the options page.
 * @returns {Promise<DedupeSettings>}
 */
async function loadSettings() {
  if (!settingsMemo) {
    const [config, data] = await Promise.all([
      loadWorkplaceConfig(),
      chrome.storage.sync.get(SETTINGS_STORAGE_KEY),
    ]);
    settingsMemo = mergeSettings({ ...config, ...data[SETTINGS_STORAGE_KEY] });
  }
  activeSettings = settingsMemo;
  // Fresh copy every call — callers (options page) modify it.
  return mergeSettings(settingsMemo);
}

/**
 * Store only what differs from the defaults / config file, so a later change
 * to the file still takes effect for everything else.
 * @param {DedupeSettings} settings
 * @returns {Promise<void>}
 */
async function saveSettings(settings) {
  const base = mergeSettings(await loadWorkplaceConfig());
  const wanted = mergeSettings(settings);
  const changed = Object.fromEntries(
    Object.entries(wanted).filter(([name, value]) => JSON.stringify(value) !== JSON.stringify(base[name]))
  );
  await chrome.storage.sync.set({ [SETTINGS_STORAGE_KEY]: changed });
  settingsMemo = null;
}

/**
 * Build a comparison key for "same page" detection under the given rules.
 * Non-http(s) URLs return the original string (exact match only).
 *
 * @param {string} url
 * @param {DedupeSettings} settings
 * @returns {string}
 */
function normalizeUrlForDedupe(url, settings) {
  if (!url) {
    return "";
  }
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return url;
    }

    if (settings.lowercaseHost) {
      u.hostname = u.hostname.toLowerCase();
    }

    if (settings.stripWww && u.hostname.startsWith("www.")) {
      u.hostname = u.hostname.slice(4);
    }

    if (
      (u.protocol === "https:" && u.port === "443") ||
      (u.protocol === "http:" && u.port === "80")
    ) {
      u.port = "";
    }

    if (settings.ignoreHttpHttps) {
      u.protocol = "https:";
    }

    if (settings.stripTrailingSlash && u.pathname.length > 1 && u.pathname.endsWith("/")) {
      u.pathname = u.pathname.replace(/\/+$/, "") || "/";
    }

    if (settings.samePullRequest) {
      u.pathname = collapsePullRequestPath(u.pathname);
      // Same PR: conversation / files / changes / commits → one key; drop view queries.
      if (isPullRequestCanonicalPath(u.pathname)) {
        u.search = "";
        u.hash = "";
      }
    }

    if (settings.sameJiraBoard && isJiraBoardPath(u.pathname)) {
      stripJiraBoardUiParams(u);
    }

    // Same ticket: /browse/KEY ≡ /browse/KEY?issueKey=…&subProduct=… (drop all query/hash).
    if (settings.sameJiraIssue && isJiraBrowseIssuePath(u.pathname)) {
      u.search = "";
      u.hash = "";
    }

    if (settings.ignoreHash) {
      u.hash = "";
    }

    if (settings.ignoreAllQuery) {
      u.search = "";
    } else if (u.search) {
      const params = new URLSearchParams(u.search);
      if (settings.stripTrackingParams) {
        const tracking = new Set(TRACKING_PARAM_KEYS);
        for (const key of [...params.keys()]) {
          if (tracking.has(key.toLowerCase())) {
            params.delete(key);
          }
        }
      }
      if (settings.sortQueryParams) {
        const pairs = [...params.entries()].sort((a, b) => {
          const c = a[0].localeCompare(b[0]);
          return c !== 0 ? c : a[1].localeCompare(b[1]);
        });
        const sorted = new URLSearchParams();
        for (const [k, v] of pairs) {
          sorted.append(k, v);
        }
        u.search = sorted.toString() ? `?${sorted.toString()}` : "";
      } else {
        u.search = params.toString() ? `?${params.toString()}` : "";
      }
    }

    return `${u.protocol}//${u.host}${u.pathname}${u.search}${u.hash}`;
  } catch (_) {
    return url;
  }
}

/**
 * @param {string} pathname
 * @returns {boolean}
 */
function isPullRequestCanonicalPath(pathname) {
  return (
    /^\/[^/]+\/[^/]+\/pull\/\d+$/i.test(pathname) ||
    /\/-\/merge_requests\/\d+$/i.test(pathname)
  );
}

/**
 * GitHub pull request identity. Subpaths (/files, /changes, …) collapse.
 * @param {string} url
 * @returns {{ owner: string, repo: string, number: number, canonical: string } | null}
 */
function githubPullIdentity(url) {
  if (!url) {
    return null;
  }
  try {
    const u = new URL(url);
    if (u.hostname !== "github.com") {
      return null;
    }
    const m = u.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/.*)?$/);
    if (!m) {
      return null;
    }
    return {
      owner: m[1],
      repo: m[2],
      number: Number(m[3]),
      canonical: `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}`,
    };
  } catch (_) {
    return null;
  }
}

/**
 * Pull the PR payload state. GitHub puts `"number":N,…,"state":"CLOSED"` on the page.
 * OPEN and DRAFT are not finished. Unknown HTML → null (do not close).
 *
 * @param {string} html
 * @param {number} number
 * @returns {"OPEN" | "CLOSED" | "MERGED" | "DRAFT" | null}
 */
function githubPullStateFromHtml(html, number) {
  if (!html || !Number.isFinite(number)) {
    return null;
  }
  const re = new RegExp(
    `"number":${number},"[^"]+":"[^"]*","state":"(OPEN|CLOSED|MERGED|DRAFT)"`
  );
  const m = html.match(re);
  return m ? /** @type {"OPEN" | "CLOSED" | "MERGED" | "DRAFT"} */ (m[1]) : null;
}

/**
 * @param {string | null | undefined} state
 * @returns {boolean}
 */
function isFinishedPullState(state) {
  return state === "CLOSED" || state === "MERGED";
}

/**
 * Jira issue page only. Board URLs (including selectedIssue) are not issue tabs.
 *
 * @param {string} url
 * @returns {string[]}
 */
function jiraIssueKeysFromUrl(url) {
  if (!url) {
    return [];
  }
  try {
    const u = new URL(url);
    if (!isJiraHost(u.hostname)) {
      return [];
    }
    const browse = u.pathname.match(/\/browse\/([A-Z][A-Z0-9]+)-(\d+)\/?$/i);
    if (browse && browse[2].length >= activeSettings.ticketMinDigits) {
      return [`${browse[1].toUpperCase()}-${browse[2]}`];
    }
    const issues = u.pathname.match(/\/issues\/([A-Z][A-Z0-9]+)-(\d+)\/?$/i);
    if (issues && issues[2].length >= activeSettings.ticketMinDigits) {
      return [`${issues[1].toUpperCase()}-${issues[2]}`];
    }
    return [];
  } catch (_) {
    return [];
  }
}

/**
 * @param {string} url
 * @returns {string | null}
 */
function jiraOriginFromUrl(url) {
  if (!url) {
    return null;
  }
  try {
    const u = new URL(url);
    if (!isJiraHost(u.hostname)) {
      return null;
    }
    // Self-hosted Jira under a path (https://host/jira): keep the path.
    const site = activeSettings.jiraSiteUrl;
    return site && new URL(site).origin === u.origin ? site : u.origin;
  } catch (_) {
    return null;
  }
}

/**
 * Keys mentioned in a title or branch.
 * With branchInfixes ["AI"], `ACME-AI-10400-…` → ACME-10400.
 * `ACME 10400` counts when `allowLoose` (GitHub PR titles often omit the hyphen).
 * Only configured projects (or `opts.projects`) are kept — drops CVE-2024,
 * ISO-8601, etc. With no projects configured, text never names a ticket.
 *
 * @param {string} text
 * @param {{ allowLoose?: boolean, projects?: string[] }} [opts]
 * @returns {string[]}
 */
function jiraKeysFromText(text, opts) {
  if (!text) {
    return [];
  }
  const allowLoose = Boolean(opts && opts.allowLoose);
  const allowProjects = new Set(
    normalizeJiraProjectKeys((opts && opts.projects) || activeSettings.jiraProjectKeys)
  );
  /** @type {string[]} */
  const keys = [];
  const seen = new Set();
  /** @type {Array<[number, number]>} */
  const consumed = [];

  /**
   * @param {string} project
   * @param {string} num
   */
  function add(project, num) {
    if (!num || num.length < activeSettings.ticketMinDigits) {
      return;
    }
    const projectUpper = project.toUpperCase();
    if (!allowProjects.has(projectUpper)) {
      return;
    }
    const key = `${projectUpper}-${num}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    keys.push(key);
  }

  const infixes = activeSettings.branchInfixes;
  if (infixes.length) {
    const infixRe = new RegExp(`\\b([A-Z][A-Z0-9]+)-(?:${infixes.join("|")})-(\\d+)\\b`, "g");
    for (const m of text.matchAll(infixRe)) {
      add(m[1], m[2]);
      consumed.push([m.index, m.index + m[0].length]);
    }
  }
  for (const m of text.matchAll(/\b([A-Z][A-Z0-9]+)-(\d+)\b/g)) {
    const inside = consumed.some(([start, end]) => m.index >= start && m.index < end);
    if (!inside) {
      add(m[1], m[2]);
    }
  }
  if (allowLoose) {
    const looseRe = new RegExp(
      `\\b([A-Z][A-Z0-9]+)\\s+(\\d{${activeSettings.ticketMinDigits},})\\b`,
      "g"
    );
    for (const m of text.matchAll(looseRe)) {
      add(m[1], m[2]);
    }
  }
  return keys;
}

/**
 * Hosts where a title/URL may mention a Jira key for routing.
 * Search engines and random sites must not create ticket windows.
 * @param {string} hostname
 * @returns {boolean}
 */
function isJiraRoutingHost(hostname) {
  return (
    isJiraHost(hostname) ||
    hostMatchesDomain(hostname, "atlassian.com") ||
    activeSettings.ticketSites.some((site) => hostMatchesDomain(hostname, site))
  );
}

/**
 * Jira keys that identify this tab (not every key mentioned on a board).
 *
 * @param {string} url
 * @param {string} title
 * @returns {string[]}
 */
function jiraKeysForTab(url, title) {
  const fromUrl = jiraIssueKeysFromUrl(url);
  if (fromUrl.length) {
    return fromUrl;
  }
  // Title keys only on GitHub PR tabs. Board tabs must not close because the
  // selected issue summary is in the title.
  if (!githubPullIdentity(url)) {
    return [];
  }
  return jiraKeysFromText(title || "", { allowLoose: true });
}

/**
 * Extract a Jira key from a GitHub pull request HTML page when the tab title
 * has none (e.g. conventional-commit titles). Prefer head branch name, then
 * atlassian browse links in the PR body. `ACME-AI-10101-…` → ACME-10101.
 *
 * @param {string} html
 * @returns {string | null}
 */
function jiraKeyFromGithubPullHtml(html) {
  if (!html) {
    return null;
  }

  /**
   * @param {string} text
   * @returns {string | null}
   */
  function firstKey(text) {
    const keys = jiraKeysFromText(text || "", { allowLoose: false });
    return keys.length ? keys[0] : null;
  }

  // Embedded GraphQL / JSON: "headRefName":"ACME-AI-10101-…"
  const headRefJson = html.match(/"headRefName"\s*:\s*"([^"]+)"/);
  if (headRefJson) {
    const key = firstKey(headRefJson[1]);
    if (key) {
      return key;
    }
  }

  // data-head-ref / data-clipboard-text on the branch chip
  for (const m of html.matchAll(
    /data-(?:head-ref(?:-name)?|clipboard-text)\s*=\s*"([^"]+)"/gi
  )) {
    const key = firstKey(m[1]);
    if (key) {
      return key;
    }
  }

  // Visible head-ref chip: <span class="… head-ref …">branch</span>
  const headRefEl = html.match(
    /class="[^"]*\bhead-ref\b[^"]*"[^>]*>\s*([^<]+)/i
  );
  if (headRefEl) {
    const key = firstKey(headRefEl[1].trim());
    if (key) {
      return key;
    }
  }

  // Compare tree link: /tree/ACME-AI-10101-…
  const tree = html.match(/\/tree\/([A-Za-z0-9._\/-]+)/);
  if (tree) {
    const key = firstKey(tree[1]);
    if (key) {
      return key;
    }
  }

  // First Jira link in the PR body / sidebar
  for (const m of html.matchAll(/https?:\/\/[^\s"'<>]+\/browse\/([A-Z][A-Z0-9]+-\d+)/gi)) {
    const key = jiraIssueKeysFromUrl(m[0])[0] && firstKey(m[1].toUpperCase());
    if (key) {
      return key;
    }
  }

  return null;
}

/**
 * Best ticket key for live window routing.
 * Prefer Jira issue URL, then keys in the URL (branch paths), then title
 * (GitHub PRs, Slack, Confluence). Board pages alone do not route — they
 * usually show many issues.
 *
 * @param {string} url
 * @param {string} title
 * @param {{ projects?: string[] }} [opts]
 * @returns {string | null}
 */
function jiraKeyForRouting(url, title, opts) {
  const projects = normalizeJiraProjectKeys(
    (opts && opts.projects) || activeSettings.jiraProjectKeys
  );
  // A Jira link names its ticket by itself; configured projects narrow it down.
  const fromIssue = jiraIssueKeysFromUrl(url).filter(
    (k) => !projects.length || projects.includes(k.split("-")[0])
  );
  if (fromIssue.length) {
    return fromIssue[0];
  }

  let hostname = "";
  try {
    hostname = url ? new URL(url).hostname : "";
  } catch (_) {
    return null;
  }

  // Google / Bing / etc. must never become ticket windows (e.g. "22 mk").
  // No address yet (tab still loading) → not known to be a ticket site: a
  // loading tab's title can be a search for a ticket.
  if (!isJiraRoutingHost(hostname)) {
    return null;
  }

  // Board UI: only route when a specific issue is selected.
  try {
    if (url) {
      const u = new URL(url);
      if (isJiraHost(u.hostname) && isJiraBoardPath(u.pathname)) {
        const selected =
          u.searchParams.get("selectedIssue") ||
          u.searchParams.get("selectedissue") ||
          u.searchParams.get("issueKey") ||
          u.searchParams.get("issuekey");
        if (selected) {
          const keys = jiraKeysFromText(selected, { allowLoose: false, projects });
          if (keys.length) {
            return keys[0];
          }
        }
        return null;
      }
    }
  } catch (_) {
    // ignore
  }

  const fromUrl = jiraKeysFromText(url || "", { allowLoose: false, projects });
  if (fromUrl.length) {
    return fromUrl[0];
  }

  // Loose "ACME 10400" only on GitHub PR titles — not random page titles.
  const allowLoose = Boolean(githubPullIdentity(url));
  const fromTitle = jiraKeysFromText(title || "", { allowLoose, projects });
  if (fromTitle.length) {
    return fromTitle[0];
  }
  return null;
}

// Options for UI (labels + help), kept here so options page and docs stay aligned.
const SETTINGS_META = [
  {
    key: "jiraSiteUrl",
    group: "Your workplace",
    type: "text",
    label: "Jira address",
    placeholder: "https://your-company.atlassian.net",
    help: "Atlassian cloud or a self-hosted Jira. Empty: taken from an open Jira tab.",
  },
  {
    key: "jiraProjectKeys",
    group: "Your workplace",
    type: "text",
    label: "Jira project keys",
    placeholder: "WEB, OPS",
    help:
      "Comma-separated. Needed to find tickets in pull request titles and branches without " +
      "false matches like CVE-2024. With one project, window names show only the number.",
  },
  {
    key: "ticketMinDigits",
    group: "Your workplace",
    type: "number",
    label: "Shortest ticket number (digits)",
    help: "If your tickets are past 1000, use 4 to skip accidental matches.",
  },
  {
    key: "branchInfixes",
    group: "Your workplace",
    type: "text",
    label: "Extra word inside branch names",
    placeholder: "AI",
    help: "If branches look like WEB-AI-123-fix-login, enter AI so they still mean WEB-123.",
  },
  {
    key: "ticketSites",
    group: "Your workplace",
    type: "text",
    label: "Other sites that name tickets",
    help: "Tabs on these sites may join a ticket window when their title names a ticket.",
  },
  {
    key: "stripTrailingSlash",
    group: "Duplicate matching",
    label: "Treat trailing slash as same",
    help: "example.com/path and example.com/path/ count as one tab",
  },
  {
    key: "samePullRequest",
    label: "Same GitHub/GitLab PR as duplicate",
    help: "/pull/121 and /pull/121/changes (files, commits, checks) count as one",
  },
  {
    key: "sameJiraBoard",
    label: "Same Jira board as duplicate",
    help: "board URL with or without selectedIssue counts as one (keeps assignee / filters)",
  },
  {
    key: "sameJiraIssue",
    label: "Same Jira ticket as duplicate",
    help: "/browse/ACME-123 with or without ?issueKey=…&subProduct=… counts as one",
  },
  {
    key: "ignoreHash",
    label: "Ignore URL hash / fragment",
    help: "…/page#section matches …/page (same document anchors)",
  },
  {
    key: "stripTrackingParams",
    label: "Strip tracking query params",
    help: "utm_*, fbclid, gclid, and similar marketing tags ignored",
  },
  {
    key: "ignoreAllQuery",
    label: "Ignore all query string",
    help: "Stronger: only host + path must match (can merge different filters)",
  },
  {
    key: "ignoreHttpHttps",
    label: "Treat http and https as same",
    help: "http://host/x matches https://host/x",
  },
  {
    key: "stripWww",
    label: "Treat www as same host",
    help: "www.example.com matches example.com",
  },
  {
    key: "sortQueryParams",
    label: "Ignore query param order",
    help: "?a=1&b=2 matches ?b=2&a=1",
  },
  {
    key: "lowercaseHost",
    label: "Case-insensitive host",
    help: "Example.com matches example.com",
  },
  {
    key: "closeClosedJira",
    group: "Cleanup",
    label: "Close closed Jira tickets and closed pull requests",
    help:
      "Closes unpinned GitHub PR tabs that are closed or merged, " +
      "Jira issue tabs whose status is Done, and PR tabs whose title names a Done Jira key " +
      "(ACME-123 or ACME 123). Board tabs stay. Uses your Jira and GitHub login in this browser. Pinned tabs stay.",
  },
  {
    key: "autoRouteByTicket",
    group: "Windows",
    label: "Auto-move tabs into a window per Jira epic/family",
    help:
      "When a tab’s URL or title contains a ticket key (ACME-123), move it into " +
      "one window for that Jira family: epic + child tasks + linked issues (blocks / relates). " +
      "Uses your Jira login (parent, epic, issuelinks). Creates a new window if needed. " +
      "Pinned tabs and chrome:// pages stay. Label tab shows the epic/family key " +
      "(Chrome cannot rename the OS window title).",
  },
];

// Node tests (importScripts leaves these as globals in the service worker).
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    ticketDisplayName,
    ticketNumber,
    formatTicketWindowTitle,
    isUsableTicketSummary,
    summaryFromTabTitle,
    summaryFromLabelUrl,
    pickBestSummary,
    familySortKey,
    compareFamilyWindowsByTicket,
    shouldPinWindowTitle,
    isFamilyDockTitle,
    jiraKeyForRouting,
    jiraKeyFromGithubPullHtml,
    jiraKeysFromText,
    isJiraRoutingHost,
    hostMatchesDomain,
    normalizeJiraProjectKeys,
    DEFAULT_SETTINGS,
    SETTINGS_META,
    applySettings,
    mergeSettings,
    normalizeTicketKey,
    normalizeJiraSiteUrl,
    ticketKeyFromLabelUrl,
    isTicketGroupTitle,
    jiraIssueKeysFromUrl,
    jiraOriginFromUrl,
  };
}
