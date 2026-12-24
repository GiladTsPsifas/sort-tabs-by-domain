# <img src="docs/extension-icon.png" alt="" width="32" height="32" align="absmiddle"> Sort Tabs by Domain

A Chrome extension that tidies tabs: it closes duplicates, closes finished work, sorts by site, and keeps one window per Jira epic.

- [What it does](#what-it-does)
- [Install](#install)
- [Set up for your workplace](#set-up-for-your-workplace)
- [Duplicate rules](#duplicate-rules)
- [Undo](#undo)
- [Tests](#tests)
- [Permissions](#permissions)
- [License](#license)

## What it does

**Click the toolbar icon** to tidy the current window:

1. **Dedupe:** closes duplicate tabs. Never closes a pinned tab; prefers the active tab, then the shorter address.
2. **Close finished work** (on by default):
   - GitHub pull requests that are closed or merged
   - Jira issues whose status category is Done, and pull requests whose title names one
   - Board tabs and pinned tabs stay. If GitHub or Jira cannot be read, the tab stays.
3. **Sort** by site, then path, then title.

**Right-click the icon → Sort all tabs** does the same for every window.

**One window per Jira epic** (on by default, Options → Windows):

- A ticket's family is found through its parent and epic. A loose ticket also joins the family of a ticket it links to (one step only).
- Tabs of one family share a window: Jira issues, and pull requests that name the ticket in the title or branch. The window is named after the epic, with a pinned label tab and a tab group.
- New tabs move as soon as their address is known, usually before the page has loaded. If the page is already open somewhere, you are taken to that tab instead.
- Your other tabs, windows and tab groups are left alone. While Jira is unreachable, tickets keep their last known family and no new windows are opened for unknown ones.

When something closes, a small note lists it.

## Install

1. Clone this repository: https://github.com/GiladTsPsifas/sort-tabs-by-domain
2. Open `chrome://extensions` and enable **Developer mode**
3. **Load unpacked** → select this folder (the one with `manifest.json`)
4. [Set it up for your workplace](#set-up-for-your-workplace)
5. After pulling changes, press the reload arrow on `chrome://extensions`

## Set up for your workplace

Dedupe and sort need no setup. For the Jira features, use either way:

- **Options page:** right-click the icon → **Options** → *Your workplace*. **Export** saves a file that colleagues can **Import**.
- **Config file:** copy `config.example.json` to `config.local.json`, fill it in, and reload the extension. Git ignores this file, so your company's details stay out of the repository.

| Setting | Example | Meaning |
|---------|---------|---------|
| `jiraSiteUrl` | `"https://your-company.atlassian.net"` | Atlassian cloud or self-hosted Jira. Empty: taken from an open Jira tab |
| `jiraProjectKeys` | `["WEB", "OPS"]` | Needed to find tickets in pull request titles and branches. With one project, windows are named by number only |
| `ticketMinDigits` | `4` | Shortest ticket number; a higher value skips accidental matches |
| `branchInfixes` | `["AI"]` | For branches such as `WEB-AI-123-fix-login` that belong to `WEB-123` |
| `ticketSites` | `["github.com", "slack.com"]` | Other sites whose tabs may name a ticket |

Every other option (for example `closeClosedJira` or `stripWww`) can go in the file too. The options page wins over the file, and the file over the built-in defaults.

The extension uses your existing Jira and GitHub logins in the browser and stores no passwords. Pull request features work with github.com.

## Duplicate rules

Right-click the extension → **Options**, or open details → **Extension options**.

| Setting (default) | Effect |
|-------------------|--------|
| Trailing slash **on** | `/path` ≡ `/path/` |
| Same GitHub/GitLab PR **on** | `/pull/121` ≡ `/pull/121/changes` (files, commits, checks, …) |
| Same Jira board **on** | board ≡ board + `selectedIssue` (keeps assignee / filters) |
| Same Jira ticket **on** | `/browse/KEY` ≡ `/browse/KEY?issueKey=…&subProduct=…` (query ignored) |
| Ignore hash **on** | ignore `#fragment` |
| Strip tracking params **on** | drop `utm_*`, `fbclid`, `gclid`, … |
| Ignore all query **off** | if on, only host + path must match |
| http ≡ https **on** | scheme ignored for matching |
| Strip www **off** | optional `www.` collapsing |
| Sort query params **on** | param order ignored |
| Lowercase host **on** | host case-insensitive |
| Close closed Jira / PRs **on** | close Done Jira issue tabs and closed or merged GitHub PR tabs |
| Auto-move tabs per Jira epic/family **on** | live-route tabs into one window per epic/family (parent + links) |

Changes save automatically.

## Undo

After a run, the badge shows **U**. Within **60 seconds**, undo with `⌘⇧Y` / `Ctrl+Shift+Y`. Each sorted window can be undone separately.

Shortcuts: `chrome://extensions/shortcuts`

## Tests

Node 18+, nothing to install:

```bash
npm test                  # about 15 seconds
SIM_RUNS=3000 npm test    # many more random sessions
```

Besides ordinary unit tests, random browsing sessions run against a model of Chrome and are checked after every step: personal tabs never move, ticket groups only live in their own window, and a second sort changes nothing. If you have a `config.local.json`, a test also checks that nothing from it ended up in the repository.

## Permissions

| Permission | Why |
|------------|-----|
| `tabs` | Read URLs; move / create / remove tabs |
| `windows` | Create / look up ticket windows for live routing |
| `tabGroups` | Name each family window’s tab group with the epic key |
| `contextMenus` | Right-click: Sort this window / Sort all tabs |
| `storage` | Undo snapshot + options + ticket→window map |
| `alarms` | Clear undo badge after TTL |
| `scripting`, `activeTab` | Show the closed-tabs note on the page |
| `http://*/*`, `https://*/*` | Read GitHub PR state, Jira issue status, and draw the note on the open tab |

## License

MIT — see [LICENSE](LICENSE).
