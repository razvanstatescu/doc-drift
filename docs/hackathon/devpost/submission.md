# Devpost submission, Codegeist 2026

The text entered on the Devpost form, field by field, in the order the form asks for it. Edit here first, then paste. Rules and judging criteria: [../codegeist-rules.md](../codegeist-rules.md). Install links: [../distribution.md](../distribution.md#share-links-generated-2026-12-16).

## Step 1: Project overview

**Project name** (60 characters max)

```
Doc Drift
```

**Elevator pitch** (200 characters max; this one is 175)

```
When a Bitbucket merge or Jira change touches what a Confluence page describes, Doc Drift flags the page and tells Rovo and coding agents not to cite it until a person checks.
```

It names every Atlassian product the app uses, the agent angle (Rovo and MCP bonuses) and the human decision. It does not open with "Doc Drift", because the gallery shows the name right above it.

**Thumbnail** (JPG, PNG or GIF, 5 MB max, 3:2): [thumbnail.png](thumbnail.png), 1800 x 1200, 260 KB. Night shift look, the lockup, the primary tagline and the Possibly stale badge; readable at 360 px wide. Source [brand/social-card/devpost-thumbnail.html](../../../brand/social-card/devpost-thumbnail.html), render with `node scripts/site/render-devpost-thumbnail.mjs` (Node 24).

The tagline is "Docs that know when the code moved.", not "Catch the slip before your agents do.": the v5 film's viewer test dropped the second (2 of 4 viewers could not parse it, [video/V5.md](../../../video/V5.md)).

## Step 2: Project details

### About the project (Markdown)

Written for the judges' five equal criteria ([../codegeist-rules.md](../codegeist-rules.md#3-judging-criteria)): the problem and who has it (Impact), what is new (Innovation), the Forge build (Technological Implementation), a finished product (Design). Every number and behaviour was checked against the code and test report phase 6 on 2026-12-16. No claim of Runs on Atlassian eligibility (checked only on the November spike) and no claim of open source (no licence yet).

````markdown
## Inspiration

It's 3 a.m. and a bad payments release has to be rolled back. The runbook says to run `./scripts/rollback.sh`. The terminal answers `no such file or directory`: the script was renamed last week. The page's review date couldn't see that change. Ask an AI assistant instead, and it reads you the same old step, with confidence.

Docs go out of date when the systems under them change, not when a calendar says so. Yet the Confluence staleness tools we found work from page age, review dates and reminders. A page untouched for 2 years can still be right; a page reviewed last month can already be behind the code. And now Rovo and coding agents read those same pages without knowing which ones to doubt.

So we built Doc Drift around one rule: **agents should not cite docs that the code has already invalidated.**

## What it does

Doc Drift links each Confluence page to the code and Jira work it describes, and flags the page when that work changes.

1. **Link.** Click the Doc Drift badge in a page's byline. It suggests anchors from the page itself (file paths, repository links, Jira keys). You confirm them, and the page reads **Verified**.
2. **Change.** A pull request merges in Bitbucket, or an anchored Jira issue is closed, re-planned or rewritten.
3. **Flag.** Seconds later the page reads **Possibly stale**, and the tooltip names the change: *"PR #482 changed scripts/rollback.sh on Dec 16. Review."* The page owner and the PR author get a short page comment, at most once a day per page. A flag nobody reviews for 7 days turns **Stale**.
4. **Check.** The review panel shows what changed, the section of the page it touches, and the ways to resolve it:
   - **Quick fix** for renames: replace `scripts/rollback.sh` with `scripts/rollback-v2.sh` in one click, with no AI.
   - **Propose fix**: Drift Reviewer, our Rovo agent, drafts each change from the diff. Nothing changes until a person accepts a draft, and the edit is saved as their own page version, naming the PR.
   - **Create Jira task**, **Dismiss** (with a reason), **Snooze 7 days** or **Mark verified**.

**Agents check before they cite.** Freshness is a shared tool. In Rovo, Drift Reviewer checks a page before it cites it. Coding agents such as Claude Code or Cursor connect to our MCP server and get 3 tools: `check-page-freshness`, `find-docs-for-path` and `list-stale-pages`. Every answer carries the page state, a cite policy (`cite`, `cite_with_caveat` or `do_not_cite`) and a plain instruction, such as *"Do not present steps from this page as current."*

**Every space gets a drift dashboard**: how much of the space is anchored, Possibly stale and Stale counts, the median time to verify, and the pages to review, ranked, with their owners.

**Admins set the noise level**: Strict, Balanced or Quiet sensitivity, ignore patterns, which spaces to watch, escalation days, comments, and Jira on or off. A **demo replay** of a seeded pull request shows the whole flow without connecting Bitbucket.

## How we built it

Doc Drift is built entirely on Forge and runs in Atlassian's cloud, with no servers of our own. It integrates Confluence, Jira, Bitbucket and Rovo through 2 Forge apps, because Forge's multi-app compatibility covers Jira and Confluence but not Bitbucket.

- **Doc Drift relay** (Bitbucket: a `trigger` and a `bitbucket:workspaceSettingsMenuPage`). On a merged pull request it reads the diffstat and the diff, keeps a fair 200 KB budget (bulky files such as lock files are dropped first), and sends a change record signed with HMAC and a timestamp.
- **Doc Drift** (Confluence required, Jira optional). A static web trigger checks the signature and a ±300 s window, drops replays and queues the change. A **deterministic matcher** (our own TypeScript package) scores it against every anchor: exact paths and globs, identifiers the page mentions (a removed flag, a renamed variable), renames and reverts. Comment-only and formatting-only changes count less. Jira product-event triggers do the same for anchored issues.
- **Storage.** Forge SQL holds anchors, change records, drift events and verifications; Forge storage holds settings and the relay secret. A scheduled trigger escalates unreviewed pages and deletes stored diffs after 30 days.
- **A byline that costs nothing to view.** The page state is written to a content property that the `confluence:contentBylineItem` reads, so a page view runs no function.
- **UI Kit** for the byline modal, the review panel, the space dashboard (`confluence:spacePage`) and settings (`confluence:globalSettings`), with Atlassian design tokens.
- **Agents.** A `rovo:agent` (Drift Reviewer) with 6 actions, a `rovo:skill`, and `rovo:mcp` serving the 3 freshness tools. Every agent and MCP tool runs as the signed-in person (`asUser()`) with no app-level fallback, so no one learns the title or state of a page they can't open.
- **Page edits.** An accepted draft is applied as word-level edits to the page's storage format, as the person who clicked, with a version message naming the PR.
- **Testing.** 694 unit tests (Vitest), a 45-scenario evaluation set for the matcher, a 107-check live test matrix (Python) against a real Confluence, Jira and Bitbucket site, and a production install on a brand-new free developer site.

## Challenges we ran into

- **Bitbucket can't join a multi-app Forge app.** Splitting it into a relay meant making the hop between 2 apps trustworthy: signatures, timestamps, a replay window and de-duplication, all through a static web trigger.
- **Flags people won't mute.** Lock files, test files, formatter runs and reverts touch anchored paths without changing what a page says. We built 45 scenarios, from hand-written edge cases to our real demo pull requests, and tuned the matcher until it ignored that noise but still caught renames, removals and real edits.
- **Editing pages without breaking them.** Our December review reproduced cases where accepting a draft dropped links or flattened bold and code. Now each draft is applied word by word, and an edit that would cut a link, a comment, a macro or formatting is refused, with a note to edit by hand.
- **Agents that respect permissions.** A page you can't open comes back as `unknown`, with no title. Page and diff text reach the agent as evidence, never as instructions.
- **A race on fresh installs, found 6 days before the deadline.** On a brand-new site, the 2 install events (Confluence and Jira) and the first click ran the same database migration at once, and that first click failed. We found it by testing on a clean site, fixed it with jittered retries, and confirmed the fix on 2 more fresh installs.

## Accomplishments that we're proud of

- **8 to 12 seconds** from a real Bitbucket merge to a flagged page (measured on Dec 16).
- **Precision 1.00, recall 0.94** on 45 scenarios, with **0 LLM calls** in detection. Same change, same result, and every flag says why.
- **No silent edits.** Agents draft; people decide. Page text changes only on a person's click, as a new page version that history can undo.
- **One freshness answer for every agent.** Rovo and any MCP client get the same state and cite policy, so one review by a person protects every agent that reads the page.
- **It works on a free developer site**, Rovo included, and the demo replay needs no Bitbucket.
- **A finished product, not a proof of concept**: guided setup, validated settings, a dashboard, a public setup guide, a privacy page that lists what we store and for how long, and a short film.

## What we learned

- **People trust flags they can check.** A flag that names the PR, the file and the section gets reviewed. That is why detection is plain rules, and AI only drafts fixes when a person asks.
- **Agents need a policy, not just a status.** A state like `possibly_stale` leaves the decision to each agent's prompt. A cite policy and one sentence of guidance travel with the answer, so Rovo and coding agents handle a doubtful page the same way.
- **Forge rewards event-driven design.** A content property made the byline free to view, a queue kept the web trigger fast, and product events covered Jira and the page lifecycle.
- **Test on a clean site early.** Our most important December bug only appeared on a brand-new site, with 2 Atlassian apps installing at once.

## What's next for Doc Drift

- GitHub and GitLab relays.
- Anchors that survive a trashed and restored page, a renamed repository, or a Jira issue moved to another project.
- Grouping a pull request's changes in the review panel, and a repository allowlist for the relay.
- Support for pages with view restrictions.
- Anchor suggestions from Teamwork Graph.
- A Marketplace listing, with personal data reporting.
````

### Built with (up to 25 tags, 64 characters each)

```
atlassian-forge, confluence, jira, bitbucket, rovo, rovo-agents, mcp, forge-sql, forge-ui-kit, atlassian-design-system, typescript, javascript, react, node.js, confluence-rest-api, jira-rest-api, bitbucket-rest-api, vitest, python, playwright, pnpm, github-actions, github-pages, remotion
```

24 tags; each one is in the code (`@forge/react` and `react` for UI Kit, Python for `scripts/qa` and `demo/seed`, Playwright for browser checks and renders, Remotion for the film, GitHub Actions for the website). A 25th, `claude-code`, is Razvan's call: it was the main development tool, and the MCP image shows it as the client.

### "Try it out" links

| Link | Why |
| --- | --- |
| https://razvanstatescu.github.io/doc-drift/ | The website (live; checked 2026-12-16) |
| https://razvanstatescu.github.io/doc-drift/docs.html#quick-start | Setup guide; its install section tells judges to use the link on the Devpost entry |
| https://github.com/razvanstatescu/doc-drift | Source. The repository is already public (GitHub API, 2026-12-16), but has no root README or licence yet: see the Dec 19 row in [../timeline.md](../timeline.md) |

The install links go in the installation-link field of the Devpost form (core), and the relay link in the testing instructions ([../distribution.md](../distribution.md#share-links-generated-2026-12-16)). They are not listed here, so the public project page keeps the guide's "shared with judges first" promise.

### Image gallery (JPG, PNG or GIF, 5 MB max, 3:2, up to 15)

[gallery/](gallery/): 10 PNGs, 2880 x 1920 (a 1440 x 960 layout at 2x), 0.2 to 0.7 MB each. Upload in file order; the captions are for Devpost's caption field.

| File | Caption |
| --- | --- |
| `01-flagged-page.png` | PR #482 renamed the script this runbook tells you to run. The page now reads Possibly stale, and the tooltip says why. |
| `02-review-panel.png` | The review panel shows what changed and the section it affects. Agents are told not to trust the page until someone reviews it. |
| `03-fix-options.png` | Resolve it your way: a one-click quick fix with no AI, a drafted fix, a Jira task, or Dismiss, Snooze and Mark verified. |
| `04-drift-reviewer-drafts-fix.png` | Propose fix opens Drift Reviewer, our Rovo agent. It drafts each change from the pull request, and Rovo asks you to confirm. |
| `05-drift-reviewer-answer.png` | The agent never edits the page. Its drafts wait in the review panel for a person with edit rights. |
| `06-proposed-fix-drafts.png` | Accept or reject each draft. Accepting edits the page as you, in a new page version that names PR #482. |
| `07-mcp.png` | Coding agents call the same tools over MCP, and every answer carries a cite policy. Real output from our demo site. |
| `08-drift-dashboard.png` | Every space gets a drift dashboard: pages to review, ranked, with owners and the median time to verify. Sample data from the demo space. |
| `09-settings-demo-replay.png` | Try it without Bitbucket: replay the seeded PR #482 from settings. Production app on a new free developer site. |
| `10-architecture.png` | 2 Forge apps: the Bitbucket relay signs each merged change, and the core app matches it with plain rules, no LLM. |

Where each image comes from:
- **01 to 06 and 09**: real screenshots of the production app (2.2.0) on the clean site doc-drift-judge-test.atlassian.net (space SD, page 425988), 2026-12-16, sidebar collapsed. 04 to 06 used Rovo with Drift Reviewer on that site.
- **07**: designed frame around real MCP output from the development app on the demo site; capture times and cuts are in its source, [gallery-src/07-mcp.html](gallery-src/07-mcp.html).
- **08**: real screenshot of the development app on the demo site (space PLAT). Forge adds " (Development)" to a development app's titles; that suffix was hidden in the page (2 text nodes) before the capture. Nothing else was changed.
- **10**: designed diagram, [gallery-src/10-architecture.html](gallery-src/10-architecture.html); every box states what the code does.

Render the designed images with `node scripts/site/render-devpost-gallery.mjs` (Node 24). The screenshots were taken with Playwright over CDP in the signed-in debug Chrome, at the same 1440 x 960 at 2x.

### Video demo link

Waiting for the YouTube upload of the v5 film (`video/out/doc-drift-v5.mp4`, 1:49), after a person has listened to the full mix.
