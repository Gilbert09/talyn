# FastOwl Session Notes

Chronological notes from development sessions. Most recent first. See [`CLAUDE.md`](../CLAUDE.md) for the project context and [`ROADMAP.md`](./ROADMAP.md) for the phased TODO.

## A deleted base branch no longer fails a session (2026-12-08)

Many sessions failed with "Could not clone PostHog/posthog and check out tom/add-worker-server-skeleton: fatal: couldn't find remote ref refs/heads/tom/add-connector-gateway-contract".
The session was on a stacked PR. Its base was the branch of the PR below it.
That PR merged, and GitHub deleted its branch and retargeted the child PR.
Talyn wrote `workbenches.base_branch` only when the session started. The stored base stayed on the deleted branch.
The next box (a wake, a restore or a lost box) ran `cloneScript`, which always fetches `origin/<base>`. The fetch failed and the session failed.
The saved work comes back only after the clone, so the work was also stranded.

The fix is in `services/workbenches/baseBranch.ts`. `provisionClaimed` calls `reconcileBaseBranch` before the clone. The rules:

- An open linked PR's current base wins. A `pull_request` `edited` event with a base change does a full refresh, so `last_summary.baseBranch` follows the retarget. The read uses a SQL accessor, not the summary blob.
- Otherwise Talyn asks GitHub for the stored base (`branchExists`). Only a definite 404 moves it, and only when GitHub still shows the repository. Then the base becomes the repository's default branch.
- A 5xx, a 403, a rate limit or a network error keeps the stored base. The clone then runs as before.
- The write is a compare-and-set on the old base. A lost race keeps the other write.
- Each change goes to the Debug bus (`base_branch_changed`) and to each open chat as a session note.
- Threads and warm-pool boxes are not changed. A warm box was matched on its base.

`cloneScript` also names the cause now. When the fetch fails and `ls-remote` answers status 2 for the base, the last error line is "The base branch X no longer exists on GitHub." The fetch's exit status does not change.

Retry goes through `provisionClaimed`, so a failed session gets the new base on Retry. Retry of a failed lost-box recovery used to set `sandboxState: 'creating'`, so the new box did not get the work checkpoint back. Retry now keeps `sandboxState: 'lost'` when `memoryRestorePending` is `'lost'`. Only a ready start clears that value, so it marks a recovery that did not finish. A failed restore from an archive keeps `memoryRestorePending: 'archive'`, so its Retry restores the archive.

## New users connect an agent (2026-12-04)

Of 46 external users who signed up from 2026-11-06, 5 connected an agent. All 5 then created a session.
Agent connection was the whole activation problem. The evidence came from the production DB (read-only), PostHog events and Replay Vision on 45 recordings.

- **Claude on the web.** 13 new users started the Claude sign-in and 3 finished it. 10 rows kept `claudePendingAuth`.
  Since 2026-11-20 every finished Claude sign-in came from the macOS app. Each web attempt stopped within 2 to 10 seconds.
  The code found no state bug behind the fast stops: `via=cancel` comes only from a real Cancel click.
  The sign-in state was only in React state, a backdrop click lost it, and the paste step had no instructions.
  Now `GET /selfhosted/accounts` returns `claudePending`, and `GET /selfhosted/claude/pending` rebuilds the authorize URL from the stored verifier.
  The code step comes back after a close or a reload. A second start reuses the live sign-in. `splitPastedCode` accepts the callback URL.
  The connect dialog does not close on a backdrop click while a code is pending.
- **Codex without a terminal.** The web asked for `codex login` and a pasted `auth.json`. Replays stopped there.
  `services/selfHosted/codexDeviceAuth.ts` drives OpenAI's device-code flow from the server (`/selfhosted/codex/device/start|poll|cancel`).
  It uses the Codex CLI client id, as the desktop loopback flow does. Tom chose this over an API-key-first page.
  One upstream poll per request, a server-side rate limit on polls, and a compare-and-set claim before the single-use code exchange.
  No OpenAI call runs inside an owner transaction or under a row lock.
  The desktop app keeps the loopback flow and offers the device code as a fallback, because the Windows loopback listener timed out in production.
  **Not verified with a real ChatGPT account:** if OpenAI accepts these calls from a server IP, the real code format and denial response, and the name of the ChatGPT setting that turns on device code login.
- **"Cloud sessions are unavailable".** With no agent connected, readiness returned `ok: false` with an empty `reasons` list, so the clients showed an outage.
  Readiness now adds one top-level `agent_not_connected` or `agent_reauth_required` reason. The new-session pages show "Connect an agent".
  `checkTarget` in the loops route ignores these codes, so a loop with an expired sign-in can still be edited.
  This also makes "Useful without an agent" (below) work in production. Its `NoAgentNotice` shows only when `agentChoice` returns a `connect` action.
  Before this fix, a real no-agent answer (`ok: false`, no reasons) gave no `connect` action. Its tests used `ok: true`, so they passed.
- **Onboarding.** The agent step says that the model runs on the user's own subscription, and that sandbox compute is free for the Free plan's box-hours each month. It uses the same accounts list as Settings.
- **Analytics.** `cloud_provider_signin_abandoned` now has `via` values `cancel`, `back`, `modal_closed`, `unmounted` and `timeout`, plus `was_hidden`, `hidden_ms` and `tab_opened`.
  The server sends `agent_connected` from every connect path, because about 17% of new users block browser analytics.
- **Not product causes.** The 227 mobile `signin_failed` events came from Apple App Review and Google Play test devices. App Review cannot sign in, which is a store-review risk.
- **Test environment.** A corrupt cached pglite template in the system temp folder (`talyn-test-db-<fingerprint>`) fails every backend test with `ErrnoError` errno 20. Delete it, or run with a fresh `TMPDIR`.

## Mobile sign-in: keep the attempt after a closed browser, and measure the browser step (2026-12-04)

In 60 days, 53 people opened the mobile app and 3 signed in. Every failure is `signin_failed` with `stage: 'cancelled'`.
iOS reports `cancel: ... WebAuthenticationSession error 1` (the person closed the sheet). Android reports `dismiss`.
People retry about 8 times, 4 to 18 seconds apart.

What the evidence shows:
- Production Supabase accepts `talyn-mobile://auth/callback` today. A `GET /auth/v1/verify` with a bad token redirects to it.
  It sends a disallowed `redirect_to` to the Site URL, which is `http://localhost:3000/`, a dead end in an auth browser.
- The one iOS GitHub sign-in that worked (build 6, 2026-11-16) failed three times first. Then a callback link reached
  the app through the scheme, not through the auth session, and the next attempt finished.
- On Android, some attempts end with the app reopened at `/` and no event at all. The cause is not proven.

Changes:
- A browser `cancel` or `dismiss` keeps the pending attempt and verifier until the five-minute expiry.
  A callback link that arrives later (Safari or Chrome finished the flow, or Android sent `dismiss` first) now signs in.
  Before, `fail()` removed the verifier, so that link failed as `expired`, with no event.
- `signin_failed` now has `elapsedMs`, `finalUrlScheme`, `finalUrlHost` and `lateCallback`. The event is sent once per
  failure (`failure.seq`), so a late link that fails and an in-app cancel (`detail: 'in_app'`) are reported too.
- `logged_in` has `lateCallback: true` when the session came from a late link.

JavaScript only, so it ships as an OTA update. Next step: read `elapsedMs`. Under about 3 s on iOS means people cancel
the "wants to use supabase.co to sign in" prompt. A long time with no `finalUrlHost` means the flow did not return.

## Useful without an agent (2026-12-04)

PostHog showed the onboarding agent step as the main leak: 27 people reached it, 5 connected an agent and 17 skipped. A skip landed on the session composer, which could not run anything, so the app looked broken.

- A skip now lands on My PRs, and the step says "You can still track and merge pull requests."
- The actions that need an agent stay visible. With no agent, they open the existing connect modal (web, desktop) or sheet (mobile) with one sentence that says why. The actions are: start a session, Fix, a code review, fixing review findings, and new or run-now schedules.
- The gate is `useAgentRequired()` in `lib/agentRequired.ts` (web, desktop) and `features/agents/agentRequired.tsx` (mobile). It lets an action through while the provider list loads, so a slow load never blocks somebody who has an agent.
- `openConnectAgent` takes an optional `action`. A stashed fix or skill fills it in. `agent_required_prompt_viewed { action, source }` fires once per open.
- Mobile home's connect card has an "Open pull requests" button. With a repository and no agent, home shows the composer under that card, not the welcome screen.

Not done: `SpaceHomePage` (spaces flag) keeps the old disabled send button on web and desktop. A mobile Fix does not run by itself after you connect an agent, as it does on web.

## Landing panel for links from pull requests (2026-12-04)

The web app checks sign-in before handling `/open/session/:id` and `/open/task/:id`.
Signed-out visitors see a short Talyn introduction, GitHub sign-in and a link to the website.
The panel uses the login card and theme tokens. It requests no private data.
The existing OAuth flow saves the open link and restores it after sign-in.
Signed-in visitors continue through the existing session or task handler.
A session link still tries the desktop app first for everyone. A desktop user is often not signed in to the browser, so the landing replaces only the browser fallback.

The existing analytics helper records each landing view, website click and sign-in source.
Tests cover both link kinds, auth loading, signed-in visitors, analytics and the OAuth return path.

Desktop still uses `fastowl://session/:id` and its plain login screen.
Mobile handles `/sessions/:id`, `/threads/:id` and `/attention/:id`, but neither `/open/...` path.
Neither client needs this: the panel is for people without Talyn.

## Antigravity conversations survive a new sandbox (2026-12-02)

A restart, a resize or a lost box put an Antigravity chat on a new box without its `agy` conversation.
The next turn failed with `conversation "<id>" not found`. Talyn then started a new conversation with a recap.

`agy` 1.5.21 keeps a conversation in `~/.gemini/antigravity-cli/conversations/<id>.db` (SQLite, with a `-wal` file) and `brain/<id>/`.
Older conversations can be `<id>.pb`. The CLI looks for both names.
`antigravityConversation.ts` lists these files. It leaves out the `-shm` index, because SQLite makes it again.

- **Move.** The export carries the files in `agent.tgz`. With no history file, it reports `MISSING_SESSION`, and the chat starts again with a recap and no error.
- **Backup.** SQLite changes in place, so the append-only chunk backup does not apply.
  The box packs the files into `~/.cache/talyn/agent-backups/<id>.tgz` (`gzip -n`, so the same files give the same digest).
  Talyn stores the whole archive again when the digest changes. The digest is in `agent_backup.sha256`. No migration is necessary.
  Talyn deletes the archive from the box after each backup.
- **Restore.** `tar -xzf` at `/` puts the files back in the agent's home.

Not verified on a signed-in box: a resume from a copied `.db`. If it fails, the resume-failure path still starts a new conversation with a recap.

## Google Antigravity sign-in stages (2026-12-01)

The sign-in service sends Enter once when the official CLI shows its login menu.
It uses carriage returns for both the menu and the pasted code.
URL extraction handles terminal controls and OSC 8 links.

Start and complete return before fleet work finishes. Background work runs outside the request's owner scope.
The stored login holds its stage, URL, error, and final account ID.
Any replica can serve status or complete a ready login through its saved PTY session.
Account storage and the final stage share a short database transaction. No fleet calls run inside it.
Cancellation and expiry prevent later work from storing an account. Cleanup removes the sandbox.
The store retains replaced box records until expiry, so a restart cannot lose their cleanup addresses.
Web, desktop, and mobile poll status and show progress, elapsed seconds, errors, and a Cancel button.

The sign-in backend tests, account tests, client test, web tests, and desktop tests passed.
Backend, web, and desktop typechecks passed. ESLint passed for the changed code.
Mobile tests passed with a temporary resolver for the missing `expo-share-intent` dependency.
That missing dependency blocks the normal mobile test and typecheck commands. Live fleet sign-in remains unverified.


## Merge conflicts leave "Needs you" (2026-12-01)

A session whose open pull request has merge conflicts no longer goes in "Needs you". It also no longer counts in the context rail badge.
The agent can resolve conflicts, so they are not a decision for the person.
`sessionAttentionKey` no longer reads the pull request, and the attention query no longer joins `pull_requests`.
The `conflict` reason is gone from `ContextAttentionReason`. A client that gets it from an older server keeps the row's own state.
The row still shows "#N has conflicts". A space row has no PR summary, so `SpaceSessionRow.pullRequest` now carries `mergeable` (`last_summary ->> 'mergeable'`).
Web, desktop and mobile map `CONFLICTING` to that label.

The targeted tests passed: backend `contextAttention`; web and desktop `contextRail`, `sessionState`, `sessionHoverCard`; web `spaceSidebar`; mobile `navModel` and `p2Features`.

## Line comments on a session's diff (2026-12-01)

A person can comment on lines of a session's diff in web, desktop and mobile. The agent gets all comments as one message and acts on them.
Web and desktop already had a basic version. A comment vanished from the diff after it was added. A session switch deleted the drafts. The agent got only line numbers.

- `packages/shared/src/diffComments.ts` holds the `DiffComment` type, `formatDiffCommentsMessage`, `diffCommentCode` and `normalizeDiffCommentRange`. The three clients send the same text.
- Each comment stores the lines it is on (`code`), taken from the patch when it is added. The message quotes them, so the agent finds the code after a later edit moves the line numbers.
- In a unified diff, a range can start on a removed line and end on an added line. `endSide` records the second side. The quote is then a `diff` block with `-`/`+` prefixes.
- Web and desktop use the `@pierre/diffs` gutter utility (`enableGutterUtility` + `onGutterUtilityClick`). It shows a "+" on hover, and a drag selects a range. Comments render inline with `lineAnnotations` + `renderAnnotation`, in light DOM slots, so a textarea there works. Line-number click and shift-click still work.
- Drafts live per session in `stores/diffComments.ts` (web, desktop: localStorage) and `features/sessions/diffComments.ts` (mobile: AsyncStorage). The key is `talyn.diffComments.v1` and the cap is 50 sessions. A draft shows only in the diff scope it was made in.
- A send removes only the drafts it sent. Analytics: `session_diff_comment_added`, `session_diff_comments_sent`.
- Mobile: a tap selects a line and a second tap makes a range. The composer and cards go between runs of the diff.

Web, desktop and mobile tests passed, with typecheck and ESLint. A browser check with the real diff component confirmed the "+" hover, the drag range, the inline cards and the sent text. No device check on mobile.

## Agent usage by function (2026-12-01)

Insights now includes review tokens and costs in its totals, daily tokens, and model breakdown.
Migration `0153_review_unit_tokens` adds four nullable token columns to review units and indexes for the usage queries.
The review poller stores final result counts. Codex input excludes cache reads. Old rows keep unknown tokens and their stored costs.
The SQL queries split session usage through schedule, automation, and parent links, in that order.
Unlinked sessions remain in Sessions. Fix messages in existing sessions retain that session's origin.
Web, desktop, and mobile show By function, including counts of runs with reported tokens and costs.
Task usage remains unknown. Task rows are reused, so reliable accounting needs a separate run ledger.
The API keeps session turn counts and adds function rows and model run counts.
Tests cover SQL sums, origin precedence, missing costs, projections, token capture, migrations, and all three clients.

## Slack DMs from a session (2026-11-30)

A session can now send its owner a Slack DM as the Talyn bot, with the `talyn_slack_dm` MCP tool.
A daily loop can use it, for example "DM me a summary in Slack".
The route is `POST /workbenches/:id/slack-dm`, and the service is `services/slack/directMessage.ts`.
The recipient is always the caller's own linked Slack account, so a prompt cannot make the bot message another person.
The DM starts with a line that names the session and says that an agent wrote it. The agent's text follows as a quote.
Talyn escapes `<`, `>` and `&` in the agent's text, so the text cannot add a labelled link or a mention.
Only links for the session's workspace are used. A link with no workspace counts for the user's first workspace. A user with no link for that workspace gets their other links.
Talyn skips a linked team where it cannot post. When Slack refuses one team (dead token, Messages tab off, unknown user, missing scope), Talyn tries the next of those links. A rate limit or an unknown error stops at once.
When no team works, Talyn reports the problem with the best link.
A timeout, a network failure or a Slack 5xx answers `slack_unavailable` and says that the DM may have been sent.
The DM sets `unfurl_links` and `unfurl_media` to false. Otherwise Slack would fetch a URL from the agent's text, which is a route out of a session with no internet access.
A session can send 10 DMs an hour (`slack_dm_limit`). The count uses the shared rate limit store (`checkSharedRateLimit`), so every replica sees it.
The DM header uses the session title that the person sees.
The Slack-thread prompt and the built-in skills now allow `talyn_slack_dm` when the person asks for a DM. Slack channels stay off limits.
The 40,000-character limit includes the session link that Talyn adds.
This is a backend and MCP change only. No client screen changes.

The targeted backend tests passed (`slackSessionDm`, `slackSessionReply`, `mcpSessionScope`, `mcpTools`).

## Next action in mobile session headers (2026-11-27)

The mobile session header pairs one next action with its status above the conversation.
The row hides when the keyboard opens or there is no next action.
**Session actions** includes transcript search, change counts, code review, and merge queue controls.
Archived sessions offer **Restore** in the menu. Threads keep the search button in the header.

All 280 targeted mobile tests passed. The mobile type check and ESLint passed.
A native device check remains pending.

## Android camera attachments (2026-11-27)

Both Android composers now open the system camera directly. The camera app manages its own permission.
Expo ImagePicker 58.0.10 checked for `CAMERA` even though Talyn removes it from the Android manifest.
The patch skips that check when the manifest omits `CAMERA`.
Android builds the picker from source because Expo's prebuilt library does not contain the patch.
The fix requires a new Android binary.

All 41 composer tests passed. The type, lint, release, and native profile checks passed.
Patch application and Android autolinking also passed. A device check for capture and cancellation remains.

## Hosted sandbox previews on mobile (2026-11-27)

Mobile sessions list the repository's preview ports under **Session actions > Preview**.
Talyn starts the run script when needed and waits for the port before it creates a one-time hosted link.
The phone opens the link after you confirm the preview host. A probe timeout lets the app keep waiting while the run script continues.
The ten-minute deadline covers all requests that prepare the preview.

## Composer defaults based on subscription usage (2026-11-27)

The new sandbox composer can default to Claude or Codex on web, desktop, and mobile.
It selects the other agent when every usable subscription for the preferred agent is at its limit.
The other agent must have a usable subscription with recorded usage left.
The readiness response uses stored usage so the composer can load without waiting for either vendor.
Manual agent and model selections take precedence over the usage-based default.

### 2026-11-27 — Repeated tests of code review reliability

The v6 and v7 comparison covers four PostHog pull requests, with two runs per variant and case.
All 16 runs completed without recorded unit errors. One Opus scorer call per run scores every candidate and its restatements.
The final score uses the same reply for the findings that survive the judge.
Mean recall after the judge rises from 48.2% to 50.7%. At minor and above, it rises from 47.5% to 48.2%.
These small gains need more runs. The change keeps the v7 reliability method.
Sonnet for parts and sweeps cuts cost, but loses recall on one completed case. The change adds no cheaper tier.
Two other Sonnet experiments failed at Claude rate limits. Their scores are excluded.
The full comparison and its limits are in `benchmarks/review-bench/FINDINGS.md`, with a CSV of all 20 runs.

## PR links for replacement sessions (2026-11-27)

A session on an existing branch now reuses an open PR link from a session in the same workspace.
The previous session can be archived. The PR must match the repository and branch.
This restores the PR list link before the replacement session pushes changes.
Generated branches do not inherit the link. An explicit PR selection takes precedence.
The backend supplies the link to web, desktop, and mobile through their existing responses.

## Image preview in PR descriptions, reviews and comments (2026-11-20)

Jovan asked to see a screenshot from a PR description without opening GitHub.
Why images did not show:
- GitHub stores a pasted image as `https://github.com/user-attachments/assets/<uuid>`. For a private repository that URL answers 404 without a github.com browser session.
- The web CSP allows images only from `*.githubusercontent.com`, so web blocked every attachment image, also for public repositories.
- Mobile turned a markdown image into a link and dropped `<img>` tags.
Backend (`services/githubAttachments.ts`):
- GitHub's `bodyHTML` has a signed `private-user-images.githubusercontent.com/...-<uuid>.png?jwt=...` URL for each attachment. The JWT expires after about 5 minutes.
- `GET /pull-requests/:id` (live `fresh.body`) and `GET /:id/description` replace attachment URLs in image positions (`![](…)`, `<img src>`) with the signed URLs. They call GitHub only when the body shows an attachment image.
- `/:id/description` signs too, because a merged or closed PR gets no live body (the live fetch returns open PRs only).
- The Reviews query now asks for `bodyHTML` on each node, and the decode signs each body.
- A signed body is for the response only. It is never persisted or compared, because the URL expires. Bare attachment links (videos) stay unchanged, because a person can click them after the JWT expires.
Clients:
- Web and desktop: `lib/imagePreview.tsx`. A markdown image is a button that opens a portalled full-size preview with "Open original". Escape is caught on `window` in the capture phase, so it does not also close the PR sheet. A broken image becomes a link.
- Mobile: `MdBlock` has an `image` node. A paragraph with images splits into text and image blocks. SVG stays a link, because React Native `Image` cannot draw SVG. `FullScreenImage` is shared with the message attachment viewer and has pinch zoom on iOS.

## Onboarding agent step: local option, sign-in events, quiet fleet faults (2026-11-19)

PostHog (6–19 Nov): 26 signups, 17 passed Connect GitHub, 14 reached "Connect your agent", 2 connected an agent there, 7 skipped, 3 started a session. `cloud_provider_connect_failed` fired 0 times in 45 days, so people abandon the Claude sign-in. They do not get an error.
Local option:
- The new `onboarding-local-agent` flag is fallback OFF and gated.
- With the flag on, the desktop agent step offers "Claude Code or Codex on this computer". The first session then runs locally (`runtime: 'local'`) on the known checkout, or on a folder that the person chooses.
- Web shows a hint with a link to the desktop app. Mobile has no change.
- The wizard reads `GET /features` itself, because `useSystemStatus` mounts only after onboarding.
- Events: `onboarding_local_agent_checked`, `onboarding_local_agent_chosen`, `onboarding_desktop_app_suggested_viewed` and `onboarding_desktop_app_suggested_clicked`.
- `onboarding_agent_option_selected` can have `agent: 'local'`. `first_session_created` has `runtime` and `agent`. `onboarding_completed` has `agent_mode`. `session_message_sent` has `runtime`.
Sign-in events:
- Each error answer of `/selfhosted/claude/complete` has a `code`, for example `signin_expired` or `scope_refused`.
- The server sends `claude_signin_completed` with `outcome` and `code`. Thus people who block PostHog in the browser are counted.
- `cloud_provider_connect_failed` has `error_code`.
- The new `cloud_provider_signin_abandoned` event has `via` `back`, `cancel`, `closed` or `timeout`, and `elapsed_ms`. It fires on web, desktop and mobile.
Fleet faults: a new user's first box (workbench 668a6ab3, 2026-11-16) waited for capacity (`no_capacity`). Then its host was out of reach (`host_unreachable`), so the config and wake requests answered 503.
- `GET /workbenches/:id/config` now answers the default config with `unavailable: true` when the fault is `fleet_unavailable` or `sandbox_waking`.
- `POST /workbenches/:id/wake` answers `{status: 'unavailable'}` for the same faults.
- TerminalPanel reads the config again quietly after 5 s, 15 s and 30 s, with no toast. `reportApiError` does not report those 503s.
- The fleet fault is not fixed here. It is a YAS issue.

## Child sessions and background subagents (2026-11-19)

Migration 0145 stores parent links and opt-in notifications. It backfills links from session tokens.
Normal parents get the existing session cards. Only opted-in turn completions wake them.
A stored claim permits at most one wake per child chat turn. The existing progress guard remains.
`talyn_list_thread_sessions` now also lists children for normal sessions.
Web, desktop, and mobile show a parent link and a Sessions started list behind `session-subagents`.
Claude processes can emit several results. The turn ends on process exit and uses the final result for follow-up work.
Usage totals keep the last cumulative result per process attempt. Separate attempts still add their costs.
The briefing and delegation skills allow background Agent calls. Long shell commands still use `talyn_run_background`.

## Subagent card details (2026-11-19)

The existing Subagent card now expands to its nested steps in web, desktop and mobile.
Claude task events supply activity, token count, tool count and elapsed time. Older transcripts keep the step count.
The `session-subagents` flag gates these additions and the running count. Its fallback is on.
A turn with open Agent calls adds a `subagents_stopped` note. A failure to add this note cannot block completion.
The briefing keeps the foreground rule. It directs long or separate work to a sub-session.

## Admin fleet: capacity from tunnel reports (2026-11-19)

Hosts with an endpoint under `.yas-tunnel.invalid` use their last report for the admin capacity view.
The list and detail routes mark this source as `report`. The Hosts page shows a source tooltip.
A stale report cannot accept work. A capacity of zero keeps its existing meaning: the limit is unknown.
Health, conditions, box counts and live metrics remain absent without a direct read.

The admin client factory refuses direct calls to these hosts with HTTP 409 and `host_not_dialable`.
Its error names the host and the yas control plane.
This covers metrics, drain, golden operations and direct sandbox calls.
Run lists keep their per-host degradation errors. Existing sandbox calls through the gateway keep their current path.

## DB pool: transaction queries the stall breaker could not see (2026-11-17)

**Incident.** At 13:25:44 UTC six owner-scope request transactions opened (GET /skills ×4, /cloud-providers, /github/status, one app boot). Their first `select "integrations"` and `select "pull_requests"` queries never settled. They stayed open for 24 minutes and the stall breaker never tripped, although it closed 38 stalled pool connections in the same 14 hours. With 12 lock transactions also open, the 20-connection pool filled from 13:45. Pool demand reached 305, and `dbWatchdog` restarted the process at 13:49:49. The in-flight registry also held owner-scope queries open for up to 10.5 hours, older than any transaction.

**Root cause, shown against real postgres-js 3.4.9** (`__tests__/dbTransactionStall.test.ts`, with a wire-protocol test server in `__tests__/helpers/fakePgServer.ts`):
- postgres-js gives each transaction a private queue (`index.js` `begin` → `scope` → `handler`). After any query with parameters (`describeFirst` with `prepare: false`, which is every drizzle query through Supavisor), the connection goes to the `full` queue. The next queries of the transaction wait in the private queue until a ReadyForQuery reaches `connection.reserved()`. A query there is never `active`, so the breaker, which starts its timer on `Query.active`, never times it.
- Nothing rejects that private queue. When the connection closes, `onclose` rejects only the `begin`. The queued queries wait forever, also after a breaker trip.
- On a ReadyForQuery that says "idle" while the transaction is open, postgres-js sets `connection.reserved = null` and gives the connection to the pool (`connection.js` `ReadyForQuery`). The queued query then waits forever. The next query runs outside the transaction, without RLS. This is the only client-side path we found that strands the first route query of an owner transaction with no trip and no close. That matches the incident exactly. We cannot confirm from our side that the pooler sent that ReadyForQuery.
- COMMIT, ROLLBACK and SAVEPOINT are tagged-template queries on the scope `sql`, not `sql.unsafe`. So they had no timer either: a COMMIT with no reply held its transaction (and the lock transactions' ROLLBACK after `maxHoldMs`) forever. `prReconcileSweep:tick` was open for 558 s, past its 300 s deadline.
- The 10.5-hour orphans are late queries: a request ended (GET /skills answers 500 when one `Promise.all` leg rejects) and its `fetchRepoSkills` kept calling `resolveAuth` on the ended scope. When the old connection is in `full`, postgres-js parks the query in the dead transaction's queue for good. These queries hold no connection, only a registry entry and a hung caller. When the connection is idle, the query runs on the bare connection, outside the transaction and RLS.

**Fixes (`db/stallBreaker.ts`, `db/client.ts`, `db/scope.ts`).**
- A query on a transaction or savepoint whose body has settled is rejected at once with `DbTransactionEndedError` (`DB_TRANSACTION_ENDED`) and never reaches postgres-js. The call site is still logged once.
- A transaction watchdog in the breaker covers what the query timer cannot. "stuck": queries of the transaction wait, none is active, and nothing moved for `DB_STALL_MS`. "commit": the body settled and COMMIT or ROLLBACK did not end the transaction in `DB_STALL_MS`. Both use the existing 135 s, which is the statement timeout plus the margin. The watchdog closes the connection if the transaction still holds it, rejects every waiting query, and rejects the `begin`, so the in-flight entries end. `withStallLimit(null)` (the boot migrator) turns it off.
- When a transaction has lost its connection without a close (`connection.reserved` is no longer its own), its next query is rejected with `DbTransactionLostError` (`how: 'released'`) before postgres-js sends it outside the transaction.
- When a `begin` settles, any query of the transaction that still waits is rejected. Before, a stall trip left them hanging.
- Owner-scope request transactions have an idle limit, `OWNER_SCOPE_IDLE_MS` = `DB_STALL_MS`. The longest single wait on another service below `ownerScope` is the 45 s fleet create, GitHub calls stop at 30 s, and no SSE route runs below it. The 10-minute sandbox resume, Polar and Slack routes are mounted before `ownerScope`. An idle owner transaction is closed, its writes roll back and the request fails. This is the client-side form of the 30 s `idle_in_transaction_session_timeout` that Supavisor drops. Lock transactions get no idle limit: they are idle for the whole tick by design, and `maxHoldMs` bounds them. They now label the breaker's log line with the lock name.
- A transaction's policy (label, idle limit) passes through `withTransactionPolicy` and applies only to that `begin`. A transaction opened from inside an owner request does not inherit it.

**Supavisor and the pool size (no change made).** The pooler is set to 30 server connections per user and database (400 client connections, `max_connections` 90). One backend uses at most 20 (`DB_POOL_MAX`). During a deploy overlap two backends can ask for 40, and any idle-in-transaction connection (each lock transaction for its whole tick, each owner request waiting on GitHub) pins a server connection. So in an overlap the pooler can run out first, and queries then wait in its checkout queue. This incident was not that case: our own 20 were full. Recommendation: raise the pooler pool size to at least 2 × `DB_POOL_MAX` (40), which `max_connections` 90 allows, or lower `DB_POOL_MAX` to 15. The larger cost is the 12 lock transactions that each hold a connection for a whole tick. That is a design follow-up.

**Not done here.** The route fixes (GET /skills and the other routes that hold the owner transaction across GitHub calls, and `resolveAuth` on an ended scope) are a separate change. The pool acquire deadline and `continueWithoutOwnerScope` in the 2026-11-10 note below were reverted the same day (a9fe293804, 4779ca080b), so a `begin` that waits in the postgres-js queue still has no deadline.

## PostHog Inbox: Talyn sets up the push in PostHog (2026-11-16)

**What.** "Set up push in PostHog" on the PostHog Inbox Connection tab. Talyn makes or rotates the webhook URL and creates the PostHog webhook destination itself, so the person does not copy a URL and a secret into PostHog. The manual path (#257) stays, for personal API keys without the scopes and for people who prefer it.

**PostHog API, read from PostHog's OpenAPI and source.** `POST/PATCH /api/projects/:id/hog_functions/[:id/]` (`hog_function:write`). On `$signals_report_ready` PostHog also needs `inbox:read` and Inbox viewer access (`INTERNAL_EVENT_READ_SCOPES`), and refuses a truthy `debug` input. The sub-template is `internal_destination` + `template-webhook`. A create copies `hog` and `inputs_schema` from the template, but not the input values, so Talyn sends them all. `secret_headers` is the template's encrypted dictionary input; PostHog answers `{"secret": true}` for it. `DELETE` answers 405; `PATCH {deleted: true}` is the delete, and a deleted function answers 404. Agent sources make PostHog stage a draft, but only for `destination` edits, so an `internal_destination` edit is live at once. The app path is `/project/:id/functions/:id`.

**Design.**
- Scopes: the Inbox OAuth grant now asks for `hog_function:read hog_function:write`. Old grants keep working; `pushSetupMissingScopes` lists the gap apart from `missingScopes`, so the connection does not read as broken.
- Setup order: mint, save in PostHog, then store. A 403, 5xx or missing scope leaves the old URL working. A failed store after PostHog accepted leaves an out-of-date error on the row.
- Rotate stays a rotate: it always rotates (it may be a leak), then updates the destination. A failure is stored in `posthog_destination_error` and shown, until setup runs again. A destination deleted in PostHog is forgotten, not re-created.
- Remove and disconnect delete the destination best effort, before the URL or the grant goes. Disconnect is bounded to 10 seconds. A destination PostHog did not delete keeps its id, so a later setup updates it.
- Setup, rotate sync and delete run one at a time per workspace on a replica, so a double click does not make two destinations.
- Migration `0140_posthog_inbox_destination` (idx 142; main skips idx 138).

**Not tested against a real PostHog project.** The request body comes from PostHog's source.

## PostHog Inbox rules, step 2: claims (2026-11-16)

**What.** A PostHog Inbox rule now claims the report in PostHog before its session starts. It attaches the session's pull request to the claim and releases the claim when the work ends without one. PostHog resolves the report itself when a linked pull request merges, so Talyn sends nothing on a merge.

**API, checked against PostHog's OpenAPI and MCP.** One endpoint does it all: `POST /api/projects/:id/signals/reports/:id/claim/` (`signals_reports_claim`). No `claim_id` starts a claim. `claim_id` resumes it, `pull_requests` adds PR URLs (additive, deduplicated), and `release: true` ends it. The answer is the report, with the claim id in `assignee.claim_id`. A 409 means another actor holds the report, the claim id is stale, or the status does not allow a claim. The claim needs `inbox:write`; adding pull requests also needs `task:write`. The release has no reason field. The state endpoint has `dismissal_reason: analysis_wrong`, but it suppresses the report and closes its pull request, so Talyn does not use it for an agent's judgement.

**Order.** Talyn's own link first (cheap, local, the guard against a second session), then the PostHog claim, then the session. No claim, no session.

**Releases.** `linkIsLive` already decides when the work ended (an archived or deleted session, a closed pull request). Two signals are new and PostHog-only: the agent's `TALYN_REPORT_NOT_FIXED:` last line, and a session in `error` for an hour. A deleted session clears the link's session id, so its claim is released after the 10-minute unattached grace.

**Why a sweep.** A session links its pull request on several paths (Create PR, the turn-end branch match, adoption). The sweep reads the link's work by structured ids, so it covers all of them. `pr:session` and the merge listener are the fast paths.

**Connection.** #256 gave the Inbox its own PostHog connection. `getPostHogInboxConnection` answers for both, and a grant without `inbox:write` and `task:write` reads as `reconnect` with the missing scopes, so the rules start nothing.

## PostHog Inbox step 3: push from PostHog (2026-11-16)

**What.** PostHog's webhook destination on `$signals_report_ready` now nudges Talyn, so rules act within seconds. The poller stays as a reconcile.

**What PostHog sends.** I read PostHog's webhook template and the sub-template from PostHog/posthog#135880. The default is `POST`, `Content-Type: application/json`, body `{"event": {...}, "person": null}`. `event.uuid` is the internal event uuid, and PostHog's retries repeat it. `event.properties` has only `report_id`, `report_url`, `priority`, `actionability`, `source_products`, `source_products_text` and `updated_at`. Users can add plain headers and encrypted "secret headers". PostHog retries 408, 429 and 5xx up to 3 times, with a 3-second timeout.

**Design.**
- A new inbound kind `posthog_inbox`, with one URL per workspace and PostHog project. It uses the same receiver, rate limits and size cap as the generic webhook.
- The adapter is a "nudge" adapter (`InboundNudgeAdapter`). It makes no facts from the body. `nudge` reads the report by id through `ingestPostHogReport`.
- The URL token is the credential. An optional `X-Talyn-Secret` secret header is required when the URL was made with a secret (the default). A stored secret that no longer decrypts refuses every request.
- The delivery id is the event uuid, else `posthog_inbox:<id>:<updated_at>`. The run key stays `posthog_inbox:<id>:<updated_at>` from the report Talyn read, so a push and a poll never both fire.
- A 404 or 400 from PostHog drops the request (200 to PostHog, `ignored` with a note). A 401 or 403 fails the request without a retry. Other errors retry through the inbound sweep.
- `last_push_at` is set only by a push whose report Talyn read, and never by a replay. It switches the poller to 30 minutes for 24 hours.
- The URL belongs to the workspace and the PostHog project (`external_account_id`), never to the PostHog Code `integrations` row. Every read of the connection goes through `getPostHogInboxConnection`, so a separate Inbox connection can replace the row later. `last_push_at` is migration 0137 (#240 holds 0136); expect to renumber at merge.

**UI.** The web and desktop PostHog Inbox Connection tab can make, rotate and remove the URL. It shows the URL and secret once, the PostHog steps, the last push and the requests (`WebhookDeliveriesList` now takes a source). The rule editor shows the push line. Mobile shows the push line read-only.

**Not tested against a real PostHog project.** The body shape comes from the PostHog source, not from a captured request.

## Keep box agents through quota holds (2026-11-16)

New session boxes and warm boxes include every agent with an account that does not need sign-in.
Temporary quota holds do not remove an agent from the box. Turn selection still avoids held accounts.
The fleet fixes its routes and credential policy at creation. A credential push cannot add a suppressed vendor.
Web, desktop, and mobile now offer a restart beside the chat input for boxes with one agent.
The existing restart transfers branches and uncommitted changes before it deletes the old box.
It waits for running turns. Running processes stop, and large ignored files can be excluded from the transfer.
Limit resume keeps checking the current box's recorded agents, including after a restart.

## Resume sessions after a credential refusal (2026-11-16)

Credential refusals now use the existing limit resume sweep and retry count, with at most eight retries.
Known usage resets set the wait time. Missing reset times use the existing retry delay.
Fresh credentials make matching reconnect waits due in the payer's workspace.
Web, desktop, and mobile show the wait and a cancel action.

## PostHog Inbox gets its own PostHog connection (2026-11-16)

**Why.** PostHog Inbox rules read reports through the PostHog Code connection. PostHog Code is retired, so its connect routes answer 410 for a new workspace. A new workspace could not connect PostHog for the Inbox.

**What changed.**
- The Inbox has its own `integrations` row (type `posthog_inbox`): an OAuth grant (`openid inbox:read inbox:write task:write`, one project) or a personal API key. It is not a cloud provider.
- The OAuth code moved to `services/posthogOAuth/core.ts`. PostHog Code and the Inbox share the client, the callback URL and `posthog_oauth_states`. The state row has a `kind` (migration 0138), and each completion refuses the other kind. So the client metadata document and `POSTHOG_OAUTH_REDIRECT_URI` did not change.
- Refresh stays single-flighted per row: the promise map is keyed by row type, and the Inbox has its own advisory lock name. The PostHog Code lock name did not change, so old and new replicas still exclude each other during a deploy.
- `getPostHogInboxConnection` keeps its shape. It takes the Inbox row first, in any state. Else it uses a PostHog Code row with `inbox:read` that PostHog has not revoked, or a PostHog Code key. The poller polls one row per workspace, the same one.
- A new connection clears the workspace's poller error and backoff, so the status does not ask for a reconnect for 30 more minutes.
- Web and desktop: the Inbox card connects, reconnects and disconnects on its own. Mobile shows the same state, read-only, with a link to the web.

**Not done.** The PostHog Code grant still asks for `inbox:*`. It can stop when PostHog Code is deleted (retirement step 2).

## Show Fleet accounts that need sign-in (2026-11-16)

Fleet status now reports any account that needs sign-in, with its name and ID. Healthy accounts remain available.
Turn errors name affected accounts and report known usage resets. Web, desktop, and mobile show reconnect notices and actions.

## Retire PostHog Code, step 1 (2026-11-15)

**Why.** PostHog Code confused users. It sat next to Claude and Codex as a third agent, but it cannot run sessions.

**What step 1 did.** The `posthogCodeRetired` flag (`posthog-code-retired`, break glass `POSTHOG_CODE_RETIRED`) gates the retirement. With it on:
- A workspace with no PostHog Code row never sees it on web, desktop or mobile. Its connect routes answer 410 `posthog_code_retired`.
- New work never falls back to it. The resolver keeps it only as the chosen default or the only connected provider. Code review units wait for the fleet. Quota failover stops at the other fleet agent.
- An existing connection keeps working and shows "PostHog Code is going away. Move your work to Claude or Codex."
- The connect banner and onboarding name only Claude or Codex.

**Fallback ON.** Nobody could create the flag in PostHog, so its fallback is ON. An outage or an absent flag keeps PostHog Code hidden for everyone. A `false` answer in PostHog brings it back for one account. `POSTHOG_CODE_RETIRED=false` brings it back for the deployment. Clients still read "features not loaded" as off, so they never hide a connection on a guess. The connect routes refuse on their own.

**Docs.** The public site no longer mentions the PostHog Code connection. The privacy and terms pages still name it, because existing connections still send data to it. Internal docs say it is retired.

**Loop default.** `emptyLoopInput` still defaults a new loop to PostHog Code. The web and desktop editors switch it to the fleet when a fleet agent is connected. The MCP `create_loop` tool now sets a task loop with no provider to the fleet while the flag is on.

**Step 2.** Delete the provider: the provider module, the code review spill, the quota failover hop, the loop provider option, the settings screens on all three apps and the flag. The list is in `ROADMAP.md`.

## Code review on ReviewBench (2026-11-13)

`benchmarks/review-bench/` runs the review pipeline as a [ReviewBench](https://github.com/review-bench/ReviewBench) reviewer image. It reuses the prompt builders, parser, dedupe key and judge matching. Only the order of the units is new. The pure helpers moved from `executor.ts` to `unitPure.ts`, so the bundle has no database code.

**Result.** On the 25-PR test set, Standard scores 66.7% high-severity grounded F1 at 100% precision (recall 50%). The leaderboard middle row is 67.2% F1 at 97.2% precision. Our judge was `gpt-6.1-sol` on a ChatGPT subscription, not the leaderboard's Claude judge, so the numbers are local only.

**The first 0% score was a harness bug.** Codex's `read-only` sandbox uses bubblewrap, which Docker does not allow. Every agent command failed and the reviewers saw only the diff. The container now runs Codex without its sandbox, and a unit whose commands fail for an environment reason fails.

**Prompt experiments did not generalize.** A counterexample pass plus a "second defect in the same workflow" sweep raised dev F1 from 62.9% to 70.3%. On the held-out PRs it fell from 73.7% to 58.8%, and the 25-PR total did not move. The production prompts are unchanged. The diff is in `benchmarks/review-bench/experiments/`. One finding moves F1 by about 2 points, so a prompt change needs repeated runs or the 219-PR corpus. See `benchmarks/review-bench/FINDINGS.md`.

## Sessions wait for CI through Talyn (2026-11-12)

**Symptom.** A PostHog/posthog session pushed, said "the background poll checks every 5 minutes", and its Background tab showed no jobs and no wake-ups. The agent waited with Claude Code's own tools: a blocked foreground `sleep`, then `Monitor`, then a background Bash loop of 14 polls. That kept the box awake and the turn open, and the person could not see the wait.

**Causes.**
- `session-ci-wait` was gated with fallback OFF, and PostHog project 459813 had no flag with that key. So every `until_ci` request got 403 `ci_wait_unavailable`.
- The always-loaded briefing (`talynBriefing.ts`) did not name wake-ups. Only `talyn-ci-triage` and `talyn-speed` did, and the agent loads them only for failing CI or a slow build. Claude Code also defers the `talyn` tools behind ToolSearch, while its own `run_in_background` and `Monitor` are always in view.

**Fix.**
- `sessionCiWait` is released: fallback ON, `availability: 'general'`. `SESSION_CI_WAIT_ENABLED=false` still turns it off.
- The briefing has a `## Waiting` section: `talyn_schedule_wakeup` with `until_ci` after a push, a timed wake-up for anything else, `talyn_run_background` for a command that outlives the turn, no waits with the agent's own tools, and load deferred `talyn` tools first. A test in `workbenchSkillPack.test.ts` pins it.
- Not done: a deny list for Claude Code's `Monitor` and `ScheduleWakeup` in session turns. The guest in YAS starts `claude`, so that change goes there.

## Session hover card in the sidebar (2026-11-12)

A sidebar session row used a native `title` tooltip. It waited about a second and showed two lines of text. Web and desktop now show a card with no delay (`components/workbench/SessionHoverCard.tsx`, a Radix tooltip with `delayDuration={0}`). The card shows the state, the full title, the repository and the branch with its base, and the pull request: title, compact CI pill, review pill, check counts, size and author. It then lists the session facts and the last-activity and start times.

The facts come from `packages/shared/src/sessionGlance.ts`, so the three front ends say the same thing: error, uncommitted and committed changes, background jobs and wake-ups, agent and model (catalogue label), sandbox state and source. The card mounts only while it is open, so a row does no extra store reads until someone points at it. `WorkbenchHoverCard` covers my sessions, thread children and loaded threads. `SpaceSessionHoverCard` covers space rows and adds who started the session. The card stays closed while a row is being renamed. The row and its diff counts lost their `title`, because a native tooltip would show on top of the card.

Mobile has no hover. A long press on a session row puts the same facts (`features/sessions/glance.ts`) in the action sheet's message. The detail screen's menu does not, because the screen already shows them.

## Background refreshes ran on a closed request transaction (2026-11-12)

**Symptom.** Settings → Repositories showed no sandbox size picker, and the Setup row stayed on "Loading the setup…". At 22:36 UTC the backend stopped answering. The DB watchdog then restarted it at 22:38.

**Cause.** Two places started work without waiting for it, inside the request's owner scope:

- `refreshInBackground` in `routes/repositories.ts`, which refreshes the sandbox-size and preview detection when the stored answer is stale (older than 6 hours).
- `refreshWebhookIndex()`, which the add-repository, PR, and space routes call without `await`.

AsyncLocalStorage gave that work the request transaction handle. Its queries ran after the transaction had ended. Production logged `owner scope used after its transaction ended` from `githubService.resolveAuth` and from `mergeSandboxSize` / `mergePreview`. The `UPDATE "repositories"` statements then waited on row locks until the statement timeout. The settings page sends three requests for each repository (sandbox size, preview, setup). Each request holds one of the 20 pool connections for its full duration. The pool filled: "pool demand 294 > max 20", with 17 owner transactions. Every route stalled, not only these. The `select "integrations"` reads that an index rebuild started at 20:09 were still open 2.5 hours later. That rebuild also checked other owners' access under the caller's RLS scope.

**Fix.** Both paths now call `runWithoutScope`. In `webhookIndex.ts` the call is in `build()` itself, because the index covers every owner and must never use one caller's RLS scope. `backgroundWorkLeavesOwnerScope.test.ts` pins both paths.

**Not done.** Each repository row still sends its sandbox-size request twice (once from the row, once from `RepoSandboxSize`). The page also sends all requests for all rows at the same time. Neither causes the hang, but both add load to the pool.

## Issue rules: Linear and GitHub Issues, phase 2 (2026-11-12)

Phase 2 of `docs/INBOUND_INTEGRATIONS.md`. A Linear or GitHub issue event starts a session (the default) or a task, and Talyn writes back to the issue. It is behind the `issueRules` flag (`issue-rules`, break glass `ISSUE_RULES_ENABLED`, fallback OFF, gated). The routes ask the caller; the engine and the Linear receiver ask the workspace owner. Migration `0132` (`external_issue_links`, `inbound_oauth_states`).

Vocabulary (`packages/shared/src/workflows.ts`):
- Two integrations, `linear` and `github_issues`, share `IssueEventFacts` and the events `issue_created | issue_labeled | issue_assigned | issue_status_changed | issue_commented | issue_updated`. The rate cap subject is `issue:<integration>:<externalId>`.
- Conditions: `connectionId` (Linear, required), `repos` (GitHub Issues), `teams`, `projects`, `statuses`, `priorities`, the label lists, `labelName`, `issueAssignee` (`talyn` on Linear, `me` on GitHub, `unassigned`, `people`), `issueAuthors`, `titleContains`, `bodyContains` (the description, or the new comment). A Linear comment's payload has no issue, so the adapter reads the issue from Linear and marks the gaps `unknownFields` when it cannot.
- Actions: `start_session`, `start_task` (`repositoryId: null` means the issue's own repository on GitHub Issues only), `issue_comment`, `issue_set_status` (`done` = Linear's first `completed` state by position, or GitHub "closed as completed"). One start action per rule. The start action carries `issueStartComment` and `issueDoneOnMerge`, both default on, only `false` stored.
- `effectiveWorkflowActions` adds an `issue_comment { afterStart }` after the start action. The engine and the retry sweep both run that list, so outcomes stay positional. When the start did not happen, the comment takes the start's code, so a parked start retries both.

Links (`services/inbound/issueLinks.ts`):
- The start action claims the issue before the dispatch; the partial UNIQUE on active rows refuses a second start with `issue_already_running` (a refusal code). The run's own claim counts as its own, so a parked retry reuses it.
- "Ended without a merge" is decided lazily, when the next event arrives (`linkIsLive`), from the task, the session and their pull request rows. A terminal task with no pull request, a session archived or deleted with no open pull request, a closed pull request, or a claim with no work whose run is not `pending_retry` and is older than 10 minutes, releases the issue. No archive or failure path has to remember the link.
- `inbound/onMerge.ts` listens to `pr:snapshot`. A merged or closed pull request finds active links by `pull_request_id` on the link, the task or the session (structured ids only). Merged: CAS the link to `done`, then a workflow run claimed on `(workflow_id, 'merge:<link>')` with event `issue_pr_merged` runs `issueMergeActions` (comment with the PR link, then done unless turned off). Closed: the link is `failed`. The retry sweep reads `issueMergeActions` for a run with that event.

Write-back (`services/workflows/issueActions.ts`) runs in the backend with the GitHub App token or the Linear app token. A vendor rate limit is `rate_gated`; Linear's is remembered per connection (`linearBlockedUntil`), so the next write-back on that connection waits too. Self-echo: the Talyn App bot on GitHub, Linear's app user id (`viewer.id`, stored at connect), and `our_comment_ids` on any link of the issue.

GitHub Issues: `sources/githubIssues.ts`, called from `processWebhookDelivery` beside the PR rules, above the refresh gate. `issues` moved to the slow lane, because its rules call GitHub. An `issue_comment` on a pull request is ignored there.

Linear:
- OAuth app with `actor=app`, PKCE S256, `prompt=consent`, scopes `read,write,issues:create,comments:create,app:assignable` (`app:assignable` is documented for agents: assigning an issue to the app sets its `delegate`, which the adapter reads). Tokens last 24 h and the refresh token rotates; the refresh is advisory-locked per connection and re-reads inside the lock, as in `mcpServers/oauth.ts`. `invalid_grant` records `reauthRequiredAt`.
- One app-level webhook, `POST /api/v1/webhooks/in/linear`. The receiver gained vendor routes (`InboundVendorRoute`): verify with the app secret before any database read, handle app messages (the `OAuthApp` `revoked` event marks the connection), then store one delivery per connection of that organization. An unknown organization answers 200 and is dropped, because Linear disables a webhook that keeps failing. `webhookTimestamp` must be within 60 s either way.
- Routes `routes/linear.ts`: status, connect (`returnTo` for mobile), disconnect (revokes), editor options (60 s cache), and the public callback. A Linear rule save checks the connection is the workspace's (`linear_connection_unavailable`).

Prompt: `buildInboundPrompt` gained text `fields` and an `issue` body label. The issue title, description and up to 10 newest comments are quoted in the fence. `{{issue.identifier}}`, `{{issue.url}}` and `{{issue.title}}` render inline only when they pass the identifier check.

Clients: Linear and GitHub Issues catalog cards (GitHub Issues only when GitHub is connected), the Linear connection section with "Also connect as an MCP server" (the existing MCP flow; a separate grant), and the issue rule editor in web and desktop. Mobile has the cards, the Linear status screen with native connect, and the rules list. Task links are `/open/task/:id`.

Not done or assumed:
- Linear's Issue webhook payload is not documented field by field. The adapter reads `labelIds`, `labels`, `assigneeId`, `delegateId`, `stateId`, `state`, `team`, `project`, `priorityLabel` and `updatedFrom` defensively; a field that is absent fails its condition.
- The `OAuthApp` revoked payload is documented only as fields (`oauthClientId`, `organizationId`). The handler reads `type: 'OAuthApp'` and `action: 'revoked'`.
- Write-back is not shown on the issue link anywhere in the UI. The run history shows it.
- An issue's work stays "running" while its session stays unarchived, even when nobody uses it.

## Webhook rules: inbound layer, phase 1 (2026-11-12)

Phase 1 of `docs/INBOUND_INTEGRATIONS.md`. A rule of the new Webhooks integration gets its own URL, and a request to it starts a session (the default) or a task. It is behind the `webhookRules` flag (`webhook-rules`, break glass `WEBHOOK_RULES_ENABLED`, fallback OFF, gated). The routes ask the caller; the receiver and the engine ask the workspace owner.

The shared inbound layer (`services/inbound/`), built so Linear, Sentry and Jira are thin adapters:
- Tables `inbound_connections` and `inbound_deliveries` (migration `0131`), backend-pool only. A generic connection belongs to one rule (`rule_id`, unique, cascade). Talyn keeps only the sha256 of the URL token, so it shows the URL once (on create and on rotate). The signing secret is encrypted.
- `adapter.ts` is the vendor seam: `verify`, `deliveryId`, `eventType`, `toFacts`, a rules-engine source and the flag. `adapters/webhook.ts` is the only adapter. The token is compared in constant time against the hash. `X-Talyn-Signature: sha256=<hex>` is optional, and a present but wrong one is refused. The delivery id is `X-Talyn-Delivery`, else `body:<sha256 of the body>`.
- `receiver.ts`: `POST /api/v1/webhooks/in/:connectionId/:token`, mounted before `express.json` with its own raw parser. 1 MB body cap (413), 120 requests a minute per URL and 600 per IP. 404 for an unknown URL and for the flag off, 401 for a bad token or signature. It stores, answers 200, and processes after the response.
- `process.ts` generalises `processSlackEvent`: claim CAS, `runWithoutScope`, 5 attempts. `sweep.ts` retries what a crash left and deletes deliveries 7 days after they arrived (`inbound_delivery_sweep` poller).
- `prompt.ts` `buildInboundPrompt` mirrors `buildSlackPrompt`. Identifier placeholders (`{{repo}}`, `{{webhook.delivery}}`, `{{webhook.received_at}}`) render inline only when the value is one token of identifier characters, 200 characters or fewer. Otherwise they move into the fence. `{{payload.<path>}}` never renders inline. The body is quoted up to 16 KB, with a note outside the fence when it was cut.

Rules engine:
- `webhook` is a `WorkflowIntegration` with one event, `webhook_received`, and one condition, `payloadMatches` (`{ path, op: equals | contains | exists, value? }`, ANDed, dot paths with indexes). `workflowMatches` also requires the rule id to equal the facts' `ruleId`. The rate cap subject is `webhook:<ruleId>`.
- A run row stores webhook facts WITHOUT the body (`storedFacts`), because a body can be 1 MB and the run history reads `facts`. The retry sweep reads the body again from `inbound_deliveries` by `deliveryRowId`, and gives the run up when the row is gone.
- `start_task` is new and inbound-only: `createCloudTask({ type: 'code_writing', source: 'workflow' })`, so the box gate, the unattended deferral and the attribution are unchanged. `start_session` on a webhook rule needs a repository (the validator refuses `null`).

Routes: creating a webhook rule writes the rule and its connection in one pool transaction (`createWebhookRule`), because the connection table has no grant for the scoped role and points at the rule. The answer carries `webhook: { connectionId, url, signingSecret }` once. `routes/workflowWebhooks.ts` adds `GET /workflows/:id/webhook`, `POST /:id/webhook/rotate`, `GET /:id/deliveries` (no body), `GET /:id/deliveries/:deliveryId`, and `POST /:id/deliveries/:deliveryId/replay` (`<orig>:replay:<n>`, so the run claim is fresh). Rotate also repairs a rule that lost its connection. The URL uses `TALYN_PUBLIC_API_URL` when set, else the caller's host. Set it in production, because the MCP tools call over loopback.

Clients: a Webhooks catalog card and rules page in web and desktop, with the payload test editor, the start forms, a once-only URL dialog, a URL section with Rotate, and a Requests list with Replay. Mobile shows the card and the rules list with the toggle and "Edit on the web". MCP `create_workflow` returns the URL once. Docs: `integrations-webhook.md`.

Not done:
- No "require a signature" setting: a sender that signs cannot stop an unsigned request that has the URL.
- Deliveries do not update live. There is no WebSocket event for them, so the list loads on open and after a replay.
- `IssueEventFacts` and `ErrorEventFacts` are not added yet. They belong to phases 2 and 3.

## Bill boxes on measured memory (2026-11-12)

A posthog/posthog session boots as Large (12 GB, 6 vCPU, weight 2). Compose-file detection sees ClickHouse and Kafka and picks that size. But a session uses about 1.5 GB, so the user paid two box-hours for each hour of a box that used an eighth of its memory. The box still boots at the detected size, so a session that starts the full stack has room. The bill now follows the memory the box uses.

The rule (`billedSizeFor` in `packages/shared/src/pricing.ts`):
- Take the smallest of Standard, Medium, Large and X-Large whose memory holds the box's `memUsedMib` (the VMM's resident size). If none holds it, X-Large.
- Never bill above the booted size. A Small box always bills Small, because Small and Standard differ only in CPU.
- An unknown, zero or non-finite reading bills the booted size, which is the old bill.

How the sweep applies it (`UsageSweep.resizeIfNeeded` in `services/billing/usage/sweep.ts`):
- Each minute, for each running box it read, the sweep compares the measured size with the open interval's size. A heavier size splits the interval at once.
- A lighter size splits only after five lighter ticks in a row (`DOWNSIZE_AFTER_TICKS`). The sweep reads memory once a minute and cannot see a peak between two reads. Five minutes stop a build whose memory drops for a moment from billing small, and they limit interval churn. The move goes to the heaviest size the lighter ticks measured. An equal, heavier or unknown tick resets the count. The count is in memory, so a deploy only delays a move down, which bills the higher size.
- A split closes the interval with `end_reason` `resize` and opens the next one at the same instant, with the same owner, payer, workspace and subject. The split point is `max(billedThrough, now - 60 s)`: the minute since the last charge bills at the new size, and a stale cursor never reprices more than one minute. The new interval starts where the close actually ended, so a charge that moved the cursor in between cannot make two intervals overlap. `end_reason` is plain text with no CHECK, so no migration.
- No split when the box reports no memory figure, or no resources to name its booted size.
- An interval the sweep opens for a running box with none starts at the measured size.
- Each split is a `usage_resize` debug-bus event (sandbox id, from, to, `memUsedMib`) and counts in `SweepResult.resized`.

What the hooks do: `meterBoxOpened` still opens at the booted size, but `insertOpenInterval` does nothing while an interval is open, so a hook only opens on boot, wake, a payer change or a move to a new box. The next sweep then corrects the size: up at once, down after five minutes. The hooks and the sweep do not fight.

What reads the size: the box gate's `size_requires_pro` check uses the REQUESTED size, and the concurrent-box count counts open intervals, so a split changes neither. The usage report and the admin console show the billed size of each interval, which is correct. The Insights box count skips intervals that ended with `resize`, so a resized box counts once. The admin console's "started" count still counts each segment.

Not covered:
- CPU is not billed on its own. A Large box that uses 1.5 GB and all six vCPUs bills Standard.
- The fleet still reserves the booted size for host capacity. A light Large box still takes Large room on the host, so this change moves margin from us to the user on those boxes.
- `memUsedMib` is the VMM's resident size. Pages the guest touched and freed can stay resident until the balloon takes them back, so a box can bill a step higher after a peak until that happens.

The copy says it in each app (web Billing and the size picker, desktop Plan and usage, the mobile size sheet) with `MEASURED_BILLING_NOTE`, and in `docs/billing.md` and `docs/sandboxes.md`.

### Peak memory and cost in the admin console (2026-11-12)

The admin console's billing card now shows, for each workbench and task, the peak memory and what it cost.

- `usage_intervals.peak_mem_used_mib` (migration 0133) holds the highest `memUsedMib` the sweep read for the interval, in whole MiB (rounded up). NULL means no reading yet.
- The sweep raises the peak of each running box's open interval in one `UPDATE … FROM (VALUES …)` per tick (`raiseIntervalPeaks`). It never lowers a peak and never writes a closed interval. A failed write is a `usage_peak_failed` debug-bus event and does not stop the sweep, because the peak is shown, not billed.
- An interval the sweep opens, or the next interval after a resize, starts with the reading of that tick. The interval that a resize closes keeps its own peak. An interval that a hook opens has no peak until the next sweep.
- `GET /admin/users/:id/billing` returns `subjects`: up to 25 workbenches, tasks and review units with intervals that started in the last 30 days, newest first. Each row has the title, the interval count, the peak memory over all intervals, the heaviest billed size, the box-hours and the cost. Each interval and open box also carries `peakMemUsedMib` and `costMicros`.
- The cost is `billedWsec` at the box-hour list price (`costMicrosForWeightedSeconds`). It does not subtract included hours, so it is not what the user paid in cash.
- Peak memory is sampled once a minute. A spike between two reads does not show.

## Slack channel rules run on app and bot messages (2026-11-12)

A channel automation on #alerts-warehouse-sources never ran. Every message there comes from the incident.io app, and the Slack source adapter dropped every message with a `bot_id` or the `bot_message` subtype.

Changes:
- `slackFactsFromEvent` accepts app and bot messages. `isChannelRuleMessage` is the cheap check that `onChannelMessage` runs before the install read. The author is the message's bot user, or its `bot_id` when Slack sends no user (a legacy integration or webhook).
- Talyn's own messages stay out: the bot user id, plus the install's `app_id` on the message or on `bot_profile`. Without this, a rule could answer itself.
- `slackMessageText` reads the whole message. For a bot, Block Kit blocks replace `text`, which is only a fallback. Attachments are added for every message. Buttons, images and dividers are skipped. A person's rich text blocks are not read, because `text` already has the same words. The facts, `textContains` and the quoted Slack text in a session prompt (rules and personal triggers) all use it.
- The personal triggers did not change: a bot still cannot mention Talyn or DM it to start a session.

The per-channel rate cap (`maxRunsPerPrPerHour`) is the guard against a noisy bot. The `linked` author setting excludes bots, because a bot never has a Talyn link.

## Session boots cancelled on a busy host (2026-11-12)

At 12:15 UTC nine posthog/posthog sessions on scaleway-1 ended with "The sandbox was lost. Retry to start a new one." No box was lost. None of them booted.

What happened:
- Eleven sessions asked for a box within 23 seconds. The same host started a posthog repo layer rebuild at the same time, because `pnpm-lock.yaml` changed. Staging a box usually takes about a second. Here it took 8 to 31 seconds, longer for each box in the queue.
- A session's create is synchronous in fleetd: the boot runs inside the request, on the request's context (`sandbox_create.go`). Talyn sent it with the 20-second default timeout. When Talyn gave up, fleetd cancelled the boot (`context canceled`).
- Talyn read the timeout as "unreachable" and sent the create again with the same id. fleetd answers an id it knows with that id's record, here a failed one. Provisioning went on, and the first call to the box answered "not found", which `userFacingError` shows as a lost sandbox.

Two changes:
- `createSandbox` waits `CREATE_TIMEOUT_MS` (45 s). fleetd allows a boot 30 s (`BootTimeout`, staging included) and the gateway waits 30 s for a host, so the fleet's own answer now arrives before Talyn cancels.
- `createWaitingForCapacity` treats a failed boot as a reason to try a new id: a failed record that is not queued, or fleetd's 400 `sandbox did not boot`. It pauses `firstDelayMs`, moves the row to the next id (the move the lost-queue path already used, now one helper) and creates again, at most `PROVISION_BOOT_RETRIES.max` (2) times. After that the session fails with "The sandbox did not start: <fleet reason>". The failure is returned, not thrown, because the row is on a new id by then and `failProvision` writes only for the id it is given.

Not done: the YAS side. A layer rebuild and many box stages share the disk with nothing to share it fairly. A lower I/O priority for rebuilds, or a limit on parallel staging, belongs in YAS.

Running these suites locally needs `TMPDIR` set to a writable folder when the shell is sandboxed. The pglite template lives in `os.tmpdir()`, and a blocked write there fails every suite with `ErrnoError 20` before a test runs.

## Release notes split between desktop and mobile (2026-11-11)

Mobile changes showed in the desktop and web "What's new" modal. `surfacesForScope` mapped every scope except `desktop` and `web` to both forks, so `feat(mobile)` commits counted as desktop and web.
- `ReleaseSurface` has a third value, `mobile`. `RELEASE_SURFACES` lists all three, and the backend validates against it.
- The `mobile` scope maps to `['mobile']` only. Mobile is never a default: other scopes still map to desktop and web.
- The generator prompt tells the model to keep mobile highlights apart. The model adds `mobile` to a desktop or web change only when the mobile app clearly shows it.
- Old desktop builds need no change: they filter by `surfaces.includes('desktop')`, so a mobile-only highlight never shows there.
- The mobile app has Settings → About → What's new (`app/settings/whatsNew.tsx`). It shows only `mobile` highlights, and heads each release by date, because the release version is the desktop build number.
- **Not covered:** rows published before this change keep their old surfaces. Mobile items in them stay on desktop and web, and are not on mobile.

## Integrations area and rules (2026-11-11)

Steps 1 to 4 brought connections, rules, and runs into one Integrations area.
- Rules use the `integration` field. The vocabulary covers GitHub and Slack.
- One rule engine uses GitHub and Slack adapters in `services/workflows/sources/`.
- Slack channel rules use the `slackChannelRules` flag.
- The Slack connection reports `canReply` from the `chat:write` scope. A channels route lists channels the bot joined.
- Web, desktop, and mobile show Integrations in place of Automations.
- MCP tools and public docs now describe integration rules and scheduled rules.

## Sessions can wait for CI (2026-11-11)

A session that pushed had only a timed wake-up, so the agent guessed how long CI takes. A short guess woke the box to find CI still running. A long guess lost time after CI finished. Now `talyn_schedule_wakeup` takes `until_ci` and `head_sha`, and Talyn sends the turn when CI settles. This is the session form of CI park (below). A session needs no suspend or resume, because its box sleeps when idle and a wake-up turn wakes it. Behind the `session-ci-wait` PostHog flag (`sessionCiWait`, fallback OFF, `availability: 'gated'`, break glass `SESSION_CI_WAIT_ENABLED`), asked against the workspace owner when the wake-up is scheduled. With the flag off, the request gets 403 `ci_wait_unavailable` and the skills tell the agent to use a timed wake-up.
- **A CI wake-up is a wake-up row** with `ci_pull_request_id`, `ci_head_sha` and `ci_pr_head_at_schedule` (migration `0129`, partial index on scheduled CI rows). `wake_at` is the latest time it fires (default `CI_WAKEUP_DEFAULT_WAIT_SECONDS`, 3 hours). It needs the session's linked, open pull request. `head_sha` must be a full commit id; the default is the head Talyn knows. A new CI wake-up cancels the earlier scheduled ones in the same chat, because after another push they would only report a moved head.
- **Firing** (`backgroundSweep.ts`): the `pr:checks` listener reads only the pull requests that a flush touched, and the 30 s background sweep reads every scheduled CI row. Both use `decideCiWakeup` (`ciWakeups.ts`) and the `settledOutcome` that CI park uses (moved to `services/ciSettle.ts`). A head equal to the head at schedule time is the stale value from before the agent's push, not a moved head. Neither path fires while the chat runs a turn, because the agent is awake. When `wake_at` comes first, the due sweep fires it, and the outcome is read at fire time (a settled result, else `timed_out`). The claim is the usual `scheduled → fired` CAS, so a race sends one turn.
- **The turn** says the outcome: passing, the failed required checks, the new head, timed out, merged or closed. The message `trigger` carries `ci: <outcome>`, so the clients show "CI passed: <reason>" and older clients still show "Woke up: <reason>".
- **Clients** (web, desktop, mobile): the chip and the Background tab say "Waits for CI on <sha>" and the latest time. On web and desktop, the sidebar state is `waiting_ci` (an hourglass), between merged/closed and the PR's other states.
- **Skills:** `talyn-ci-triage` step 8 and `talyn-speed` tell the agent to use `until_ci` after a push, and to fall back to the proxy wait or a timed wake-up when the call fails.
- **Not covered:** a repository with no CI never settles, so the wake-up fires at its latest time as `timed_out`.
- Analytics: `session_ci_wakeup_scheduled` and `session_ci_wakeup_fired` (with `outcome`) through `captureWorkspaceEvent`.

## Split view: several sessions side by side (2026-11-11)

Web and desktop can show up to four sessions at once, each pane a session's transcript and composer, so a person can watch and prompt several agents without switching pages. Behind the `split-view` PostHog flag (`splitView`, fallback OFF, `availability: 'gated'`, break glass `SPLIT_VIEW_ENABLED`), in `ACCOUNT_FEATURE_FLAGS` so `GET /features` answers it. Drawing only: the panes call the same session routes as the session page, so nothing server-side is gated. Released to every account on 2026-11-11: the PostHog flag serves everyone, the fallback is ON and `availability` is `'general'`, so the release notes now announce it.
- **Route `{ view: 'split' }`** (`/split` on web; persisted like any route on desktop). The panes are NOT in the route: `stores/splitView.ts` keeps them in localStorage (`talyn:split-view`), and the pane rules (max 4, the oldest pane makes room, move, parse, grid shape) are in `packages/shared/src/splitView.ts` so web and desktop agree.
- **Focus is the split store's own, never `selectedWorkbenchId`.** `selectWorkbench` navigates to the session page (the subscription in `installNavigation`), so using it for pane focus would leave split view. A consequence: a turn that finishes in a pane is marked unread for a moment, and the pane's `ChatView` clears it on the status change, as it does on window focus.
- **Only the focused pane's composer takes focus.** `Composer` and `ChatView` take `autoFocus` (default true); off, the composer neither grabs the caret on open nor answers ⌘L. Without it every pane's composer fought for focus and ⌘L went to whichever mounted last.
- **Panes reuse the session page's parts**: `StatusBanner` and `ChatView` are exported from `WorkbenchView`. Desktop shows a banner instead of a composer for a local session on another device; moving it needs the folder picker on the session page.
- **Ways in:** the Split view sidebar item and palette entry, the header button on a session, Open in split view on a sidebar row's menu, ⌘/Ctrl-click on a row, and, while in split view, a plain click on a row adds it as a pane. An archived session's pane closes; a teammate's session is fetched like the session page does.
- **Not on mobile** (a phone has no room for two transcripts), and no public docs yet while the flag is gated. Both are in `ROADMAP.md`.
- Analytics: `split_view_pane_added` with `source`.

## Onboarding agent step: Claude or Codex is required (2026-11-11)

A PostHog investigation of sign-ups that never connected an agent found four causes. Each now has a fix in web, desktop and mobile.
- **Agent step.** Where the fleet is offered, onboarding shows only Claude and Codex, and Next needs one of them. PostHog Code stays in Settings. Where the fleet is not offered (`GET /cloud-providers` has no `selfhosted` entry), the PostHog Code path stays so that user is not trapped. The step draws nothing until the provider list arrives, so PostHog Code does not flash at a fleet workspace. Mobile loses the "Skip for now" button unless the sandbox is unavailable (`agentStepSkippable`). Each step with a disabled Next now says what is missing.
- **PostHog Code OAuth was never counted.** The flow ends in a browser redirect, so no client saw the result. The OAuth callback now fires `cloud_provider_connected` (`provider: 'posthog_code'`) from the backend through `captureCloudProviderConnected`. The API-key path still fires from the client, so there is no double count.
- **Codex region error.** The desktop sign-in maps OpenAI's 403 `unsupported_country_region_territory` to "OpenAI does not offer ChatGPT sign-in in your region. Connect Claude instead." The renderer strips the Electron `Error invoking remote method` prefix (`ipcErrorMessage`). Web and mobile do not start this flow: web takes a pasted `auth.json`, mobile finishes on a computer.
- **GitHub step.** The status check ran only on window focus, so a return from the browser that fires no focus event left "Not connected yet" for good. `useGithubConnection` now takes `pollMs`, and the wizard re-checks every 4 s until GitHub connects. Not proven as the cause of the one reported case. Other candidates, not changed: `pendingOAuthStates` in `routes/github.ts` is an in-memory map, so a deploy or a second replica inside the 10-minute window gives `invalid_state` on the callback page; and the token map in `services/github.ts` is per process. Mobile already refreshes on its deep-link return.

## CI park: pause fleet fix runs while CI runs (2026-11-11)

A fleet fix run kept a large box awake for 228 minutes, 52 of them in `sleep` calls waiting for PostHog/posthog's 40-minute CI. Now a run can end its turn after a publish, and Talyn suspends the box and resumes the same conversation when the checks settle. Behind the `ci-park` PostHog flag (fallback OFF, `availability: 'gated'`, break glass `CI_PARK_ENABLED`). The flag is not on anywhere.
- **One decision, stamped.** `createCloudTask` asks the flag once, against the workspace owner, for a `pr_response` task with a PR on a `selfhosted` env, and stamps `metadata.ciPark`. The executor and the poller read only the stamp, like `internetAccess`. With no stamp, dispatch is byte-identical: no `ephemeral` key, so the default `true` stays, and the same prompt.
- **The backend owns the prompt.** The clients build the fix prompt, so the fleet executor applies `withAwaitCiRule` to a stamped run at dispatch. It replaces the "wait for CI" loop line and appends the CI WAITING rule, so a template that drops `{{loopRules}}` still gets it. The stored prompt does not change, so a quota failover to PostHog Code sends today's prompt. `GET /features` does not carry the flag: no client draws anything from it.
- **New status `waiting_ci`**, active (`TASK_STATUS_TERMINAL.waiting_ci = false`). Deviations from "active": `countPendingTaskBoxesQuery` leaves it out (the box is asleep, a wake goes through the gate); the generic poller still polls only `in_progress`; `PATCH /tasks/:id` refuses it (only the poller parks); stop accepts it, and the fleet provider's cancel deletes a stamped run's box instead of cancelling its task (a non-ephemeral box only goes idle on a cancel).
- **The sentinel** is `TALYN_AWAIT_CI: <sha>`, with the `parseNeedsHumanSentinel` rules. The needs-human sentinel is read first. A box runs several turns in one event ring, so the final text is scoped to the current fleet task, after its `task_started` marker (`eventsOfTask`). Without that, a resumed turn that said nothing re-read the previous turn's sentinel.
- **Park** (`selfHosted/poller.ts` `settleTurn` + `ciPark.ts` `parkForCi`): writes `metadata.awaitCi` first, then a CAS `in_progress → waiting_ci`, so the sweep never sees a parked row without its state. A failed suspend still parks: the 10-minute idle timeout suspends the box, and the meter sweep closes the interval. Six parks at most. A turn that does not park is finished and its box deleted.
- **Wake** (`ciPark.ts`): the `pr:checks` listener and a 60 s sweep (`ci_park_sweep` on the debug bus, `guardCrossReplica`). The claim is a CAS from `waiting_ci` with the park's token. The gate is `checkBoxGate` as unattended work, not `withBoxGate`: the resume is a long HTTP call and the lock path would hold a pool transaction across it, so losing a race on Free costs one box. A claimed wake marks `awaitCi.wakingAt`, and the poller leaves the parked task alone for 15 minutes so it does not re-park on the old turn.
- **Merge queue:** fix state `waiting`, live like `active`, and `submitHeldForRun` does not release on silence while it waits.
- **Release scope** is `ci-park`, not `fleet`. A gated flag withholds every highlight with its scopes, and `fleet` would hide every released fleet note.
- **Not verified on a real box:** that the fleet guests advertise the `tasks` capability (a `tasks_unsupported` refusal finishes the run), and that the resumed pi session really continues the conversation after a rootfs suspend. The resume sends the system prompt and the model again.
- Analytics: `task_ci_parked` and `task_ci_woken` through `captureWorkspaceEvent`. A run finished by the sweep (PR merged or closed, box lost) sends no task outcome event.

## DB pool: four fixes after the pool filled (2026-11-10)

The pool diagnostics below showed where connections were wasted. Four changes, one commit each:
- **Webhook fast lane.** The worker ran a whole batch of up to 32 fast deliveries at once. A semaphore (`FAST_LANE_MAX = 8`) now bounds it. The batch still waits for all of them before the next read.
- **`requireWorkspaceAccess`** ran two selects on the same workspace row. It now runs one, with the same 404s.
- **PR routes and GitHub.** `GET /pull-requests/:id`, `POST /pull-requests/:id/refresh` and `POST /repositories/poll` waited on GitHub with the owner-scope transaction open, idle in transaction. `runWithoutScope` alone does not help: the request transaction stays open until the response ends. The new `continueWithoutOwnerScope(req, fn)` in `middleware/ownerScope.ts` commits the scope, then runs `fn` on the pool. Use it only after the handler has proved ownership, and keep every write keyed by the proved row, because RLS does not filter it. Do not query after it returns: the scoped handle is closed. The two PR routes build their response in a new short owner scope, so RLS filters the response as before.
- **Acquire deadline.** postgres-js has no acquire timeout. `instrumentEgress` now cancels a pool query or `begin` that is still in the postgres-js queue after 10 s (`DbAcquireTimeoutError`, code `DB_POOL_ACQUIRE_TIMEOUT`). It never cancels a started query (that sends a server cancel) or a query in a transaction. It also leaves alone a query that postgres-js opens a new connection for. A cancel there skips the query, so the new connection never reports open and stays stuck until `max_lifetime`. The pool handler tells the cases apart: it returns undefined when it queues a query and the connection when it opens one. When a connection closes, postgres-js opens it for the head of the queue, so the queries queued at that moment lose their deadline. A check against real postgres-js and a silent TCP server confirmed it: the queued query failed at 10 s, and the connecting one failed at `connect_timeout`.

## Private connector read: retry and cache (2026-11-10)

From 14:40 to 14:48 UTC, Railway's edge answered 429 to calls from the backend to the fleet control plane. Every session start reads the workspace's private connector, so one 429 failed the start with "Private routes are rate limited".

`sandboxPolicyForWorkspace` now reads the connector through `connectorForPolicy` in `services/selfHosted/privateRoutes.ts`. A throttled read retries twice. It waits `retryAfterMs` or 1 s, each wait capped at 5 s, 10 s in total. Writes never retry. The result, including "no connector" (404), stays in process memory for 60 s. If a fresh read then fails with a throttle, a capacity error, a 5xx or a network error, the entry is used when it is at most 10 minutes old, and the code logs one warning. A 4xx other than 404 is never masked.

`startPrivateConnector`, `replacePrivateRoutes` and `deletePrivateConnector` drop the entry before and after the call. A read that started before a write is not stored (`connectorWriteEpoch`). The `workspaceId` check runs on every use. The routes in `routes/workspaces.ts` and the MCP reads still call `getPrivateConnector` live.

## DB pool diagnostics (2026-11-10)

On 2026-11-10 the 20-connection pool filled between 10:39 and 10:54 UTC. The loops wedged, every request waited, and `dbWatchdog` restarted the process. No query logged a statement timeout, and nothing could say what held the connections. Now the backend keeps an always-on in-flight registry (`db/inflight.ts`): each awaited query until it settles (operation and table only, never values), each open owner-scope transaction (labelled `METHOD /path`, no query string) and each advisory-lock transaction (by lock name). `instrumentEgress` now also wraps `begin` and `savepoint`, because postgres-js gives each transaction its own `sql` object. Before this, no query inside a transaction passed the meter, so the Debug panel's DB tiles now count request queries too. `services/dbInflightReporter.ts` runs every 15 s. It logs `[db-inflight]` lines for entries open over 30 s (then at most once a minute each, 15 lines and a "+N more" line per tick), and it warns when pool demand (pool queries plus open transactions) is above `DB_POOL_MAX`. The watchdog logs a summary on each failed probe and dumps the 15 oldest entries of each kind before it exits. A note on the warning: postgres-js can pipeline pool queries on a busy connection, so demand above the max is a strong sign of queueing, not an exact count.

## Marketing pass: sessions first, Conductor Cloud users (2026-11-10)

Tom asked for a marketing pass that moves the site towards Conductor's positioning and away from PR management.
- **Conductor is joining Meta** (announced 2026-11-04). Conductor Cloud goes read-only on 2026-11-13 and shuts down on 2026-11-20. Local Conductor gets fixes until early 2027. Its home page had become "Run a team of coding agents in the cloud" on Firecracker microVMs, so it was the closest competitor. `/compare/conductor` is now a guide for moving off Conductor Cloud, and the hero badge links to it through `hero.announcement` in `lib/content.ts`. Set that to null once the shutdown has passed.
- Talyn already reads `conductor.json` and `.conductor/settings.toml` and sets the `CONDUCTOR_*` variables (`packages/shared/src/workbenchConfig.ts`). That is the main claim on the page.
- The Devin, Cursor, Codex cloud, T3 Code and Graphite pages said "mission control for the pull requests you already have", and also no local worktrees, no Slack and no public API. They now lead with sessions. The competitor facts and the `updated` dates did not change.
- The feature menu order is set by `FEATURE_ORDER` in `lib/features.ts` (agents, then automation, then PR work). `/compare` shows "Cloud coding agents" first.
- **PostHog findings (90 days, filtered).** Datacentre link scanners made about 35% of raw visitors and most Windows download clicks. 1,174 real visitors, 95% see only `/`, and half stop just below the hero. 31 sign-ups, about 1 in 3 attributable to a marketing visit. Active users use auto-keep, PR fixes and the merge queue. Almost no external user has used sessions or threads yet, because those features are new.
- Heatmaps and dead-click capture are now on in `lib/analytics.ts`. The proof strip below the hero answers "will it merge without me asking" in place of the macOS signing note.

## PostHog on mobile (2026-11-10)

Tom's call: the mobile app now has PostHog product analytics, session replay, and error tracking, like web. This reverses the MVP rule of no analytics or replay SDK.
- Official SDK only: `posthog-react-native` and `posthog-react-native-session-replay`, plus the Expo peers `expo-application`, `expo-file-system` and `expo-localization`. A new native build is required.
- `src/lib/analytics.ts` ports web's guarded helpers. No `EXPO_PUBLIC_TALYN_POSTHOG_KEY` means nothing is sent. The root waits up to 1.5 s for init, so the saved opt-out (AsyncStorage) is read before the first event and touch autocapture wraps the tree without a remount.
- Replay is not masked (text, inputs, images, and sandboxed views show), records no console logs or network requests, and is off in development. Exceptions go through the shared drop and tag rules, like web `before_send`. `RowBoundary` reports what it catches.
- Screens are `$screen` events named by route pattern (`/pulls/[id]`). Touch autocapture reads component names and test IDs only, because text children and accessibility labels can hold titles.
- Events reuse the web names and keys. The PR detail and code review screens were being edited in parallel, so `code_review_started` and the PR events there are a follow-up.
- Apple tracking stays false. Store privacy answers must declare analytics, diagnostics, and the user ID before submission.

## Mobile app aligned with web (2026-11-09)

An on-device review of `apps/mobile` found it looked and worked like a form, not like Talyn. This session rebuilt it to match web and added the features a phone needs.
- **Live updates never worked on Android.** React Native sends `Origin: https://<api host>` when the app sets none, and the WS upgrade gate destroyed the socket. The app now sends an empty Origin (allowed for native clients), and the server also accepts its own host as an origin (`isOwnHost`). Before this, every screen showed stale data.
- **The store marked every entry stale on every socket event**, which kept a "Stale data" banner up and locked the composer on busy repos. Invalidation is now per id, refetches are silent and coalesced, and data stays on screen.
- **Navigation is a drawer that mirrors the web sidebar**, not bottom tabs. Home is the new-session composer, as on web. Pinning every page above Settings left no room for sessions on a phone, so only the pull request lists stay pinned.
- **Edge-to-edge Android does not resize for the keyboard.** A disabled `KeyboardAvoidingView` with `behavior="padding"` writes `paddingBottom: 0` over its own style, and the reported keyboard height leaves out the navigation bar. The inset now comes from the keyboard's `screenY`.
- New: Markdown chat, tool rows, plan approval, stop, and image attachments.
- The client added session menus, PR actions, code review, changes, diffs, jobs, and history.
- It added spaces, integrations, usage, agents, insights, and feature flags through `GET /features`.
- It also added the owl boot, sign-in screens, and a native splash.
- Metro caches the worklets Babel plugin in memory. After adding reanimated or worklets, restart Metro with `--clear`, or the app fails with a version mismatch.

## Check ledger recompute reads one row (2026-11-09)

After 486b78b7cf, `recomputeVerdicts` was still the largest egress source: about 207 ledger rows per call for PostHog/posthog, about 900 calls in 7 minutes.
- `ledgerTallyQuery` returns one aggregate row: the `breakdownOf` counts, the md5 of the check digest, and the failing checks as JSON. `deriveCiVerdict` reads every other check only as a count, so it now takes an optional `tally` (`total`, `running`) and accepts the failing checks alone.
- The digest string is about 50 bytes per check, so it no longer ships either. The UPDATE writes `last_check_digest` from a scalar subquery and holds the write unless the subquery's md5 equals the one the read saw. Every ledger write is followed by its own recompute, so a held write is one a newer recompute makes. `affectedPrsForSha` ships `md5(last_check_digest)` for the required-ness recheck, not the digest.
- JS sorts by UTF-16 code unit and `COLLATE "C"` by UTF-8 byte. They differ only for names with a character at or above U+E000. Such a ledger takes the old full read and computes in JS.
- The reseed stays direct. prCache already coalesces it per commit and runs two at a time, it recomputes only when the ledger hash changed, and its tests and `_awaitCheckLedgerReseeds` expect the verdict when it returns. Its md5 `ledgerHash` cannot reuse the check digest, because it also covers `required` and `raw_state`.

## Start progress for session boxes (2026-11-09)

A session that is starting now shows a progress bar in place of a spinner: "Step 1 of 3 · Starting the sandbox", then "Getting the code" with git's real percentage, then "Running the setup script". The work was written on 2026-11-06 and left uncommitted in the main checkout; it was rebased onto main and its migration renumbered from 0118 (taken by `0118_usage_period_midnight`) to `0125_workbench_start_progress`.
- The STEP is stored on `workbenches.start_progress` and changes a few times per start. Git's PERCENTAGE changes many times a second, so it stays in the process that runs the clone (`startProgress.ts`) and goes out at most once a second. A broadcast from another instance has no percentage; the front ends never move a bar backwards within a step, so that is harmless.
- Each step's estimate is this repository's MEDIAN from `setupTimingHistory`, with a checkout and a full clone kept apart because they differ by minutes. With fewer samples than the start comparison needs, the bar is indeterminate. The estimate slows as it nears 95% so a slow start never shows as done.
- The clone script runs git with `--progress` through `git_progress`, a subshell with `pipefail` that turns git's `\r` updates into lines and keeps each command's own exit status (`GIT_PROGRESS_FUNCTIONS`). The error message quotes the last stderr lines that are NOT progress, so a failed clone no longer reports "Receiving objects: 43%".
- A warm-pool box skips the sandbox step. A thread has one step, the box. Every path that ends or restarts a start (ready, failure, retry, restore) clears the column.

## Max plan (2026-11-08)

A third paid tier: **Max**, $100 a month (monthly only, Tom's call), 1,000 box-hours a month, every size, credits and auto features. Tom asked for "something like $100 with a lot more compute" that does not lose money.
- Cost basis: the main fleet host is a Scaleway EM-B520E-NVMe (EPYC 7272, 24 threads, 256 GiB), billed monthly at a listed €189.99 (about $205, or $0.28 a host-hour). CPU binds first (96-box cap, four a thread). One busy `standard` box per thread costs $0.012 a box-hour, 12 at once $0.023. The cautious estimate stays $0.04 (`FLEET_BOX_HOUR_COST_ESTIMATE_MICROS`): the 12-box case at a host price near €330. Talyn sends no box-hour events to PostHog, so the real usage spread is only in the database (admin Compute usage page).
- At the likely $0.012–0.023, Max at full use keeps 75–87%. At the cautious $0.04 it keeps 57% (break-even $0.094 a box-hour after Polar's fees). An annual Max at $1,000 would have kept only 49% at the cautious cost, which is one reason it was dropped. Annual → monthly moves go through the portal, so Pro annual → Max does too. One host gives about 17,500 box-hours a month at 24 busy boxes; selling about 2,200 of them at Max rates pays for it.
- One leak closed, one accepted. A mid-period upgrade between paid tiers gets prorated hours (`includedAfterTierChange`); without it, Pro → Max on the last day cost about $2 for 800 hours. Legacy Pro → Pro is prorated the same way now. Downgrades go through the portal, and the org keeps the default proration `prorate` (Tom, 2026-11-09: `next_period` would make portal upgrades wait for renewal too). So a customer can use Max hours and then downgrade for a credit on the unused part. The worst case is an upgrade at the start of a period, a burst of about 800 hours (about 33 boxes for a day), then a downgrade: about $2 net for $10–32 of compute, once a period.
- No feature flag (Tom's call): setting `POLAR_PRODUCT_ID_MAX_MONTHLY` offers Max to every account. A subscriber's tier comes from their product id.

## Session background jobs and wake-ups: backend (2026-11-08)

An agent can start a command that outlives its turn. It can ask Talyn to start a new turn later. These features are released to every account (decision 2026-11-08). The UI is separate work.
- Tables `workbench_background_jobs` and `workbench_wakeups` (migration `0119`), backend-pool-only. Service in `services/workbenches/background.ts`, sweep in `backgroundSweep.ts`, routes in `routes/workbenchBackground.ts`, MCP tools in `mcp/tools/background.ts`.
- A job runs under the durable supervisor (`durableExec.ts`) with segmented logs. One `node` probe reads the exit marker, the process group and the log tail in one exec.
- The sweep runs every 30 s. It checks a job only while its keep-awake is in the future, or while a turn runs in the session. Every check is a request, so checking an idle box after keep-awake would keep it awake for ever. A sleeping box with keep-awake still on is woken through the box gate as unattended work; a refusal ends the keep-awake and notes why.
- A job whose session moved (new sandbox id), lost its box or was archived becomes `lost`. `move.ts` marks them at commit; the sweep catches the other cases.
- A wake-up is claimed with `UPDATE ... WHERE status = 'scheduled'`, then sent through `sendMessage` with `origin: 'talyn'` and a new `trigger` field, so the clients can draw a system row. A crash between the claim and the send loses that wake-up; the other order could send it twice.
- A job exit with `notify_on_exit` inserts a wake-up due now (UNIQUE per job) whose text carries the last 40 log lines.
- Prompter pays: a row stores the payer of its chat's running turn. Today a teammate's turn has no Talyn MCP tools, so in practice the payer is the owner.
- Idle archive skips a session with a scheduled wake-up or a job that keeps its box awake. The turn env now has `TALYN_CHAT_ID`.

## Optimistic first prompt in a new session (2026-11-08)

A new session opened on an empty chat with "Working…" and no prompt. The prompt came back only with its `user_message` event. The backend writes that event when the turn starts. With inline images it waits until the sandbox wakes and saves the files.
- `useCreateWorkbench` adds the first prompt to the new chat's `outgoingMessages` before it opens the session. A prompt without images went with the create request, so it is marked sent at once. A prompt with images is in flight until its `sendMessage` call finishes, and is removed when that call fails.
- The composer no longer drops its outgoing prompt when the send request finishes. It marks the prompt sent and removes it only when the send fails.
- `pendingMessageState` (`lib/workbenchFormat.ts`) decides each pending prompt: `done` when a user event with the same text arrives after its `afterSeq`, `hide` while the composer queue shows it, `show` while the chat runs or for a 10 s grace after the send, and `done` after that. The grace covers a send response that arrives before the chat update.
- Removing a queued message also removes its pending copy, so it cannot reappear while another turn runs.
- The web app had no outgoing bubble before. It now has the same store, composer, transcript and create code as the desktop.

## Workspace Tailscale private routes (2026-11-07)

- A gated **Private routes** settings page now connects one workspace to a customer tailnet through YAS.
- The page opens the one-time Tailscale login URL. Tailscale does not redirect to Talyn, so the page polls connector state.
- Users allow exact hostname-or-IP and TCP port pairs. YAS applies removed routes immediately. Added routes apply to new sandboxes.
- The backend checks workspace access and the `tailscale-private-routes` flag for every connector operation.
- One policy helper adds routes to every sandbox create body. It preserves credential rules and open public internet access.
- Warm sandbox hashes include private routes. A route change prevents Talyn from claiming a stale warm sandbox.
- YAS owns connector state. Talyn does not store or log login URLs and does not change the customer tailnet policy.

## Spaces in the desktop app (2026-11-06)

Phase P6 ports the web switcher to `apps/desktop`. It is a fork, so the code is written twice.
- Same behaviour as the web: Personal/team context in the workspace store, a spaces store, presence heartbeat, `useSpaceLive`, space sidebar and home, move-to-space, session viewer, Teams settings. All of it renders only when `GET /features` returns `spaces: true`.
- Local (on-device) sessions are Personal only. They never get "Move to space".
- Shortcut stays Cmd+Alt+Shift+1-9. No preload or IPC change.

## Supabase egress at the 275 GB limit (2026-11-06)

A 7-minute pg_stat_statements sample on production (read-only) found two queries behind nearly all DB egress.
- `recomputeVerdicts` (`services/checkCounts.ts`) re-read a commit's whole check ledger on every webhook flush: about 156 rows per call, about 220 GB a month. Webhook-path recomputes now coalesce per commit in a fixed 2 s window (`VerdictRecomputeCoalescer`), with one follow-up when a request arrives during a run. `ingestCheckRun` and `reseedCheckLedger` stay direct. The read ships `url` only for `failure` rows, the only state `humanGatesIn` reads it for.
- `resolveAuth` (`services/github.ts`) shipped the full GitHub config before every API call, about 33 GB a month. It still reads the row every call, but the config comes back only when its md5 differs from the cached copy, so a revoked or replaced token still stops at once.
- Not changed: `readSelfHostedConfig` and `readPostHogIntegration` read their config every call too. Both feed read-modify-write paths, so a cache there needs a clone per read.
- Workbench events were not a significant source.

## Session chat: reads, searches and edit diffs (2026-11-06)

The session chat looked busy and seemed to miss edits, reads and searches. Nothing was dropped. Codex reads and searches through the shell, so every `rg` or `sed -n` showed as a `bash -lc '…'` command. Edits showed only a path.
- `classifyShellCommand` (`packages/shared/src/transcript.ts`) unwraps the shell wrapper and reads one plain `rg`, `grep`, `sed -n`, `cat`, `head`, `ls`, `find` or `fd` as a search, read or listing. A pipe, a chain or a redirect stays `bash`. A `find` with `-delete` or `-exec` stays `bash`. The classification happens at render time, so stored transcripts improve too.
- A shell search that exits with an error and no output is "no matches" (`effectiveToolError`), not a failure.
- `editDiffFromInput` builds a line diff from Claude's Edit, MultiEdit, Write and NotebookEdit input. The rows show `+N −M` and expand to the diff. A Codex `file_change` carries no diff, so it is now one row per file with an A/M/D badge.
- A failed call no longer opens its group, unless the turn ended on it. The summary shows "· N failed". A thinking block between two tool calls stays inside the group as a "Thought" line. Todo rows are hidden because the sidebar shows them.
- An unknown Codex item type now renders as a generic row and is no longer dropped.
- Not changed: the web task terminal (`apps/web/src/components/terminal/AgentConversation.tsx`) is an older fork and keeps the old group behaviour. Subagent calls are still not nested under their Task row.

## Spaces in the public API and MCP (2026-11-06)

Phase P5 of Teams and Spaces. New scopes: `teams:read`, `spaces:read`, `spaces:write` (write implies read). Everything checks the `spaces` flag for the token owner.

- **Routes.** `GET /v1/teams`, `GET /v1/spaces` (optional `team_id`), `GET /v1/spaces/{id}/sessions` with `hidden_count`. A non-member gets 404 `space_not_found`.
- **Create.** `POST /v1/sessions` takes `space_id` and calls `createSessionInSpace`, the same service as the internal route. It needs `spaces:write`. `workspace_id` must match the home workspace when sent. A new `preflight` hook on public routes runs these checks before the idempotency claim.
- **Reads.** `GET /v1/sessions/{id}`, the stream and chat reads let a space member who passes `canViewItem` read a teammate's session. Every write stays owner-only.
- **MCP.** `talyn_create_session` takes `space_id`; `talyn_list_spaces` is new and is not in the session token allow-list.
- **No public task create exists**, so tasks are not covered.

## Spaces in the web app (2026-11-06)
## Teams and Spaces, phase 3: the prompter pays (2026-11-06)

**What changed.** A teammate can prompt a session in a space, and the turn runs and pays as them.

- **Access.** `canPrompt` in `services/teams/access.ts`: the teammate can view the item, owns a home workspace for the team, that workspace has a usable fleet account for the chat's agent, and their GitHub account has `permissions.push` on the repository (cached 5 min). A refusal has a code (`no_home_workspace`, `no_agent_account`, `agent_reauth`, `no_github`, `no_push_access`) so the UI can say what to connect. `promptableChat` in `routes/workbenches.ts` opens only POST `/chats/:id/messages`.
- **Where the payer lives.** On the queued message (`WorkbenchQueuedMessage.payer`), so a queued, held, requeued, adopted or resumed turn keeps it. The claim copies it to `workbench_chats.payer_user_id/payer_workspace_id` (migration `0117`), and the columns stay after the turn, so `currentBoxPayer` answers "whose set is on the box" between turns. Null means the owner, so existing rows work unchanged.
- **Credentials.** `sandboxCredentialSet` takes `payer` (absent = read the box's current payer). For a teammate, the GitHub token, both agent keys and the MCP secrets come from the payer's workspace, and the owner's `talyn` session token is replaced by a secret that opens nothing. The teammate's fleet account is recorded under `settings.payerFleetAccounts[userId]`, never over the owner's `fleetAccountId`.
- **Git identity.** The box's git config names the owner, so a teammate's turn exec carries `GIT_AUTHOR_*` and `GIT_COMMITTER_*` with the payer's no-reply address. A payer with no GitHub identity on record is refused rather than committing as the owner.
- **One payer per box.** The claim (`claimOrEnqueue`, `finishTurn`) will not start a head whose payer differs from a turn running on another chat of the box. The chat keeps the message and `drain_pending`; the end of the other turn starts it (`startPayerBlockedSiblings`), and the turn sweep is the backstop. The send answers `{ queued: true, waitingFor: '<login>' }`. Two claims in the same instant cannot see each other, so `earlierOtherPayerTurn` makes the later one give way before it runs anything. This is a queue, not a 409.
- **Billing.** `existingBoxRefusal(row, unattended, payer)` asks the payer's budget only (the box exists: no size or concurrency check). The meter bills the payer of the latest turn: `usage_intervals.owner_id` is the payer and `payer_user_id` marks it, so the charge step, budget and exhaustion need no change. A payer change closes the open interval (`payer_change`) and opens one for the new payer; the sweep's `resolveSubject` uses the current payer too.
- **Limits.** Account failover, hot swap and limit resume use the payer's workspace for holds and account choice, and limit resume sends the resumed turn with the same payer.

- **Owner actions stay the owner's.** `refreshSandboxCredentials` with no payer pushes the owner's set; only a teammate's own turn names a payer. Talyn's PR step and the "Create PR" button run through `withOwnerCredentials`: the owner's set goes on the box first, so the `git push` and the GitHub PR call are one identity (the owner), and a teammate turn still running gets its own set back after. The next teammate turn pushes its set as usual.
- **Cancel.** A teammate needs only view access plus being the payer of that turn (`readableChat`), not full `canPrompt`, so losing push access never stops someone from ending their own spend.

**Deferred.** The UI ("Waiting for <login>'s turn to finish") is P4. A host pull right after an owner action between turns answers with the latest turn's payer, until the next push.

Phase P4 of Teams and Spaces: the web app can switch between Personal and a team's space. Everything is behind the `spaces` flag; with it off, the app is as before.

- **Context.** `stores/workspace.ts` holds `currentContext` (`personal` with a workspace, or `space` with a space id), kept in localStorage like `currentWorkspaceId`. In a space, `currentWorkspaceId` keeps its Personal value, so code that reads it does not change. Picking a workspace goes back to Personal. A stored space that is gone falls back to Personal when the teams load.
- **Teams store.** `stores/spaces.ts` holds my teams, members, each space's sessions, tasks, repositories and presence. It applies `workbench:*` and `task:*` frames to the space lists, and re-lists a space when a frame names a session it does not have, because a row needs its creator.
- **Teammate sessions are "extras" in the workbench store.** `extraWorkbenchIds` lets the session view hold a session from another workspace without it showing in the Personal lists. A workbench in the main list is always mine; only an extra is checked against my workspaces (`useIsWorkbenchOwner`). On a teammate's session the header, composer settings, terminal and sandbox tab hide their owner-only actions. The composer says who pays, and shows a refusal from send-message inline (`payer_busy`, or any 403/409).
- **Presence.** `usePresenceHeartbeat` subscribes to the space, sends the open session on each navigation and every 20s, and sends `away` while the tab is hidden. The client also resends the last presence on its own heartbeat; the extra frame costs little.
- **Keys.** The browser keeps ⌘1–9, and ⌘⌥1–9 opens a session, so a context jump is ⌘⇧1–9 (`context.jump.N` in `appShortcuts.ts`).
- **Not done here.** A teammate's task shows status, creator and PR link only: there is no member read route for a task transcript yet. Sending to a teammate's session depends on P3 (prompter pays). Until it lands, the send route is owner-only and the composer shows its error as a toast. The desktop port is P6.

## Space subscriptions and presence (2026-11-06)

WebSocket clients can subscribe to a space when the `spaces` flag and membership checks pass.
Authorization refresh checks these subscriptions every 15 seconds.
Workspace broadcasts also reach permitted space subscribers through an explicit event allowlist.
Item lookups and repository visibility results use a 60-second cache.
Workbench payloads clear sandbox identifiers, device identifiers, local paths, and retained worktree details.
A socket that receives the workspace event does not receive a second space copy.

Presence uses Redis hashes when Redis is configured, or memory otherwise.
Each user has socket leases, so one disconnect does not remove another socket's presence.
Entries expire after 60 seconds without a heartbeat.
The registered sweep runs every 10 seconds and reports its result through the debug bus.
Presence changes use the WebSocket bus across replicas.
Each viewer receives a snapshot with inaccessible session identifiers replaced by null.
Client helpers restore subscriptions after reconnect and renew presence every 20 seconds.

Focused tests cover both stores, authorization, visibility, redaction, relay delivery, and client reconnects.
The space UI remains separate work.

## Teams and Spaces, phase 1: the backend (2026-11-06)

**What changed.** A team is now the multiplayer entity. A team has members and spaces. A space holds sessions and tasks. Each session or task still runs in its creator's own workspace, so no workspace, credential or RLS policy is shared. Everything is behind the new `spaces` PostHog flag (fallback OFF, `availability: 'gated'`, break glass `SPACES_ENABLED`). The `teams` flag still gates seat purchase only.

- **Migration `0116`** adds `team_members` (keyed by the numeric GitHub id, `UNIQUE (team_id, github_user_id)`), `spaces`, `space_repositories`, and a nullable `space_id` on `workbenches` and `tasks`. The three new tables are backend-pool only: RLS on, no policy, no grant, Data API grants revoked. The migration backfills members from the billing tables. The creator becomes owner while still an admin, other admins become admin, and seat holders become member with source `seat`. A team whose creator left gets its oldest admin as owner. An admin with no known GitHub id is skipped.
- **Seat sync.** `services/billing/teams.ts` adds a `seat` member on seat assign and on `seatAllAdmins`, and the billing team create adds the creator as owner. A removed seat deletes only a plain `seat` member. An invited member stays. An owner or admin stays and becomes `invite`, because the seat did not give the role. Helpers are in `services/teams/seatSync.ts`, so billing does not import the membership module.
- **Membership** (`services/teams/membership.ts`): create a free team, list my teams, invite by GitHub login, change role, remove, and set my home workspace. Owners and admins manage. Only an owner makes or removes an owner. Nobody removes or demotes the last owner. A seat holder leaves through Seats and billing. An invite row is claimed (`user_id` filled) on the first read by the account with that GitHub id. A row that another account claimed stays with that account. The home workspace defaults to the member's oldest workspace.
- **Access** (`services/teams/access.ts`): an item is visible to the owner of its workspace. It is also visible to a member of its space's team whose own GitHub account can read its repository (`canAccessRepository` through their home workspace, cached per user and repository for 5 minutes, a GitHub fault answers no and is not cached). The dependencies are injectable, so the rules have pure tests.
- **Routes** (`routes/spaces.ts`, mounted at `/api/v1` before `ownerScope`): `/teams`, `/teams/:id/members`, `/teams/:id/home-workspace`, `/teams/:id/spaces`, `/spaces/:id` (+ `/repositories`, `/sessions`, `/tasks`), `POST /spaces/:id/sessions`, and the move routes `PUT /workbenches/:id/space` and `PUT /tasks/:id/space`. The space listings use explicit projections with no sandbox, device, path, setting, prompt, metadata or result column, and they return `hiddenCount` for items the caller cannot read.
- **Create in a space** resolves the caller's home workspace, adds the repository there through `prMonitorService.addWatchedRepo` when it is missing, and calls `createWorkbench` with `spaceId`. The repository must be in the space's picker.
- **Teammate reads.** `routes/workbenches.ts` has `readableWorkbench` / `readableChat`. Only six GET routes use them: `GET /:id`, `GET /chats/:chatId/events`, `GET /:id/changes`, `GET /:id/diff`, `GET /:id/file` and `GET /:id/files`. A teammate never sends `live`, so a read never wakes the owner's box. `GET /:id` strips the sandbox id, device and local path and skips the PR-link lookup. Every other route stays owner-only.

**Deferred to later phases.** The WS space channel and presence (P2), prompter pays (P3), the UI (P4), the public API and MCP (P5). A team made through `/teams` has no `team_admins` row, so it cannot buy seats yet. Folding `team_admins` into `team_members.role` is a P4 item. Role changes in the billing admin screens do not change `team_members` roles.

## Sessions continue after agent limits (2026-11-06)

A chat can move to the other connected fleet agent after a usage limit. The other agent must be available in the session box. The switch clears the provider session and uses the existing conversation recap.

If neither agent can run, the chat waits. Vendor reset times remain separate from retry times. Rate limits without a reset use delays of 5, 15, 30, then 60 minutes. Exhaustion without a reset uses a five-hour session retry. Shared account holds still use the existing task dispatch policy.

Migration `0115` adds the resume time, reason, limit count, and cancellation version. A minute sweep claims due chats with a conditional update and a PostgreSQL advisory try-lock. A user message, cancel, archive, or agent switch invalidates pending automatic work. The boot scan schedules recent limit errors from the last 48 hours.

Both apps show the wait time, Resume now, and Cancel. Settings → Sessions can disable this behaviour. Automatic messages use the unattended box gate and the normal message service.

## Loops can start reviewable sessions (2026-11-05)

Loops can now choose `session` or `task` as their target. Existing loops keep the task target. The editor defaults new loops to sessions when Talyn Fleet is available.

A session loop uses the normal session create path. It therefore gets the same readiness checks, box gate, branch allocation, first prompt, and automatic pull request behavior as a manual session. The run stores the session and first chat. It becomes successful when the first turn finishes, and the history opens the session directly. A deleted, failed, or human-blocked session records a clear run failure. Migration `0113` adds the target and session references.

## Switch one chat between Claude and Codex (2026-11-05)

**What changed.** The composer now has an agent picker beside the model picker. A person can move one sandbox chat between Claude and Codex.

Talyn stops an active turn before it changes the provider. The database update refuses to change a chat while another turn runs. This closes the queue race.

Provider session identifiers cannot cross vendors. Talyn clears the old identifier and gives the next provider a bounded transcript recap. Queued messages keep their order and use the new model.

New sandboxes already receive every connected provider credential. Older single-provider sandboxes refuse the switch and explain that a new session is required.

## A chat stuck on a session that cannot be resumed (2026-11-05)

**What happened.** A Codex session chat had several turns fail early on a fleet proxy 401. Each of those turns still stored the Codex thread id, because `appendEvents` wrote the parser's session id on every batch. The thread had no usable turns, so every later turn and every Retry failed at once with `thread/resume failed: list_turns is not supported yet (code -32601)`. Nothing cleared `agentSessionId` after a resume failure, so the chat was stuck.

**What changed.**
- A turn stores the session id only after the agent answered in it (`followTurnOutput`, `productive`). An `assistant` event counts; Claude's synthetic API-error message does not. `appendEvents` now takes the id as `progress.sessionId`, separate from the parser snapshot, so an adopted turn keeps its parser state.
- When a resumed attempt fails before any answer and the error says the resume itself failed (`resumeFailure.ts`), the attempt loop clears `agentSessionId`, sets `recapPending`, and runs once more without resume. The new session gets the recovery recap with its own header, or only the header when the chat has no text yet. The transcript gets an `agent_session_reset` note.
- The markers are narrow: `thread/resume:` or `thread/resume failed`, `no rollout found`, `No conversation found with session ID`, and a `not found` on a line that names the session id. A rate limit, a spent quota, or a line with a 401/403 or auth error is never a resume failure.

## Adopted boxes starved by the balloon after a YAS deploy (2026-11-05)

**What happened.** A YAS deploy restarted fleetd on scaleway-1 at 12:21 UTC and it adopted twelve live session boxes. Adoption never restarted the balloon reclaim loop, so each box kept the hold the old fleetd had set: 9.9 GiB of a 12 GiB guest, 27 MiB available, 28 million major faults. Every exec ran into its own timeout and came back as exit -1 with no output. The work checkpoint failed three times in a row, the liveness checks read -1 as "dead", followers leaked one per retry, and turns showed "working" while the agent crawled. The fix is in YAS (`internal/run/sandbox.go` reattach starts the loop, `internal/fleet/sandbox_adopt.go` passes `Balloon` and `MemBaselineMiB`).

**Talyn side.**
- `isMarkerAlive` answers true for exit 0, false for exit 1, and throws for anything else. A check killed by its own timeout is not evidence of a dead process. The recovery poller already treats a throw as alive.
- `followDurableExec` has a lost-contact guard (`FOLLOW_LOST_CONTACT_MS`, 30 min). When no output arrived for that long and an attempt ends without the agent's exit, it asks the box whether the agent is alive. A live or dead answer keeps following. Only a box that cannot answer ends the turn, with a message that says the agent may still be running.

**Open.** The fleet's event ring restarts its seq at 1 after a fleetd restart, so `recoverStream` polls a stale cursor until its liveness check ends the attempt. It recovers, but a persisted seq would make it immediate.

## Insights: usage analytics per workspace (2026-11-04)

**What it is.** A new Insights page in both apps, behind the `usage-insights` flag (`usageInsights`, fallback off, `availability: 'gated'`, `USAGE_INSIGHTS_ENABLED` override). It shows one workspace's box-hours, agent tokens and models, output, speed and top lists for 7 days, 30 days, this billing period or a custom range (UTC days, both ends included in the picker).

**Data.** Migration `0111` adds `workbench_turn_usage` (one row per chat, turn and model), `workbench_boot_samples` (box starts and successful wakes, keyed by their `boot_metric` event) and `usage_insights_backfill` (the backfill cursor). A page view reads these, the usage ledger and scalar columns only; it never reads `workbench_events` (`insightsQueries.test.ts` holds this).
- The turn writer (`services/insights/turnUsage.ts`) runs after a sandbox turn ends (`turns.ts`) and when a local session uploads a result event. It reads the turn's events once and keeps scalars and the result's `usage` only.
- **Codex reports thread totals.** `turn.completed` usage grows across turns and `codex exec resume` (measured on codex-cli 0.159.2: 21,905 then 43,828 input tokens for two short turns), and its `input_tokens` includes the cached tokens. The writer stores the difference from the chat's previous result, and starts again on a new `session_id` or a counter that went down. Claude's result usage is per run; a relaunched turn's runs are added.
- Cost is the agent's own `costUSD`/`total_cost_usd`; Codex reports none, so its cost is null and the UI says so.
- The backfill is a maintenance poller (`usage-insights-backfill`, 40 chats a minute under the shared claim). Owner's call: only chats active in the last 30 days (`workbench_chats.updated_at`), and only from 01:00 to 06:00 UTC; outside the window a tick does nothing and the next night resumes from the cursor. Older history stays empty. It writes with `ON CONFLICT DO NOTHING` and stamps `completed_at` when done.

**Open.** The Codex context meter (`createCodexStreamParser.contextUsage`) still reads the cumulative `input_tokens`, so it overstates after the first turn. A cancelled turn reports no result event and is not counted.
## A warm pool of session boxes for PostHog/posthog (2026-11-05)

**Why.** Boot plan R7. A new session on a user-layer image takes ~12 s before the agent starts: boot ~2.5 s, checkout ~7 s, setup ~2 s. 92% of sessions are on one repository. Tom chose one slot, for PostHog/posthog.

**What changed.** `services/workbenches/warmPool.ts`, table `workbench_warm_boxes` (migration `0111`).
- Configured per repository: `repositories.settings.warmPool` (a slot count, or `{ slots, agent }`). No flag. Absent means no pool.
- A 60 s sweep (one replica, through the `workbench-warm-pool` maintenance claim) creates each box with `createWorkbenchSandbox` (the session create body), checks out the default branch detached (`cloneScript(..., { warm: true })`), runs the setup script, and marks it `ready`. It keeps the box awake with an exec every 4 min (the fleet suspends after 10 idle minutes), and replaces it when the create inputs change (spec hash, every 10 min), a dependency or setup file changes on the default branch (GitHub compare), or it is 4 h old.
- A new session's first box claims a ready box with a compare-and-set (`ready -> claimed`), pushes the session's own credentials and Talyn MCP token, then provisions as usual: checkout of the session branch from the fetched base, the setup (a no-op install at the same lockfile). Any failure is a miss and the normal create runs. A claim kicks a refill.
- Billing: a warm box opens no usage interval; it is fleet overhead until the claim, and the session's interval opens at the claim. Rows stay after the box ends, so overhead = `created_at` to `claimed_at`/`ended_at`.
- Yielding: no fill while no host has 25% of its memory and run slots free; a ready box on such a host is dropped; a session that waits for room empties the pool and keeps it empty for 15 min.
- Metrics: boot metrics `warm_pool` (hit, or miss with a reason), `warm_pool_ready` (`readyMs`, `fillMs`, `savedMs`), `boxStart.warm`. Warm starts stay out of `setupTimingHistory`, which describes fresh boxes.

**Turn it on.** `UPDATE repositories SET settings = coalesce(settings, '{}'::jsonb) || '{"warmPool": 1}' WHERE id = '<PostHog/posthog repository id in the owner's workspace>';`

**Open.** The claim always runs the session's setup. Skipping it when the checked-out commit equals the warm setup's commit would save ~2 s more. No YAS change was needed: exec resets the fleet's idle clock and create/delete/credentials push cover the rest.

## Opening a session no longer wakes its sandbox (2026-11-04)

**What was wrong.** The owner opened an existing session and its Sandbox tab said "Up for less than a minute". The app called `POST /workbenches/:id/wake` on every open (`WorkbenchView`), and the fleet journal on scaleway-1 shows five sleeping posthog sessions resumed at 12:48:13-12:48:27 UTC. No line said "resumed a suspended sandbox for a request that needs its guest", so no exec, pty or port request woke them: each was an explicit `POST /v1/sandboxes/{id}/resume`. Talyn sends that from three places only: the wake route, `withWake` (a hibernated box) and the lost-box recovery. Railway logs were not readable, so the one that fired is not proved; the wake route on open fits best. A manual archive of a hibernated box also pulled 6.7 GB back to run the archive script and save, and that resume then failed.

**What changed.**
- Back end: the app's `/changes` refuses with `snapshot_unavailable` when a sleeping box has no stored list (it used to wake the box). The ports route answers `sandbox_asleep` for a sleeping box when the request carries `X-Talyn-No-Wake: 1`. The lost-box recovery keeps a suspended box and no longer resumes it. The throttled checkpoint and diff stat skip a box the fleet does not report running. A manual archive and a merge archive use the storage-only branch (`archiveBoxSource`, `settings.archiveFromSaved`) when the box sleeps and a save is newer than the last activity; with no such save the archive wakes the box, and a chat note says so.
- Front end (`tom/workbenches`, both apps): opening a session reads it and does not wake it. The terminal connects on a click in it or the first key, never on mount. The Changes tab offers "Wake the sandbox" when nothing is stored. The desktop's on-open port check sends the no-wake header.
- Guard: `workbenchOpenNoWake.test.ts` sends every open-time read to a suspended fake box and allows only `getSandbox`.

**Open.** Typing in the composer still wakes the box (throttled to 30 s), as a prewarm for the prompt. The backup sweep runs its backup when the fleet does not answer `getSandbox`.

## A sleeping session shows its changes without waking its sandbox (2026-11-04)

**What was wrong.** The stored changes list (`changesSnapshot.ts`) was never used in production. The read used it only when `sandbox_state` was not `running`, but nothing writes `suspended` there: an asleep ready session keeps `running`. So every Changes poll ran an exec, the exec woke the box, and the 10 s poll then kept it awake for ever (the fleet measures idle time on requests). The diff, the file list, a file, the script config and the preview patch always read the box.

**What changed.**
- The fleet's record decides (`sandboxReadSource.ts`, `chooseReadSource`). Its sandbox read never wakes a box and is cached 10 s; a FAILED read is reused for 1 s only, so one dropped connection cannot send ten seconds of reads to a stale copy. Idle and busy read live. Suspended, queued, starting, a lost box, an archived session and a fleet that does not answer read Talyn's stored copy. With nothing stored, only a sleeping or waking box is refused: a fleet that does not answer reads the box, a starting session answers `not_ready`, and a lost box goes to the box path. A box the fleet reports lost starts its replacement (`recoverLostSandbox`) also when the stored copy answers, because a stored answer no longer runs the exec that used to find out. The preview patch (`/patch`) never answers from storage when the fleet did not answer, and marks a stored answer `source: 'stored'`. A read never writes `suspended` into the row. The admin "asleep" filter reads the fleet record too.
- A full copy of the changes (`changesCapture.ts`, `changesCaptureScript.ts`, `changesStore.ts`): the list, three patches (combined, uncommitted, committed, all tree to tree through a temporary index, `--binary --find-renames`), the work tree's file list, and the changed files' contents. One exec stages it in tmpfs and prints `UNCHANGED` when the merge base, HEAD and tree are those of the last copy. The backend reads each object out in 2 MiB parts into storage, then replaces `meta.json`, then deletes the old generation. Two identical patches are stored once. Caps: 20 MiB per patch, 8 MiB file list, 16 MiB contents and 1 MiB per file (over a cap: `TOO_LARGE`, never cut). Measured on a 266-file, 57,000-line diff of this repository: 1.7 s on macOS, about 2.2 MB stored.
- A copy is taken after every work checkpoint (after the save, under its own per-session queue, so a save never waits behind a capture), when a box is ready (start, move, recovery), before an archive deletes the box, and soon after a live list read that found other changes. A list-only write that moves past the copy marks it `listNewer`, and its patches are not served until the next copy.
- Two columns, `changes_at` and `changes_etag` (migration `0107`), tell clients that a new copy exists. Nothing big goes in Postgres.
- Reads of a box that does not run: `/changes` (with an `ETag` and 304), `/diff` (stored patch, sliced per file, binary bodies replaced by git's one line), `/files`, `/file`, `/config` (the last answer read from the box) and `/patch` (with binary bodies). With no stored diff, GitHub answers when the work is all pushed (`compareCommits`, cached 10 min). A file the session did not change comes from GitHub at the merge base. A rate limit is a "no", never a wait. Otherwise a 409 `snapshot_unavailable` with `wake: true`; only `live=1` wakes the box. The public API and the MCP tools take `live` and say where an answer came from.

**Review fixes, same day.** An ask for a checkpoint while one ran used to be dropped, and a turn end often is that ask (the 20 s throttle had just started a save): now exactly one more save runs after the current one, and further asks join it. The capture's time counts in the checkpoint gap. A capture never writes the list-only copy or the sidebar stat over a list stored after it read the box (`storeDiffStat(..., { observedAt })`). It announces the new copy before it deletes the old generation, removes the parts of a generation it did not finish, puts nothing back for a session deleted during it, and cleans its tmpfs staging after an exec that threw, but only when the fleet says the box runs. A file the session deleted (or renamed away) answers 404 from the changes list and never comes from GitHub at the merge base; when the list cannot say, the read is refused with a wake. A GitHub compare that lists 300 files, fewer files than the stored list, or a file with line changes and no patch is refused with a wake rather than shown as the whole diff (an omitted patch used to read "Binary files differ"). The `/changes` ETag covers `storedReason`, `stale`, `source` and the copy's time, so a 304 cannot keep a wrong banner.

**Open.** No pre-sleep capture (the capture runs on activity, so an idle box already has its last state) and no retention sweep for archived sessions. The Run panel's config is stored only after a live read of it.

## Operator console: session boxes on the Runs page, a Sessions page, host health (2026-11-03)

**What was wrong.** The Runs page joined fleet sandboxes only to `talyn-<task>` ids. Every session and thread box (`talyn-wb-<24 hex>[-rN]--<hash>`) showed "orphan" with no owner. The gateway's sandbox index names no host, so HOST was blank for every box. The backend folds `suspended` into the `running` run status, so every sleeping box showed "wedged?". Run detail, events and Cancel dialled the host directly with `FLEET_API_TOKEN`, which resolves to the fleet's empty tenant and cannot see a gateway-placed box: Cancel read "no such sandbox" as "already gone" and reported success.

**What changed.**
- `services/admin/sandboxClaims.ts` reads the three id schemes (task, workbench, review unit) and finds the claiming row in three queries. "orphan" now means no Talyn row of any status names the box. A row that is archived, has moved to a newer generation, or kept the box after a failed restore makes it "superseded", with the reason.
- The host comes from the gateway's `X-Fleet-Host` (`sandboxHost`), then from the host Talyn recorded. Hydration runs 8 at a time.
- Each row carries the sleep state (`local`, or `storage` once `suspendUploaded`), the fleet's own status word, vCPUs, disk and the session's size. "wedged?" fires only for an awake box (starting, idle, busy).
- Run detail, events, the stream and Cancel go through the gateway when one is configured (`adminSandboxClient`). Cancel is not offered on a live session's current box.
- New read-only `GET /admin/sessions` and `/admin/sessions/:id`, and Sessions pages in the console. Transcript events are read as their type words only.
- Hosts read `GET /v1/stats` beside `/v1/capacity` for health, conditions and box counts. `GET /admin/fleet/alerts` (cached 15 s) drives a banner on every page.
- Workspace detail counts sessions, threads, loops, workflows, MCP servers, webhook endpoints and API tokens.

**Not as planned, and open items.**
- Host health is live-only. The relayed host report carries `placementPriority`, `region` and the health fields, but `recordFleetHostReport` drops them and storing them needs a migration. Placement priority is not shown anywhere yet.
- The control plane's raised alerts (with their sustain time) have no API. The banner shows the conditions the hosts report now.
- The `golden_stale` incident reads `goldensStale` from the metrics snapshot, which fleetd only exports to Prometheus. It never fires.

## Sandbox status panel, and save results that a person can see (2026-11-03)

**The incident, read from production.** Session 95491f73 (Debugbear triage) did not work for two hours after its last checkpoint. Turn 1 ran from 15:03:33 to 15:10:15 UTC. The turn-end checkpoint saved at 15:10:51 (1554 bytes, 1 commit not pushed). At 15:11:04 the PR push failed ("the remote end hung up unexpectedly"). No turn and no event came after that until the box was lost (recovered at 15:42) and lost again after the fleetd restart (recovered at 17:32). Both restores put the commit back, and PR #128452 opened from it at 17:34. No checkpoint ran after 15:10 because the triggers were the turn end and file-changing tools during a turn, and none happened. Nothing was lost. The note "up to 141 minutes of work are missing" measured the time from the checkpoint to the loss, not to the last change, and that read as lost work. The disk I/O errors (15:07 in the box's dmesg) did not stop that save, because the bundle is staged in `/dev/shm`.

**What changed.**
- Each save result goes on the row (migration `0105`): `work_checked_at` (a save confirmed that storage holds all the work), `work_unpushed_commits` (the save script now prints the count), `work_save_failures`, `work_save_failed_at`, `work_save_error`. Before, a failed save went only to the log and the debug bus.
- The chat gets a note at the first failure in a run, a stronger note at the third, and a note when a save works again. A bundle that is too large counts as a failure but keeps its own note. A lost box is recorded with no note, because the loss has its own.
- Typing in the session terminal and the end of a script now trigger a save, through the same throttle as a turn (one interval later, once for a burst). No timer runs for idle sessions.
- The lost-box note uses the later check time, and says "The agent did not run after that" when the last turn ended before the checkpoint and no save failed. A turn cut by the loss has a start and no time report, so it keeps the old wording.
- `GET /workbenches/:id/sandbox-status` (`services/workbenches/sandboxStatus.ts`) answers the Sandbox panel: state, host, size, resources, activity, work safety, last problem, actions. Resources include current VMM memory use and the memory, CPU and disk limits. The fleet does not report live CPU use or guest free disk space. The fleet read is cached 10 s per box and has a 5 s timeout; a failure makes the fleet part unknown. MCP tool `talyn_session_sandbox_status`, allowed for a session token on itself and its thread.

**Open.** There is no "save work now" route. There is no plain "move to a new box" route, only a resize to another size. `workbench_script_runs.started_at` is null for runs from before this change.

## Workbench provisioning: one owner across instances (2026-11-03)

**What was wrong.** A provision had only an in-memory guard. The boot sweep ran 5 s after boot and started a provision for every `provisioning` row. During a Railway deploy the old instance stays live for up to 3 minutes after that. So both instances provisioned the same session. Two clone scripts then ran in one box. The second found a half-made `.git`, its fetch or `checkout -b` failed, and `failProvision` marked the session `error` and failed the first prompt.

Other defects in the same path:
- The step-1 write copied `settings` and `sandboxId` from a stale read. The `ready` write and the failure write had no condition.
- After Retry (generation `-r1`), a stale run could mark the new generation `error` or write back the deleted sandbox id.
- A provision that started on the old instance after the new instance's boot sweep, and then died at drain, stayed at "Cloning the repository".
- A late call on a `ready` session ran the whole pipeline again.

**What changed.**
- `cloneScript` opens `/work/.talyn-clone.lock` on fd 9 and runs `flock 9` when `flock` is on the PATH. The lock is outside every work tree. A second run waits, then takes the existing-clone path. The guest image is Debian bookworm, where `flock` is in util-linux. Without `flock` the script runs as before.
- `provisionWorkbench` takes the maintenance claim `provision:<id>` (`withMaintenanceClaim`, migration `0089`, no new migration) and renews it every 20 s. The claim expires 2 minutes after the last renewal. A call that finds the claim held returns and writes nothing. The in-memory set stays as a fast path. A run whose renewal fails stops and writes nothing.
- Under the claim the run reads the row again and returns unless the status is `provisioning`.
- Every provision write is conditional: `status = 'provisioning'`, not archived, and the sandbox id the run used (`ownedByProvision` in `store.ts`). A write that matches no row stops the run with no failed prompt and no broadcast. Step 1 (`recordProvisionedSandbox`) changes only the `settings` keys it owns, in SQL.
- The one-shot boot resume is now the first pass of a periodic sweep (`sweepStrandedProvisions`, poller `workbench-provision-sweep`, every 15 s on the turn-sweep timer). It stops at drain. It has no minimum row age, because a pass over a live provision costs one claim INSERT that matches nothing.
- `processArchive` also steps aside while another instance holds the provision claim (`isMaintenanceClaimHeld`).

**Not as planned, and open items.**
- The first deploy of this change still overlaps an old instance that takes no claim. That one deploy can still provision a session twice.
- A run that loses its write does not delete the box it created. The id can be the live box's id, so the reaper keeps that job.
- A clone process killed mid-`git clone` (SIGKILL) can still leave a half-made `.git`. The lock does not repair that case.
- The sweep reads `status = 'provisioning'` with no index on `status`. The result is ids only. A partial index needs a migration, and this change adds none.
- An archive marked during a provision waits until the provision writes again and stops. Before, the provision wrote `ready` over the archived row.

Tests: `workbenchProvisionClaim.test.ts` (new) and the clone-script tests in `workbenchFraming.test.ts`. The concurrent real-git clone test fails without the lock and passes with it.

## Public API, phase 2: pull requests, merge queue and code reviews (2026-11-02)

Four new scopes: `pull_requests:read|write` and `code_reviews:read|write`. The merge-queue routes use the pull-request scopes. `POST /pull-requests/{id}/sessions` uses `sessions:write` and the `workbenches` gate, because it starts a session.

What shipped:
- Pull requests: list (filters `state`, `relationship`, `repository_id`, `merge_queued`), get, `PATCH` for auto-keep, the cached description, refresh, and a session on a pull request. The list pages on `(created_at, id)`, the time Talyn started to track the row. `last_polled_at` changes on each poll, so a cursor on it would skip and repeat rows.
- `GET /pull-requests/{id}` reads the database only. The app's detail route makes a live GraphQL fetch on each open; the API leaves that to `POST .../refresh`, so a script that polls does not spend the user's GitHub budget.
- Every GitHub fact is read out of `last_summary` in SQL (`->>`, `#>>`), never the blob. `body` is read only by the description route. The queue read has its own projection, without `seen_signatures` and the fix-run columns. The `.toSQL()` tests are in `publicPullRequests.test.ts`.
- Merge queue: list for a workspace (one page), add, remove, re-submit, and the event history. All of them go through `setQueueMembership` / `resubmitQueueEntry`, so the plan gate (`merge_queue_limit_reached`) and the auto-merge disarm are the app's. The triggers are `user:api_*`: the evaluator treats a `user:` trigger as urgent, and a person waits on an API call too. Adding a closed pull request is refused (409 `pull_request_not_open`); the app route does not check this.
- Code reviews: list (0 or 1 item), start, get with findings, cancel, events, one finding with its body, dismiss and undo, and Post to PR (always `COMMENT`). `fixTaskId` and every task id stay out. Findings with `disposition = 'discarded'` stay out too: a reset threw them away.

Refactors so the app and the API call one function: `services/prRefresh.ts` (`refreshPullRequest`, `reconcileTerminalState`), `services/prAutoKeep.ts` (`setAutoKeepMergeable`, `publicAutoMergeState`), `services/mergeQueue/timeline.ts`, and `services/codeReview/actions.ts` (dismiss, undismiss and post, with their analytics events and the merge-queue notice). The app routes in `routes/pullRequests.ts` now call these. Their behaviour is the same.

Router changes in `routes/public/`: a route can now be `idempotent` (accepts `Idempotency-Key` without the create budget), `github` (a new per-token tier of 30 a minute, and a 502 in the spec) and `planLimited` (a 402 in the spec). `GitHubRateLimitError` maps to 503 `github_rate_limited` with `Retry-After`.

What did not go as planned:
- There is no service that starts a "fix" session with a prompt Talyn writes. `buildMergeablePrompt` is for cloud tasks and has provider-specific git steps. `POST /pull-requests/{id}/sessions` therefore takes the caller's prompt.
- A review is one row per pull request with a `cycle` counter. Past cycles are not stored as rows, so `GET /pull-requests/{id}/code-reviews` lists one review, not one item per cycle.
- Post to PR is at `POST /code-reviews/{id}/post`, not under the pull request, so that it sits with the other actions on a review.
- Not built: merging directly (the queue is the merge path, as for workflows), the stack enqueue, the review-hidden flag, code review fix runs (tasks).

## Public API, phase 2: webhooks (2026-11-02)

Outbound webhooks for `/v1`. A customer registers an https URL, and Talyn sends signed `POST`s to it for session, chat, pull request, merge queue and code review events. The guide is `docs/api/webhooks.md`.

What shipped:
- Migration `0101_api_webhooks` (`when` 1790900000021): `api_webhook_endpoints` (secret AES-GCM encrypted, previous secret kept for a rotation window, failure streak), `api_webhook_deliveries` (one row per event per endpoint, `UNIQUE (endpoint_id, event_id)`, partial index on pending `next_attempt_at`) and `api_webhook_object_states`. All backend-pool-only, like `api_tokens`.
- 11 routes under `webhooks:read` / `webhooks:write` (new scopes in `packages/shared/src/publicApi.ts`). The secret is in the create and rotate answers only.
- `services/apiWebhooks/`: `signing.ts` (Standard Webhooks, checked against the spec vector and the `standardwebhooks` package), `urlPolicy.ts` (SSRF rules), `dispatch.ts` (signals to delivery rows), `worker.ts` (the sender), `signals.ts` (the seam the emitters call).
- Events: `session.created`, `session.updated`, `session.archived`, `session.pull_request_opened`, `chat.turn_started`, `chat.turn_completed`, `pull_request.updated`, `pull_request.merged`, `pull_request.closed`, `merge_queue.blocked`, `code_review.completed`, and `ping` from the test route.

Design points:
- Signals are sent where a change happens, not from `subscribeWorkspace`. That fan-out also gets frames relayed from other replicas, so a listener there would enqueue once per replica. Turns are hooked in `turns.ts` beside `claimOrEnqueue` / `finishTurn`, creation in `create.ts`, sessions through `onWorkbenchEmit`, pull requests and the merge queue in `websocket.ts`.
- `signals.ts` is a leaf. Importing the dispatcher from `websocket.ts` made a cycle through `services/public/projections.ts` (`cursorTimeColumn is not a function` at import time). `startApiWebhooks()` connects the seam at boot.
- Exactly once across replicas: a fact with a natural key (a turn number, a merge, a review cycle) gets a hashed event id and the unique key drops a repeat. A change of state uses one compare-and-set upsert on `api_webhook_object_states`.
- The worker claims with a CTE `FOR UPDATE SKIP LOCKED` and uses `next_attempt_at` as a 60 s lease, with a claim token on every settle. No advisory lock. Retries: 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 10 h (8 attempts, about 28 hours). 410 disables at once; 3 days and 10 failed attempts in a row disables with a reason.
- Delivery uses `node:http(s)` with a `lookup` that checks the address it connects to, so DNS rebinding cannot reach `169.254.169.254`. No redirects.
- The idempotency table must not hold a plaintext secret. `define.ts` has two new optional hooks, `idempotentBody` and `replayBody`: create and rotate store their answer without the secret, and a replay reads the current secret again.
- The dispatcher checks the `public-api` flag for the workspace owner (cached 30 s with the endpoint list). No new flag.

Things that did not go as first planned:
- `UPDATE ... WHERE id IN (SELECT ... LIMIT n FOR UPDATE SKIP LOCKED)` claimed more than `n` rows in pglite. The planner can run the subquery again. The claim is a CTE now.
- `session.updated` follows the public status only, not the sandbox state. The public session shape has no sandbox state, so a sleep or a wake would be an event with no visible change.
- No `merge_queue.merged` event: nothing internal says "the queue merged this". `pull_request.merged` covers the merge.
- The first sight of a pull request records a baseline and sends nothing, to avoid a burst of one event per tracked pull request when an endpoint is added. The first sight of a session sends `session.updated`.

## Public API, phase 2: session work, memory and repository settings (2026-11-02)

Part 1 of phase 2 adds 40 `/v1` endpoints in four new route files under `routes/public/`: `sessionWork.ts`, `chatWork.ts`, `memory.ts` and `repositorySettings.ts`. The guide is `docs/api/session-work.md`. Three new scopes: `repositories:write`, `memory:read` and `memory:write`. No migration.

What shipped:
- Session work: changes, diff, files and file content, scripts (list, start, stop, output), previews (list, one-time link), Create PR, fix checks, resolve conflicts, merge, a thread's sessions, continue as a thread, timing, resize, and `GET /workspaces/{id}/readiness`.
- Chats: `PATCH`, close, the queue (list, remove one, clear) and checkpoints (list, restore).
- Memory: list (paged), save (upsert by name, 201 or 200), get, update, forget (soft delete), restore.
- Repositories: get, settings (sandbox size, preview, setup learning), instructions (get, put, delete) and the setup recipe (get, revert a step).

The handlers call the app's services. Logic that sat in `routes/workbenches.ts` handlers moved to `services/workbenches/sessionOps.ts`, and the app's routes now call it too: `requireReadySandbox`, the changes read with its stored copy, diff, files, config, script start and stop, chat patch and close, the queue removal, resize with `continueWith`, and the preview link. `memory.ts` exposes `memoryListWhere`, so the paged public list and the app's list filter the same way.

Things that did not go as first planned:
- The app's changes route wakes a sleeping box when no stored copy exists. The public route must not wake a box unless asked, so it answers `409` `snapshot_unavailable` and the caller sends `live=true`. `readSessionChanges` takes `wakeWithoutSnapshot` for the difference.
- The script list does not read the config by default: the config lives in the box. Without `live=true` the list has only the scripts that ran, with `command: null`.
- The diff and the file list have no size cap, because the app's routes have none. A huge repository gives a large `file_list`. Paging it would mean one box read per page.
- The GitHub-spending actions (Create PR, merge) count in the create limiter. There is no separate GitHub tier yet.
- Repository settings reads answer from stored settings only. The app's GET runs a detection that reads GitHub when nothing is stored; the API does not, so a settings read never spends the caller's GitHub budget.

## Public API, phase 1 (2026-11-02)

The public API is a separate mount at `/v1`, served to customers as `api.talyn.dev/v1`. It shares the services with `/api/v1` and nothing else. The design is in `docs/PUBLIC_API.md` and the guides in `docs/api/`.

Personal access tokens (`talyn_pat_`) are the only credential. The table `api_tokens` (migration `0100`) stores the SHA-256 of each token, its scopes, an optional workspace binding and the expiry. The management routes are `/api/v1/api-tokens`; only minting is gated on the `public-api` flag, so a person can always list and revoke. Every `/v1` request checks the same flag against the token owner, and the session routes also check `workbenches`.

Phase 1 has `GET /me`, workspaces and repositories (read), sessions (create, list, get, archive, restore, retry), chats (create, get, send a message, cancel), transcript pages and two SSE streams. Each route is declared once in `routes/public/` with its scope and its zod schemas. The router mounts the declarations, and `docs/api/openapi.json` is generated from them (`npm run openapi:generate -w @talyn/backend`). `openapi.contract.test.ts` fails when the committed file and the routes disagree.

Things that did not go as first planned:
- The per-IP limit before authentication counts only FAILED authentications. A plain per-IP limit of 300 a minute sat below the per-token limit of 600, so one CI runner with a good token hit the IP limit first.
- `last_used_at` is written in the request, not after it. A write left running after the response outlived the test database and hung the test run at full CPU.
- Migration `0100`. It was `0101` on the branch, behind `0100_usage_billing`. It shipped first, so usage billing moved to `0101` with a later `when` stamp. The drizzle migrator skips a migration whose stamp is older than the newest applied one, so a renumber must also restamp.
- On `main`, session creates go through a seam, `assertSessionPlanAllows` in `services/workbenches/create.ts`, with no cap. On `tom/workbenches` the usage-billing box gate (`assertNewWorkbenchBox`) is the cap, and `/v1` maps its refusals to 402 with the notice in snake_case.
- No Scalar page on the backend. Its "try it" form takes a token, and a page that loads a CDN script must not hold one. The spec is at `GET /v1/openapi.json`.

## Coder previews explain each failed check (2026-11-01)

Tom selected "Preview in Coder" and nothing happened. The panel showed five grey circles, every button was disabled, and there was no message. `which coder` found nothing on his Mac. Two causes were found.

- **The CLI was there, in a folder Talyn did not search.** `hogli devbox:setup` installs its own `coder` in `~/.hogli/bin` and does not add it to PATH. hogli itself prefers that copy. `CoderCli` now finds the binary first (`locate('coder', coderSearchDirs())`): `~/.hogli/bin`, then the login PATH, which always includes `/opt/homebrew/bin`, `/usr/local/bin` and `~/.local/bin`. It runs the absolute path with `execFile` and an argument array, so a Finder launch without the shell PATH still works.
- **The patch came first.** `startCoderPreview` read `GET /workbenches/:id/patch` before any check. That call can wake a sleeping sandbox, and the client has no timeout, so the button stayed busy with no text. Now the checks run first, and the patch read has its own progress text.

What the panel does now. Each check has a state (done, a spinner, failed, or not yet). The steps are CLI installed, Signed in, Workspace running, Worktree ready, Synced and Running. A failed check shows the reason, the exact fix as commands with copy buttons, and the CLI's own output. Talyn never runs a fix command. The panel checks once when it first opens, and "Check again" runs the checks on request. The cases are: no CLI (`brew install coder/coder/coder`; the install script is named only as text), not signed in or expired (`coder login <url>`), signed in to another deployment, a deployment that does not answer (a network error from `whoami` or `list`, or a 30 s whoami timeout), no workspace for the template (Talyn does not create one, because a template asks for choices; it gives `coder create --template <t>`), several workspaces, and a stopped workspace ("Start workspace" runs `coder start` and shows each status). With `hogli.yaml` in the detection reasons, the fixes add `hogli devbox:setup`, `devbox:doctor` or `devbox:start`. "Preview in Coder" still starts a stopped workspace, because the person asked for a preview. Errors from every action, the background turn sync included, stay in the panel as well as in a toast, without Electron's "Error invoking remote method" prefix.

Other silent failures fixed: `appUrls` hid a CLI that could not answer behind the port-forward fallback; a timed-out command gave Node's text with no command name; `coder list` and `coder start` failures could drop stdout; the worktree step had the 120 s exec limit, too short for a `git fetch` of posthog/posthog on a stale checkout (now 10 minutes).

## Merge queue: Trunk's GitHub errors, review waits, and false "blocked" alarms (2026-11-02)

On 2026-11-02 four posthog/posthog PRs (#126944, #126956, #126980, #127084) and #126933 got "merge queue blocked" alarms that asked a person to re-submit them to Trunk. Three more PRs had the same failure on 2026-10-07.

Trunk said "could not start testing because GitHub repeatedly returned errors while Trunk was preparing the test branch". The parser matched the merge-conflict rule ("could not start testing"), so the queue sent a `queue_failure` fix run. The run found nothing and stopped with `TALYN_NEEDS_HUMAN`. The parser now sets `githubFault` on that sentence and on "GitHub repeatedly reported that a merge was already in progress" (#124994, which read as `cancelled`). The queue then sends no fix run. It re-submits after 5, 10 and 20 minutes inside the per-head budget of 4 submissions, waits without a limit while GitHub is down, and after the budget parks with a GitHub reason. These count against the repo's queue health like a dead CI runner. `POST /pull-requests/:id/merge-queue/resubmit` re-arms a parked entry (client: `resubmitMergeQueue`).

#126933 was APPROVED and green. GitHub reported `mergeStateStatus: BLOCKED` because master merges only through Trunk, and every approved, green PR there reads BLOCKED. A fix run read that BLOCKED as "probably needs an approving review". The queue parked the entry, sent the alarm, and released it on the next pass, because a gated base does not count bare BLOCKED as a blocker. Now a `needs_human` run on a PR that GitHub shows clean (`!queueBlockedFor`) is accounted quietly (`fix_run_needs_human_superseded`) and the clean path submits or merges. A real blocker (red required check, human gate, requested changes) still parks and alarms.

A missing review is read only from `reviewDecision === 'REVIEW_REQUIRED'`, never from BLOCKED. R7b (`awaiting_review`) now accounts a finished fix run quietly, so the approval does not replay the old refusal as an alarm, and sends ONE `merge_queue:review_wait` reminder after 24 hours. The wait start and the reminder are read off the entry's own timeline (`reviewWaitFor`), so no column was added. The front ends do not listen for that event yet.

A `needs_human` fix task the queue moved past is marked on `metadata.needsHumanResolved` (no new `TaskStatus`). `taskNeedsHumanOpen` in shared is the reader; it compares with `completedAt`, because the task row is reused by the next dispatch. The UI does not use it yet.

The stopping rule in the mergeable prompt now says to write only what was verified, that BLOCKED does not say why, to read `reviewDecision` before claiming a review is missing, and never to stop only to have a PR re-submitted to a merge queue.

## Agent speed guidance and session resize (2026-11-01)

A real posthog/posthog session spent 48 of 110 minutes in `sleep 200`..`sleep 580` loops, 25 minutes in whole test suites that each hit the 10-minute command limit, and 10 minutes compiling `sqlx-cli`. Two changes address the agent's part of that.

The briefing (`talynBriefing.ts`) has a short Speed section, and a new `talyn-speed` skill gives the details: read memory and the repository's instructions for setup facts first, install prebuilt tools, run the changed files' tests first and a whole suite once, and check a long background command with waits of 60 seconds or less. No per-turn note was added, because the briefing is static and cached. The briefing's line about setup steps names no tool, so it stays true before a setup-step tool exists.

`talyn_resize_session` moves a session to a box of another size. The fleet cannot change a running box's memory or CPUs, so a resize is a move (`move.ts`, reason `resize`). It never cuts a turn. The request goes on the row as `settings.resizeTo`, and the end of the turn, the next turn start, or an idle session applies it. Every later box of the session keeps the size (`settings.sandboxSize`). `continue_with` queues a Talyn message, so the next turn starts on the new box. A size refusal is strict for a resize: the move fails, the session keeps its box, the request is cleared, and the transcript says why in the existing refusal words. A resize is tried once and records no move backoff. `remember_for_repository` writes the existing per-repository size (`repositories.settings.sandboxSize`).

`talyn_restart_session` (and **Restart sandbox** in the session menu and the Sandbox panel, `POST /workbenches/:id/restart`) moves a session to a fresh box of the same size (`restart.ts`, move reason `restart`). The fleet gives a box its MCP servers only in the create body and has no way to change them on a running box, so a server connected after the box started reaches the session only on a new box. The request goes on the row as `settings.restartRequestedAt` and is applied like a resize: at the end of the turn, at the next turn start, or at once when the session is idle. Any move that claims the row after the request answers it, because that move also makes a fresh box: `commitMove` clears the request it saw at its claim, and a request made during the move stays. A restart is tried once and records no move backoff.

Two things came up. First, the transcript dropped every `system` note except two subtypes, so the move, size-fallback, low-disk and account-switch notes were stored and never shown. `SESSION_NOTE_SUBTYPES` in `transcript.ts` now shows them, with the new resize notes. Second, a branch rename that runs during a move renames the old box after the export. A resize now waits for this process's in-flight branch naming first (`settleBranchNaming`). The other move triggers still have that small window.

The tenant's limit is not known before a create, because YAS has no read for it. So the tool cannot refuse an over-limit size at call time. The refusal arrives at the move, and the transcript note reports it.

## Turn time report and the setup learner (2026-11-01)

A real posthog/posthog session spent 48 of 110 minutes in `sleep` loops, 25 minutes in whole test suites and about 10 minutes compiling `sqlx-cli` because it was missing. It also started Docker by hand. Two features come from that measurement.

**The time report.** When a sandbox turn ends, `turnInsights.ts` reads the turn's tool calls once and stores a small report in `workbench_turn_timings` (migration 0099). The read returns only the fields of `tool_use` and `tool_result` blocks, never whole events. It returns output only for failed calls. A call runs from its `tool_use` event to its `tool_result` event. The rule table in `packages/shared/src/turnTiming.ts` puts each call in a category: tests, installs, builds, Docker and services, waiting, git, reading or other. Model time is the wall time that no tool call covers. `GET /workbenches/:id/timing` and `talyn_session_timing` add up the stored rows. The event times are storage times, batched about every 250 ms.

**The setup learner.** The same job takes setup steps from the turn's shell calls that succeeded: package installs, the rustup, uv and pnpm installers, GitHub-release downloads, `docker compose up`, the Docker daemon, services, `createdb`, and commands that only set environment variables. A failed call that printed "command not found" is linked to the install that fixed it, and the replay is guarded with `command -v`. Each step is rewritten into a fixed, quoted form. The steps go in `repository_setup_steps`, one row per distinct command.

Steps apply automatically, and there are two places. A new box runs every live step after the repository's own setup, at once (`withLearnedSetup` in `loadWorkbenchConfig`). The repository's own setup runs first in a subshell, keeps its exit code, and a failed learned step does not stop the others. Install steps also go into the bake, after the repository's own bake steps, but only when the recipe has had no new step for 15 minutes. The promotion happens when a box is created, because that is when the bake is sent. A changed bake is how the fleet is asked to bake again: a burst of sessions gives one bake change, not one per session. The fleet's operator rebake endpoint is not used.

The safeguards: no step holds a secret (token shapes, secret-looking names, URL passwords, long random strings); a downloaded script piped into a shell is applied only for rustup, uv and pnpm; nothing that sends data out, pushes code or reads a credential file; at most 20 live steps; every added and every applied step goes to the debug bus with its session. A step that failed in a bake (read from the sandbox record's `bakeSteps`, at most every 10 minutes per repository) leaves the bake with the reason and stays in the box setup. A person can revert one step (sticky: it is not learned again) or turn learning off for a repository, which also stops applying the recipe. `talyn_record_setup_step` lets an agent add a step through the same refusals.

Not done: no UI yet; no cheap-model summary (the rules were enough for the cases measured); environment exports are written to `~/.bashrc`, which a non-interactive shell does not always read.

## Hosted preview links (2026-11-01)

A session's port now has a URL that works in a plain browser: `https://<id>-<port>.preview.talyn.dev`. It is for the web app, which has no local forward, and for share links from the desktop. `PREVIEW_BASE_DOMAIN` turns it on. Unset, nothing changes.

The design is a one-time ticket that sets a host-only cookie. `POST /workbenches/:id/ports/:port/ticket` mints the ticket. `/__talyn/auth` on the preview host spends it once and sets `__Host-talyn-preview`. A router mounted before CORS and the API serves every request on a preview host, so the app's own `/api/...` paths reach the app and never the API. Each request checks the cookie, the owner's access, the flag and the session state, with a 20-second cache. Migration `0098` adds three pool-only tables. Tickets and cookies are stored as hashes. See `docs/WORKBENCHES.md` § Previews for the rules.

Three things came up on the way. First, all preview hosts are one site, so `SameSite=Lax` does not stop one preview from sending requests to another with its cookie. The router refuses `same-site` and `cross-site` requests that are not top-level page loads, and a socket must carry its own page's Origin. Second, fetch resolves `..` and `%2e%2e` in the path that the backend sends to the fleet. A crafted path could leave the ports route and call another fleet route with Talyn's fleet token. Both the new router and the existing ports route now refuse such a path. Third, the HTTP proxy code moved out of `routes/workbenches.ts` into `services/preview/portsHttp.ts`, and the socket splice in `portsWs.ts` is now one relay that both the ports route and the preview host use.

The infrastructure is not set up: a wildcard DNS record and a wildcard certificate on the Railway backend service.

## Trunk merge ETA backoff and labels (2026-10-30)

Trunk reads pause for one API key after a 429. A 503 with `Retry-After` also pauses reads. The backend accepts seconds or an HTTP date, defaults to one minute, and limits the pause to 15 minutes. Each replica keeps its own pause, keyed by a hash of the API key. Concurrent PRs share one repository lookup. A failed lookup can retry on the next request.

A repository lookup 404 now shows that the key cannot see the repository. PR and queue 404 responses keep their prior meaning. The shared formatter labels failure resolution estimates as such. Other unfamiliar estimate kinds receive a neutral label.

## Trunk merge ETAs move to the v2 API (2026-10-29)

Trunk is retiring its v1 API and the organization API token that goes with it. The merge ETA now reads Trunk's v2 API with a v2 API key (`Authorization: Bearer trunk_v2_…`). An organization admin creates the key under Settings → Developer → API Keys. A key with no permissions is enough, because every read is allowed without one.

One v1 call became up to three v2 reads. `GET /v2/repositories?providerUrl=` gives the repository id, which is cached for an hour per key and repository. `GET /v2/pull-requests?repositoryId&number` gives the PR record and its `queueEntry`. `GET /v2/pull-requests/{id}/queue-entry-estimate` gives the estimate, and it is called only while the entry is active. The PR is looked up by number, so the landing branch is no longer read. `ESTIMATE_NOT_ENABLED` (404) answers `no_estimate`. `PR_NOT_IN_ACTIVE_STATE` (409) answers `not_queued`. The v2 API answers 404 for a read it will not authorize. Repository lookup 404 now reports `no_access`; PR or queue 404 reports `not_queued`.

The parser maps v2's camelCase onto the shared snake_case vocabulary. For example, `testsPassed` becomes `tests_passed`, `onTrack` becomes `on_track`, and `pastTypical`/`pastP95` become `behind`. The front ends did not change, apart from the Settings card's copy. The guessed list of "late" values went away because the enum is now published.

Saving a key refuses anything that does not start with `trunk_v2_`. A row that still holds a v1 token reports "Reconnect needed" with a reason that says it is a v1 token, and the ETA route answers `reauth_required` without calling Trunk.


## Lost session work, a stuck turn and Slack sessions (2026-10-29)

Three problems and one new feature landed on 2026-10-28 and 2026-10-29. Each has its own section below.

### Slack sessions

Migrations 0090 (`slack`) and 0092 (`slack_sessions`) add Slack as a way to start a session. The code is in `services/slack/*` and `routes/slack.ts`.

Talyn never posts in Slack. The bot has no `chat:write` scope. Status shows as one reaction on the trigger message: eyes, hourglass, check, link, tada, x or question. Talyn removes only the reactions it added.

A session starts from three triggers. The first is a per-user trigger emoji (`slack_user_links.trigger_emojis`, skin-tone suffix removed). The second is an @mention. The third is a DM. The `workbenches` flag gates all of them. There is no separate Slack flag, and the `releaseScopes` of `workbenches` include `slack`.

A person links Slack with Sign in with Slack (OIDC). The link never uses email. Rotating bot tokens refresh under a lease column, so no pool connection stays held. Signed events are stored once, by `event_id`.

Repository choice follows a fixed order. First an explicit link. Then a name or alias. Then per-channel memory, where corrections count double. Then at most two GitHub code searches. Then Talyn asks: it adds the question reaction, sends a `slack:notice`, and keeps a pending start route. Thread text is quoted as untrusted, inside a fence it cannot close.

The custom emoji endpoint `GET /slack/teams/:teamId/emoji` needs the `emoji:read` BOT scope.

Production problems found live: Event Subscriptions were Off in the Slack app. The `SLACK_APP_CLIENT_ID` and `SLACK_APP_CLIENT_SECRET` variables were missing. The settings card fetched custom emoji only once, so a Reconnect did not show the new list. The card now fetches again when the window gets focus.

### Lost session work (2026-10-29)

Session 2f57581c ran Postgres, Redis, ClickHouse and Zookeeper in a 4 GiB box. The host balloon kept inflating. The guest console showed `virtio_balloon: Out of puff!`. The guest worker lost its control channel three times. The fleet stopped the box as wedged. Talyn rebuilt it from the GitHub branch and lost about 30 minutes of uncommitted work.

Fix in YAS: commit 2fcdd8b changes the balloon policy. It deflates fully under pressure, waits 10 minutes before the next inflate, and inflates only from free memory. Restored guests keep their size. Commit 934d079 limits `/dev/shm` to 25% of RAM. Commit 81caba0 sets `oom_score_adj` to -1000 for the guest worker. Tenant processes start through an `--exec-killable` shim.

Fix in Talyn (migration 0094, `workCheckpoint.ts`, `workStorage.ts`): the box bundles the work and streams it to the private Supabase Storage bucket `workbench-work`. A save runs after every turn and every minute during a turn. A slow save backs off, up to 5 minutes. After a loss, Talyn restores from the bundle. It tries to resume the old box first. Talyn pushes no git refs to save work. The owner decided this, because a public repository would expose unreleased fixes.

Lesson: saved work must never depend on the box surviving.

### Stuck turn (2026-10-29)

An agent produced output with characters that Postgres jsonb rejects. Every batch failed the same insert. The adopt-failure counter reset when bytes were read, not when a batch was stored. It always said "failure 1" and looped forever.

Fix (fbfdedf6de): `jsonSafe.ts` removes NUL and lone surrogates before the jsonb write. The counter resets only after a stored batch. The log shows the Postgres cause without query parameters.

Lesson: a retry counter must reset on the step that proves progress, never on an earlier step.

### Session branch names

After the first turn, the agent's suggestion renames the allocated branch before any push. The suggestion is the PR title on the auto-PR path. Otherwise the cheap model gives it. Local sessions reserve and confirm the name through the backend (migration 0091).

### Session sandboxes

The Talyn MCP server `talyn` runs inside sessions with a per-session token (migration 0093). It has an allowlist. A session archives itself after the turn. The limits are 3 creates per hour and depth 2.

Sandbox size is per repository. Standard is 4 GiB and 4 vCPU. Large is 12 GiB and 6 vCPU. Talyn detects large from compose files. Talyn's YAS tenant has no memory maximum, so only the host budget limits it. Sessions send `policy.github.readAllRepos`.

YAS commit 9fdb09b makes GitHub REST open by default, with a blocklist: settings, access, protection, secrets and fake CI results. Git pushes reach only the box's own repository. Commit 9395ff9 closed a hole. Before it, a git push to ANY repository that the token could write passed the proxy.

Repository instructions written in Talyn (migration 0095) reach the box as `CLAUDE.local.md` or `AGENTS.override.md`. Both names go in `.git/info/exclude`.

### Operations lessons

Migrations on parallel branches collided twice (0090 and 0094). Pick the number at ship time. Keep the journal `when` values increasing in ship order. If not, drizzle silently skips a migration.

For CI, run one watch loop at a time, at most every 3 minutes. Five 1-minute loops hit the owner's 5000 per hour GitHub limit.

A test that pins a flag definition must change with the flag.

## PostHog Code logs stopped streaming (2026-10-28)

Running PostHog Code tasks showed "Running in the cloud — fetching logs…" for their whole run. The watch heartbeats arrived, and no stream ever logged `opening SSE stream`.

Cause: `refresh-logs` calls `postHogCodeStreamer.ensure()` while it holds the request's owner-scoped transaction. `ensure()` starts `run()` without waiting, so `run()` inherited that transaction through AsyncLocalStorage. The transaction commits when the response is sent. The stream's next query (the OAuth token read or the transcript write) then waited on a finished transaction and never returned. The entry stayed in `active`, so every later `ensure()` from the poller returned early, and the run never streamed. Cancelling a task removed its entry, and only then did the poller's backfill run.

Fix: `ensure()` starts `run()` under `runWithoutScope`, the same pattern as the workbench turn loop. The test puts `ensure()` inside a fake request scope and checks that the stream's calls see no scope, for a live attach and for a backfill.

Lesson: any fire-and-forget work that a route starts must leave the owner scope. Code that awaits inside the request is safe. Code that keeps running after the response is not.
## Keep session credentials available during saves (2026-10-27)

Pending archives and live restores can obtain credentials for their current sandbox.
Moves can obtain credentials for the recorded source and target, each on its recorded host.
Completed archives and unrelated or obsolete sandbox IDs remain forbidden.
Git saves that fail with `could not read Username` keep their retry schedule, including after eight failures.
A successful retry clears the stored error.
The boot repair re-arms affected archives once when their recorded sandbox state is running or suspended.
This repair runs before sandbox maintenance starts, so the reaper preserves those pending saves.

## Protect session identity and remove unused sandboxes (2026-10-27)

Generated branches now skip all session branches, including archives, and existing GitHub refs.
PR links require a recent PR or a recorded push. Earlier closed or merged PRs cannot match.
Migration 0089 records link times and pushed commits. It also adds branch reservations and maintenance claims.
Legacy link times use the last session write only when that write precedes the merge.
Unknown legacy link times stay unset. The backfill does not guess them.
The merge backfill runs at boot and every ten minutes. It removes stale links and uses the existing archive function.
The sandbox reaper runs at boot and every five minutes. Both jobs use atomic claims with expiry checks.
The reaper keeps current boxes, active move targets, and pending archives. Known orphans have a thirty-minute grace period.
Boxes without a session row have a twenty-four-hour grace period. Only names with `talyn-wb-` qualify.
Set `WORKBENCH_REAPER_DRY_RUN=1` to log proposed deletions. The default permits deletion.


## Archive sessions when their PR merges (2026-10-27)

Merged webhook payloads, monitor close-outs, and PR refreshes now request the same session archive.
The lookup matches the linked PR by repository and number across owner workspaces.
Migration 0088 adds lookup indexes and guards for overlapping backend versions.
The rule waits until every running chat finishes. Queued messages stay queued.
The normal archive service saves the branch and uncommitted work before it deletes the sandbox.
The archive and one system note commit together. Stored PR identities prevent another archive after a restore.
The existing archive sweep recovers a crash after the last turn commits. No GitHub polling was added.


## Repair session continuity during deploys (2026-10-27)

Migration 0087 adds parser snapshots, deferred queue flags, archive retry dates, sandbox generations, and backup leases.
Turn records commit in batches of 50 records or 250 ms, with their offset and parser state.
Script output commits every 150 ms or 64 KiB. Each batch produces one socket frame.
Detached followers release their leases. Adoption runs every five seconds during startup, then every fifteen seconds.
A failed database batch retries three times. Continued failure releases the turn without ending its agent.
Turn attempts have separate process files. Finished turns remove those files after their events commit.
Script logs use 8 MiB segments. The follower removes committed segments and retains the last segment.

Restore cancels pending archives and uses an existing sandbox when possible.
Eight archive failures retain the sandbox and show the reason and Retry action in both History views.
Provisioning stops safely during a drain. Setup results belong to the sandbox generation that ran them.
Cancelled queues stay stopped. Only a deferred drain starts messages from the sweep.
Backup workers claim one row at a time, clear successful work, and delay failed work.

## Split session changes (2026-10-27)

The changes route returns uncommitted and committed files in one quiet exec.
Uncommitted changes compare the working tree with HEAD and include untracked files.
Committed changes compare HEAD with the merge base.
The old combined fields remain available. Diff requests accept a scope and default to the combined comparison.
The existing statistics column stores both totals. Its legacy totals now contain only uncommitted changes.
Both clients show separate collapsible groups. Their sidebar counts use only uncommitted changes.


## Keep sandbox work through backend deploys (2026-10-27)

Migration 0086 adds turn ownership, heartbeats, byte offsets, script runs, and pending backup markers.
A turn renews its lease every 20 seconds. A sweep claims leases older than 90 seconds every 30 seconds.
The claim compares the saved owner and heartbeat. Event writes also check the owner and turn number.
Legacy turns remain protected for 30 minutes. They remain protected longer while their agent process is alive.

A detached supervisor stores output and an exit file in the sandbox.
Each parsed record and its byte offset commit together. A new owner rebuilds parser state from the saved prefix.
It writes only events after the saved offset. It uses the same completion path, queue, PR link, and backup trigger.
No turn sweep kills an agent. A dead agent without an exit file reports “The agent stopped unexpectedly.”
Draining stops new turns. Existing followers continue until two seconds before the configured drain deadline.
The default drain window is ten seconds. The backend leaves all sandbox processes running when it exits.

Terminals already use stable tmux sessions. Both clients now reconnect without adding error lines.
The bridge replays recent history. Both error renderers now display the result message they previously ignored.
Scripts store their offsets and recent output. Clients reload that output after reconnect and reject repeated offsets.
Setup and archive scripts reuse their stored run on the same sandbox. Pending agent backups retry after restart.

Audit: moves and pending archives already have durable leases and recovery sweeps.
Provisioning retries its idempotent steps at boot. (2026-11-03: a provision now holds a claim across instances, and the clone script takes a lock. See "Workbench provisioning: one owner across instances".)
PR creation can find an existing PR for its branch. Adopted turns repeat completion when necessary.
Imports still lack a durable completion record for partially copied transcripts.
Preview servers survive, but an active forwarded HTTP request can end during deployment.
Those import and preview gaps need separate changes before all session activity can be called deploy-transparent.
Legacy agents have no output log, so their missing output cannot be recovered by this migration.

Checks: the shared and client packages build. Backend, desktop, and web type checks pass.
ESLint passes on all changed TypeScript files. Targeted database and stubbed-fleet tests pass.
The desktop checks pass 52 tests. The web checks pass 50 tests.
Socket checks cannot bind a local listener in this sandbox. They fail with EPERM before the test body.
No production build, commit, push, or branch change was made.

## Archive sessions immediately (2026-10-27)

Migration 0085 adds a durable archive marker, a lease, and a retry count.
Archive requests return after the marker is written. A detached worker saves the work before it deletes the sandbox.
A sweep checks pending archives every minute. A timestamp comparison gives each archive to one worker across backend instances.
Failed saves keep the sandbox. Retries use increasing delays. Restore waits until the archive completes.
Archive can stop a sandbox refresh. The refresh keeps its lease through cleanup and cannot commit after archive starts.
Both apps keep the composer and controls available during refreshes. Clean refreshes add no chat note.
Notes report only files, conversations, or running processes that could not continue.

## Keep agent memory after sandbox loss (2026-10-27)

Migration 0084 adds compressed backups for agent conversations. Each completed turn starts a backup without waiting for it.
Backups read only new bytes, in chunks of 2 MiB. Each chunk has a checksum.
A smaller file resets the backup. Files above 256 MiB stop the backup and produce one debug event.
Recovery and archive restoration restore each usable conversation before queued turns start.
Other chats receive a hidden recap on their first turn. It contains recent user and assistant text, up to 24 KiB.
A database trigger removes old backups when a session ID changes. Chat deletion removes backups through the foreign key.

## Code review flag removed (2026-10-26)

The `code-review` PostHog flag was released to every account, so the code no longer reads it. Code review is always available.

**What changed.**
- **Register.** `codeReview` is gone from `packages/shared/src/featureFlags.ts` and from `ACCOUNT_FEATURE_FLAGS`. `GET /features` no longer carries a `codeReview` key, and the `Features` type no longer has one.
- **Backend.** `services/codeReviewAccess.ts` and its test are deleted. The routes no longer answer 403 `code_review_unavailable`. The cycle start, the fix run, the unit dispatch and the snapshot trigger no longer check the flag. The `not_available` refusal is gone from the start and fix outcomes. The MCP code review tools are always listed.
- **Clients.** Both forks draw the nav item, the panel, the settings section, the settings card, the onboarding step and the once-ever intro without a flag check. `onboarding_completed` no longer sends `code_review_offered`. `codeReviewOffered` stays in `@talyn/shared` as a deprecated stub that answers `true`, only because both `PRDetailSheet.tsx` forks still call it. Delete it with those calls.
- **Kept.** The plan gates are unchanged: the free-plan cycle limit and the Unlimited gate on automatic review. The workflow code `code_review_unavailable` stays, because a start with no reviewer still uses it and stored run history holds it.

**Release notes.** The flag went to `availability: 'general'` on 2026-09-28, which already replayed the withheld `code-review` highlights. Deleting the flag changes nothing more: `isGatedFeature` answers false for a key the register does not know, so stored highlights tagged `codeReview` stay visible to everyone. New `feat(code-review)` commits are not tagged.

**Older desktop builds.** A build from before this deploy reads `features.codeReview === true`. The key is now absent, so that build hides code review until it updates.

**Next step, AFTER this deploy.** Delete the PostHog flag `code-review` (id 913388 in project 459813). Do not delete it first. The backend fallback for this flag was OFF, so a backend that still reads it would turn code review off for everyone.

## Trunk merge-queue ETAs on PR rows (2026-10-26)

A PR in Trunk's merge queue now shows when it will merge: "Will merge in ~12 min · Starts testing in ~3 min · 2 PRs ahead", with a muted "running long" when Trunk says a time is behind. Talyn read Trunk's queue state only from GitHub before (its PR comment and `trunk-*` labels). This is the first call to Trunk's own API.

**What was built.**
- **Flag.** `trunkMergeEta` (`trunk-merge-eta` in PostHog), fallback OFF, `availability: 'gated'`, env override `TRUNK_MERGE_ETA_ENABLED`. It is in `ACCOUNT_FEATURE_FLAGS`. Every route gates on the caller, the same subject `GET /features` answers for.
- **Token.** A per-workspace Trunk org API token on an `integrations` row of type `trunk`, encrypted with `tokenCrypto`. No migration. `GET /trunk/status` says only `connected` and `needsReauth`. `PUT` and `DELETE /trunk/token` set and remove it. A 401 or 403 from Trunk writes `reauthRequiredAt` on the row, and only for the token that failed (matched on the envelope's ciphertext). A new token or a later successful call clears it.
- **Call.** `services/trunk/client.ts` sends `POST https://api.trunk.io/v1/getSubmittedPullRequest` with `x-api-token`, the spec's by-number body (`repo { host, owner, name }`, `pr { number }`, `targetBranch`) and `includeEstimatedTimeToMerge: true`. The timeout is 8 s. Each call goes through `debugBus.recordHttp` as service `trunk`. `targetBranch` is the PR's landing branch (a stack's base), read from `last_summary` in SQL.
- **Parser.** `services/trunk/parse.ts`. The ETA block is not in Trunk's published OpenAPI spec yet, so every field is optional. Any `status` but `available` means no ETA. An unknown enum value reads as `unknown`. The parser never throws. "Running long" comes only from pace values that clearly mean late (`behind`, `late`, `overdue` and similar), because Trunk documents only `on_track` and `holding`.
- **Endpoint.** `GET /pull-requests/:id/merge-eta` answers `{ eta, reason?, queueState?, stateChangedAt?, fetchedAt }`. It does not call Trunk when there is no token, the PR is not open, or Talyn already knows Trunk does not hold the PR (the cached comment observation, then the labels). Answers are cached in memory for 60 s per PR and token, and concurrent asks share one call. There is no poll loop.
- **Clients.** `api.pullRequests.mergeEta` and `api.trunk` in `@talyn/client`. `formatEtaDuration` and `describeMergeEta` in `@talyn/shared` do the wording for both apps: round up to whole minutes, nearest 5 minutes from an hour up, "any moment" for a time that has passed. `TrunkMergeEtaChip` sits in the PR row's badge group on every page, for a PR whose external queue state says Trunk still holds it. It asks only while the row is on screen and the window is visible, refreshes every 60 s and counts down every 30 s. `TrunkSettingsCard` sits under the GitHub card in Settings → Integrations. Both are forked into `apps/web`.

**Not verified.** The ETA fields and `includeEstimatedTimeToMerge` come from Trunk's example, not from its spec. The token is not checked against Trunk when it is saved, because the API has no endpoint for that without a PR. A bad token shows as "Reconnect needed" after the first ETA request.

## Session previews, the web sessions UI, and a PR tab (2026-10-24)

**Previews.** A session can run its repository's app and open it in a browser. A
per-repository target decides where the app runs: the session's sandbox, or the person's
own Coder workspace. See "Previews" in [`WORKBENCHES.md`](./WORKBENCHES.md).
- Coder is for preview only. The agent stays in the sandbox. Talyn applies the session's
  patch to a worktree in the Coder workspace, because a PostHog-sized stack does not fit in
  a sandbox.
- The desktop does all Coder work through the person's `coder` CLI. PostHog's deployment is
  reachable only on the tailnet, and Talyn must never hold a Coder token.
- Previews use the `workbenches` flag. A separate `session-previews` flag was added and then
  removed: previews exist only inside sessions, so a second switch decided nothing.
- The YAS ports route costs one request token per request, but production sets no tenant
  API rate. So a separate ports bucket is not needed now.

**Background runs wait for a live session.** The merge queue, auto-keep, workflows and code
review auto-fix stand down while a session works the same pull request. A manual fix that
would race a session answers 409 `pr_has_session`.

**Other work.** The web app has the sessions UI (sandbox only, with its own key table). The
session panel has a "Pull request" tab. The desktop finds local checkouts at startup and
does not read network mounts. Sidebar state icons have colour, and merged is purple. YAS
session boxes send loopback traffic directly (`NO_PROXY`), so a repository's local MCP
server is reachable.

## Open a pull request when the agent finishes (2026-10-22)

New sessions enable automatic PR creation by default. The person can change the device default in Settings.
The session Actions menu changes the setting for one session.
Both runtimes give the agent a standing instruction while the session has no linked PR.
A successful turn opens a PR when its final reply contains valid PR details. Talyn commits and pushes the branch.
The transcript shows a PR card in place of the JSON block. Explicit Create PR turns keep their existing path.

## Image previews in session chat (2026-10-22)

User message events now keep each attachment path. The transcript shows image previews and file chips below the user's text.
The composer caches new previews. Older sandbox images load through a private, authenticated route with a 10 MB limit.
Local images load through a restricted desktop bridge read. Clicking a preview opens a dialog.

## Link merged and closed pull requests to sessions (2026-10-22)

The session link route accepts open, merged, and closed PRs from its repository.
It tracks each PR with its real state and merge time.
Open PRs keep their branch checkout rules. Closed PRs leave the session branch and worktree unchanged.
The link dialog now has one search field, a filter for closed PRs, and keyboard selection.
Link errors appear in the dialog so the user can try again.
## A GitHub search incident took the authored PRs off the list (2026-10-22)

During a GitHub incident ("Errors loading Issues, Pull Requests, and search results"), most of the authored PRs left the PR list. They came back when GitHub recovered.

**Cause.** The poll rewrites the `authored` and `reviewRequested` flags from the search results. The per-repo search ignored `incomplete_results`, so a partial answer counted as the full list. `reconcileRelationshipFlags` then set `authored` to false on every PR the search left out. The sweep did not close the rows, because a GraphQL lookup protects it. The rows stayed open but left the "PRs" tab.

**Fix.**
- `searchPullRequestNumbers` now throws on `incomplete_results`. `pollRepo` then refreshes the tracked rows and keeps their flags, as for any search failure. The batched search already skipped an incomplete chunk.
- A PR whose summary author is the viewer keeps `authored`, whatever the search says, in the reconcile pass and in the upsert. The author of a PR does not change. The login comes from `last_summary ->> 'author'` in SQL, so the summary blob does not ship.

**Still open.** `reviewRequested` has no equivalent guard. A degraded search that answers 200 with no `incomplete_results` flag can still clear review requests until the next good poll.

## A spent REST budget paused every GitHub call, and Refresh said nothing (2026-10-22)

Tom's PR PostHog/secrets#77 opened at 11:34 and did not reach the list, even
after a Refresh. His `core` REST budget had run out at about 11:33. A REST
403 with `x-ratelimit-remaining: 0` set the account's rate gate to `'all'`, so
GraphQL (4,499 points left) and search (30 left) were refused too. The
webhook refresh for #77, one GraphQL call, was among them. The Refresh failed on
all 13 repos in 0.3 s and the button still reported success.

**The gate now pauses only the budget that ran out.** `parseRateLimitResponse`
returns a `scope`: `x-ratelimit-resource` names a primary budget (`core` →
`'rest'`, `search` → `'search'`, `graphql` → `'graphql'`). A secondary limit
(429, `retry-after`, or the "secondary rate limit" body) is still `'all'`, and so
is a primary limit with a missing or unfamiliar resource name. `search` is a new
scope because `/search/*` is REST on the wire with its own budget.
`apiKindForEndpoint` picks the kind in `apiRequest`. Settings → Developer still
shows only the REST and GraphQL pauses, not search.

**A Refresh now says when it did not work.** Pass 1 records each repo it could
not search or fetch. `POST /repositories/poll` answers 503 with a sentence when
it reached GitHub for NO repo (a rate limit says when to try again), 200 with
`failedRepos` and the first reason when some failed, and `skipped: true` when
another poll held the guard. Both apps show it as a toast.

**What spends the budget is not known yet.** Measured at 11:50–11:52: about 75
REST calls a minute, about 4,500 an hour. Reading the code ranked the merge
queue's group walks first (`rerequest_failed_checks` and `fire_fix_run` repeat
REST with no cooldown when the result is a no-op or a task-limit deferral), then
the webhook access index (`canAccessRepository`, cached 60 s, about 750 an hour
for 13 repos), then the auto-keep watcher's `readFailingChecks` before a
deferred dispatch. `githubRestUsage.ts` now logs, every 5 minutes, the top REST
endpoint shapes for any account on pace for half its hourly budget
(`[github-rest] …`). Fix the real top consumer from that line, not from the
ranking above.

Two related decisions are Tom's and were left alone. The access cache's 60 s
lifetime is a security bound (a revoked permission must stop admitting webhook
data within a minute). And while REST is paused, `canAccessRepository` fails as
"unavailable", so every webhook for the account is dropped until the pause ends.

## Refresh ran past the client timeout after a restart (2026-10-22)

After a production restart, Tom pressed Refresh. `POST /repositories/poll` ran
for 300 s and the client gave up (`499 300010ms` in the Railway HTTP log). The
button then re-read the cached list, so nothing changed. Other requests in that
window were fast, so the time was inside the poll of his own workspaces.

**The searches were one known cost.** The poll ran 3 or 4 GitHub searches per
watched repo, one after another, against a budget of 30 a minute per account.
Tom's 13 repos cost about 40–50 searches, which is about 1.5 minutes at the limit.
`searchRelationshipsBatched` now runs each search once per workspace, with one
`repo:` qualifier per watched repo. `searchPullRequestNumbersByRepo` groups the
results by `repository_url`. Three rules carry it:
- **A chunk falls back to the per-repo searches** when its search fails, comes back
  partial (`incomplete_results`), or has more than GitHub's 1,000 results.
- **A repo with no results and tracked open rows asks per repo.** GitHub silently
  leaves out a repo the credential cannot see when a query names several. Reading
  that silence as "no open PRs" would clear Mine / Review on every tracked row.
- **The limit is the URL, not the qualifier count.** Measured: a 200-repo query
  (about 7.2 KB encoded) worked, and a 300-repo one returned 414.
  `BATCH_SEARCH_MAX_QUERY_BYTES` is 6 KB.

What is lost: a repo the App cannot see, with no tracked rows, no longer logs the
"grant access" notice. It had nothing on the list either way.

**The searches do not explain 5 minutes, and the cause of the rest is not known.**
One poll write failed at 10:01:01 (`update "pull_requests" set "state" …`), and
the log line had dropped its cause. The likely suspect is the row-lock wait of
2026-10-12, with a webhook backlog after the outage. That is not confirmed. The
poll's error logs now print `describeError(err)`. Each forced poll logs one line
(`forced poll of workspace … took …, searches …, slowest: …`). The next slow
Refresh will show where the time went.

**Later that day: the Refresh wrote through the request's transaction.** With
the batched searches deployed, a Refresh still ran for minutes and never logged
its timing line. `upsertFromBatchResult` reaches the DB through `getDbClient()`,
and inside a request that is the owner-scoped TRANSACTION, not the pool. So one
Refresh held a row lock on every PR it wrote until the response. Other writers
of those rows waited up to the 30 s statement timeout, which is probably the
failed `UPDATE` above. When the client gave up at 300 s, the scope closed and the
poll went on writing through a finished transaction. A GitHub wait over 30 s
could also trip the idle-in-transaction timeout and roll the writes back. Either
way the list did not change. `forcePollForOwner` now runs in `runWithoutScope`,
as every other poll does. The owner check is the workspace list it polls, not RLS.

**A Refresh now answers when the NEW PRs are on the list** (Tom's ask: "prioritise
getting the PRs into the list, even if they're in an unknown state"). Pass 1
(`discoverWorkspace`) runs the searches and fetches only the PR numbers with no
open row. It writes each GraphQL chunk as it lands (`onChunk` on
`batchPullRequestsByNumber`) and hands UNKNOWN mergeability to the deferred
settler instead of retrying inline. The HTTP request returns after pass 1 for
every workspace. Pass 2 is the old full poll (refresh, close-out, flags), reusing
pass 1's searches. It runs in the background under the same poll guard, writes
chunks as they land, and reaches the client as `pull_request:updated`. The
reconcile sweep is unchanged: it still resolves mergeability inline, because no
person waits on it. Measured for scale: one 5-PR batch against PostHog/posthog
takes about 5.3 s, and Tom has about 124 open PRs there (34 authored, 90
review-requested).

## Images in sandbox sessions (2026-10-21)

The desktop can upload pasted, dropped, and selected images to a ready sandbox.
The backend checks each image type and writes the file under `.context/attachments/` in the clone.
The clone's Git exclude file hides `.context/` from Changes and commits.
Messages carry a repository path. They do not carry image bytes through the database or chat updates.
Large PNG images become JPEG files before upload. Codex receives their paths through `-i`.

## Link an existing session to a pull request (2026-10-21)

The session Actions menu can link or unlink an open PR from its repository.
The dialog lists recent PRs and accepts a PR number or repository URL.
Both runtimes use shared git steps to fetch and check out the head branch.
Fork PRs use GitHub's pull ref. A dirty worktree blocks checkout.
The existing PR tracking path stores the link. Transcript events record each link and unlink.
Unlink keeps the branch and saves the PR number in settings. Automatic branch matching skips that number.
The local runtime reports its branch through the session update route after checkout.

## Workbenches, and a desktop app rebuilt around them (2026-10-13 to 2026-10-14, branch only)

On branch `tom/workbenches`, not on `main`. Design and state: [`WORKBENCHES.md`](./WORKBENCHES.md).

**What it is.** A Conductor.build-style unit, the workbench: one branch of one repo, long agent
chats (the real `claude` / `codex` CLIs, one process per turn), a diff, a terminal, scripts and
checkpoints. Two runtimes sit behind one UI: a long-lived Talyn Fleet sandbox (the default) and a
local git worktree. The first pass added it as one nav item. Tom then asked for the whole desktop
app to be code-first, so the shell was rebuilt: workbenches are home, and the PR panels are one
"Pull requests" area.

**What the first real run found.** Every unit and route test passed against a fake fleet, and the
first run against the real one still failed in four ways that no fake could show:
- The local backend had no fleet key, and the UI hid that: a stale "Starting…" banner, and a
  message queued forever. Failures now go through one path that sets a readable reason, clears the
  queue, and offers Retry. A readiness endpoint answers before create, so a doomed workbench is
  never inserted.
- The fleet refuses box names over 40 characters. Ours were 48.
- The fleet's 404 for a missing FILE was read as a missing sandbox.
- A push was refused because the local-dev GitHub App has Contents: read. Production has write.
  Separately, a bare box named no repository, so the fleet proxy refused its commit, checks and
  review-thread endpoints. YAS branch `tom/bare-box-repo` adds a top-level `repo`, not deployed.

**Fleet.** `tom/workbench-endpoints` (quiet exec, diff, files, pty, ports, idle TTL, a hold count
for busy) was merged to YAS `main` and deployed on 2026-10-14. It also changed one existing
behaviour: a box adopted after a restart or resumed now keeps its own idle timeout (normally
600 s) instead of the 30-minute default.

**Later on 2026-10-14.**
- **Hibernated boxes.** A box that was idle long enough moves to object storage. The fleet then
  refuses every call with 409 `remote_resume_required`, which named the call that may wait:
  `POST /resume`. Nothing called it, so an old workbench showed the refusal as an error. The
  workbench fleet client now resumes the box, and then sends the call again.
- **Claude Code too old for Opus 5.5.** The image pinned Claude Code 2.1.245. With Tom's OK it
  went to 2.1.296 on YAS `main`. That changes the golden id, so every golden was baked again.
  Existing boxes keep their old CLI.
- **The UI name is now "session".** Only the words users see changed.
- **CI was red on every push to the branch, and nobody looked.** The typecheck failed first,
  so the test suites never ran. Behind it there were two more failures. A local typecheck
  passed because `node-pty` was installed on this machine and not in CI. The lesson: on a long
  branch, watch the branch's own CI run, not only the local checks.

**Process note.** Five parallel agents each running `tsc` and multi-worker tests slowed Tom's
laptop badly. Agents now run no typecheck; one serial, `nice`d typecheck per package runs after
they finish, and tests run single-worker on the touched files only.

## No code review ever finished, and the judge could not keep two lenses (2026-10-13)

Tom saw a Deep review drop all 15 findings. Two separate faults came out of it.

**`finishCycle` never ran, from the first release (2026-09-26).** `decide` returned
a `phase → ready` action and then `finish`. `applyActions` returns after the first
CAS action, so `finish` was never reached, and `ready` is terminal, so no later pass
asked for it. Every review reached `ready` with these steps skipped:
- `reviewedHeadSha` stayed empty, so Post to PR always refused.
- The merge queue never parked on a blocker (`queueGate` matches on that SHA).
- Auto-fix never ran.
- Findings from earlier cycles were never marked stale.
- `code_review_completed` never reached PostHog: 0 events in 30 days, against 50
  `code_review_started`. That is why there was no kept-versus-raised history to read.

A cycle now ends with `finish` as the only action. When the sweep or the judge died,
the action carries the "Continuing with what the reviewers found." note into the
`cycle_finished` event. Reviews that finished before this fix still have an empty
`reviewedHeadSha`. "Review again" repairs one; nothing backfills them.

**The judge had no keep rule for a test gap or an operability problem.** Its only
rule was "the code as written would cause a real problem", so every Tests and
Operability finding was "a gap, not a defect". On the review Tom saw, 9 of the 15
dropped findings came from those two reviewers. The judge now sees which reviewers
raised each candidate and has a keep rule for each kind, capped at `minor` unless
the finding names the defect the gap hides. Why it got WORSE recently is not
known: the judge prompt did not change, and without the completed event there is
no history to compare.

## Two watchdog restarts, and a pool that waited on row locks (2026-10-12)

Tom bulk-tracked and queued posthog.com PRs and got a toast per PR: `Failed
query: update "pull_requests" set "watching" …`. The toast dropped the cause,
which was `canceling statement due to statement timeout`, `while updating tuple
… in relation "pull_requests"`: the update waited 30 seconds for a row lock.
The DB watchdog restarted production at 14:01 and again at 14:17, each after 8
probes over 3 seconds. The first stall began at 13:52, before the clicks.

**What we know and what we do not.** The logs show row-lock waits and slow
reads, about 2,000 GitHub webhooks a minute, and no backend deploy since
2026-10-10. They do not show which transaction held the rows. That needs
`pg_stat_activity` / `pg_locks` during a stall, or Supabase's own metrics, and
neither was available. So the changes below remove the shapes that can cause
this, and the trigger of the 13:52 stall is still unknown.

**The shape.** A transaction locks a PR row and then waits: for GitHub, or for
a second pool connection. Other writers of that row each hold one of the 20
pool connections while they wait for it. When the pool is full, the watchdog's
probe cannot get a connection either. Only the 30-second timeouts break it.

**Changes.**
- `checkCounts.ts`: the flush's `FOR UPDATE` read is now `NOWAIT`, retried
  after 0.25, 0.5, 1 and 2 seconds with the connection released between tries.
  A flush that still cannot get the row fails, and the settle refresh recovers
  it. Flushes run at most 4 at a time (`FLUSH_CONCURRENCY`,
  `services/concurrencyLimit.ts`). Before, the coalescer started one per
  (repo, sha) with no bound, and each could wait 30 seconds on a connection.
- `mergeQueue/membership.ts`: queueing a draft called GitHub's "ready for
  review" and then `refreshPr` (a pool read) INSIDE the request transaction,
  after the PR row update, and the stack route did it for each member in
  series. Leaving the queue called GitHub to disarm auto-merge in the same
  place. Both now run off the transaction (`afterQueueWrite`). The disarm
  writes `pendingDisarm` first, so a failure is retried by the reconciler as
  before; the follow-up clears it on success.

**Not changed, and worth doing.** The free-plan task gate outside requests
still uses `withBlockingAdvisoryLock` (`entitlements.ts`), the 2026-09-30
shape. The merge queue evaluator abandons a walk at 45 seconds but lets it run
on, and a second walk for the group can start beside it. Neither was proven to
be part of this incident.

## A GitHub outage detector, a banner, and a merge queue that waits (2026-10-07)

Tom sent a "Merge queue blocked" notice: four submits to the external queue had
failed with GitHub 500s, and the PR needed a person. Two requests followed.

**Wait longer between failed submit calls.** A failed call was retried on every
evaluation, and evaluations arrive with every webhook, so the budget of three
went in seconds. Now the wait doubles from 30 seconds to 32 minutes, and the
budget is eight failures, about an hour (`SUBMIT_CALL_MAX_FAILURES`,
`submitCallBackoff`). Nothing schedules the end of a wait. The next webhook, or
the reconciler's sweep of entries not evaluated for two minutes, finds it over.

**Detect a GitHub outage and say so.** `githubHealth.ts` combines our own
traffic with GitHub's status page. The numbers and their reasons:

- Window 10 minutes: two periods of the reconcile sweep, so it always holds one
  whole sweep and does not go empty on a quiet night.
- Minimum sample 4: one GraphQL query is tried 3 times, so 3 failures can be one
  query.
- Degraded at 25% server failures, down at 50%.
- Better needs 2 clean minutes. Worse is immediate.
- Status page every 60 seconds, stale after 5 minutes, timeout 10 seconds.

Our own traffic alone can raise the banner, because the status page is updated
by hand, minutes into an incident. The banner says which signal it is: "GitHub
has not reported an incident yet."

While GitHub is down, a failed submit keeps the longest wait and never reaches
`blocked_manual`.

Not done, and worth doing next: the workflows retry sweep (a 5xx action fails
for good), the coverage diagnosis (it answers `unknown` in an outage), and fix
dispatch for auto-keep and the merge queue (a cloud run cannot push in an
outage). Not tested against a real outage.

## "Kept 0, dropped 16": the judge's keeps were lost (2026-10-07)

Tom sent a screenshot of a review where every finding was dismissed, and asked
if that was right. It was not. The judge kept 5 of 16 and Talyn recorded 0.

The evidence was in the judge's own drop reasons: *"Duplicate of 1f5a9642, which
is kept"* and *"merged with e2b80a15 into the kept finding"*. Those are dedupe
keys of two findings stored as `rejected` with no reason. Five findings had no
reason at all, because the judge had not dropped them. One was a blocker (two
`1395` migrations on one parent), and the pull request does add both files.

Two defects:

- **Keeps were matched by a recomputed key.** Drops were matched by the id the
  judge was given. Keeps were matched by hashing the file, title and anchor that
  the judge sent back. The judge never sees the stored anchor, so the hash moved
  and nothing matched. A comment at that line said so: "or nothing matches and
  every candidate is dropped". This is also the likely cause of the first real
  review keeping "one of six".
- **The review read 30 files of 317.** `loadPromptContext` called `getPRFiles`,
  which is one page of GitHub's default 30. The timeline said "Reviewing 25
  changed files". The reviewers read the checkout and found problems in other
  files, and no anchor in those files could verify, which is why all 16 findings
  said "location approximate".

What shipped: the judge must return the id on each keep, `matchJudgeKeep` uses
it and falls back to the computed key, an unmatched keep stops Talyn rejecting
the findings the judge did not name, and the prompt context reads every page.

Things to know:

- **Cost goes up on a large pull request, on purpose.** A 317-file change is 13
  parts of 25 files, so a Standard review is about 39 lens runs plus the sweep
  and the judge. Before, it was 3 runs on a tenth of the change. The live-unit
  ceiling paces it. Nothing caps it.
- **The Files tab still lists 30 files.** `GET /pull-requests/:id/files` calls
  the same one-page function. Not changed here.
- The 5 lost findings on that review cannot be restored. The judge's raw answer
  is not stored. "Review again" gives the correct result.

## Custom reviewers: a team's own skills as review lenses (2026-10-07)

A user asked to set up his own code review skill in place of Talyn's built-in
setup. Tom chose the shape: each chosen skill runs as its own reviewer next to
Talyn's, a switch turns Talyn's off, and the source is the skill system (a
repository `SKILL.md` or a Talyn skill), not text typed in Settings.

What shipped: `customReviewers` and `builtInReviewers` in the code review
settings, `reviewerSkills.ts`, `buildSkillLensPrompt`, migration `0075`, and a
"Who reviews" step in Settings → Code review in both apps. The Findings tab
shows the skill's name as the reviewer.

Why it is built this way:

- **Default branch only.** The sandbox checks out the pull request, so the
  prompt never tells the reviewer to read the skill from the checkout.
- **Talyn's wrapper stays.** Many skills are written to be run as a task ("post
  a comment", "push a fix"). The wrapper says those steps are out of scope and
  asks for findings in their place. The output contract is last.
- **No cap on the number of reviewers.** Each one costs a run for each part of
  the pull request. The live-unit ceiling and the free plan's cycle limit bound
  the spend, and Settings states the cost.
- **A repository skill's existence is checked at dispatch, not at save.** A save
  would need a GitHub call for each reviewer, and the answer can change a minute
  later. A skill that is gone fails its own unit and the review continues.

Known limits: an agent that obeys a hostile skill and ends with an empty block is
read as "no findings". The pull request description and the file list are still
unbounded in the prompt, on the built-in path too. The header comment in
`lenses.ts` still says lens names never reach the user, which is no longer true.

## A usage limit failed a review as "no reviewer finished" (2026-10-07)

Tom sent a screenshot: *"The review did not finish. No reviewer finished, so
there is nothing to show yet. Try again."* The rows in production said all three
lens units ran on the fleet at `gpt-5.6-sol`, and all three settled `failed` /
`unparseable` with "The agent produced no final message." His ChatGPT
subscription was at its usage limit, the same limit that failed a task the day
before. "Review again" started the same three units on the same model.

Two defects, both in the review engine and neither in the quota detector:

- **The review poller never read the sandbox error.** `reconcileFleetRun` took a
  terminal sandbox, looked for a final message, found none, and called it an
  unparseable answer. The vendor's sentence was not stored anywhere, so even the
  database could not say why. The usage limit in this note is an inference from
  the model and the day's other runs, which is the cost of that defect.
- **A review unit had no failover.** The task path has had one since
  2026-09-20. A unit is not a `tasks` row, so it could not use it.

What shipped (`unitFailover.ts`, `failureMessage.ts`, migration `0074`):

- A failed run settles `usage_limit`, `quota_exhausted` or `run_failed`, with the
  sentence in `failure_detail`. `unparseable` keeps its real meaning.
- A unit that fails on a limit moves once to the workspace's other fleet agent,
  by a new `requeued` status. It goes through the workspace ceiling again and
  never spills to PostHog Code.
- Later units of the same cycle read the cycle's run rows and dispatch on the
  other agent directly.
- The review says the real reason, for example: *"Codex reported a usage limit
  and no other agent is connected to run the review. Try again in about 5 days,
  or connect Claude."*

Found on the way and NOT fixed:

- **A `capacity_deferred` unit is never retried.** The executor comment says the
  reconciler retries it. It does not: the claim is not fresh, `decide` counts the
  unit as in flight, and the reaper fails it after 5 minutes.
- **`fleetHasRoom` is computed and never read.**
- **`unitModelTier` always returns `'default'`**, so no unit escalates today,
  which contradicts the "depth means model tier" paragraph in `CLAUDE.md`.
- **`codeReviewPostHogPoller.test.ts` uses the wrong sentinel**
  (`TALYN_CODE_REVIEW_FINDINGS:`). It passes because ingest is mocked.
- A `requeued` row can outlive a cycle that ends another way. It holds no slot
  and no later cycle reads it.

## Settings → Developer shows your own account (2026-10-07)

Tom asked for the Developer tab to show his own rate limits and anything else
about his account, in place of the card that pointed at admin.talyn.dev. The
Debug panel left the product in Session 80 because it showed every account. So
the work here was isolation first and the screen second.

What shipped: `routes/developer.ts` with three routes (`/rate-limits`,
`/activity`, `/agents`), the `developer` group in `@talyn/client`, and
`DeveloperInternals.tsx` in both apps. The tab polls every 10 seconds while it
is visible.

- **Rate limits** are GitHub's live `/rate_limit` for the workspace's own token
  (`core`, `search`, `graphql`, `code_search`), cached for 10 seconds per
  workspace so several open tabs share one call. It also shows Talyn's own
  GraphQL deferral and the secondary rate gate for that account.
- **Activity** is the debug bus, filtered on the server to `ownerId === user.id`
  and to four categories. `meta` is cut to an allowlist of keys.
- **Agents** shows each fleet agent as ready, reconnect needed, or held after a
  usage limit, with the vendor's sentence.

The audit of every `record*` call site found no attributed event that names
another account. It also found two gaps that are left open:

- **Webhook events are never attributed.** No `recordWebhook` call passes a
  `workspaceId`, so the Webhooks filter is always empty. The fix is one event
  per watching workspace, and it changes the admin stream too.
- **`rateBudgetGovernor` has no callers.** The "poll loops slowed" state does
  not exist in production, so the tab does not show it.

The `error` filter returns every failed event, not the `error` category. Only
failed webhooks and failed poll ticks carry that category, and neither is
attributed, so a literal match would be empty for ever.

## Post to PR: review findings as a GitHub review, on request (2026-10-07)

Tom asked for a button that writes a finished review's findings onto the pull
request as inline comments. Until now the findings lived only in the app, and
the design said so on purpose. That stays the default: nothing is posted unless
a person presses **Post to PR** in the Findings tab and confirms.

What shipped: `POST /pull-requests/:id/code-review/post`, `postToPr.ts` and the
pure `postFormat.ts` in `services/codeReview/`, migration `0073` (`posted_at`,
`posted_review_id` on the findings table), `postCodeReviewFindings` in
`@talyn/client`, and the button plus a confirm step in both `FindingsTab.tsx`
forks.

The decisions, and the reason for each:

- **One review, always `COMMENT`.** It posts from the user's own account, so it
  must never approve or block a merge on its own judgement.
- **Inline only on evidence.** A finding goes inline when its anchor is verified
  and every line is on the RIGHT side of the diff. GitHub refuses the whole
  review with a 422 when one comment points outside the diff, so every other
  finding goes in the review body with its file and line. A 422 that still
  occurs is retried once with all findings in the body.
- **A moved head posts no inline comments.** The file listing describes the
  newest commit and proves nothing about the reviewed one.
- **`posted_at` stops a duplicate.** A second press posts only the findings that
  are new. The sequence runs one at a time per review, on the pool and not on
  the request's transaction, because a mark written there is invisible to the
  press that waits behind it. The queue is per process: two replicas in a deploy
  overlap can still post twice. A cross-replica guard needs a claim column.
- **A suggested fix is plain text**, not a GitHub `suggestion` block. An applied
  suggestion replaces the commented lines exactly.
- **65,536 characters is GitHub's limit for a body.** Findings are kept whole
  and dropped from the least serious end. The body says how many were left out,
  and those are not marked as posted.

Not covered: the route's status mapping (409 and 502) has no HTTP-level test,
and the modern `line` / `side` payload is checked only against mocks, not live
GitHub. The first real post is the test of that.

## The reconcile sweep was restarting production (2026-10-05)

Tom sent a screenshot of the in-app banner: *"Talyn is having trouble on our
side."* That row means one thing — `GET /github/status` answered 5xx/408/429 —
and the backend was healthy when asked directly (`/health` 200 in 120ms). What
it was, was a **restart**: `dbWatchdog` probe failed 8 times running from
15:21:59 UTC and exited the process at 15:24:09 so Railway would bring up a fresh
pool. Every request in that window 5xx'd, which is the banner.

What wedged the pool was `prReconcileSweep`, which had blown its 600s ceiling at
14:49, 15:05 and 15:20 — every tick. The mechanism is two safety devices
combining into a hazard, and neither is wrong on its own:

- the lock watchdog **abandons** an overrunning tick, which stops waiting for the
  work but does not stop the work (`withDeadline`, advisoryLock.ts);
- `TickGuard` **force-releases** at the same ceiling, so the next tick may start.

So a second sweep began on top of a first that was still running. Orphans
accumulated, each holding connections out of a pool of 20, until there were none
left. The trigger underneath it was GitHub budget exhaustion across several
accounts (403s on `richardsolomou/*`, `PostHog/*`), which turned every one of the
44 serial per-workspace refreshes slow.

This is the third instance of one shape in one day — `cloudPoller`, then
`taskQueue:dispatch`, now the sweep. **A serial loop over N remote calls inside a
watchdogged lock, with nothing bounding any single call.** Worth saying plainly
because the next one will look like the previous three.

The sweep now ends on time by construction, with no ceiling of its own to tune:

- **each refresh gets what is LEFT of the tick's budget**, never more, so the
  watchdog never has to fire and nothing is ever orphaned;
- **the loop stops when the budget is gone**, and says how many it did not reach;
- **the close-out and the final prune are inside the budget**, not appended to
  it — they are network calls like any other;
- **a cursor carries the remainder to the next tick.** Without it a sweep that
  cannot finish re-polls the head of the list for ever and the tail never gets
  its safety net at all. A tick that DOES finish wraps to the front, which is
  correct: there is no remainder.

Pinned in `prReconcileSweepBudget.test.ts`: the tick returns even when a refresh
never settles, and a starved workspace is the next tick's first.

**Not fixed, and the thing actually underneath it:** several GitHub accounts are
running out of REST and GraphQL budget outright. The sweep no longer melts the
pool when that happens, but it is still happening, and it is why the sweep went
from comfortable to over-budget in the first place.

## The vanished-run retry loop, closed for the second time (2026-10-05)

Tom: "All tasks are getting stuck as queued on the fleet."

The trigger was transient — the host spent 13:00–13:08 UTC refusing every boot
(`golden … advertised [events,heartbeat,cancel,resume] at HELLO and not "sandbox"`,
a base golden from before sandbox mode; a redeploy rebaked it) and then a
`PostHog/posthog` dependency-drift rebake. While that lasted, fleet creates hung,
and `taskQueue:dispatch` — a strictly serial loop with no per-task budget inside a
300s-watchdogged lock — spent an entire tick on the task at the head of the queue
and was abandoned with 21 tasks behind it untouched. That recovered on its own.

What did NOT recover, and is the actual finding: **`cloudPoller:tick` was
exceeding its 300s budget on every single tick**, so no pass over the live tasks
ever finished. Fourteen tasks were re-failed 26–28 times in a seventeen-minute
window — three quarters of the backend's entire log volume, one fleet round trip
each per tick, for ever.

It is the 2026-08-06 loop again, by a route that did not exist in August. The
detection added then (`FleetRunNotFoundError` → `failVanishedRun`, terminal, not
retryable) was working perfectly. What changed underneath it is that the generic
poller grew a **third** selection branch: every terminal task whose `updatedAt` is
inside a 30-minute window and whose transcript is not yet marked final. So it can
now hand a terminal task back to a provider — and two things met there:

- the fleet's `reconcileTask` had **no terminal guard**, so it re-asked the host
  about a run it had already given up on and got the same 404;
- `failVanishedRun` writes `updatedAt: now`, which is the column that window is
  bounded by.

**The row re-armed the window that selected it.** No exit. The branch's own
comment says "the provider must therefore not re-finalise a task that is already
terminal — PostHog's reconcile returns early on one", and PostHog's does; the
fleet's never did. The guard was written as a property of one provider instead of
a requirement the branch places on all of them, so adding the branch silently
owed a change to a file nobody was looking at.

Three changes, all in `services/selfHosted/poller.ts`:

- **A terminal guard in `reconcileTask`.** For a finished task the backfill is the
  only work owed: sync the transcript, mark it final, stop following, return.
  Everything below ends in `finalize`, which re-emits status and re-files outcome
  analytics, and the `getSandbox` catch below it is the loop itself.
- **`failVanishedRun` marks the transcript final.** The host has no such sandbox;
  there is no event log left to fetch and no later tick can change that. Saying so
  is what takes the row out of the window permanently.
- **`failUndispatched` likewise** — a task that never reached a host has no
  transcript coming either. It self-limited on its `!== 'in_progress'` guard, so it
  was only wasting a read per tick, but it is the same fact.

Pinned in `fleetVanishedRunLoop.test.ts`, on the property that kills the loop
whichever way it is entered: a terminal task leaves a reconcile with the marker
set and **`updatedAt` untouched**. The third case guards the guard — a task that
went terminal by another route (cancelled from the API, failed by a watcher) still
has a log worth storing, and still gets backfilled exactly once.

**Then the second half, on Tom's reading of it: "one task broke the queue for all
the others".** `dispatchQueuedTasks` walks its due tasks serially inside one
advisory lock. It already had a per-task try/catch, so a dispatch that THREW was
isolated — but nothing bounded one that simply never came back, and that starves
the queue just as completely and for far longer. The hung dispatch ate the tick's
whole 300s budget, the watchdog abandoned the tick (which, per `withDeadline` in
`advisoryLock.ts`, releases the lock and leaves the work running unseen), and the
next tick started from the same head task and did it again.

- **`MAX_DISPATCH_MS` is derived, not round.** The fleet caps every HTTP call at
  20s and re-sends an uncertain create twice 2s apart, so its create leg is
  3x20 + 2x2 = 64s; a vendor token refresh can add one more 20s round trip, for
  84s. 90s is that rounded up. Past it a dispatch is not slow, it is hung.
- **A timeout feeds the existing backoff** rather than inventing a new state, so
  a genuinely stuck task drops out of the next few ticks on its own.
- **The tick stops one dispatch short of its own ceiling**, so it ends cleanly
  instead of being killed mid-task. Whatever it did not reach is still plainly
  `queued` five seconds later.
- The abandoned dispatch keeps running, deliberately: a fleet create is
  idempotent on the run id, so a late orphan re-attaches to the same sandbox
  rather than booting a second one.

**Still open:** the credential leg can sit on `pg_advisory_xact_lock`, which has
no bound at all (the 2026-09-30 lesson). The 90s ceiling now contains it, but
containing it is not the same as fixing it.

## Delete the scratch branch a conflict run publishes to (2026-10-05)

Tom noticed `PostHog/posthog` collecting `talyn/*` branches — three pushed within two minutes of each other, each drawing GitHub's "Compare & pull request" banner. There were **116** of them.

They come from rung 3 of the fleet's base-update ladder. A fleet run cannot `git push` (the repo requires verified signatures and the microVM holds no signing key by design), so it publishes through `fleet-publish`, which asks the credential proxy to make the commit through GitHub's `createCommitOnBranch` mutation. **That mutation must commit onto a ref.** So resolving a conflict locally means publishing the result to a scratch branch and then force-moving the PR head onto it — and nothing had ever deleted the scratch branch. One dead ref per conflicted PR, forever. The names read like agent prose (`talyn/109300-conflict-resolution`, `talyn/96495-rebase-master`) because the agent picks them: no prefix appears anywhere in either codebase.

Fixed in the fleet repo (YetAnotherSandbox, `~/dev/Gilbert09/yas`) (`internal/proxy/commit.go`, `runner/src/publish.ts`, `runner/src/mcp.ts`) plus the prompts here.

- **`--drop` rides on the move, and is not a route of its own.** A separate `/commit/delete` was the alternative and is worse twice over: it is a step the agent can forget, which it would do on exactly the runs that matter, and it is a general deletion primitive the guest can aim at any ref. This one can only ever finish the job the same request started. Nothing runs unless the move already succeeded, so a move that FAILED leaves the work on the scratch branch where it is.
- **Deleting the wrong ref closes somebody's pull request**, so `dropRefusal` is pure and tested without GitHub. Not the default branch (read from the API, never assumed to be `main`), not the branch just moved (that would undo the move), and — the real guard — **only a ref currently sitting at the oid the move landed on**. That is what a scratch branch *is*, and no unrelated branch has the property; any other ref at that oid holds the identical tree and loses nothing. It is called twice, once on the name alone before the ref is read, so the first call cannot refuse for want of evidence it does not have yet.
- **A failed cleanup is reported, never fatal.** The move has landed by then; answering it as an error sends the agent to redo a force-update that worked.
- The prompt half is the one that can rot, so `buildPostHogPrompt.test.ts` asserts there are at least as many `--drop`s as `--move-branch`es. A later edit cannot add a force-update that forgets to tidy up after it.

The 116 branches already on `PostHog/posthog` were checked against every PR in the repo, open and closed, by two independent methods: none is the head branch of any PR, and the 57 whose tip commit *is* a PR's head commit are scratch refs by definition (the PR's own branch holds that commit). They are safe to delete and the deletion is still pending.

## Watch repos where the GitHub App is not installed (2026-10-02)

A user wants to watch PRs on an open-source repo that they do not own, for example ClickHouse/ClickHouse.
The backend never required an App installation to add a repo. GitHub documents that a user access token for a GitHub App can read public resources through REST and GraphQL, also where the App is not installed. Live behavior with our token is not verified yet.
GitHub sends no webhooks for such a repo. The 5-minute reconcile sweep already polls every watched repo: searches, summary refetch, check-ledger reseed and close-out. So no new poller was added.

Changes:
- `addWatchedRepo` turns a 403 or 404 from GitHub into `RepoNotReadableError`. Both add routes answer it as 404 `repo_not_accessible` with a clear message. A rate limit stays a 503. Before, a refused private repo came back as a raw 500.
- The watch route's 409 `repo_not_watched` now carries `appInstalled`. It comes from `appInstalledOnOwner`, which asks with the App JWT and caches per owner for 5 minutes. The user's budget is still not touched. `ApiError` now keeps the whole error envelope as `details`.
- The watch modal says that a repo without the App gets polled every few minutes, not live.
- PR rows and the PR detail header show a "Polling" badge. The data source is the banner's `/github/coverage` answer, now published to the workspace store. Only `not_installed` and `suspended` get the badge. `sso_required` and `not_accessible` mean that the App is installed, and the banner already reports them. The badge is owner-level, so a repo left out of a "selected repositories" install gets no badge.
- The banner's "not installed" row is now a calm notice: polled, not live, install for live updates. The user can dismiss it per owner (localStorage). Suspended and SSO rows stay warnings.
- Settings accepts a typed `owner/name` or URL, because the picker lists only the user's own account and orgs.

Known gap: a fix run on such a PR will likely fail. The sandbox works in a clone of the base repo, and a fork's head branch is not there. The user's token also has no write permission on an owner without the App, so comments and pushes to the base repo are refused. Nothing guards this yet.

## Diagnose GitHub access for watched owners (2026-10-02)

The banner treated an installation missing from the user's list as an App that was not installed.
That list can omit an installed App when the user lacks organization access or SSO authorization.
The new workspace coverage endpoint checks installation status with an App JWT, then probes SSO with the user's token.
It caches results for 60 seconds. Storing a token clears the cache. Each failed owner lookup returns `unknown`.
Both banners now show actions for installation, suspension, SSO authorization, or reconnecting GitHub.
The existing installations endpoint stays unchanged. `fetchWithTimeout` already exposes the response headers.
The builds, type checks, lint checks, and 70 tests passed. Live GitHub App token behavior under SSO remains unverified.

## Code review: landed fixes reopened by a later run (2026-10-01)

A review on PostHog/posthog#109062 said "Fix pushed", but all nine findings were still open. The code at the PR head had fixed them.

`settleFixRun` had no phase check. A review keeps `fixTaskId` after it settles, and task rows are reused per PR (`findReusableTask`).
So a later "Fix with agent" press or a merge-queue fix ended on the same task id and settled the review again.
If that run failed, was cancelled or needed a person, `unmarkFixed` reopened every finding that the review fix had landed. The rollback CAS then failed, so the phase stayed `fixed`.

The same rollback also had a version bug. `settleFixRun` loads the review fresh, but `rollBackToReady` expected `version + 1`. So a failed review fix never left `fixing`.

Fixes: settle only while the review is `fixing` on that task. `unmarkFixed` now resets only `selected` rows. The rollback takes the expected version from its caller.
`codeReviewFixSettle.test.ts` covers both bugs; the old code fails 7 of its 8 tests.
Findings that were already reopened stay open. A new review cycle on the current head corrects them.

## Hosted MCP server: full product coverage (2026-09-30)

An audit compared the hosted MCP tools with every backend route. The server had 17 tools, for PRs and tasks only.
It had no tools for code review, workflows, loops, skills, MCP servers, repositories or billing status.
It now has 65 tools, with one module per area in `packages/backend/src/mcp/tools/`.

Four defects were fixed:
- The merge tool reported "Not merged: unknown reason" when the route handed the PR to an external merge queue (`submitted: true`).
- `callApi` dropped the error `code`, so an agent could not tell a free-plan limit (402) from a failure.
- Tools for a disabled feature were still listed. ListTools now reads `GET /features` and hides them. If that read fails, it lists every tool, because each route enforces its own gate.
- No tool had MCP annotations, so clients could not auto-approve reads or warn before destructive calls.

Credential entry is deliberately not exposed. This includes provider keys, Claude sign-in and API-key MCP servers.
A secret passed as a tool argument stays in the AI transcript. `talyn_create_mcp_server` refuses any field outside its schema, and it accepts only OAuth or unauthenticated servers.
Account wipe, token minting, admin, debug, fleet, teams and checkout are also excluded. The list is at the top of `mcp/tools/index.ts`.

The legacy stdio package `packages/mcp-server` was removed. Nothing had started it since the cloud-only refactor.

## Repair production review scoring and capture (2026-09-29)

An audit found five participants and 315 submissions, but no candidate assignments or server scoring traces.
The backend role lacked read access to `review_rank_models`. Earlier tests used the privileged connection and missed this failure.
Migration `0072` grants read access through an owner policy. Tests now score both arms under `talyn_backend`.
They also check workspace isolation and refuse model writes. Empty database statistics no longer break scoring.

The uploader previously sent one batch per timer and could evict individual snapshot chunks.
It now drains its bounded queue, removes whole snapshot groups, and splits rejected batches to preserve valid records.
Persisted loss counters survive restarts. Tests cover retries, rejection isolation, overflow, and opt-out during a request.
The recorder ignores inference timing changes when deciding whether a queue changed.

Reports now expose missing model traces and exclude opted-out accounts from historical data.
An audit-only mode supports coverage checks before activation. Monitoring must check collection health while flags remain pending.
The candidate model, allocation, and original private pilot remain unchanged.

Tom also requested lower priority for external authors. GitHub's repository association now survives the cache and capture paths.
Scorer `priority-3` subtracts eight points for known external human contributors in both arms.
Members, owners, collaborators, and unknown associations remain neutral. Blocking work keeps precedence, and waiting points can offset the penalty.
Bot PRs retain their existing penalty. Historical traces still replay under their previous scorer behavior.

## A team plan you can buy: seats tied to GitHub accounts (2026-09-29)

The pricing page had a Teams band with no price and an enquiry form. Nothing
in the backend could sell it: the plan lived on one `users` row, and no
concept of team, seat or quantity existed. Tom's calls: a team is **billing
only**, no workspace is ever shared, the purchase is self-serve, and seats go
to **GitHub accounts** (by username, and later by GitHub org), not to email
addresses.

That last choice made the design smaller than the usual invite flow. Every
Talyn sign-in is GitHub OAuth, so a seat binds to the numeric GitHub id, which
survives a rename. An admin can seat someone before they sign up, and the
seat goes live at their first sign-in. No invite emails, tokens or claim links.

What turned out to matter:

- **The GitHub id cannot come from the JWT.** The obvious source,
  `user_metadata.provider_id`, is writable by the user
  (`auth.updateUser({ data })`), so it would have let anyone claim another
  person's paid seat. `services/githubIdentity.ts` reads the Supabase identity
  record through the admin API instead: once per account, fire-and-forget off
  the auth path. `users.github_user_id` is deliberately not unique, because the
  auth upsert writes it, and a stale duplicate must never lock anyone out.
- **Polar already sells seats** (SDK 0.48.1: seat-based prices with volume and
  graduated tiers, `seats` on checkout, prorated `subscriptions.update`). Its
  own seat-assignment API binds seats to email addresses, so it is unused.
  Polar sells the quantity; `team_seats` says who holds a seat.
- **A team event must never touch `users.plan`.** A team is its own Polar
  customer (`team_<id>`). The webhook routes on that prefix OR the team
  product id, with no fall-through to the user lookup.
- **The entitlement reads the team tables on the pool.** The gates run inside
  RLS-scoped transactions, and the new tables are backend-only like
  `billing_events`. Granting `talyn_backend` access would have widened the
  Data API boundary for a server-side fact.
- **Nobody is un-seated by a number.** A seat count lowered in the Polar
  portal marks the team over-allocated and refuses new seats, rather than
  choosing whom to drop.

Also fixed on the way: the pricing FAQ still said "there is also no team plan
yet" directly under the Teams band. The username field is a textarea, because
an input joins a pasted column of names into one.

Not done yet, and listed in ROADMAP: the Polar product itself, the GitHub App
Members-permission spike that org-linked seats depend on, org seats, the
operator console, analytics, and publishing prices on the pricing page. Until
the flag flips, the routes answer 403, and only a seated member sees anything.

## The check ledger's lock took production down (2026-09-30)

At 09:39 and again at 09:42 the DB watchdog restarted the backend: every probe
exceeded 3 s. `pg_stat_activity` showed 19 connections idle in transaction on
`select pg_advisory_xact_lock(...)` — the per-commit lock added to the check
ledger the day before. `withBlockingAdvisoryLock` takes its lock on one pooled
connection and runs the callback's queries through the pool, on OTHER
connections. A burst of check flushes and reseeds took every connection for lock
holders, each then waiting for a free connection to do its work: a pool
deadlock. The lock was removed (e0f6321); connections and probes recovered
immediately. The lost update it guarded is repaired by the reseed and the settle
refresh.

The outage also showed users "GitHub OAuth isn't configured — set
GITHUB_CLIENT_ID": `useGithubConnection` mapped every non-network failure to
`configured: false`. Both apps now track backend health (ok / offline /
degraded), show "Talyn is having trouble on our side" for 5xx/timeouts, never
synthesize "not configured", and re-probe every 30 s while unhealthy.

## Code review never finished on PostHog Code (2026-09-30)

sakce (Jovan) reported every review failing, with "the sessions keep running".
All 12 PostHog Code review units ever dispatched — all his — failed `timeout` at
exactly 30.1 minutes with `event_cursor` 0, while 65 fleet units succeeded in
3-15 minutes. The review poller settled a PostHog Code unit only on a terminal
run status, and PostHog leaves a background run `in_progress` once the agent ends
its turn, idling for a follow-up a review never sends. The task poller learned
this long ago (`maybeFinalizeIdle`); the review poller never did.

It now reads the session log (at most every 45 s per unit) and settles the unit
when the log ends on `turn_complete`, taking `output.final_message` or the
message rebuilt from the log. It then cancels the remote run, as it also does
when the reaper times a unit out, so sessions no longer stay open on PostHog's
side. Bumping the timeout, as suggested, would not have helped: nothing was ever
read.

## A fix run that chased master (2026-09-29)

PostHog/posthog#107906: one manual "Get mergeable" run (fleet, Codex) merged
master three times in 80 minutes, the last two onto heads whose checks were
already green. Condition 3 of the mergeable prompt said "not behind", and the
loop rules said to keep going until every condition held on the latest commit.
posthog's master moves every few minutes and its CI takes ~40, so each green CI
found the branch behind again. GitHub only refuses a merge over this when the
repo requires an up-to-date branch (`mergeStateStatus: BEHIND`), and posthog
merges through trunk, which tests against the current base itself.

The prompt now updates from the base only on CONFLICTING/DIRTY or GitHub's own
`BEHIND`, never because the base moved and never once CI is green, and the loop
stops when the conditions hold even if the base has moved. The rule lives in the
`baseUpdateFlow` and `loopRules` variables, so workspaces with an overridden
template get it too.

## Checks you can trust: one ledger, one verdict, a real "Needs human" (2026-09-29)

Charles reported (again) that his PostHog PRs never left blue "1/N running",
and that opening the detail sheet fixed them. Tom added two more that had come
back week after week: required checks that time out or fail showed as green
"non-required" (`semgrep-devex` → required `Semgrep Checks Pass`), and a Visual
Review that needs a person showed no "Needs human" tag. Each had been patched
before (Sessions 89 and 98, bf176740ad, ab6fe35b83 last week). They kept coming
back because three places guessed the same fact — the webhook count path, the
backend `reconcileBlockingReason`, and the front-end pill — and the webhook path
could not be corrected.

**Verified causes, from live data.**

- #104122 had 308 check runs, all `completed`; Talyn said 1/232 running. The
  webhook table `pr_check_states` was never corrected. The full fetch replaced
  `last_summary.checks` but not the rows, so the next check event on the commit
  (PostHog runs review/label-triggered workflows long after CI) recounted from a
  stale `pending` row. ab6fe35b83 only let the poll win until that next event.
  The flush also read the rows and wrote the PR with no lock, so two flushes
  could land the older count last — "exactly 1" is that race's signature. There
  is no periodic poll any more, and the sweep skipped a repo's refetch whenever a
  search call threw.
- PostHog reports `BLOCKED` + `REVIEW_REQUIRED` on every PR, so the held verdict
  is `'blocked'`. The webhook path never re-derived it, and the pill read
  `'blocked'` as "every failure is non-required". `Semgrep Checks Pass` is
  `isRequired: true`.
- Visual Review changes fail three contexts together (#108150): the status
  `PostHog Visual Review / storybook`, `Complete Visual Review run`, and the
  REQUIRED `Visual regression tests pass`. The only detection was merge-queue
  R8b, off unless `settings.visualReview` was set (no UI sets it) and the
  PostHog token had `visual_review:read` (the OAuth grant does not ask for it).
  `status` webhooks were subscribed and ignored.

**What changed.**

- `pr_check_states` is now the check **ledger** (migration 0070 adds
  `required`, `raw_state`, `url`). Every complete full fetch reseeds it
  (`reseedCheckLedger`, detached from `upsertRow` so a request transaction
  cannot deadlock against a flush). Every write + recompute for a commit runs
  under one advisory lock.
- One derivation, `deriveCiVerdict` in `@talyn/shared`, used by `rawToSummary`
  and the ledger recompute. Unknown required-ness reads as blocking.
  `reconcileBlockingReason` is gone. The summary carries `ciStatus` and
  `humanGates`; the pill draws `ciStatus` when approval has its own column.
- `needs_human` is a new `PRBlockingReason`: a human gate is failing and it
  explains every blocking failure. It blocks the merge but `prNeedsFollowup`
  excludes it. The queue parks `awaiting_human_check` without the VR API, and
  auto-keep stands down before spending a run. The API path stays for
  `autoApprove`.
- `status` events feed the ledger (VR approval now turns green without a sweep).
  A 90 s quiet-period **settle refresh** per commit guarantees one authoritative
  fetch after CI finishes. A failing check the ledger has no required-ness for
  fires the recheck under any verdict, not only `checks_failed_optional`.
- A lost pagination tail no longer reads as green: the list is marked
  incomplete, does not reseed, and a `FAILURE` rollup adds a stand-in failure.
- The sweep refreshes tracked rows even when a relationship search throws.
- Front ends (both): "Needs human" pill and row chip for any PR with a failing
  gate, gate rows tagged in the Checks tab, the Merge Queue page stops telling a
  VR-parked PR it "self-heals on a new push", and partial summary broadcasts
  carry `checksAt` so an older one cannot overwrite a newer one.

**Checked against live data.** Replaying today's GraphQL through the new
derivation: #108150 → `needs_human` with the gate named; #104122 and #104123
(Charles's) → `passing`. The new ledger test reproduces #104122 and fails with
the reseed switched off.

**Not done.** Tracked rows whose last write was incremental are not moved to the
front of the sweep — the settle refresh made it unnecessary. The GitHub App must
keep its `status` subscription (it is in SETUP.md and was already on).

## A conversion pass that the numbers rewrote (2026-09-28)

Ran a public CRO/copywriting method (`coreyhaines31/marketingskills`, MIT —
read as reference, not installed) over the marketing site, and pulled thirty
days of PostHog project 459813 first, because a checklist applied without
numbers produces a checklist-shaped answer. **The data overturned two of the
framework's own priorities**, which was the useful part.

### What the numbers said

611 visitors (596 human), 783 pageviews — **1.28 pages per visit**. Windows
254, Mac 203, mobile 128, Linux 26. **30 trusted download clicks from 30
distinct people** (a further 81 fired `download_click` with no `trusted` flag —
bots and email link scanners, so the flag is earning its place).

Three findings:

- **The hero CTA is dead and the nav is the conversion surface.** `nav` 29
  clicks, `hero` 1, nothing else, all month — and the nav button said the
  literal word "Download", which overrode the runtime platform label. Median
  press at **27 seconds**: nobody is reading the fold, they are scanning the
  bar for the button. Every framework spends its effort on the hero; here that
  would have been effort spent on the one CTA nobody uses.
- **Windows is 42% of visitors and 90% of download intent** — 27 distinct
  people, one click each (checked: not a retry loop). Every one met an
  unsigned-installer warning the site mentioned exactly once, in body prose,
  most of the way down `/features/pr-dashboard`.
- **Mac clicks download at a seventh of Windows' rate (1.5% vs 10.6%) and the
  reason was unaskable**, because `Open in browser` had no event on it
  anywhere. 40 people used the web app last month against 47 on desktop, so
  roughly half of everyone who acts on this site was invisible. `app.talyn.dev`
  also emits no `$pageview` at all — it sends `app_opened` with a `client`
  property instead, which is why pageview-based analysis reads as zero.

### The constraint worth writing down

**At ~600 visitors and ~30 conversions a month, nothing here is testable.**
Detecting a 30% relative lift on a 5% base needs thousands per arm. The
method's own experiment library is 60 items with no sample-size guidance;
treating it as a roadmap would have burned the quarter. Everything shipped as
a judgment call, and the honest read is a four-to-six week before/after on
`download_click` (trusted only) plus the new `open_app_click` — not a
dashboard check tomorrow.

### What shipped

Measurement first: `WebAppButton` capturing `open_app_click`; both pricing
CTAs split by tier AND billing period (they shared one `placement`, so Free
and Unlimited were the same row in every report); the period toggle reporting
itself; `download_resolved` so a rate-limited visitor dumped on the releases
page is no longer identical in the data to a successful download; and
`download_click_suppressed`, because the module-level latch is **right to
exist** — it is what stopped the site counting one press twice — and wrong to
swallow frustrated repeat-clicks silently.

Then: the nav button names its platform; `PlatformNote` puts the SmartScreen
step under the button, offers Intel Macs the x64 build, and stops offering a
`.dmg` to Android (`detectPlatform` maps Android to Mac, deliberately, to keep
it out of the Linux branch); the hero subhead drops 60 words to 42 and leads
with the subscription claim; "For GitHub" enters the microcopy, because a
GitLab user could previously read the entire homepage before discovering the
product cannot work for them.

**"It'll merge that PR itself. Overnight included." left the fold.** It reads
as magic to an early adopter and as a hazard to anybody whose employer owns
the repository, and the second group is larger. The claim is still on the
page, beside the fact that nothing merges unless you flagged it — which is now
answered on the homepage and on `/pricing`.

`/pricing` is a real route. The anchor threw you back to `/` from any of 22
sub-pages and there was no URL to send anyone. The interesting failure on the
teardown's machine-readability axis: **the toggle means only ONE price is ever
in the HTML, and it defaults to annual**, so anything reading the page without
running it never saw $15. `PlanTable` is the fix — every price and every cap
as server-rendered text — and it is visible rather than crawler-only, because
the alternative is cloaking. `Offer` schema moved to the page the offer is on.

Trust, restricted to what a sceptic can check in ten seconds: current build
and when it shipped, macOS notarization, the sandbox credential design, source
public. **Not a star count** — at nine it reads as "nobody is here", which is
worse than silence, and no threshold needed justifying once the card stopped
needing a number. `/about` answers "who are you", which nothing did.

Also repaired the download path: an 8s `AbortController`, because there was no
timeout and the 4s re-enable is scheduled *after* the await, so a hung
`api.github.com` left the button spinning with no way out; and an `<a>` rather
than a `<button>`, so cmd-click and middle-click do something.

The `img.logo.dev` marks got an error fallback rather than being self-hosted:
they are the site's only logo wall and were one third-party outage from
rendering as three broken images, but they are other companies' trademarks and
keeping copies is a different problem from the one being solved.

### What was deliberately not taken from the method

Urgency, inflated proof, softer caveats, and its "Get Started" CTA family. The
restraint is the differentiator — the comparisons say when to pick the
competitor, the code-review page leads with what it refuses to do — and a pass
that sanded that off would convert worse, not better.

## The marketing site stops being one page (2026-09-28)

The site was one URL doing every job. Nine features shared one section, each
with a paragraph and three bullets at identical weight, in a page about
fifteen viewport-heights long. Outside four guides and two legal pages there
was nothing for a search result to land on, no structured data anywhere, one
social card shared by every page, and a single comparison.

**Twenty-two new routes.** Ten feature pages under `/features` plus a hub,
eight comparisons under `/compare` plus a hub. Tom's calls: that URL shape
rather than root-level; all four comparison categories; and keep three
homepage blocks in full rather than collapsing every one.

**Two content pipelines, on purpose.** Feature pages are typed content in
`lib/features.ts` because the in-app mocks are the best asset the site has and
a markdown body cannot place a `<MockWorkflows>` halfway down a section.
Comparisons are markdown on the guides pipeline (`lib/compare.ts`, a near-copy
of `lib/guides.ts`) because they are prose and
`content/guides/github-merge-queue-alternative.md` already proved that
register works. That guide stays at its indexed root URL; `/compare` links it
and `next.config.mjs` redirects the guessable `/compare/github-merge-queue`.

`lib/compare.ts` adds two build-failing checks the guides loader does not have:
a comparison with no `sources` is an assertion rather than a comparison, and
one with no `verdict` — the "use theirs when" line — is an advert. Neither
failure is visible on the rendered page, so the build is the only place to
catch it.

**The homepage.** Three spotlights survive — fixing a PR (the core verb), the
merge queue (the "wake up to green PRs" promise), code review (the clearest
thing we do that nobody else does) — and the rest became a linking grid. The
old per-feature anchor ids moved onto the grid cards, so an inbound
`/#workflows` still lands on something about workflows. Six feature-specific
FAQ answers moved to the pages that own them, where they also become
`FAQPage` schema pointing at the page a searcher actually wants; leaving them
on both would be asking Google to choose between two pages answering one
question, which it settles by ranking neither.

The subhead counts both the spotlights and the grid rather than saying "three"
and "six". The file already carried a comment about this — it used to say
"Seven things" one line above a map over the array — and the trap is now two
numbers wide.

**SEO.** Every new page sets its own canonical, which `app/layout.tsx` has
been asking for in a comment since the root stopped carrying one. First
structured data on the site: `SoftwareApplication` + `Organization` on the
home page with prices derived from the `pricing` object rather than typed
again, plus `FAQPage`, `BreadcrumbList` and `Article`. Per-page OG cards.

That last one turned up an existing bug nobody could have seen from the page:
**the guides have declared `openGraph` metadata since they shipped, so Next
was not inheriting the root card, and every guide had been unfurling with no
image at all.** The hub pages would have joined them. Fixed by giving
`app/[slug]`, `app/blog/[slug]` and both hubs their own `opengraph-image`
route.

**Linking, which is the part that decides whether any of it ranks.** The nav
gains a Features menu and the footer two more columns, both generated from
`listFeaturePages()` / `listComparePages()` for the reason the Guides column
already was: a hand-kept list is one page behind the first time somebody
forgets. Every one of the twenty-two is reachable from the home page.

**Four extractions, all at their third copy.** `Prose` (the `[&_h2]:…` block
written out identically in the guide route, the blog route and `LegalPage`),
`FaqAccordion` (was a client component hardcoded to the one global `faq`
array, which made it the only FAQ the site could have), `PageCta`, and the OG
card body.

**Where the copy came from, and one trap.** Every claim was checked against
`packages/shared/src/featureFlags.ts` rather than `CLAUDE.md`, and the two
disagree: CLAUDE.md still calls MCP servers and code review `availability:
'gated'` and the register says `'general'` for both. So does the JSDoc
directly above `codeReview`, which describes a rollout that has finished. MCP
servers had **no mention on the site at all** and is now a page. The two
genuinely gated flags are `reviewRankingCandidate` and `reviewRankingExport`,
both internal review-ranking research, and neither appears anywhere. Worth
restating because it is the easy mistake here: `fallback: false` does not mean
gated — `fleet`, `loops`, `codeReview` and `mcpServers` all fail closed during
a PostHog outage while being generally available.

The comparisons cite vendor documentation with the date it was read, and each
keeps the two sections that make the merge-queue guide credible: what Talyn
does not do, and when to use theirs instead. Several of those lists are long
and accurate — Mergify has speculative batching and CI analytics we do not,
Graphite's whole stacking workflow has no Talyn equivalent, CodeRabbit and
Greptile both land their findings in front of a team in a way a
findings-stay-in-the-app design deliberately will not.

## Terminal task events learn who asked for the run (2026-09-28)

Tom's instinct that the CI-fix runs had got slower turned out to be right, and
the more interesting finding was that nothing in the product could have told him
so. Measuring it meant reading the production database.

**What the numbers said.** Median run time for a "Get … mergeable" task, dispatch
to completion: 20.6 min in June, then a step up in late July to 45–55 min, flat
since — not a slide that is still going. p90 sits at 130–200 min, and 10–30% of
runs take over two hours. Queue wait is a median of FOUR SECONDS, so none of it
is Talyn's orchestration. It tracks the repository's CI wall-clock instead
(`PostHog/posthog` p50 46.8 min against `PostHog/hogland`'s 7.0), which is what
you would expect from a prompt that tells the agent to keep iterating until CI
is green on the latest commit: most of a run is the agent waiting for a monorepo.

The retry storms are gone. August had a PR take 94 merge-queue runs over 93
hours; in September 334 of 338 PRs got exactly one run. `causedByOurFixRun` and
the watcher's attempt accounting are doing their job.

**What was actually missing.** Not the terminal event — `task_completed` /
`task_needs_human` / `task_failed` have existed in both pollers all along. Two
things on them:

- **`duration_run_ms` was PostHog Code's only.** The fleet sent
  `duration_total_ms`, which includes the queue wait, so the one number worth
  comparing across providers could not be compared across providers.
- **There was no `source`.** The events carry a task TYPE, and `pr_response`
  covers the auto-keep watcher, the merge queue, the Fix button and a workflow
  action alike. Isolating the CI-fix runs meant matching on the task TITLE in
  SQL — a display string, overridable per workspace through the prompt
  templates, and wrong the day somebody renames one.

So `TaskSource` (`packages/shared`) is persisted to `metadata.source` by
`buildTaskMetadata` — written there rather than on the insert path for the
reason `loop` is: `findReusableTask` matches on (workspace, PR, type), so the
merge queue routinely takes over the row the watcher created, and a row that
kept the first caller's source would bill every later run to it. Both pollers
now build their payload through one pair of helpers (`taskOutcomeEventName` /
`taskOutcomeProperties`) so the split and the shape cannot drift apart again —
they were written out twice, identically, which is how only one of them ended up
with the run duration. `repository` joins onto a read both pollers already do,
because it is the strongest predictor of how long one of these takes.

`origin` is kept on `task_dispatched` beside the new `source`: it only ever
answered loop-or-not, but existing insights read it.

**Still open, and the one live risk the numbers exposed:** an ordinary
`pr_response` task dispatches to the fleet with no `timeoutSec`, no `maxTurns`
and no `maxBudgetUsd` — only code review sets a budget. PostHog Code's runs stop
at 2–6 hours because it finalises an idle run; the fleet has no equivalent, and
in September five fleet runs passed six hours, three passed twenty-four, and the
longest ran 92 hours and reported success. A 4-hour cap would have ended all
three and touched nothing else.

## A rate limit now swaps agents instead of killing the run (2026-09-28)

A Claude rate limit failed a task outright while a connected, paid-for Codex
subscription sat idle. Tom: it should continue on the other subscription.

**The existing rule was right about the hop it was written for.**
`exhaustedQuota.ts` deliberately excludes rate limits from failover, and its own
justification is that moving "on the last hop means spending metered credits to
avoid a twenty-minute wait". That is an argument about the LAST hop — PostHog
Code, which bills per token. It was never true of the FIRST one: the fleet's
other agent is a subscription the workspace already pays for, sitting connected
and doing nothing.

So a rate limit now moves exactly one hop and no further. `rateLimitedAgentFrom`
recognises the fleet's own `rate_limited:` code and the vendors' wording — the
strings the exhaustion lists explicitly exclude — and yields to
`exhaustedAgentFrom` when both could match, because an exhausted subscription is
the stronger claim and must keep its longer walk. `failoverExhaustedRun` takes a
`reason`, and on `rate_limited` it:

- restricts `nextHop` to fleet agents (`fleetOnly`), so it can never reach a
  metered provider;
- writes **no** `quotaExhausted` hold — nothing is spent, and a hold would keep
  the next task off an agent that is fine in minutes;
- returns **null** rather than `settleDeadEnd` when there is no other agent,
  because that function tells the user their subscription is spent and to go and
  top it up. The ordinary failure the poller then writes is already correct and
  already says re-running is safe. Replacing a true message with a wrong one is
  worse than not moving.

The guard that matters is the last test in the new block: an exhaustion with one
agent connected still walks all the way to PostHog Code. Narrowing the new path
must not narrow the one it was modelled on.

Not covered by a test: the three lines in the poller that choose between the two
detectors. They read two pure functions whose contract and mutual exclusivity are
pinned, and building a fleet-poller fixture for them was not worth it — recorded
here rather than left as an unstated gap.

## Onboarding showed no Talyn Fleet card, and no OAuth (2026-09-28)

Step 2 of the wizard, "Connect an agent", offered PostHog Code and its personal
API key — under its own paragraph inviting the reader to connect Claude or Codex
to run on **Talyn Fleet**, with no fleet card anywhere on the screen.

**One cause for both halves.** `useSystemStatus` is the only loader of
`cloudProviders` and `posthogStatus`, and it mounts in `MainLayout`, which
`App.tsx` renders only when `onboardingComplete`. So the step ran with both
values `null` for its entire life — and `null` means "still loading, draw
nothing" everywhere by design, which is what stops cards flashing in and out.
`SelfHostedFleetCard` therefore rendered nothing at all, and `PostHogCodeCard`
computed `keyFormOpen = !connected && !oauthAvailable` from a status nobody had
fetched, so the key form was its landing state.

Neither is a rendering bug, which is why nothing caught it: the components are
correct and the store was empty. The provider half of `useSystemStatus` moved
into `useAgentConnections`, mounted by `useSystemStatus` for the app proper and
by `ConnectAgentStep` for the wizard — never both at once, so no double fetch.
The test pins the FETCH rather than the markup, because that is where the defect
was.

**I first blamed the OAuth half on missing configuration, and that was wrong.**
`oauthAvailable` is `isPostHogOAuthEnabled()`, true only when BOTH
`POSTHOG_OAUTH_CLIENT_ID` and `POSTHOG_OAUTH_REDIRECT_URI` are set
(deliberately all-or-nothing, SETUP §6b). Neither appears in this repo's copy of
the production environment — but `railway variables` shows both set correctly on
the live service, matching the CIMD document byte for byte. **`.env.prod` in the
repo is a stale snapshot and is not evidence of what production has**; ask
Railway. The store-emptiness above was the whole cause.

**And the key path is no longer offered where OAuth works.** Tom's call. It used
to sit one click behind the OAuth button on every deployment, which made a
long-lived credential carrying the user's whole project the easier of the two
for anyone who did not know the difference; the OAuth grant is narrowed to one
project and `task:read`/`task:write` and is revocable from PostHog's own
Connected Apps screen. A deployment with no `POSTHOG_OAUTH_*` still gets the key
form, because that is the documented fall-back and the local-dev default —
removing it there would leave those deployments no way to connect at all. An
existing key connection is never broken: the stored key keeps working, and its
button now offers the move to OAuth instead of a key edit, which replaces the
credential AND re-picks the project, so it does everything Edit did.

## A queued stack rung that waited for PRs nobody had queued (2026-09-28)

PostHog/posthog#107402 sat in the merge queue reading "Ready · QUEUED #1" and
never went to trunk. Tom ran `/trunk merge` by hand. Its entry said why, 479
times over: `stack_batch_waiting — Waiting for the rest of the stack, all 3 PRs
go to the merge queue together.`

**It was waiting for two PRs its author had deliberately left out.** The three
are a GitHub *native* stack, so they take the batch path, and `planStackBatch`
computed `submitNumber: everyRungQueued && everyRungReady ? top.number : null`.
Only the bottom rung was enqueued, and one of the others was conflicted, so both
halves were false — and a null `submitNumber` made `stackBatchHoldsMerge` hold
EVERY rung, the bottom one included, above the rules that submit, arm or merge.
Its base is `master`, it was `MERGEABLE`, and handing it to trunk alone is
exactly right: trunk lands the rung it is given plus everything beneath it,
which for rung 1 is rung 1.

Neither half of that condition clears while parked. `everyRungQueued` is a fact
about what the author DID: Talyn's promise never to land a PR nobody enqueued has
a mirror image, which is not to withhold one somebody did. `everyRungReady`
covers conflicts, requested changes, red required checks and drafts —
`stackRungReady` deliberately excludes anything that clears by waiting — and
while the unready rung does still get its fix run, every ready rung waits out the
whole of it. So the fix is Tom's call from the two offered: **a stack that cannot
be batched now produces no plan at all**, and the serial drain runs, which is the
fallback the function's other refusals already took. `submitNumber` is
non-nullable now, so the compiler walked the consumers.

**The one thing that must NOT give up is a live submission.** A push to any
member ejects the whole batch, so a rung that develops a conflict mid-test has to
keep reporting itself covered rather than firing a fix run that would eject the
submission it belongs to. My first cut dropped the plan there too and an
evaluator test caught it — `if (!live && (!everyRungQueued || !everyRungReady))`.

**479 events and 479 CAS writes in 39 minutes, on one PR.** The hold deduped on
`d.entry.blockedReason !== message`, and `DecisionBuilder.transition` keeps a
reason only for `blocked` and `blocked_manual` — so on `awaiting_stack` the write
was discarded, the comparison read `null !== message` every pass, and the entry
re-transitioned on every `check_run` webhook. posthog/posthog runs ~280 checks per
PR. The reason was never rendered either: the sheet gates on `blocked`. Deduped on
the status alone now, with the trap written down where the filter lives — no rule
may key its idempotence on a field that filter discards. The guard test fails
against the old comparison and passes against the new one, which is the only
reason to trust it.

## What a review actually did, and what happened to a finding (2026-09-28)

Two follow-ups after the fix-run work, and one PostHog dashboard.

**Every event this feature captured was a user ACTION.** Started, viewed,
expanded, dismissed, fix requested. So the dashboard could say that people press
the button, and nothing at all about whether the product works. Both questions
Tom has actually asked of code review — *how long did this take* and *is this
finding wrong* — were unanswerable from analytics. Three outcome events now come
out of the engine's own seams: `code_review_completed` on the transition to
`ready`, `code_review_failed` in `failCycle`, and `code_review_fix_settled`, the
counterpart `code_review_fix_requested` never had.

`code_review_completed` carries what the arguments actually need: the judging
funnel (raised / kept / shown), the findings by severity, the units and how each
ended, the parse retries that answer *"does the JSON contract hold"*, the cost,
and the wall clock **split into the wait we own and the wait we do not** —
`queue_seconds` is scheduler latency, which a start race once put two minutes
into, and `agent_seconds` is time no work of ours shortens. Shape only,
`loopShape`'s rule and it matters more here, because this pipeline reads private
source code and its findings quote it.

The aggregate is hand-written SQL and every capture swallows its own errors — so
a broken query would report nothing and look perfectly healthy. `cycleShape` is
therefore exported and the suite calls it directly, against pglite, including the
numeric-`sum`-comes-back-a-string case and the *parse attempts vs parse retries*
one where the obvious reading makes a healthy review look 100% broken.

**`code_review_finding_dismissed` was emitted three times per dismissal** — once
by each front end and once by the route — and the two shapes disagreed about a
missing reason (`null` against `'unspecified'`), so its breakdown was split down
the middle as well as doubled. Consolidated onto the route, which is the side a
blocked client cannot silence, and given the properties the clients had plus the
verdict and the seen count. No data was affected: the feature has produced no
dismissals at all in ninety days, which is its own finding.

**A fixed finding used to vanish.** `markFixed` moved it out of the active
dispositions and the list simply stopped showing it — so "an agent fixed this",
"it went stale" and "somebody dismissed it" were the same event to a reader: the
row was gone. They stay now, in their own collapsed group, each naming the commit
that dealt with it.

The sha is read from GitHub at settle, not from the cached summary: the push and
the task's completion arrive by different routes, so `last_summary.headSha` is
routinely still the commit the review read. It is stored only when it DIFFERS
from that head, which is what makes a run that completed without pushing link
nowhere and say so — naming the head it started from would present somebody
else's commit as the fix for a finding, `findPullRequestUrl` in a smaller frame.
The URL is assembled server-side for the adjacent reason: only the server knows
which host a repository lives on.

**Dashboard**: *Code review* in PostHog (project 459813), fourteen tiles —
usage, then whether it works, then whether people act on it. Everything fed by
the new outcome events starts empty and fills from this release, which the
dashboard's own description says rather than leaving as a mystery.

## The fix run tells you it is running, and knows what the review found (2026-09-28)

Two complaints about the same gap. While a fix was running the Findings tab
showed nothing about it; and the PR panel's "Fix with agent" button sent an agent
at a pull request Talyn had already reviewed without mentioning a single finding.

**`fixing` was leaking the review's own copy.** `CODE_REVIEW_PHASE_AT_REST.fixing`
is `false`, so the tab's one `running` flag was true during a fix and every piece
of review-in-progress furniture came with it — the "these have not been checked
yet, and some are usually dropped" banner, the per-finding "not checked yet"
marker, an indeterminate bar with the review's own subtitle under it. The
findings had been checked, hours ago. `running` is now three questions:
`running`, `fixing`, and `reviewRunning = running && !fixing`.

`codeReviewProgress` reached its answer for `fixing` through the *"this phase is
not in the plan"* escape hatch, which is indeterminate and happened to carry the
right label. It is explicit now, with the reason: `phasePlan` is the phases a
REVIEW cycle walks, and a fix is separate work somebody asked for afterwards. An
agent run reports no step count, so indeterminate is the honest answer — what was
missing is saying so on purpose.

**`selected` was a disposition nothing ever set.** It was already a member of
`ACTIVE_DISPOSITIONS` and already rendered, but findings only moved on a *landed*
fix, so during the run nothing anywhere identified which ones were in flight.
`markSelectedForFix` runs after the link CAS — never before, or a fix that lost
the race leaves findings claiming a task that was just cancelled — and
best-effort, because failing there would report a started fix as a failure. A
finding in flight shows a wrench where its checkbox was, absent rather than
disabled (the dismissed-finding rule), and is excluded from `Fix all`:
`activePrTaskId` allows one task per PR, so offering it is offering a refusal.

**Stop, during a fix, was quietly orphaning an agent.** The button called
`cancelCodeReview`, which cancels the review's own *units* and moves the phase —
and during a fix there are no units. It marked the review cancelled and left the
agent running with commits still to push. It now stops the TASK, which is the
machinery that cancels a remote run; the `task:status` echo puts the findings back
and the review back to `ready`, which is where a stopped fix belongs. The findings
are still true; only the fix was given up on.

**The findings now ride the ordinary mergeable prompt.** Every fix run in the app
goes through `startPrMergeableRun` — the panel button, the merge queue's
remediation and the auto-keep watcher — so reading them there is what makes all
three hand the agent the same list instead of each re-deriving what is wrong from
GitHub. Two decisions worth keeping:

- **Appended into `issues`, not given a template variable.** `resignRule` and
  `queueFailureRule` are variables, and a workspace that has overridden the
  mergeable template would never render a new one — it would silently keep
  getting fix runs that know nothing about its reviews. `issues` is already the
  agent's job list, and a finding is a job.
- **The bar is narrow and every clause earns it** (`codeReview/promptFindings.ts`):
  a review at rest (a running cycle's findings have not been judged), the current
  head (a finding names a file and a line, so one read at a commit that has moved
  points the agent at whatever now occupies those lines — silence is correct),
  judge-confirmed (`hasOpenBlocker`'s rule), `open` only rather than
  `ACTIVE_DISPOSITIONS`, and at or above the workspace's reporting bar, because a
  nitpick the list hides must not become a commit. It returns nothing on any
  failure and never throws: it decorates a dispatch that must happen either way.
  The prompt also tells the agent to say a finding is wrong and leave the code
  alone, which is the lesson of the first real review — the one finding that
  survived judging quoted code that was not where it said.

**One extraction fell out of it.** `reportingBarsFor` and friends lived in
`cycle.ts`, next to starting and cancelling a review, so reading a workspace
setting meant importing the module that starts reviews — which pulls in the
evaluator, the executor and the fix run, and the fix run imports `prCloudFix`.
Reading the bar from `prCloudFix` closed that loop. They moved to a leaf
`codeReview/workspaceSettings.ts`; `cycle.ts` re-exports them, so no call site
changed.

Tests: `codeReviewPromptFindings` (the bar, against pglite — the gates are a
WHERE clause, and one that quietly matches too much is what a mocked read cannot
show), the rendered block and the fix phase's progress in `codeReviewFindings`,
and the prompt seam in `buildPostHogPrompt`, including that an overriding
workspace template still carries the findings.

## A workflow trigger for "the PR went green" (2026-09-28)

Asked for a trigger that fires when CI passes. One already half-existed —
`pr_checks_completed` plus `checkConclusions: ['success']` — and the reason it
is only half is written in `fromCheckSuite`'s own comment: **a suite is not the
PR.** A repo with two CI providers has two suites, so that rule fires while the
other provider is still running, and fires again when it finishes. For "label
it ready" that is noise; for "send it to the merge queue" it is wrong.

**GitHub has no event for what was wanted.** The whole picture only exists in
Talyn's own recomputed check counts — the same signal the merge queue already
trusts to decide whether a queued head may merge (`domainEvents 'pr:checks'`,
raised after the `check_run` coalescer flushes). So the new `pr_checks_passed`
trigger is raised from there rather than from a webhook, via a synthesised
`WebhookDelivery` with the namespaced type `talyn:checks_green`.

**Once per commit falls out of the existing idempotency rather than new
machinery.** The engine claims `(workflow_id, delivery_id)` on a unique index
before it acts, so a delivery id derived from the head SHA
(`checks-green:<repo>:<sha>`) means the first flush that finds the commit green
wins and every later one — the second provider finishing, a re-run, the
reconciler — is a duplicate that returns without acting. A push changes the id,
which is exactly when the rule should be allowed to fire again.

That is also why it must **not** be written as a transition. "Is green now"
plus a sha-keyed claim needs no previous state and cannot be defeated by two
replicas observing the flush in different orders; "was not green and now is"
needs both.

**`total > 0` is load-bearing, not defensive.** A PR in a repo with no CI has
an all-zero breakdown, which satisfies "nothing failed and nothing is running"
while nothing has passed. Without the guard, every such rule arms on every PR
in the repo. `skipped` deliberately does not disqualify — a path-filtered job
that correctly did not run is the normal case, not a failure.

`checkConclusions` is deliberately NOT offered on the new trigger: passing is
what the event means, so "…and the conclusion was failure" would compose a rule
that can never fire. The validator refuses it for the same reason.

Two smaller things. `pr:checks` grew `repoFullName`, `headSha`, `checks` and a
per-PR `number` — additive, and the merge queue ignores them. And the old label
"Checks finished" became **"A check suite finished"**, because sitting next to
"All checks passed" it read as the same thing; a validator test had pinned the
old string inside an error message, which is how the rename announced itself.
The check pair now leads `WORKFLOW_TRIGGER_EVENTS`, since "when my PR goes
green" is the rule people open that screen to write and it used to be last on a
scrolling list. No editor change: the dropdown maps the shared array in order.

## Code review: what running it for real taught us (2026-09-27)

The feature above shipped and was then used on an actual pull request. Almost
everything below was invisible until that happened.

**The bug that made it look broken.** Every lens settled `unparseable`. Three
reviewers ran 33, 40 and 61 agent turns on one PR, cost $5, and all three
recorded the same parse error — and the text being parsed was `the harness
completed the task (61 agent turn(s))`, which is not a word an agent wrote.

`finalTextFromEvents` walked the log backwards and returned the first `result`
event's string, on the reading that it carries the agent server's summary of
what the agent said. That is true of the Agent SDK, where `result.result` IS
the final assistant text, so the two agree and the order never mattered. It is
NOT true of the fleet: fleetd synthesises its own terminal event describing the
RUN, and being terminal it is always last — so the agent's real final message,
immediately before it with the sentinel and the JSON, was never looked at. A
100% shadow, which is why it read as "the agents are broken" rather than as
flakiness.

It shadowed `TALYN_NEEDS_HUMAN:` on the fleet's transcript-tail path too, so a
run that deliberately stood down recorded as a crash. `result` is now the
fall-back rather than the preference. **Confirmed by replaying the three retired
sandboxes' real logs through the real parser**: all three had emitted the
sentinel correctly and the review had three findings waiting in it.

**Things that were wired but never ran.**

- *The judge's severity corrections were discarded.* The prompt explicitly
  invites it to correct a severity, and `applyJudgement` read only the KEYS of
  what survived. A finding it downgraded still shouted at the author.
- *Model escalation did not exist.* All eight units ran Sonnet. Depth can only
  mean model tier — there is no reasoning-effort field on the create body — so
  Deep differed from Standard only in reviewer count.
- *`verdict_reason` was written as null and never set.* The pass that rejected
  five of six findings was therefore unauditable: a bar protecting you from
  noise and one discarding real bugs looked identical.
- *A phase boundary cost a reconciler tick.* `applyActions` answered "no more
  passes" after advancing a phase, so a review parked until the 60-second
  reconciler noticed — the poller cannot help, it only visits units that are
  already running. 4m46s of a 41-minute review, for dispatches that take two
  seconds.

**41 minutes, measured.** Standard on an 8-file PR: 2m42s queued, 2m04s
preparing, 13m36s reviewing (3 lenses in parallel), 14m30s sweeping, 8m20s
validating. $6.25. The preset time hints said "around ten minutes" and now say
what was measured — an estimate that far out makes a working feature feel
broken. Per-finding parallel validation was considered and REJECTED: six judges
to save three minutes costs roughly $5.40, and the three-live-unit ceiling means
two waves anyway.

**Two plan decisions reversed, both Tom's call.**

- *Lens names are now user-facing.* The plan said they were internal vocabulary
  nobody should see. That holds for CONFIGURING a review and not for reading
  one: "Logic and Reliability both flagged this" is a reason to believe a
  finding, "2 reviewers agreed" is a number — and cross-lens agreement is the
  strongest confidence signal the pipeline produces.
- *Auto-fix exists*, which the plan deliberately excluded on the grounds that
  every other guard assumes a human chose the findings. It ships OFF and bounded
  to judge-confirmed findings, above a severity floor defaulting to blockers,
  with the location confirmed. All three bounds come from this session: the one
  finding that survived judging quoted code that was not at the line it named —
  the hallucination signal — and was wrong.

**The card was empty, and not for the reason it looked.** It renders body and
suggestion already; the list projection drops them for egress, and nothing ever
fetched them. So every expanded finding showed a title and a path. There is now
a detail route. `verdictReason` is the exception carried on the LIST — one
capped sentence, and fetching it per card would mean a request per row for a
list opened precisely to skim.

## Code review: findings in the app, and a fix you choose (2026-09-27)

Talyn can now review a pull request and show what is wrong with it **inside the
app**, then fix the findings you tick. Behind the `code-review` PostHog flag,
fallback OFF.

**The shape.** A cycle walks `queued → preparing → reviewing → sweeping →
validating → ready`. Several lenses read the same change independently, a sweep
looks for what they all missed, and a judging pass decides which candidates are
worth a person's attention. Three presets (Quick / Standard / Deep) choose how
many lenses run, whether the sweep and the judge run, and whether a big diff is
read in pieces.

**Why the units are not `tasks` rows.** Three guards make that impossible and all
three are right for tasks: `activePrTaskId` refuses a second active task on a PR,
`findReusableTask` rewrites the one row a `(workspace, repo, PR, type)` is
allowed, and `withTaskLimitGate` counts every task against the free plan's three.
So review units live in `pr_code_review_runs` and the free plan meters review
CYCLES instead. The fix run IS an ordinary `pr_response` task, deliberately —
that is what makes it inherit `activePrTaskId`, so a review fix and a merge-queue
fix cannot both be pushing to one branch.

**The one refactor.** `dispatchTaskToFleet` became an adapter over a new
`dispatchSandboxRun`, so the credential refusal, the model ladder, the
withdrawn-model repair, the held-back-quota swap, the credential suppression and
the uncertain-dispatch retry are shared rather than re-derived. The task path's
request body is byte-identical; the seam adds `repo.targetRef` (so a review reads
the PR head) and the fleet's `timeoutSec`, which Talyn had never sent.
`SYSTEM_PROMPT` had to become a parameter — it tells the agent to open a pull
request, which is the opposite of what a reviewer must do.

**Things that will look like oversights.**
- **Absence of output is a FAILED unit**, never an empty one. A unit whose JSON we
  could not read has told us nothing, and recording that as "found nothing" turns
  a broken agent into a green tick.
- **A partial phase still advances.** One dead lens costs breadth. The cycle only
  fails when a phase produced nothing at all.
- **The dedupe key excludes the lens and the line numbers.** Two lenses reporting
  one problem is agreement (one row, seen count 2), and surviving a rebase is the
  whole requirement — the agent's verbatim anchor carries the position instead.
- **`dismissed` is sticky across cycles; `fixed` and `stale` are not.** A finding
  whose key comes back goes to `open`, so the app can say "this came back" rather
  than carry a fix that did not hold.
- **Nothing is ticked by default** in the findings tab, not even blockers: the one
  button there pushes commits.
- **The store merges `codeReview` on explicit undefined, never `??`.** `??`
  swallows the clear a force-push sends and leaves findings pinned to a commit
  that is gone.

**Pacing is about the hardware, not the plan.** Three live units per workspace, a
fleet-capacity pre-check that reads the host registry rather than dialling a host,
a correction for dispatches too recent to appear in the host's 15-second report,
and spill to the fall-back provider bounded at two units — that provider accepts
no turn, spend or time cap at all, so unbounded spill turns a queueing problem
into a billing one. `maxTurns` and `maxBudgetUsd` are deliberately NOT sent; cost
per unit is recorded instead and the caps come from real numbers later.

**The merge queue parks** on an unresolved blocker — narrowly: blocker severity,
confirmed by the judge, on a review of the CURRENT head, still open. A dismissal,
a fix or a new commit clears it. An absent field means no blocker, never unknown,
or an older replica's context would wedge every entry at once.

**Not built.** Findings are never posted as inline review comments yet (the
setting exists, the posting path does not), no diff hunk is rendered inside a
finding card, and the MCP submission channel is still v2 — it needs a
streamable-HTTP endpoint and a per-run scoped credential, and the fall-back
provider would need the text parser regardless.

**Open questions the plan names**: whether `repo.targetRef` keeps the golden image
or forces a re-clone (minutes per unit on a monorepo), the real cost and turn
distribution per unit, whether three lenses find three times the findings or three
times the same finding, and where the chunking threshold belongs.

## The merge confirm was never disarmed on success (2026-09-25)

User feedback: "When I use the merge button on a PR, the app shows a spinner, thinks a bit, then a confirm button. I click confirm and then it thinks for a good long while and shows the confirm button *again* before then finally queuing the PR up to be merged."

`runMerge` in `prTableShared.tsx` cleared `confirmMerge` only inside its `catch`. On the merge-that-lands path nobody noticed, because `mergeRow` calls `removeRow(row.id)` and the row unmounts with its state. But when an external merge queue owns the base branch the backend SUBMITS the PR instead of merging it, and that path deliberately KEEPS the row — the PR stays open until trunk lands it. So the row re-rendered with `canMerge` still true and a confirm still armed, and a button labelled "Confirm" reappeared on a PR that had just been submitted. It reads as "that did not work, press it again."

Pressing it again is the expensive half, and it is the rest of the report. `submitToExternalQueue` finds the provider already holding the PR and answers `already_submitted` — which `submitInstead` maps to `'none'`, because only `submitted` and `no_mechanism` are handled. `'none'` means fall through, so the route then attempts a DIRECT merge, the gate refuses it, the refusal handler re-runs the submit (another `already_submitted`, another `'none'`), and it finishes with `reconcileTerminalState` before answering **400** on a PR that is queued and healthy. That is the "thinks for a good long while" and the error at the end of it; the queue chips the user eventually sees came from the FIRST click, which had worked all along.

The fix is one line moved: disarm in `finally`, so the arm is spent by any completed attempt rather than only by a failed one. The detail sheet already did this correctly (`setConfirmMerge(false)` after its await), which is why the bug is row-only.

Not fixed here, and worth its own change: `already_submitted` falling through to `'none'` is a bug in its own right — `externalQueueSubmit.ts` documents that case as "not a submission we made, and not a failure", and warns in the same comment about reporting a healthy PR as unmergeable, which is exactly what the route does with it. With the confirm fixed the user no longer has a button that invites the second click, but the path is still reachable (two clients, or merging a PR trunk has already taken).

Honest gap: the report also describes a spinner BEFORE the first confirm appears. Arming is synchronous in both the row and the sheet, so nothing in either path accounts for it and I did not invent an explanation.

Tests: `prRowMergeConfirm.test.tsx` in both forks — arm, disarm after a submit-to-queue attempt that keeps the row, exactly one handler call per confirm, and disarm plus reason on failure. Checked against the pre-fix code: 2 of the 4 fail on it.

## The download event is email scanners pressing the button (2026-09-24)

Follow-up to yesterday's investigation, and now provable rather than inferred.
The module-level latch worked — today's presses are 1 per session, where
yesterday's cached bundle was still 1.93 — but the volume is still mostly not
people. What `placement` and the recordings show:

- Every campaign-tagged press arrives from a DATACENTRE: Boydton, Dulles,
  Dublin, Des Moines, San Jose, Tecumseh, Oslo, Chennai. Those are Azure, AWS
  and GCP regions, not where readers live.
- The URLs carry the campaign's own `utm_content` recipient token, and ONE
  token is opened from several cities: `wHX_MHB8x7IRweLJ` was fetched from
  Dulles and San Jose four times inside 20 minutes. Some arrive with `&amp;`
  still HTML-escaped in the query string — a machine following the raw href
  out of the mail body rather than a browser that parsed it.
- Every one reports screen width 1920 and Windows "10", with Chrome versions
  scattered from 135 to 153.
- The press lands 21-30s after the pageview, in a tight band across different
  recipients and countries — a render timeout, not a person deciding.
- Decisive: of the five recordings we have of email-sourced download sessions,
  three contain a `download_click` event and NO recorded click. rrweb records
  pointer events, and a scripted `element.click()` produces none. Active time
  is 3.7-7.2s of a 17-25s session, with 1-11 mouse events; the Mac human
  cohort averages 47.5 mouse events and 29s active.

This is email link protection (Defender Safe Links and its peers) detonating
the link before delivery: load the page, wait, activate the primary CTA, report
where it goes. More emails sent means more "downloads", and no amount of
front-end work stops it — the request is indistinguishable from a real browser
at the network layer.

So the button now records `trusted` (`MouseEvent.isTrusted`, false for a
scripted click) and `seconds_on_page`. Neither filters anything: the event is
still captured, because a refusal that leaves no trace is how the count became
untrustworthy in the first place, and a flag can be corrected later while a
dropped event cannot.

**The standing rule this leaves: a button press on a public page is not an
acquisition metric.** The honest ones are the GitHub asset `download_count`
(~3 real `.exe` fetches in the day that produced 31 press events) and the
app-side first launch, which a scanner cannot fake because it has to install.

## Priority styling and private ranking export (2026-09-23)

Active Priority uses the same gradient, glow, and sparkle styling as Keep new PRs green.
The export button now requires the separate `review-ranking-export` flag, which defaults off.
Keep that flag limited to Tom. Priority and candidate access do not grant export access.
Updated clients read a separate Priority capability. The legacy capability also requires export access to protect older clients.
Validation: 72 targeted tests passed. Type checks and changed-file lint passed for all affected packages.
The Priority button was checked in light and dark themes. Tom will configure the PostHog flags separately.


## Sign-in reported nothing, and most "downloads" were not people (2026-09-23)

Started from a dashboard reading: downloads climbing, signups flat at zero.
Three separate things, stacked, and only the third is a product problem.

**`signup` was six days old.** `captureSignup` shipped 2026-09-16; the first
event ever recorded is 2026-09-17. Every window reaching further back reads
zero by construction. Seven accounts exist since — five finished onboarding,
four connected an agent, four ran tasks. The tile now charts `signup` itself
and says in its description when the event began, because a zero that means
"not instrumented yet" and a zero that means "nobody signed up" are the same
pixel.

**Most download clicks have no human behind them.** Of 76 people who clicked
download in 30 days, 49 are Windows/Chrome/US with exactly 1.0 pageviews,
averaging 0.5 mouse events and 0.6s of active time — and 42 of those 49
sessions recorded NO mouse movement at all, against 47.5 mouse events and 29s
for the Mac cohort. GitHub's asset counters agree: ~120 Windows clicks produced
13 real `.exe` downloads. PostHog's own `$virt_is_bot` flags none of it, so
every "exclude bots" filter passed it through. New tile splits the two.

**The download → signup funnel could never convert.** Of those 76, exactly ONE
also has an `app_opened` and none have a `signup`: the site's person is a
cookie on `.talyn.dev` and the desktop app mints its own anonymous person in
`localStorage` on `file://`. That tile is retired and replaced by the two
halves that can each be measured. The lesson generalises — a funnel whose steps
straddle the browser and the packaged app is not a low number, it is not a
number at all.

**The real loss, and why it was unknowable.** Desktop: 39 opened the app, 21
reached a signed-in state, 18 did not. Those 18 fired exactly one event
(`app_opened`), hit zero exceptions and never came back — and 15 of them have
no session recording, against 21 of 21 among those who signed in. The SDK
flushed its first event but the recorder never sent a snapshot batch, so the
window was gone in seconds. WHY was unanswerable: `LoginScreen` captured
nothing at all, and a failed `exchangeCodeForSession` wrote to a console a
packaged app does not have, so "quit immediately" and "never painted" produced
identical data.

So the screen now reports itself: `login_screen_viewed` (from the first render,
which is what separates a launch that drew from one that did not),
`signin_clicked`, `signin_browser_opened`, `signin_callback_received`, and
`signin_failed` with the stage that failed — `oauth_start`, `callback_denied`,
`callback_empty`, `callback_exchange`, `callback_timeout` on web. The failure
is also SHOWN now, in both forks. `extractCodeParam` became `parseCallbackUrl`
and reads the error half too: a callback carrying `?error=` used to return null
and be discarded as "no code", which is how a denied authorization became a
screen that simply never changed.

**The duplicate download event was not fixed by the fix.** A `useRef` guard
shipped 2026-09-22; the site still recorded 1.93 `download_click` per session
after it (1.76 before), pairs 0-1s apart. The ref is per component instance and
the page renders up to seven `DownloadButton`s — a client that clicks several
of them produces several events, each from a ref that has only seen one click.
The latch is now module-scoped, so it sees all of them, and each button carries
a `placement` so a duplicate is diagnosable instead of anonymous.

**Windows is unsigned, and that is now a fact rather than a suspicion.** The
PE certificate table in `Talyn-Setup-0.2.104.exe` is empty, so SmartScreen
warns on every first install. 13 real `.exe` downloads produced 2 launches.
The EV certificate is the fix; nothing in the code can be.

## The merge queue knew why it parked, and the app never asked (2026-09-22)

A PR blocked on PostHog Visual Review — twelve snapshots waiting on a person — showed the same amber "Blocked" chip as a PR the queue had given up on, with the tooltip "Merge queue gave up after 3 attempts — needs manual intervention". For that PR every clause of that sentence is false: no fix run was spent (the queue recognises the VR gate and deliberately dispatches nothing), nothing was attempted, and it self-heals the moment the check goes green.

The backend has distinguished these for a while. `blockedCode` carries the cause, `toPublicMergeQueue` puts it on the wire, and `MergeQueuePublic.blockedCode` types it on the client. `grep -rn "blockedCode" apps/` returned **zero matches** — neither front end had ever read it. The PR row called `coarseQueueStatus(status)`, which by design collapses `blocked` and `blocked_manual` into one value, and rendered one chip with hardcoded give-up copy.

The fix is a new shared predicate rather than a new `CoarseQueueStatus` member. Adding a member would have left the four existing `=== 'blocked'` comparisons silently not matching the new value — the exact silent-fallthrough this codebase keeps warning about — whereas `queueBlockNeedsHuman(blockedCode)` leaves every branch firing and only changes the copy inside it. It answers a deliberately narrow question: *is the queue waiting for me, and will it carry on by itself once I act?* True for `awaiting_human_check` (our reading of a live VR check) and `agent_needs_human` (the agent's own verdict). **Not** for `external_gate`, `app_refused_hard` or `stack_cycle` — those need a person too, but none self-heals, and "needs you" would promise a recovery that never comes. The classification is pinned as a `Record<BlockedCode, boolean>` so the compiler routes you there when a code is added; a hand-listed set is how a new cause would default to "not a human gate" in silence.

The row now splits into an amber "Needs you" and a red "Blocked" — red because for as long as they shared a colour, "waiting on you" and "we gave up" read as the same kind of thing. The detail sheet's queue toggle, status line and Requeue tooltip got the same treatment; the sheet already rendered `blockedReason` underneath, so the specific cause was visible there even while the heading contradicted it.

Worth noting what this was NOT: the `needs_human` task status and the auto-keep watcher's "Needs you" chip both shipped and both work. They are gated on a linked task and on auto-keep being on, and this PR had neither — the queue parked before spending a run, which is the correct behaviour. So the feature looked absent when what was missing was only the merge-queue path's half of it.

Tests: `externalMergeQueue.test.ts` (the exhaustive classification), `prRowQueueNeedsHuman.test.tsx` in both forks (render-level: the two human causes, a genuine give-up, an absent code, the position chip surviving the split, and the tooltip carrying the queue's own reason while promising no retry). The render tests were checked against the old behaviour and fail 3/6 on it.

Open, unchased: a row reading "2/267 failing" where GitHub said "3 failing, 199 successful" — different count and different denominator, so the check-count derivation needs its own look.

## Review ranking: shared candidate and central production pilot (2026-09-22)

Prepare Priority as the default for every user, including existing installations. Later sort choices remain saved.
Add a fixed shared network behind a separate candidate flag, with existing Priority as control.
The model uses eight numeric inputs available during serving. Readiness gates and score limits remain unchanged.
Historical development metrics do not prove a production gain.

Add authenticated queue uploads, opt-out propagation, idempotent storage, webhook outcomes, and review-time reconciliation.
Records exclude PR prose and code. Central retention is 90 days.
The descriptive report retains sessions without reviews and excludes incomplete or ambiguous attribution.
It separates PR opens from submissions and reports inference latency and waiting work.
The original private pilot remains unchanged.
Migration `0067` adds an account-level ranking opt-out. Late uploads cannot restart collection.
Only an explicit analytics opt-in clears that guard. Both apps retry preference changes after connection failures.
A read-only production check scored 73 visible PRs and validated every capture payload without storing test observations.
The desktop bundle check found a missing export extension; the corrected DLL and production bundles pass.
Full CI found two test fixtures missing the new table grants and shared-model reason.
Both fixtures now cover those additions. Their 118 tests, backend type checking, and lint pass locally.

Validation covers Python/runtime prediction parity, score replay, fallbacks, gates, capture, retries, ownership, and webhook integration.
Route tests require local server access outside the network sandbox.
See [the rollout protocol](REVIEW_RANKING.md) for allocation and evaluation limits.


## PostHog Code run logs: the dedup was eating the run (2026-09-22)

Issue #63 — a PostHog Code task finishes fine and its log pane is empty, during the run and after it. Fleet tasks were unaffected. Two bugs in series, and neither is in the part that fetches the log.

**The dedup discarded most of the stream.** `streamer.ts` dedups SSE frames by `id:` through `streamIdGreaterThan`, written for a Redis stream id (`<ms>-<seq>`, both halves numeric) with a string compare as the fallback for anything else. Reading posthog's own `products/tasks/backend/` settles what it actually sends, and it is two id spaces, not one: a thin-tail run first replays its history out of the durable run log under synthetic **`log-<n>`** ids (`logic/stream/backlog.py`), then attaches the live Redis tail. Both took the string path. Inside the replay, `log-10` sorts below `log-9`, so entry 10 was dropped as already seen and so was everything up to 89. Worse is the handover: the cursor is then `log-<n>` and every following id is a Redis id, and `'1'` sorts below `'l'` — so not one live event was accepted AND the cursor never advanced off `log-<n>`. That loses the whole live tail rather than a slice of it, which is why the pane was blank rather than visibly lossy. The same arithmetic applies to the agent's own `<boot>-<seq>` ids, which is what `session_logs` entries carry (verified against a real 383-entry run through the tasks API). `streamIdIsNew` splits at the last hyphen and compares the counter numerically; an id it cannot order counts as NEW, and that fail-safe is what carries the backlog→live handover, the two spaces being incomparable by construction. Duplicates are the acceptable direction here — PostHog's own endpoint docs say a Redis-id reconnect "may re-deliver a few events already served as backlog frames". The suite stayed green because its fixtures used `1-0`, `2-0`, `3-0`: Redis-shaped ids that take the numeric path and never cross a digit boundary.

**Then the recovery path was gated on the wrong question.** A terminal run with no stored log is re-read from the durable S3 log, and both gates — the provider's and the cloud poller's 30-minute re-selection window — asked whether `transcript` was EMPTY. A live stream stopped early settles its buffer into the column on the way out, and the watch TTL lapsing (the viewer navigated away) is the ordinary way that happens. One flushed fragment of a thought made the transcript non-empty, so the task was permanently ineligible for the backfill that would have replaced it with the real log: it kept a fragment nobody can read, forever. Emptiness says "we stored nothing"; the decision needs "what we stored is the record". That is now `metadata.transcriptFinal` (`transcriptStore.ts`), written only by a read that went through `converter.end()` — a seed for a live tail is explicitly not final — and cleared by every path that points an existing row at a new or resumed run (redispatch rebuilds metadata anyway; quota failover, both retry routes and PostHog's `maybeRevive` clear it explicitly). The fleet marks it on its terminal tick, which keeps a finished fleet task out of the window rather than re-finalising it every tick for half an hour.

**The window now covers every terminal status, which needed three other things to be true.** It used to match `completed` alone, so a FAILED run — the one whose log somebody actually needs — got the single attempt at the instant the S3 flush was least likely to have landed. Widening it meant (a) measuring the window from `updatedAt`, because `completedAt` is null on every terminal status but one; (b) `patchTaskMetadata` no longer writing when a patch hands its input straight back, or a no-op write per tick would renew an `updatedAt`-bounded window forever (reference equality, not a deep compare — everything that means to write builds a new object); and (c) PostHog's reconcile returning early on an already-terminal task, since everything past that point ends in `finalize`, which re-emits the status and re-files the outcome analytics. That early return also made the common case cheaper: we hold the run id and already know the run is over, so a finished task backfills without asking the vendor anything. The resume re-check is now gated on `metadata.reviveEligible` rather than on the status, which is what stops ~180 pointless requests per finished task across the window.

Worth recording about the method: every unit passed in isolation, and a two-tick end-to-end repro through the real poller and streamer passed too. What settled it was looking at what PostHog actually sends — first a real run's `session_logs` off the API, then the stream view in its source. Also worth noting the local checkout at `~/dev/posthog/posthog` is the authority for this integration; two rounds of inference about the id format were both wrong in detail.

Tests: `posthogCodeStreamer.test.ts` (the `log-<n>` digit boundary, the backlog→live handover, a 400-entry replay losing nothing, final-on-backfill but not on a live seed), `posthogCodePollerGating.test.ts` (a torn-down stream's provisional transcript is still backfilled; a finished task never re-finalises and never re-asks the vendor), `cloudPollerEgress.test.ts` (the marker's SQL, and every terminal status re-selected), `taskMetadataMutex.test.ts` (the no-op write).
## Reviews tab: hide a PR you are not going to review (2026-09-22)

Asked for directly: a button to drop a PR out of the Reviews list and take the
count down with it, and a "show hidden" control at the foot of the list to get
it back.

`pull_requests.review_hidden_at` (migration `0065`), NULL when visible. A
timestamp rather than a boolean because the column is the only record of the
decision, and "when did I decide to skip this" is the question anyone asks when
the count looks wrong. `POST /pull-requests/:id/review-hidden` writes it;
re-hiding keeps the ORIGINAL instant, so a second client cannot restate it.

**It does not touch `review_requested`.** GitHub still wants the review, the
monitor rewrites that flag from its search every poll, and clearing it would
also lose the row from the review-history record. Hiding is a VIEW decision and
is stored as one — which means every reader of the review cohort has to exclude
hidden rows itself. There are three (the list, the hidden section, the sidebar
badge), so the rule is one helper, `reviewHidden.ts`, duplicated across the two
renderer forks. A badge that keeps counting a PR the list has dropped is the
nag the user was dismissing.

**Sticky — Tom's call.** Nothing clears the hide: not a fresh review request,
not a new commit. Only the hidden list. The consequence is that the flag has to
OUTLIVE the cohort, so a row carrying a hide now counts as referenced by the
un-watch route's delete-when-unreferenced check. Without that, hiding a PR and
then un-watching it drops the row, and the PR is back in the list the next time
GitHub asks — the one path that could silently undo the choice.

The hidden rows still ship to the client (the hidden section needs them in
hand); the tab filters. The WS echo carries `reviewHiddenAt` only when it
changes, and `null` is a real value there — an unhide — so the store tests
`undefined` explicitly rather than using `??`, which is the bug `watching` had
to be taught not to have.

The footer is a `listFooter` slot on `GitHubPageShell`, rendered under the rows
inside the scroll area and deliberately NOT gated on `rows.length`: hide
everything and the list is empty, and the footer is the only route back.

Tests: `routes/reviewHidden.test.ts` (stamp, idempotent re-hide, unhide, the
un-watch survival and its negative) plus `reviewHidden.test.tsx` in both forks
(the cohort rule, and the three WS merge cases).

The ranking trial uses migration `0066`. Both client cohorts exclude hidden PRs.

## GitHub connect: one answer to "are we connected" (2026-09-22)

User feedback: after launching the app, two "Connect GitHub" buttons — one in
the header banner, one in the My PRs body. Connecting cleared the header one and
left the body one asking, so the flow read as failed and the whole install was
run a second time, to the same place.

Two hooks answered the same question from two fetches. `useSystemStatus` (via
`useGithubConnection`) fetches `GET /github/status` and RE-CHECKS IT ON FOCUS —
the only signal the app gets that an install landed, because the GitHub App flow
finishes in the system browser. `usePullRequestSync` fetched the same route once
per workspace into `pullRequests.connected`, which is what every PR page's empty
state reads. The second fetch never ran again, so from the moment of connecting
the two disagreed, and the page kept a CTA for a connection that already
existed.

`usePullRequestSync` now MIRRORS the workspace store instead of probing: one
fetch, one writer, and the focus re-check that clears the banner clears the page
CTA in the same pass. Its viewer login comes from the same place
(`workspace.githubUser`), so that is one fewer request too. The list no longer
writes `connected` on success either — cached rows outlive a revoked
installation, so a list that answers proves the BACKEND replied and nothing
about GitHub, and a second writer of that flag is the bug's shape.

The other half of the report — "it's missing some kind of 'we're pulling in your
PRs' loader" — was real and separate. A freshly connected workspace has never
been polled, so its cached list is empty: the plain fetch returned nothing and
the page settled on "no pull requests" a second after authorizing. The
false→true transition now force-polls GitHub (what onboarding already did via
`justOnboarded`) under a new `initialSync` flag, and the shell says "Pulling in
your pull requests…" while it runs. The loader keys on `initialSync` as well as
`loading`, or a late-resolving cached list would clear `loading` underneath the
poll and flash the empty state anyway.

Regression tests in both forks (`githubConnectRecovery.test.tsx`): the mirror,
the no-self-probe assertion, the catch-up poll, no re-poll for an
already-connected workspace, and `connected` surviving a successful list.

## Review ranking: validate saved models before restoration (2026-09-22)

The offline loader previously converted arrays without validating their dimensions or numeric values.
It could truncate fractional column indices and accept zero scales or nonfinite validation times.
It now rejects these cases, plus malformed personal identities and incomplete coefficients.
Optional input contracts require exact feature order and encoder configuration.
The model writer also refuses personal adjustments attached to another shared model.

The experiment restores JSON before writing its reports and requires exact raw score reproduction on every test choice.
Valid logistic and neural models retain their predictions. Unknown and disabled reviewers retain the shared fallback.
Validation passed 97 focused artifact, model, and experiment tests, plus Ruff and formatting checks.
The production identity contract, feature extraction parity, fresh evaluation, and controlled product outcomes remain incomplete.

## Review ranking: compare against actual Priority order (2026-09-22)

The prospective experiment previously used displayed order and recency baselines.
Displayed order can be Newest, so this did not always compare a candidate against the existing Priority policy.
It now requires score replay for every selected choice and includes a separate production Priority baseline.
The actual TypeScript scorer and comparator supply this order, including caps, gates, and deterministic ties.
Invalid traces, score mismatches, missing choices, and incomplete orders stop the experiment.
Reports retain hashes for the runtime, replay script, input, and resulting orders.

All 246 recorded candidate scores still matched. All three Priority orders stayed unchanged after a synthetic display-order permutation.
These checks reused agent-operated observations and created no human labels.
Validation passed 37 focused Python tests and 19 backend parity tests, with type checking, ESLint, and Ruff.
Candidate models still require serving checks, fresh confirmation data, and a controlled product experiment.

## Review ranking: reproducible longer-input encoding (2026-09-22)

The lab encoder now accepts a content limit and an inference batch size.
The default remains sixteen chunks. The longer option processes up to 128 chunks in batches of at most sixteen.
Model weights, token pooling, chunk pooling, and output dimensions remain unchanged.
Provenance records chunk, batch, and character limits. Each record includes available token counts and truncation status.
The two-million-character cap still applies. Chunks do not share attention.

Validation passed 84 focused encoder, feature, and history tests, plus Ruff checks and formatting.
Tests cover exact limits, empty input, padding, unequal final batches, character truncation, and invalid settings.
The earlier private prototype reduced truncation from 58 to seven records in an 84-PR sample.
This is input coverage evidence. It does not prove a ranking gain or permit model promotion.

## Review ranking: native export status and file writes (2026-09-22)

Desktop exports now use a dedicated native save operation instead of a temporary browser download.
The main window supplies JSON. The native dialog supplies the destination.
Other windows and child frames cannot invoke this operation. Duplicate requests cannot open concurrent dialogs.
The writer creates a private temporary file beside the destination, then replaces the destination after the write succeeds.
Failed writes preserve earlier exports. The button reports completion, cancellation, and errors, and permits retries.
Its retention text now reflects the 30-day archive, subject to storage limits.

This change does not establish the cause of the disabled Save button observed in version 0.2.102.
A packaged-app check remains necessary. No new human observations or model gains are claimed.
Implementation follows Electron's [native dialog API](https://www.electronjs.org/docs/latest/api/dialog).

Validation passed 34 focused tests, desktop type checking, ESLint, and the desktop production build.
Tests cover real file replacement, failure cleanup, and sender checks.
They also cover export contents, fallback storage, status messages, and retries.

## Review ranking: replay older profile statistics (2026-09-22)

Full CI later found two failures in the adjacent review-timing suite.
Its search mock treated direct-request queries as team-inclusive queries and returned the wrong request set.
The fixture now separates those queries. Added cases verify unchanged wait timestamps and no completion event for active direct requests.
All 77 focused eligibility and timestamp tests passed, with backend type checking and ESLint.

A desktop export contained six feature values but five stored statistics per candidate.
Production skips the learned term for this mismatch. The replay validator incorrectly rejected that valid fallback.
Replay now accepts finite, paired statistics of another dimension and calls the unchanged production scorer.
Malformed statistics still fail. Tests cover absent, shorter, longer, matching, and invalid statistics.

All 246 candidate scores and all three Priority orders from the live export now replay exactly.
The archive reported no failed writes or retention losses. Every new candidate recorded its matched teams.
These agent-operated observations remain excluded from human evaluation.

The first export had an empty repository scope after incomplete workspace initialization.
Restarting the app restored all 13 repositories. Both previously hidden active direct requests appeared in Reviews.
A second export could not finish because the native Save button stayed disabled.
The recovered repository scope was checked through the complete repository menu.
The initial export cannot supply evaluation labels. Scope matching still rejects it.

Validation passed 150 focused tests, shared builds, backend type checking, ESLint, and the live replay check.
No learned model was promoted. A private future pilot protocol separates collection checks from model confirmation.

## Review ranking: preserve active direct requests (2026-09-22)

The poll and webhook refresh previously excluded every PR with an earlier review by the viewer.
Both now preserve an active direct request, while still excluding the viewer's own PRs.
The poll uses one extra direct-request search when requested and reviewed sets overlap for another author's PR.
Reconciliation handles fresh cached rows. A failed search leaves stored flags intact.
Completed team requests still clear when the direct request ends.

A live check found two current direct requests that the old rule would exclude.
One followed an earlier review. The other remained active after three comment-only reviews without another recorded request.
That second case also disproves the historical replay's general rule that every submission ends a direct request.
The experiment report now states this limitation. Its results remain reproducible restricted-policy comparisons.

Validation passed 61 focused tests, backend type checking, and ESLint.
Tests exercise refresh, poll, reconciliation without a refetch, request removal, author exclusion, and failed searches.
The ranking model remains unpromoted. Fresh observed queues remain necessary for the production comparison.

## Review ranking: observed teams and batched outcome collection (2026-09-22)

An audit of 79 current PRs reproduced the full request set on 72.
The other seven retained extra team requests. All current requests appeared in the replay.
GitHub's team assignment rules can remove teams, but the cause of each discrepancy remains unverified.
Request events alone cannot establish historical team eligibility.

New local snapshots retain matched team names from the displayed summary.
Changes refresh the snapshot even when the team count stays constant. Unknown membership stays unknown.
Imports validate names and counts. These observations do not establish exact request times or continuous request rounds.

The default outcome collector now batches 50 PRs through GraphQL and paginates each review connection.
It checks counts, identities, cursor progress, creation times, and submission times.
It still scans every PR in the protocol scope, including PRs absent from the observed queue.
The REST collector remains available for independent comparison.
Both paths matched all eight reviews across 339 PRs, using seven and 344 requests respectively.
Private source journals remain local. This check supplies no fresh human evaluation labels.

Validation passed 156 focused tests, the shared build, backend type checking, ESLint, Ruff, and formatting checks.
Production ranking remains unchanged. Fresh human outcomes and a frozen future evaluation remain required.

## Review ranking: decision timing and censored outcomes (2026-09-21)

The outcome collector now joins GraphQL creation times to REST review identities.
The default protocol requires a snapshot before review creation, rather than just before submission.
Submission-time comparisons need their own frozen protocol. Legacy journals without timing provenance are refused.
Visible unfinished reviews and late submissions censor the first choice instead of promoting a later completion.
Session conversion remains separate, so an already-started review cannot create a false ranking choice or negative conversion.
Training inputs enforce the decision-time boundary.

Seventy-three focused tests passed, together with Ruff and formatting checks.
A live GraphQL request verified 20 stored review identities and both timestamps.
The timing gap affects 38 of 3,440 focus-reviewer records by more than a minute.
It is real, but does not explain the main mismatch between historical and live candidate queues.
Production ranking remains unchanged. Authoritative request rounds and fresh human outcomes remain open.

## Review ranking: longer local capture (2026-09-21)

Added a shared IndexedDB archive for both clients, with 30-day retention.
Each workspace retains at most 50 million serialized characters.
Writes freeze their inputs, serialize concurrent changes, and update snapshot groups and metadata in one transaction.
Retention removes complete groups. The smaller localStorage log remains the fallback.
Exports wait for pending writes, merge both stores, remove duplicate events, and report archive failures and retention losses.
The import audit preserves those diagnostics. No archive event leaves the device automatically.

Tests cover reopening, workspace isolation, concurrent instances, expiry, size limits, transaction rollback, recovery, and export fallback.
Current content for all 79 observed candidates was captured through 237 read-only GitHub requests.
Local encoding prepares that content for later observations with matching revisions. It cannot supply earlier features.
Fresh human outcomes remain necessary before another model comparison.
Validation passed 72 focused tests, client builds, type checks, ESLint, Ruff, and formatting checks.
A Chromium check retained all 20 concurrent synthetic writes across a page reload, with workspace isolation intact.

## Review ranking: production provenance and capture audit (2026-09-21)

A live desktop check found 77 team requests and two direct requests in a queue of 79 candidates.
The direct-request historical benchmark does not represent that queue.
Three complete capture checks remain private, with their snapshot IDs excluded from human attribution.

Production verdicts now carry exact numeric inputs, effective weights, statistics, state, and scoring time.
Server traces include a profile hash. Client fallback traces identify their source.
Snapshots use those actual inputs instead of substituting the current client profile.
The offline checker replays the compiled serving scorer and checks scores, gates, and Priority order.
It records a runtime digest. Tests cover missing size, gates, ties, mutated inputs, and invalid provenance.

Snapshot headers now record repository scope. The outcome join excludes unknown or different scope.
Explicit exclusions censor attribution, so agent checks cannot transfer labels to older human snapshots.
Local storage remains bounded. Durable collection, authoritative request rounds, and fresh outcomes remain necessary.
This change does not alter ranking behavior or promote a model.
Validation passed 243 focused tests, package type checks, ESLint, Ruff, and formatting checks.
The command correctly refused all three old live snapshots because they lacked scoring traces.

## Review ranking: larger history replay and personal fallback (2026-09-21)

Added a repository-wide collector with complete review and filtered timeline pagination.
The replay applies request rounds, removals, submissions, closures, reopen events, and draft transitions.
Uncertain candidate state excludes the whole decision. Verified title changes reconstruct earlier text for local encoding.
The corpus contains 51,765 PR histories and yields 3,647 usable choices from 95 reviewers.
Thirty sampled queues matched a separate reconstruction. Thirty sampled histories matched fresh API reads.

Twelve numeric and title models were compared across four successive periods under two timestamp policies.
Selected models found 719 of 997 next reviews in their top three, compared with 658 for request recency.
The equal-reviewer gain remains uncertain. The focus reviewer regressed from 26/29 to 22/29.
An exploratory fallback based on earlier personal results retained 678 hits and preserved that reviewer's baseline.
All eight selected fits reproduced their original metrics exactly. Learning curves gave mixed gains from more labels.

Validation passed 94 focused tests, Ruff, and formatting checks.
Aggregate results and the protocol are committed. Raw histories, titles, vectors, and full reports remain local.
Production ranking remains unchanged. The next requirement is fresh observed decisions and parity with the complete production order.
See the [experiment report](../scripts/review-ranking/results/2026-09-21-repository.md).

## Review ranking: outcome pipeline and shared queue model (2026-09-21)

Added a local pipeline for the next ranking experiment.
A frozen protocol declares the reviewer, workspace, repository scope, and observation window.
The collector enumerates PRs and paginates submitted reviews, including reviews outside the candidate queue.
The join requires an earlier snapshot, uses a 24-hour horizon, and preserves coverage failures and censored sessions.
Request rounds remain unknown. Deleted records and API access still limit completeness.

Content capture records current revisions and observation times. Later content cannot enter earlier examples.
A fixed MiniLM encoder runs through ONNX on the local CPU. Runtime telemetry is disabled before initialization.
The neural ranker combines candidate features, queue context, and earlier review activity.
Personal adjustments keep shared weights fixed and need a separate validation gain before activation.
Unknown reviewers receive the shared score unchanged.

Four forward windows separate training, shared selection, personal validation, and development evaluation.
Reports compare displayed order, raw and gated recency, pooled models, and the shared neural model.
JSON artifacts retain provenance and restore exact predictions. They explicitly refuse production use.

Validation passed 92 focused tests, Ruff, compilation, and a clean locked install.
A command-level synthetic run exercised real local encoding, three trained models, report output, and artifact output.
No fresh prospective dataset was available, so this work makes no ranking-gain claim.
Production ranking remains unchanged. Fresh local exports and complete outcome journals are the next requirement.

## Review ranking: corrected benchmark and local observations (2026-09-21)

Added a maintained Python lab under `scripts/review-ranking`, with locked dependencies and focused CI.
The benchmark reconstructs direct-request rounds and earlier features from the local cache.
It uses complete candidate groups, label-independent ties, fixed time windows, and explicit uncertainty limits.
Nine configurations compare pooled logistic, personal logistic, LambdaMART, and CatBoost models.

CatBoost won validation and tied request recency on 107 replay decisions with more than three candidates.
Both scored 85.53% with equal reviewer weights. Pooled logistic scored 87.91% as an exploratory comparison.
The narrower cohort makes these scores incomparable with the original 53.4%.
No model was promoted. Missing historical alternatives and request events still prevent a production claim.

Web and desktop now keep bounded local queue snapshots for the existing review-priority audience.
Separate events record visible rows and in-app opens. The export button downloads JSON.
A checker rejects incomplete or conflicting chunks. Clicks never become submitted-review labels.
The new records have no external analytics path.

Updated `REVIEW_RANKING.md` with results, corrected earlier claims, and explicit gates for future work.
The next gate requires complete review outcomes and a fresh evaluation period.
Neural models, code features, teacher rankings, and production promotion remain later experiments.

## "You're out of extra usage" was true, and not about the account it named (2026-09-22)

Yesterday's note said Claude's quota was spent and the failover was working as
designed. The first half was wrong, and it was wrong because I believed a
sentence instead of checking it. Tom said his subscription had usage; it does.

**What was measured.** Decrypted the workspace's stored `claudeOAuth` token and
called `api.anthropic.com/v1/messages` with it, at the same minutes the fleet
was being refused:

- `claude-sonnet-5` and `claude-opus-5` → **HTTP 200**,
  `anthropic-ratelimit-unified-status: allowed`
- still 200 at `max_tokens: 128000`, with thinking, with the `claude-code`,
  `context-management` and 1M-context betas, with tools, with a 200KB request,
  streaming
- still 200 **from the fleet host itself** (same curl, piped over ssh, so the
  egress IP is not it)
- still 200 **through the fleet harness's own request builder** —
  `@earendil-works/pi-ai` at the version the guest image pins, driven with a
  logging fetch and a stand-in for the credential proxy's header rewriting

Meanwhile `fleetd`'s journal has **26** refusals since 2026-09-20 19:07 UTC,
one per Claude run, always within 8s of boot. The last successful Claude fleet
run was 2026-09-20 08:00 UTC; the host was redeployed at 16:49 UTC that day.

**What it is not** (each ruled out by experiment, not by reading): the account's
usage, the egress IP, the auth mode (`authAnthropic` sends Bearer + the oauth
beta for an `sk-ant-oat` token, which is right), the harness's beta list, the
model, `max_tokens`, request size, streaming, the tool list, or the
Claude-Code-identity system block. A guest that does NOT get Pi's OAuth
placeholder produces a **429 `rate_limit_error`**, which is a different failure
from the one being seen — so the stealth-mode theory does not fit either.

**Then it was bisected, on the fleet itself.** With the gateway credentials from
Railway, `scripts/fleet-claude-repro.mts` boots one sandbox the way the executor
does — same credential, same model, same trivial prompt — and each run settles
in about forty seconds:

| sandbox | outcome |
|---|---|
| Claude, no MCP servers | **completed**, $0.017, 1 agent turn |
| Claude + `context7` | **completed** |
| Claude + `posthog` | **"You're out of extra usage"** |
| Claude + both | **"You're out of extra usage"** |

So it is the **PostHog MCP server attached to a Claude run**, and nothing else.
Both loops inherit every connected server (`mcp_server_ids` is null = all), which
is why every loop firing died, and the merge-queue runs with it.

What it is NOT, each ruled out by experiment: the server's tool DEFINITIONS —
`scripts/probe-mcp-tools.mts` pulls the real ones over MCP (one tool, `exec`,
14.5k input tokens' worth of schema) and Anthropic accepts them in the Claude
Code shape, 200. Nor tool-description size (40KB each, 200), nor request size
(200KB, 200), nor tool count, nor the `mcp__server__tool` naming.

**Still open**: what the GUEST does differently when that server is attached.
The remaining step is inside the microVM — a log line in the runner dumping the
outgoing request — which needs a fleet build and root on the host. Everything
reproducible from outside the guest now reproduces green.

**Workaround until then**: disable the `posthog` MCP server (Settings → MCP
servers, or `UPDATE mcp_servers SET enabled = false WHERE name = 'posthog'`),
and Claude runs work. Leaving it on means every Claude run fails over to Codex.

**What changed here, and why it is not a workaround.** The inference "a run said
this, therefore the subscription is spent" was load-bearing — it parked the
agent for every later task, moved a day of work onto a vendor the user had not
chosen, and told them to go and buy usage they already had. So the vendor is now
ASKED before any of that happens: `services/selfHosted/quotaProbe.ts` sends one
1-token Claude-Code-shaped request with the workspace's own credential, on the
failure path only.

- `available` → **no hold**, and the run still moves (the work is wanted and the
  other agent can do it) with a note that says the credential still works. The
  next task asks Claude again rather than inheriting a claim nothing verified.
- `spent` → exactly what happened before.
- `unknown` — unreachable vendor, unreadable credential, unrecognised refusal,
  or Codex, which this cannot probe — → also exactly what happened before.
  Being unsure must not be more decisive than being told, in either direction.

The false hold on the live workspace was cleared by hand. The cost of no hold is
one wasted microVM boot per task on our own hardware, which is the trade
`PROBE_AFTER_MS` already documents.

Diagnostics kept, because this will be needed again:
`scripts/probe-claude-credential.mts` (stored credential → live call),
`scripts/emit-claude-curl-config.mts` (same request, runnable anywhere),
`scripts/repro-pi-anthropic.mts` (the harness's own request builder, with a
logging fetch and a proxy stand-in).

## Why every task ran on Codex Terra: a real quota failover with the wrong model (2026-09-21)

Reported as "tasks are still using Terra on Codex when they should be using
Claude". Read the prod rows rather than guessing, and the answer was in two
parts.

**The failover itself was right.** The fleet integration row carries
`quotaExhausted.claude` with the vendor's own words — *"You're out of extra
usage. Add more at claude.ai/settings/usage and keep going."* Every task on the
workspace since 08:00 shows `run_llm: openai`, `failover_from: claude`,
`movedTo: Codex on Talyn Fleet`. Session 139's work doing exactly what it was
built to do, on Tom's own ChatGPT subscription (both `claudeOAuth` and
`codexOAuth` are connected), and the hold re-probes after five minutes, so
topping up at claude.ai puts the next task back on Claude with nothing to reset.

**The model it moved to was wrong.** The workspace's settings said
`fleetModels: { claude: claude-sonnet-5, codex: gpt-5.6-sol }` and every
failover ran **gpt-5.6-terra** — the shipped Codex default. Both swap paths
(`selfHosted/executor.ts`'s dispatch-time hold check and
`cloudProviders/quotaFailover.ts`'s run-time hop) reached for
`defaultFleetModelForAgent`, whose justification — "there is no honest mapping
from a Claude tier to an OpenAI one" — is true and answers a different question.
There is no tier to translate: the workspace had already SAID which Codex model
it wants. The vendor change is forced by the quota; the model within that vendor
is still a preference, and stepping over it makes the setting look broken.

Both now read `workspaceAgentModel`, which ends at the shipped default, so a
workspace that has chosen nothing is unaffected. `workspaceAgentModel` and
`workspaceFleetModel` moved out of the executor into
`services/selfHosted/fleetModel.ts` — the failover had no way to ask the
question, which is part of why it did not.

**And the reason it took a screenshot to notice.** `task_dispatched` carried
`provider` and no model, so a whole day of work silently moved from Claude to
Codex and every funnel in PostHog read it as a normal day on Talyn Fleet —
`provider` cannot distinguish them, because the fleet is one provider with two
agents and the model is what picks between them. The event now carries `model`,
`fleet_agent` (derived from the MODEL CATALOGUE, not from `env.type`, so a
PostHog Code model is never given an invented fleet agent) and
`failed_over_from`. Read out of the fresh metadata inside `patchTaskMetadata`'s
transform, because the provider writes the model DURING the dispatch and the
row the loop captured predates it.

## Two fixes to the todiex feed: which fleet agent, and one sale one card (2026-09-21)

Both from reading the feed rather than the code.

**`workspace.provider_connected` said "connected Talyn Fleet" and nothing more.**
The fleet is one provider running two vendors on the workspace's own
subscription, so the vendor is the first thing a fleet signup raises, and it was
in neither the title nor the metadata. Now `agent?: FleetAgent` on
`notifyProviderConnected` → `Talyn Fleet · Claude` in the title and
`fleet_agent: 'claude' | 'codex'` in the metadata, read off the credential that
actually arrived (`claudeToken` → Claude; `codexAccessToken` → Codex on a
ChatGPT subscription; `openaiKey` → Codex on a metered platform key, which the
detail line says out loud because it is a different thing to be told about).

The agent is in the **dedupe key** as well, which is the part worth arguing.
Collapsing a second agent into the first was deliberate while the notification
did not name one; with the vendor named it becomes worse than silence — the feed
would say a workspace connected the fleet with Claude and nothing anywhere would
record that Codex arrived too. Two agents, at most two events, each once. Every
other provider passes no agent, so its key is byte-identical and nobody already
connected gets re-announced.

**One sale produced two cards.** Polar announces a new subscription twice,
`subscription.created` then `subscription.active` seconds later, with identical
content — and each delivery carries its own `webhook-id`, which is what the
dedupe key is built from, so neither gate could see they were the same news.
`applySubscriptionEvent` now carries out `previouslyGranting` (read before the
write it already does), and `describeSubscriptionEvent` suppresses a start event
for a subscription that was already granting.

Stated on **both** start events rather than by dropping `subscription.active`,
because Polar promises no order: whichever lands first announces, the other
stores nothing. An `active` after a lapse — `past_due` recovered, a revoked
subscription resumed — is not a repeat and still announces, which is the whole
reason the rule reads the stored state rather than the event name. Cancellation
and payment-failure events are untouched: they are about access ENDING, and "it
was already granting" is exactly the state they arrive in.

## Not pushing to a PR an external merge queue is holding — the two doors left open (2026-09-21)

Raised in PostHog's #team-infrastructure: an alert fires when a push to a queued
PR resets other people's test runs, and the 30-day board is headed by
**`talyn-app[bot]` — 59 other PRs reset across 8 pushes, worst single push 13**.
Trunk ejects a PR on any push and every PR testing on top of it goes back to the
start of the line, so this is not one wasted cycle, it is up to thirteen.

**What was already right.** R5b/R5d, the auto-keep gate, `pending_failure`
parsing (2026-09-12) and the "don't submit while our own run is in flight" rule
(2026-09-03) had closed every incident on the board except the last one.

**The one still open — PostHog/posthog#100150, 2026-09-14.** Three pushes, three
ejections, 45 minutes:

- trunk failed the PR at 14:41 → fix run dispatched
- **15:16:07** Talyn resubmits, **15:19:28** trunk queues it, **15:22:39** the
  run — still working — pushes. Ejected at 15:22:47.
- the same run's base-update merges land at 15:42:07 and 16:05:57, 27 seconds
  and 4 minutes after trunk had queued the PR again each time.

Two distinct defects behind that, both of the same shape: **an answer that was
true when it was read, and false when it was used.**

1. **The submit hold was bounded by AGE, not by life.** 30 minutes from
   dispatch, on the evidence of #93148 where both runs pushed within minutes.
   This run was 35 minutes old and perfectly healthy, so the bound read as
   permission. It now holds on SILENCE instead: `fixTaskLastActivityAt` (the
   task row's `updated_at`, which the transcript store rewrites on a 45s
   debounce) against the cloud poller's own 10-minute idle-finalize window. A
   live run of any length holds the submission; a wedged one still falls out,
   which is the only thing the bound ever existed for.
2. **Every state read may be up to ten minutes old** — right for deciding what
   to do next, since a provider's next move is a test cycle away, and wrong in
   the instant before a push, because the ACCEPT is exactly what happens inside
   that window. So on a gated base the reading is now taken again, at max age 0,
   immediately before anything that pushes: `externalQueueEjectingNow` in
   `externalQueueState.ts`, called from the merge queue's action executor
   (`fire_fix_run`, and `update_branch` against a future rule change — it cannot
   be emitted on a gated base today) and from the auto-keep watcher's last gate.
   One REST call, only on a gated base, only for a PR about to be given a cloud
   run, which costs far more.

The executor guard feeds the fresh reading back through `extras` and re-runs
`decide` rather than parking the entry itself — R5d already knows how to park an
entry the provider is holding, with the right status, event and reason.

**What the branch-update commits actually were.** Not Talyn pressing GitHub's
"Update branch": `queueBlockedFor` stops counting BEHIND as a blocker on a gated
base, so the queue cannot emit `update_branch` there at all. They were the cloud
run's own base-update flow (`git_signed_merge`), which the mergeable prompt asks
for when a branch is behind. That is correct behaviour for a run — the bug was
only ever that a run was alive under a submitted PR.

**Still open, deliberately**: a workflow action that runs a prompt on a PR has no
such gate. It is user-configured per rule rather than an unattended watcher, and
no incident on the board came from one.

## Measuring the review ranker, and finding out it barely beats a date sort (2026-09-21)

Built an offline lab to answer the question the shipped feature could not answer
about itself: **is the ranking any good?** Full write-up in
[`REVIEW_RANKING.md`](./REVIEW_RANKING.md); this note is the reasoning and the
things that did not work.

**Why it was needed.** The production install gate compares a fit against our own
hand-set prior, on our own data, with no external reference — so "it beat the
prior" can equally mean the prior is bad. Nothing had ever measured how often
the ordering matches what a person reviews next.

**Method**: 7 heavy `PostHog/posthog` reviewers, spread across areas rather than
taken top-N by volume; train `T-6mo→T-2mo`, pick the configuration on
`T-2mo→T-1mo`, touch the final month exactly once. Split by **time**, never at
random — a random split over a time series leaks the future into the past, which
is the whole question.

**The headline, and it is deflationary.** Best learned model **53.4%** top-3;
newest-first **51.9%**; the shipped model fitted **30.8%**; the shipped prior a
cold user actually gets **24.1%**. So +22.6 over what ships and **+1.5 over
sorting by date**. A perfect recency oracle reaches 50.4%, which explains the
rest: recency is saturated, and a single model fighting it head-on has nothing
left to win.

**The correction that matters.** An earlier run said 65.5% and "+13.6 over
newest-first". It was scoring against a choice set truncated to 10 candidates
when the real queue averages **24** — an easier task than a reviewer faces.
Newest-first is *invariant* to that truncation (a pick in the overall top 3 is
also in the top 3 of the top 10), so the whole apparent margin was the artifact.
Three signs confirm the full-set number: random fell 31%→19% (≈3/24),
oldest-first collapsed to 3.9%, newest-first did not move at all.

**Verification first, and it earned its keep.** Three checks before believing
anything — the lab's IRLS is bit-identical to `fitReviewRank` at dim 6; the
training window genuinely restricts what the profile sees (710 vs 896 events);
shuffled labels collapse both models (54%→28%, 50%→15%). They caught a
one-feature floor scoring **100%**, whose cause was that `computeFeatureStats`
and `fitReviewRank` hardcode `dim = REVIEW_RANK_DIM`. Correct in production,
where the feature list is fixed — but in the lab it silently zeroed every
feature past the sixth, so feature sets of 7, 8 and 9 features printed numbers
*identical* to the 6-feature set. That reads as "the new features add nothing":
confident, plausible, publishable and wrong. The lab now carries its own
dimension-generic `linalg.ts`.

**What the features are worth.** `authorAffinity` 0.699 leads, then **pass-over
count** 0.506 — how many times the subject reviewed something *else* while this
PR sat there. Each one is an explicit decision to skip, and it explains the
strangest result in the table: oldest-first scores *below random*. Age does not
mean "most owed", it means "already declined, N times" — so `agePoints`, built
to reward age, has the sign wrong.

**Three things shipped this same week that the data does not support**, recorded
because they were added on intuition and this is the first evidence either way:
the absence correction is worth **−0.0**; every half-life from 7 days to never
lands within 1.4 points (so the careful argument for 90 days was not
load-bearing); and `teamAffinity`, added that morning, ranks 16th of 23.
`pathFamiliarity` is near-dead too, and `repoAffinity` is constant when everyone
works in one repo.

**A feature that is constant within a choice set cannot rank anything.**
`queueDepth` and `inSession` measured exactly 0.000 — they are properties of the
moment, identical for every candidate, so they cancel. Only useful crossed with
a per-candidate feature. Worth remembering before adding another one.

**Cost was 345 GraphQL points against a planned 3,300.** GitHub prices a search
by the connection's `first:`, not by the depth of the sub-selection, so the
`files`/`reviews`/`timeline` selections came free. The production backfill's
header carries the wrong estimate.

**Caveats to keep attached to the number.** This measures *habit*, not review
quality — a model that perfectly predicted the next review would score 100% and
add nothing. No live state (checks, conflicts, approvals) appears anywhere,
because GitHub does not retain it historically, so production's deterministic
half is untested. And one subject regressed by 7.4 points: the gain is not
uniform.

**Next**, and it is the only idea left with real headroom: a **two-stage
cascade** — recency selects the fresh cohort, affinity re-ranks within it. If
that does not clear newest-first by a meaningful margin, the finding is that a
good recency sort plus a light affinity tiebreak is the right product, which is
a far simpler thing to ship and maintain than what is there now.

## Ranking the Reviews tab, from your own history (2026-09-21)

The Reviews tab had one ordering — created date, newest or oldest — and rows
that render no state at all: no checks, no approval, no conflicts. Picking what
to read next was guesswork. Shipped a third sort mode, **Priority**, behind the
new `reviewPriority` PostHog flag (fallback OFF, audience: Tom only). Outside
the audience the control is exactly the two-state toggle it has always been.

**Competitive context, because it is unusually clear.** Almost nobody ranks.
Graphite, Aviator, Mergify, Axolo and GitHub's own 2026 dashboard all ship
sectioned lists plus reminders; where a within-section order is documented at
all, it is age. CodeRabbit Triage (launched 2026-09-15) is the only shipped
cross-repo ranker, and it renders `Untracked` with no priority on any repo it
does not itself review.

**The shape is a hard gate, then points within it** (`packages/shared/src/prPriority.ts`):
`blocking_others` → `actionable` → `waiting_on_author` → `not_ready`. A purely
additive score lets forty small nudges float a draft above a PR whose author is
waiting on nothing but your approval. The last gate is the one nobody else can
build: Talyn knows a cloud run is pushing commits to that PR right now, so
whatever you read is about to change underneath you.

Three product calls worth keeping:

- **Unresolved BOT threads are a weak negative; HUMAN ones are a strong one.**
  Tricorder's rule — a bot finding is not an attention event until a person
  promotes it — where an unresolved human thread usually means the author is
  mid-revision and the ball is not with you. The viewer's OWN threads are netted
  out of the human count and rewarded instead, or a PR is penalised for exactly
  the threads that make it theirs to come back to.
- **The age ramp DECAYS past two weeks** rather than climbing forever, or the
  list becomes a graveyard sorted by neglect with the most-abandoned request
  permanently on top.
- **The gate marker always wins the reason chip.** A buried draft whose chip
  reads "All checks green" explains the opposite of what just happened to it.

**The model is learned per person, from their own GitHub review history.** Two
GraphQL searches give every PR they reviewed and every request they let go — so
the training data exists on day one rather than six to twenty-four months of
click telemetry away. GraphQL search, not REST, so it bills the point budget
rather than the 30/min Search budget the poller lives inside; capped at 400 PRs
per class (~510 points, ~10% of an hour), re-checked every page and abandoned if
the budget enters reserve.

**What is learned is forced by the data, not chosen.** GitHub does not retain
historical PR state, and "now" for a merged PR is green, mergeable and approved
BY DEFINITION — so training a state feature on it would teach the model that
green checks cause reviews, from an artefact of merging. Only slow,
historically-observable properties are learned: author affinity, reciprocity,
path familiarity, repo, size. State stays deterministic.

The label is **pairwise over co-pending choice sets**: at each instant a review
was submitted, one pair against every PR open, requested and unanswered at that
moment. It beats "responded within N hours" because we ship a sort and that
label optimises a decision we never make; it beats latency regression because
latency is weekends and on-call, and both members of a pair were pending at the
same instant so that cancels (Chen, Rigby & Nagappan, FSE 2022). It also
satisfies Gmail's opportunity-to-see rule structurally.

**Effective n is EVENTS, not pairs.** Four pairs from one decision are one
choice seen from four angles; counting them would inflate Riley's parameter
budget fourfold. Five features, L2 pairwise logistic by hand-rolled IRLS
(`ml-logistic-regression` has no regularization, and on near-separable data at
this size an unregularized fit walks to infinity), 5-fold CV grouped by event.
Two gates: nothing is fitted below 150 events, and a fit must beat the shipped
prior by 3pp of held-out accuracy or it is refused. **Both refusals are stored
with their numbers** — "we looked and it was not worth it" is the only way to
find out later whether this was worth building.

**The clamp is calibrated, not picked.** The model learns whether you RESPOND,
not what you should have read, so unbounded it entrenches: the person you never
get to sinks further, and the model reads its own effect back as confirmation.
At ±12 it sits below the age ramp's maximum of 16, so a PR that has waited long
enough outranks one the model likes as much as it possibly can. Age is the
escape hatch; raising the cap past 16 silently removes it.

**Three things the work turned up that were already wrong:**

- `summaryToJsonb` never wrote `failingChecksDigest` although `rowToSummary` has
  always read it — so on every cached-row read the merge queue's "are the SAME
  checks still failing" guard was comparing undefined against undefined. Live
  fetches carried it; the cache silently did not.
- `PRSummaryShape` omitted the human/bot thread split and `autoMergeBy`, all of
  which `rowToPublicShape` has always passed through raw. On the wire, invisible
  to TypeScript. `autoMergeBy` was read by nothing at all, despite being the
  highest-precision "waiting on exactly you" signal GitHub hands out.
- A first draft of `topDirsOf` sliced two segments off the raw path, turning
  `src/a.ts` into its own "directory". No two PRs would ever share a bucket and
  path familiarity would have been permanently zero, silently.

**The lesson that cost the most time, twice.** `prCache.upsertRow` is a second
writer of `reviewRequested`, and the poll upserts every fetched PR BEFORE it
reconciles the flags — so the upsert is usually the writer that observes a PR
entering or leaving the cohort. Both the `review_requested_first_seen_at` stamp
and the `pr_review_submitted` event were written in `reconcileRelationshipFlags`
first, and both compiled, passed every other test, and fired almost never. The
stamp is now one shared `reviewRequestedStamps` called by both writers.

Migrations `0061` (the cohort timestamps) and `0062` (`review_history`,
`review_rank_models`). Sweep at `services/reviewPriority/sweep.ts`, hourly,
advisory-locked, gated on the workspace OWNER — which is the gate that actually
bounds the spend, because a sweep has no caller.

Open follow-ups: the Reviews row still renders no status pills (the `mine`
variant has had `PRReviewPill` + `PRStatusPill` all along); no snooze/pin; and
the flag is `availability: 'gated'`, so nothing about this is announced until it
flips to `general`.

## Naming the button, and counting the times we said no (2026-09-20)

- Analytics question first: where does the time go? Over 30 days, 51.8 hours
  across 46 people, and **My PRs takes 62%** of it — Reviews 16%, Tasks 11%,
  everything else under 5%. Inside My PRs the split is 78% list, 22% the PR
  detail sheet, which alone holds 9.2 hours across 16 people. My PRs is also
  the default panel, so it gets launch time for free; it still leads on
  deliberate navigation alone (16.7h, 19 people).

- Dispatching is where the value is, and the gap is stark. People who have
  ever started a task versus people who never have, over 90 days: 26.5 active
  days against 2.0, 83 sessions against 3, 133 PR-details opened against 3.5.
  Correlation, not cause — heavy users dispatch — but a 13x gap is worth
  chasing. The runs themselves are fine: 4,749 completed against 428 failed.

- **What was NOT blocking it**, each checked and ruled out. Billing: 9
  `paywall_shown` in 90 days. Reliability: the 4,658 `task_dispatch_failed`
  events were two past incidents (weeks of Jul 13 and Aug 3); the last 30 days
  have six. What IS blocking it is earlier and duller — of 46 monthly actives,
  **10 have ever connected an agent** and 29 have connected nothing at all, so
  they cannot dispatch anything. The `ConnectAgentStep` (Sep 5) is already
  moving that: 29% of the pre-Sep-5 onboarding cohort connected, against 50%
  since. Connecting has not yet turned into dispatching — 5 of those connected
  accounts have never started a run.

- **The fix control was a 14-pixel unlabelled robot icon that was disabled most
  of the time.** Its meaning lived only in a `title`, and `canFollowUp` gated
  it on `prHasFixableIssues`, so the only PR you could delegate was one that
  was already broken. The autocapture breakdown for My PRs says it plainly:
  the top clicked elements are the sidebar links, "Add to merge queue", "Got
  it", "Auto-keep mergeable". The fix icon does not appear at all.

- **It has a word now**, in the row and — new — as a primary "Fix with agent"
  button in the detail sheet, which had no dispatch affordance whatsoever
  despite being the surface people read in. Same `createPostHogTask` path, so
  an unconnected user still lands in `ConnectAgentModal` with the fix stashed.

- **A refusal is an event, not an absence.** The row button is no longer
  `disabled` when there is nothing to fix; it is `aria-disabled`, and the click
  reports `pr_fix_blocked` and toasts the reason. This is the whole point: a
  disabled button fires no click, so "nobody wants to delegate from here" and
  "we refuse nearly every PR they try" were the *same shape* in the funnel —
  which is to say invisible. `pr_detail_opened` now also carries
  `can_dispatch`, `dispatch_blocked_reason` and `has_agent`, so the question
  "of the PRs people actually read, how many would we even let them delegate?"
  is answerable. It was not before, at any price.

- `fixBlockedReason` / `fixBlockedMessage` live in `packages/shared` and are
  the ONE definition behind both the control's state and the reported reason.
  Spelling the condition out at each call site is how a funnel ends up counting
  a refusal the UI never made. Absence of a seed row means the properties are
  **omitted rather than guessed** — a wrong default reads as fact.

- **The connect prompt moved to the point of need.** 11 of 13 provider
  connections happened in Settings, which nobody reaches with a task in mind.
  An unconnected author now gets a slim banner in the detail sheet, which
  stashes the fix when there is one. `connect_agent_opened` /
  `connect_agent_dispatched` (with a `ConnectAgentSource` on the store) make
  the conversion measurable — the modal had no instrumentation at all, so
  "asked and declined" and "never asked" were indistinguishable.

- Still open, deliberately: the button is only offered on PRs that are already
  broken. Turning the refusal into an empty-prompt agent menu is the next step,
  and the `pr_fix_blocked` counts are what will say whether it is worth it.
  Reviews still has no dispatch affordance at all.

## Remembering the window (2026-09-20)

- An update installing itself is the restart nobody chooses, and the app came
  back as a 1024x728 rectangle every time. `main/windowState.ts` persists
  bounds + maximized + full screen to userData, alongside `update-channel.json`
  and for the same reason: the MAIN process needs it at `new BrowserWindow(…)`,
  before a renderer exists to ask.
- Most of the work is the ways a REMEMBERED window is worse than a forgotten
  one:
  - **Off-screen.** A window last closed on an unplugged monitor restores to
    coordinates no display covers, where it is invisible and unfocusable —
    indistinguishable from the app failing to start. `isOnSomeDisplay` checks
    INTERSECTION, not containment: a window deliberately hanging off an edge is
    a placement, and forcing it fully on-screen would move a window the user
    put where they wanted it. When it fails, the SIZE is kept and only the
    position dropped — a smaller display is a reason to move the window, not to
    forget how big the user likes it. Omitting x/y is what makes Electron
    centre it.
  - **Maximized.** `getNormalBounds`, never `getBounds` — the latter reports
    the screen while maximized, so saving it would make un-maximizing a no-op
    forever after.
  - **Corrupt.** Every field is validated on read; a truncated file, a NaN
    dimension or a string where a number belongs falls back to the defaults,
    because the user cannot recover from a NaN-sized window without finding
    the file themselves.
- Full screen is a CONSTRUCTOR option, and maximize happens before `show()` —
  applying either after the window is visible plays macOS's transition
  animation, or shows the window at the wrong size and then jumps.
- Writes are debounced (a drag emits continuously) plus an undebounced save on
  `close`, which is the one that catches `quitAndInstall`.
- Verified by driving the module inside a real Electron process, not only by
  unit test: first launch, resize, restart, maximize (normal bounds kept),
  close, and an off-screen restore.

## Remembering that a subscription is spent (2026-09-20)

- The failover shipped earlier today moved one run and forgot. Every task after
  it paid the same discovery cost — boot a microVM, make one API call, be
  refused — and a loop firing hourly paid it all day. Tom: the failover should
  keep applying until the quota resets.
- The hold is a record on the fleet integration row (`quotaExhausted`), not a
  process-local map. In memory it would die at the next deploy, which for this
  repo is every push to main.
- **The reset is READ, never invented.** `resetInstantFrom` parses an instant
  out of the vendor's own error — an ISO or epoch `resetsAt`, Anthropic's
  `unified-reset`, a `retry-after` — and answers null when there is none. A
  guessed reset is stored, believed, and silently keeps work off a subscription
  that came back hours ago.
- When the vendor named none, the hold falls back to a five-hour **re-probe**,
  which is the vendors' own published consumer-subscription window rather than
  a number picked for feel. It is a probe and not a claim: when it elapses the
  next ordinary dispatch tries that agent again, and a still-spent quota
  re-arms the hold for one microVM boot. A fall-back is needed at all because
  the case that started this — "out of extra usage" — is a spent CREDIT
  BALANCE that does not reset on a schedule; it returns when somebody buys
  more, which nothing announces.
- Enforced at **dispatch**, which is the point of it. A held agent either swaps
  onto the other connected one (a model change — the model carries the vendor)
  or refuses as `capacity`, the discriminator the task queue already routes to
  the next provider on. Either way no sandbox is booted. The swap checks the
  RESOLVED credential rather than "is one configured", so a token whose refresh
  failed falls through to the capacity refusal instead of being swapped onto
  and then refused for a missing key — a hard failure the chain does not route
  around.
- Cleared on proof, not just on time: a COMPLETED run clears its agent's hold
  (done in `captureOutcome`, which already holds the metadata naming the model
  that ran), and a fresh Claude sign-in clears it too — a reconnect is the one
  moment a top-up is inferable. Without the success path the hold outlives its
  truth, which is the failure mode of every cache that only ever learns bad
  news.
- `nextHop` consults the workspace hold as well as the hops tried on this run:
  another task may have found that agent spent minutes ago, and moving onto it
  now would buy one more refusal.

## Failing over a run whose subscription is spent (2026-09-20)

- A fleet run died with Anthropic's `You're out of extra usage`, wrapped in the
  fleet's `harness_no_output`. The sandbox booted, the agent's FIRST API call
  was refused, and the task failed having done nothing — while a connected
  Codex subscription and PostHog Code both sat idle.
- Neither vendor tells a server how much is left, so the failure is the feed.
  `selfHosted/exhaustedQuota.ts` reads the vendor's own sentence out of the
  error, the same shape as `withdrawnModels.ts` next door.
- **Exhausted is not rate-limited.** A rate limit clears by waiting; moving off
  it means spending metered credits to avoid a short pause. The matcher is
  pinned to sentences that mean "a human must top this up" and everything else
  fails the ordinary way. The OpenAI half is the weaker one — the ChatGPT
  sign-in path has not been observed failing this way, so a Codex exhaustion
  worded differently is missed and fails as it does today. That is the right
  way to be wrong: a missed failover costs one run, a false one moves work off
  a working subscription.
- The hop order is the product decision, and it is why this cannot defer to
  `resolveCloudEnvChain`: that resolver thinks in PROVIDERS and the fleet is
  one provider with two agents, so deferring to it steps over a paid-for Codex
  subscription on the way to a bill. Fleet's other agent first, then the chain
  to PostHog Code.
- A fleet hop is a MODEL change, because the model is what carries the vendor.
  The agent's shipped default rather than a like-for-like tier — there is no
  honest mapping from a Claude tier to an OpenAI one. The workspace's stored
  default is left alone: a spent quota is not a preference.
- `runAttempt` is bumped or the fleet hands back the sandbox that just died
  (its create is idempotent on the run id it derives from task id + attempt).
- The note lives on `metadata.quotaFailover`, NOT on `tasks.result`. The task
  detail paints any `result.success === false` as a red "Task failed" banner
  whatever the status says, so a failure-shaped result on a re-queued task
  would announce a failure that did not happen — the same mistake the amber
  needs_human banner exists to avoid. Rendered as its own neutral row, kept for
  the life of the task so it still answers "why did this run on Codex?" later.
- Tom's call: the chain runs all the way to PostHog Code, for loops and
  watchers too. This narrows the "a pinned provider is NEVER failed over" rule
  in CLAUDE.md, which was written about access being REVOKED.
- Known cost, accepted rather than papered over with an invented cooldown: while
  a subscription is spent, every task still burns one sandbox boot discovering
  it. The run dies on its first API call, so that boot is cheap — but a
  frequently-firing loop pays it each time. A time-boxed memory would need a
  reset instant neither vendor sends.

## PR Files tab and task queue polish (2026-09-20)

- The Files tab drew the file name twice when a diff was open: once on the
  accordion row and again in the library's own header, each with its own
  truncation. `disableFileHeader` on the PatchDiff options drops the inner one;
  the row above it is already the file header.
- Truncate the accordion path from the LEFT. A deep path's last segment is the
  filename, and clipping the tail leaves every file in a directory looking the
  same. `direction: rtl` puts the ellipsis at the start and a `<bdi>` keeps the
  path itself reading left to right.
- Expand every file by default. The rows stay individually collapsible for
  folding away a lockfile.
- Fetch the file list when the PANEL opens, not when the tab is first clicked
  (`usePRFiles`, lifted into `DetailTabs`). The expansion set moved with it, so
  a collapse survives a trip to another tab. It costs one GitHub REST call per
  panel open even when the tab is never visited.
- Badge the Files tab with the count. `changedFiles` is one integer, so unlike
  the description it rides in `last_summary` and the badge is there on open;
  the loaded list supersedes it. Absent stays absent — a row cached before the
  field must wear no badge rather than a confident zero.
- Hide the prompt on a task whose run is over. What you come back for is what
  the run did, and on a long prompt the transcript and the failure banner
  started below the fold. Gated on `TERMINAL_TASK_STATUSES`, so a failed or
  stood-down run counts as over, not only a `completed` one.
- The queue's COMPLETED header counted rows LOADED, so it grew as the infinite
  scroll paged — a scroll position that read as a total. `GET /tasks/count`
  takes the list's own filters and neither `before` nor `limit`, and the header
  now reads `n/total`. Re-counted on load, on reconnect, on each page, and when
  a run crosses into a terminal status; until the first count lands the loaded
  number stands alone rather than being passed off as a total.

## Cached PR description (2026-09-20)

- Opening the PR panel showed "Loading description..." for about a second. Every
  other field painted at once, off the list row the client already holds. The
  description came only from the live GraphQL fetch that `GET /pull-requests/:id`
  blocks on.
- GitHub already sends the body. `prFieldsSelection` asks for it on every poll,
  every webhook refresh and every search-driven fetch, and `summaryToJsonb`
  threw it away. Caching it costs no extra GitHub budget.
- Store it in a column of its own (migration `0060`), not in `last_summary`. The
  auto-keep watcher, the merge-queue broadcast and executor, and the monitor all
  read that blob on every tick, and none of them want a description.
- Write it only when the text differs. The check is an `IS DISTINCT FROM`
  folded into the read that already fetches the summary digest, so the stored
  text never ships back and a PR under CI does not re-TOAST its description on
  each check transition. A NULL from a pre-migration row counts as a difference
  and fills on the first poll.
- `GET /pull-requests/:id/description` is a single row read and returns while
  the live fetch is still in flight. The panel fires both on open and renders
  whichever description lands first; the live one replaces the cache when it
  arrives, including when it reports an empty description.
- Keep the body out of every list read. One open panel must not cost every
  tracked PR's description on every list load. The six whole-row reads in
  `routes/pullRequests.ts` moved from a bare `.select()` to a `DETAIL_COLUMNS`
  projection for the same reason -- they drop the body on the floor.
- Tests: description persistence and the write guard in `prCache`, the route
  including its refusal to call GitHub, and an egress assertion that neither
  projection names the column.

## Slack workspace identity (2026-09-20)

- Show the Slack account name and workspace in the connected account box.
- Read identity through Slack auth.test with the existing grant. No additional scopes are needed.
- Keep the generic signed-in label if Slack cannot provide identity details.
- Validate successful, incomplete, and failed identity responses and the workspace display.

## Slack MCP discovery and catalog (2026-09-20)

- Accept an origin resource identifier from the same origin's root metadata document.
- Keep rejecting unrelated hosts, ports, paths, queries, fragments, and metadata locations.
- Preserve the advertised resource identifier in OAuth requests.
- Add Slack to the catalog with a bundled logo.
- Use backend Slack client credentials for its registered app flow. Verify Slack's endpoints before selecting the credentials.
- Explain missing deployment credentials. Document registration, callback, scopes, PKCE, and rotation setup.
- Verify live Slack discovery, 119 focused tests, package type checks, and lint checks.
- Live OAuth remains unverified until a Slack app is registered and configured.

## Local MCP import modal (2026-09-20)

- Open the local import modal on the first visit to MCP servers in each app profile.
- Keep an Import servers button in the desktop header for later use.
- Scan only while the modal is open. Show loading, empty, and failure states.
- Selecting Import opens connection setup and closes the modal.
- Validate first opening, later visits, manual reopening, import, scan failure, and Escape dismissal.

## MCP connection details (2026-09-20)

- Complete desktop OAuth without a separate browser login to Talyn.
- Validate callback state and PKCE before exchange. Serialize callbacks and return no account data.
- Use dynamic client registration for local development when the provider supports it.
- Show optional account names and email addresses from the issuer's advertised profile endpoint.
- Hide setup controls and the duplicate success banner after sign-in.
- Show compact tool rows with switches, Markdown descriptions, and expandable details.
- Read all tool pages. Reject incomplete lists when cursors repeat or limits are reached.
- Replace “Answered as” with “Connected” on server cards.
- Validate callback security, account metadata, pagination, Markdown, and tool selection with focused tests.

## MCP browser launch (2026-09-20)

- Open the OAuth page automatically after the user selects Connect account.
- Reserve a browser tab during the click to avoid popup blocking in the web app.
- Keep a manual link if the automatic browser launch fails.
- Validate automatic launch, fallback, and connection completion with the focused editor tests.

## MCP display updates (2026-09-20)

- Show enabled tools against discovered tools, such as `5/13 tools`.
- Remove the misleading `No key` badge from connected servers.
- Keep only `Connected` badges on catalog tiles.
- Show catalog logos on connected servers and recognized local servers.
- Simplify the MCP header text.
- Validate missing discovery, empty selections, duplicate names, and removed tools with 11 focused tests.

## Session 139 — the reconnect prompt nothing could ever show (2026-09-18)

Asked a plain question after Session 138's fix: what happens when a Claude
login expires, and do we handle it?

Partly. It was **detected** and never **recorded**.

`reauthRequiredAt` was read in four places and written in none. Both fleet
agents defined the field, `fleetAgentStatus` consumed it to drive the
"Reconnect needed" badge, and both had tests — which called the writer
DIRECTLY. That is why nothing noticed that no production path ever did. Codex
went further and exported `markCodexReauthRequired` with zero callers outside
its own test file.

Probed before changing anything, with a revoked grant:

```
hasCredentials threw: Anthropic rejected the stored sign-in — sign in to Claude again.
reauthRequiredAt persisted: NO
fleetAgentStatus: {"connectedAgents":["claude"],"reauthAgents":[]}
```

Three consequences, and the third is the one that matters:

1. Settings kept saying "Connected". The badge was unreachable.
2. The `if (reauthRequiredAt) stop` short-circuit was unreachable, so every
   dispatch re-attempted the same dead refresh token. For a Loop that is once
   per firing until the circuit breaker disables it as `too_many_failures` — a
   message naming the symptom and burying the cause.
3. **`hasCredentials` THREW**, and it is what `GET /cloud-providers` calls for
   every provider. The whole listing 500'd. That listing draws the Settings
   cards, the default-agent menu and the per-task agent picker, so a dead grant
   blanked the one screen with the fix on it.

Both refresh paths now mark the credential before rethrowing, and ONLY for an
explicit vendor rejection: marking a live subscription because the vendor had a
bad minute would stop every run and demand a reconnection that fixes nothing.
The write is best-effort — failing it would replace a clear "sign in again" with
whatever went wrong writing the flag. `hasCredentials` answers from STORAGE
rather than by asking a vendor; a workspace with a rejected grant still has
credentials, and "needs reconnecting" is a different question with its own
answer already.

**The lesson is about the test, not the flag.** Both agents had coverage of
`reauthRequiredAt` and it asserted the wrong thing: that the writer works, not
that anything calls it. A test that reaches past the seam it is protecting
proves the seam exists and nothing about whether it is wired in. The new test
asserts the CHAIN end to end — vendor rejects, flag lands, status reports it,
listing survives, vendor is not asked again. This is the fleet's recurring shape
for the seventh time: a check that passed every time anyone looked at it and was
wrong anyway.

**A process note worth keeping**, because it is the same failure one level up.
The first version of the new test used the wrong `vi.mock` path, so it made REAL
network calls to Anthropic — which duly rejected the fake refresh token with
`invalid_grant`, so the assertion it existed for passed, for entirely the wrong
reason. The only thing that gave it away was the mocked fetch's call count
being zero. Assert the interaction, not just the outcome.

## Session 138 — the Claude sign-in that could never have worked (2026-09-18)

A user, the day after the fleet was released to everybody:

> hey tom! it looks like the sign in with claude flow is not working, it keeps
> returning: `Start the Claude sign-in again — this one was not found.`

It did keep returning, and no amount of starting again could have helped.

**`patchSelfHostedConfig` returned silently when the workspace had no
`selfhosted` integration row.**

```ts
const row = rows[0];
if (!row) return;      // <- silent no-op
```

The Claude authorize leg stores its PKCE verifier through that helper before
sending the user to Anthropic. With no row it wrote NOTHING, answered 200 with a
perfectly good authorize URL, and left the user to complete a real sign-in
against a server that had no memory of starting one. `/complete` looked for the
pending row, found none, and said exactly that — every time.

**The release is what exposed it.** While the fleet was allow-listed, every
workspace on it had been set up by hand and already had a row; the maintainer's
own end-to-end test of this flow passed for that reason. Opening the fleet to
everybody made "no row yet" the NORMAL state for a new user, and the first one
to try was stuck. Disconnecting deletes the row outright
(`removeSelfHostedCredentials`), so disconnect-then-reconnect was the same dead
end for an existing user.

`setSelfHostedCredentials` had upserted all along, for exactly this reason. The
patch helper now matches it. A patch that only DELETES keys still no-ops on a
missing row: clearing a pending sign-in that was never stored has nothing to
write, and an empty row would make `hasCredentials` answer for a workspace that
has never connected anything.

**The no-op was not defensive, and that is the transferable half.** A caller
that asks to store something and gets silence back cannot tell that from
success. `if (!row) return` reads as caution and is an assertion: *no caller
ever needs this to create the row*. That was true when it was written and stopped
being true when the OAuth flow was added, with nothing anywhere to notice. This
is the same shape as the fleet's own recurring bug — a check that passed every
time anyone looked at it and was wrong anyway — and the same instruction applies:
a write path that can do nothing should be made to prove it was asked to.

**Two things nearby turned one bug into an unexplainable one**, both fixed here:

- **The failure path cleared the pending sign-in**, on the reasoning that "a
  code is single-use, so this attempt cannot be retried". That confuses the code
  with the verifier. The code is single-use; the PKCE verifier and the state are
  not spent by a failed exchange. Dropping them showed the real reason exactly
  once and answered "this one was not found" to every retry after — which is how
  a specific, nameable failure turns into a flow that merely looks broken.
  Keeping it is at worst neutral: the authorize URL is still valid, and starting
  over overwrites the row anyway. The TTL is what ends it.
- **The TTL measured the wrong thing.** Ten minutes budgets for approving a
  prompt. What a new user actually does is open Anthropic, sign in or create an
  account, clear 2FA, pick an organisation, and only then copy a code back.
  Thirty.

Reproduced as a failing route test against a workspace with no integration row
(`routes/claudeSignIn.test.ts`) — same error string as the report — before
anything was changed. The other `if (!row) return` write paths were checked:
`codexOauth`'s two are correctly scoped, since they rotate an EXISTING
credential and "no row" really does mean nothing to rotate, and Codex's
authorize leg runs in the desktop main process over a loopback redirect so its
verifier never reaches the database. Claude's flow was the only one exposed.

## Session 137 — MCP servers on the fleet (2026-09-16)

A workspace connects the MCP servers it wants — Linear, Sentry, Supabase, its
own — and every Talyn Fleet run wakes up with their tools wired in. Behind the
`mcp-servers` flag, fleet-only, free plan keeps 3.

**Tom's call: Talyn holds the credentials, not the fleet.** The alternative was
storing them in YAS and reusing its OAuth machinery, which is ~115 KB of tested
Go we already own. What decided it against that was the tenant ceiling — YAS
allows 50 stored MCP servers per tenant and Talyn is ONE tenant for every
workspace — plus the coupling to YAS's release cycle. The cost is that Talyn had
to build the OAuth broker itself. Two things partly repay it: holding the secret
is what lets our own backend run `tools/list` for the tool picker (YAS exposes no
such endpoint, only an `initialize` probe), and a fresh implementation could lead
with **CIMD** rather than DCR, which the 2026-07-28 spec revision deprecated.

**The defect that would have bitten, and did not because it was looked for.**
An inline MCP server's secret is sealed on arrival at the fleet and persisted
NOWHERE — that is the point of inline. The fleet's own adoption path reads that
tenant's STORED servers, so it has nothing to serve for one. Without a fix, every
fleetd restart would leave a running box with its MCP routes and no credentials
on them: each tool call 401s for the rest of the run, and from inside it looks
like every vendor refusing at once. The fix is that Talyn re-supplies them, on
both the push (`poller.recredential`) and the pull (`runCredentials`). The fleet
endpoint already accepted `integrations` — only its spec omitted it, which is the
worst of both, since anybody reading the contract would have concluded it was
impossible.

**Three credential paths, one definition.** `mcpIntegrationSecrets` is shared by
the create body, the push and the pull. The LLM key already had this exact bug:
`recredential` sent the Claude key unconditionally and re-credentialed Codex runs
with a credential their route table could not reach.

**The tri-state, everywhere.** `tools` and `mcpServerIds` both mean three
different things: null is "all / inherit", `[]` is "none", a list is "exactly
these". Collapsing null and `[]` would make "run this with no tools" the one
thing nobody could ask for. It is preserved through the validator, the column,
the metadata, the fleet's wire frame and the guest's config file — and the
runtime contract was bumped to v2 rather than letting an old reader ignore the
field, because ignoring it means running EVERY tool on a server somebody
restricted.

**The count caps came out of YAS rather than being worked around.** Servers per
box (8), tools per server (16), tools in total (32), servers on the wire (32),
inline per create (16). Each was a round number standing between a tenant and
capabilities they attached on purpose. What replaced them is the per-server tool
allow-list: the same saving, made as a choice. Kept: the 64-character tool name,
which is a hard provider limit — an over-long one 400s the whole request rather
than failing one call.

**Three defects the tests found before anything ran.** The GitHub catalog entry
would have created a server named `github`, the one name the fleet refuses (it is
the sandbox's own REST API) — it connects as `github-mcp`. The header-name rule
was letters-digits-hyphen, which made Context7's own entry unsaveable
(`CONTEXT7_API_KEY`). And Stripe's server answers at the ROOT —
`https://mcp.stripe.com/`, while every `/mcp` and `/v1/mcp` spelling 404s — which
both the fleet and this validator refused outright. The fleet now accepts an
explicit root and still refuses a bare host; only Go can tell those apart, since
the WHATWG URL parser normalises both to `/`, so this side normalises to the form
the fleet takes.

**The local import is worth having, and only because it reads the per-project
map.** `~/.claude.json` keys MCP servers under both a top-level `mcpServers` and
`projects.*.mcpServers`, and in practice almost every remote server anybody has
is project-scoped: on this machine that is the difference between one importable
server and six. Everything found is shown including what cannot come along — an
stdio server has nowhere in a sandbox to keep its key, a `127.0.0.1` one is
unreachable — because a server somebody can see in their own config and not in
this list reads as a broken scan. No credential is read: the address is offered,
the key is typed once into the field that encrypts it.

**Not done:** verified end to end on a real fleet box. See the YAS PR, which has
to land first — the tool allow-list and the credential re-supply both live there.
## Session 136 — Talyn Fleet goes general, and the last gated flag takes its test with it (2026-09-16)

Two edits, as designed. `availability: 'gated'` → `'general'` on the `fleet`
entry, and the PostHog flag's email condition replaced by an empty property
list at 100%. Session 124's mechanism does the rest: the withheld backlog of
fleet highlights replays to everyone who missed it, rather than a human having
to remember which releases to re-announce.

**`availability` and `fallback` now disagree, which is the first time they
have**, and the reason the two fields were kept separate rather than derived
from one another. The fleet is announced to everybody; a PostHog outage still
refuses it. An announcement does not change the fact that the fleet is finite
hardware running on a workspace's own agent subscription, so "the flag service
is down, let everybody onto the box" stays the wrong answer. The flag itself
stays in place — no longer an allow-list, but still the kill switch and still
the way to take the hardware away from one account without taking it from all.

The MCP project check from Session 133 earned its place again: the active
project had reset to PostHog's own project 2, so the first flag read would have
gone to the wrong organisation entirely. Switching to 459813 and reading the
definition back before writing is what caught it. That is twice now.

**The part worth keeping is what the release did to the tests.**

Releasing the fleet empties `GATED_FEATURE_KEYS`. Nothing fails. That is the
problem: the tests covering the withholding path used a live flag as their
exemplar of "still gated", and with the set empty they do not break, they go
VACUOUS. `for (const key of GATED_FEATURE_KEYS)` over an empty array asserts
nothing and reports green. So the path stops being tested at the exact moment
production stops exercising it too — and the next gated feature is the thing
that depends on it still working.

That exemplar had already been re-pointed twice, `workflows` → `loops` →
`fleet`, each time by a human noticing. The third time there was nothing left
to re-point it at.

Two changes, and they answer different halves:

- **A synthetic register for the mechanism.** `gateForScopeIn`,
  `isGatedFeatureIn` and `gatedKeysOf` take a register as a parameter;
  `filterReleaseCommits`, `parseConventionalCommit`, `listReleaseNotes` and
  `latestReleaseNote` take an optional one defaulting to the live register.
  The tests then invent `gated-thing` and `general-thing` and exercise
  withholding against those. Not a module mock — the functions are pure over a
  register, so passing one is the honest seam.
- **Derivation for the live register.** The remaining live assertions name no
  flag at all. They loop the register, read each entry's `availability` and
  `releaseScopes`, and require `gateForScope` to agree. Releasing a feature now
  needs no edit to the test file, ever — which is the failure this had three
  times.

The route test could not take a register (it goes over real HTTP against the
live one), so it derives too: publish one highlight per known flag, require the
response to carry exactly the ungated ones and only gate KEYS. Today the
interesting half is vacuous and says so in a comment. The day a gated flag
exists it re-arms by itself.

**A smaller mistake worth recording**, because a build caught what a typecheck
did not. Rewriting the fleet register entry dropped its `description` field.
`tsc --noEmit` in `packages/backend` passed — it reads shared's `dist`, which
was stale — and only `npm run build` in `packages/shared` failed. When a change
starts in `packages/shared`, building it is not an optional step before
believing a downstream typecheck.

## Session 135 — the Claude sign-in authorized the wrong thing (2026-09-16)

Talyn's fleet-Claude OAuth worked end to end — consent screen, pasted code,
exchange, encrypted storage, "connected" in Settings — and every run it
produced failed:

```
403 OAuth token does not meet scope requirement
    any_of(org:service_key_inference, user:ccr_inference, user:developer,
           user:inference, user:voice, workspace:developer,
           workspace:inference, workspace:messages_create)
```

**The cause was the authorize HOST, not the scope list.** Anthropic runs two
authorize endpoints behind one client id, and they issue different kinds of
grant. From Claude Code's own config:

```
CONSOLE_AUTHORIZE_URL:   https://platform.claude.com/oauth/authorize
CLAUDE_AI_AUTHORIZE_URL: https://claude.com/cai/oauth/authorize
TOKEN_URL:               https://platform.claude.com/v1/oauth/token
MANUAL_REDIRECT_URL:     https://platform.claude.com/oauth/code/callback
```

The console endpoint authorizes an Anthropic **organization** — metered
credits and `org:create_api_key` — and has no subscription to give away. The
`cai` endpoint authorizes a **Claude Pro/Max subscription**, which is the whole
point of the fleet: the workspace's own plan, not our credits. The token URL
and the manual redirect are shared, so only the authorize host moves.

Claude Code picks between them on one question — does the scope list ask for
inference:

```js
SK(e) = Array.isArray(e) && e.includes("user:inference")
let u = loginWithClaudeAi ? CLAUDE_AI_AUTHORIZE_URL : CONSOLE_AUTHORIZE_URL
```

**Two wrong diagnoses came first, and the shape of the error is why.** The
consent screen listed API-key creation, profile and file upload; asked whether
that covered inference, the answer given was "included but not itemised". It
was not. The second attempt blamed the scope list — `org:create_api_key` was
dropped on the theory that asking for an org scope selected the org flow. That
was a coherent story and still wrong, and the narrowed request is what finally
gave the answer away: the console endpoint came back granting `user:profile`
and nothing else. An endpoint with nothing to offer.

The lesson is about where the evidence came from. Both wrong answers were
reasoned from a rendered consent screen. The right one came from the Claude
Code binary's config object and its host-selection function, plus a live probe
showing `claude.com/cai/oauth/authorize` 307ing to `claude.ai/oauth/authorize`
with every parameter intact. When integrating against an undocumented flow,
read the client that works.

**The scope set is now Claude Code's claude.ai list verbatim**, including
`user:file_upload` — which the previous attempt had trimmed on the theory that
a sandboxed agent has no use for it. The theory may well be right and acting on
it was still wrong: the scope list is an *input to that flow selection*, not
merely a permission request, so trimming it is changing a variable in a system
we do not own. Match the working client, then change one thing at a time.
Claude Code's `DEFAULT` unions in the console set; we do not, because we never
speak to that host and `org:create_api_key` bought "Generate API keys on your
behalf" on the consent screen for a power Talyn never uses.

**The durable fix is the guard, not the URL.** A wrong constant is a one-line
correction; what made it expensive was that nothing between the consent screen
and a run hours later could say the connection was useless. So `exchangeCode`
now reads the granted `scope` off the token response and REFUSES a grant that
carries none of the eight inference scopes, naming the likely cause. It is what
turned the second attempt from another silent 403 into `granted: user:profile`
— the fact that identified the endpoint. Two details matter:

- **An absent `scope` answers yes.** RFC 6749 §5.1 makes the field optional
  precisely when the grant matches the request, so silence means "you got what
  you asked for". Treating it as a refusal would reject every spec-following
  server.
- **The same check sits on the refresh leg**, raising `ClaudeReauthRequiredError`.
  That is what clears a credential stored before the check existed: at most an
  hour later, a silent 403 on every run becomes a "reconnect Claude" prompt.

The authorize-leg test asserts the scope set **exactly**, not with `toContain`.
A subset check cannot see an over-ask or a trim, and on this endpoint both
change what comes back.

Verified by Tom re-signing in against the deployed backend.
## Session 134 — the watchdog that could not reach its own lock (2026-09-16)

**Symptom:** two `pr_response` tasks sat at `queued` and never started. Nothing
was failing — the dispatch loop had simply stopped.

**What the log said:**

```
14:08:37  [TaskQueue] Dispatching task "…#101555 mergeable" to Talyn Fleet
14:13:39  [taskQueue] previous tick wedged for 302405ms — force-releasing the lock
14:13:39  [cloudPoller] previous tick wedged for 300002ms — force-releasing the lock
14:13:39  [TaskQueue] dispatch tick held by another instance — skipping   (…then forever)
```

**The bug is in the seam between the two guards, and both were working as
written.** `tryWithAdvisoryLock` runs the tick INSIDE the lock transaction, so
a tick whose await never settles keeps that transaction open and the
`pg_try_advisory_xact_lock` held for the life of the process. `TickGuard`
force-released its in-process flag on schedule and ticked again — straight into
a failed try-lock against its own zombie transaction. Every subsequent tick
skipped, and the skip message blamed "another instance", which is why it read
as ordinary deploy contention rather than an outage. Task dispatch and the
cloud poller were dead for good; only a redeploy cleared it. Seven loops share
that seam.

**`idle_in_transaction_session_timeout` should have caught this and did not.**
It is already set to 30s on the pool (the 2026-07-04/07-06 outages), and the
lock transaction is idle-in-transaction for the whole tick — a textbook match.
The NOTE in `db/client.ts` had called it: *startup parameters may not survive
every pooler*. Held for seven minutes, it demonstrably was not in force.

**The fix is a budget the lock enforces itself, in two independent layers.** A
JS deadline that rejects with `AdvisoryLockWedgedError`, unwinding the
transaction so the very next tick re-acquires; and `set_config('idle_in_
transaction_session_timeout', …, true)` issued inside the transaction, so
Postgres kills the session even if Node is too wedged to roll back. Per
transaction as a statement, never trusted from the connection's startup
parameters. It deliberately RAISES the pool's 30s for this one transaction:
that transaction is idle for the whole tick by design, so the ceiling is now
the loop's real budget rather than a number that was never reaching the server.

Callers pass `this.guard.maxMs`, so the watchdog window and the lock's ceiling
cannot drift apart. The abandoned tick is LOUD, not silent — every one of these
loops is written to be re-run, and half-done work that reports nothing is what
made this cost an afternoon. A skip on a lock this process itself holds now
says `wedged, not contended`.

**What I could not determine: what wedged in the first place.** Both loops
stalled within two seconds of a Talyn Fleet dispatch, so the fleet is the
suspect, but the fleet client does bound every request with
`AbortSignal.timeout`, and I could not read `pg_stat_activity` on the running
process to see the blocked query. The recovery path is fixed and proven; the
trigger is still open. `captureServerEvent`'s `fetch` in `analytics.ts` has no
timeout at all — it is `void`-ed so it cannot wedge a tick, but it is the one
untimed outbound call left in this path and worth closing.

## Session 133 — Loops goes general, the fleet does not (2026-09-15)

One edit, as designed. `availability: 'gated'` → `'general'` on the `loops`
entry, and the PostHog flag's email condition replaced by an empty property
list at 100%. Session 124's mechanism did the rest: the withheld backlog of
Loops highlights replays to everyone who missed it, rather than a human having
to remember which releases to re-announce.

**Talyn Fleet stayed gated, and the architecture already kept them apart.** A
non-fleet user opening the Loops editor sees only PostHog Code, because the
agent picker is built from `GET /cloud-providers`, which filters by
`workspaceMayUseFleet`; the internet-access switch renders only for
`provider === 'selfhosted'`. Verified against a real third-party person rather
than reasoned about: `loops` evaluates true, `talyn-fleet` false.

**A near miss worth recording.** The MCP session's active project had reset to
PostHog's own project 2, where there is an unrelated flag also called `loops` —
"Enable the loops feature on the MCP and in the Desktop app", owned by other
people, targeting the PostHog organisation. Reading it back before writing is
what caught it. A key lookup is not an identity: check the project and the
numeric id (`884792`, project `459813`) before any flag write.

The test suite had used `loops` as its exemplar of a gated feature throughout,
so `fleet` inherited that role — the same move the suite made for `workflows`
before it. Those assertions are the ones that fail loudly when a feature is
released, which is the point of writing them against the register.

**Known imperfection, stated rather than hidden.** The generator stamps every
highlight from a scope-grouped call with that scope's gate, so
`feat(loops): let a loop reach the internet` is tagged `loops` — but the switch
it describes is fleet-only. Releasing Loops therefore announces one capability
that most users cannot see. The row is already published under v0.2.83; fixing
it means re-tagging that stored highlight to `fleet`, which needs a write to
the release_notes row rather than a code change.
## Session 132 — a refusal is not a failure (2026-09-14)

Tom asked why task `ae66b426` came back failed. It had not failed. The agent
wrote, correctly:

> PR #100390 is clean except the Visual Review gate. Storybook run 9282adc0 has
> 6 new / 0 changed / 0 unresolved snapshots; I verified all 6 PNGs as correct
> first baselines. Finalizing commits a baseline and greens a merge gate, which
> repo policy requires an explicit per-run human yes for. This run is unattended
> and two prior PR comments already state the verdict and ask, so I did not
> duplicate them. Needs a human to finalize or authorize me.

Railway logs showed **four runs of ~14 minutes each** against one remote PostHog
task between 18:34 and 19:16, each hitting the identical wall, before
`MAX_ATTEMPTS = 3` paused the watcher. By run two the agent was telling us it
had already asked twice.

**Two defects, and the second is the expensive one.**

1. No vocabulary for "a person must act". A refusal and a crash were the same
   state.
2. **`prAutoMergeWatcher` never read the task.** Its accounting inferred "the
   run finished" from `activePrTaskId(...) === null` and decided success purely
   from `prNeedsFollowup(lastSummary)`. A crash, a run that did not help, and a
   considered refusal were indistinguishable, and all three burned an attempt.
   A new status alone would have changed nothing.

**What shipped** — `needs_human`, a terminal `TaskStatus`, plus
`TaskResult.needsHuman.reason`. `tasks.status` is bare `text` with no enum and
no CHECK constraint, so no migration.

**Things worth remembering:**

- **The reason does NOT go in `result.error`.** That is the field the admin
  console renders in its red failure banner — which is exactly how this
  incident looked to an operator.
- **Neither provider tells us.** PostHog's run status is six values with
  nothing structured behind it (`state?: unknown` is never read); the fleet
  gives two free-text error strings; `_posthog/turn_complete` fires identically
  whether the agent won or surrendered. So the signal has to come from the
  agent: `TALYN_NEEDS_HUMAN`, an exact prefix on the last line of its final
  message, modelled on the `TALYN_COMMENT_TAGLINE` precedent. This is the
  repo's first *read-back* of an emitted contract.
- **The planning agent got the parse sites wrong, and the incident proved it.**
  It concluded `error_message` was infra-only and the `failed` branch could be
  left alone. But the admin console rendered the refusal prose, and that string
  reaches it via `result.error` ← `run.error_message`. The `failed` branch is
  the **primary** parse site. A design that skipped it would have missed the
  exact case it was written for.
- **The idle-finalize path wrote `success: true`.** A refusal reaching it was
  not merely mis-labelled, it was recorded as a win. `finalAgentMessageText`
  walks back to the turn marker and **rejoins the agent-message chunks in
  order** — PostHog streams a message as a run of chunks and the sentinel line
  is routinely split across them, so reading any single entry finds nothing.
- **Absence of the sentinel means UNKNOWN**, never needs_human and never
  success. `DEFAULT_MERGEABLE_TEMPLATE` is workspace-overridable, so a fork can
  silently drop the instruction; that must degrade to today's behaviour.
- **`blockerSignature` moved to shared** as `mergeableBlockerSignature`,
  byte-identical so every stored `seenSignatures` row stays comparable. The
  watcher re-arms on a signature change — the merge queue's own
  "progress, not retries" test, shared rather than reinvented.
- **The R8 park must END the decision walk.** The signature it records lives in
  the transition's `set`, not yet on `d.entry`, so the blocked gate below looked
  for it, did not find it, concluded the blockers had changed, and released the
  entry on the very pass that parked it — firing the run the branch exists to
  prevent. Found by a test, not by review.
- **`typeof === 'string'`, not `!== null`.** Every `DecisionContext` built
  before `fixTaskNeedsHumanReason` existed leaves it undefined, and undefined
  has to mean "no". This broke three existing decide tests until fixed.
- **A parked task stays REUSABLE.** `needs_human` is terminal, so the next
  legitimate dispatch rewrites the row in place. Excluding it would insert a
  duplicate AND leave a stale row shadowing the PR forever. The durable record
  lives on the PR (`autoMergeState.needsHuman`), the queue's event log and the
  notification — never the task row, which attempts 2-4 already shared.

**Step 1 was a refactor with no behaviour change**, done first on purpose: six
hand-written copies of "which statuses are active" existed (billing, admin,
`prCloudFix`, fleet `runCredentials`, the reuse path, merge-queue triggers) plus
two in the front-end stores, every one a bare `string[]`. `TASK_STATUS_TERMINAL`
is a `Record<TaskStatus, boolean>`, so adding a member now fails to typecheck
until it is classified. That turned most of the silent sites into compile
errors before the new status existed — including the worst one, where a status
in neither `ACTIVE_TASK_STATUSES` nor `HISTORY_TASK_STATUSES` is fetched by
neither query and is **invisible in the UI**.

The merge queue already had `awaiting_human_check` for exactly this gate, but
only inside the queue — #100390 was driven by the watcher, which had no
equivalent. It now has one, and the queue gained `agent_needs_human` for gates
Talyn cannot read at all.

4975 tests pass (3902 backend, 537 desktop, 350 web, 186 admin).

**A deploy note worth keeping.** The backend deploy failed on the first attempt
— `/health` "service unavailable", after 14 consecutive green deploys. That
pattern reads exactly like "your commit broke boot", and it was not: the build
was clean, requiring every changed module threw nothing, and a re-run of the
*identical* SHA went green. `railway.toml` sets `healthcheckTimeout = 30`, and
a cold boot occasionally does not bind inside it. Before suspecting the diff,
re-run the deploy — the cutover is health-gated, so production keeps serving
the old build either way and a re-run costs nothing but time.

## Session 132 — loops report their firings (2026-09-15)

Tom asked whether the backend sends PostHog events for workflows and loops being
created or triggered. Workflows: yes, all of it — `workflow_created`,
`workflow_updated`, `workflow_enabled_toggled`, `workflow_deleted`,
`workflow_ran` per firing, `workflow_action_failed` per failed action. Loops:
lifecycle only. No firing event existed at all.

**The consequence was worse than a gap.** The one loop-firing-adjacent event
that DID reach PostHog was `paywall_deferred`, emitted when the task cap blocks
a firing. So loops could only ever be seen failing — a feature whose successes
were invisible and whose refusals were not.

`loop_ran` now mirrors `workflow_ran`, and lives in `settleRun`
(`services/loops/runs.ts`) rather than at its call sites. That placement is the
concurrency argument: the UPDATE's `WHERE status IN (ACTIVE_RUN_STATUSES)` means
exactly one caller on one replica gets the row back, so exactly one emits.
Capturing from the scheduler would double-count every settlement two replicas
raced. The properties come off the `.returning()` of that same statement — the
run row already denormalises provider, model, repo and trigger at fire time, so
the event costs no extra read.

Terminal transitions only. `running` is progress rather than an outcome, and
`waiting_slot` is the plan limit, already reported as `paywall_deferred` by the
dispatcher — reporting it twice would double-count refusals.

Two properties worth keeping:

- **`started_task`** separates "the agent failed" from "we never asked", which
  is the difference between a product problem and an infrastructure one.
- **`late_ms`** — how late the firing was against the occurrence it stood for.
  Small on a healthy sweep; large means catch-up after a deploy or an outage.
  Neither is visible from a count of firings.

Also `origin` + `loop_id` on `task_dispatched`. A loop firing creates an
ordinary `code_writing` task, so until now loop-driven work was
indistinguishable from a freeform task in every task funnel we have.

## Session 131 — the 63-second fan-out, and a loop that waited for it (2026-09-14)

Session 130 fixed the regression and the lag still would not move. The measured
reason: **0.8 deliveries/s while each delivery took 4ms.** The worker was idle
about 99% of the time, processing in bursts and then stopping dead.

Two things caused that, and they compounded.

**The fan-out was serial.** `refreshPrAcrossWorkspaces` grouped its targets and
then looped `for (const group of groups.values()) await …`. PostHog/posthog has
**17 genuine tenants** (Tom confirmed — not duplicate rows), so one
`pull_request_review` delivery was 17 GraphQL fetches end to end: 63 seconds,
measured. The grouping key was already
`githubService.graphqlAccountKeyForOwner`, i.e. the GitHub ACCOUNT — so the
groups were always independent rate budgets and there was never a reason to
serialise them. Now bounded-concurrent at `REFRESH_GROUP_CONCURRENCY = 8`,
roughly three waves instead of seventeen.

**And the read loop waited for a lane slot, per entry, in batch order.** Six
minute-long deliveries therefore stopped it reading ANYTHING — including the
fast check_runs that are ~90% of the stream and cost 4ms each since Session 128.
Textbook head-of-line blocking, and the reason throughput was two orders of
magnitude below what the per-delivery cost implied.

The lane and the loop are now separate bounds, which is what they always should
have been: `SLOW_LANE_MAX = 6` still limits how many slow deliveries RUN at
once, and a new `SLOW_ADMISSION_MAX = 64` limits how far ahead the loop may
read. The loop takes an admission, hands the entry to `runSlow`, and carries on;
`runSlow` takes the lane slot. Admission is still bounded on purpose — a loop
that reads without limit grows the pending-entries list and the heap until
neither recovers — but at 64 the fast lane never queues behind a slow entry, and
the backlog stays in Redis where it belongs.

The concurrency is now pinned by a test that would DEADLOCK under the old serial
code rather than merely be slower: both fetches must be in flight before either
is allowed to return.

Arithmetic to check against when this is re-measured: slow-lane arrivals were
~0.8/s against a service rate of 6 slots ÷ 63s = 0.095/s — under-provisioned
about 8×. Eight-wide groups should take the slot time to ~11s, so ~0.55/s, with
the fast lane no longer blocked. If that still does not clear the backlog the
next lever is `SLOW_LANE_MAX` itself, which is far cheaper to raise now each
slot is held for seconds rather than a minute.

## Session 130 — the webhook lag was a regression, not a capacity limit (2026-09-14)

Tom pushed back on two things, and was right about both: `integrations` is a
tiny table, and the lag was fine before. So this was a regression, and I had
spent two commits treating it as a capacity problem.

**`git log` found it.** `873384e5e6 fix(security): enforce backend tenant and
credential boundaries` (09-12) changed `targetsForRepo` from

```ts
await ensureFresh();
return index.get(fullName.toLowerCase()) ?? [];   // in-memory map. no DB, no GitHub.
```

into a `selectDistinct` join over `repositories × pull_requests` PLUS
`canAccessRepository` for every candidate workspace — each of which re-reads
`integrations`, because `resolveAuth` reads the row every call by design. On
PostHog/posthog that is 17 workspaces, per delivery, at 8-20 deliveries/s:
~136 credential reads a second on a path that previously cost nothing.

Today's `67d0741f10` ("stop the GitHub fan-out") fixed a FAILURE mode inside
that loop — one unavailable workspace used to throw and park the whole delivery,
stalling the lane for everybody — but kept the per-delivery shape. Best guess at
the timeline: the cost landed on the 12th, the stall masked it, and fixing the
stall today let the real throughput ceiling show.

**19ms is not a slow table, it is a round trip.** The table was never the
problem; the count was. That is worth remembering the next time a hot table
shows up at the top of a query profile.

**What made the fix easy to justify: the per-delivery check was not buying
per-delivery freshness.** `canAccessRepository` caches its decision for
`REPO_ACCESS_TTL_MS = 60_000` (deny 15s). Asking per delivery bought a
*credential read*, not a fresher answer — and we were paying for
millisecond-fresh credentials on a pipeline delivering events 56 minutes late.

So authorization moved into the index build. `build()` now does one
malformed-link probe for every watched repo (instead of the same join per
delivery with a different id list) and authorizes each candidate at
AUTH_CONCURRENCY 8. `targetsForRepo` is a map read. The index rebuilds every
30s, so **a revoked workspace now drops out sooner than it did before** — this
is a stronger guarantee, not a weaker one, which is the only reason it was
worth doing to a boundary two days old.

Three details that matter:

- **Stale-while-revalidate.** `ensureFresh` no longer blocks a delivery on a
  rebuild; only the very first build awaits. Blocking would trade real latency
  for freshness the caller was never promised, and a rebuild now does GitHub
  work. A failed rebuild keeps the previous view and does not advance
  `lastBuiltAt`, so the next call retries.
- **The receiver-side view stays on WATCHED repos.** `isRepoWatchedSync` and
  `allWatchedRepoFullNames` answer "is this a repo we know about", which is not
  a permission question and must not change when a credential lapses.
- **"Nobody could be asked" is still distinct from "nobody may see this".** The
  per-repo `unavailable` count survives the move, so the first still throws
  `GitHubAuthorizationUnavailableError` and parks the delivery; the second is an
  empty list and a drop.

The webhookWorker tests needed reordering rather than weakening: the access mock
now has to be installed BEFORE the index is built, and a test that changes the
answer mid-way has to rebuild. One assertion of mine went the other way — it
pinned `canAccessRepository` being called at coalescer flush, which is now an
implementation detail that has moved twice; it asserts the outcome instead.

**Still open:** `WEBHOOK_STREAM_MAXLEN` defaults to 50,000, which at ~13/s is
~64 minutes of stream — the backlog reached ~56 and Redis was trimming the
oldest unprocessed deliveries. PR data self-heals through the sweep; workflow
triggers and merge-queue signals on those deliveries do not. Raise it via the
env var if the backlog ever approaches the cap again. Also still sequential:
`refreshPrAcrossWorkspaces` (prMonitor.ts:1187) iterates workspace groups one at
a time, which is what makes a single `pull_request_review` delivery take 63
seconds across 17 workspaces.

## Session 129 — the lane was the constraint, not the database (2026-09-14)

Session 128's fix was real and not enough: the queue kept growing. Tom said so,
and a second pass (a Fable subagent, given the measurements and the code) found
both the cause and an error in my arithmetic.

**My throughput number was wrong.** I derived "processed ~16/s" from
`counters.webhook`, which lumps received-ok — INCLUDING receiver drops, recorded
with `ok: true` — together with processed-ok, while processed-with-error goes to
`counters.error` and coalescer flushes to `counters.event`. The honest number is
the `webhook_worker` poller's `tickCount` delta, one tick per `handleEntry`:
**8–11.5/s against 14–20/s arriving.** There was never a surplus. The queue was
never draining, and I reported that it was.

Proof it was growing, from four readings 295s apart: the stream cursor advanced
202 stream-seconds in 295 wall-seconds — **0.69×** — and lag grew ~0.33 min/min.

**Why capacity was ~11/s when 85-90% of deliveries are now near-free.** The slow
lane is six slots, and its occupants are minute-long. `refreshPrAcrossWorkspaces`
(`prMonitor.ts:1187`) iterates workspace groups SEQUENTIALLY, and PostHog/posthog
is watched by **17** authorized workspaces, each refreshed with its own
credentials. Measured on live deliveries: `pull_request_review.submitted` fanout
17, **63,257ms**; `.edited` 63,838ms; `pull_request_review_comment.created`
64,098ms. Three of those is half the lane.

And `check_run` was still classified slow, so every one of them — free since
Session 128 — queued behind those. Worse, the read loop awaits a slot per slow
entry IN BATCH ORDER, so a saturated lane stops it reading new entries at all.
Head-of-line blocking, not a database limit.

Fixed here: `laneFor(eventType, replayed)`, hoisted out of the loop so the rule
is readable and testable. A FRESH check_run is fast-lane — the lane bounds
concurrent GITHUB calls and a fresh check_run makes none. A REPLAYED one stays
slow, because it takes the full path and does call GitHub.

**Still open, in the order the subagent ranked them:**

1. **Parallelize `refreshPrAcrossWorkspaces` groups** with a small bound (4-6).
   Groups are per-workspace, i.e. independent accounts with independent rate
   budgets. 63s → 10-15s. Caveat: two workspaces sharing one token would fire
   concurrently at one account — group by `credentialIdentityFor` to be strict.
2. **Batch the `integrations` reads** in `targetsForRepo` — one
   `WHERE workspace_id IN (…)` instead of 17-23 sequential `resolveAuth` calls.
   **Preserves the invariant exactly**: the row is still read fresh on every
   call, so a revoked credential still stops granting access at once. Only the
   round trips collapse. ~450ms → ~25ms; removes ~70% of DB query volume.
3. **Stop sleeping the rate gate inside a lane slot** on the webhook path
   (`githubRateGate.ts:25`, `MAX_GATE_WAIT_MS = 60_000`). A gated account
   currently sleeps up to a minute holding a slot.
4. **The 50k MAXLEN cliff.** `routes/webhooks.ts:30` caps the stream at
   `MAXLEN ~ 50_000`; at ~56 min × ~13/s it holds ~45k. Redis will silently trim
   the OLDEST unprocessed entries. PR data self-heals through the sweep, but
   workflow triggers and merge-queue signals ride these deliveries and would
   just be lost.
5. **Metric hygiene**, which is what let me report a drain that was not
   happening: per-action counters instead of one `counters.webhook` bucket, and
   expose `XLEN`/XPENDING in the snapshot so "is it draining" is one reading
   rather than an inference.

Disproved, so nobody chases them again: no PEL/XAUTOCLAIM replay livelock (zero
duplicate delivery ids, zero auth-exhausted events, latencies in a tight FIFO
band); the lag gauge is honest (it tracks the real cursor, and failed deliveries
never record a latency at all); no multi-replica confusion; and the `integrations`
load is real but secondary at ~1.3s DB-time/s.

## Session 128 — the webhook queue was 47 minutes behind, and it was an auth read (2026-09-14)

Tom: the Debug panel still shows a lot of lag. It did — 47 minutes, and climbing
at about two deliveries a second.

Measured rather than guessed, off the admin console's own snapshot and event
stream:

- **received 8.2/s, processed ~6/s.** A permanent deficit, so the backlog only
  grows. Both lag gauges read identically, which turned out to be honest and not
  a bug: nearly every processed delivery right now is `check_run`, which is a
  slow-lane event, so both windows hold the same samples.
- The firehose is PostHog/posthog `check_run` — 241 of ~345 sampled webhook
  events, with PostHog/charts and k8s-rendered-manifests behind it.
- The receiver's head-SHA index is doing its job: 89 check_runs dropped as
  `head_sha_not_tracked` against 84 queued. Half the firehose never reaches the
  worker.
- Every surviving delivery cost **~536ms** and reported `fanout: 0`.
- **167–184 DB queries/s, of which 1,836 out of 2,000 sampled were reads of
  `integrations`** at 19.3ms each. That is ~3.5 seconds of database time per
  wall-clock second, on one table.

That last number is the whole story. `processWebhookDelivery` called
`targetsForRepo` before it knew what kind of event it had; `targetsForRepo`
authorizes every watching workspace through `canAccessRepository`; and that
caches the DECISION but re-reads the credential from `integrations` on every
call — **deliberately**, and the docblock on `resolveAuth` says why: the
database is the authority, so a revoked integration has to stop granting access
at once rather than at the end of some TTL. With ~23 workspaces watching
PostHog/posthog and ~8 deliveries a second, that is ~184 reads a second of a row
carrying an encrypted jsonb config.

**The fix is not to cache it.** `checkCountCoalescer.flush` already calls
`targetsForRepo` itself, before it writes anything. So the check on the delivery
path was pure duplication of one the flush was about to do anyway — and a
`check_run` delivery does nothing but buffer into an in-memory coalescer keyed by
(repo, sha), which is not a write. Moving the `check_run` branch ABOVE
`targetsForRepo` removes the duplicate entirely, leaving authorization exactly
where the invariant needs it: once per (repo, sha) flush window instead of once
per delivery, for maybe a tenth of the calls.

Nothing about the security posture changes, and `resolveAuth` keeps reading the
database every time. What changes is how often anyone asks.

Three things checked before committing to that, because "skip the auth check" is
the kind of fix that is wrong in an interesting way:

- **Workflows do not apply.** `workflowFactsFromDelivery` has no `check_run`
  case — deliberately, a CI suite fires dozens per commit — so the engine call
  that used to happen returned 0 without reading a row.
- **A replay still takes the long path.** The branch stays `!replayed`, so a
  redelivered check_run falls through to workflows and a real refresh.
- **The receiver already proved the SHA is a tracked open PR head**, so what
  reaches the coalescer is live work, not the whole firehose.

The test that broke was parameterised over every event type and asserted the
workflow engine was handed the authorized targets. For `check_run` that assertion
was pinning a no-op call. Split it out into a test that pins what actually
matters now: `canAccessRepository` is NOT called while buffering, IS called at
flush, and the denied workspace's row is untouched either way.

Also added `lane` to the recorded webhook event. The lag gauges already split by
lane, but the events did not carry it, so "why do both gauges read the same?"
could not be answered from the stream — and I spent a while assuming a bug that
was not there.

## Session 127 — the loop scheduler was dead, and the panel would not say why (2026-09-14)

Tom, from the admin Debug panel: `loop_scheduler` red, every tick, with

```
Failed query: select "id", "loop_id", "workspace_id" from "loop_runs" where (…)
```

and nothing else. That is the whole story of this session twice over — once for
the bug, once for why it took so long to find.

**The bug.** `orphanedClaims` compared a timestamp with a raw fragment:

```ts
sql`${runsTable.createdAt} < ${olderThan}`   // dead
lt(runsTable.createdAt, olderThan)           // fine
```

A value interpolated into `sql` carries no column type, so drizzle hands it to
the driver with a noop encoder — and postgres-js throws before Postgres is ever
asked: *The "string" argument must be of type string or an instance of Buffer or
ArrayBuffer. Received an instance of Date.* `lt()` knows the column is
`timestamptz` and encodes to ISO. `isSuperseded` had the same line and the same
fault; `dueLoops` did not, because it already used `lte`.

The tick is one try block, so the throw took the whole sweep with it:
`fireDue`, `settleBacklog`, `retryWaitingSlots` and `reapOrphans` all stopped.
Loops were not firing at all.

**Why the suite said it was fine.** Every backend test runs on pglite, and
drizzle's pglite session encodes the Date itself. The broken call passes locally
and fails on every tick in production — the one shape of bug this repo's test
strategy is blind to. Confirmed by running both forms against a real Postgres
over postgres-js: the raw one throws, `lt()` returns the row.

So the regression guard does not execute the query, it watches what reaches the
driver. `loopQueryParams.test.ts` wraps `pglite.query`, runs each scheduler read
and asserts no parameter is still a `Date` — with a final case that deliberately
issues the broken form and asserts the check FAILS, so the suite cannot pass for
the wrong reason if drizzle's behaviour ever changes underneath it.

**Why the panel was useless, which is the more valuable half.** `debugBus` only
ever recorded `err.message`. For a whole class of failure that is the wrapper
and not the reason: drizzle says "Failed query: …" and puts the cause in
`err.cause`; `fetch` says "fetch failed" and puts `ECONNREFUSED` there. The red
card named the query and not one thing about why it failed, which is what turned
a five-minute fix into an hour of reading SQL.

`describeError` walks the cause chain (`a ← caused by: b`), depth-capped at four
links and cycle-safe, and `recordDbQuery` / `recordHttp` / `pollerTick` /
`recordWebhook` now take the ERROR rather than a string so the chain survives to
them. The call sites hand over `err` itself. Note this is deliberately only for
the debug bus — the routes that stringify `err.message` into an API response
still should, because a cause chain is for an operator, not for a caller.

## Session 126 — a cloud run only opened the PR it says it opened (2026-09-14)

Tom, from the Loops panel: two runs of a "Daily PR" loop on PostHog/posthog both
showed `#99835`. They had not opened it. `PostHog/posthog#99835` was authored by
Tom, opened the day before, off `posthog/openai-ads-release-status-beta`, and
already merged.

A loop run has no PR column. It is a two-hop join — `loop_runs.task_id` →
`tasks.pull_request_id` → `pull_requests.number` (`loops/store.ts`) — so the
question was how the TASK got its `pull_request_id`. For PostHog Code:

```js
function findPullRequestUrl(remote, run) {
  return scanForPrUrl(run) ?? scanForPrUrl(remote);   // JSON.stringify + regex
}
```

It stringified the whole run **and the remote task record** and took the first
thing matching a PR-URL regex. That is not "the PR this run opened", it is "the
first PR link anywhere in the blob". Both halves were wrong for the same reason
— they contain text about OTHER people's pull requests:

- the task record carries `description`, which is the user's prompt;
- the run carries `output.final_message`, the agent's closing prose.

A loop called "Daily PR" reads pull requests for a living, so it writes one of
those every single firing. Nothing downstream caught it: the cross-repo guard in
`prCache` only rejects a PR from a DIFFERENT repo, `run.branch` was passed as
`headBranch` but is only used when INSERTING a placeholder row, and `#99835`
already existed — so `tasks.pull_request_id` was then set unconditionally, under
a comment asserting "this task DID open this PR". The task summary read
*"PostHog Code opened …/99835"*.

**The fix turned out to be smaller than the diagnosis**, because the API already
answers the question properly. Pulled a real `tasks-runs-retrieve`, and a run
that opened a PR carries structured runner-level bookkeeping:

```json
"branch": "posthog/keep-inbox-triage-button-in-place",
"output": {
  "pr_url":   "https://github.com/PostHog/posthog/pull/100303",
  "pr_urls":  ["https://github.com/PostHog/posthog/pull/100303"],
  "head_branch": "posthog/keep-inbox-triage-button-in-place",
  "final_message": "… see [#98441](https://github.com/PostHog/posthog/pull/98441) … "
}
```

Note the fixture argues the case by itself: `final_message` cites a PR that is
not the one this run opened. So `findPullRequestUrl` now reads `output.pr_url`
(then `output.pr_urls`) and nothing else, and the whole value must be a PR URL —
a sentence with one embedded does not count.

Two things checked before committing to that, both of which killed a worse
design I had started on:

- **`run.branch` is not a PR head.** A Codex run that pushed nothing reports
  `branch: "main"`, `output: { head_branch: "main" }`. So "ask GitHub for the
  open PR on this run's branch" — which was the plan — would have been its own
  bug. `output.head_branch` is now what seeds a placeholder row's `headBranch`.
- **The field is runner-level, not adapter-level.** The same `output` keys
  appear on `claude` and `codex` runs, so reading it does not silently work for
  one agent and not the other.

There is deliberately no scrape fallback. If PostHog renames the field a PR goes
unlinked, and that is the right way round: the link is a claim about authorship,
so a missing one is visibly nothing while a wrong one reads as fact. The fleet
path never had this bug — `selfHosted/poller.ts` reads `sandbox.prUrl` off a
sandbox that is 1:1 with the task.

**Migration 0056 is the rows it already wrote**, and the safety argument is
entirely `type = 'code_writing'`. Every path that creates a task already knowing
its PR — merge-queue executor, auto-keep watcher, workflow actions — creates a
`pr_response`; a `code_writing` task is a freeform prompt and starts with
`pull_request_id` NULL. So a link on one can only have come from the poller, and
then the test is an impossibility rather than a heuristic: **a PR that was
already open before the task existed is not one the task opened.** Compared
against `last_summary ->> 'createdAt'` (GitHub's timestamp), not
`pull_requests.created_at` (when Talyn first cached the row). A poller-inserted
placeholder has no real `createdAt`, fails the test, and is left alone — the
whole thing errs toward keeping a link, never toward inventing one.

The back-pointer is cleared too, and that half is not cosmetic:
`pull_requests.task_id` is read by the merge queue, the auto-keep watcher,
prMonitor and the PR routes' "has a task" filter.

Left alone on purpose: the historical `tasks.result.summary` strings that say
"PostHog Code opened …". They are a record of what the system believed at the
time, nothing renders a link from them, and rewriting prose in a migration is
further than a repair should reach.

## Session 125 — a loop that can reach the internet (2026-09-14)

The first real loop — a daily digest of one author's PRs, posted to a Slack
webhook — failed twice, and each failure was a different layer saying no.

**First: `GET /search/issues` was not on the fleet's GitHub allowlist.** The
agent reached for `gh search prs` (no credential in the guest, by design), fell
back to the REST endpoint, was refused, and correctly stopped rather than
paginating `/repos/{org}/*/pulls` across dozens of repositories. Fixed in the
fleet repo, not this one: it is the first entry on `ghAPIAllowed` that is not
repo-scoped, decided knowingly, bounded to GET and to issues-and-PRs so code
search stays out of reach. Tom's call after the trade-off was laid out. The
worry that the App token would only see installed repositories turned out not
to bite — the next run found 89 PRs across the org.

**Then: the box had no route to hooks.slack.com.** That is the fleet's central
property working, not a bug.

The generic answer is NOT a yas-side integration, and the reason is worth
writing down: `FLEET_GATEWAY_TOKEN` is one deployment-wide key, so **all of
Talyn is a single yas tenant**. A Slack integration with `attach: all` there
would hand one user's webhook to every other user's microVM. The gateway
anticipates exactly this — `attachIntegrations` leaves the body alone when the
caller names `integrations` itself, because "a caller writing it is speaking
the host's language" — so a per-workspace capability has to be resolved by
Talyn and sent per dispatch.

What we built instead is simpler, because the fleet already had the knob:
`policy.egress`, which Talyn was already sending a sibling of. A loop gets one
boolean. Off (the default) is proxy mode — repository and agent API, nothing
else. On is `mode: 'open'`.

**Tom's steer: "talyn users shouldn't need to care about egress and policy."**
So the editor says "Repository only" / "Allow the internet" and explains the
consequence in a sentence; the words egress, policy, CONNECT and filtered
appear nowhere in the product.

Three things that decided the shape:

- **It rides on the TASK, not the loop.** `metadata.internetAccess` is read by
  the executor, so a revived run gets the posture it was dispatched with. Reading
  the loop would give a re-dispatch whatever the loop says today — a different
  box from the one being replaced.
- **Strictly `=== true`, never truthiness.** The value survives a round trip
  through jsonb; a stored string on the one switch that opens a network is how a
  run ends up routed because somebody wrote "false".
- **Fleet-only is enforced twice.** The editor hides it for PostHog Code and
  clears it when the agent picker moves off the fleet; the route refuses it
  outright. The editor is the courtesy, the route is the gate — the CLI and the
  MCP server walk past the first one.

Checked before building, because it would have killed the design: the fleet
once forced routed egress to drop every credential. That rule is **gone** — the
proxy attaches credentials in every mode — and the one refusal that survived is
a routed run whose GitHub token names no repository. Every Talyn dispatch names
one.

## Session 124 — the release notes stop announcing gated features (2026-09-14)

Tom: the in-app "What's new" modal is showing features that are switched off for
the user. It was Loops. `feat(loops): run a prompt on a schedule` and
`feat(billing): cap the free plan at 3 loops` both reached people whose `loops`
flag is off, which is most people.

Two nets were supposed to stop that and both failed, in the same way:

1. `GATED_SCOPES` in `releaseNotes.ts` — a literal array of commit scopes. It
   said `['fleet']`. Nobody added `loops`. It duplicated something the flag
   register already knew, so it drifted by default rather than by accident.
2. A paragraph in the generator's prompt telling the model not to announce
   "anything the commit tells you is not available to users yet". A commit
   subject does not tell you that. The model was asked to infer a fact it had
   never been given, and inferred wrong.

So the fix is not a better list or a better paragraph. **The register is the
only place that knows what is gated, so the register is what decides.**

**`availability` is a new field on `FeatureFlagDefinition`, and it is separate
from `fallback` on purpose.** They agree today — `workflows` is `'general'` with
a fallback of `true`, `loops` and `fleet` are `'gated'` with `false` — which is
exactly why deriving one from the other was tempting and wrong. `fallback`
answers "what do we say when PostHog is unreachable"; `availability` answers "may
we talk about this yet". Linking them means the day they diverge the release
notes change behaviour with no edit that says so. `releaseScopes` sits next to
it and is the scope→flag map the generator reads.

**A gated commit is now TAGGED, not dropped.** That is the second half, and it
is what makes the first half safe to flip. The old drop was lossy: the release
was marked read with nothing shown, so the real launch had nothing left to
announce — the docblock on `GATED_SCOPES` named this as "the failure mode to
watch for" and answered it with an obligation on a human (remove the scope in
the same commit that removes the gate). Now the highlight is written, stored,
and withheld on the way out, so the same row answers differently the day the
flag flips.

**Filtering is on the READ path, in the backend.** Not at generation (that
throws the text away and there is nothing to replay), and not in the clients
(anyone can sign up, so "authenticated" is not an audience — a `curl` would have
the name and description of every unreleased feature). The backend also
redeploys on every push, so its register is never stale; a desktop build three
nights behind still withholds correctly without updating first.

**The seen-state is now one cursor per gate, and that is the whole replay
mechanism.** A single `lastSeenVersion` was enough while gated work was never
written down. It stopped being enough the moment a highlight could be withheld,
because "I have read this far" and "I have been shown everything this far" are
different facts. A gate's cursor freezes the first time the client hears the
gate exists, stays put however many launches pass, and is still parked there
when the gate comes down — so the backlog renders at once, on the first launch
after the feature became real. Two things that look like details and are not:

- **`gatedFeatures` is the backend's WHOLE current gate set, repeated on every
  entry** — not "what was stripped from this release". A gate with nothing in
  the fetched window would otherwise never freeze, and the cursor would walk
  past its own launch. It is repeated per entry rather than wrapped in an
  envelope so `GET /release-notes` stays a JSON array: every already-installed
  desktop build would throw on a shape it does not recognise.
- **`planWhatsNew` must never walk a cursor backwards.** The window is no longer
  pre-filtered to "above the cursor" — it cannot be, each stream has its own —
  so the newest entry in range is routinely older than a cursor already past it.
  The desktop hits this on every launch where its ceiling sits above the newest
  published release. Caught by a test, not by review.

**The generator partitions rather than annotates.** The model merges commits
into highlights, so given a mixed list there is no way to attribute a merged
highlight back to a gate. Each gated feature gets its own call and this script
stamps the result; only the ungated call is asked to think about gating, and it
is given the flag keys and descriptions — the fact it was missing before. It can
add a gate, never remove one. An invented gate name drops the highlight.

Verified against the actual regression: `feat(loops)` is stamped mechanically,
`feat(billing): cap the free plan at 3 loops` is tagged by the model, and a
cross-scope case the prompt does not use as an example (`feat(tasks): show which
microVM a run landed on`) came back tagged `fleet`.

Not done: the generator has no unit tests, because it is a script with no test
harness and `main()` runs on import. The backend rejects an unknown gate with a
400 and that path IS tested, so the generator's own drop is a nicety — it keeps
one bad line from costing a release its whole set of notes.

## Backend security review (2026-09-12, rolled out 2026-09-14)

Reviewed backend authorization, tenant isolation, credential handling, webhooks, sockets, MCP, and runtime dependencies.
The fixes enforce workspace user credentials for GitHub and authorize webhook recipients before processing private payloads.
They also protect cached skills, task associations, remote execution metadata, and fleet transcript access.
Loop history and settlement reject historical foreign task links.
PostHog requests now use approved origins without redirects. Sockets enforce token deadlines, current authorization, and bounded work.
Queue comments require the known bot identity. External merge claims require independent GitHub confirmation.

**Two things the first draft got wrong, both found by review and fixed before merge.**

Migration 0056 originally revoked the Data API roles' grants in the same deploy that
introduced the `talyn_backend` role, and the PR asked the operator to drain old replicas
first. No step in this pipeline can do that: migrations run at backend boot and Railway's
cutover overlaps old and new deliberately, so the revocation would have broken the replica
still serving every request — and the health gate would then have pinned the broken build
in place if the new one failed to start. Merging the PR *is* the deploy. The migration is
now additive, the revocations wait for a later push (`docs/rollout/phase2_revoke_data_api_grants.sql`),
and 0056 asserts its own grants landed, because on Supabase a non-owner grantor of `auth`
gets a warning rather than an error.

The webhook fan-out checked repository access with a live, uncached GitHub call per watching
workspace per delivery — above the coalescer that exists to collapse the `check_run` firehose
— while all three cross-workspace dedupes were removed and the budget moved to per-user.
Access decisions are now cached per CREDENTIAL, which is what lets the cache coexist with
"the database is the authority": a credential deleted, disabled or replaced stops granting
access at once, because a different credential is a different cache key. Poll fetches and
REST sweeps are shared again, but only between workspaces holding the same token.

Validation: 1,059 backend tests across 54 suites after the fixes, plus the client and web
socket suites. Root typecheck and changed-file lint passed. The backend production dependency
audit reported zero known vulnerabilities. This was a source review with local tests, not
production penetration testing.
See [SECURITY_AUDIT.md](./SECURITY_AUDIT.md) for the two-phase rollout and remaining work.

## Session 123 — three loops on the free plan (2026-09-12)

Loops shipped an hour after the workflow cap landed (Session 121), so it shipped
with no cap of its own. Tom asked for the same 3: counted per OWNER across every
workspace they own, Unlimited keeps as many as you like.

It is the workflow gate with the nouns changed — `LoopLimitError`,
`countOwnerLoops`, `withLoopLimitGate` over the same `withFreePlanGate`
choreography, so the advisory lock still serialises two concurrent creations at
2/3. The parts that are NOT shared are deliberate: its own error type, its own
`loop_limit_reached` code, its own advisory-lock key. `routes/loopLimit.test.ts`
pins each of those separately rather than trusting them to match, because a
copy-paste that left the count pointing at `workflows` would have passed every
other assertion in the file.

**The cap is on schedules, not on runs**, and that is worth stating because it
looks like a gap. A free user with three loops on a one-minute cron does not get
unlimited agent time: every firing is an ordinary cloud task and goes through
the active-task limit, so what they get is three tasks in flight and a history
full of "waiting for a task slot". The two caps compose — this one bounds how
many schedules exist, that one bounds how much they can have running at once.

**Creation only**, like the workflow gate, and the reason is sharper here: a
gated PATCH would leave a free user at the cap unable to switch OFF the loop
that is misbehaving. "Run now" is ungated for the same reason — it starts work
rather than keeping a schedule, and its own refusal, if any, is the task limit
recorded on the run.

Both front ends refuse before the form rather than after it: the billing
snapshot carries `loops` + `loopLimit`, and "New loop" opens the UpgradeModal at
the cap instead of the editor. The 402 path stays for a stale snapshot — another
window, another workspace — and when it fires the editor keeps the user's work
while the modal explains. Create and delete both refresh the snapshot, so the
next click is pre-empted rather than round-tripping to the same refusal.

## Session 122 — Loops: recurring prompts, and the clock as a trigger (2026-09-12)

Talyn could act on a webhook (workflows) or on a click, but not on the calendar.
Tom asked for **Loops**: a named rule that runs a custom prompt on a repository,
with a chosen agent and model, on a cron schedule — the Workflows tab's shape,
with a list of loops and a history of their runs.

Every firing creates an ordinary `code_writing` cloud task, so the poller, the
transcript, the PR the agent opens and the billing gate all work unchanged. What
the feature actually had to invent is the scheduling, and that is where the
decisions are.

**The schedule is a column, not a timer.** `loops.next_run_at` holds the next
occurrence; a 30s sweep reads the due rows through a partial index and advances
it. This is the `retrySweep` maxim applied to a harder case: a Railway deploy
happens on every push to main and briefly runs old and new instances together, so
a `setTimeout` per loop would lose every pending firing on each release *and*
double-fire during the overlap.

**The claim is a unique index, not a lock** — `UNIQUE (loop_id, scheduled_for)`,
inserted before anything happens. It is the workflows `(workflow_id,
delivery_id)` trick, and stronger here: a webhook delivery id is an opaque token
each replica must have *received*, while a scheduled instant is derived from the
loop's own stored `next_run_at`, so two actors that both believe a firing is owed
cannot compute different keys for it.

**claim → dispatch → advance, in that order.** Advancing first reads as tidier
and is wrong: a crash in between leaves `next_run_at` in the *future*, so nothing
ever re-selects that loop and the claimed run sits `queued` forever — a firing
silently lost. Dispatch-first leaves it in the past, so the ordinary due-scan
re-enters and the unique claim makes that idempotent. The window that remains is
the few milliseconds between `createCloudTask` returning and `task_id` landing,
and it costs one duplicate task rather than a lost or corrupt firing.

**Catch-up fires once.** A six-hour outage does not replay six near-identical
tasks (on a free plan: one run and five immediate refusals), and a thirty-second
deploy at 08:59:50 does not eat the 09:00 daily run. Re-enabling a loop resumes
from now rather than backfilling. Overlap became a per-loop setting — Tom's call
— defaulting to skip, which is also the answer to "what stops `* * * * *`": a
tight cron with a long task produces one real run and a recorded wall of skips,
so no arbitrary minimum-interval cap was needed.

**A pinned provider is never failed over.** `resolveCloudEnvChain` walks
providers in order, which is right for "fix this PR somehow" and wrong for a loop:
somebody who chose Talyn Fleet chose their own subscription and credential
custody, and quietly moving that onto metered PostHog credits at 3am is a bill
they did not agree to. A revoked fleet loop fails visibly instead. Same
principle for the plan limit: a task-limit hit is a **visible `waiting_slot` run**
retried until the next occurrence supersedes it, rather than the silent
server-side deferral that is why the paywall reads as never firing elsewhere.
Supersession, not an attempt cap — a cron payload is "it is time", which does not
go stale until the next time arrives, so a daily loop waits most of a day and a
five-minute loop gives up in five.

**The flag fails CLOSED**, which is the opposite of `workflows` sitting next to
it. The register's own rule picks it: a workflow acts when a webhook arrives, so
there is a person at the other end of every firing, while a loop acts because
time passed. "PostHog is unreachable, so arm every scheduler" spends the
workspace's money with nobody awake to see it. Built straight on Session 120's
PostHog flag register — the first flag added since it landed, and it cost one
entry.

**Things that turned out to be wrong, and the tests that found them:**

- `validateCron` had a 366-day horizon meant to catch "never fires". It refused
  `0 9 29 2 *` — 09:00 every 29 February, the longest legitimate cron period
  there is. croner returning `null` already IS the never-fires answer, so the cap
  was both redundant and harmful. Deleted.
- A run parked on the task limit never left `waiting_slot` after a successful
  retry: the dispatch path attached the task id without moving the status, so the
  run would have been retried forever with a task already running behind it.
  `markDispatched` now does both.
- The "task deleted mid-flight" branch was unreachable. `loop_runs.task_id` is
  `ON DELETE SET NULL`, so a deleted task empties the column immediately and a run
  that *had* a task became indistinguishable from one that never got that far —
  which the orphan reaper would have settled five minutes later under the wrong
  name. Fixed with a `dispatched_at` column: the fact the FK erases.

`croner` is `@talyn/shared`'s first runtime dependency, and it earns that on one
job — an 02:30 loop has no 02:30 on the day the clocks go forward and two 01:30s
on the day they go back. `loopSchedule.test.ts` pins both edges in
`America/New_York` so a croner upgrade fails there rather than in somebody's
repository at two in the morning.

The agent picker was extracted to `packages/shared/src/cloudAgents.ts` on the
way: it was a `useMemo` in `useGitHubActions.ts`, copied into the web fork, and
the Loop editor needed the same answer — three copies of "which agents can this
workspace use" is three chances to disagree.

## Session 121 — three workflows on the free plan (2026-09-12)

Workflows shipped to everybody in Session 118 with no plan gate at all. Now the
free plan keeps **3**, counted per OWNER across every workspace they own, and
Unlimited keeps as many as you like.

**The count is of definitions, not of enabled rules.** Counting only the enabled
ones turns the cap into a toggle — keep twelve, run three, swap whenever — which
is not a cap. Deleting a workflow frees the slot; switching one off does not.

**The gate is on creation only.** `POST /workflows` runs inside
`withWorkflowLimitGate` (the same `withFreePlanGate` choreography the task and
merge-queue caps use, so the advisory lock still serialises two concurrent
creations at 2/3). PATCH is deliberately ungated: it replaces a rule rather than
adding one, and gating it would strand a free user at the cap with a broken rule
they are not allowed to fix. `WorkflowLimitError` → 402
`code:'workflow_limit_reached'` through the one central mapping in
`routes/index.ts`.

**The client refuses before the form, not after it.** `buildBillingStatus` now
carries `workflows` + `workflowLimit`, and both Workflows pages check that
snapshot when "New workflow" is clicked: at the cap it opens the UpgradeModal
with `upgradeReason: 'workflow_limit'` instead of the editor. Filling in a
trigger, conditions and actions and only THEN being told you may not keep it is
the worst possible order to learn it in. The snapshot is owner-wide, so it sees
workflows in workspaces the page cannot list. The 402 path stays — the snapshot
can be stale (another window, another workspace) — and when it fires the editor
stays open with the user's work in it while the modal explains. Create and
delete both refresh the snapshot, so the next click pre-empts on a live count.

A null status (still loading) or a null limit (unlimited, or billing off) means
"no reason to refuse" and falls through to the editor; the server is the gate
either way.

**Marketing caught up in the same pass.** Workflows had no presence on
talyn.dev at all: it is now a feature block of its own (`#workflows`, with a
hand-built `MockWorkflows` mirroring the real list — rows, On/Off, 7d counts,
last run — and a Workflows item in the mock sidebar), a "Rules that run
themselves" card in Why Talyn, an FAQ entry, a line in step 03 of How it works,
and a bullet in both pricing tiers ("Up to 3 workflows" / "Unlimited
workflows"). The top nav did NOT get a sixth link: that row is absolutely
centred and already tight against the right-hand buttons at the `lg` breakpoint
where it appears. The footer's Product column carries it instead.

## Session 120 — flags belong to PostHog, not to Railway (2026-09-12)

Every feature gate in the codebase was an environment variable: `WORKFLOWS_ENABLED`
as a kill switch, `FLEET_ALLOWED_EMAILS` as a literal comma-separated list of
five addresses. Tom asked to move them to PostHog flags and to make that the
norm. Three things were wrong with env vars, and only the first is obvious:

- **Changing who gets a feature is a deploy.** Adding one email to the fleet
  list restarts the backend, and a restart is the exact moment the advisory
  locks in `services/advisoryLock.ts` exist to survive.
- **There is no percentage, no cohort, and no audience.** An allow-list can say
  "these five people". It cannot say "10% of workspaces" or "everyone except
  the one account melting the fleet" — and the second of those is the question
  that actually came up.
- **Nothing records the decision.** PostHog already holds the events, so a flag
  evaluated there joins the funnel it is meant to move.

**The register is `packages/shared/src/featureFlags.ts`**, shared so a flag key
is never a string typed twice, and the backend reads it through
`services/featureFlags.ts`. Precedence is env override → PostHog → the flag's
own fallback.

**The fallbacks are per flag, and the two live ones are opposite.** `workflows`
fails OPEN and `fleet` fails CLOSED, because the question behind a fallback is
"if PostHog is down, what is the safe answer?" — and those answers genuinely
differ. A single shared default would have silently flipped one of them, and it
would have been the one that spends a subscription on hardware we own. The same
reasoning covers PostHog answering `undefined` for a flag nobody created or
somebody deleted: that is the fallback, **not** `false`. Reading it as `false`
would make deleting a flag an outage for a released feature, and — in the other
direction — would be the only case where deleting something made the fleet more
available.

**The env vars did not go away, and they must not.** Each flag keeps one
override that WINS over PostHog, and short-circuits rather than outvotes.
Workflows comment on, label and merge other people's pull requests; when that
goes wrong, "the flag service is down" can never be why it stays on. The other
half is local development and CI, which have no project key and should not need
one to see a page that exists. Note the consequence for prod: `WORKFLOWS_ENABLED=true`
is now an override too, so it has to come OUT of Railway or PostHog is never
consulted for that flag.

**The subject is the Supabase user id, matching `analytics.ts`** — a person
targeted in PostHog is then the same person in their own funnels rather than a
second profile nobody can join to. Email rides along as a person property, which
is what lets a release condition do the literal job `FLEET_ALLOWED_EMAILS` did.
Which subject depends on the flag: routes ask about the caller, while the
engine, the poller and dispatch ask about the **workspace owner**, because a
webhook delivery has no caller and a gate that passes when it cannot identify
one is not a gate.

**Two costs were worth paying attention to.** The workflows gate became
per-workspace again — the thing Session 118 deliberately removed for being a
`users` join per delivery per watching workspace. It is affordable now for two
reasons: the owner lookup is cached, and with `TALYN_POSTHOG_PERSONAL_API_KEY`
set posthog-node evaluates flag definitions in-process, so a gate costs no
network at all. Without that key every gate is an HTTP round trip, which is why
remotely evaluated decisions are cached for 30s here — matched to posthog-node's
own definition-polling interval, so switching modes changes the cost of a gate
but never how fast a flag flip lands.

The second cost was quieter: `posthog-node` in `fleetAccess`'s import graph put
the SDK behind anything that resolves a cloud provider, and `fleetRegistration.test.ts`
started timing out at 5s under parallel load. The import is lazy now, so a
deployment with no project key never loads it.

`analytics.ts` still uses a bare `fetch` and still says why. That decision was
"we need none of the SDK's machinery"; flags ARE the machinery — definition
polling, property matching, rollout bucketing — and reimplementing PostHog's
bucketing hash is how a percentage ends up meaning something different on the
server than in the PostHog UI. The debug-bus discipline survives: the SDK is
handed our own `fetch`, so `posthog_flags` appears in the Debug panel like any
other integration.

One place deliberately did NOT become per-account: the retry sweep. A parked
run belongs to a workspace, but the flag was already checked when the run was
created, and re-asking on the sweep would let a flag flip strand a
half-finished run — comment posted, label still owed — forever. The sweep keeps
the deployment-wide break glass and nothing else.

Retired vars (`FLEET_ALLOWED_EMAILS`, `WORKFLOWS_ALLOWED_EMAILS`) now warn at
boot rather than failing it — the deployment that still has them set is by
definition the one mid-migration, but an operator reading
`FLEET_ALLOWED_EMAILS=someone@example.com` in the Railway dashboard must not
conclude the fleet is still gated on it.

## Session 119 — a pending failure is not an ejection (2026-09-11)

PostHog's "push to a queued PR reset 3 or more others" alert fired six times in
two days on `talyn-app[bot]` pushes: PostHog/posthog#97519,
#98248, #98469 and #98590 on 09-10, then #98918 (13 PRs reset) and #99003 (9)
on 09-11. Session 87's hands-off rule was doing what it says. It was being fed
the wrong state.

**Trunk has two failure sentences, and only one of them lets go of the PR.**
"⚠️ The required check `X` has failed. Pull request failed tests and is waiting
for other pull requests to finish testing" is trunk's *pending failure*: the PR
stays in the queue while the PRs ahead finish, because one of them may be the
culprit, and then trunk either retests it or removes it with "❌ … removed from
the merge queue because it failed tests". The parser read both as `failed`.
`failed` is an ejected state, so R5b handed the entry to
`decideExternalEjection`, which fired a `queue_failure` run. The run pushed
(usually a merge of master as its first step), and trunk answered by ejecting
the PR and restarting every PR testing on top of it. In each case the failure
came from another PR in the batch; #99003's run said as much, after its push.
On #97519 trunk had already put the PR back into testing when the push landed.

**The bare failure rule was catching more than that.** `/has failed|failed
tests/` sat above the holding sentences, and trunk mentions failures in several
of them: "⏳ Waiting to start tests on this pull request because a pull request
(#x) ahead of it failed tests" is about the PR *ahead*, and it read as this PR
failing (eight times across six sampled PRs). The bisection round trip ("⏳
Waiting for tests to start on a bisection of its batch…", "👍 … will re-enter
the queue soon…", "⏳ Re-entering the merge queue…") and "🧪 Running tests on
this stack" matched nothing. That is worse than it sounds: the webhook ignores
an unrecognised body, but the REST backstop caches it as "no state", which
either blocks a `/trunk merge` entry as "never picked up" or hands an R5d-parked
one back to rules that `update_branch` a BEHIND PR. Every "trunk still has it"
sentence now matches before the failure fallback.

**`pending_failure` is its own state now**: holding, push-would-eject, never
ejected. Both channels map to it (the `trunk-pending-failure` label was read as
`failed` too). Everything that asks "may Talyn touch this PR?" goes through
those two predicates, so R5b, R5d, the submit ladder's `already_submitted` and
the auto-keep watcher all stand down with no rule changes. The fix run now goes
out on the removal, which also carries the failure table and run link the infra
classifier reads. The cost is up to one trunk cycle of latency before a genuine
failure gets its run, against a full reset of the queue behind it. Both front
ends show it as an amber "Queue: pending failure".

**The new state stays inside the backend for now.** Desktop builds from before
this change crash on a state they don't know: `externalQueueStateLabel` had no
default, so it returned nothing, and the pill and the queue table lowercase it.
The backend deploys on push while installed apps update on idle, so
`toPublicMergeQueue` publishes `pending_failure` as `testing` (what trunk showed
just before it), and the label now falls back to "In queue" for any state newer
than the build. Lift the mapping once pre-119 builds have aged out; until then
the new pill only shows off the `trunk-pending-failure` label.
## Session 118 — Workflows released, and instrumented first (2026-09-11)

Two things, in this order on purpose: the analytics that make adoption visible,
then the removal of the gate.

### Instrument, then release

`workflow_ran` could say how often workflows FIRE but not how many people build
one — a user whose three workflows never match looked identical to a user who
built none. Releasing to everybody on that basis would have been shipping blind.

So the routes now emit `workflow_created`, `workflow_updated`,
`workflow_deleted` (with `age_hours` — a rule deleted within the hour is a
failed attempt, one deleted after a month did its job and stopped being needed)
and `workflow_enabled_toggled` as its OWN event, because switching a workflow
off is the strongest signal something about it is wrong and is invisible inside
a generic "updated" that also fires for a rename.

They report the SHAPE of the rule — which triggers, which condition keys, which
action types — and never its content: not the name, not the label values, not
the logins, not the prompt. Those are the user's words about their own
repositories. (`workflow_ran` does carry repo and PR number, because a run
without the thing it ran on cannot be debugged. A definition can.)

Server-side rather than from the client, for the Session 116 reason: a client
that reports nothing must not be able to hide adoption. The one exception is
`workflow_editor_opened`, which has to be client-side because abandonment only
exists there — somebody who opens the editor and never saves makes no request at
all, and "opened 40, created 3" is the shape of a form that is too hard.

**`workflow_action_failed` is one FLAT event per failed action.** "How often does
GitHub's rate limit cost us an action" is a one-line insight over this and an
array-unpacking exercise over `workflow_ran`. It carries `refused`, which
separates the two populations that look identical in a status column: a decision
Talyn made on purpose (the plan cap, a closed rate gate, a run already working
the PR) and something that actually broke. The classification lives in the
engine, not in a dashboard filter, so the two cannot drift.

A [Workflows dashboard](https://us.posthog.com/project/459813/dashboard/2087294)
reads all of it: adoption, runs by outcome, failure reasons, refusals vs
breakages, the editor→created funnel, and which actions people reach for.

### The gate comes off, the switch stays

`WORKFLOWS_ALLOWED_EMAILS` is deleted. `WORKFLOWS_ENABLED` survives as a kill
switch, because workflows comment on, label and merge other people's pull
requests, and a feature with that blast radius should have one env var that stops
it without a code change.

**The polarity inverted, and that is the load-bearing part.** While the feature
was gated, unset meant NOBODY — fail closed, because an unconfigured deployment
must not hand out a feature nobody decided to give it. Released, that reading is
wrong in both directions: every new deployment would ship the page dark, and
every developer's local backend would hide a feature that exists, until somebody
remembered a line of env. So absent now means ON, and only an explicit
`false`/`0` stops it. A typo turns the feature ON rather than off — the safer
failure for a kill switch, since "it stopped working and nobody knows why" is
much harder to notice than the thing you were trying to stop.

Removing the gate also deleted work: `workspaceMayUseWorkflows` was a join
against `users` for every delivery, for every watching workspace. It is a
synchronous env read now, and its test asserts it needs no database — an awaited
version would hide the join coming back.

**`workflows` came off `GATED_SCOPES` in the same commit.** That is the
obligation the list documents, and it is what makes THIS release the one that
announces the feature in What's new. `release-notes` joined `INTERNAL_SCOPES`
alongside it, having reached the model on every release it changed in — which
the model then correctly discarded, at the cost of a turn.

The filter had already proved itself on 0.2.76: four commits, one candidate after
filtering, zero highlights published. Every `workflows`-scoped commit dropped
mechanically; the survivor was our own CI plumbing and the editorial pass caught
it.

### The rate limit was real, and the run is lost

A Stamphog run failed on PostHog/posthog#99327 with "GitHub is rate-limiting this
account right now". It was accurate: the whole installation was inside a backoff,
with the PR monitor failing across ~18 PostHog repos at ~295s and mergeableSettle
at 85s. Talyn's own polling load earned it — Session 97's phenomenon.

**The defect is what happened next: nothing.** That label was never added and
never will be. The delivery is consumed, the run row is settled `failed`, and the
unique `(workflow_id, delivery_id)` index means even a GitHub redelivery is a
no-op. Every other subsystem retries on its next tick; a workflow run is
one-shot.

Not fixed here. It needs a retry sweep for runs that failed on a transient
refusal, and waiting inside the action is not the answer — 300s would pin a slot
in the webhook worker's six-wide slow lane. The new `workflow_action_failed`
tile is how the cost of it becomes visible.

## Session 117 — Workflows: the PR automations the user writes (2026-09-10)

Talyn reacted to pull requests in exactly the ways Talyn was coded to react. The
auto-keep watcher pushed fix runs, the merge queue drained, the poller labelled.
Everything else anybody wanted done on a PR — label it, pull in a reviewer, run a
skill when they were asked to review, comment, put it on My PRs — was a manual
click on a row, every time.

**Workflows** are that made writable: a named, workspace-scoped rule of the shape
*"on these pull request events, matching these conditions, do these things"*, with
a run history and derived stats so a rule that has quietly stopped firing is
visible rather than assumed. Behind `WORKFLOWS_ENABLED` +
`WORKFLOWS_ALLOWED_EMAILS`, a clone of the fleet's allow-list.

### The engine reads the PAYLOAD, not a PR row

The decision everything else follows from. A workflow fires on **every PR in a
watched repository**, including PRs Talyn does not track and PRs somebody else
opened — which is the only reading under which the human/bot author test and the
`watch_pr` action mean anything: both are about PRs that are *not* already on
your list. An untracked PR has no row to read, so `services/workflows/facts.ts`
derives everything from the webhook body and nothing else. Pure, so the whole
`(eventType, action)` → trigger taxonomy is pinned against verbatim GitHub
payloads.

Hooked into `processWebhookDelivery` **above the `isRefreshEvent` gate**, because
that predicate answers "does this imply a PR data refresh", which is a narrower
question than "does a user care" — `check_suite completed` passes it and is then
a no-op. Awaited rather than fired off, so a workflow's REST calls sit inside the
slow lane's bounded pool like everything else; it can never throw, so a broken
workflow cannot cost the delivery the refresh it was really about.

**Naming the gap beat defaulting it.** Not every payload carries a whole PR: an
`issue_comment` describes an *issue*, which has a number, a title, an author and
labels but no base branch, no head branch and no draft flag; a `check_suite`'s
embedded PRs are `{number, base, head}` and nothing else. So facts carry
`unknownFields`, a condition on a listed field **fails** rather than passing, and
the engine enriches from the tracked row first where it can — projected out of
`last_summary` with SQL accessors, never the blob, with a `.toSQL()` test to keep
it that way. Defaulting `draft` to `false` would silently widen a rule the user
wrote as narrow, and they would find out when it commented on the wrong PR.

`pr_checks_completed` is the one trigger narrower than the rest, and the editor
says so on the option: the receiver drops a check delivery whose `head_sha` is
not a tracked head, and widening that filter for workflows would multiply the
busiest event class we receive.

### The insert IS the claim

GitHub redelivers. The webhook worker's own coalescing map is in-memory and
per-replica — fine for "should I re-fetch this PR", useless for "should I post
this comment". So `workflow_runs` carries a **unique `(workflow_id,
delivery_id)`** and the run row is inserted *before* any action executes: a
conflict means another replica, or an earlier delivery of the same event, already
owns it. That is the whole distributed-idempotency design. No advisory lock, no
shared dedupe cache, and it is correct across a deploy overlap because it is the
database enforcing it.

The PR is **denormalised onto the run row** (`repo_full_name`, `pr_number`,
`pr_title`, `pr_url`, `pr_author`) rather than only referenced. A workflow acts on
PRs with no `pull_requests` row at all, and un-watching a PR deletes the row it
did have — the record of what an automation did to somebody's PR has to outlive
both, the same reasoning that makes `tasks.pull_request_id` `ON DELETE set null`.

**Settling is two writes, and the split is load-bearing.** The status and the
per-action outcomes are the record; the task and PR pointers are convenience
links behind foreign keys, and a row either names can be gone by the time the run
finishes. One combined UPDATE fails on the FK and leaves the run stuck at
`running` forever — the history losing the outcome in order to protect a link.
Found by a test, fixed by landing the outcome unconditionally and attaching the
links best-effort.

### Two loop guards, not a quota

An `add_labels` action produces a `pull_request/labeled` delivery, which is itself
a trigger event: a workflow on `pr_labeled` that adds a label is an infinite loop
bounded only by GitHub's rate limit.

1. **Self-echo suppression** is the real fix — skip a delivery whose actor is
   Talyn's own App, on the events our own actions produce. Scoped to the App bot
   only, never the connected user: a person labelling their own PR is a
   completely legitimate trigger. And `pr_merged` is deliberately **not** in that
   set even though Talyn's queue merges PRs, because "comment when it merges" is
   a rule people actually want and a merge cannot re-trigger a merge.
2. **`max_runs_per_pr_per_hour` (default 5)** is the backstop for the echo the
   first guard cannot see — trunk relabelling in response to our label. Counted
   from `workflow_runs`, so it survives a restart and is shared across replicas,
   and `skipped` rows are excluded from the count or the workflow could never
   recover from the cap that produced it. The refusal is **announced once per
   window**, not once per attempt: a storm must not fill the history with
   identical rows.

### The merge action is the QUEUE

There is deliberately no direct-merge action. Talyn's merge queue already handles
everything a raw merge gets wrong — a base branch governed by an external merge
system (posthog/posthog's `master`, where our merge 405s), trunk submission,
commit signing, stacks, auto-merge arming — and it counts against the plan's
queue allowance. A workflow calling `mergePullRequest` would work on a personal
repo and silently fail on the repo the user actually lives in.

That needed the enqueue path to stop being a closure inside
`routes/pullRequests.ts`. It is `services/mergeQueue/membership.ts` now, split
per-PR (`applyQueueMembership`) from per-call (`setQueueMembership`: the plan
gate's advisory lock, the draft publish, the position rebroadcast, the evaluation
kick) — which is the split the stack endpoint already needed, N of the first and
one of the second. A second implementation would have drifted from the first,
which is exactly what that function's own comment warns about.

### Refusals are normal, and carry a code

The plan cap, a closed rate gate, no cloud provider, "a run is already working
this PR", a skill that no longer exists — none of these is a bug, and none should
read as one. Every action returns an outcome rather than throwing, so a workflow
with four actions does not lose the last three because the second named a
reviewer who left the org (the run lands `partial`); and every refusal carries a
`WorkflowActionFailureCode` so the history can style a refusal apart from a
breakage and a test can assert on it.

`TaskLimitError` gets the Session 116 treatment: captured server-side as
`paywall_deferred` with `source: 'workflow'`, because a workflow run has no
request behind it — nothing can 402 and no modal can open.

Other pieces worth knowing:

- **`activePrTaskId` guards every task-starting action.** This is the Session 111
  bug: three concurrent runs at one PR filled the plan's cap and starved a real
  fix run.
- **`local:` skills are refused at save time**, with an explanation. They live in
  `~/.claude/skills` and are read by the desktop's main process over IPC; the
  backend cannot see one, so accepting it would store a rule that fails every
  time it matches.
- **A condition that cannot apply to the chosen trigger is refused, not
  dropped** — and the editor prunes those conditions when the trigger changes, or
  the save 400s about a field that is no longer on screen.
- **`GET /features`** answers `{ workflows: boolean }`. Its own route rather than
  a field on the workspace payload, so the next flag costs one boolean. Three
  states, `cloudProviderOffered`-style: `null` is loading, absent is not offered,
  and both draw nothing — conflating them flashes the nav item in on every
  launch. `workflowsOffered` is the one predicate, shared, so the page cannot be
  reachable on one client and hidden on the other.
- The panel is gated as well as the nav item. `activePanel` is remembered, and on
  the web it has a real URL somebody can type.
- Built on **both** front ends (desktop + `apps/web`), per the fork doctrine.

Still open: the editor's skill field is a raw key rather than the skill picker;
`describeWorkflowTrigger` truncates at two events; and there is no way yet to
run a workflow against a PR by hand to test it.

## Session 116 — the second-heaviest user was analytically invisible (2026-09-08)

A question with an obvious wrong answer: why has our #2 user not upgraded? He
had **zero** `paywall_shown`, zero `checkout_started`, and 298 dispatched cloud
tasks in three weeks. The funnel read as a user ignoring the paywall. He was
never shown one, and could not have reported it if he had been.

**Two committed defaults, each individually defensible, that together made a
whole client silent.**

`TALYN_POSTHOG_KEY` defaulted to `''` in both renderer webpack configs, with the
real value injected only by publish.yml — from `vars.TALYN_POSTHOG_KEY`, a repo
**variable**, not a secret, which is the team already saying out loud that the
key is public. A project write key *is* public: it is the string every web page
ships in its PostHog snippet, it can only write into one project, and it reads
nothing. `packages/mcp-server/src/analytics.ts` has committed this exact key,
with that exact reasoning, the whole time. So the default bought nothing and
cost this: **any build made outside CI emitted no client analytics at all.**

Be precise about the damage, because the obvious version of it is wrong: he was
not invisible. His release builds (0.2.48, 0.2.60) and his app.talyn.dev
sessions reported 810 client events between them. What was invisible was the
build he runs *alongside* those — the one identifying as `0.1.0`, which is the
committed placeholder and a version that was never tagged. **That is the client
his automation drives.** All twelve of his merge-queue enqueues came from it,
none of them carrying a `merge_queue_toggled`. So the split was the worst
possible one: we could watch him browse, and not one of the actions that could
have met a paywall was on a client able to report meeting it.

The key is committed now (`.erb/configs/posthogKey.ts`), and it moved from
`EnvironmentPlugin` to `DefinePlugin` on the way, which is the part worth
remembering. **EnvironmentPlugin applies its default only when the variable is
`undefined`**, and `apps/desktop/.env` is loaded into `process.env` before the
plugins are built — so a bare `TALYN_POSTHOG_KEY=` line, the shape anyone
copying a config leaves behind, is *defined*, beat the committed default, and
sent the build back to silent with nothing said. That line was already in the
working tree here; the first build after committing the key still shipped
without it. So the value is computed (`resolvePostHogKey`): the disable flag
wins outright, then a non-blank key, then the default. **A blank key is not an
opt-out** — `TALYN_ANALYTICS_DISABLED=1` is, spelled the way the MCP server
already spells it, because "off" and "unset" are different intents and must not
be told apart by guessing.

**The second default was the version, and it had already cost real money.** CI
stamps `release/app/package.json`; everything else bakes the committed `0.1.0`
placeholder. Session 104 fixed the acute damage — the paywall used to exempt any
client below the release that shipped the upgrade UI, and `0.1.0` is below every
floor, so every local build was silently exempt from both caps — by reporting
`dev`. That stopped the exemption but left every contributor's build in one
indistinguishable bucket, which was fine while those builds sent nothing and is
not fine now that they send everything. An unstamped build reports **`dev+<sha>`**
(`-dirty` when the tree is), so it names itself without ever parsing as a
release.

**One predicate decides "is this a release?"** (`renderer/lib/appVersion.ts`),
because the two consumers were about to disagree. `useWhatsNew` tested
`raw !== 'dev'` — an equality check that `dev+abc1234` sails straight through,
which would have had contributor builds asking the release feed which releases
they contain. The test is structural now (a semver, or not), so the next change
to the local-build format cannot quietly pass it.

**`environment` reads the version, not `NODE_ENV`.** A locally packaged app is
built with `NODE_ENV=production` and used to report `environment: 'production'`
— true of its bundle, false of the word's only use. Harmless while those builds
were mute; the moment they carry the key it puts a contributor's laptop in the
same bucket as shipped releases and skews every production metric. Baking the
key without this change would have traded one wrong number for another.

Verified against real builds rather than the unit tests alone, which is how the
`.env` precedence bug was caught at all: a default build bakes the key and
`dev+<sha>`, and `TALYN_ANALYTICS_DISABLED=1` bakes neither. 472 desktop tests,
typecheck and lint clean.

**The bigger half of the question was the silent deferral, and the DB settled
it.** His workspace: 5 PRs with `auto_keep_mergeable`, **0** in the merge queue,
and `defaultAutoKeepMergeable = false`. So all three paywalls are unreachable by
construction — the task 402 needs a UI create (2 in three weeks), the
merge-queue 402 needs an enqueue (queue empty), and
`auto_keep_default_requires_unlimited` fires only on the workspace default's
OFF→ON transition, which he never makes because he arms per PR, which is free.

Meanwhile he is pinned against the cap. Reconstructing in-flight counts from
dispatch/completion pairs: **143 of 232 task starts happen with exactly 3
already running**, against 45 at one and 36 at two. That is not a decay curve,
it is a ceiling — 5 armed PRs contending for 3 slots. Every collision was a
`console.log` and a `return` in `prAutoMergeWatcher.ts`: no DB row, no event, no
notification, not even a burnt attempt. The merge-queue path at least wrote a
`deferred_task_limit` row into `merge_queue_events`; the auto-keep path wrote
nothing anywhere, so those deferrals were unrecoverable once the logs rolled.

So both sites now capture **`paywall_deferred`** (`source: auto_keep |
merge_queue`, plus `gate`, `limit`, `active`, `repo`, `pr_number`).
**Server-side deliberately**: the population most likely to hit this is the one
running a client that reports nothing, so a client-emitted event would miss
exactly who it exists to measure. The queue's existing `deferred_task_limit`
casTransition stays — it is scoped to one entry's history, which is a different
question from "how often does the free plan actually bind, across every surface
that can bind".

**Then the deferral was given a face.** Telemetry alone still left the user
with a product that quietly got worse, so `autoMergeState.deferredSince` now
records when a PR first wanted a run it could not have, `publicState` and the
REST `publicAutoMergeState` both carry it, and the PR row shows a **Waiting**
chip between *Watching* and *Paused* — not a failure (nothing was tried, no
attempt burned) but honestly not "Watching" either.

**Persisted, not pushed, because nobody is there.** A deferral fires on a poll
tick with no request behind it; the user this was built for last opened the app
seven days before his most recent deferral. A toast would have interrupted an
empty room. The state survives on the row until someone looks, and
`useDeferredRuns` reads it out of the PR list the client already holds — no new
endpoint, no new socket event.

**Two guards, and neither is sufficient alone.** The modal opens at most once
per app launch (module-scope flag, not component state — a workspace switch
remounts MainLayout) AND at most once per 24h (localStorage), and only while
something is deferred *right now*, so a user whose slots freed up is never shown
a wall they have already walked away from. Per-launch alone nags whoever quits
and reopens all day; the 24h floor alone would let a long-lived window sit a
week on an ongoing degradation.

`upgradeReason: 'task_deferred'` is its own reason with its own title — **"A
fix run was skipped"**, not "Upgrade to Unlimited". The modal was not asked for;
it opened to report something that already went wrong, and leading with the
price reads as an ad. It also has to be tested BEFORE the usage branches, for
the inverse of `auto_keep_default`'s reason: this user *is* at the task limit,
so `atTaskLimit` would match and answer "you're using all 3" to someone who
never clicked anything — true, and a non-sequitur.

**A trap worth naming: `readState` is an allow-list.** It rebuilds
`AutoMergeState` field by field, so `deferredSince` was written to the jsonb and
silently dropped on every read — the write lands, and every subsequent read
behaves as though it were never set. Two tests caught it (the timestamp
restamped each tick, and the clean-PR branch never cleared). New fields go in
both places.

Still open: nothing on `task_dispatched` records which path dispatched it, so
splitting a user's load between the queue and auto-keep is only possible for the
deferrals, not the successes. And the merge-queue deferral has telemetry but no
chip — its entry already renders as "Queued", which is at least not a lie.

**A measurement correction worth keeping.** `duration_queued_ms` on
`task_dispatched` was flat at ~4s for him every day, and that was read as "not
throttled". It is not evidence of anything: a deferred run never becomes a task,
so it emits no dispatch event and contributes no queued duration. The metric is
blind to precisely the thing it was used to rule out.

## Session 115 — the merge queue takes a whole stack at once (2026-09-07)

A four-deep stack on posthog/posthog cost four full trunk test cycles — roughly
40 minutes each — plus a base retarget and often a paid rebase run between every
pair. It now costs one, because trunk lands the rung it is given **plus every
rung beneath it, atomically, in a single round of CI**.

**The premise Session 85 was built on had expired.** R4b's own comment said it:
a parked child must never "be submitted to trunk (which refuses stacks
outright)", and `externalMergeQueue.ts` still parses that refusal
(`unable to merge this pr` → `rejected`). trunk supports GitHub's native stacked
PRs now, so the serial drain was paying N test cycles for work the provider does
once. `docs/SESSIONS.md` even recorded the cost as a law of nature — "an N-deep
stack pays N serial CI cycles by construction".

**The eligibility signal is GitHub's, not ours.** `linkStack` derives a stack
from branch shapes (`child.base == parent.head`) and that is still what the UI
indents by and what the serial drain runs on — but trunk batches only what
GITHUB calls a stack ("GitHub considers this PR to be a part of a stack" is
trunk's own wording). So the batch path reads `stack { id number size
baseRefName }` + `stackEntry { position }` off the PR query — ordinary nullable
fields, no preview header, `null` on a standalone PR, so it costs no extra
round-trip — and a branch-shaped stack takes the old path unchanged. Deriving
eligibility from branch shapes would submit stacks the provider refuses, at one
wasted submission per rung. `GITHUB_STACK_FIELDS=0` drops the selection if
GitHub ever withdraws the fields mid-preview: it rides in the one query every
poll of every repo runs.

**The gate probe was asking the wrong branch, and that is the crux.** A stacked
PR's own base is the rung below it — an ordinary topic branch with no rulesets
and no merge queue — so `getExternalMergeGate(…, entry.baseBranch)` answers
"nothing governs this merge" for every rung above the bottom one. The gate that
applies is the one on `stack.baseRefName`, the branch the whole stack lands on
(`prLandingBranch` in `@talyn/shared`). Same fix in the auto-keep watcher and in
`POST /pull-requests/:id/merge`, which without it merged a stack member into its
parent's branch rather than submitting it.

**`external_covered_by` (migration `0051`) is the whole state addition**, and
it is what makes the feature safe rather than what makes it work. The provider
ejects the ENTIRE batch when anything pushes to any member, so while a
submission is live every rung beneath it must be exactly as untouchable as the
submitted one — and nothing else in a covered entry could say so, because it has
no provider comment of its own and no gate on its own base. Hence a persisted
number rather than a derived edge, read by R4b and by the watcher (one indexed
row, no GitHub call).

**R4b gained a branch that inverts it, above the park.** `decideStackBatch`
returns a decision only for a covered rung; the submit rung falls through to the
ordinary rules and submits itself through `decideCleanPath` on the STACK's gate.
The rungs in between fall through too — deliberately, because the provider tests
the rungs as one unit, so a conflict four deep is real work that must happen
BEFORE the submission, and the serial park prevented it. What they must never do
is merge, arm auto-merge, or submit on their own, which is `stackBatchHoldsMerge`
at the two clean paths (both doors to `verify_live_then_merge`, `arm_automerge`
and `submit_external`).

**The submission goes to the TOP rung**, and only when every rung is both queued
and individually ready. Top, because the provider lands that rung and everything
under it — submitting lower lands a prefix and leaves the rest for another
cycle. "Every rung ready" because a batch that fails is bisected to rediscover
which rung was at fault, with everything batched alongside it waiting (Session
88's argument). "Every rung QUEUED" is a promise, not a limitation: the
submission lands rungs whether or not Talyn tracks them, so a stack with an
unqueued rung would merge a PR the user never asked to merge. `stackRungReady`
deliberately ignores CI and reviews — trunk waits for branch protection itself,
so holding the submission until every rung is green would add a whole test cycle
to the workflow this exists to shorten.

**A refusal is a fallback, not a wall.** `services/repoStackBatching.ts` is the
fourth instance of the `repoMergeGate` / `repoQueueHealth` / `repoSigning` shape
— a reading that decays (24h) and re-earns itself, cleared outright the moment a
submission is accepted. Optimistic by default: guessing wrong costs one refusal
comment on one PR, which it then remembers; guessing the other way makes every
stack in every repo take N times longer with nothing to say why. A `rejected`
state on a batched stack now records the refusal and requeues for the serial
drain instead of `blocked_manual` — but a `rejected` on an unstacked PR still
blocks exactly as before, so one unrelated refusal cannot switch a healthy repo
back for a day.

**A stack's rungs live in different (repo, base) groups**, so no group walk can
see its own stack — the plan is resolved in the evaluator, like `stackParent`,
and normally costs nothing (`summary.stack` is null on virtually every PR).

**Waking the sibling groups directly was tried and reverted, and the reason is
worth keeping.** A covered rung's triggers all key on a base nothing touched, so
when its batch ends it learns that only from the 60s reconciler; scheduling the
other rungs' groups on a status change looked like the obvious fix, and it hung
CI on all three OSes for 100 minutes — a run that normally takes ~30. Every
`scheduleGroupEvaluation` is a DETACHED walk holding a 45s `withTimeout` timer,
so rungs scheduling each other build an endless chain of scheduled walks: the
process never goes idle and vitest never exits. Guarding on "only when the
status actually changed" does not save it — the chain outlives the test that
started it. **The reconciler is the backstop, deliberately.** A covered rung can
therefore read "queued with #N" for up to a minute after the batch it names has
ended, which is a latency cost and not a correctness one: nothing acts on the
stale marker except to keep hands off a PR the queue has already released.

**Open**: the failure of a batch is handled at the submitted rung, so a fix run
is dispatched there even when trunk's bisection blames a lower one — the run
gets the stack in its prompt and has to place the fix itself. Routing the run at
the rung trunk names is the obvious follow-up.

## Session 114 — Talyn Fleet becomes the default, on the user's own subscription (2026-09-05)

Three providers became two, and the survivor changed what it spends. **Talyn
Fleet now heads `CLOUD_PROVIDER_ORDER`** ahead of PostHog Code, **Claude Code
(Anthropic Managed Agents) is deleted**, and the fleet runs on the workspace's
own **Claude or Codex subscription** — connected during onboarding, and
switchable per task.

**Claude Code went because of what it billed.** Managed Agents has no
subscription option: every run was metered API credits, which is the opposite of
the thing the fleet exists to offer. Six modules, four test files and a whole
prompt dialect went with it (migration `0050` fails its in-flight tasks first —
the poller skips a task whose provider is not registered, so those rows do not
fail, they sit `in_progress` forever holding a plan slot).

**Removing it exposed a bug it had been hiding.** `mergeablePromptVariables`
branched on `provider === 'claude_code'`, so `selfhosted` fell into the PostHog
branch and every fleet run was instructed to publish with `git_signed_commit` /
`git_signed_merge` / `git_signed_rewrite` — PostHog sandbox tools that do not
exist in a microVM, whose actual mechanism is `fleet-publish`. The fleet has its
own dialect now (`fleetGitRules` / `fleetBaseUpdateFlow` / `fleetResignRule`),
written from the executor's `SYSTEM_PROMPT` so the two cannot say different
things to the same agent.

**The credential hole was one settings change from being live.** The dispatch
sent `openaiKey: creds.openaiKey ?? ''`, and the sandbox gateway fills an
*absent or blank* key from its own tenant's sealed custody — so a workspace with
no Codex credential would not have failed, it would have run on Talyn's key and
billed one account's subscription for another's work. Nothing is behind that
door today (custody is only populated for GitHub-born tenants and ours is
operator-minted), which is a fact about one environment variable and not a
property of the code. Now: **the key for the model's vendor or a refusal**,
never a blank, plus `policy.credentials` suppressing the OTHER vendor — the
fleet applies that filter at every door a credential can enter the proxy,
including the adoption re-pull that runs when nobody is watching. Exactly one
entry, never `github` and never both: `allCredentialsSuppressed` nulls the whole
refresh hook, which would strip the key we just sent.

**Three paths had to agree on which vendor a run is spending**, and two of them
did not. `poller.ts` `recredential` re-supplied `anthropicKey` unconditionally,
and `resolveRunCredentials` served both keys on the argument that the host's
route table decides which is spent — true of the spending, and wrong about the
rest, since a Codex run re-credentialed with a Claude key authenticates against
a host it has no route to for the remainder of its deadline. `cloudTask.extra.llm`
is now the record; a row without it predates the field and is an Anthropic run.

**Codex could not be an OAuth button on the backend.** OpenAI publishes no
third-party OAuth for ChatGPT-subscription inference, and the only client the
Codex backend accepts redirects to `http://localhost:1455/auth/callback` — a
loopback address, which `prod.talyn.dev` can never be. So the authorize leg runs
in the desktop's main process (`main/codexAuth.ts`, `originator=talyn`) and
`apps/web` pastes `~/.codex/auth.json`. The backend owns refresh only, mirroring
`posthogCode/oauth.ts` exactly — in-process promise map plus blocking advisory
lock, because OpenAI rotates on every use and two concurrent refreshes mean one
replays a spent token. **Stated as a risk rather than buried:** that flow reuses
OpenAI's first-party client id, which is what every other third-party coding
tool does and is still not a documented integration point.

**Nothing on the fleet side changed.** yas already classified both vendors'
credentials by shape (`sk-ant-oat…` → OAuth Bearer, a ChatGPT JWT →
`chatgpt.com/backend-api/codex/responses` with the account id) and its guest
harness already knew the `gpt-5.1-codex` ids. The whole gap was on ours:
`FLEET_MODELS` was an ALIAS of `POSTHOG_CODE_MODELS`, which had to break — Talyn
sends PostHog's tasks API `runtime_adapter: 'claude'`, and it 400s on a `gpt-*`
id, so a shared list would have offered every PostHog Code user a model their own
dispatch refuses.

**The allow-list stays.** `selfhosted` heads the order but is still dropped from
the chain for a workspace that may not use the fleet, so a non-allow-listed
workspace gets precisely today's behaviour: PostHog Code at the head, no fleet
card, a 403 on credential write. The fleet is one box.

**Onboarding gained a step, reversing its own stated reasoning.** The wizard's
header comment argued that a cloud agent is deliberately not part of setup
because `ConnectAgentModal` prompts on first dispatch. That held while the agent
was credits somebody else billed; it does not now the credential is the user's
own subscription. The step is skippable — a non-allow-listed workspace is served
no fleet card, and gating Next would strand it on a step it cannot complete.

Also deleted: the generic descriptor-driven `CloudProviderCard`. Both remaining
cards are bespoke (each has more than one way to connect), so it had no callers
— and a template kept for a provider that may never need it is a template that
rots.

## Session 113 — One task per PR, not one per run (2026-09-01)

PostHog's session list had become unreadable: "Get PostHog/posthog#90517 mergeable" a dozen times over, one entry per fix run, across days. Every repeat run at a PR created a new Talyn task, and every new task created a new REMOTE task.

**Reuse is keyed on `(workspace, pull_request_id, type)`** — the PR id rather than the title, which anyone is free to edit, and the type as well, so a `pr_review` never lands in a `pr_response`'s session. It reads `tasks.pull_request_id`, the indexed link Session 111 added for exactly this kind of question. `createCloudTask` re-arms the most recent FINISHED task instead of inserting: new prompt, back to `queued`, previous run's transcript / result / branch cleared. **An active task is never touched** — rewriting a live task's prompt would redirect a run already in flight — so the existing `activePrTaskId` guard keeps its meaning.

**The remote half needed a PATCH.** `POST /tasks/{id}/run/` carries no prompt; PostHog's `run_task` reads the task's CURRENT `description` (its serializer calls that field "the prompt passed to the agent"). So a reused task would repeat the prompt it was created with — for a "get mergeable" run, acting on failures that have since changed. New `client.updateTask` pushes the prompt first, and a 404 falls back to creating a fresh remote task rather than failing the dispatch on a stale id we only kept as an optimisation. The executor already reused `posthogTaskId` for the retry-after-failed-start case, so this rides the same branch.

**What is deliberately NOT carried over is the load-bearing part.** The run fields (`posthogRunId` and friends) are dropped: the executor reads "has a task id AND a run id" as already dispatched and returns early, so carrying the run id would wedge the reused task in `queued` forever. The generic `cloudTask` handle is dropped, and the PostHog one too when the workspace has switched provider since the last run — only PostHog exposes "start another run on this task", and Claude / the self-hosted fleet guard on `readCloudTaskMeta`, which **falls back to the legacy `posthog*` fields**, so handing either of them a remote id they cannot re-run would make their dispatch a permanent no-op.

**Two consequences of reusing a row rather than inserting one**, both easy to miss until a user hits them. `created_at` is bumped, because the task list is ordered by it (and it is the keyset cursor) — a reused row would otherwise sit wherever its FIRST run landed, so starting a run on a week-old PR task would show nothing at the top. And the update event sends explicit `null`s for the run keys, because both stores DEEP-MERGE `metadata` on `task:update` (a partial poller patch must not drop the provider marker) — a key merely left out is kept, so the task screen would go on offering a "view run" link to the run that already finished.

Both events fire, in order: `task:created` puts the task in front of a client that never had it or has pruned it, but `addTask` is idempotent by id and SKIPS one it already holds, so `task:update` is what refreshes the clients that were showing the finished previous run — `transcript: []` included, so the old log is dropped rather than shown under the new run.

**Follow-up the same afternoon — reuse broke the fleet, because its sandbox id is derived from the task id.** Starting a fix run showed an error and the run vanished; `PostHog/posthog#86986` was dispatched three times in fifty seconds before one stuck. `fleetRunIdForTask` was `talyn-${taskId}`, deterministic ON PURPOSE — the fleet's create is idempotent on the caller-chosen id (spec §11.5), which is what stops a redelivered webhook spawning a second microVM, and the comment on it explicitly warns that a random id would double-spend. Reuse turned that guarantee into the bug: the second run asked for the id its OWN first run already held, so idempotency handed back that run — already finished — and the poller settled it at once. The task went terminal the moment it started, the row's indicator disappeared, and clicking again just reused the row and repeated it. The id is now derived from the task id AND which run of it this is (`runAttempt` on metadata, written by the reuse path — the only thing that knows a new run has begun); same run keeps the same id so the redelivery guard is untouched, and attempt 0 keeps the original format so nothing in flight moves. **The tell in the logs was a timestamp that could not be true**: the task was dispatched at 13:32:23 and 13:33:03 but its `created_at` read 13:33:12 — a row cannot be dispatched before it was created, so it had been re-armed twice, each reuse bumping the column. Only the fleet was exposed: PostHog is reused deliberately, and Claude's session id is server-generated.

The transcript is reset per run rather than accumulated: it is this table's large jsonb column, and the provider keeps the older runs, so the history is not lost — it moves to where the runs already live.

## Session 112 — The watch route deadlocking against its own transaction (2026-09-01)

Watching a PR by URL hung on the modal's spinner for two minutes, then failed with `DrizzleQueryError: Failed query: update "pull_requests" set "watching" = $1 …`. The cause was under it: `PostgresError 57014, canceling statement due to statement timeout`, with the context that named the whole bug — **`where: 'while updating tuple (14423,5) in relation "pull_requests"'`**. That is a row-lock wait, not a bad statement.

**The route wrote the same row twice, on two different connections.** `upsertFromBatchResult` goes through `getDbClient()`, which inside a request is the owner-scoped transaction `withOwnerScope` opens for RLS. The follow-up `set watching = true` went through `prMonitorService.this.db`, whose getter is deliberately `getPoolDbClient()` — right for the background poll it was written for, wrong for the one method on that service that runs inside a request.

For an **already-tracked** PR that is a deadlock Postgres cannot detect: the pool statement waits on a row lock only the request transaction can release, and that transaction is waiting on the statement to return. One side is an application `await`, not a database wait, so the deadlock detector never sees it and the statement simply blocks until `statement_timeout` (2min in prod). For a **brand-new** PR it failed the other way and in silence — the uncommitted row is invisible to the pool, so the update matched zero rows and `watching` was never set. That silent half is the rest of Session 111's "add a PR manually and it gets stuck": 111 armed auto-keep for watched PRs, but the column saying it *was* watched never got written.

**The fix removes the second statement rather than correcting its handle.** `explicitWatch` already means "the user asked to watch THIS PR", so the upsert writes the column itself — one statement, one handle, atomic with the insert. The update path uses a conditional spread, never a plain `watching: …`, which is what keeps the standing invariant that the monitor never writes this column: a poll passes no `explicitWatch`, and writing `false` on a refresh would un-watch a PR one tick after the user watched it.

**The existing tests could not have caught this and still cannot.** `watchPr.test.ts` already asserted `watching === true` on both paths and passed with the bug present: under pglite `rlsEnforcementEnabled()` is false, so `withOwnerScope` hands back the pool and both handles are the *same* client. There is no two-connection situation to reproduce. The new tests in `prCache.test.ts` therefore guard the contract that replaces it — that `explicitWatch` sets the column on both the insert and update paths, and that an ordinary poll leaves it alone.

**The general rule this leaves behind**: inside an owner-scoped request, never write a row through both `getDbClient()` and `getPoolDbClient()`. The merge-queue path already knew — `onQueueMembershipChanged` is fire-and-forget *and* wrapped in `runWithoutScope`. `watchPullRequest` was the only place mixing them; `reconcileRelationshipFlags`, `closeTrackedRow` and `patchOpenPrSummary` all use the pool from poller/webhook paths where no scope is active.

**Found while investigating, not yet fixed:** `prReconcileSweep:tick` was observed holding its cross-replica advisory lock for **23 minutes** against a 5-minute interval, `idle in transaction` on `ClientRead` the whole time — i.e. the tick was off doing sequential per-workspace GitHub work while an open transaction held a pooled connection. Nothing bounds the tick, and the scheduler only re-arms after it returns, so the webhook safety net runs several times less often than designed and neither replica can start another sweep meanwhile (it is a try-lock). Note also that `idle_in_transaction_session_timeout` is `0` on this database, so nothing reaps a tick that never finishes. A per-workspace or whole-tick bound (the `GROUP_EVALUATION_TIMEOUT_MS` precedent in `mergeQueue/evaluator.ts`) is the obvious shape, but it was left alone rather than changed under a hunch — the sweep is the heaviest GraphQL consumer and abandoning a tick mid-flight does not cancel its in-flight requests.

## Session 111 — Three runs at one PR, and the column that let it happen (2026-09-01)

A user reported three things that turned out to be one: a manually watched PR that "gets stuck and doesn't push anything", everything "feeling super slow… an hour to just resolve bot comments", and "multiple tasks getting started for the same PR, which is then causing the pay wall to appear".

**The logs settled it.** Five distinct task ids for two PRs inside five minutes — three at `PostHog/posthog#92090`, two at `#92089` — and none carrying the `(merge queue)` suffix the queue puts in its titles, so every one came from the auto-keep watcher. Then the consequence, once per tick for six minutes: `[autoKeep] #91948: fix run deferred — Free plan is limited to 3 active tasks (3 in use)`. The paywall was never misfiring; three duplicate runs held the cap and starved a real fix run.

**The cause was the DIRECTION of the task↔PR link.** `pull_requests.task_id` is one-to-one and `attachTaskToPullRequestRow` overwrites it on every dispatch from any source, so "is anything already working this PR?" could only ever be answered for the last writer. A PR accumulates many tasks over its life; the reference had to go the other way. `tasks.pull_request_id` (migration `0048`) is now a real indexed FK, written by `createCloudTask` **with the row itself** rather than by the best-effort attach call whose failure is swallowed — a null there is exactly what lets a duplicate through. Both dispatch paths guard on `activePrTaskId`, which asks tasks-by-PR. `ON DELETE SET NULL`, not cascade: un-watching a PR deletes its row, and a task record is the history of work that actually ran.

Matching tasks by title was proposed and rejected — it stops working the moment anyone edits a title.

**Two hypotheses died on the way**, both worth recording so they are not re-tread. The watcher's guard reads `row.taskId`, which looked like it would be null for poller-discovered PRs and so a no-op — it isn't, `createCloudTask` overwrites it on every dispatch. And the watcher stands down on the legacy `mergeQueued` mirror, which `routes/pullRequests.ts` calls "the legacy mirror" — but `mergeQueue/executor.ts` does keep it in sync, so queue and watcher cannot both fire.

**Watched PRs now push.** `prCache` armed auto-keep only for a PR the viewer AUTHORED, so a manually watched one was silently inert — which is what "stuck, doesn't push anything" was. It now arms on `authored || explicitWatch`: pasting a URL is an ask for that specific PR and pushing to it is most of the point. `reviewRequested` stays excluded — those arrive unbidden and in bulk, and pushing to a stranger's branch because they asked for a review would be a genuine surprise. Whether the push SUCCEEDS is the provider's business: a same-repo branch usually takes one, a fork only with "allow edits by maintainers". A refused push is a failed run, which beats the silence of never trying.

**The v1 merge-queue engine is deleted** (~3,080 lines). v2 had driven the queue for six weeks and 722 merges with the flag untouched, and keeping v1 had a cost: it still guarded on `pull_requests.task_id`, so a rollback would have reintroduced the bug above.

**Migration `0049` PINS the engine flag to `"v2"` rather than deleting the row, and that is the whole point of it.** Migrations run at boot and every deploy overlaps old and new instances. The old instance still contains v1 and reads an ABSENT row as v1, standing down only on an explicit `=== 'v2'` — so deleting the row would have woken its processor on the 10s tick and had it drive the queue alongside the new instance's v2, on *different* advisory locks (`mergeQueue:tick` vs `mergeQueueV2:reconcile`), with nothing excluding them from merging the same PR at once. Delete the row in a later migration, once no instance that understands `'v1'` can still be running.

**A test was passing by accident.** `mergeQueueDraftReady` asserted `refreshPr` was not called for a non-draft PR; removing the v1 call changed the microtask ordering and it started failing. Not a regression — the route only calls `refreshPr` inside its draft branch, and the call now seen is the v2 executor's during the evaluation the enqueue triggers. Its sibling assertion was racy in the other direction. Both now match on the route's own call signature (it is the only caller passing `repositoryId`).

**Still open**: a cloud run that never reaches a terminal state holds a plan slot indefinitely — the duplicates were one way the cap filled, a stuck run is another. `posthogCode/poller.ts`'s idle finaliser cannot rescue it, because confirming a stuck run means reading the session log, which is the thing coming back empty. Also deferred: `pull_requests.merge_queue_state` (v1's blob) is still written by routes and read by the MCP surface, so retiring it is its own change — roughly 100 sites across both UI forks.

## Session 110 — "What's new", written by the commits (2026-08-31)

Session 109 got the update to APPLY itself; this tells the user what it applied. Talyn cuts a stable release every night with an empty release body — no `releaseNotes`/`releaseInfo` anywhere in electron-builder's config, no product changelog in the repo (root `CHANGELOG.md` is the inherited electron-react-boilerplate one) — so an update landed silently and nothing anywhere said what had changed.

**The unit is the SPAN, not the release.** A per-release popup on a nightly cadence would fire most nights with nothing to say, so `shouldShowWhatsNew` (`packages/shared/src/releaseNotes.ts`) takes everything between the version the client last showed and the one it is running, and returns `[]` unless something in that span is worth reading. A week away collapses into one modal; a quiet fortnight into none. It sits in `@talyn/shared` for the `prFilters` reason — the CI generator, the backend and both front ends have to agree on version ordering and on "already seen", and `apps/web` is a fork.

**Two filters, and both are load-bearing.** `filterReleaseCommits` mechanically drops merge commits, non-`feat|fix|perf` types, and scopes a user cannot see from inside the app (`admin`, `fleet`, `ci`, `marketing`, …). Then Claude does the editorial pass on what survives, merging commits that tell one story and dropping the rest. Neither alone works: the filter cannot tell a plumbing `fix(github)` from a visible one, and the model should not be spending attention on `chore(deps)`. Checked against the real v0.2.60…v0.2.62 range — six commits in, six past the mechanical filter, one of them `fix(settings): drop a duplicate toast import that broke the typecheck`, which is exactly what the second pass exists to remove.

**Generation runs in CI, not the backend.** `scripts/release-notes/generate.mjs`, `needs: [version, publish]` so a version that failed to build is never announced, `continue-on-error` and exiting 0 on every soft failure so notes can never redden a release that already shipped. The `version` job gained a `previous` output because it has to resolve there — by the time the notes job runs, electron-builder has created this release's tag, so "the latest release" is us. The backend's existing Anthropic client is deliberately not reused: it targets Managed Agents and its key is a *tenant's*, and summarising our own commits with a customer's key would be wrong.

**Three places the ceiling matters, all the same bug in different clothes.** The backend knows about tonight's release the moment CI posts it; a desktop user is still on last night's build. So the desktop passes its semver as a ceiling and is never shown — or told it has seen — a release it does not have. `apps/web` passes `null` instead, and that is correct rather than a gap: it is continuously deployed, so it is always at or ahead of the newest cut. And `nextSeenVersion` is separate from what gets rendered, because a release whose highlights were all for the other client is still SEEN — leave it unrecorded and it is re-fetched and re-evaluated on every launch forever.

A build with no semver (every local build reports `dev`) opts out of the launch check entirely rather than guessing: no ceiling would show features that are not there, and writing a baseline from a dev profile would swallow real notes later. Settings → About opens the modal regardless, which is the only way to see it on a dev machine.

`release_notes` is the one product table with no owner column — what shipped in 0.2.61 is the same fact for everybody — so both routes mount outside `ownerScope` and the ingest (`POST /api/v1/release-notes`, `X-Talyn-Release-Secret`, constant-time, 404 when unconfigured) sits in the public block next to the fleet report. A release with zero highlights still gets a row: that is what keeps the `?since=` window correct and stops CI re-summarising a version it has already looked at.

## Session 109 — A staged update that applies itself once you walk away (2026-08-31)

Nobody had to press a button to update already: `autoDownload` fetches the release and `autoInstallOnAppQuit` installs it. But it only fires on QUIT, and Talyn is a dashboard people leave open on a second monitor for days. Measured the day after two releases: one user on the newest build, everyone else between 2 and 14 versions behind — with the update sitting staged the whole time on any machine that never quit.

Two distinct causes, and only one is fixable in the client. Most of those users had not LAUNCHED the app since the release, and nothing client-side reaches an app that is not running. The rest had it open with the update already downloaded. This closes the second.

**The signal is SYSTEM idle, not window blur.** Blur only means they are in another app and could come back mid-keystroke. `powerMonitor.getSystemIdleTime()` means they are away from the keyboard entirely, so the restart is something they never see. 30 minutes, long enough that it cannot fire while someone is reading the screen — the threshold is a product decision and has a test asserting it stays generous, because dropping it to a couple of minutes starts restarting the app under people who went for a coffee.

What makes this safe here specifically: the desktop app is a VIEWER. The backend owns every piece of durable state, so a restart loses nothing in flight — only local UI state (filter chips, scroll position, an open detail sheet). On an app that held unsaved work this would be the wrong trade.

`quitAndInstall(isSilent: true, isForceRunAfter: true)`, which differs from the renderer's `updater:quit-and-install` on purpose: silent so Windows does not raise an installer window at an unattended machine, and force-run so the user returns to a RUNNING app instead of finding Talyn closed itself. The sidebar's UpdateNotice tooltip now says the restart will happen on its own, so it reads as intended rather than as a crash.

The decision is a pure exported predicate (`shouldApplyUpdateWhileIdle`) so the policy is testable without an Electron main process — same shape as `authStorage`'s injected backend. Arming is idempotent, since `update-downloaded` fires again when a second release lands during a long session and re-arming would stack timers. An unavailable idle signal (some Linux sessions) stops the poll and leaves the install to quit, the pre-existing behaviour.

Not addressed: users who never open the app. That is a cadence question — a release a night, with the median user several versions behind, means most releases reach nobody before being superseded.

## Session 108 — Liquid Glass app icon for macOS 26 (2026-08-30)

The desktop icon now ships as an Icon Composer document (`apps/desktop/assets/icon.icon`: `icon.json` + a glyph PNG), so macOS 26 renders all four appearance modes natively. Default keeps the orange gradient with the cream owl, dark is the cream owl on a near-black tile (declared via `fill-specializations`, matching how GitHub/Figma style their dark icons rather than merely darkening the brand orange), and clear/tinted are system-derived from the glyph layer. The old baked-in squircle, border, halo and glow were dropped from the artwork: the system's glass material replaces them. `assets/icon-glyph.svg` is the vector master for the glyph (the owl rescaled from the old inset-squircle coordinates to the full icon face); `assets/icon.svg` remains the master for the legacy look.

**Packaging is an `afterPack` hook, not an electron-builder bump.** electron-builder 26 supports `mac.icon` pointing at a `.icon` natively, but that is a major-version bump of the packaging tool feeding the nightly signed release, so `.erb/scripts/mac-asset-catalog.js` does the same thing on 25.x: compile with `xcrun actool` (the exact invocation electron-builder 26 uses, min deployment target 26.0), copy `Assets.car` into `Contents/Resources` before signing and add `CFBundleIconName` via PlistBuddy. Both writes happen together or not at all, so a failed compile can never ship a plist pointing at a missing catalog. Pre-Tahoe macOS keeps the existing hand-made `icon.icns` (`CFBundleIconFile` is untouched). Without actool 26 the hook warns and skips locally but hard-fails under `CI`; `publish.yml`'s macOS leg gained an explicit Xcode 26 `xcode-select` step so that failure is legible. Migrating to electron-builder 26 native support later means deleting the hook and setting `mac.icon`.

**The trap that cost the debugging time: actool silently drops the background fill if a layer PNG has the wrong provenance.** The glyph was first rasterized with `qlmanage`, and every compile of that PNG produced a car whose flattened renditions and fallback icns showed the glyph on WHITE with no warning; the fill colors were present in the car, the icon stacks compiled, actool said nothing. Bisected by compiling a known-good shipped `.icon` (PostHog Code's, same machine) with fills recolored red: their JSON worked, mine worked with their PNG, theirs broke with my PNG. Re-rasterizing the same SVG through NSImage/CoreGraphics fixed it outright, so regenerate `owl.png` that way and never with qlmanage. Verification without opening a GUI: build a stub `.app` carrying only the car + `CFBundleIconName`, `lsregister -f` it, then render `NSWorkspace.shared.icon(forFile:)` to a PNG (it returns the composited Liquid Glass icon for the system's current appearance; the light default was read off actool's generated fallback icns instead, and a rendered grid placeholder means the icon NAME did not match the car).
## Session 107 — PostHog Code run logs read the API that exists today (2026-08-30)

Opening a PostHog Code task showed a transcript that stopped partway through a run, or started partway through one. The Talyn side had not changed; the PostHog tasks API had, in three places, and the streamer (`services/posthogCode/streamer.ts`) was still written against the old behaviour.

- **`session_logs` pages are capped by bytes as well as by `limit`** (posthog #67068). A 5,000-entry page that would pass 16MB stops early and sets `X-Has-More: true`. The streamer ended paging on `batch.length < 5000`, so a run with big tool outputs was read up to the first short page and called complete. It also paged with `after=<timestamp>`, which drops entries sharing the boundary timestamp. `getSessionLogs` now returns `{ entries, hasMore, matchingCount }` and the streamer pages by `offset` until `hasMore` is false, the way PostHog's own desktop client does.
- **The live Redis stream keeps only the newest 5,000 entries** (posthog #71302, down from 20k). The streamer assumed "connecting with no `Last-Event-ID` replays the run from the start, so the SSE is its own backfill". A long run opened mid-way started at an arbitrary point, and because the durable backfill only ran for an EMPTY transcript, the head was never recovered. A live attach now seeds from `session_logs` first and opens the stream with `?start=latest`; an empty durable log (the run has barely started) still replays from the beginning.
- **The SSE is a blocking tail with explicit lifecycle frames** (posthog #63120): keepalives every 20s, `event: end` + `{"type":"rotated"}` at the 15-minute connection cap, `event: stream-end` when the run's stream is complete, and "Stream not available" as an in-body error after a 120s wait rather than a 404 at open. The streamer fed the control payloads to the ACP converter, treated a rotation like a quiet close (which counts toward the four-strikes idle cutoff, so a run quiet for an hour lost its tail) and reconnected four more times after completion. Rotation now resumes at once from `Last-Event-ID`; `stream-end` ends the tail and rebuilds the transcript from the durable log, provided the log has caught up with the newest non-chunk entry the stream showed (the sandbox flushes it asynchronously).

A rebuilt transcript restarts at seq 0, and the desktop merges `task:event`s by seq, skipping ones it already has. So a rebuild persists first, then announces `task:update { transcript: [] }` before re-sending its events; the persist-before-reset order is what stops a concurrent `GET /tasks/:id` re-merging the old events on top. Known gap: the seed-to-`latest` handoff can miss the chunks of a message that was mid-stream at attach time; the rebuild at `stream-end` recovers it for the persisted transcript.

Tests: `posthogCodeStreamer.test.ts` (offset paging, `start=latest`, `stream-end`, rotation, the persist-then-reset order).

## Session 106 — Onboarding stops asking you to name a workspace (2026-08-30)

The wizard opened by asking a new user to name their first workspace. That is a question nobody can answer well at that moment: a workspace groups repos, and they have connected none yet — so the honest answers are a placeholder or a guess. The backend now mints one (`services/workspaceBootstrap.ts`, name `DEFAULT_WORKSPACE_NAME` = "My workspace") and onboarding opens on connecting GitHub instead. Renaming lives in Settings, and `CreateWorkspaceModal` still makes more.

**The bootstrap runs on `GET /workspaces`**, which is not a write endpoint but IS the one call every client makes on boot — so desktop, web, CLI and MCP all get the invariant without any of them knowing it exists. It no-ops once a workspace is there.

**Serialized per owner.** Two clients signing in together, or a reconnect racing the first load, would both read empty and both insert — there is no unique constraint on workspaces to catch it, and the user would land on two identical ones. Same shape as the free-plan gates: advisory lock, re-check inside it, `pg_advisory_xact_lock` on the request's ownerScope transaction when there is one, and skipped on pglite (single connection would self-deadlock). Worth knowing that the race test therefore pins the guard shape, not the lock — only a multi-connection DB can prove the lock.

**The part that could have gone quietly wrong.** This auto-create existed before, client-side in the desktop's initial data load, and was deleted when the wizard shipped. The reason is still live: `useInitialDataLoad` decided "returning user, skip the wizard" from `workspaces.length > 0`. With a bootstrap that is true ten seconds after signup, so every new user would have skipped onboarding — including the REQUIRED GitHub step — and landed in an app that can never show a PR. Both forks now read a **GitHub connection** instead (`Workspace.integrations.github`, already on the list payload, so no extra call). It is the honest signal: connecting GitHub is the one thing the wizard insists on, so its presence is evidence the wizard was completed. The inverse still holds too — a persisted flag saying "onboarded" with no GitHub connection re-runs the wizard, which now covers a disconnect as well as a fresh DB.

Deleted `WorkspaceNameStep` from both forks; nothing else referenced it. `apps/desktop` gained an onboarding test it never had, so the fork has parity.

## Session 105 — "Keep new PRs green" becomes the paid feature (2026-08-30)

The workspace default that arms auto-keep-mergeable on every PR you open is now an Unlimited feature, and it got a home on the My PRs header instead of only living in Settings.

**The gate is on the TRANSITION, not the state.** `assertCanEnableAutoKeepDefault` runs in the workspace PATCH only when `defaultAutoKeepMergeable` is going from not-`'true'` to `true`, which is what makes grandfathering fall out for free: a workspace that already has it on keeps working, and a client that PATCHes the whole settings object on an unrelated edit cannot trip the gate. Turning it OFF is always allowed and gives the grandfathered state up — the next turn-on costs. Nothing reads the plan when APPLYING the setting, only when changing it, so the watcher keeps serving grandfathered users untouched.

Reading the current value needed care: the probe pulls `settings ->> 'defaultAutoKeepMergeable'` rather than the settings jsonb, which by now carries the prompt overrides and the saved PR filters.

**It is a feature gate, not a usage cap**, so it gets its own error class and code (`auto_keep_default_requires_unlimited`) rather than reusing the limit errors. The distinction is load-bearing in the modal: `UpgradeModal`'s pitch is derived from live usage ("you're using all 3"), and a feature refusal has no count behind it. The billing store now carries an `upgradeReason` alongside the open flag, and the feature branch is checked BEFORE the usage branches — otherwise it quotes a limit the user is nowhere near.

**The toggle explains itself before it acts.** First time anyone turns it on, a modal says what it will do: only PRs you author, it spends agent credits, per-PR arming still works. Confirmed once, it never shows again (`fastowl-auto-keep-explained` in localStorage, same shape as the theme key). The flag is set on CONFIRM only — someone who cancelled has not knowingly enabled anything, so the safety net stays up. Turning it OFF never explains. On a free plan the explainer comes FIRST and its button becomes "See Unlimited": learning what something is should come before being asked to pay for it.

Two details in the toggle worth keeping. An unknown plan (`status` is null until the first billing fetch lands) is treated as PAID — guessing "free" would flash an upgrade modal at someone who already pays, and the worst case of guessing paid is one refused round-trip. And the local `locked` check is only a shortcut: the 402 is the authority, so a stale snapshot still lands in `maybeHandleBillingLimit`.

Marketing moved with it — the Free tier had read "Skills, merge queue & auto-keep-mergeable", which is now only true per-PR.

## Session 104 — The paywall a heavy user had never seen (2026-08-30)

A user who lives in the app had never hit the free plan. Digging into it turned up two independent reasons, and the second one is the interesting one.

**The measured picture first.** Across three months of production analytics: 1,921 `task_created`, 5,090 `task_dispatched`, 1,741 `merge_queue_toggled` — and **five `paywall_shown` events, from four people, ever**. Two checkouts, two upgrades. The paywall was not converting badly; it was barely firing.

**Reason one — the client-version exemption was still live, for exactly the wrong client.** `clientGate.ts` waved through any caller identifying as a bare `X.Y.Z` below the release that shipped each paywall UI, on the reasoning that an old build can only render a bare error. The user in question was the ONLY source of `billing_paywall_bypassed` in the entire dataset: **12 exemptions, all `merge_queue`, all `client_version: 0.1.0`** — 12 merge-queue refusals waived.

`0.1.0` is not an old release. It is the placeholder committed in `apps/desktop/release/app/package.json`, which only CI stamps (`publish.yml`), so **any build made anywhere else reported itself as a release that predated the paywall and was silently exempt from both caps**. It is also invisible: a local build bakes no analytics key, so it emits no client events to notice it by — the exemptions only showed up because the bypass event is captured server-side. `resolveAppVersion()` (`apps/desktop/.erb/configs/appVersion.ts`) now maps the placeholder to `dev`, which does not parse as a version, and the gate is deleted outright: the last genuine pre-paywall user had already moved to a current build, so it was protecting nobody.

**Reason two — the dominant path cannot show a paywall at all.** That user had 214 `task_dispatched` against **2** `task_created`: ~99% of their tasks are created server-side by the merge-queue executor and the auto-keep watcher, not by a request. All three watcher paths treat `TaskLimitError` as a transient deferral and retry later — correct behaviour, but there is no HTTP response to turn into a 402, so no `paywall_shown`, no UpgradeModal. The v2 executor writes a `deferred_task_limit` entry to the queue timeline; the other two log to stdout.

They were hitting the cap constantly. Reconstructing concurrency from dispatch/terminal spans (deduped by `task_id` — a retried task fires `task_dispatched` more than once, which inflates a naive sweep), **they sat at 3 concurrent tasks 133 times in 90 days** and saw nothing. That reconstruction is a LOWER bound: the gate counts `pending` and `queued` too, and those never emit a dispatch event.

**Not changed, on purpose:** the merge-queue cap was already 3, already enforced with no ungated path (the only two writers are both behind `withMergeQueueLimitGate`), and already documented on the marketing site in two places. Surfacing the watcher deferral to the user — the thing that would actually move the funnel — is left as its own change, because it needs a notification surface and a decision about how loud it should be.

## Session 103 — Watch a PR you did not write (2026-08-30)

Talyn only ever tracked PRs it DISCOVERED. `pollRepo` runs three searches per watched repo — `author:me`, `review-requested:me`, `reviewed-by:me` — and the two booleans they produce, `authored` and `review_requested`, were the only relationships a `pull_requests` row could have. There was no way to say "track this one" about someone else's PR whose CI you care about.

**`POST /pull-requests/watch` takes a PR link and puts the PR on your list.** It folds into My PRs, whose cohort is now `authored || watching`, with a "Watching" toggle beside the three attention toggles and a sky "Watched" chip on the row. Watched PRs get the full action set — merge queue, fix runs, merge — because you are trusted to only do that where you have write access.

**Almost all the machinery already worked; what was missing was a flag the monitor cannot clobber.** `sweepClosed` already skips a still-open PR that fell out of the searches (that guard exists for a review-requested PR you have since reviewed), `applyPrResults` already refreshes any row that EXISTS regardless of relationship, and `getTrackedOpenNumbers` has no relationship predicate. So once the row exists, the webhook path and the poll path maintain it for free.

The flag had to be its own column. `reconcileRelationshipFlags` rewrites `authored` / `review_requested` from the search results on every tick, so a row faking `authored = true` would lose the fake within a minute — and worse, `prCache`'s insert path arms the commit-pushing auto-keep-mergeable watcher for `authored && open` rows, so the fake would have pushed commits to a branch that is not ours. `watching` (migration `0046`) is written by the two `/watch` routes and by nothing else.

**The WS field is OPTIONAL, and the client preserves it with `??`.** Every `prCache` upsert and every flag reconcile emits `pull_request:updated` without knowing about `watching`; making it required would cost a read-back on the hottest write path. So the store keeps its own value when the echo omits the field — `??` and never `||`, because the un-watch echo sends `false` and it must not be swallowed. **Get that one line wrong and the symptom is: the user adds a PR, one tick later it silently disappears from My PRs.**

**A repo the workspace does not watch is a decision, not an error.** A `pull_requests` row cannot exist without a `repositories` row (NOT NULL FK), and that row is also what makes GitHub webhooks reach the PR at all — `webhookIndex` drops any delivery for an unwatched repo. But adding a repo is not free: the poller then spends three searches per tick on it, and it surfaces the user's own PRs there too. So the route answers **409 `repo_not_watched`** and the modal asks before re-sending with `confirmAddRepo`. The check runs BEFORE any GitHub call, which is why there is no separate preflight endpoint duplicating it — the refusal costs one DB query and zero API budget, and one decision point means no TOCTOU.

**The one freshness bug worth fixing.** A watched PR someone else wrote matches none of the three searches, so it landed in `filterStale`'s `untracked` set and got the 5-minute slack TTL — five minutes of CI lag on the page the user is staring at. `filterStale` now suppresses `untracked` for a watched row and `isCohortActive` counts it into `'mine'`, so it gets an authored PR's 60s cadence while My PRs is on screen and the slack TTL when it is not. Separately, the add primes `noteHeadSha`: the receiver drops a `check_run` whose head SHA is not in the per-repo index, and that index only reseeds every 60s — without the prime, every check event for the PR the user JUST added to watch CI on is dropped for up to a minute.

**The Reviews page gets its own watch button**, and it is the one list where the flag earns a button of its own. A PR is on Reviews because `review_requested` is true; the moment you submit a review the monitor clears that flag and the PR leaves the list entirely. Watching is what keeps it on My PRs afterwards, so you can follow its CI to the merge. The other two lists don't get the button: an authored PR is already on My PRs and a queued PR is already on the queue, so there is nothing to pin. The STOP-tracking face shows wherever a watched PR renders, because you should be able to undo it from anywhere you can see the badge.

That button rides `POST /pull-requests/:id/watch { enabled }` — deliberately NOT the by-URL route. The row already exists, so resolving a repo and fetching the PR from GitHub would be pure waste; this is a single column write and costs no GitHub budget. It also matches the house shape for a per-row boolean (`POST /:id/merge-queue { enabled }`), and collapses the un-watch route into the same handler.

**Un-watching clears the flag and cancels nothing else.** `merge_queue_entries` cascades on the PR row, so deleting a queued PR's row would destroy its entry AND its whole audit timeline from a one-click affordance. The row is deleted only when nothing at all references it — not authored, not review-requested, no task, not queued, no armed watcher, no active v2 entry. A queued PR keeps merging; it just stops appearing on your list, and the button says so.

**Known cost, not fixed here:** watching one PR in a big repo buys three search queries per poll tick forever. A `repositories.watch_only` flag that skips the searches and refreshes only `getTrackedOpenNumbers` is the right answer, and is a separate change.
## Session 102: Stop a running task from the PR row (2026-08-29)

A PR with a task already working it showed a disabled robot button whose tooltip said "open it from the Working badge". Stopping that run meant leaving the page, finding the task in the Tasks panel and pressing Abort there.

**The robot's slot is now one button with two faces.** The robot starts a run. While the linked task is `pending`, `queued` or `in_progress` the same slot is a Stop button (`data-attr="pr-row-stop-task"`), and it turns back into the robot once the task lands in `cancelled`. The Working badge still deep-links to the run. A cancelled task's badge reads "Stopped" rather than "Failed", since that is what the user just did. Same change in the `apps/web` fork.

Two backend changes underneath:

- **PostHog runs are cancelled through the dedicated action.** `POST /tasks/{id}/runs/{id}/cancel/` (`products/tasks/backend/facade/cancellation.py`) records who asked, interrupts the agent's current turn, signals the workflow to complete as cancelled and still tears the run down when its workflow is already gone. The old `PATCH status=cancelled` went through the generic `update_task_run` path, which only signals the terminal transition. 202 means accepted, 200 means the run was already finished (idempotent), 503 means the workflow could not be reached and the caller may retry. Our `/stop` route already treats any error as "cancelled locally, the run may still finish".
- **`POST /tasks/:id/stop` also cancels a task the queue has not dispatched yet.** The badge shows Working for `pending`/`queued`, so the Stop button has to cover them. An undispatched task is cancelled in place with a conditional update (`status IN ('pending', 'queued')`); if the queue dispatched it between the read and the write, the update matches nothing and the request falls through to the remote-cancel path instead of overwriting a live run. Terminal tasks still 400.

Row tests: `apps/desktop/src/__tests__/prRowStopTask.test.tsx` (jest) and `apps/web/src/__tests__/prRowStopTask.test.tsx` (vitest, plain matchers since the web suite has no jest-dom). Known unrelated failure: `apps/web`'s `prSavedFilters.test.tsx` dies importing the workspace store under the current Node, whose built-in `localStorage` shadows jsdom's.

## Session 101 — Saved PR filters, and a Clear button (2026-08-27)

The PR list shipped with the filters Talyn chose: a repo dropdown, three attention toggles, a text search. Nothing let a user say "this is the slice I care about" and keep it.

**A saved filter is a named view the user defines**, stored on the workspace (`settings.prFilters`) rather than per client, so the same views follow the user between the desktop and app.talyn.dev. It tests repos (by `owner/repo` full name), labels (match any / match all, plus an exclude list), a case-insensitive title substring, and authors — and it is created from a modal that carries the name field alongside the criteria.

Three decisions worth keeping straight:

- **The matcher lives in `packages/shared/src/prFilters.ts`, not in either front end.** `apps/web` is a deliberate fork of the desktop renderer, so a second copy of the predicate would let the same named filter quietly show different PRs on each client — the same argument that put stack linking in `shared/stacks.ts`.
- **Criteria AND within a filter; selected filters OR across.** Within one filter every criterion narrows, which is what "repo X with label Y" has to mean. Across chips it must be the other way round: they are saved VIEWS, and selecting "Frontend" and "Backend" means show me both. Making them AND would give the user a dead end whose only symptom is an empty list.
- **A filter with no criteria is refused, not saved.** It would match every PR — a named view that filters nothing. The modal disables Create and says so; `validatePRFilters` throws on the same case, so a hand-written PATCH cannot store one either.
- **Repos are stored by full name, not by repository id.** A row id is minted fresh when a repo is removed from the workspace and re-added, which would silently empty the filter.

**Labels come off `last_summary.labels`**, which older cached rows do not carry. An include criterion treats absent labels as "does not match" and an EXCLUDE criterion treats it as "does not reject" — the row genuinely does not say the PR has the label, and it self-heals on the next poll.

**The `Clear` button** appears on the filter row the moment anything is filtering — the repo dropdown, any toggle, a selected chip, or the search box — and resets all of them at once. It is hidden while nothing is active rather than sitting there disabled.

The chips sit on their **own row** under the existing filter bar (`GitHubPageShell`'s new `filtersSecondary` slot). The chip set grows with whatever the user saves; wrapping it into the row that carries the search box would shove the search box around every time a filter is added. Each chip shows how many of the page's PRs it matches, counted against the page cohort rather than the filtered list, so a chip never reads 0 just because another chip is on.

Wired into **My PRs** and **Reviews**. The Merge Queue page is a different view (queue groups, not a PR list) and was left alone.

## Session 100 — The skill picker asked GitHub 178 questions to list 88 skills (2026-08-26)

"Couldn't load this repo's skills" on a PostHog/posthog PR. The picker fell back to local skills only, and Retry did not help.

Repo-skill discovery walked the directory tree one request at a time. It listed `.claude/skills`, then listed EVERY subdirectory to find each `SKILL.md`, then read each file — all through one unbounded `Promise.all`. On posthog/posthog that is **89 listings plus 88 reads: 178 requests, up to 88 of them in flight together**, per discovery. Measured against the live repo: 178 calls, 4.1s.

**That shape is what GitHub's *secondary* limit counts.** The secondary limit caps concurrent requests per ACCOUNT — the same budget the poll loops, the merge queue, and every other workspace on that installation spend, and the one Session 97 is about. It is not visible in `/rate_limit`; it appears as a 403 on a live request. Once `githubRateGate` closes over an account, `waitIfBlocked` throws for any wait over 60s, so the FIRST call of discovery fails and the picker reports the generic error for the whole backoff. The desktop makes this worse at exactly the wrong moment: `prefetchSkills` fires discovery for every watched repo the moment a workspace loads.

**Discovery is now three shapes cheaper:**

- **One recursive git tree instead of a listing per directory.** `getTreeRecursive` reads `HEAD:<dir>?recursive=1` and returns every path under the skills dir in ONE call, with each blob's `sha` and `size`. 89 listings → 1. The tree API addresses a *tree object*, so the symlink must be resolved first — `git/trees/HEAD:.claude/skills` returns 422 on posthog/posthog, because that entry is a symlink blob pointing at `.agents/skills`. That is why `getDirectoryListingResolved` exists: it is the old listing plus the path it actually resolved to.
- **Blob shas skip content that has not changed.** A `SKILL.md`'s sha only moves when the file moves. The content cache is keyed by sha and outlives the 10-minute listing TTL, so a re-discovery reads the skills that changed and nothing else. It is rebuilt from the shas each discovery saw, so a deleted skill's blob does not linger. A **warm re-discovery costs 2 calls**. A blob already known to be over `SKILL_MAX_BYTES` is listed from its tree size and never read at all.
- **The reads that remain share ONE process-wide slot pool.** A per-call bound would still multiply by the repo count under prefetch — the same burst, reassembled. `CONTENT_CONCURRENCY` is 10: about a tenth of GitHub's 100-concurrent ceiling, which reads a cold 88-skill repo in ~6s (~12s at 6). `releaseSlot` HANDS its slot to the next waiter rather than freeing it — decrement-then-reacquire leaves the counter low for a microtask, which is long enough for a fresh caller to claim the same slot.

Cold discovery on posthog/posthog is now **91 calls at a peak concurrency of 6-10**, and 2 calls once warm.

**Two smaller repairs, both about not staying broken:**

- **An error result is no longer cached.** It said nothing about the repo, and holding it kept the picker broken for the rest of the 10-minute TTL after the gate cleared.
- **The picker now shows GitHub's own reason.** `repoStatus: 'error'` carries an optional `repoError`, so "GitHub rate-limited; retry in 285s" reads as itself instead of as a permission problem. Both front ends render it inline.

**What did NOT change.** The walk is still there, and is still the only way to read a *symlinked* skill directory — the tree carries the link, not its target. It also covers a truncated tree, because a partial listing must never be read as the whole directory. Both paths now run against the shared pool.

## Session 99 — The list said one thing, the detail sheet said another (2026-08-25)

PR rows in the GitHub panel read stale against GitHub, and opening the detail sheet showed the real state. That is not a coincidence: `GET /pull-requests` is a pure read of `last_summary`, while `GET /pull-requests/:id` fetches live and, when the result differs materially, **writes it back and broadcasts** `pull_request:updated`. Opening the detail does not display the truth — it repairs the cache, which is why the list snaps into line right after.

What let the cache drift is a chain of deliberate load-protection decisions that together left ONE field with no fast path. There is **no periodic PR poll any more** (`prMonitor.init()`: "webhooks drive realtime freshness + buckets, and the reconcile sweep is the backstop"), and none of the webhook paths can settle mergeability:

- `push` is **skipped entirely** — a merge to a busy base changes every open PR's mergeability and behind-ness, and the 5-6 min sweep is documented as the authoritative base-advance check.
- `check_suite` is a no-op; `check_run` updates counts incrementally, neither touches mergeability.
- The refresh that DOES run passes `resolveMergeable: false`, and GitHub computes `mergeable` **lazily** — the first ask after any invalidation answers `UNKNOWN`. So the hot path writes `UNKNOWN` over a known value and nothing asks again.

The bite is that `computeBlockingReason` maps `mergeable: 'UNKNOWN'` → `blockingReason: 'unknown'`, and **`'unknown'` is in no list bucket**: `isNeedsAttention` matches `changes_requested`/`checks_failed`/`merge_conflicts`, `canMerge` matches `mergeable`/`checks_failed_optional`. A PR whose mergeability is unresolved silently leaves BOTH "Needs attention" and "Ready to merge" and loses its merge button — and it is most likely to land there right after the last check finishes, which is exactly when the answer matters.

Two things stretch the window past the nominal 5-6 min: the sweep **skips any account whose GraphQL points are in the reserve** (Session 97's territory), and `filterStale` gives the cohort you are NOT looking at a 300s TTL against a 300-360s sweep, so an inactive-cohort PR can miss a sweep and wait ~12 min.

**`services/mergeableSettle.ts`** closes it without putting the wait back on the hot path: a PR whose freshly-written summary says open + `UNKNOWN` is queued, coalesced per PR, and re-asked by a timer `UNKNOWN_MERGEABLE_BACKOFF_MS` later — running the SAME `resolveUnknownMergeable` the sweep uses. The timings now live in the settler and prMonitor imports them, so the inline resolve and the deferred settle cannot answer "how long does GitHub take" with different numbers. The drain is **sequential and reserve-aware** (same `graphqlBudget.shouldDefer` check the sweep makes) because this is the least urgent consumer of a budget the merge queue and manual refresh share. `RefreshPrOptions.settleUnknown: false` is what stops the settle's own re-apply from re-queueing itself — without it, a PR GitHub is still computing loops forever.

**Nothing it gives up on is worse off than before**: a gated account, a failed fetch, or a PR still UNKNOWN after the retries falls back to the sweep exactly as it did.

Measurement is a **Debug panel tile** (`mergeableSettle` on the debug snapshot), kept **debug-bus-independent the way `graphqlBudget` is** — the bus reads the counters on snapshot rather than the settler pushing events into it. An aggregate is the better instrument anyway: a per-occurrence event stream on a busy workspace buries the number under its own noise. `observed` is how often the hot path lands on UNKNOWN, `deferred` + `failed` are the ones still waiting on the sweep, `pending` shows the drain falling behind.

**Not changed, and worth knowing.** Two of the three holes are still open by design: `push` is still skipped (fanning out a refresh per open PR on a busy base is what the skip exists to prevent), and the inactive-cohort 300s TTL still races the sweep interval. The settle only fixes rows a webhook actually touched. A base-branch merge that makes a PR conflict is still invisible until the sweep.

## Session 98 — A fix run that re-affirmed its own stale verdict (2026-08-25)

PostHog/posthog#84358 sat blocked for five days on one red check. Twelve fix runs across 2026-08-20 → 25 published the same conclusion: `semgrep-devex` is a "pre-existing, repo-wide CI infra bug", the job runs `semgrep --baseline-commit` in a raw `docker run` with no `git config --global --add safe.directory /src`, none of the findings belong to this PR.

**That was true on 2026-08-22.** That day's job scanned 32,535 files and reported 3,407 findings — the baseline diff really was broken, so the whole repo read as new. Master fixed the job afterwards. The 2026-08-25 job scanned **4 files** and reported **exactly 1 blocking finding**, `tuple-return-prefer-dataclass`, in a file the PR itself adds. The run posted the old verdict 16 minutes after that log existed.

The prompt handed the run `- Failing CI checks: 2/199` and nothing else. Told a count, an agent goes looking for which ones — and the cheapest thing to find on that PR is its own comment history, five status updates deep, each one citing the last. A stale conclusion that is cited enough times stops reading as stale.

**Two changes, both in the prompt:**

- **Name the red jobs at dispatch**, pinned to the head they were read on: `- Failing CI checks: 2/199 — \`semgrep-devex\`, \`Semgrep Checks Pass\` (as of head 8fb1572)`. The head is part of the fact, not decoration — it is what makes a verdict quoted from an older head recognisable as the older fact. The names are NOT in `last_summary` (that row ships every poll tick — `failingChecksDigest` is a hash for exactly that reason), so `services/failingChecks.ts` reads them live at dispatch, which is rare enough to afford. Over REST (`githubService.listFailingCheckNames`), not the GraphQL rollup: Session 97 is what the shared GraphQL budget costs, and check names for a prompt are not worth spending it. Covers check runs AND legacy commit statuses, because `checks.failed` — the count these names sit next to — counts both. **A failed read returns `undefined`, never an empty list**: absent must read as "we didn't look", never as "nothing is failing", and it must never gate the fix run.
- **Say plainly that an earlier status comment is not evidence.** The shipped `mergeable` template now sends the run to the failing job's own log for the CURRENT head, and makes "pre-existing / repo-wide / not this PR's fault" a claim that has to be proven against that log — quote the finding, show the file it names is one this PR neither adds nor edits. If it names a file the PR touches, it is the PR's to fix.

Wired into all three server-side dispatch paths (merge-queue v2 executor, the manual fix button in `prCloudFix`, the keep-mergeable watcher). The front ends build the prompt from the cached summary alone and simply omit the field.

**Still open — the loop had no bound.** `blockerSignature` was identical across all twelve runs, but the recurrence guard is scoped per head SHA and a new head clears it (`decide.ts`). Each run's own `update_branch_from_base` minted a new head, so every run bought itself a fresh budget by syncing the base while fixing nothing. Naming the checks addresses why the runs were wrong; nothing yet addresses why they were free to repeat.

## Session 97 — A merged PR that stayed on the list for an hour (2026-08-24)

PostHog/posthog#87429 merged at 11:36Z. At 12:15Z it was still in the GitHub panel wearing "Ready", with a live merge button. Its neighbour #87427 (genuinely open) held a summary from 11:21Z against GitHub's 12:14Z — so the workspace was stale wholesale, not just the merged row.

The cause was in the logs, and it was not the merge: **the installation was inside GitHub's SECONDARY GraphQL rate limit**, which `githubRateGate` scopes as `'all'` because GitHub shares that throttle across REST and GraphQL. Nine 300s backoffs on three installations in 41 minutes, 85 repo-poll failures, 169 failed auto-merge freshness refetches, plus a scatter of 502/504s. Talyn's own load earned it.

**Every path that takes a merged PR off the list was GraphQL-shaped, and each dropped the fact rather than deferring it:**

- **The `pull_request/closed` webhook already carried the answer** (`merged`, `merged_at`) and threw it away to go ASK GitHub over GraphQL. A gated fetch throws, the delivery is acked, and nothing retries. Now `prMonitorService.markPrTerminal` writes the terminal state straight from the payload, BEFORE the refresh, so correctness no longer depends on a call that can be gated. The refresh still runs as a best-effort top-up.
- **`sweepClosed` was the LAST step of `pollRepo`**, after the searches and the batched summary refetch — so the one step most likely to fail took the close-out down with it, every tick, for the repo that fails most. The refetch error is now held, the sweep and the flag reconcile run, and then it rethrows (the tick still reports failed).
- **The reconcile sweep's REST-only close-out (`sweepClosedViaRest`, zero GraphQL points) only ran on the budget-reserve branch.** A poll that FAILED got no fallback at all, which was the bigger hole in practice. `pollWorkspace` swallows per-repo errors, so it now RETURNS `{ failedRepos }` and the sweep runs the REST close-out on any non-zero count (and on a throw).
- **Clicking Merge on a stale row reported a merge failure and left the row alone** — the symptom of a stale row was also the last chance to fix it. A refused merge now runs `reconcileTerminalState` (REST, a different budget from the GraphQL that failed) and answers `alreadyTerminal` instead of an error the user can do nothing about.

**And the load that earned the gate.** The auto-keep-mergeable watcher refetched each stale PR with its OWN `refreshPr` — one GraphQL round-trip per watched PR per 60s tick, all against one installation's shared budget, which is precisely the shape GitHub answers with a secondary limit. It is now one batched call per repo (`refreshPrNumbers`), skipped entirely while that account's GraphQL is gated or its points are in the reserve. This watcher was gating the poll, the webhooks, and the merge queue on a backoff it earned itself.

**Two smaller things fixed on the way through**, both the same class of "a merge that doesn't propagate":

- `closeTrackedRow` never emitted `pr:snapshot`, so a merge observed by the poll sweep (or now the webhook payload) left the merge queue's group-advance and stack-advance waiting on the 2-minute reconciler — exactly when it should be moving.
- `reconcileTerminalState` corrected the DB and told nobody. It now broadcasts, so a merged PR clears from every client's open list, not just the one whose detail sheet opened. The merge route's success path goes through the shared `markPrTerminal` for the same reason (plus the queue-column reset it was missing — a merged head holding "#1" stalls its whole group).

**What is NOT fixed:** under a shared `'all'` secondary block, REST is gated too, so the REST close-out degrades to zero closes. The webhook payload write is the path that works regardless, because it makes no GitHub call at all. That is the one to reach for first if this recurs.

Tests: `terminalOutcomeFromPayload` (merged/closed/bad-timestamp precedence) + four delivery cases including "still closes when the follow-up refresh rejects"; a poll test asserting the close-out survives a failing refetch (distinguished by the refetch's dedupe window); a new `prReconcileSweep.test.ts` for the fallback matrix; the merge route's already-merged vs genuinely-open split; and the watcher's batching (three stale PRs → one call) plus both backoff guards.

## Session 96 — The stable desktop release ships itself every night (2026-08-20)

Every `Publish` run since July was a `workflow_dispatch`. `nightly.yml` built on a cron, but as a pre-release, which only nightly-channel users receive. A fix that landed on main reached the stable channel when someone remembered to click Run workflow. Stable is on the cron now.

- **`publish.yml` gained the schedule; `nightly.yml` is gone.** Same 03:00 UTC slot. Keeping both would have built the same commit twice a night under two version numbers. The full matrix ships (macOS arm64+x64 signed and notarized, Windows, Linux), which also closes the ROADMAP gap where an Intel install could hit updater errors when the newest release was an arm64-only nightly.
- **The skip gate compares against the latest stable release, not a 24h window.** `gh release view` (`/releases/latest`, pre-releases excluded) names the tag and the compare API says how far main is ahead of it. A night the cron misses is caught up the next night rather than waiting for another commit. Dispatch and tag pushes always build, as before. The gate was run verbatim against the live repo: 3 ahead of `v0.2.51` builds, the tag's own commit skips.
- **A `concurrency` group queues a dispatch behind the schedule.** The `version` job reads "highest release so far" at run time; two runs in flight would stamp the same version and race to create one release.
- **The channel picker is now a no-op.** Both channels receive the same nightly stable build. Left in place so a pre-release track can return without a client change; removing it, or the "every build as it lands" copy in Settings → About, is a follow-up.

No new secrets: the scheduled path runs with the signing and notarization secrets `Publish` already had.


## Session 95 — The other unbounded submit path (2026-08-20)

Follow-up from reviewing #53. Session 93 bounded `external_submission_lost`; the ladder's OTHER non-answer had the same shape and was missed.

- **`retry` means the CALL failed, not that the queue answered** — a 5xx, a network blip, or a permanent condition that simply isn't a 403. `decideSubmitAftermath` handled it with `ensure('queued')` and spent nothing, so a permanent condition was retried on every evaluation for as long as the PR sat in the queue. Quiet rather than loud (the call fails before GitHub, so no label and no comment), which is why it outlived the noisy one.
- **Its own budget, not `submitAttempts`** (`submit_retry_attempts`, migration 0045, reset by R2 with the rest). The two answer different questions: `submitAttempts` means "stop spending QUEUE cycles on an unchanged commit" and is read to explain what the provider did with the PR. A call that never reached the provider is a different fact, and letting a couple of transient blips eat the real submit budget would block a healthy PR out of doors that still work.
- **The known instance is now classified at the source.** `apiRequest` throws `GitHub not connected for this workspace` when neither an installation token nor a user token resolves — not a 403, not transient. Both doors read it as `no_mechanism` with "Reconnect GitHub in Settings", so the PR stops with the right answer instead of after three pointless calls. The budget still stands behind it for whatever the next unrecognised permanent failure turns out to be.
- **Why this matters more after #53.** That PR sends the label door as the connected USER (`preferUser`), which skips the installation token with no fallback — so a missing or dead user token turns a working door into exactly this failure. The bound and the classification are what make that safe to merge.

Tests: both sides of the budget in `decide.test.ts` plus an assertion that the provider-facing `submitAttempts` is never touched by it, and the disconnected classification in the ladder suite (including that it does not quietly try the next door with a dead credential).

## Session 94 — Apply the submit label as the user, not the App (2026-08-20)

Session 93's follow-up established that Talyn's App IS authorised with trunk: it takes `/trunk merge` from talyn-app[bot] and answers "Submitted to Merge by talyn-app[bot]" (#85100, #84450, #84471, #84422). That is true of the COMMENT channel. It is not true of the LABEL channel.

- **Trunk checks the two channels differently, for the same App.** The label Talyn applied on #82679 got "Only users that are a part of this repo's Trunk organization or have write permissions to the repo can submit a PR to the queue", and trunk deleted the label. The command from the same App, on other PRs, was accepted. So door 2 is refused where door 1 is not, and no App permission changes that — the check is about who submits.
- **Door 2 now applies the label as the connected GitHub user**, through the `auth: 'user'` mode `apiRequest` already had. That account has write access to the repo, which is what trunk's message asks for. Door 1 keeps using the App: it works, and it is what trunk records as the submitter.
- **Unverified, deliberately shipped anyway.** Nobody has applied the label by hand on a gated repo to confirm trunk then accepts it. The downside is bounded: trunk deletes the label either way, Session 93's budget stops the retries, and door 1 is the door that normally answers now that the command memo survives a deploy.
- **A 403 on that call now has two causes** — the account may lack write access, and the App may lack `Issues: Read & write`, since a user-to-server token is still bounded by the App's permissions. The message names both.

Known gap, not addressed here: `accountKeyFor` keys the REST rate-limit gate on the installation id whatever token a call resolves to, so a block earned by a user-token call throttles installation traffic and vice versa. Pre-existing, and it needs a change in `apiRequest`'s gate keying rather than in this path.

Tests: the label door asserted to go out as `'user'` in the ladder suite and through the pipeline in `evaluator.test.ts`; the 403 message pinned to naming both causes.

## Session 93 — An unbounded submit loop on a shared repo (2026-08-20)

Opening the submit-label door (Session 92) exposed the path underneath it. On PostHog/posthog#82679: **61 label events and 38 provider comments in one hour**, one cycle every four seconds, in a channel PostHog engineers watch.

- **Trunk refuses the SUBMITTER, not the PR.** "An error occurred while submitting your PR to the queue: `Only users that are a part of this repo's Trunk organization or have write permissions to the repo can submit a PR to the queue`" — Talyn's App is not authorised with that repo's Trunk org. Trunk answers each attempt by **deleting the submit label**, which is what turned a static permission problem into a loop.
- **The per-head submit budget only existed on the ejection path.** `decideExternalEjection` enforces it; the label vanishing is not an ejection, so it fell to R5b's `external_submission_lost` → `queued` → submit again, with no budget read anywhere. That branch now blocks at the same `maxAttempts`, with a reason that leads with the check a human can make ("the queue may not accept submissions from Talyn's GitHub App"). Same per-head reset via R2 — a new commit is the one thing that plausibly changes the answer.
- **The bound is deliberately provider-agnostic, and that is the whole point.** This is the branch ANY provider behaviour Talyn does not recognise falls into, so it must not be able to spend the same door forever. A parser rule for trunk's specific sentence would have fixed this one case and left the shape intact.
- **A parser rule was written and then reverted, which is the more useful lesson.** Recognising the error comment looked obvious — until `externalQueueStatusFromComments` ("last recognised comment wins") plus trunk posting a NEW comment per error meant the error would permanently outrank trunk's real status comment, which is edited in place at its original position. Every affected PR would have been pinned into `rejected` forever, including after a human fixed the permission. The fix that changes no parsing is the safe one.

Tests: the two sides of the bound in `decide.test.ts` (unspent → back in line; spent → `blocked_manual` + notify + no resubmit, and the reason names the App).

**A wrong conclusion, corrected in the same session.** The first reading of trunk's error was "Talyn's App is not authorised with Trunk at all". It is not: `talyn-app[bot]` posts `/trunk merge` and trunk answers "✨ Submitted to Merge by talyn-app[bot]" — verified on #85100, #84450, #84471, #84422. Trunk applies a stricter permission check to the LABEL channel than to the comment channel, same App. Nothing needs granting in the Trunk org; the command door has been working the whole time.

**Which makes the real fault the memo, not the label.** #82679 has no trunk instruction comment (trunk rewrote it), so door 1 could not read the command off the PR — and the per-repo memo Session 86 built for exactly that case was a process-local `Map`, wiped by each of the four deploys that day. So door 1's fallback was empty too and the ladder fell to the label, which is the door trunk refuses. **The memo is now a table** (`external_queue_submit_routes`, migration 0044), loaded at boot, with the Map kept in front as a read cache so the hot path stays synchronous. Session 86's comment reasoned carefully about staleness and never mentioned process lifetime, which is the thing that actually broke it — and a cold memo does not degrade to a slower door here, it degrades to a worse one.

Writing that turned up a second defect: `getPoolDbClient()` throws SYNCHRONOUSLY with no pool, so an unguarded persist propagates up through the comment read that feeds it and takes out the very door it is remembering. The whole call is guarded, not just the promise; six existing submit tests caught it by silently falling through to auto-merge.

Tests: `externalQueueSubmitRoute.test.ts` — the property that was missing (wipe memory, reload from the table, door still there), repo scoping and casing, a changed command keeping one row, and "comment traffic must not become write traffic" (a repeated command writes once).

## Session 92 — The submit label was always there, on page 3 (2026-08-20)

A steady stream of "can't merge — there is no way to submit the PR to it automatically: the repo refuses GitHub auto-merge and **defines no submit label**. Needs manual intervention." The message was wrong on its own terms. posthog/posthog defines `trunk-merge-queue-submit`, and `/trunk merge` is sitting on a dozen open PRs right now.

- **`listRepoLabelNames` fetched one page.** `?per_page=100`, no pagination. posthog/posthog defines **271 labels** and `trunk-merge-queue-submit` is at **position 254**, so the merge queue's most reliable door has been invisible on that repo since the probe shipped. Every PR there fell through the whole ladder to `no_mechanism` → `blocked_manual` → notify. It now uses the `paginate` helper the rest of the service already had.
- **A truncated list is worse than a failed call.** `getExternalQueueSubmitLabel` caches the answer as a definite `null` for an hour, and the block quotes it to the user as fact. A thrown call would at least have been retried and logged.
- **And the verdict never expired.** `blocked_manual` is sticky by design — only a dequeue/requeue clears it — which is right for a block about the PR. "No mechanism can submit this" is not about the PR: it is about the REPO's configuration and about what Talyn could SEE of it, so it can be falsified with nothing about the PR changing, which is exactly what fixing the probe does. Without a way to retire it, the fix would have left every PR the bug touched needing a manual requeue, one at a time. R5c now retires the verdict when a door is observed to exist (`ctx.externalSubmitDoor` — the cached label probe or the remembered command, asked ONLY for an entry sitting in that block, so it costs nothing anywhere else).
- **Left alone deliberately**: `listIssueComments` has the same single-page shape, and the same failure is available in theory — trunk's comment posted late on a PR with 100+ comments would be invisible and read as "not submitted". It is not a live problem (the affected PRs carry 5–9 comments) and paginating a hot-path read on every evaluation costs real REST budget, so it stays a known edge rather than a speculative fix.

Tests: `listRepoLabelNames` across three pages with the submit label on the last one and the short-page stop asserted; the heal and its negative in `decide.test.ts`. One unrelated flake in the run (`authMiddleware` timeout test, 10.8s under load) — passes alone.

## Session 91 — "Queue: not ready" was shouting about an ordinary wait (2026-08-20)

Seven approved PRs showed an amber `Queue: not ready`, and every one of them was fine: checks still running, zero failures, nothing for a human to do. The badge read like a problem and hid the one number that answered it.

- **`not_ready` is the only queue state that is about the PR, not the queue.** Trunk holds the submission and says it "will be added to the merge queue once all branch protection rules pass" — so on posthog it is the state of every submitted PR for the whole ~40 minute CI run, not an exception. Session 90 renamed it correctly (it had been reading as `queued`) and the pill's amber clock then applied to the normal case.
- **The queue pill outranks every open-state verdict, which is right for the states the queue owns** (`testing`, `passed`, `failed` — "Ready" would be a lie on a branch only trunk can merge). It is wrong for `not_ready`, where the thing trunk is waiting on is exactly what the ordinary verdict describes, and the ordinary verdict says WHICH part. So `not_ready` now defers when the PR explains itself — checks running, checks failing, a conflict, changes requested — and only claims the pill on a PR with nothing left to report, where the queue genuinely is the remaining answer. Same shape as the existing `not_submitted` fall-through.
- **A Requeue button already exists** (PR detail → Merge queue), shown on `blocked`/`blocked_manual` only, which is the whole set of states where resetting the budgets does anything. None of the seven had it because none were blocked.

Tests: the four-way matrix in `PRStatusPill.test.tsx` — defer on running, defer on failing, claim the pill when the PR is clean, never defer on `testing`. Note the harness gotcha the first draft walked into: the component short-circuits the queue path unless `state="open"` is passed, so the two "defers" cases passed vacuously without it.

## Session 90 — Trunk waiting on Talyn, Talyn waiting on trunk (2026-08-19)

PostHog/posthog#84450 sat in the merge queue for 9½ hours with three required checks red and nothing happening. No fix run fired, no notification, and the badge said "Queued" — the same thing it says for a PR waiting its turn.

- **The deadlock.** Trunk's comment read "✨ Submitted to Merge … It will be added to the merge queue **once all branch protection rules pass**". The parser mapped that to `queued`, `isExternalQueueHolding('queued')` is true, and R5b stands down on every holding state (Session 87 — a fix run's push ejects a PR trunk is testing, destroying ~40 minutes of CI). So trunk waited for the PR's branch protection to pass, and Talyn refused to fire the run that would make it pass. Neither side could move.
- **Trunk was saying the opposite of what Talyn read.** "It *will be added* to the merge queue once…" means it holds the SUBMISSION and the PR is not in the queue. That is `not_ready`, and the parser now says so. Nothing is running, no batch exists to eject the PR from, and the branch protection trunk is waiting on is exactly what a fix run produces.
- **"Has the PR" is not "is working the PR".** `isExternalQueueHolding` answers the first — it decides whether the entry belongs in `awaiting_external`, and `not_ready` still belongs there. The question R5b actually needs is the second, and it is now its own predicate: `externalQueuePushWouldEject` = `queued | testing | passed`. Those are the states where a commit costs the provider real work. `not_ready` falls through to the settled-blocker test instead: remediated when it has a blocker, left waiting when it doesn't.
- **Session 87's reasoning is intact for the states it was about.** It swept `not_ready` in as part of "every holding state" and its own argument — that a push destroys a test cycle — never applied there. The test that pinned it (`does NOT push at a trunk-not-ready PR`) is now its opposite, with the deadlock spelled out.
- **No migration.** `merge_queue_entries.external_state` is re-derived from the provider's comment on every evaluation, so the stuck entries re-read as `not_ready` on the next 60s reconciler tick. The desktop already renders that state better than the one it replaces: an amber clock and "trunk's merge queue is holding this PR until it meets the merge requirements", rather than a plain "Queued".

Tests: the parser body (verbatim from #84450), `externalQueuePushWouldEject` across every state with the invariant that anything it flags is also `holding`, the two new decide cases (`not_ready` + blocker → `fire_fix_run`; `not_ready` + clean → wait), and the evaluator end-to-end.

**Follow-up in the same session — R5d and R11 fought over the entries that stayed blocked.** Removing R5b's brake let a `not_ready` entry reach R11, and on a PR whose fix budget was already spent the recurrence guard blocked it — which R9 had been doing correctly all along. R5d then parked it back into `awaiting_external`, out of the status R9 keys on, and the pair rewrote the entry twice per evaluation: #84471 logged 100 events inside one minute, alternating `blocked ⇄ awaiting_external`. R5d now leaves a `blocked` entry alone when parking it would not HOLD it — `!externalQueuePushWouldEject`. On `testing`/`passed`/`queued` it still parks, because R5b holds it there and the badge is the better information; on `not_ready` the entry keeps its block and the reason a human needs, and nothing below R5d runs, so it still cannot push or merge under the provider.

## Session 89 — A cancelled check is a failure (2026-08-19)

PostHog/posthog#84477 read as green in the panel and to the merge queue, while GitHub showed "4 failing checks" and refused the merge. The counts were not stale — a refresh re-fetched the same data and re-derived the same wrong verdict. The classification was wrong.

- **`CANCELLED` had a `CheckState` of its own, and no bucket counted it.** The pill breakdown is `{total, passed, failed, inProgress, skipped}`, so a cancelled check landed in `total` and nowhere else. On #84477 no context on the head commit had a `FAILURE` conclusion at all: the two blockers were both cancelled, and one of them (`shellcheck`) is REQUIRED. So `checks.failed` was 0, `blockingReason` never became `checks_failed`, `prNeedsFollowup` was false, and the queue held the PR as passing. GitHub rolls `CANCELLED` up as `statusCheckRollup.state = FAILURE` and lists it under "N failing checks"; branch protection is never satisfied by one. `normalizeCheckState` now returns `failure`, and `CheckState` drops both `cancelled` and `neutral` (the latter was never produced) — the type is now identical to the wire type `PRCheckState` in `@talyn/client`, which never had those members. The backend can no longer emit a state the front ends cannot count.
- **The rollup reconciliation was blind to it too.** `summarizeCheckContexts` restores a live failure when GitHub's rollup says FAILURE but latest-per-name shows none. It searches the raw contexts for `state === 'failure'`, and on #84477 there were none to find — the restore ran and restored nothing. With the cancelled runs reading as failures, the de-noised view already holds them and the branch is not needed.
- **Migration `0043` moves the rows written under the old mapping.** `pr_check_states` feeds the incremental (webhook) counts and is only rewritten when a new `check_run` event arrives for that `(repo, sha, name)` — which a cancelled run will not send. Left alone, every affected PR kept miscounting until its head moved, and the 5-min sweep's correct counts were overwritten by the stale rows on the next unrelated check event for the same sha. `pull_requests.last_summary` needs no rewrite: the sweep replaces that blob wholesale.
- **The tiles and the list came from different fetches.** The detail sheet read its counts off the cached row and its rows off the live detail fetch, so the two could disagree — "1 Failed" over a list with no failing check in it, which is what the bug report showed. Both now come from the live detail when it has landed, with the cached counts as the fallback.

Verified against the live PR: before, `{total: 257, passed: 148, failed: 0, inProgress: 1, skipped: 106}` — the buckets summed to 255, not 257. After: `failed: 2`, the buckets sum to the total, `shellcheck` is named as the required failure, and the verdict is `checks_failed`.

Tests: the #84477 shape end-to-end in `githubGraphql.test.ts` (a cancelled required check, no `FAILURE` conclusion anywhere → `checks_failed`), the same through the webhook parser in `checkCounts.test.ts`, and a buckets-sum-to-total assertion in both — that invariant is what the old behaviour broke. The test that pinned the old behaviour ("counts only cancelled checks toward total, not the sub-buckets") is gone.

## Session 88 — Back off a merge queue that is broken across PRs (2026-08-19)

Every guard in the pipeline was per PR. `MAX_INFRA_SUBMITS_PER_HEAD` bounds one commit's resubmits and the recurrence signature bounds one head's ejections, but nothing could see that the QUEUE was the broken thing. So a backlog of queued PRs each rediscovered a dead runner independently and spent its own budget doing it.

That is worse than wasted spend, because trunk batches. Every submission into a sick queue joins a batch that will fail and then be bisected, so the PRs still feeding it were lengthening the outage for the PRs already in it. The useful move is the one no single entry can decide alone: stop submitting, and wait.

- **`services/repoQueueHealth.ts`** is the third instance of the shape `repoMergeGate.ts` and `repoSigning.ts` already use: a small tally that decays and re-earns itself, with no restart in any recovery path. It is scoped to `(repo, base)` — the merge queue's own group key — and deliberately NOT to a workspace, following `externalQueueState`'s argument that the provider's state is a property of the repo rather than of who is looking at it. Two workspaces watching posthog/posthog are watching one queue.
- **Counted by PR, never by failure.** One PR resubmitting through its own infra budget is one PR having a bad day; three DISTINCT PRs failing the same way inside the window is the queue. Counting failures instead would have let a single unlucky PR condemn a healthy queue.
- **One-sided, like the classifier that feeds it.** Only a positively identified `infrastructure` failure counts against the queue. Anything Talyn could not classify stays the PR's own problem, so the worst this can do on unfamiliar output is nothing at all.
- **It gates SUBMISSION and nothing else.** A PR with a real local blocker still gets its fix run while the queue is sick — that work is useful the moment the queue recovers, and holding it back would waste the outage. A PR already in the queue is left alone; it is past the point this rule speaks to.
- **No notification.** This fires across many entries at once by construction, and one notification per PR is exactly the noise the feature exists to remove. The blocked reason carries it in the UI instead, and it names the queue rather than the PR, so nobody goes looking for something to fix in a PR that has nothing wrong with it.
- **Recovery needs no human.** The window ages observations out, and any merge clears them outright — a merge being the only direct proof the queue works. The block is `blocked`, not `blocked_manual`, and is released by its own rule rather than waiting for a push, because nothing about the entry caused it and nothing about the entry can clear it.
- **Fed by the transitions the pipeline already writes**, rather than a second observation path that could disagree with the timeline. `applyTransition` notes the two infrastructure event codes against the queue and clears the record on any merge, however that merge was reached.

**Worth knowing.** The thresholds (3 distinct PRs, a 30 minute window) are a first guess, not a measurement — nothing has run this against a real outage yet. They are exported so a future session can tune them against what `merge_queue_events` actually recorded, and the one-sided classifier underneath means the failure mode of a bad threshold is a queue that keeps submitting, not one that stops when it should not.

## Session 87 — Stop ejecting PRs from trunk's merge queue (2026-08-19)

Talyn could read every state trunk publishes and still walk into the one thing trunk punishes: a push. A PR sitting in the queue would get a cloud fix run dispatched at it, the run's fix would land as a commit, and trunk would answer `🚫 This pull request was removed from the merge queue because it was pushed to by @x`. Talyn parsed that sentence perfectly — it just had no rule against causing it. The cost is a whole test cycle (~40 minutes at PostHog) plus the paid run that bought the ejection.

- **The trigger was the ordinary shape of a reviewed PR, not an edge case.** R5b let a "settled blocker" through the `awaiting_external` short-circuit on the theory that the provider would otherwise hold a broken PR forever. `prNeedsFollowup` counts an unresolved review thread, and bot reviewers leave those on nearly every PR, so the escape hatch was the common path. The premise was also wrong for trunk, which ejects a PR it cannot merge on its own (`waiting to become mergeable for too long … Submit it again once it's ready`) — and THAT is the moment remediation is both safe and useful. Hands off now while the provider is holding the PR, on `not_ready`/`queued`/`testing`/`passed` alike.
- **The stand-down is on OBSERVED holding, never on our own submission record.** With no answer from the provider, nothing says a queue is testing the PR, and parking on our own bookkeeping would strand a PR whose provider never comments. `stillSubmitted` keeps deciding that case exactly as before.
- **R5b only ever covered PRs TALYN submitted.** Every other route into the queue — the author commenting `/trunk merge`, a PR queued in Talyn after it was already submitted, a submit from the desktop merge button — left the entry in `queued` while trunk had the PR, and it walked straight into the rules that push and merge. **R5d** now states the rule on the provider's state instead of ours: if the queue is holding the PR, the entry belongs in `awaiting_external` whatever it currently says. It skips `blocked_manual` (which emits no actions anyway, and is meant to be sticky) and holds rather than parks while one of our own runs is mid-flight, since that run's push is already coming and R8's accounting lives below the rule.
- **Gated bases only, because trunk's labels outlive it.** `externalQueueOf` falls back to labels, and PostHog carries stale `trunk-testing` on PRs that merged hours ago; parking on one in a repo where trunk was switched off would wedge every entry with nothing left to un-wedge it. The executor's `externalStateMaxAge` now returns the 10-minute backstop for any entry on a gated base rather than `null` — R5d needs the comment channel's answer for entries that never submitted, and on a gated repo trunk comments on every PR, so the webhook feed almost always has it already.
- **The keep-mergeable watcher knew nothing about any of this.** It stood down on `mergeQueued`, which is TALYN's queue — a PR the author submitted to trunk themselves is not in it, so the watcher kept ticking every 60s and firing the same pushing run. It now checks the gate (cheap, cached, and what keeps every ordinary repo off the second call) and then the queue state, standing down only on the holding states. A read that fails answers "no": a queue we cannot see must never wedge the watcher.
- **A queue failure cost a whole extra queue cycle before Talyn did anything.** The ejection path only escalated to a fix run once the SAME ejection had been seen twice, so the first one resubmitted the identical commit. That is not one PR's CI: trunk batches, so a resubmit buys a batch re-test, a bisection to find this PR at fault again, another ejection, and every PR batched alongside it waiting through all of it. A `failed` state means the queue RAN the tests and this commit lost, so it is acted on the first time now. The other ejected states are untouched, because a "pushed to by @x" or a "waiting to become mergeable for too long" taught us nothing about the code. The flake is what this trades against and it is the cheaper side: a wasted cloud run is minutes, and `queueFailureRule` already tells the run to report that it found nothing rather than push a guess.
- **The run was told "it failed tests" and had to rediscover which check broke.** Trunk names the failing checks in a markdown table under the status sentence, or inside a link in the single-check shape, and `statusEvidence` keeps only the sentence — so both were parsed and dropped. `ExternalQueueStatus.failedChecks` carries them now, into the queue-failure prompt ("Start with those specific ones") and into `queueSignature`, where the same check failing twice is a dead end and a different check is progress.
- **The resubmit loop was unbounded in both of its bounds.** `queueSignature` hashed trunk's verbatim sentence, and trunk interpolates the pusher and the batch PR into exactly the two reasons that repeat (`pushed to by @dmarchuk`, `PR #84396 was used for testing`) — so two identical ejections read as two different reasons and the recurrence guard never once fired. Signatures now compare `externalQueueReason`, which strips `@handle` and `#nnn` and keeps the check name, since a different failing check IS a different problem. Behind it, `submitAttempts` had been counted since the day it shipped and never read: the `external_queue_rejected` doc promises a block "more times than the per-head budget allows" and the desktop renders `submits: n/3`, and neither had anything behind it. It is enforced now, and self-heals on a real push like every other per-head budget.

**Worth knowing.** The failure mode this trades into is a PR that parks in `awaiting_external` when no queue actually holds it, and that is the right direction — waiting costs latency, while pushing costs a test cycle and a paid run to destroy it. Every path into it is bounded: a holding reading needs positive evidence from the provider, the gate itself decays (Session 77), and the comment channel overrides a stale label the moment trunk speaks.
## Session 86 — Two false "can't merge" alerts from the external queue (2026-08-19)

Two desktop notifications on PostHog/posthog PRs that were, in fact, healthy. Both came from the trunk.io integration, and both were Talyn's reading, not trunk's behaviour.

- **"No way to submit the PR automatically" on a PR trunk already had** (#84433). The submit ladder's first door reads the command out of trunk's instruction comment — but trunk keeps ONE comment per PR and rewrites the body in place, so the instruction (and the `/trunk merge` text with it) disappears the moment trunk accepts the submission, and most of its failure bodies carry no command either. With no submit label on posthog/posthog and no auto-merge on a gated branch, every door was shut, and `no_mechanism` → `blocked_manual`/`external_gate` → notify fired on a PR sitting in the queue. Two fixes: the ladder now checks the provider's own comment FIRST and returns `already_submitted` when the queue is holding the PR (new `SubmitOutcome`, decide tracks it as `awaiting_external` instead of blocking, and nothing is posted twice); and the command is remembered per repo (`services/externalQueueSubmitRoute.ts`, fed for free by every comment list and `issue_comment` webhook the state cache already sees) so a RESUBMIT can find the door on a PR whose own comment no longer names it. The memo is only ever consulted when the provider's comment proves it owns that PR.
- **A fix run and then a block, for a Docker port collision** (#85338, #85284 — one trunk run failed both). Trunk's queue run died in "Apply postgres and clickhouse migrations and setup dev" with `failed to bind host port for 0.0.0.0:50052 … address already in use`; no test ran and both PRs were green on their branches. The old path read the repeat as "the same reason twice", spent a `queue_failure` cloud run on it, and blocked with a reason implying the author had broken something. The comment parser now keeps the Actions run/job trunk linked (`ExternalQueueStatus.failureUrl`), `services/externalQueueFailure.ts` reads that job's steps, and a failure whose every failing step is setup/teardown (or a job that failed with no failing step at all) is classified `infrastructure`. `decideExternalEjection` then RESUBMITS rather than escalating, does not record the signature (an infrastructure death is not a reason the PR can defeat), and stops at `MAX_INFRA_SUBMITS_PER_HEAD` — 4 submissions ≈ two hours of trunk cycles — with a reason that names the runner, not the PR. The classifier is one-sided on purpose: anything it cannot positively recognise stays `unknown` and behaves exactly as before.

Tests: `externalQueueFailure.test.ts` (the real #85338 job shape, the infra/test step split, a mixed job staying `unknown`, run-level links, the per-job memo, every "cannot tell" path), plus the failure-link parser and `externalQueueCommentPresent` in `externalMergeQueue.test.ts`, the ladder's already-submitted and remembered-command paths, the decide policy in `mergeQueue/decide.test.ts`, and both end-to-end in `mergeQueue/evaluator.test.ts`. The evaluator suite now resets the repo/PR-scoped caches between tests — PR numbers restart at 1 there, so an observation from an earlier test was answering for a different PR.

## Session 85 — Merge stack: drain a chain of dependent PRs (2026-08-19)

Landing a stack meant merging the bottom PR, waiting, retargeting the next one by hand, waiting for CI, merging, and repeating. The queue could not help, and the reason was structural: its serialization unit is `(repositoryId, baseBranch)`, and every PR in a stack targets a different base by definition. So each member was a group of one, each was simultaneously `isHead`, and nothing ordered them — a stack member merged into its parent's branch whenever it went green.

- **The gate is an unconditional decide rule (R4b), between the draft rule and the auto-merge rule.** It has to be, because the group walk gives no protection here: parent and child live in different groups, are walked by two independent (possibly cross-replica) evaluations, and `decideCleanPath` never reads `ctx.isHead`. Ordering within `decide` is load-bearing in both directions — below R0/R1/R3 so a child that merged, closed, or crashed mid-merge terminates rather than parks; above R5..R11 so a parked child never arms auto-merge, is submitted to trunk (which refuses stacks outright), fires a fix run, updates its branch, or merges. `awaiting_stack` also joins the auto-merge disarm invariant, and that is the case that actually bites: a parked child holding a Talyn arm gets merged by GitHub into its PARENT'S branch the moment checks pass.
- **The parent edge is derived, never persisted.** One query per group walk, because the group key IS the base branch, so every entry in a walk shares the answer (`services/mergeQueue/stack.ts`). A `parent_pull_request_id` column would have been the same class of unmaintained denormalization that let `base_branch` rot. Hop 1 is deliberately state-agnostic — a *merged* parent is exactly what triggers the retarget — while every hop above it follows open parents only, matching `linkStack`.
- **`base_branch` was rotting, and the feature depends on it.** It was written only at enqueue; nothing maintained it, despite a schema comment claiming the evaluator did. A retargeted PR was stranded in a group nothing walked, and its signing / external-gate probes ran against a base it no longer targeted. Every evaluation now reconciles it and BAILS — the whole decision context belongs to the base just left. Shipped first, on its own.
- **A successful retarget aborts the evaluation rather than redeciding.** `requiresSignedCommits`, `getExternalMergeGate` and `getAutoMergeCapability` were all probed against the old base, which is an unprotected feature branch; the base it moves TO is the real base, where those rules actually live. The retarget also writes the new base into the PR row's summary in the same breath — otherwise the entry and the row disagree until `refreshPr` lands, and the next evaluation's reconcile flips the entry straight back, a ping-pong that burns the retarget budget until the entry blocks.
- **Nothing scheduled a parked stack.** Every trigger a parked child has keys on the base it is parked on, which is the parent's HEAD branch, and the parent's own events are about a different `(repo, base)` pair. The snapshot event now carries `headBranch`, and a terminal snapshot schedules the group named by it.
- **`POST /:id/merge-queue/stack`** resolves the chain server-side from any member (a stale client can never enqueue an unrelated PR), root-first. Dequeue always cascades UPWARD — every descendant is parked on this PR. The free-plan gate is all-or-nothing under one advisory lock: a partial stack is not a degraded success, because the retarget of rung 4 only happens *because* rung 4 is in the queue, so it would stop halfway with nothing to say why.
- **Stack linking moved to `@talyn/shared`** (`linkStack`/`ancestorsOf`/`descendantsOf`), structurally typed so `shared` stays free of client types. It had lived only in the renderer, derived per render; a second copy in the backend would have diverged into "the UI says these are stacked but the queue doesn't". `buildStackedRows` keeps its own sorting and depth — that part is presentation — and its existing tests passing unchanged is the guard.
- **The wire addition is three things**: `awaiting_stack`, `stackParentNumber`, and `setMergeQueueStack`. Everything else a stack UI needs is derivable from the open rows the client already holds. The one thing derivation cannot give is the parent of a PR that has ALREADY been retargeted — its branch link is gone by definition — which is exactly what `stackParentNumber` is for.
- **The Merge Queue page groups by where a PR LANDS**, not by its own base. Only stacks care, and only because every member targets a different base: grouped naively a five-PR stack rendered as five sticky headers, each holding one row, each labelled `#1`. Extracted to a pure `queueGroups` module so that is a test rather than a bug report.

**Two things to know.** Default merge method is `squash`, so when a stack's root squash-lands the base gets one new commit while the child's branch still carries the parent's originals — `update_branch` then conflicts, or worse succeeds and re-shows the parent's changes in the child's diff. Talyn has no checkout and cannot rebase; the existing conflict → cloud-fix-run path can, and now gets an explicit rebase hint naming the parent and the new base. Defaulting stack enqueue to `method: 'merge'` would sidestep it entirely and is still open. Second: an N-deep stack pays N serial CI cycles by construction — on a repo with a ~40 minute cycle a four-deep stack is hours, which the queue header says out loud so it is not filed as a bug.

## Session 84 — Editable prompts: Settings → Instructions (2026-08-17)

A customer using auto-keep-mergeable reported that the run applied every bot review comment without pushback. Two things were true: the default prompt said "if the feedback is correct or reasonable, implement it" (an agent will almost never "disagree" unless told that is an expected outcome, and nothing distinguished Greptile from a human reviewer), and there was no way for a workspace to change any prompt Talyn builds.

- **Every prompt is now a template.** `packages/shared/src/promptTemplates.ts` holds the shipped defaults (`mergeable`, `skill`), the variable catalogue with legend text, a ten-line `{{name}}` renderer, and `validatePromptTemplate`. The dynamic and provider-specific pieces are variables (`{{gitRules}}`, `{{baseUpdateFlow}}`, `{{loopRules}}`, `{{issues}}`, `{{resignRule}}`, ...), so ONE template serves PostHog Code and Claude Code; `buildMergeablePrompt` / `buildSkillPrompt` just pick the variables per provider and render. Values are inserted once and never re-scanned, so a SKILL.md full of mustache renders untouched. Empty blocks (`resignRule` when nothing needs signing) vanish with their blank lines.
- **A workspace can replace a prompt wholesale.** `workspaces.settings.prompts.<kind> = { template, basedOnHash, updatedAt }`, no migration. The PATCH merges that key one level deeper (save or reset one kind without resending the others; `null` resets) and the merge runs in SQL (`settings || patch`, `jsonb_set` + `jsonb_strip_nulls` for the prompts level) so two overlapping PATCHes cannot clobber each other's keys, which the old read-then-write did. It validates on save (unknown variables, missing required ones such as `{{gitRules}}` and `{{pr.url}}`, size cap) and 400s. `basedOnHash` is the FNV hash of the default the user forked from: when the shipped default later changes, the UI says so instead of silently keeping them on stale text. Backend call sites (`startPrMergeableRun`, the auto-keep watcher, both merge-queue executors) read it via `services/promptTemplates.ts`; the desktop and web fix/skill buttons read it from the workspace already in the store.
- **Settings → Instructions** (desktop + web fork): a card per prompt with Default/Customized state and Reset, and an editor dialog with Edit / Preview / Default tabs. The variable legend is clickable and inserts at the caret (blocks land on their own line, `lib/promptEditor.ts`), shows which variables are in use, and marks required ones red when missing. Preview renders the template against a real tracked PR for either provider. "Copy into editor" on the Default tab is the "start from source" path.
- **The default step 1 changed too.** Bot and automated reviewers are advisory: verify the claim against the code, apply only real defects / security / correctness / clear convention violations, push back with a reason otherwise, never widen scope on a bot's say-so. Human reviewer feedback keeps priority.

Tests: `promptTemplates.test.ts` (renderer, validation, hash, overrides through both builders, the bot policy), `routes/workspaces.test.ts` (PATCH validation matrix, overlapping PATCHes), the override reaching the created task from every backend caller (`prAutoMergeWatcher.test.ts`, `prCloudFix.test.ts`, `mergeQueue/evaluator.test.ts`, `mergeQueueProcessor.test.ts`) and both front-end fix/skill buttons (`useGitHubActionsConnect.test.tsx`, `useGitHubActionsPrompts.test.tsx`), `InstructionsSettings.test.tsx` + `promptEditor.test.ts` in both front ends.

## Session 83 — Label watched PRs (2026-08-17)

Some orgs run a bot that reviews and stamps a PR once it carries a label. Talyn now adds a workspace-configured set of GitHub labels to every PR the auto-keep-mergeable watcher is watching, so that bot picks up exactly the PRs Talyn is driving. Setting: `workspace.settings.autoKeepMergeableLabels` (a `string[]`; the Settings card takes a comma-separated field under "Auto-keep new PRs mergeable" in both renderers, parsed by the shared `parseAutoKeepMergeableLabels`, deduped case-insensitively since GitHub label names are).

The labels are applied inside the watcher tick (`prAutoMergeWatcher.ts` `ensureLabels`), not at arm time. One place covers every way a PR becomes watched (the toggle route, the workspace default on first sighting) and it also backfills PRs that were already watched when the setting was filled in, and picks up a label added to the list later. The watcher records what it has applied in `autoMergeState.appliedLabels` and adds only the diff (compared ignoring case, since GitHub label names are), so a label the user removes from the setting stays on the PR: Talyn never removes labels, since the bot may already have acted on them. Cost is one settings read per workspace per tick and one `addPullRequestLabels` per PR that is missing something.

Failure is best-effort and bounded: a refused write (typically the App lacking `issues: write`) is logged, nothing is recorded, and that repo is skipped for 15 minutes so a permission problem doesn't cost a GitHub call per watched PR per minute. Re-arming a PR resets its state and re-applies the labels, which is idempotent on GitHub's side.

Tests: `prAutoMergeWatcher.test.ts` ("watch labels": the diff matrix incl. partial application and casing changes, labelling while a run is in flight, backoff on refusal and its expiry, per-workspace lists in one tick, malformed stored state), `autoKeepMergeableLabels.test.ts` (the parser and the stored-value normalizer) and `autoKeepMergeableLabelsField.test.tsx` in both renderers (commit on blur/Enter, no-op when unchanged, clear sends `[]`, failed save toasts and resets).

## Session 82 — Mermaid diagrams in PR descriptions (2026-08-13)

GitHub renders a ```` ```mermaid ```` fence as a diagram. Our PR detail sheet showed the source as a code block, so any PR that explains itself with a picture arrived as unreadable text. The fix is in `lib/markdown.tsx` (both forks), so the agent transcript and the review bodies get it too.

Three decisions worth keeping:

- **The swap happens at the `<pre>`, not the `<code>`.** react-markdown gives a fence as `<pre><code class="language-mermaid">`. If you intercept the inner `<code>`, the diagram stays trapped in a monospace, pre-wrapped box. `mermaidSourceFromPre` reads the child element's class and returns the source, or null for every other fence. The class test is anchored (`(^|\s)language-mermaid(\s|$)`), so `language-mermaidish` is still a code block.
- **mermaid is loaded on demand.** It is megabytes of JavaScript, and most PR bodies hold no diagram. `lib/mermaid.tsx` imports it dynamically and caches the module promise. Verified in both builds: the Vite entry chunk contains no reference to mermaid, and the webpack renderer keeps it in split chunks. It also loads under the app CSP (`script-src 'self'`, no `unsafe-eval`) — checked in a real browser, because jsdom cannot run mermaid at all (no `getBBox`).
- **`securityLevel: 'strict'` is what replaces the sanitizer.** Diagram source is untrusted: anyone who can open a PR against a watched repo controls the string. The SVG goes in with `dangerouslySetInnerHTML`, which walks straight past the `rehypeSanitize` pass that `markdownSanitize.test.tsx` pins. Strict mode runs mermaid's own DOMPurify over the output and turns off HTML labels and `click` directives. mermaid's `secure` list stops a `%%{init: …}%%` directive in the source from lowering it. Both test suites assert the setting, so a later "the diagram would look nicer with `loose`" has to argue with a red test.

Failures are shown, not swallowed. A diagram that does not parse renders the reason and its source, so the body still reads the way it does on GitHub minus the picture. `suppressErrorRendering` stops mermaid appending its own error SVG to `<body>`, outside React's tree, where nothing would ever clean it up. The theme follows the app: a `MutationObserver` on the `dark` class re-renders on a theme flip, and the always-dark agent feed pins the dark mermaid theme whatever the app theme is.

Tests: `apps/desktop/src/__tests__/mermaid.test.tsx` (18 cases, mermaid stubbed — it is ESM and jest transforms to CommonJS) and `apps/web/src/__tests__/markdownMermaid.test.tsx` (5 cases through the real markdown pipeline).

## Session 81 — Connect with PostHog: OAuth alongside the pasted API key (2026-08-06)

Connecting PostHog Code asked the user for two things they shouldn't have to handle: a **personal API key**, pasted into our window, and a **project (team) id** they had to go and find. PostHog has been a full OAuth2/OIDC authorization server for a while, its tasks API accepts `pha_` bearer tokens with exactly the same scope and per-team enforcement as a personal key (`posthog/permissions.py` branches on neither), and it supports **CIMD** — so the `client_id` is a document we host at `https://www.talyn.dev/oauth-client` and there is nothing to register and no client secret to obtain. Talyn is a public client; PKCE is the protection, which PostHog requires of every client anyway.

**Nobody is migrated.** An existing install is on `authMethod: 'personal_api_key'` — or has no `authMethod` at all, which reads as the same thing, and that's the shape every pre-OAuth row has — and keeps its card, its Edit button, and its key. New connections lead with OAuth, with "use a personal API key" one click away, and it stays the only option on a deployment without `POSTHOG_OAUTH_*` set (self-hosted, local dev). The pair is all-or-nothing, the `POLAR_*` pattern: absent means the flow isn't offered anywhere, which is also the kill switch.

**The project id stops being a form field.** `required_access_level=project` makes PostHog's consent screen render its single-project picker, and self-introspection (RFC 7662 — allowed with no `introspection` scope when a token introspects itself) reports the choice back as `scoped_teams`. So the project is a property of the grant. A grant covering a whole organization, or several projects, is **refused at connect time with a message** rather than resolved by picking the first one: filing every future task into the wrong project silently is worse than one clear error, and the scope ask stays at `openid task:read task:write` as a result.

**The real work was the token lifecycle, not the flow.** PostHog issues 1-hour access tokens and 30-day refresh tokens, rotates the refresh token on every use, and enforces reuse protection with a 120-second grace — after which presenting a spent refresh token revokes *the whole token family*. Talyn calls this API from a poll loop, a streamer and the dispatcher, across two instances during every deploy. So the naive version doesn't fail a request; it logs a workspace out of a connection nobody touched. Refreshes are single-flighted twice: an in-process promise map collapses the many-callers-one-instance case with no round-trip, and a **blocking** advisory lock (`posthog-oauth-refresh:<ws>`) covers the deploy overlap — blocking rather than try-lock because the loser must *wait and re-read the rotated pair*, not skip and reuse a spent one. `invalid_grant` is terminal and sets `oauth.reauthRequiredAt` on the row so every surface says "Reconnect needed" and nothing retries a grant that can't come back; a 5xx explicitly does not set it, or a PostHog blip would tell every workspace to reconnect.

**PKCE states live in Postgres** (migration `0040`), not in the process-local Map the older GitHub App flow uses. A lost GitHub state costs a re-click; a lost state here loses the `code_verifier`, which is the thing that makes the returned code redeemable — and a callback landing on the instance that didn't mint it is not hypothetical, it's every deploy. Single-use by construction: the lookup is a `DELETE … RETURNING`, so a replay finds nothing.

Two smaller things worth remembering:

- **The web app must navigate the current tab, not open one.** `lib/openExternal`'s own docs say it: `window.open` is granted only while user activation is live, and awaiting the authorize URL spends it, so a popup would be silently blocked on the Settings screen. The desktop opens the system browser (the user's PostHog session is there) and picks the result up on window focus — which meant `useSystemStatus` had to start re-checking PostHog on focus at all, since until now those credentials could only change from inside the app.
- Switching auth methods **drops the other method's stored credential**. Connecting via OAuth clears `apiKeyEnc`, and saving a key clears the tokens. A leftover encrypted key that a revoked OAuth grant could silently fall back to is a credential the user believes they replaced.

Tests: `posthogOauth.test.ts` (30 cases — PKCE derivation, single-use state, the exchange body, project resolution and its two refusals, the refresh path, the concurrent-refresh collapse, terminal-vs-transient failure, and both legacy row shapes resolving as personal-API-key). See [`docs/CLOUD_PROVIDERS.md`](./CLOUD_PROVIDERS.md) for the module map and [`docs/SETUP.md`](./SETUP.md) §6b for the env pair and the three ways to misconfigure it.

## Session 80 — admin.talyn.dev: the operator console (2026-08-04)

The Debug panel was streaming backend internals **across every account** from inside both customer-facing apps, behind a Settings toggle, maintained in two byte-identical copies. Meanwhile the fleet — hosts, microVMs, goldens — was invisible from the product: `fleetd` binds loopback and is only reachable over the tailnet, and the one endpoint we exposed (`GET /fleet/hosts`) was rendered by nothing. Both problems have the same answer, which is a third browser app that is not the product.

`apps/admin` is a fork of `apps/web`, deployed to **admin.talyn.dev**, gated on the `is_admin` boolean that already existed. It holds fleet operations, cross-tenant product admin, the audit trail, and the Debug panel — which was **moved, not copied**: a zero-diff `git mv`, because its three relative imports resolve unchanged at the destination and a pure rename is reviewable as a move.

**The read surface degrades; the write surface does not.** This is the one decision everything else follows from. The fleet page is the page you open *because* a host is misbehaving, so every read goes through a `probe()` that cannot throw — an unreachable box renders as a row with a reason, and one dead host never takes out a healthy one. Mutations are the deliberate exception: an unreachable drain is a 502, because "the drain probably worked" is how a box stays live through an incident somebody believes they drained. A **stale host is never dialled at all** — registration does not imply reachability, so there is no point burning the timeout to learn what the registry already said.

**The recurring failure mode this console had to design against is an unknown value rendered as a definite one.** A host that never reported a memory budget must not read as 100% full, because the response to that is draining a healthy box. `runsMax: 0` is unknown, not zero-capacity. A Go zero-value timestamp is "never", not 01/01/0001. An empty table and a failed request must never look the same — "no hosts have reported" is a fact about the fleet, "we couldn't reach the backend" is a fact about us, and an operator may go and restart something on the strength of confusing them. That is `offlineBanner.test.tsx`'s lesson with much higher stakes, and it recurs at three layers: the access gate, the query hook, and every table.

**Mutations are a stack of small specific refusals, not a permission model.** There is one operator, so a roles table would be a model nobody administers. Instead: a reason (persisted verbatim — a gate that drops the value is theatre), a self-mutation guard, confirm-by-typing-the-target's-email, a last-admin check inside the transaction, and `TALYN_ADMIN_GRANT_ENABLED` defaulting to **off** so a stolen operator session can read and comp — bad, but auditable and reversible — and cannot mint a second operator. Guard *order* is load-bearing and tested: exists → not-self → deploy-permits → confirm, because checking confirm first lets someone probe for accounts by watching which error came back.

The audit log (`admin_audit_log`, migration 0039) has two write shapes because the two side effects have different rollback stories. A remote call cannot be rolled back, so the row is written as `pending` **before** dialling and settled after — if the backend dies mid-call the trail still says "we were about to drain hetzner-64", which is the only question anyone asks afterwards. A local mutation commits with its audit row or not at all. No FK on `actor_id` and a denormalised `actor_email`, so the trail outlives an account wipe and still names a person.

**One read is audited**: fetching another tenant's task transcript, which is behind a click rather than loaded with the page. Auto-fetching would fill the log with accesses nobody chose to make and bury the ones somebody did.

Two things surfaced that nothing had ever shown before. **Orphan runs** — a microVM live on a host with no task behind it — are invisible from either side alone, because the fleet's run store is in-memory and dies with the process while a task row cannot see a run we never recorded. And `FleetClient` had been recording **nothing** to the debug bus, a gap only visible once something made fleet calls per pageview.

Also fixed in passing: `routes/debug.ts`'s category allowlist omitted `db` and `webhook` while the panel had chips for both, so clicking either silently returned the *unfiltered* stream.

Left deliberately undone: `fleet_hosts` holds one snapshot per host, not a time series, so the incidents page reports counters cumulative since each host's last `fleetd` start rather than a rate. The page says so. A real trend needs either Prometheus scraping `/metrics` over the tailnet or an append-only samples table, and neither is worth it for one box.

## Session 79 — The self-hosted fleet becomes reachable (2026-07-31)

The `selfhosted` provider merged in #22 was **dead code**: `packages/backend/src/index.ts` registered only PostHog Code and Claude Code, so `getCloudProvider('selfhosted')` returned null and no dispatch path could reach it. It is now registered behind `FLEET_ENABLED`.

**Unregistered is a stronger off than a runtime branch.** With the flag unset the provider is absent from the registry entirely — nothing behaves differently from before, and the failure mode of forgetting the flag is "the feature is missing", not "a task went somewhere unexpected". A workspace also needs fleet credentials configured before the provider accepts anything, so the flag alone changes nothing for any existing workspace. `fleetRegistration.test.ts` pins the gate, which is otherwise a single `if` in boot code that nothing covers — exactly the shape that gets dropped in a refactor and noticed in production.

**The GitHub token wiring was already done** — #22 fetches it fresh per dispatch via `githubService.getAccessToken` and sends it in the run payload. It goes backend → fleetd only; the fleet's credential proxy injects it host-side and it never enters the microVM. Checked that `getAccessToken` is synchronous, because an un-awaited promise there would have serialized as `{}` and failed as an auth error rather than a type error.

On the fleet side (`Gilbert09/talyn-fleet`), the credential proxy's `/ghapi` route had been attaching that token to **any** `api.github.com` path. Per-run socket isolation meant an agent could not reach another run's credentials, but it could spend its own on merging a PR, dispatching a workflow, editing repo settings, or installing a webhook or deploy key. It is now bounded twice — an allowlist of the endpoints the three task types need, and the repo the run was dispatched for — both checked before the credential is attached, so a refused call never spends the token.

That is the sixth bug this project has had of one shape: **a check that passed every time anyone looked at it and was wrong anyway.** Teardown that could not detect a leaked VM, wedge detection that killed healthy runs, a deploy check verifying a previous generation's image. `talyn-fleet/docs/HANDOFF.md` now leads with that pattern, because the instruction it implies — write the test that proves your check can *fail* — is the most transferable thing the project has produced.

## Session 78 — The web app ships, and the analytics that were lying about it (2026-07-31)

`apps/web` went from the Session 76 placeholder to **live at app.talyn.dev**: panels ported, Vercel project created, `deploy-app.yml` green. The Vercel secrets were renamed along the way — `*_WEB` is the marketing site, `*_APP` is the application — because the two had been sharing `VERCEL_PROJECT_ID` and a mis-sequenced rename would have deployed the app over www.talyn.dev.

Most of the session's bugs were things that compiled, typechecked, and passed tests while being **wrong in a browser**, which is the failure mode a fork invites:

- **`usePanelUrlSync` raced itself.** Two effects, one commit, the same stale snapshot — clicking Merge Queue landed you on My PRs. Rewritten as a single effect that compares against `last.current` to decide *which side* changed. (The mutation test for this hung vitest in an infinite loop, which is its own kind of proof.)
- **`window.open` after an `await` is a popup block.** The GitHub App install flow now opens the tab synchronously and assigns `location.href` once the URL resolves.
- **`??` doesn't fall through on empty strings**, so a blank env var shipped `app_version: "web/"`. Build SHA resolution now filters on non-blank.
- **Dev CSP was missing `127.0.0.1`** (it had `localhost`), so the app hung on the boot screen behind an opaque "Failed to fetch".
- **The nightly was broken by the `@talyn/client` split** — `nightly.yml` and `publish.yml` built `@talyn/shared` but not the new package. The nightly caught it; the next stable release would have hit the same wall.

**PostHog identity needed web-specific handling, twice.** The desktop detects a fresh login by watching `userId` go null → set, which works because its OAuth runs in the system browser and the app never reloads. On web the redirect is a full page navigation that destroys exactly that transition, so `logged_in` was never captured at all — now a `talyn:pending-login` sessionStorage marker survives the hop. Separately, the identify effect also runs before auth resolves; treating "not known yet" as "signed out" meant `posthog.reset()` on **every page load**, churning the anonymous `distinct_id` and starting a fresh replay session each time.

**"We can't reach the backend" was being reported as "GitHub OAuth isn't configured."** `useGithubConnection` caught every failure — including *there is no network* — and recorded `{ configured: false }`, which the banner renders as an alarming, actionable-looking, and entirely wrong instruction to go set `GITHUB_CLIENT_ID`. A transport failure means we never got an answer; it is not an answer. `ApiNetworkError` now short-circuits to an offline banner and the GitHub rows are suppressed rather than shown stale. Fixed on both clients.

**The merge queue never told analytics it merged anything.** Chasing "the PR merged tile shows nothing merged, which isn't true" found the tile was reporting its event honestly — `pr_merged` fired *only* from the desktop/web merge button, so every merge the queue performed, the product's headline feature, was invisible. 19 events in 30 days, most days literally `0`. The executor now captures it, both paths carry a `source` property (`merge_queue` | `manual`), and the tile that hid the remaining signal under a shared linear axis (merges 1–8/day against fix runs up to 99/day) got dual Y axes. Desktop events also now carry `client: 'desktop'` to match the web app's `client: 'web'` — without it a client breakdown reads "web vs blank" and every desktop event stays unattributed.

## Session 77 — The external merge gate decays instead of needing a restart (2026-07-30)

trunk.io was switched off for `posthog/posthog` and the queue kept submitting PRs to a merge system that no longer existed. The cause was one line of ranking in `repoMergeGate.ts`: `if (cached?.confirmed) return 'confirmed'` sat *above* the TTL check, so a gate learned from an observed 405/403 was sticky for the life of the process. `clearExternalMergeGate()` existed for exactly this case but was unreachable — it only fires after a **successful direct merge**, and a confirmed gate never attempts one (`decideCleanPath` routes straight to `submit_external`). The only cure was a Railway redeploy.

**Every reading now expires and must re-earn itself from a fresh probe**, decaying one confidence level at a time: `confirmed` → (probe finds no rule) → `suspected` → (probe finds no rule) → `null`, with any observed refusal jumping straight back to `confirmed`. `PROBE_TTL_MS` / `CONFIRMED_TTL_MS` are 5min (down from a 1h TTL that `confirmed` ignored anyway); the submit-label cache keeps its own 1h constant, since repo labels are not what goes stale here.

The step down to `suspected` rather than straight to `null` is load-bearing. The probe hits `/repos/{o}/{r}/rules/branches/{b}`, which reports **rulesets only** — a classic protected branch, or a repo whose rulesets the App can't read, gates merges while probing clean. Dropping to `null` on that evidence would resume doomed merges every window. `suspected` is the right landing spot: it lets the queue try exactly one direct merge, which either lands the PR (firing the clear path that was previously unreachable) or re-confirms the gate. A probe that *throws* never decays anything — a failed call is not evidence.

Worst case is now ~10min to fully un-gate a branch with no restart, and usually faster: the first `suspected` evaluation merges and clears it outright.

**Still manual after the gate clears**: entries already parked in `awaiting_external` via the `comment` door land in `blocked_manual` ("the external merge queue never picked up the submit command") once the pickup grace expires, and R5c only un-sticks an `external_gate` block when the provider is seen *actively holding* the PR — which a switched-off queue never will. Those need a re-queue (`SELECT * FROM merge_queue_entries WHERE status='awaiting_external' OR blocked_code='external_gate'`). **Related sharp edge, not fixed here**: door 1 of the submit ladder is the provider's instruction comment *on the PR*, and those comments outlive the queue — so a `suspected` gate on a repo with stale trunk comments can still post a dead `/trunk merge` instead of falling through to the merge.

Tests: `externalMergeQueue.test.ts` gains a `gate decay` block on fake timers covering the full ladder, the still-gated hold, mid-decay re-confirmation, suspected→null on its own, and the failed-probe hold.

## Session 76 — Groundwork for a browser app (app.talyn.dev) + cross-platform desktop (2026-07-29)

Scoping "what would it take to run Talyn in a browser" turned up a stronger reason to do it than the browser itself: **`publish.yml` ran on `macos-latest` only**, and marketing's download button resolved a `.dmg` and nothing else — so Windows and Linux users could not use Talyn at all. Four preparatory pushes; the `apps/web` fork itself is not started.

**The paywall was opt-in and nobody knew.** `routes/tasks.ts` keyed its exemption off a *missing* `X-Talyn-Client-Version` ("legacy client, can't render the upgrade flow"). The desktop renderer is the only sender in the repo, so `packages/cli`, `packages/mcp-server`, and plain `curl` bypassed both the 3-active-task limit and the 3-PR merge-queue cap. Silently: no error, no log, no metric, and no `UpgradeModal`, so the funnel read as "these users just don't convert". `POST /pull-requests/:id/merge-queue` was worse — its `else` branch called `armQueue()` with no gate at all, uncapping a subsystem that spends cloud-provider tokens per fix attempt. New `services/billing/clientGate.ts` is **fail-closed**: exempt only for a bare `X.Y.Z` below that gate's floor (`0.2.3` tasks / `0.2.9` merge queue — the releases that shipped each paywall UI, so a v0.2.5 build correctly renders a task 402 but not a merge-queue one). Missing, `dev`, junk, and the namespaced `web/<sha>` form all enforce. Every exemption fires a `billing_paywall_bypassed` PostHog event, so the "remove once clients have aged out" note is finally measurable. **The CLI and MCP server are now enforced** — they surface the 402's human-readable message.

**Windows + Linux desktop builds.** `electron-builder` had declared `win: [nsis]` and `linux: [AppImage]` all along. Both `publish.yml` and `nightly.yml` now share one job shape: a `version` job resolves the version ONCE and fans it out (three legs each computing "next patch above the latest release" would race), then the **macOS leg runs alone** because it creates the Release and the tag, and only then does a `windows-latest`/`ubuntu-latest` matrix upload into it. The chaining is load-bearing — parallel races three electron-builder processes to create the same release, and `needs:` means a Windows failure can't take down a macOS release that already published. Nightly gets the other platforms too: the channel picker maps to `allowPrerelease`, so a nightly-channel Windows user with no Windows asset gets a *broken* updater, not a skipped one. **Windows ships unsigned** (SmartScreen warns) pending an EV cert. Marketing's `DownloadButton` sniffs the OS after mount — never during render, the server has no `navigator` — and CTA copy carries a `{platform}` token so the voice stays in `lib/content.ts` while the OS name stays a runtime fact.

**`packages/client`.** `lib/api.ts` was 1,132 lines of backend contract living inside the Electron app; a second front end would have forked it, and two copies drift. Moved to `@talyn/client`, with hosts calling `configureApiClient({ baseUrl, clientVersion, getAccessToken, recoverSession })` — the refresh-stampede dedupe stays in the package (transport concern), the "is this session really dead?" judgement stays with the host (only it knows its auth provider). The desktop's `lib/api.ts` is now ~50 lines of glue plus `export * from '@talyn/client'`, so all ~40 importers were untouched and git scored it as a rename. Also fixed the WS for backgrounded tabs, which a minimised desktop window needs too: `bindLifecycle` gained `visibilitychange` + `pageshow`, and waking on an apparently-`OPEN` socket now pings instead of returning early (after a freeze, "open" is exactly what a half-open socket looks like). Browsers throttle hidden-tab `setInterval` to ~1/min and freeze it for a bfcached page, so the 25s heartbeat *cannot* keep a background socket honest — accept the drop, make the return fast.

**Browser-origin surface** (inert until `app.talyn.dev` exists). `services/originPolicy.ts` extracts the CORS/WS allowlist out of `index.ts` so it's testable without booting the server — **exact string match, never a pattern**, since a prefix rule is how `https://app.talyn.dev.evil.com` gets in. A rejected origin now denies by omitting the header (`cb(null, false)`) rather than throwing a **500** that read as "the backend is broken"; `credentials: false` (Bearer-only API — makes CSRF-immunity structural); `maxAge: 86400`, because the non-safelisted client-version header preflights *every* request. The `null`-origin concession for the packaged renderer's `file://` handshake is forgeable by any page via a sandboxed iframe — harmless while WS auth is a first-frame Bearer JWT, a live cross-site hijack the day anything moves to cookies — so it now sits behind `TALYN_ALLOW_NULL_ORIGIN_WS`. `services/webApp.ts` owns `WEB_APP_URL` (env-only, boot-validated, https-or-localhost); `webAppUrl()` refuses any path that isn't single-slash-relative, because it is the GitHub App callback's redirect target and an open redirect there turns a login flow into a phishing hop. That callback now ends per-client — browser → 302 to `/settings?github=…`, desktop → the close-this-tab page — decided by the Origin recorded server-side when the state was minted, never by a request parameter.

**Also added a per-USER rate limit** after `requireAuth`. IP-keying alone gets both directions wrong once a browser client exists: an office behind one NAT egress shares a bucket it didn't individually fill, while a runaway user on a home connection never touches it. The per-IP ceiling was deliberately **not** raised — it bounds unauthenticated work, and the expensive path it guards is the legacy HS256 branch in `verifyTokenAndGetUser`, which makes an outbound Supabase call per attempt.

**The spike, and what it changed.** Before forking anything, a throwaway Vite app ran the **real** `@talyn/client` (aliased to its source) in Chrome against the local stack. Three results, two of which contradicted the plan:

- **OAuth without a popup: PASS.** Full-page `signInWithOAuth` (no `skipBrowserRedirect`) + `detectSessionInUrl: true` → `provider: github`, PKCE verifier in localStorage, `window.opener === null`, `?code=` consumed and stripped. The desktop's `openExternal(data.url)` fires after two `await`s, so its `window.open` fallback has lost user activation and is popup-blocked — silently, on the sign-in screen.
- **`define` of `process.env.*` does NOT work in Vite dev.** Vite's entries are *"defined as globals during dev and statically replaced during build"*, so the plan's "mirror webpack's EnvironmentPlugin" approach serves the dev browser an unsubstituted expression that throws on the missing `process`. `apps/web` uses `import.meta.env.VITE_*`.
- **Background-tab WebSocket: PASS, ~13 minutes hidden, zero drops**, client and server agreeing (no reconnect logged, backend's last WS event is `connected`, one `ESTABLISHED` socket throughout). The feared false-positive — a throttled heartbeat tripping `awaitingPong` and forcing reconnect churn — did not occur; a throttled tick still sends its ping and still clears on the pong. The recovery-on-wake path added to `packages/client` was therefore **not exercised**; it stays in as defence for sleep/bfcache but is unproven.

**`apps/web` scaffolded.** Workspace member (unlike `apps/marketing`), Vite + React 19, BrowserRouter with real panel URLs, browser PKCE `AuthProvider`, `/login` + `/auth/callback`, CSP as a `vercel.json` response header, `deploy-web.yml` (guarded to skip until `VERCEL_PROJECT_ID_WEB` exists — a **different** Vercel project from marketing's, or a push would overwrite www.talyn.dev). `routes/Shell.tsx` is a placeholder proving session → REST → WS end-to-end; the panels themselves are still to be ported. Per Tom's call this is a deliberate **fork** of the desktop renderer — features get built twice — but the backend contract is not forked: both import `@talyn/client`.

`packages/client` now ships **dual-format**. Rollup can't statically see the re-exports `tsc`'s CJS output emits as `Object.defineProperty(exports, …)` getters (Vite: *"configureApiClient is not exported"*), while the desktop's jest suite still needs CJS — so `dist/cjs` + `dist/esm` behind an `exports` map, with a one-key `package.json` in each so Node doesn't misparse the ESM output.

**Still open**: porting the panels (~18k LOC), and creating the Vercel project. See [`docs/ROADMAP.md`](./ROADMAP.md).

## Session 75 — Read trunk's state off its COMMENT, not its labels (2026-07-29)

Same day as Session 74, from live use: seven PostHog PRs sat in the merge queue reading **"Needs you — Talyn posted the merge queue's own submit command and the queue never picked it up"**, while trunk was demonstrably testing every one of them (#74552's `/trunk merge` from `talyn-app[bot]` even carried a 👍 from trunk).

**Root cause: the label channel is not the signal.** Session 74 read trunk's state exclusively from labels (`trunk-queued` / `trunk-testing` / …), which are optional in trunk's configuration. On posthog/posthog:

- #74552 ran a full trunk test cycle with **no queue label ever applied** (its whole `labeled` timeline is one `stamphog`), and 6 sibling PRs were the same.
- PRs merged hours earlier still carried a stale `trunk-testing`.

So "no label" was read as "trunk ignored our comment", and `decide` blocked the entry (`blocked_manual`/`external_gate`) after the 10-minute grace window — sticky until a push or a requeue.

**The reliable channel is trunk's own PR comment**, which it keeps as ONE comment and **edits in place** through the lifecycle. Captured verbatim off 100 recent PRs: instruction + submit checkbox → `✨ Submitted to Merge by @x` → `⏳ Waiting to start tests` → `🧪 Running tests on this pull request (testing on PR #x)` → `👍 will be merged soon because tests have passed` → `😎 Merged successfully`, with `🚫 removed from the merge queue because it was pushed to by @x`, `❌ could not start testing because there was a merge conflict`, and `⚠️ The required check … has failed` for the failure paths. Crucially, every edit is an `issue_comment` webhook — an event Talyn already processes — so the state arrives **free and in real time**.

- **Parser** — `packages/shared/src/externalMergeQueue.ts`: `externalQueueStatusFromComment(s)` maps those bodies to `ExternalQueueState`, with the submit checkbox (`- [x]` / `- [ ]` between trunk's `Start/End PR Submit Checkbox` markers) as the fallback when there's no status line. Two new states: **`not_submitted`** (the box is untouched — trunk genuinely does NOT have the PR, the only honest basis for the "never picked it up" block) and **`rejected`** (trunk says it *cannot* merge this PR — e.g. a stacked PR — which no fix run or resubmit can move, so it blocks manually). `ExternalQueueStatus.label` became `source` + `evidence`, so a tooltip can quote trunk's own sentence. Identification is deliberately narrow: trunk's *other* comment (Test Analytics) is by the same bot, on the same host, and full of the word "failed" — only the `/merge-queue/` link path and the markers tell them apart.
- **State cache** — `services/externalQueueState.ts`: webhook-fed (`webhookWorker` hands every `issue_comment` body to it) with a REST backstop for a cold cache. The merge-queue executor asks for it only when a gate exists AND the entry's fate depends on the answer, with a staleness bound matched to how fast the answer can change (`externalStateMaxAge`): 60s while waiting for trunk to say anything at all, 10min once it IS working the PR (that's purely a missed-delivery backstop). In practice this costs ~0 extra GitHub calls.
- **`decide`** — the comment channel now outranks labels everywhere (`externalQueueOf(pr, ctx)`). "Not picked up" requires the provider *saying* so past the grace window, rather than the absence of a label. New **R5c**: an entry blocked on the external queue that is now *observed* being held by it (`isExternalQueueHolding`) goes straight back to `awaiting_external` — which is what un-stuck the seven live PRs on deploy, with no requeue.
- **Persisted state** — `merge_queue_entries.external_state` / `external_state_at` (migration `0037`), written whenever the provider's state MOVES. Drives the entry timeline, survives a restart, and reaches the desktop as `mergeQueue.external.state` so the queue cell renders "Queue: testing" on a PR with no labels at all. `PRStatusPill` and `isReadyToMerge` prefer it over labels too.
- **Latent bug found by the same corpus**: `externalQueueInstructionFromComments` required trunk's `<!-- Trunk Merge -->` marker, which trunk DROPS once it rewrites the comment — including in the post-ejection body that re-offers `/trunk merge`. Door 1 was therefore unavailable on exactly the resubmit path the queue exists for; it now identifies the comment structurally.

Tests: 40 new cases pinned to the verbatim trunk bodies (`externalMergeQueue.test.ts`), `externalQueueState.test.ts` (cache/backstop/staleness policy), 11 new `decide.test.ts` cases for the comment channel + self-heal, and a `webhookWorker.test.ts` case proving a comment edit populates the cache with no GitHub call.

## Session 74 — External merge queues: submit to trunk.io instead of failing (2026-07-29)

posthog/posthog moved `master` behind **Trunk Merge Queue**. A repo-level ruleset ("Trunk merge", active since 2026-07-22, enforcement flipped 07-28) adds `update`/`creation`/`deletion`/`non_fast_forward` rules to the default branch and exempts **only three GitHub Apps** (trunk-io is 120106); `current_user_can_bypass: never`. So Talyn's merge PUT 405s with "Cannot update this protected ref" — for every PR, forever.

Session 71's `external_gate` terminal block (added a week earlier) stopped the doomed retry loop but left every queued PostHog PR parked in `blocked_manual`. This session makes the queue **do the valuable half**: get the PR green, then hand it to the system that owns the branch, track it there, and take it back if it's ejected.

**How PostHog's PRs actually reach trunk** (verified off PR #74353's timeline): the author enables GitHub's native **auto-merge**, and ~30s later `trunk-io[bot]` labels the PR `trunk-not-ready` → `trunk-queued` → `trunk-testing` → `trunk-tests-passed` → merges it (42 min end to end). Labels are the *only* channel trunk reports on; there is no API.

- **Detect the gate** — `services/repoMergeGate.ts`. `'suspected'` from a cheap REST branch-rules probe (`GET /repos/{o}/{r}/rules/branches/{b}`, no admin scope, no GraphQL points, cached 1h): it sees an `update` rule but *not* bypass actors, so it can't tell "gated" from "we're exempt". `'confirmed'` is learned from an observed 405 and is sticky for the process (peer of `repoSigning.ts`'s `markSigningRequired`). Only a confirmed gate skips the direct merge; a suspected one still tries it once and lets the answer settle it. A merge that succeeds clears the mark.
- **Submit instead of merge** — `services/externalQueueSubmit.ts`, shared by the pipeline and the desktop Merge button. Door 1: arm GitHub auto-merge (what PostHog humans do; no new App permission). Door 2: apply the repo's submit label (`trunk-merge-queue-submit` / `trunk-merge`, only if the repo defines it). Door 2 is **not optional** — GitHub refuses to arm auto-merge on a PR that is already immediately mergeable ("clean status"), which is exactly the state a gated PR reaches once its checks pass, so without it the readiest PRs would be the unsubmittable ones. Needs the App's `issues: write`.
- **Track + recover** — new entry status `awaiting_external` (+ `submit_attempts` / `external_submit_via` columns, migration `0035`). `decide` R5b waits while trunk reports a live state, still remediates a settled blocker underneath it (trunk holds a conflicting PR at "not ready" forever), and on **ejection** (`trunk-failed` / `trunk-pending-failure`) requeues → fixes → resubmits, bounded by a per-head submit budget that self-heals on a new push. `trunk-cancelled` is deliberately terminal (`blocked/external_queue_rejected`) — someone pulled the PR out on purpose. A Talyn-armed auto-merge is always disarmed on the way into a blocked state, so a rejected PR can't quietly re-enter the queue.
- **No double queueing** — a gated (repo, base) group is always evaluated **eagerly**, whatever the workspace's `mergeQueueMode`: trunk batches and orders merges itself, so serializing behind our own head would add its whole ~40min cycle to every PR in the group.
- **Labels are now tracked** — added to the PR GraphQL selection, `PRMergeableSummary`, and `summaryToJsonb`; the `pull_request.labeled/unlabeled` webhook patches them straight from the payload (no GitHub fetch) and emits `pr:snapshot`, which is what drives the queue's reactivity. Shared vocabulary + mapping live in `packages/shared/src/externalMergeQueue.ts`.
- **Desktop** — the Merge button submits and toasts "Submitted … to the merge queue" (the route answers `{ merged: false, submitted: true }`); the queue cell renders "Queue: testing" etc.; `PRStatusPill` shows the provider's state on any PR carrying its labels, ranked above every open-state verdict ("Ready" is a lie on a branch only trunk can merge).

Tests: `externalMergeQueue.test.ts` (label vocabulary incl. `(bisection)` variants, gate probe, submit ladder), 30 new `decide.test.ts` cases, 8 pipeline cases in `mergeQueue/evaluator.test.ts`, rewritten webhook label cases. **Not** ported to the dormant v1 processor — it stays the rollback target as-is, so a `settings.merge_queue_engine = 'v1'` rollback also reverts to "can't merge PostHog PRs".

**Two corrections the same day, both from live use:**

1. **A gated branch reports `BLOCKED` for every PR.** Queueing a fully-ready PostHog PR started a cloud fix run instead of submitting it. GitHub reports `mergeStateStatus = BLOCKED` for *every* PR on a branch whose ruleset forbids ref updates — all 20 most-recently-updated open PRs on posthog/posthog came back MERGEABLE + BLOCKED, approved ones included — and `queueBlocked()` counted that as a fixable blocker, so decide never reached the submit path. `decide` now uses a gate-aware `queueBlockedFor(pr, ctx)`: with a gate, a bare BLOCKED *is* the gate. Same root cause hid the desktop Merge button and emptied the "Ready to merge" bucket on that repo; both now accept "held only by branch protection".

2. **Auto-merge is NOT trunk's submit door** (the original design's primary). The inference came from #74353's timeline — auto-merge armed at 20:45:35, `trunk-not-ready` 30s later — but trunk's *own* comment on every PR says: "To merge this pull request, check the box to the left or comment `/trunk merge` below." Comment **edits** don't appear in a timeline, so what actually happened is the author ticked trunk's checkbox; the auto-merge correlation was coincidence. Confirmed live on #74354: Talyn armed auto-merge, trunk ignored it entirely. The submit ladder is now **comment → label → auto-merge**: door 1 reads the provider's own instruction comment off the PR (`<!-- Trunk Merge -->` + the offered command) and posts that command; auto-merge drops to last, where it still serves GitHub's *native* queue. Since a posted command leaves nothing re-readable on GitHub, `external_submitted_at` (migration `0036`) + a 10-minute grace window distinguishes "trunk hasn't labelled it yet" from "trunk ignored us" — the latter blocks with an actionable reason rather than re-posting the command. **Open question**: whether trunk accepts `/trunk merge` from a GitHub App at all; if it doesn't, the block reason says so and a human ticks the box.

## Session 73 — Revive idle-finalized cloud tasks when their remote run resumes (2026-07-22)

A PostHog Code run that goes idle waiting on CI/review sits in `in_progress` on PostHog's side forever, so `maybeFinalizeIdle` (`services/posthogCode/poller.ts`) optimistically completes the local task after `IDLE_FINALIZE_MS` of no `updated_at` movement. But when the wait clears the run resumes — and the local task was already `Done`, never to be re-polled (the generic cloud poller only loads `in_progress`).

Fix: an **idle-finalized task is now a revival candidate**.
- `maybeFinalizeIdle` stamps a generic `metadata.reviveEligible: true` when it optimistically completes an idle (remote-still-`in_progress`) run.
- The generic cloud poller (`cloudProviders/poller.ts`) now loads `in_progress` tasks **plus** `completed` tasks carrying `reviveEligible` whose `completedAt` is within a 24h `REVIVE_WINDOW_MS` (ceiling for a legitimate suspension; past that the remote sandbox is abandoned). The jsonb-containment flag keeps this set tiny — genuinely-completed tasks (remote reached a terminal state) never carry it. `CloudTaskRow` gained `status` + `completedAt`.
- PostHog `reconcile` gained a `maybeRevive` branch (throttled to `IDLE_RECHECK_MS` per task): if the remote run is non-terminal **and** its `updated_at` has advanced past `completedAt` (idle keepalives don't bump `updated_at`, so a still-idle run never trips it → no revive/finalize ping-pong), the task is flipped back to `in_progress` (clearing `result`/`completedAt`/`reviveEligible`) and falls through to normal reconcile. Once the remote run is genuinely terminal, the flag is cleared so it stops being a candidate.

Claude Code needs none of this — its `pause_turn` is already kept non-terminal, so a paused session stays `in_progress`. Tests: `posthogCodePollerRevive.test.ts` (revive/idle/terminal/throttle) + a revival-candidate WHERE-clause case in `cloudPollerEgress.test.ts`.

## Session 72 — Merge queue v2 runaway: thousands of duplicate fix runs (2026-07-17)

Live incident: the queue dispatched thousands of duplicate "Get `<ref>` mergeable (merge queue)" `pr_response` runs against `posthog/posthog` (e.g. #71167 got runs at 1h → 3× at 44m → 24m). Two compounding bugs in v2:

- **Bug 1 — the fix budget reset on the queue's OWN commits (the re-fire loop).** A "get mergeable" fix run *pushes commits*, changing the head SHA. `decide` **R2** treated any head-SHA change as "fresh external code → fresh budgets" and zeroed `fixAttempts` (Session 71 item A's "reset on every push" self-healing mechanic). So for any PR the agent can't actually land (needs review, unfixable CI), `MAX_ATTEMPTS` could never bite: fix → push → new head → reset → fix … forever. **Fix**: R2 now distinguishes head changes authored by an in-flight, unaccounted fix run (`fixTaskId !== null && !fixTaskAccounted`) from genuine external pushes. Our own pushes take the new `adopt_head` action (advance the head pointer, keep the budget so R8 still accounts the attempt); only external pushes `reset_budgets`. The cap bites after `MAX_ATTEMPTS` real runs; a human push after that still self-heals.
- **Bug 2 — the task was created BEFORE the entry was claimed (the concurrent burst).** `fireFixRun` called `createCloudTask` then did the CAS that sets `fixTaskId`; the only dedup guard is `fixTaskId`, unset until after the task exists. With no per-group lock (removed for pool-starvation reasons — `evaluator.ts` comment), a webhook burst / cross-replica overlap ran N evaluations that all read `fixTaskId=null`, all dispatched, and only one won the CAS — the rest were live orphans (the 3-at-44m). The evaluator comment claiming "fix-run dispatch dedupes via the shared task guards" was false. **Fix**: on `casLost`, `fireFixRun` now cancels its just-created task via `cancelUndispatchedFixTask` (marks `cancelled` while still `queued`/`pending`). Since `createCloudTask` inserts `queued` and the scheduler dispatches async on its next tick, the loser's cancel lands before dispatch → the vendor run never starts. Net: exactly one active fix run per fire, regardless of concurrency.

- **Containment (ops)**: `packages/backend/scripts/cancel-runaway-merge-tasks.ts` — dry-run by default (`EXECUTE=1` to mutate), scopes strictly to active `pr_response` tasks titled `Get … mergeable (merge queue)`, cancels each like `POST /tasks/:id/stop` (best-effort remote PostHog cancel + mark cancelled). Emptying the v2 queue (`UPDATE merge_queue_entries SET status='removed' WHERE status NOT IN ('merged','removed')`) stops all firing on its own — entries are authoritative; `pull_requests.merge_queued` is only a downstream mirror. Rolling `merge_queue_engine` back to `v1` is NOT a safe stop (v1 has its own fire-forever history; there's no "off" value).
- **Tests**: `decide.test.ts` — new "a head pushed by our OWN fix run does NOT reset budgets" block (adopt-while-active, account-at-cap, still-reset-on-external-push). All 130 mergeQueue tests green.

**Follow-up — Bug 2 upgraded to claim-first (middle-ground).** `fireFixRun` now CLAIMS the entry via CAS (`status→fixing`, `fixTaskId=null`, event `fix_run_claimed`) **before** creating the cloud task, then creates and LINKS it in a second CAS (`fix_run_fired`). N concurrent cross-replica evaluations racing at the same entry `version` collapse to exactly one claim — the losers bail before `createCloudTask`, so no duplicate is created (vs the previous create-then-cancel). A `TaskLimitError` rolls the claim back to `queued` (burns nothing). A crash between claim and link leaves the entry `fixing`+null; the existing 120s reconciler sweep re-evaluates it and `decide` (unchanged — reads null `fixTaskId` as no active run) re-fires — natural recovery, no wedge, no migration. `cancelUndispatchedFixTask` is retained as the backstop for the rare sub-second late-eval that re-claims between our claim and link. Chosen over "full" claim-first (a `decide` hold on the claimed-but-unlinked window) because that needs a new timestamp column — `touchEvaluated` resets `lastEvaluatedAt` on held evals — and has a worse failure mode. Tests: `evaluator.test.ts` — claim-before-create ordering, task-limit revert, half-claimed crash recovery (133 mergeQueue tests green).

## Session 71 — Merge queue v2: event-driven rebuild (cutover LIVE; v1 kept as rollback)

Full rebuild of the merge queue, replacing the 10s-poll processor (a 1,217-line incident-hardened state machine deciding off up-to-90s-stale cached summaries, with terminal `blocked` states and a jsonb state blob) with an event-driven, self-healing pipeline. Shipped as six deploys (A–F below); the audit + design that drove it started from the pain map in the git history (rate-limit freezes d4f7f898/9530633228, the June wedge 120bbbda9c, fix-run churn revert 034c3dbb, draft jam 52ba5dc9).

- **A — pure decision core** (`services/mergeQueue/{types,decide}.ts` + 84-case decision table): every `processHead` branch is an explicit rule over `(entry, PR snapshot, ctx) → actions + verdict`, zero I/O. New semantics: per-headSha budgets that **reset on every push** (the self-healing mechanic; safe from the old cap-evasion trap because a sha change is monotonic), `blocked_manual` reserved for App-permission refusals, `awaiting_review` instead of doomed fix runs for review-gated PRs, `update_branch` (one REST call) before a paid fix run for BEHIND heads.
- **B — schema** (migration `0031`): `merge_queue_entries` (typed columns, CAS `version`, partial-unique active entry per PR, terminal rows kept 30 days) + `merge_queue_events` (per-entry audit timeline) + `settings.merge_queue_engine` flag + backfill from the blobs; route dual-writes membership.
- **C — pipeline** (`mergeQueue/{store,executor,evaluator,triggers,reconciler,legacy}.ts`): new `pr:snapshot`/`pr:checks` domain events from prCache upserts + the check-count fast lane (+ `task:status`) trigger per-(repo,base) group evaluations — trigger-coalesced, per-group advisory lock, 45s timeout, **no global tick/lock/TickGuard** (a hung call stalls one group, never the queue). Executor: verify-live-then-merge, verify-merged recovery, per-head-memoized signing probe, bounded check re-runs, TaskLimit defers burn nothing, legacy WS/blob mirroring for old desktop builds.
- **D — cutover** (migration `0032`): re-syncs entries from the blobs, flips the flag to `v2`; the old processor re-reads it per tick and stands down within ~10s. **v1 code stays in place as the rollback target** (`UPDATE settings SET value='"v1"' WHERE key='merge_queue_engine'`).
- **E — GitHub native auto-merge hybrid** (`githubAutoMerge.ts`): the group head, clean-but-awaiting-CI, gets `enablePullRequestAutoMerge` (expectedHeadOid-pinned; capability probed per repo, 1h cache + sticky learn-from-refusal) — GitHub merges the instant checks pass. Invariants: at most one armed entry per (repo,base); any transition into blocked disarms a Talyn-armed auto-merge first; dequeue disarms synchronously with a `pendingDisarm` reconciler retry; user-armed auto-merges are adopted, never disarmed. Plus `githubService.updatePullRequestBranch` for BEHIND heads.
- **F — desktop**: QueueCell v2 vocabulary (Auto-merge armed / Waiting for CI / Waiting for review / Fixing n/3 / Blocked-self-healing vs Needs-you), detail-sheet "Merge queue" section (budgets scoped to head, Requeue button, audit timeline via `GET /pull-requests/:id/merge-queue/timeline`), REST list decorated with the v2 payload.
- **Deferred — Push G (cleanup, after soak)**: delete `mergeQueueProcessor.ts` + `mergeQueueBroadcast.ts` + the legacy suite, drop `merge_queue_state` (then `merge_queued*`) columns in `0033`, remove the engine flag, switch `countQueuedPrsQuery` to the entries table, update CLAUDE.md's egress examples. **Verify during soak** (flagged live-API behaviors implemented defensively): the exact `expectedHeadOid`-mismatch and "clean status" error strings, `auto_merge_disabled` payload contents, arm survival across bot-authored fix-run pushes, behavior on GitHub-merge-queue-protected branches, update-branch commits vs required-signatures rulesets. Watch the Debug panel's `merge_queue_reconcile` poller + `merge_queue` event stream and the `merge_queue_events` table.

## Session 70 — Free plan: merge queue capped at 3 queued PRs

- **Rule**: free owners can hold at most **3 PRs in the merge queue** at once (counted like the task limit: across every workspace they own; only `state='open'` rows with `mergeQueued=true`). Unlimited/comped owners uncapped. Enforcement obeys the same `POLAR_*` kill switch and the same legacy-client bypass (no `X-Talyn-Client-Version` header → not enforced).
- **Backend** (`services/billing/entitlements.ts`): the task-gate lock choreography was factored into a shared `withFreePlanGate` (per-owner `pg_advisory_xact_lock`, ownerScope-transaction vs pool-mutex vs pglite-skip — unchanged semantics) now backing both `withTaskLimitGate` and the new `withMergeQueueLimitGate`. `countQueuedPrsQuery` is exported unexecuted for the egress guard (pure count, never ships `lastSummary`). Gate wired into `POST /pull-requests/:id/merge-queue` (enable only; dequeues and re-arms of an already-queued PR are exempt via `excludePrId`). `MergeQueueLimitError` → **402 `code:'merge_queue_limit_reached'`** in the shared `apiErrorHandler`. `GET /billing/status` gained `queuedPrs` + `mergeQueueLimit`. Tests: `routes/mergeQueueLimit.test.ts`, `billingEgress.test.ts`.
- **Desktop**: `maybeHandleTaskLimit` → `maybeHandleBillingLimit` (both 402 codes → UpgradeModal); the merge-queue toggle rolls back its optimistic patch and opens the modal instead of a raw error toast; UpgradeModal pitch now names whichever cap was hit; Settings → Billing shows two free-plan usage meters (Active tasks, Merge queue) via the extracted `UsageMeter`.
- **Marketing**: pricing tiers + FAQ on talyn.dev now say "3 running tasks and 3 queued PRs" / "Unlimited PRs in the merge queue".

## Session 69 — Prod incident: mass logout (auth outage read as invalid tokens) → local JWT verification

- **Incident (2026-07-07 19:33–21:37 UTC)**: every active desktop user was force-logged-out. Chain: Supabase's `/auth/v1/user` hung (~19.5s) → `requireAuth`'s `supabase.auth.getUser(token)` failed → backend answered **401 "Invalid or expired token"** for perfectly valid sessions → desktop `request()` treated any 401 as "session unrecoverable" and ran `signOut({scope:'local'})`. Evidence: Railway HTTP logs (22×401 across 5 IPs/app versions, half taking 19.4–19.8s — a 401 should take ms) lined up to the second with PostHog `logged_out` events. No deploy in the window, no 5xx, no Supabase status-page incident (their Jul 6 "Americas 500s" major incident likely explains the previous day's logouts). A separate overnight logout (Jul 7 02:35, no backend 401s at all) points at the refresh-token rotation race on app restart — mitigated but not fully solved here.
- **Backend — local JWT verification** (`middleware/auth.ts`): access tokens are now verified locally with `jose` against the project's public **ES256 JWKS** (`/auth/v1/.well-known/jwks.json`, cached in memory by `createRemoteJWKSet`) — zero per-request network dependency on Supabase, and a whole class of incident gone. Legacy HS256 tokens still round-trip to `getUser`, but with a 5s timeout. NOTE: `jose` is pinned to **v5** — v6 is ESM-only + needs global WebCrypto (Node 20+); v5 ships CJS builds and works on Node 18 dev machines.
- **Backend — 401 vs 503**: `AuthError` gained an `'unavailable'` code. "Couldn't check the token" (JWKS fetch failure/timeout, Supabase network error/5xx/hang) now maps to **503 + `code:'auth_unavailable'`** (loudly logged — this path was invisible during the incident); only an actual token rejection 401s. The WS handshake closes with 1013 (try again later) instead of 4401 when verification is unavailable. Tests: `authMiddleware.test.ts` (ES256 valid/expired/wrong-key/wrong-claims, JWKS-down→503, HS256 4xx→401 vs network/5xx/hang→503).
- **Desktop — 401 no longer nukes the session** (`lib/api.ts`): on a 401, `request()` runs a **deduped** `refreshSession()` and replays the request once with the fresh token. Sign-out happens ONLY when the auth server explicitly rejects the refresh token (4xx); network failures/5xx keep the session and surface the request error. Tests: `api401Recovery.test.ts`.
- **Desktop — `logged_out` reason instrumentation** (`lib/logoutReason.ts`): the incident's `logged_out` events carried no properties, so forced vs manual logouts were indistinguishable. Sign-out call sites now tag a reason (`manual`, `account_wiped`, `api_401_refresh_rejected`; untagged = `supabase_auto`, i.e. the Supabase client cleared the session itself — the signature of the refresh-rotation race) which `Analytics` attaches to the event.
- **Follow-up candidates**: persist rotated refresh tokens more aggressively around app quit/update-restart (the `supabase_auto` reason will now show how often that race actually fires); desktop toast/banner for `auth_unavailable` 503s.

## Session 68 — Pricing model: free 3-active-task limit, $15/mo Unlimited via Polar

- **Model**: free plan = max **3 active tasks** (`pending|queued|in_progress`) per owner across ALL their workspaces; **Unlimited** = $15/mo or $150/yr. Provider is **Polar.sh** (merchant of record — handles global VAT; chosen over Paddle for DX/instant signup, accepting seed-stage risk). Comping = `plan_override` column set via SQL (`UPDATE users SET plan_override='unlimited' WHERE email='…'`) — never touched by webhooks, wins over the webhook-driven `plan`.
- **Entitlement seam** (`services/billing/entitlements.ts`): `resolveEntitlement` (override → plan), `countActiveTasks` (pure count, egress-guarded by `billingEgress.test.ts`), `withTaskLimitGate` — per-owner `pg_advisory_xact_lock` on the free path only; on routes it rides the `ownerScope` transaction so the lock holds until the insert commits; watchers use `withBlockingAdvisoryLock`; pglite skips the lock (`guardCrossReplica` precedent). Gate lives in `createCloudTask` (all creation paths incl. watchers + `/pull-requests/:id/fix`), plus `assertCanActivateTask` on retry/start/**PATCH-to-active** (the PATCH status path was previously an ungated re-activation hole). `TaskLimitError` → **402 + `code:'task_limit_reached'`** in the now-exported `apiErrorHandler`. Merge queue holds (`waiting`, no attempt burned, no blocked badge); auto-keep skips its tick.
- **Polar module** (`services/billing/polar.ts` + `webhook.ts`): checkout via `externalCustomerId=userId` (comes back on every webhook as `customer.external_id`), hosted customer portal, best-effort revoke on `DELETE /users/me`. Webhook at `/api/v1/webhooks/polar` (raw-body, pre-`express.json`): idempotent via `billing_events` PK insert, order-safe via the `webhook-timestamp` watermark per subscription id, grants on `active|trialing|past_due`, revokes on `subscription.revoked`/terminal statuses, then `emitSubscriptionUpdated` (per-user WS). Schema: migration `0030_billing.sql` (users billing columns + `billing_events`, RLS enabled/no grant).
- **Config**: all-or-nothing `POLAR_*` env group in `validateEnv` (`POLAR_ACCESS_TOKEN`, `POLAR_WEBHOOK_SECRET`, `POLAR_ENVIRONMENT`, `POLAR_PRODUCT_ID_MONTHLY/ANNUAL`; optional `POLAR_SUCCESS_URL`). **Env absent → enforcement OFF** (loud boot warning; deliberate — a paywall nobody can pay would brick dev/self-hosted; doubles as the prod kill switch). Everything shipped dark; flip = config only.
- **Desktop**: typed `ApiError` (status+code) from `request()`; `stores/billing.ts` (status snapshot refreshed on mount/focus/reconnect/WS push + a 3s×2min post-checkout poll burst; `maybeHandleTaskLimit` opens the global `UpgradeModal` on the 402); Settings → **Billing** section (free usage meter n/3, comped/past_due/cancel-at-period-end states, portal button); PR-row task button gets an at-limit tooltip but stays enabled (server is the authority).
- **Flip checklist (config only, AFTER a desktop release ships so old clients don't see raw 402 text)**: Polar production org + $15/mo + $150/yr products, Railway `POLAR_*` vars, register `https://prod.talyn.dev/api/v1/webhooks/polar` (subscription.* events), optional talyn.dev success page. Verify on the Polar sandbox first (checkout → webhook → WS). Tests: `billingEntitlements`, `billingEgress`, `billingWebhook`, `routes/billing`, `routes/tasksCreateLimit`, + merge-queue/auto-keep limit cases.

## Session 67 — Prod incident: Supavisor pool exhaustion → "Talyn can't reach its server"

- **Incident (2026-07-06 08:43–08:57 UTC, repeat of 2026-07-04 13:45–14:06)**: desktop users hit the "Talyn can't reach its server" screen. Root cause chain: `ownerScope` holds an open transaction for the life of every authenticated request → handlers awaiting GitHub calls sit **idle-in-transaction**, pinning Supavisor (transaction-pooler) backend connections → pool exhausts under webhook-hour load (~15 GitHub webhooks/s) → every query queues into `ECHECKOUTTIMEOUT` after 60s FATALs → WS auth timeouts, poll ticks wedged 5–6 min, `/health` DB probe (3s bound) 503s continuously. `statement_timeout` never fired — no statement was running. Recovery required a **manual Railway restart** (dropping the process's connections freed the pinned backends): Railway's `healthcheckTimeout` only gates deploy cutover; it does NOT healthcheck running deploys.
- **Fixes**: (1) `idle_in_transaction_session_timeout: 30_000` beside `statement_timeout` in `db/client.ts` — kills the pinned sessions instead of wedging the service; (2) new `services/dbWatchdog.ts` — bounded `select 1` every 15s, after 8 consecutive failures (~2 min) `process.exit(1)` so Railway's ON_FAILURE policy restarts us (registered on the debugBus poller registry; tests in `dbWatchdog.test.ts`); (3) `restartPolicyMaxRetries` 5 → 25 (watchdog exits are deliberate and the retry budget is per-deployment-lifetime).
- **Ops follow-ups**: `WEBHOOK_TRACE=1` was live in prod and blowing Railway's 500 logs/s cap (logs dropped mid-incident) — flip to 0. Pin the same idle-in-transaction timeout role-level in Supabase (`ALTER ROLE`) as defense-in-depth (startup params may not survive the pooler), and review pooler `pool_size` vs the client `max: 20`. Still open from S66: uptime alerting on `/health`.

## Session 66 — Launch prep: repo rename, release channels, v0.2.0, docs purge

- **Repo renamed** `Gilbert09/owl` → `Gilbert09/talyn` (GitHub App unaffected; 301 redirects keep old clones + shipped auto-updaters working — never reuse the `owl` name). All references, workflow guards, and the electron-builder publish target updated the same push.
- **Stable/nightly update channels**: nightlies stay pre-releases; tagged builds are full releases. New in-app picker (Settings → About, persisted in userData, default **stable**); the marketing DownloadButton prefers `/releases/latest`. Fixed publish.yml to bake the tag version into the build (was shipping the static 0.1.0 regardless of tag) and added `workflow_dispatch` so a stable release is one click in Actions (version optional — auto-next-patch above the highest release). **v0.2.0 shipped** as the first stable release (dual-arch, notarized, verified on the feed).
- **README launch pass** (download pointer, live providers, GitHub App, skills; task-types + daemon/SSH history removed) and **docs purge**: deleted AUTONOMOUS_BUILD / CONTINUOUS_BUILD(-ROADMAP) / DAEMON_EVERYWHERE / SUPACODE_COMPARISON / bootstrap-vm.sh; ARCHITECTURE.md rewritten for the cloud-only system (old decisions kept, marked superseded).
- **Contact email removed** site-wide + desktop (Help → "Report an Issue", crash dialog) — support channel is GitHub issues. Site email capture remains only as non-Mac "get notified".
- Merge-queue follow-ups: fix button enabled for failing non-required checks (`prHasFixableIssues`, manual-only — auto paths unchanged); WS disconnects only reach error tracking after 3 failed reconnects; PR-row actions cleared of the scrollbar; Copy list indents stacked PRs (nested markdown/HTML).
- Notable: signups were **always open** (`TALYN_ALLOWED_EMAILS` is an unset optional gate; `TALYN_ADMIN_EMAILS` only grants admin). `EnvironmentType` in shared types flagged stale (`claude_code` missing, dead `local`/`remote` members) — cleanup candidate. Still open: uptime alerting on `/health`.

## Session 65 — Pre-launch audit + hardening sweep (marketing, desktop, backend)

Full launch-readiness audit (5 parallel audit agents: security, backend scaling, desktop UX, marketing site, docs/gaps), then 24 fix commits landed across three parallel streams. Highlights:

- **Marketing** (6 commits): baked the publishable PostHog key into `lib/analytics.ts` — the Vercel env never had `NEXT_PUBLIC_POSTHOG_KEY`, so `waitlist_signup` events were silently dropped in prod; removed the visible "Template notice" banners from privacy/terms and set governing law to England and Wales; canonical host fixed to `www.talyn.dev` + `robots.ts`/`sitemap.ts`/canonicals; footer Support mailto; PNG/apple-touch favicon fallbacks; FinalCta copy into `content.ts`.
- **Desktop** (8 commits): de-boilerplated the menu (was "About ElectronReact"; Help now talyn.dev + support mailto + Check for Updates); backend-unreachable screen auto-retries with backoff (dev-only `npm run dev` hint); top-level `ErrorBoundary` + `render-process-gone` reload with crash-loop guard; `will-navigate`/`will-redirect` guards + http(s)-only `openExternalGuarded` on all external-URL paths; **analytics/session-replay opt-out toggle** (Settings → Account → Privacy; replay respects it at init); "Get a key ↗" links + scope notes on PostHog/Anthropic credential forms (onboarding + Settings); account-wipe tool gated to dev builds; ipc-example boilerplate deleted end-to-end.
- **Backend** (10 commits): process-level `unhandledRejection`/`uncaughtException` handlers, arity-4 error middleware (was dead code), `asyncHandler`/`wrapAsyncRoutes` on every router; `httpTimeout.ts` fetchWithTimeout on both cloud clients + 120s SSE idle timeout + `TickGuard` on taskQueue; WS-aware graceful shutdown, real `SELECT 1` `/health` (503 while draining), `validateEnv.ts` boot validation (prod requires ≥32-byte base64 `TALYN_TOKEN_KEY` — prod key verified compliant before deploy); **xact-scoped pg advisory locks** (`advisoryLock.ts`) on taskQueue/mergeQueue/autoMergeWatcher/cloudPoller/reconcileSweep ticks + blocking lock on the migrator (xact-scoped because session locks break through Supabase's transaction pooler; pglite passes through — documented); bounded dispatch retries (metadata attempt counter, 10s→10min backoff, terminal fail at 40 ≈ 6h) + per-task try/catch; `trust proxy` + per-IP limits on `/mcp` (300/min) and the API surface (1000/min); **boot sweep re-encrypting legacy plaintext credentials** then deleted the plaintext read fallbacks; environment WS events owner-scoped via new `broadcastToUser` (was a cross-tenant broadcast); `requireEnvironmentAccess` on PATCH, CLI 401 hint fixed, CLI/MCP refuse bearer tokens over http to non-loopback.
- Backend suite 998 green; desktop 154 green; marketing typecheck/lint/build green.
- **Follow-up (same session): merge-queue infinite 403 loop on PostHog/posthog#67815.** Root cause (empirically pinned by contrast with #67814, which `talyn-app[bot]` merged onto the same `master` 8 min earlier): **GitHub refuses App tokens — installation AND `ghu_` user-to-server alike, both "the integration" — from merging a PR whose head has ANY failing check, even an "optional, does not block merge" one a human can merge straight past**; the refusal is `403 Resource not accessible by integration`. #67815's head had exactly one failing optional check; #67814's was fully green. (Ruled out along the way: App/installation permissions — both have `contents:write` + `pull_requests:write`; ruleset bypass — not needed when the head is green; the PR itself — approved and human-mergeable. Also learned: the June 23 user-token fallback only ever helped while the stored token was a legacy classic-OAuth `gho_`; post App-only cutover the `ghu_` retry is refused identically, so the fallback is dead weight except for un-rotated legacy rows.) The queue treated the 403 as a stale-summary rejection and looped `waiting → refetch → clean → re-merge` every tick, forever (a failing *optional* check isn't a queue blocker, so the summary always read clean). Fix: `MergeNotPermittedForAppError` from `mergePullRequest` when every token flavour gets the integration-403; the merge queue lands it as `blocked` with `mergeForbidden: 'failing-checks' | 'hard'` — `failing-checks` (head had a red check) **self-heals**: the 4b gate holds while `summary.checks.failed > 0` and auto-retries the merge once the summary goes green (rerun passed / new head); `hard` (no red check to blame) stays blocked until dequeue/requeue. One-shot `notifyBlocked` with the actionable reason either way. User remedy on such PRs: re-run the failing optional check (queue then merges itself) or merge manually. **Iteration 2 (July 3):** the queue now re-runs the failing checks itself before blocking — `githubService.rerequestFailedCheckRuns` (REST `POST /check-runs/{id}/rerequest`, the API twin of the UI "Re-run" button; routes to whichever app created the check — GitHub Actions, Depot, …) with its own `rerunAttempts` budget capped at `MAX_ATTEMPTS` (3), status `waiting` while the rerun is in flight (step 2b holds on in-flight CI), self-heal merge when green; blocks only on budget exhaustion, no-permission, or no failing check to blame. **Requires the Talyn App `checks: write` permission (currently read-only)** — until granted, the rerequest 403s and the block reason says to grant "Checks: Read & write"; permission investigation confirmed no permission lets an App merge past a failing check directly (the only GitHub-side lever is the ruleset bypass list, which exempts ALL rules — too broad).
- **Still open (owner decisions, from the audit)**: access model for launch (allowlist vs invites vs open signup — no invite flow exists); public repo `Gilbert09/owl` exposure via marketing GitHub links (rename vs drop links); stable vs prerelease update channel (+ Intel-arch nightly gap); `docs/SETUP.md` rewrite (predates cloud-only refactor); error-tracking/uptime alerting on the backend (handlers now log but nothing pages); reconcile-sweep serialization at ~50 workspaces + shared-org GraphQL dedupe; transcript retention; prod PostgREST grant check on the 3 RLS-off tables.

## Session 64 — Run agent skills on a PR via cloud tasks

Users can now run an agent skill (a `SKILL.md`) against a PR with a cloud task, from three sources: the PR's repo (`.claude/skills/*/SKILL.md`, discovered via the GitHub contents API), the user's machine (`~/.claude/skills`, read by Electron main over new `skills:list-local` IPC), and skills saved to the Talyn platform (new workspace-scoped `skills` table, migration `0029` + RLS).

- **Injection point is the prompt** — neither PostHog Code nor Claude Managed Agents accepts skills/file mounts, so the skill content is inlined into `tasks.prompt` by a provider-aware `buildSkillPrompt` (`packages/shared/src/skillPrompt.ts`). The NON-NEGOTIABLE git-rules blocks were lifted out of `prMergeable.ts` into exported `postHogCodeGitRules`/`claudeCodeGitRules` so the mergeable + skill prompt families share them verbatim. Skill content is fenced with an adaptive `~~~~` fence and **never truncated** — one 256KB `SKILL_MAX_BYTES` guard; over it a skill is listed but refused ("too large to run").
- **Backend**: `GitHubService.getDirectoryListing`/`getFileContent` (contents API on `apiRequest` — rate gate + debugBus for free); `services/skills.ts` (repo discovery w/ 10-min in-memory cache + stale-on-error, `bumpSkillUsage` upsert); `routes/skills.ts` (list w/ `SKILL_LIST_COLUMNS` projection — `content` never ships on list reads, `octet_length` for size); `CreateTaskRequest.skill` → `metadata.skill` + fire-and-forget usage bump in `taskCreate`. New `skill_usage` table (workspaceId+skillKey → count/lastUsedAt) drives the picker's "frequently used" ordering. `parseRepoUrl` extracted to `services/repoIdentity.ts` (prMonitor now uses it).
- **Desktop**: Wand2 button on every open-PR row (all three GitHub tabs incl. Reviews — review skills on review-requested PRs are the headline case) → `SkillPickerModal` (hand-rolled search list: frequently-used top, grouped by source, keyboard nav, provider step when the default is "Ask every time") → `runSkillTask` in `useGitHubActions` (mirrors `createPostHogTask`; resolves content by source and links the task to the PR). New Settings → Skills section (`SkillsSettings.tsx`): platform CRUD, local list + "Save to Talyn", per-repo discovered skills w/ refresh. Task detail shows a `Skill: <name>` badge from `metadata.skill`.
- **Tests**: `skillPrompt.test.ts` (frontmatter parser edge cases, fencing, git-rules sharing), `skillsService.test.ts` (discovery/cache/stale/oversize), `routes/skillsRoutes.test.ts` (CRUD + 409 + no-content-in-list projection guard), `taskCreate` skill metadata + usage bump, RLS cross-owner probes on `skills`/`skill_usage`, desktop `skillsLib`/`SkillPickerModal` suites.
- **Immediately available** (follow-up in the same session): skills are prefetched — `lib/skillsData.ts` holds a renderer-side snapshot cache (stale-while-revalidate; a failed refresh never blanks a warm cache), `prefetchSkills` warms local + every watched repo's discovery on workspace load (`useInitialDataLoad`), and `useSkills` renders straight from the cache so the picker opens instantly populated. Prefetch also warms the backend's 10-min repo cache.
- Deferred: PRDetailSheet launch button, `skill:*` WS events, ETag-conditional fetches, PR-head-branch discovery, supporting files for local/platform skills (repo skills get them via the checkout path pointer).

## Session 63 — Webhook-outage postmortem + REST-only close-out backstop

**Incident (July 2, ~08:50–08:58 UTC):** a merged PR (PostHog/posthog#67377) stayed "open" in the UI until a manual refresh. Root cause was NOT the fan-out dedup shipped the day before: Railway logs show a **total inbound-webhook gap** — received-webhook counts per 2-min window went ~1,100 → 327 → 0 ×4 → ~1,050 — while the backend stayed healthy (pollers, SSE, outbound all fine). Nine posthog PRs merged in the gap; none of their `pull_request/closed` deliveries ever arrived (GitHub doesn't auto-redeliver). The safety net (reconcile sweep) didn't catch it because the tick can be **deferred wholesale** when the account's GraphQL budget is in reserve — and the window had rate-limit pressure (inst 140693949's REST search budget exhausted at the same minute).

**Landed — REST-only close-out for deferred sweeps:**
- `prMonitor.sweepClosedViaRest(workspaceId, cache)` — diffs tracked-open rows against the repo's REST open-PR list (`githubService.listOpenPullRequestNumbers`, paginated `/pulls?state=open`), then confirms each candidate with a direct per-PR REST fetch before closing (authoritative state + `merged_at`; guards list-pagination races). Never closes on missing data (failed list/lookup → skip, retry next tick). Spends core REST budget only — zero GraphQL points, which is the whole point: it runs exactly when the GraphQL budget is in reserve.
- `prReconcileSweep` deferred branch now runs it instead of skipping outright; a tick-scoped `RestSweepCache` dedupes across workspaces (N workspaces watching one repo → ONE list call, ONE lookup per closed PR — same principle as `refreshPrAcrossWorkspaces`).
- Extracted `closeTrackedRow` (shared by `sweepClosed` + the REST pass): state/mergedAt/queue-reset write + `pull_request:updated` emit. Egress win while there: the bulk tracked-open select no longer ships `lastSummary` (~2KB × every open row × every sweep); the blob is fetched per actually-closed row (usually 0).
- Debug: deferred-event + pollerTick summaries report REST close-out counts; the REST calls ride the existing `apiRequest` recordHttp funnel.
- Tests: `prMonitorRestSweep.test.ts` (8) — merged/closed writes + broadcast, queue reset, never-close-on-failure (list fail, lookup fail, lookup-says-open), cross-workspace cache dedup, no-op fast paths.

**Known limitation:** a *hard* rate gate (`githubRateGate` engaged by an actual RATE_LIMITED response) blocks REST too via `apiRequest`, so the pass covers the budget-*reserve* deferral (the chronic state), not a hard gate. Also shipped: task-history pagination (`e9c944b`, separate commit — active statuses fetched in full, finished history cursor-paginated 30/page with infinite scroll).

## Session 62 — GitHub App + webhooks (replace polling) + Redis cross-replica backbone

Began the migration from GitHub-API polling to **GitHub-App webhooks**, with **Redis** as the cross-replica backbone. Built additively so the whole suite stays green and nothing is observable until the App + `REDIS_URL` are configured; the destructive parts (removing OAuth-only paths, deleting the now-redundant pollers) are explicit follow-ups gated on the live App. Plan: `~/.claude/plans/could-you-spec-out-harmonic-cookie.md`.

**Landed:**
- **Redis layer** (`services/redis.ts`) — lazy shared client + dedicated-connection factory; no-op when `REDIS_URL` unset. `docker-compose.yml` + `npm run dev:redis`.
- **Cross-replica WS fan-out** (`services/wsBus.ts`) — `broadcast`/`broadcastToWorkspace` now deliver locally **and** publish to a Redis Pub/Sub channel; each replica re-delivers to its own clients, deduped by a per-process `REPLICA_ID`. WS event contract unchanged → no desktop changes.
- **GitHub App auth** (`services/githubApp.ts`) — RS256 App-JWT signing, installation-token mint/cache/refresh/coalesce, user-code exchange, install-URL builder, suspension handling.
- **Hybrid auth seam in `github.ts`** — App workspaces (those with an `installationId` on the integration config) use a fresh **installation token** for data-plane reads and the **user token** for viewer-identity endpoints (`/user`, `/user/teams`, `/user/repos`, notifications); rate-key by installation; installation-token 401s clear the mint cache instead of nuking the user integration. Legacy OAuth workspaces are completely unchanged (all existing tests green).
- **Install flow** — `POST /github/app/install-url` + public `GET /github/app/callback` (exchange user code, upsert `github_installations`, store integration w/ installationId, bulk-refresh). Migration `0026_github_app.sql` adds the global `github_installations` table.
- **Webhook pipeline** — public `POST /api/v1/webhooks/github` (raw-body HMAC verify → ownership filter → XADD → 202, mounted before `express.json`); `services/webhookWorker.ts` (Redis Stream consumer group, competing consumers, event→`refreshPr` fan-out across every watching workspace, 750ms coalescing); `services/webhookIndex.ts` (full-name→workspaces index for the filter + fan-out); `services/prReconcileSweep.ts` (15-min jittered safety-net re-poll).
- **Debug panel** — new `webhook` category + `debugBus.recordWebhook` (signature, drop-reason, fan-out, enqueue→process latency); `redis`/`github_webhooks` in `SERVICE_INFO`.

**Tests added:** wsBus fan-out (8), githubApp (12), hybrid-auth routing (2), webhook receiver HMAC (5), webhook worker classify/fan-out/coalesce (14), migration table assertion, debugBus webhook recorder (4). Full backend suite green.

**Cutover completed (same session):** went App-only. Deleted the notifications poller, the 30s Search poll + 10s fast-CI loop, and the token-health poller. `refreshPr` (the webhook per-PR trigger) now derives the Mine/Review bucket flags from the fetched summary + viewer identity (`relationshipFlags`) — so buckets stay realtime without Search — and only materializes PRs the viewer relates to. The reconcile sweep (15 min, full `pollWorkspace`) is the bucket/closed-PR backstop. Removed the OAuth connect flow end-to-end (routes + `getAuthorizationUrl`/`exchangeCodeForToken` + `api.github.connect`); every desktop connect entry point now runs the App install flow. Added expiring-user-token rotation (`refreshUserToken` + in-band refresh in `resolveAuth`) since the App has "Expire user authorization tokens" on. Full backend suite green (752, run sequentially — parallel runs flake on pglite contention only).

**Remaining follow-ups:** event-driven merge-queue/auto-merge nudges; `status`-event PR mapping (commit-scoped — caught by the sweep); per-installation pause-on-inactivity at the receiver; dedicated stream-depth (XLEN) tile; repositories.ts install-allowlist gating.

## Session 61 — Claude Code as a 2nd cloud provider (Anthropic Managed Agents); Codex deferred

Added **Claude Code** as the second `CloudTaskProvider`, with feature parity to PostHog Code.

**Phase 0 (spike-first gate).** Web research + a throwaway exploratory spike (`scripts/spikes/spike-claude.ts`, git-ignored) settled the two API choices against real accounts:
- **Codex Cloud → deferred.** OpenAI exposes no server-to-server cloud-task API — only the `codex cloud` CLI (needs a self-hosted runner + opaque env ids, unstable JSON) or `@codex` GitHub mentions. Building on it would reverse the cloud-only refactor, so it's parked behind the same provider seam.
- **Claude → Anthropic Managed Agents API** (not Routines: Routines are subscription-billed but fire-and-forget / no transcript / no cancel). The spike confirmed the full contract by opening a real PR on `owl` (#8): `POST /v1/agents` (prebuilt toolset + GitHub MCP `always_allow`) → `/v1/environments` → `/v1/vaults` + `/credentials` (static_bearer bound to the MCP URL) → `/v1/sessions` (`agent` + `environment_id` + `vault_ids` + `github_repository` resource) → post the prompt as a `user.message` event. Transcript is **poll-based** (`GET /sessions/{id}/events`; `/events/stream` only replays then closes); terminal = `session.status_idle` + `stop_reason.end_turn`; the PR URL surfaces in the `create_pull_request` `agent.mcp_tool_result`; cancel = `user.interrupt` + `DELETE`. Plan B (agent uses `git`/`gh`) is dead — `gh` isn't installed and the mounted-repo token isn't exposed to the shell; the GitHub **MCP + vault** is the only PR path. Billing: standard API credits (no subscription option on Managed Agents); a self-hosted Modal-style sandbox on a Max subscription is prohibited by Anthropic ToS and enforced.

**Implementation.** `services/claudeCode/{converter,client,credentials,executor,poller}.ts` + `cloudProviders/claude/provider.ts` (type `claude_code`, displayName "Claude Code"), registered in `index.ts`. The lifecycle mirrors PostHog; the converter is simpler (complete polled events, no chunk coalescing). Agent + environment are created once per workspace and cached on the integration `config`; the vault (GitHub credential) is minted fresh per dispatch and deleted on finalize/cancel. DebugPanel `SERVICE_INFO` gains `claude_managed_agents`. Desktop: a generic `CloudProviderCard` (driven by the `/cloud-providers` routes) renders the Claude connect form (Anthropic key only — GitHub access reuses the workspace's existing connection via `githubService.getAccessToken`); `useGitHubActions` resolves a generic "active cloud env" (prefer PostHog, else Claude). Tests: `claudeCodeConverter.test.ts` + `claudeCodeProvider.test.ts` (18 cases); tsc + eslint clean across backend/shared/desktop. (Provider type was renamed `claude_routine`→`claude_code` — we use Managed Agents, not Routines.)

**Follow-ups:** per-task provider picker (both-connected case); `checkout` object shape for `pr_response`/`pr_review` head-branch mounting; executor/poller DB-mocked reconcile tests; reuse the workspace GitHub connection instead of a separate PAT; migrate the bespoke PostHog Settings card onto `CloudProviderCard`.

## Session 60 — "Ready to merge" filter + merge queue skips blocked PRs

Two PR-management quality-of-life changes:

- **"Ready to merge" toggle on My PRs** (`MyPRsPanel.tsx`): a green chip next to "Needs review" with a live count. The predicate (`isReadyToMerge` in `prTableShared.tsx`) requires: non-draft, `blockingReason` ∈ {`mergeable`, `checks_failed_optional`} (same verdict as the backend's became-merge-ready notification), zero in-progress checks, and no outstanding review request (`effectiveReviewDecision` so unprotected repos work). Parameterized coverage in `prAwaitingReview.test.ts`.
- **Merge queue: blocked PRs no longer gate the queue** (`mergeQueueProcessor.ts`): the tick now walks each (workspace, repo, base) group from the head, skipping past PRs that can't make progress — hard-blocked after MAX_ATTEMPTS, or no longer queued — until one takes an action. `processHead` returns a `HeadVerdict` (`'hold'` = consumed the group's turn: merge/fix-run/in-flight run/waiting-no-env; `'advance'` = skip to the next queued PR). One-merge-per-group-per-tick serialization is preserved (first `hold` breaks the walk); a blocked head that reads clean still re-arms and consumes the turn; `fixing` heads still hold the group. WS badge echoes now carry the acted-on PR's real group position instead of a hardcoded 1. Nine new tests in `mergeQueueProcessor.test.ts` (skip-to-next, multi-skip, single-merge-per-tick, fix-run-behind-blocked, re-arm precedence, hard-cap same-tick skip, just-blocked same-tick advance + single notification, fixing holds, position echo).

## Session 59 — GitHub token autopsy round 2: GitHub is revoking the tokens; check-token health poller

Second investigation into the recurring "GitHub isn't connected" banner, now with Session 58's forensic logging (`token:stored`/`token:removed` fingerprints) in prod. Railway log archaeology across every deployment since Jun 8 produced a clean timeline and **exonerated FastOwl's own storage**: each incident shows the same fingerprint stored → loaded across restarts → rejected by GitHub with an authentic `401 Bad credentials` (request-id logged). GitHub is revoking the tokens server-side.

Incidents: Jun 8 18:53Z, Jun 10 15:05Z (token lived ~29.5h), Jun 11 05:57Z (~12.5h), Jun 11 ~19:34Z (~11h, captured by the new REMOVING log: `401 on POST /graphql`, fp:e396c488, age 11h). Hypotheses killed by the data: fixed 8h GitHub-App-style expiry (29.5h survivor), cross-workspace revoke-on-reconnect (the 05:57Z death had no connect within 12h; GitHub docs say re-auth doesn't revoke), 10-token-cap churn (only ~4 mints in 3 days; local dev uses a separate OAuth app + local DB per SETUP §0), token leak (history of the public repo is clean; the GitHub token never leaves the backend — not sent to cloud providers), full grant revocation (the second workspace's token survived the Jun 11 19:34 death). Remaining suspects are GitHub-side per-token revocations (secret-scanning-style or risk-based) — distinguishable only with exact death times and GitHub's own metadata.

**Instrumentation added (the next trap):**
- `exchangeCodeForToken` now parses `expires_in`/`refresh_token`/`refresh_token_expires_in` and logs + `debugBus`-records (`token:expiring-grant`) if GitHub ever returns an expiring grant — would prove the OAuth app has token expiration enabled.
- New `githubService.checkTokenHealth(workspaceId)`: app-authenticated `POST /applications/{client_id}/token` (free, no user budget) returning validity, owning `login`, `created_at`, and any scheduled `expires_at` per stored token.
- New `services/tokenHealthPoller.ts` (5-min cadence, `TickGuard`, registered as `token_health` in the Debug panel): logs each token's GitHub-side identity once (`token:health-first-check` — immediately answers "which GitHub login is each workspace using" and "is an expiry scheduled"), and pins a revocation to a 5-minute window (`token:health-died`) instead of whenever a budgeted call next 401s — the detection lag that made this autopsy ambiguous. Pure observer; removal stays with the 401 path.
- Tests: `tokenHealthPoller.test.ts` (10 cases over the pure `TokenHealthTracker`: first-sighting, expiry surfacing, steady-state silence, died transition, dead-at-first-check, replacement fingerprint, per-workspace independence).

Next time the banner appears: grep Railway for `token:health-died` for the death window, then check github.com/settings/security-log (`action:oauth_access.destroy`) and email for GitHub revocation notices at that timestamp.

## Session 58 — Merge-queue stall audit: bounded body reads, verify-merged recovery, watchdogs everywhere

Post-mortem of the prod merge-queue freeze (3 queued PRs; the head — PostHog/posthog#62654 — merged on GitHub at 19:13:50Z but the UI showed "QUEUED #1 · MERGING" forever and the siblings never advanced; Tom merged them by hand at 19:19). Railway logs had the smoking gun: `[mergeQueueProcessor] previous tick wedged for 304973ms — force-releasing the lock`. Root cause chain:

1. **`fetchWithTimeout` only bounded the headers.** It cleared its abort timer the moment `fetch` resolved, so every `response.json()`/`text()` after it was unbounded — the merge PUT's response body stalled and the tick hung *after GitHub had already merged*, so the `state='merged'` DB write never ran. (The 30s timeout was added for exactly this wedge class and only half-fixed it.)
2. **The PR monitor had no wedge watchdog** (bare `if (isPolling) return`), so the rescue path — `sweepClosed` flipping rows that fell out of the open search — was wedged alongside (no monitor logs after 18:57). The watchdog added to the merge processor after the first prod wedge was never propagated to the other six loops.
3. **Nothing ever asked GitHub "is this PR actually merged?"** — post-watchdog ticks re-attempted the merge, got 405, set `waiting`, and looped.
4. **`sweepClosed` leaked queue bookkeeping** — it flipped `state` but left `mergeQueued`/`mergeQueuedAt`/`mergeQueueState` set (unlike `reconcileTerminalState`), and never rebroadcast positions.

**Fixes:**
- `github.ts`: `fetchWithTimeout` now consumes the body inside the abort window and returns a `TimedResponse` (`status`/`headers`/`bodyText`); all REST + GraphQL body reads go through it (`parseJsonBody` helper). `listNotifications` and the OAuth token exchange — previously plain `fetch` with NO timeout — converted too. `describeApiError` folded into `describeApiErrorFromText`.
- New `services/tickGuard.ts` (`TickGuard`: `tryBegin`/`end`/`active`, force-release past 5 min) adopted by all seven loops: mergeQueueProcessor (replacing its inline watchdog), prMonitor poll + fastPoll, prAutoMergeWatcher, notificationsPoller, rateLimitPoller, cloudProviders/poller.
- `mergeQueueProcessor`: new `verifyMerged()` (REST `merged_at`, canonical) + `recordMerged()` (single success path). Runs on entry when the row reads `status='merging'` (a tick died mid-merge), on `merged:false`, and on a thrown merge — so a lost response, a redeploy mid-merge, or an external merge all converge to the success path instead of a doomed retry loop. Plus a last-moment re-read of `state`+`mergeQueued` before the merge call (a force-released wedged tick can resume minutes later on a stale snapshot), and a per-tick self-heal that clears queue flags on any non-open row (`+ rebroadcast`) as the catch-all.
- `QUEUE_RESET_COLUMNS` shared from `mergeQueueBroadcast.ts`; applied in `sweepClosed` (same write as the state flip, `mergeQueued:false` in its WS emit, positions rebroadcast when a queued row is swept), the processor, and `reconcileTerminalState`.
- Deliberately NOT changed: `prCache.upsertRow` doesn't clear queue flags — if the refresh path cleared them, the processor's `dequeue()` (which owns the position rebroadcast) would never fire; the self-heal covers stragglers within one tick.
- Tests (+16): `githubFetchTimeout.test.ts` (incl. the stalled-body-after-headers prod case via signal-wired mock streams), `tickGuard.test.ts`, processor verify-merged recovery (5 cases incl. queue advancement after a 405-recovery), self-heal, stale-tick guard (driving `processHead` with a stale snapshot), and the sweep clearing flags + promoting the surviving sibling #2 → #1.

Observed-but-not-fixed: the PostHog Code SSE tail loop re-reads ~5.5k frames every ~10s per watched run (Session 57's leftover, confirmed flooding the prod logs), and a GraphQL primary-rate-limit exhaustion at 17:25 set the degraded stage for the incident.

## Session 57 — View-gated cloud log streaming + time-debounced transcript persists

Diagnosed a Railway network spike (~40MB/bucket for ~40 min, flat CPU/memory): every in-progress PostHog Code task streamed its SSE log 24/7 (token-level ACP deltas — single tasks delivered 12k+ events in a 2-minute window) and the streamer persisted the **full transcript jsonb** to Supabase every 25 events (`PERSIST_EVERY`) — ~500 full-blob UPDATEs per task per 2 minutes during bursts, quadratic over a run's life. Nothing functional needed the always-on stream: status/PR/finalisation all come from the poller's `getTask()` REST poll + bounded `getSessionLogs` tail fetches, and terminal-with-empty-transcript runs already get a one-shot durable S3 backfill. The stream's only job is the live transcript view.

**Fix — stream only while someone's looking, write on a clock not a counter:**
- New `services/cloudProviders/taskWatch.ts` (mirrors `prFocus`): in-memory `markWatched`/`isWatched`/`clearWatched`, 90s TTL, lazy expiry. `CloudTaskRow` gains `watched` (stamped by the generic poller from the registry; no query change).
- `posthogCode/poller.ts` gate rewritten: terminal+empty-transcript → one-shot backfill (unchanged, unconditional); running+watched → live stream; otherwise tear down via new `streamer.isActive()` (stop persists buffered events). `finalize()` clears the watch.
- `streamer.ts`: `PERSIST_EVERY = 25` → `PERSIST_INTERVAL_MS = 10s` debounce (check-on-append; stream-end tail + `flushNow` cover the rest). Worst case on hard crash: ≤10s of mid-run snapshot, and finished runs stay durable via the terminal backfill.
- Routes: `refresh-logs` marks watched *before* the remote call (so the run-not-started 409 still arms the poller); new lightweight `POST /tasks/:id/watch` heartbeat (no remote call, no row read beyond access check); stop/delete clear the watch. `executor.ts` no longer opens a stream on dispatch — the task screen's refresh-logs starts it instantly for a viewer, SSE replays from the start for late viewers.
- Desktop: `api.tasks.watch()` + a 30s heartbeat effect in `TaskTerminal` while a cloud task is mounted and `in_progress`. Deliberately no unwatch-on-unmount (two windows viewing the same task would race); the TTL lapse costs ≤90s of tail.
- Tests (+15): `taskWatch.test.ts` (fake-timer TTL semantics), `posthogCodePollerGating.test.ts` (parameterized over the four gate arms + watch-cleared-on-finalize; gotcha: `finalize`'s void-ed `captureOutcome` DB read races pglite teardown — settle before `cleanup()` or the WASM wedges the worker), streamer debounce test (30-event burst stays buffered; old count trigger would have flushed at 25) + `isActive()` lifecycle.

Net effect: an unwatched fleet of cloud runs (the exact spike scenario — pr-followup batches) costs only the 10s status poll; transcript bytes flow only for the task on screen, at ≤1 full-blob write per 10s. Known leftover (pre-existing, now bounded to watched tasks): the SSE edge kills streams every ~2 min and `Last-Event-ID` resume sometimes re-replays history — worth chasing separately if watched-task traffic still looks fat.

## Session 56 — Refactor-debris sweep: dead client code, doc drift, silent catches, missing tests, README

A "what have we overlooked?" audit of the cloud-only refactor's leftovers, worked through as five focused commits. (Started in one Claude session, finished in another after API errors killed the first mid-edit.)

1. **Dead desktop client code removed** (−822 lines). The Session 52 audit cleaned the task-screen buttons but missed the API layer: `api.ts` still exported full `agents` + `backlog` API objects and daemon `pairing-token`/`updateDaemon` calls — all 404 against the cloud-only backend. Stripped those plus `useAgents`, agent state in the workspace store, the interactive permission flow in `AgentConversation` (Approve/Deny/Allow-always buttons + `respondToPermission`; permission cards remain as a read-only historical record), and the matching shared types (`Agent`, `AgentStatus`, `Backlog*`, permission/WS event interfaces) + backend WS emitters (`agent:*`, `task:output`, `task:agent_status`). Also deleted the `packages/daemon/` husk (dist + node_modules; source was already gone).
2. **Docs pruned.** `ROADMAP.md`'s priority queue / backlog / known gaps described the local-execution app; rewritten around the actual current work (cloud provider Phases 0+3–5, desktop generalisation, advisory locks, auth polish, desktop tests), with obsoleted items struck through and Phases 1–20 bannered as pre-refactor history. Marked resolved gaps: credential encryption (landed as `tokenCrypto.ts`), backend bundling/release packaging (hosted on Railway). `QUALITY_PARITY.md`'s unread-dots item now notes its `inbox_items` data source was dropped in Session 43.
3. **Silent error swallowing fixed.** Eight `.catch(() => {})` hot-path sites now log with context: pr_monitor tick crashes (previously reported `ok:true` to the debugBus while the rejection vanished), best-effort `refreshPr` calls in notificationsPoller / mergeQueueProcessor (freshness + post-merge-failure refetch) / prAutoMergeWatcher, analytics capture, and the PostHog streamer's last-resort backfill. Deliberately left: control-flow null fallbacks (WS auth, rate-limit login lookup) and `taskMetadataMutex`'s chain de-poisoning (the error still propagates to the caller).
4. **Tests for the untested newer services** (33 new): `prCloudFix` (owner-scoped env resolution, linked-task status), `taskCreate` (defaults, metadata overrides, PR pointer stash + reverse-link incl. cross-workspace rejection and link-failure tolerance, `task:created` broadcast), and `taskMetadataMutex` — the concurrency edge it exists for: concurrent patches serialize instead of tearing, a throwing patch doesn't poison the chain.
5. **README updated** for the PR-management + self-fixing pitch: removed the stale "prioritized inbox" framing (Inbox died in Session 43) in favour of the GitHub panel's needs-attention buckets, and added the self-fixing story (merge queue + keep-mergeable flag → automatic cloud fix runs when a PR falls behind / conflicts / fails CI).

## Session 55 — Prod GitHub token mystery solved; local dev gets its own Supabase stack

Diagnosed why the prod `integrations` row (GitHub token) kept vanishing, forcing reconnects. The chain: (1) any single GitHub 401 hard-deletes the row — `githubService.removeToken()` is called from `apiRequest`, `listNotifications`, and `executeGraphql`; (2) local dev shared *everything* with prod — same Supabase DB, same `TALYN_TOKEN_KEY`, same classic GitHub OAuth app — so a laptop `tsx watch` backend polled GitHub against the shared row; (3) connects never revoke old tokens at GitHub, so they pile up toward GitHub's **10-tokens-per-user/app/scope cap**, after which every reconnect silently revokes the oldest token — whichever running backend still cached it in memory then 401s and deletes the shared row (wiping the *new* token), forcing another reconnect → another minted token → self-sustaining loop. Confirmed in Railway logs: single GraphQL 401 at 15:05:57Z, next tick every repo "not connected".

**Fix landed this session — environment separation:**
- `supabase init` at repo root + local stack via `npm run dev:db` / `dev:db:stop` (excludes storage/realtime/functions/etc; db on `:54322`, API/auth on `:54321`, Studio on `:54323`). `supabase` CLI added as root devDependency (brew blocked on outdated Xcode CLT).
- `supabase/config.toml`: GitHub login provider enabled via `env()` from gitignored `supabase/.env`; `fastowl://auth-callback` added to `additional_redirect_urls`.
- `packages/backend/.env` + `apps/desktop/.env` rewired to the local stack with a freshly generated dev-only `TALYN_TOKEN_KEY`; prod credentials removed from the laptop entirely (they live only in Railway variables now). Backend boots clean against local: all 24 migrations apply on startup, 8 tables created.
- `docs/SETUP.md` §0 documents the new local-dev flow + the two **dev-only** OAuth apps Tom still needs to create in the browser (login app → callback `http://127.0.0.1:54321/auth/v1/callback`; integration app → callback `http://localhost:4747/api/v1/github/callback`).

**Still open (backend hardening, not started):** don't hard-delete the integration on a single 401 — re-read the row first (another process may have rotated the token), mark `invalid` instead of deleting, and revoke the old token at GitHub (`DELETE /applications/{client_id}/token`) on disconnect/reconnect so tokens stop accumulating toward the cap.

**Follow-up — fresh-DB renderer bugs the switch exposed** (first dev login landed on an empty MainLayout with a misleading "OAuth isn't configured" banner + "workspace not found"): (1) `useInitialDataLoad` now runs the *inverse* onboarding migration — server has zero workspaces but localStorage says onboarded → re-show the wizard (previously the user was stranded with no way to create a workspace); (2) a persisted `currentWorkspaceId` that no longer exists is cleared when there's no fallback workspace, instead of being left to 404 every per-workspace fetch; (3) `SettingsPanel.refreshGitHubStatus` no longer fabricates `{configured: false}` on any fetch error (that's what painted the global "OAuth isn't configured" banner when the stale workspace id 404'd) — failure now leaves status unknown (`null`), and the "Not Configured" badge requires an explicit `configured === false`.

## Session 54 — Frameless macOS window: hidden title bar, inset traffic lights

Dropped the native macOS title bar (`titleBarStyle: 'hiddenInset'` on the BrowserWindow, darwin-only; other platforms keep their frame) so the close/minimize/zoom buttons float flush over the app UI. The renderer reserves drag regions for them:

- Preload exposes `platform`; new `isMacDesktop` helper in `lib/utils.ts` + `.app-region-drag`/`.app-region-no-drag` CSS utilities in `App.css`.
- **MainLayout**: the Sidebar reserves an in-flow 36px drag strip above the workspace switcher (the traffic lights sit in it; double-click-to-zoom works natively). `SystemStatusBanner` moved from above-the-sidebar into the main column so the sidebar always reaches the window top and the banner can't sit under the lights.
- **Chrome-less screens** (boot spinner, login, onboarding, backend-unreachable) render a fixed full-width `MacDragOverlay` strip instead — safe there because their content is centered; MainLayout deliberately doesn't use it since it would swallow clicks on panel-header controls near the top edge.
- **Follow-up**: every page's top header bar (GitHubPageShell, Task Queue list + both task-detail headers, Settings, Debug) is itself an `app-region-drag` handle, with buttons/selects/PR controls opting out via `app-region-no-drag` — so the area around the page title drags the window everywhere. Sidebar strip tightened 36px → 24px so the workspace picker hugs the traffic lights.

## Session 53 — Analytics audit + instrumentation: data-quality fixes, business events, server-side task lifecycle

Audited FastOwl's PostHog project (459813): only `app_opened` + `panel_viewed` existed, the `app_version` super property never landed on any event (registered async after an IPC round-trip, silently failing), all 77 `$exception`s were one string (`WebSocket error: [object Event]` — `capture_console_errors` × the reconnect loop), autocapture had no `data-attr`s to target, and none of the product's real actions emitted events. Fixed all of it:

1. **Data quality.** `TALYN_APP_VERSION` is now baked at webpack build time from `release/app/package.json` (CI stamps it pre-build, so it matches `app.getVersion()`) and registered *synchronously* with a new `environment` (development/production) super property; IPC fallback only if the bake is missing. The WS `onerror` handler now logs socket URL + readyState + attempt count, and only the FIRST failure of an outage uses `console.error` (→ one `$exception` per outage, not per retry); later attempts downgrade to `console.warn`. The active `workspace_id` is registered as a super property; `panel_viewed` gained `previous_panel`.
2. **Renderer business events** (all via `trackEvent`): `pr_merged` {repo, pr_number, blocking_reason}, `merge_queue_toggled`, `pr_fix_task_started`, `pr_detail_opened`, `github_connect_started`, `cloud_provider_connected`, `task_created` {task_type, model, runtime_adapter, from_pr}, `task_aborted` / `task_retried` / `task_cancelled` / `task_started_manually` / `task_deleted`, `logged_in` / `logged_out` (transition-gated so session restore doesn't fire it), `onboarding_completed` {github_connected, repos_watched}. Plus `data-attr`s on the key controls (sidebar nav, PR-row merge/queue/fix/copy, task Add/Start/Abort/Retry/Delete/Cancel, composer submit) so autocapture stops being Tailwind class soup.
3. **Server-side task lifecycle** — new `packages/backend/src/services/analytics.ts`: a deliberate non-SDK, single-`fetch` PostHog capture client (keeps the call inside the debugBus outbound-HTTP funnel; no flag/batch machinery needed at this volume), env-gated on `TALYN_POSTHOG_KEY`/`TALYN_POSTHOG_HOST`, attributing events to the workspace owner (same Supabase user id the renderer identifies, so one person profile). `taskQueue` emits `task_dispatched` {provider, task_type, priority, duration_queued_ms} + stamps `metadata.dispatchedAt`, and `task_dispatch_failed` {reason}; the posthog poller's `finalize` emits `task_completed`/`task_failed` {opened_pr, duration_total_ms, duration_run_ms, error_reason} via a projected read (never the transcript). DebugPanel `SERVICE_INFO` got the `posthog_analytics` entry. New `analytics.test.ts` (7 tests: env-gating, payload shape, host override, owner resolution, unknown-workspace drop, failure swallowing).

Note: the renderer compiles the whole analytics path out when no key is baked (Terser proves `!KEY`), so local keyless builds ship zero analytics code. **Backend events need `TALYN_POSTHOG_KEY` set on the Railway service** — not done this session (Railway MCP unauthorized). Typecheck + lint clean, 559 tests green.

## Session 52 — Task-screen action audit: dead review-flow buttons removed, Abort cancels the cloud run

Audited every button on the task screens (queued / in-progress / completed) against the cloud-only architecture, then removed what the refactor had orphaned and fixed what half-worked.

**Dead UI removed** (all of it called endpoints deleted in the cloud-only refactor, or was unreachable):
- **Finish** (TaskTerminal) → `POST /tasks/:id/ready-for-review` (404). The whole `awaiting_review` concept is gone: removed the status from `TaskStatus` in shared, the "AWAITING REVIEW" list section, the **Create PR** (`/approve`, 404) and **Reject & Requeue** (`/reject`, 404) buttons, the auto-commit banners (their `metadata.autoCommit` is never written by cloud runs), the CLI `fastowl task ready` command, the MCP status-filter doc, and the `taskAwaitingReview` badge state in `prTableShared.tsx`. Pruned the legacy `findTaskHoldingEnvRepoSlot` helper (`taskQueue.ts`) that was the last backend reference.
- **Queue / Unqueue** (queued↔pending) — misleading: the scheduler dispatches *both* `pending` and `queued`, so "Unqueue" paused nothing, and tasks are created `queued` so `pending` was only ever reachable via the button itself. (`pending` stays in `TaskStatus` — it's the DB column default and legacy rows may carry it.)
- **"PR failed → Retry"** strip + `POST /tasks/:id/retry-pr` + `services/taskPullRequest.ts` — the stub could only ever 502 ("provider opens its own PR"). A bare `pullRequestError` now renders as a "No PR linked" tooltip note.
- **The whole non-cloud rendering branch**: Terminal/Files/Git tabs, `TaskFilesPanel`, `TaskGitPanel`, `TerminalHistory`, `useTaskFiles`, `useTaskGitLog`, the `+NN -MM` diff stats in the task list, and their `api.ts` client methods (`getDiff`/`getChangedFiles`/`getFileDiff`/`getGitLog`/`getTerminal`) — the backend routes no longer exist, and the branch was reachable for tasks with a missing/malformed env row. Both task-detail views now always render the TaskTerminal transcript.

**Abort actually cancels now.** `POST /tasks/:id/stop` used to just drop the log stream and mark the task `failed` while the PostHog Code run kept executing (and could open a PR FastOwl would never link, since the poller only reconciles `in_progress`). Added the optional `cancel?(task)` seam to `CloudTaskProvider`; the PostHog provider implements it via `PATCH /tasks/:id/runs/:runId/ {status: cancelled}` (PostHog has no dedicated cancel action — the PATCH signals the Temporal workflow; verified against `products/tasks/backend/api.py`). Stop now: remote cancel (best-effort, failure noted in the result as "may still finish") → `stopStreaming` → task lands in **`cancelled`** (not `failed`) with "Cancelled by user". New `routes/tasksStop.test.ts` (8 tests) covers the happy path, failed remote cancel, providerless task, and the 400 non-running guard.

**Smaller fixes along the way:** `PATCH /tasks/:id` now emits `task:status` on a status change (Cancel previously only updated the calling client); cloud-task detection unified on the shared `readCloudTaskMeta`/`readCloudTaskProvider` helpers (was three different hardcoded-PostHog checks across TaskTerminal/TaskDetail/TaskListItem — a second provider would have broken all of them); the cloud-run banner + PR-status-pill sheet now also work on the in-progress view (the `PRDetailSheet` was only mounted in the non-running return).

Typecheck + lint clean, 552 tests green across the workspaces (backend 545 incl. the 8 new).

## Session 51 — Updater channel-stranding diagnosis, PR-page loading state, reconnect catch-up audit

1. **Diagnosed prod auto-update not finding v0.1.2.** electron-updater's GitHub provider derives an update *channel* from the running version's prerelease identifier — a client on `0.1.1-nightly.…` only matches releases whose tag also carries the `nightly` channel (stable tags are excluded; only `alpha`/`beta` get cross-channel promotion). Confirmed live: the client's log resolved "latest version: 0.1.1-nightly.202606091540" hours after v0.1.2 published. Since the new plain-patch nightly versioning (d105c9) means no future release will ever carry the `nightly` channel again, **every installed `*-nightly.*` client is permanently stranded** and needs one manual reinstall (v0.1.2+); after that the channel inference returns null and `allowPrerelease` picks the newest release regardless. No code change needed.

2. **Desktop polish:** removed the CLI/MCP token copy card from Settings → Account. Added a centered loading state to `GitHubPageShell` (covers My PRs / Reviews / Merge Queue) while the initial open-PR fetch is in flight; the PR store now boots `loading: true` so the empty state can't flash before the first fetch effect runs (`usePullRequestSync` clears it when no workspace is selected).

3. **Reconnect catch-up audit + fixes.** Audited every WS-fed renderer surface for staleness across a socket outage (broadcasts are fire-and-forget). Already-correct: task reconcile, open-PR re-list, WS-client subscription/debug-filter replay, view-cohort re-announce, Debug-panel snapshot polling. Fixed the gaps: new `hooks/useOnReconnect.ts` centralises the genuine-reconnect pattern (existing task/PR reconciles refactored onto it); `TaskTerminal` re-runs transcript hydration on reconnect (missed `task:event`s were otherwise unrecoverable — the list payload drops `transcript` for egress and `reconcileTasks` re-attaches the local copy; merge dedups on seq so re-hydration is idempotent); `PRDetailSheet` refetches the open PR's detail (its local state only updated via its own WS subscription and never re-read the store); environment list + sidebar cloud-provider status refetch on reconnect. Consciously accepted: missed one-shot notifications (`merge_queue:blocked`, awaiting-review) — state recovers via the re-lists, only the toast is lost. Desktop tests green (56), tsc + lint clean.

4. **Get-mergeable prompt realigned to PostHog Code's signed-git tools (PostHog/code#2574).** The sandbox blocks raw `git commit`/`git push`; publishing goes through `git_signed_commit` (now refuses mid-merge — publishing a local merge linearized it, attributing every base-branch change to the PR), `git_signed_rewrite` (refuses ranges containing merge commits), and the new `git_signed_merge` (server-side two-parent Verified base merge, the "Update branch" machinery; 409 → rebase path). Our prompt's old rules — real local merge, never rebase, never force-push — were unfollowable there, which is why they "weren't being listened to". Rewrote `buildPostHogPrompt` (`packages/shared/src/prMergeable.ts`, shared by the desktop button + auto-keep watcher + merge queue) around the sanctioned paths: `git_signed_merge` first for base updates; conflicts via the only sanctioned rebase (`rebase origin/<base>` → resolve → `rebase --continue`, NOT `git commit` → `git_signed_rewrite`); tool refusals are authoritative (follow their recovery text, no workarounds); kept the before/after file-set leak guard, the path-agnostic ancestor/behind-by assertions, and the single-parent-imitation ban. `buildPostHogPrompt.test.ts` rewritten to lock the new contract (9 tests); backend green (543).

## Session 50 — Merge queue wedged in prod: a hung GitHub request froze the tick loop

Reported: prod merge queue had 15 mergeable `PostHog/posthog.com` PRs and nothing was merging. Pulled Railway deploy logs + queried the prod DB (Supabase). The queue had drained the group fine from 10:54–11:08, then went **dead silent** — 15 PRs frozen at the pristine `{status:"waiting", attempts:0}` the toggle route writes (no `lastError`, no `fix_task`), all `CLEAN`/`MERGEABLE`, freshly polled by the independent `prMonitor` loop. No `[mergeQueueProcessor]` log lines (log search verified reliable).

**Root cause.** `MergeQueueProcessor.tick()` sets `this.ticking = true` and only clears it in `finally`; every tick first does `if (this.ticking) return;`. Every awaited GitHub call in `processHead` went through `github.ts` `apiRequest`/`executeGraphql`, which used Node's global `fetch` (undici) with **no timeout / AbortController** — so a stalled socket (one merge request ~11:08) hung indefinitely, leaving `ticking === true` forever. Every subsequent 10s tick no-op'd: no merges, no fix dispatches, no errors. Other pollers (`prMonitor`) kept running, which is why the rows looked healthy but never merged.

**Fix (two layers).** (1) `fetchWithTimeout` helper in `github.ts` wraps every GitHub `fetch` in a 30s `AbortController` timeout, surfacing a descriptive throw instead of a hang; `apiRequest` rethrows it (already records to debugBus), `executeGraphql` records + retries it like a transient 5xx. (2) A watchdog in `tick()`: if `ticking` is still held past `MAX_TICK_MS` (5 min) the next tick force-releases the lock (logs `previous tick wedged for …`) so the loop self-recovers even if a non-HTTP await (DB / cloud-dispatch) stalls. New tests: request-timeout abort + graphql network-error retry (`githubService.test.ts`), wedge-recovery (`mergeQueueProcessor.test.ts`). Backend green (114 in the touched suites), tsc + lint clean.

Note: a redeploy of `fastowl-backend` is what clears the *current* in-memory wedge (a fresh process starts with `ticking=false` and drains the 15); the code fix prevents recurrence.

## Session 49 — Fix-prompt: guard against base-branch files leaking into the PR

Reported real-world failure: when a merge-queue / auto-keep-mergeable cloud fix run merges the base branch in to clear conflicts, base-only file changes occasionally leaked into the PR's diff. The "make this PR mergeable" prompt (`buildPostHogPrompt` in `packages/shared/src/prMergeable.ts`) already told the agent to merge (not rebase) the base in and do a one-line stray-change check; strengthened that into an explicit before/after file-set guard: capture `git diff --name-only origin/<base>...HEAD` BEFORE the merge and again AFTER resolving conflicts, require the two sets to be identical, per-file review the remaining hunks, and `git merge --abort` + redo (taking the base side for untouched files) on any leak — never push until the sets match. New `buildPostHogPrompt.test.ts` locks the guard's intent (before/after file-set check, base branch threaded into the commands, no-force-push/no-rebase rules retained) without over-asserting wording. Backend green (488).

**Root-cause follow-up (same session).** Diagnosed the actual failure on PostHog/posthog#61657 (786 files, +54.8k/−11.9k on a ~10-file Pendo PR). The "Merge branch 'master'" commit was a **single-parent** commit — a squash-merge of the base, not a real merge. Because master never became an ancestor (`behind_by: 160`, merge-base frozen at the original branch point), the three-dot PR diff attributed all 160 commits of master's churn to the branch. Hardened the prompt against exactly this: (1) the non-negotiable rules now forbid `git merge --squash` and equivalents (read-tree / `checkout base -- .` / apply) and require a true TWO-parent merge commit, with the no-rewrite rule scoped to *pushed* history plus a carve-out for undoing a local unpushed botched merge (`git reset --hard ORIG_HEAD`); (2) condition 3 adds a deterministic post-merge assertion — `git merge-base --is-ancestor origin/<base> HEAD` must pass, `git rev-list --count HEAD..origin/<base>` must be 0, and the merge commit must have two parents, else reset and redo. Two new test cases assert both guards. Backend green (490).

## Session 48 — Database egress, round 2: list endpoint + PR-loop projections

Follow-up sweep for other wasteful reads after the Session 47 transcript-poller fix. Verified findings (several of an earlier audit's "criticals" didn't hold up — `taskQueue.getQueuedTasks` only selects `pending`/`queued` tasks whose transcript is null, and `prMonitor` is already fully column-projected):

1. **`GET /tasks` list pulled every transcript, then discarded it.** `routes/tasks.ts` selected `{ task: tasksTable }` (all columns incl. the MB-scale `transcript`) but `rowToTask` drops the transcript without `includeTranscript` — so the blob left Postgres only to be thrown away in the serializer. Load-triggered (app launch / workspace switch / WS reconnect), so it never showed as a steady ramp but could be tens of MB per call for transcript-heavy users. Fix: a `taskColumnsNoTranscript` projection in `services/taskSerialize.ts` (co-located with `rowToTask`, which now accepts a transcript-optional row); the list selects that. Single-task `GET /:id` still selects the full row (transcript intentional). New `routes/tasksList.test.ts` pins both behaviours.

2. **`mergeQueueProcessor` (10s) + `prAutoMergeWatcher` (60s) bare `select()` of `pull_requests` rows.** Small today (~2 KB rows; only `lastSummary` is sizable and it's used) — done mainly as defense so a future large column on `pull_requests` can't silently leak. Each now selects a `QUEUE_COLUMNS` / `WATCH_COLUMNS` projection, and `PRRow` is narrowed to `Pick<…, keyof projection>` so the **compiler enforces completeness** — read a column not in the projection and tsc fails. Both the live and the freshness-reread selects are covered.

- Backend green (485), tsc + lint clean. The list fix is the meaningful one; the PR-loop changes are hygiene/defense.

## Session 47 — Database egress: observability + the transcript-poller fix

A single user's Supabase egress hit ~8 GB in one billing period (5 GB free + 2.92 GB overage), ramping from ~0 to 2.1 GB/day. Two parts:

1. **Debug-panel DB metering (observability).** Wrapped the postgres-js client's `unsafe()` — the single choke point every Drizzle query funnels through (see `drizzle-orm/postgres-js` session) — in `db/client.ts` to estimate the bytes each result pulls back and the query count. New `'db'` `DebugCategory`, a `debugBus.recordDbQuery` recorder with cumulative `dbStats` (egressBytes + requests, reset on Clear), and two snapshot-bar tiles ("DB egress" / "DB queries") plus the stream rows. Measurement is skipped while the panel isn't recording, so the serialize cost is only paid when watching. `isRecording()` exposed for that gate. Tests: `dbEgress.test.ts` (proxy mechanics — await vs chained `.values()`, count-once, recording-off-still-executes, rejection, BigInt) + `recordDbQuery` cases in `debugBus.test.ts`.

2. **Root-cause fix.** `cloudProviders/poller.ts` ran `db.select()` (all columns) over every `in_progress` task every 10s **only to compute one boolean** — including `transcript`, the cloud-run conversation log (often MBs). At 8,640 ticks/day a single stuck-in-progress task with a ~250 KB transcript ≈ 2.1 GB/day, matching the ramp. Narrowed the SELECT to the columns the scheduler needs and compute emptiness server-side via `CASE WHEN jsonb_typeof(transcript) = 'array' THEN jsonb_array_length(transcript) = 0 ELSE true END` (the `CASE` both guards `jsonb_array_length` from throwing on non-arrays and — unlike the first `NOT(... )` draft — never returns `NULL` for a null transcript, which a test caught: `null` would have read falsy and suppressed the terminal-run backfill stream). The streamer keeps its transcript in memory and overwrites on flush, so it never reads the column back — narrowing can't break streaming. Also removed the dead `tick()`/`init()`/`shutdown()` loop in `posthogCode/poller.ts` (never scheduled — only `reconcileTask` is used via the provider) that carried the same `select()`-all leak. Tests: `cloudPollerEgress.test.ts` pins the SQL to the old JS semantics across null / `[]` / populated-array / non-array-object via real pglite.

- Backend green (483), tsc + lint clean. Per-tick payload drops from MBs to bytes; 10s cadence left as-is.

## Session 46 — Merge-queue badge consistency + backend-created tasks sync to the desktop

Two reported inconsistencies on the GitHub panel:

1. **Badge swap.** The merge-queue indicator was a single if/else, so "Queued #N" was *replaced* by "Fixing"/"Merging"/"Blocked" — you lost the queue-membership info while a run was active. Now the "Queued #N" badge stays visible the whole time the PR is queued, with the activity badge (Fixing / Merging / Blocked) rendered alongside it.

2. **Backend-created tasks were invisible.** Merge-queue (and auto-keep-mergeable) fix runs are created via `createCloudTask` on the backend, which broadcast nothing — so they never entered the desktop task store. Result: they didn't appear in the Tasks screen, and the PR's task badge (rendered off `row.taskId`) deep-linked to a task that wasn't there → "Task not found". Fix:
   - New `task:created` WS event (`TaskCreatedEvent`) emitted from `createCloudTask` — covers the route, the merge queue, and the watcher in one place. Extracted `rowToTask` into `services/taskSerialize.ts` so the route and `taskCreate` serialize identically without a route↔service cycle.
   - Desktop `useApiConnection` adds a `task:created` handler that adds the task (deduped by id, so the optimistic add from the desktop's own create is unaffected). `addTask` is now idempotent (skip-if-present) so no source can double it or clobber richer local state.
   - Deep-link hardening: clicking a PR's task badge for a task not in the store now fetches it on demand (`api.tasks.get`) before navigating, so the link always resolves even if the broadcast was missed (client connected after the run started).

- Tests: merge-queue fire path now asserts `task:created` is broadcast; new desktop `addTask` idempotency suite. Backend green (460), desktop (38), tsc + lint clean.

## Session 45 — Merge queue: stop firing more than MAX_ATTEMPTS fix runs per PR

A queued PR was spawning far more than the 3-attempt budget of cloud fix runs (one PR had 7). Two compounding in-process bugs in `mergeQueueProcessor`:

1. **Counter reset by a transient clean reading.** Right after a fix run pushes commits, GitHub recomputes mergeability async, so the cached summary briefly reads `MERGEABLE`/`UNKNOWN`. Both `attempts = 0` resets (the accounting `else` branch and the step-4 re-arm) fired on that transient lie, so the cap never tripped and the queue fired runs forever. Fix: `attempts` is now monotonic — only ever incremented; a genuinely-fixed PR leaves the queue via a successful merge (the only trustworthy "fixed" signal), so no reset is needed. Added a **hard cap at the fire site** as an absolute backstop (never fire when `attempts >= MAX_ATTEMPTS`, even if a failed-merge flap downgraded the status).
2. **Active-run guard keyed on `row.taskId`.** `attachTaskToPullRequestRow` (called by *any* task created against the PR — a manual task, the auto-keep watcher) reassigns `pull_requests.taskId`, so the guard could check the wrong task and fire a duplicate while the queue's own run was in flight. Fix: guard on the queue's own `state.lastFixTaskId` (plus any other run still pointed to by `row.taskId`).

- 3 regression tests (no-reset-on-transient-clean / hard-cap-after-flap / no-duplicate-while-own-run-active). Backend green (460), tsc + lint clean.
- **Known twin:** `prAutoMergeWatcher` shares the same two patterns (transient-clean resets + `row.taskId` guard). It already has a fire-site hard cap so it's less exposed, and its re-arm-on-genuine-clean is intended (long-lived watcher) — so left untouched pending a decision on distinguishing transient vs genuine clean.
- Deployment note: the in-process serialization + own-run guard make this correct at 1 replica (current). A multi-replica backend would still need a DB-level claim (atomic compare-and-set) before firing.

## Session 44 — Notify when a merge-queue PR becomes blocked

When the merge queue exhausts its retry budget (3 failed cloud fix runs) a PR flips to `blocked` and waits for a human — good, but silently. Added a notification on that transition, plus the *reason*.

- **Backend**: `mergeQueueProcessor` now detects the *transition* into `blocked` (fire-once, not every 10s tick), captures a human reason via a new shared `mergeBlockerReason()` helper (conflicts / changes requested / unresolved threads / failing CI, with "behind its base" special-cased off `mergeStateStatus`), stores it on the queue state, and emits a dedicated `merge_queue:blocked` WS event (`emitMergeQueueBlocked`). A dedicated event — not the idempotent `pull_request:updated`, which replays on reconnect — guarantees exactly-once. The reason also rides the badge state (`publicState` + the list route's `publicMergeQueueState`) so a freshly-loaded blocked PR explains itself.
- **Desktop**: a top-level (panel-independent) `merge_queue:blocked` handler fires both an OS notification (resurrected the Electron `Notification` bridge) and an in-app `toast.error`, gated by a re-added Settings → Appearance → **Notifications** toggle (`fastowl:notify:mergeBlocked`, default on; OS path also needs granted permission, requested lazily). Clicking the OS notification focuses the app and jumps to the GitHub panel. The blocked badge tooltip now shows the reason.
- Kept the manual-intervention model (no auto-dequeue; auto-re-arm on a clean observation) unchanged.
- Tests: 9 `mergeBlockerReason` cases + 3 processor cases (notifies once with reason / no re-notify while blocked / reason persisted) + 2 desktop pref-helper cases. Backend green (457), desktop (36), tsc + lint clean.

## Session 43 — Remove the Inbox feature

Ripped out the standalone Inbox end-to-end. The prioritized "items needing attention" queue (new reviews/comments/CI failures/merge-ready) and the per-PR "unread updates" badges it powered are gone; PRs needing attention surface directly in the GitHub panel's Needs-attention / Mine / Review buckets.

- **Backend**: deleted `routes/inbox.ts` + its tests; dropped the `inbox_items` table (`schema.ts` + new migration `0023_drop_inbox.sql`); removed `requireInboxAccess` (`middleware/auth.ts`), `emitInboxNew`/`emitInboxUpdate` (`websocket.ts`), and the whole inbox-emission tail of `prCache.ts` (`emitDeltaInboxItems`/`createInboxItem`/bot-comment suppression). `prCache` still computes deltas + advances the PR-event cursors on `pull_requests` — that machinery just no longer materializes inbox rows. `pullRequests.ts` lost the unread-count join, the `unreadCount` field, and `POST /:id/seen`.
- **Shared**: removed `InboxItem*` / `InboxAction` / `InboxItemSource` types, the `inbox:new|update|remove` WS event types, and their `WSEventType` union members.
- **Desktop**: deleted `InboxPanel.tsx`; stripped inbox nav (sidebar Inbox entry + Active/Archive sub-views), store state/actions, `api.inbox`, `pullRequests.markSeen`, the `inbox:new`/`inbox:update` WS handlers, `useInboxActions`, and the GitHub-panel unread dots. Default panel is now **GitHub**.
- Backend suite green (445), desktop (34), tsc + lint clean.

## Session 42 — Admin-only, per-user debug panel

The debug bus exposed ALL backend traffic to any authenticated user (Session-question finding: a single global ring buffer, unscoped `/debug` routes, and a `broadcast()`-to-everyone `debug:event` sink). Locked it down and made it multi-tenant-aware so it can run in production limited to operators.

- **Admin gate**: new `users.is_admin` column (migration `0022`), surfaced on `AuthUser.isAdmin`. Granted via a `TALYN_ADMIN_EMAILS` bootstrap at login (promotes on token verify; never demotes) so no manual SQL is needed. New `requireAdmin` middleware guards every `/debug` route except `GET /debug/access` (which just reports `{admin}` so the desktop can hide the panel). The daemon internal-proxy identity is always non-admin.
- **Per-user attribution**: `DebugEvent` / `DebugRateLimitState` gain `ownerId`/`ownerLabel`. The github service registers `workspaceId → {ownerId, label}` (email or `@github`) at token load/connect; `recordHttp` / `recordRateLimit` pass `workspaceId` and the bus stamps the owner. `snapshot()` returns the `owners` list for the filter dropdown.
- **Filtering**: `getEvents`/`snapshot` take an owner filter (`<id>` | `system` | all); `/debug/events|snapshot?owner=` plumb it.
- **Optimised live stream**: the `debug:event` sink no longer `broadcast()`s to everyone — a dedicated fan-out sends only to **admin** clients, and only those whose per-client `debug:filter` matches the event's owner. So a non-admin gets nothing and an admin watching one user isn't fed everyone else's traffic over the wire. New `debug:filter` WS message + `ws.setDebugFilter()` (re-sent on reconnect).
- **Desktop**: DebugPanel gains a user-filter dropdown (All / System / per-account), re-fetches backfill + snapshot on change, pushes the WS filter, and shows an "admin-only" state when `/debug/access` says no.
- **To enable for yourself**: set `TALYN_ADMIN_EMAILS=<your login email>` in the backend `.env` and re-login.
- 14 new tests (debug bus attribution/filter + `matchesOwnerFilter`; WS admin-gating + owner-filter streaming). Full backend suite green (472), desktop (34).

## Session 41 — Global "core functionality missing" banner

Added an app-wide warning banner (full-width, top of `MainLayout`, above the sidebar) that surfaces when core functionality is unavailable — currently a disconnected GitHub, which silently pauses PR tracking, reviews, and the merge queue. Follows the silent-failure theme of Sessions 39–40: make the broken state loud instead of leaving the user to discover dead pollers.

- **`components/layout/SystemStatusBanner.tsx`**: renders a warning row per missing service (extensible array). For GitHub: distinguishes "configured but disconnected" (amber banner + **Connect GitHub** action that opens OAuth, plus a settings shortcut) from "OAuth not configured on the backend" (info, no action). Renders nothing while healthy or before the first status check (no flash).
- **`stores/workspace.ts`**: new `githubStatus` field + `setGitHubStatus` so the banner reacts app-wide without prop drilling.
- **`hooks/useSystemStatus.ts`**: mounts once in `MainLayout`, reuses `useGithubConnection` (fetch + on-focus re-check) and mirrors status into the store — so reconnecting via the browser clears the banner automatically.
- **`SettingsPanel.tsx`**: GitHub connect/disconnect now also writes the store, so an in-app disconnect surfaces the banner instantly (no focus event needed).
- 5 renderer tests (`SystemStatusBanner.test.tsx`) covering the show/hide matrix. Desktop suite green (34), tsc + lint clean.

## Session 40 — Surface GitHub token-load failures

Debugging a "no HTTP requests / no rate-limit tiles / pollers show 0 workspaces" report: the cause class is the backend loading **0 GitHub tokens** at startup, so `getConnectedWorkspaces()` is empty and every GitHub poller no-ops (0ms, no HTTP). The token-load failure was silent (only a `console.error` in `readAccessToken` on a decrypt failure — typically a `TALYN_TOKEN_KEY` mismatch vs. when the token was saved). Confirmed it's **not** a regression: no recent commit touched token loading / `getConnectedWorkspaces` / the integrations table (only the `workflow` scope constant changed).

- **`github.ts` `loadStoredTokens`**: now records a `tokens:loaded` debug event with `{loaded, failed, rows}` and an `ok:false` `tokens:load-failed` event on a hard failure, plus a clearer console summary (`Loaded N token(s) from M row(s) — K could not be read (likely a TALYN_TOKEN_KEY mismatch; reconnect GitHub to re-save)`). Makes the silent killer visible in the Debug panel's Events/Errors right after a restart, and distinguishes "no integration row" (need to connect) from "row present but undecryptable" (key mismatch → reconnect).

## Session 39 — Rate-limit tiles survive being rate-limited

Fixed the Debug panel's rate-limit cards vanishing after the account got rate-limited + the backend restarted. Root cause: `rateLimitPoller.tick()` called `getViewerLogin()` (a budgeted `/user` REST call) *first* and skipped the whole account if it failed — so when the account was rate-limited (or a restart wiped the in-memory login cache), the **free** `GET /rate_limit` was never fetched and the cards never repopulated. The cards live in an unpruned in-memory map, so they only clear on restart and then never came back.

- **`rateLimitPoller.ts`**: fetch `/rate_limit` unconditionally; the login is now a best-effort *label* only, falling back to `workspace <id8>` when it can't be resolved, so cards show even mid-rate-limit.
- **`debugBus.ts`**: prune rate-limit cards not re-observed within 3 min (≫ the 30s poll cadence). Makes cards honest if the poller/account goes away, and stops a relabelled fallback card lingering as a stale duplicate once the real login resolves.
- Note: cards are delivered via the 3s snapshot re-pull (`recordRateLimit` doesn't emit a live `debug:event`), so after enabling they populate within one poll tick.
- 4 new tests (2 poller tick label-resolution incl. the rate-limited fallback, 2 debugBus staleness pruning). Full backend suite green (461).

## Session 38 — Live merge-queue position badges

Fixed the `Queued #N` badge going stale: positions only ever updated on a manual list refresh because the live `pull_request:updated` events carried a placeholder position (the toggle route emitted `position: 0`, the processor `position: 1`), and nothing recomputed the *sibling* PRs' positions when the group's membership changed (enqueue, dequeue, merge).

- **`services/mergeQueueBroadcast.ts`** (new): single source of truth for queue position math — `computeQueuePositions(rows)` (1-based per `(repo, base)` group, FIFO by `mergeQueuedAt`) plus `broadcastMergeQueuePositions(workspaceId)`, which reloads the workspace's queued open PRs, recomputes, and emits a `pull_request:updated` per PR with its real position.
- **Wired the rebroadcast into every membership change**: the merge-queue toggle route (after enqueue/dequeue — dequeue also emits the toggled PR's cleared badge), the processor's merge-success path (survivors shift #2→#1), and the processor's `dequeue` (PR merged/closed upstream).
- **De-duped** the position logic: `routes/pullRequests.ts` now imports the shared `computeQueuePositions` for its GET list instead of a local copy, so the badge order can't drift from the order PRs actually merge.
- Also reduced the merge-queue poll interval 60s → 10s, and added the `workflow` OAuth scope so merges in large repos (PostHog/posthog) stop 403-ing on GitHub's workflow gate-check timeout (requires reconnecting GitHub).
- 5 new tests (2 broadcast integration via emit-spy, 3 parameterised `computeQueuePositions`). Full backend suite green.

## Session 37 — "Copy list" of filtered PRs

Added a **Copy list** button to the GitHub page header that copies the currently filtered PRs to the clipboard for pasting into Slack to request approvals. Writes a rich `text/html` bullet list of hyperlinks (Slack/Notion/docs paste as clickable links) plus a plain-text markdown fallback (`- [title](url)`) via a single `ClipboardItem`; falls back to `writeText(markdown)` where `ClipboardItem` isn't available. Respects every active filter (relationship/repo/search/needs-attention) since it copies off `filtered`. Toast reports the count. `GitHubPanel.tsx` only.

## Session 36 — First-run onboarding wizard

Replaced the (non-existent) onboarding with a guided, full-screen first-run wizard, fixing the dead first run the cloud-only/PR pivot left behind. Previously the app silently auto-created a "Default Workspace" on first load, dropped the user on the empty Inbox, and buried every real setup step (connect GitHub, watch repos, connect a cloud provider) in Settings.

- **Wizard** (`apps/desktop/src/renderer/components/onboarding/`): `OnboardingWizard.tsx` owns step state + a step indicator + Back/Next/Skip/Finish footer; four step components — `WorkspaceNameStep` (creates + selects the first workspace, replacing the silent default), `ConnectGitHubStep` (required; OAuth in browser, detected on focus), `WatchReposStep` (skippable-with-hint), `ConnectPostHogStep` (optional cloud agent).
- **Gate** (`App.tsx`): `AuthedApp` renders `<OnboardingWizard/>` vs `<MainLayout/>` off a new persisted `onboardingComplete` flag, waiting on a `loaded` signal from `useInitialDataLoad` so returning users never flash the wizard.
- **Store** (`stores/workspace.ts`): `onboardingComplete` flag + `setOnboardingComplete` setter, hand-rolled localStorage (`fastowl-onboarding-complete`) like the theme/debug flags.
- **Data load** (`hooks/useApi.ts`): removed the silent "Default Workspace" auto-create; added a first-load-only migration (ref-guarded so the wizard's own workspace doesn't trip it) that marks existing users onboarded; exposed `loaded`.
- **Reuse**: extracted the repo-list cache helpers into `lib/repoCache.ts` (shared key with the Settings card) and the GitHub status/focus-recheck loop into `hooks/useGithubConnection.ts`. Workspace typechecks + lints clean.

## Session 35 — Merge queue

Added a FastOwl-orchestrated **merge queue**: queue up a stack of PRs and they merge one-by-one, serialized per `(repo, base branch)`, with conflicts/behind-branches auto-fixed by the same cloud run the auto-keep-mergeable watcher uses. Solves the base-branch race — merging from the app no longer means hand-merging one PR, waiting for the base to settle, then merging the next.

- **Shared helpers** (`services/prCloudFix.ts`): extracted `resolvePostHogEnvId` + `linkedTaskStatus` + `ACTIVE_STATUSES` out of `prAutoMergeWatcher` so both background services share one copy.
- **Processor** (`services/mergeQueueProcessor.ts`): 60 s poller, mirrors the watcher. Each tick loads queued open PRs FIFO by `merge_queued_at`, groups by `(workspace, repo, base)`, and acts only on each group's head — one head per group + the single-threaded `ticking` guard + a synchronous awaited merge means two same-base PRs never both merge in a tick, while distinct bases/repos proceed in parallel. Per head: refresh stale state → merge if clean (`githubService.mergePullRequest`, drop off the queue, promote the next) → else fire the shared `buildPostHogPrompt` cloud run (which merges the base in, curing both conflicts and `BEHIND`), wait via the active-task guard, retry, blocked after 3 attempts. `merged:false` / thrown merge → stay queued and record the error.
- **The race fix**: `prNeedsFollowup` misses `BEHIND`/`BLOCKED` (exactly the post-merge state of every sibling PR), so a `needsUpdate` check funnels those into the same fix path.
- **API + DB**: migration `0021_pr_merge_queue` (`merge_queued` bool, `merge_queued_at` for FIFO order, `merge_method`, `merge_queue_state` jsonb, partial index). New `POST /pull-requests/:id/merge-queue` toggle; list endpoint computes 1-based per-group `position`; `reconcileTerminalState` drops closed/merged PRs off the queue. Queue state flows through PR payloads + the `pull_request:updated` WS event.
- **Desktop**: "Add to merge queue" toggle + status indicator on the PR detail-sheet header and a row action/badge (`Queued #N` / `Merging` / `Fixing` / `Blocked`) on the GitHub list.
- 13 new parameterised processor tests (real pglite DB, `mergePullRequest` spied) covering clean-merge, conflict→fix, BEHIND→fix, serialization, different-base parallelism, attempt cap, re-arm, `merged:false`, thrown merge, no-env, and ignore-non-queued. Full backend suite green (412 tests). Workspace typechecks + lints clean.

## Session 34 — Per-PR "auto-keep mergeable" watcher

Added an opt-in, per-PR toggle that keeps a PR mergeable unattended and indefinitely: a background watcher repeatedly fires the existing "take this PR to a clean, mergeable state" cloud run whenever the PR has a blocker (conflicts / failing required CI / changes-requested / unresolved review threads), never two at once, and keeps watching after the PR is clean so a conflict that appears days later is auto-fixed too.

- **Shared helpers** (`packages/shared/src/prMergeable.ts`): moved `prNeedsFollowup` / `buildIssuesSummary` / `buildPostHogPrompt` out of `GitHubPanel.tsx` so the manual button and the watcher build the *identical* task. The prompt builder is now parameterised (`{ owner, repo, number, summary }`).
- **Watcher** (`services/prAutoMergeWatcher.ts`): 60 s poller over `pull_requests WHERE auto_keep_mergeable AND state='open'`. Per PR: refresh stale summaries (`prMonitor.refreshPr`), skip if a linked run is active, fold the last auto-run's outcome into an attempt counter, re-arm on a mergeable observation, then fire via the shared `createCloudTask` helper. Runaway guard: pause after 3 consecutive un-mergeable auto-runs; reaching mergeable resets the counter (chosen over digest-based re-arm because the agent's own pushes change the digest).
- **Task creation** factored into `services/taskCreate.ts` (`createCloudTask`), shared by `POST /tasks` and the watcher.
- **API + DB**: migration `0020_pr_auto_keep_mergeable` (boolean `auto_keep_mergeable` + `auto_merge_state` jsonb + partial index). New `POST /pull-requests/:id/auto-keep-mergeable`; flag + compact watcher state flow through PR payloads and the `pull_request:updated` WS event.
- **Desktop**: toggle in the PR detail-sheet header (gated on PostHog Code connected) + "Watching"/"Paused" badge on the PR list row.
- 8 new parameterised watcher tests (real pglite DB) covering the decision matrix; full backend suite green (407 tests). Workspace typechecks + lints clean.

## Session 33 — Cloud-only pivot: strip local execution, build the CloudTaskProvider seam

Refocused FastOwl as a **PR-management app that delegates to cloud coding agents**. Ripped out the entire local-execution layer and folded PostHog Code into a pluggable provider abstraction. Landed as a series of small commits:

1. **Provider seam + cloud-only task queue.** New `services/cloudProviders/` (`types`, `registry`, generic `poller`). PostHog Code wrapped as `cloudProviders/posthog/provider.ts` (delegates to the existing `posthogCode/*` executor/streamer/poller — no rewrite). `taskQueue` lost the idle-agent/(env,repo)-slot/git-prep machinery; it now resolves a task's cloud-marker env → provider → `dispatch`. Neutral `CloudTaskMetadata` + `readCloudTaskMeta`/`readCloudTaskProvider` helpers in shared (legacy `posthog*` fields read through them).
2. **Generic `/api/v1/cloud-providers` route** + reusable `ensureCloudEnvironment` helper. `/posthog` kept as a back-compat alias for the existing Settings card.
3. **Strip.** Deleted the daemon services (registry/ws/proxy/auto-update) + `/daemon-ws`, agent/agentStructured/claudeCli/ai (local Claude spawning), permission service/hook/inbox, backlog + continuousBuild, git/gitContext/gitLogService/taskCommitSnapshot/taskFileWatcher, and the agents/permission/backlog/daemon routes. Slimmed `routes/tasks.ts` to the cloud surface and `routes/environments.ts` to list+delete. `taskPullRequest` → dormant stub. Deleted `packages/daemon`, the shared `daemonProtocol`, and the daemon CI. Desktop: removed the local-daemon lifecycle (main IPC/menu/preload), `useLocalDaemon`, `AddEnvironmentModal`, and the Settings Environments/Continuous-Build sections.
4. **Schema collapse** (migration `0017_cloud_only`): wiped tasks, dropped `agents`/`backlog_*` tables, slimmed `environments` to a secret-free marker, dropped `tasks.assigned_agent_id`/`terminal_output`.
5. **CLI/MCP**: dropped backlog commands/tools + `mark_ready_for_review`.

Full workspace typechecks; 365 backend tests pass. Design + remaining work (Codex Cloud, Claude Routines) in [`CLOUD_PROVIDERS.md`](./CLOUD_PROVIDERS.md). Note: the daemon-everywhere / continuous-build roadmaps are now superseded.

## Session 32 — Link PR-fix tasks to their PR row + live in-progress indicator

Starting a task from a PR row ("Get PR mergeable" / "Address PR") now **associates the task with that `pull_requests` row**, and the GitHub list shows a status-aware badge on the row that deep-links to the task.

- **Linking.** `CreateTaskRequest` gains optional `pullRequestId`. New `attachTaskToPullRequestRow()` in `prCache.ts` sets `task_id` by row id (workspace-scoped; **overwrites** any prior link so the row tracks the *active* fix task — the reverse of `linkTaskToPullRequest`, which is sticky for PRs a task *opens*) and emits `pull_request:updated`. The tasks `POST` route links best-effort (fire-and-forget) after insert.
- **Indicator.** `PRTableRow` reads the linked task's live status from the workspace store (`task:status` keeps it current). Shows **"Working"** (spinner) while `pending/queued/in_progress`, **"Review"** (amber) while `awaiting_review`, and **nothing** once `completed/failed/cancelled` — matching "indicator while running, gone when complete". Unknown/unloaded status falls back to a plain "Task" badge so the link isn't lost. Clicking opens the task (`selectTask` + Queue panel).
- **Button gating.** The start-task buttons suppress while a task is active on the row (create-task hidden via `!taskActive`; "Get PR mergeable" disabled with a clearer tooltip) so you can't double-launch. Both create handlers pass `pullRequestId` and optimistically set the row's `taskId` so the badge appears instantly. The `pull_request:updated` handler now patches `taskId`.
- **Tests.** 4 new `attachTaskToPullRequestRow` cases (set+emit, overwrite, unknown-id no-op, cross-workspace refusal). prCache suite green (32 tests); typecheck + lint clean across shared/backend/desktop.

## Session 31 — Instant PR panel switching (seed-from-cache) + Esc to close

Switching PRs felt laggy because `PRDetailSheet` blocked on a full `GET /pull-requests/:id` round-trip every time. Now the list passes the already-loaded row (`seedRow`) into the panel; the panel renders that cached summary **instantly** (title, branch, status pill, check rollup) and refreshes the live detail (reviews/files/check rows/body) in place.

- **`view` selection** (`useMemo`): the fetched `data` once it matches the current `pullRequestId`, else the `seedRow` while the fetch is in flight. An id guard stops the previous PR's detail flashing during a switch (and the `pull_request:updated` WS patch now also guards `prev.row.id === p.id`).
- **Minimal spinner**: a small `Loader2` next to the title while `detailPending` (current PR's detail fetch unresolved), instead of a full-panel "Loading…". Threaded into `OverviewTab` ("Loading description…") and `ChecksTab` ("Loading checks…") so they show a spinner rather than the empty/"unavailable"/GitHub-fallback states while loading. The "Detail fetch unavailable" note only shows once the fetch resolves empty.
- **Esc closes the panel** (`keydown` listener, both layouts). QueuePanel's overlay usage passes no `seedRow`, so it keeps the original full-loading behaviour — unchanged except it now also closes on Esc.

## Session 30 — Fix: switching the open PR detail panel from the list

The Session 28 "shift the list left" margin hack didn't actually fix switching — `marginRight: min(42rem, 100%)` collapses the list to zero width on any content area ≤ 42rem (common at typical window sizes), so rows still weren't clickable and the panel never switched. Replaced it with a real split layout: on the GitHub page the `PRDetailSheet` now renders as an **in-flow flex sibling** beside the list (new `layout="inline"` prop) instead of a `fixed` overlay, so the list keeps `flex-1` width and stays clickable; clicking another PR changes `selectedId` and the already-mounted sheet refetches. `QueuePanel` keeps the default `layout="overlay"` (unchanged). The sheet's container class switches between `h-full shrink-0` (inline) and the original `fixed inset-y-0 right-0 z-40 shadow-2xl` (overlay).

## Session 29 — Replace hand-rolled markdown with react-markdown

Ripped out the bespoke `renderMarkdownish` parser (`apps/desktop/src/renderer/lib/markdown.tsx`) and rebuilt it on **react-markdown + remark-gfm + rehype-raw + rehype-sanitize**. The hand-rolled parser kept hitting gaps on real PR/review content (tables, then `<details>` — patched twice); the library handles GFM (tables, task lists, strikethrough, autolinks) and raw HTML for free, sanitized.

- **Same public API.** `renderMarkdownish(text, variant)` is now a thin shim over a new `<Markdown text variant />` component, so all four call sites (`AgentConversation` feed, `PRDetailSheet` surface ×3) are unchanged. The `feed`/`surface` palette split is preserved via a per-variant `components` map (links, code/pre, headings, lists, blockquote, hr, tables, details/summary, img).
- **Safety.** `rehype-raw` → `rehype-sanitize` (extended `defaultSchema` to allow `<details>`/`<summary open>`) so untrusted GitHub HTML renders without XSS.
- **Jest + ESM.** react-markdown's plugin tree is pure ESM and breaks ts-jest's CommonJS transform — followed the repo's existing pattern (the `@pierre/diffs/react` mock) and stubbed `react-markdown` / `remark-gfm` / `rehype-raw` / `rehype-sanitize` via `moduleNameMapper` + `.erb/mocks/*`. Markdown-rendering correctness now relies on react-markdown's upstream tests; our jest test is a wrapper smoke test (the old DOM-level table/details tests were removed since the renderer is mocked). Verified the real bundle with a production `build:renderer` (webpack resolves the ESM cleanly).

## Session 28 — PR detail panel polish (checks filter, reviews experience, panel switching)

Four UX improvements to the PR detail side-panel (`PRDetailSheet`) and the GitHub list:

- **Checks tab — tile filters.** The Passed/Failed/Running/Skipped rollup tiles are now toggle buttons (`CheckCountTile` → `<button>` with `aria-pressed` + ring highlight). Clicking one filters the per-check list to that state; clicking again clears. Tiles with a zero count are disabled.
- **Checks tab — failed first.** The per-check list is sorted by a fixed state rank (`failure → in_progress → pending → success → skipped`, unknown states last) so anything needing attention sits at the top.
- **Reviews tab — full GitHub-like experience.** New backend endpoint `GET /pull-requests/:id/reviews` (`fetchPRReviewDetail` / `decodeReviewDetail` in `githubGraphql.ts`) does one GraphQL round-trip for every submitted review (with body), every inline review thread (grouped, with diff hunk + resolved/outdated state), and the top-level conversation comments — all with author avatars and markdown bodies. The tab fetches this on open and renders Reviews / Inline comments (unresolved-first, with an unresolved count) / Conversation sections. Replaced the old terse `ActivityList` link-outs.
- **PR list — switch the open panel.** The detail panel overlays the right edge; the GitHub list now shifts left (`marginRight: min(42rem, 100%)`) while a PR is selected, so every row stays visible and clicking another PR switches the panel.

New renderer API types: `PRReviewDetail` / `PRReviewThread` / `PRReviewThreadComment` / `PRReviewDetailReview` / `PRConversationComment` + `pullRequests.reviews(id)`. Five new `decodeReviewDetail` tests (filtering, sort order, diff-hunk extraction). Typecheck + lint clean, backend suite green.

## Session 27 — "Get PR mergeable" follow-up button + unresolved-comment count

Added a one-click way to dispatch a **PostHog Code** cloud run that takes a PR to a clean, mergeable state (resolve every review comment, get CI green, resolve conflicts — looping until all three hold). Modelled on the `task-script/pr_review_followup/create_pr_tasks.py` prompt.

- **Unresolved review thread count surfaced in the GitHub list.** Extended the batched GraphQL fetch (`services/githubGraphql.ts`) with an aliased `unresolvedThreads: reviewThreads(first: 100) { nodes { isResolved } }`, counting unresolved into a new `PRSummary.unresolvedReviewThreads`. Persisted through `prCache` (`summaryToJsonb` / `rowToSummary` / placeholder) and exposed on the renderer `PRSummaryShape` (optional, for rows cached before the field existed). Rendered as an amber `MessageSquare N` badge next to the Status pill in `GitHubPanel`.
- **The button** sits in the row action cluster, immediately left of the copy-branch button. Only rendered when PostHog Code is connected for the workspace *and* the PR is open; disabled (greyed) unless the PR actually has something to fix — `prNeedsFollowup()` = merge conflicts ∥ changes-requested ∥ failing checks ∥ `unresolvedReviewThreads > 0`.
- **Dispatch path:** builds the full follow-up prompt (`buildPostHogPrompt`) and creates a `pr_response` task with `assignedEnvironmentId` = the auto-provisioned `posthog_code` env, which the task queue already routes to `dispatchTaskToPostHogCode`. Then jumps to the new task. PostHog status is fetched via `api.posthog.getStatus`; the cloud env id comes from the workspace store.
- **Tests:** two new decode cases in `githubGraphql.test.ts` (counts unresolved; defaults to 0 when absent); updated the three `PRSummary` test builders. Full backend suite green (117).

## Session 26 — PostHog Code: cloud execution provider

Added **PostHog Code** as a new way to run tasks — a `posthog_code` environment type that delegates the entire agent loop to PostHog's sandboxed cloud runners instead of driving Claude locally over a daemon. Landed in two commits (backend, then desktop UI).

**The key insight:** PostHog Code is a *delegation* provider, not a daemon transport. FastOwl's existing model drives the agent itself (spawns `claude -p`, parses JSONL, branches git, auto-commits → `awaiting_review`). PostHog Code instead owns the whole loop on its own machine (clones repo, runs agent, commits, pushes, opens a PR). So FastOwl's role becomes **create → poll → ingest the PR**. It's a new execution provider at the task-queue level, *not* a new entry in the daemon `stream_spawn`/`git` wire protocol.

**API used** (`{host}/api/projects/{projectId}`, `Authorization: Bearer <personal key>`): `POST /tasks/` (create), `POST /tasks/{id}/run/` (`{mode:'background', runtime_adapter, model}`), `GET /tasks/{id}/` → `latest_run.{status, branch, output, error_message, log_url}`. Run status enum `not_started|queued|in_progress|completed|failed|cancelled`. PostHog auto-detects the opened PR URL and attaches it to the task, so we scan the task/run JSON for the first `github.com/.../pull/N`.

- **Backend** (`services/posthogCode/`): `client.ts` (typed REST), `credentials.ts` (per-workspace key stored encrypted on the existing `posthog` integration row, reusing `tokenCrypto`), `executor.ts` (create remote task + start run, stash `posthogTaskId/posthogRunId` on `task.metadata`, idempotent), `poller.ts` (10s reconcile of in-flight runs → `awaiting_review` when a PR opened, else `completed`; `failed`/`cancelled` → `failed`; links the PR via `linkTaskToPullRequest` so it flows into the existing PR monitor + inbox).
- **Task queue fork:** `posthog_code` tasks bypass the idle-agent / `(env,repo)` slot / concurrency machinery entirely (no working-tree contention in the cloud — concurrency control dropped by design) and are excluded from stuck-recovery (they have no FastOwl agent). Cloud envs are opt-in: excluded from the "any connected env" default pick.
- **Auth model:** key + project id live **per workspace** (the `posthog` integration row); the env is a secret-free marker. Created/booted as `connected` with no pairing.
- **Routes:** `/posthog` workspace-credential CRUD — key is write-only over the API and validated (`ping`) before persist.
- **Desktop:** Add-Environment "PostHog Code (cloud)" option; Settings → Integrations PostHog Code card; Create-Task runtime/model overrides when a cloud env is picked; a cloud-run banner (status + log link) in the task detail. PR pill renders from `metadata.pullRequest` once the poller links it.

**Open follow-ups:** confirm the exact PR-URL field against a live response (currently regex-scans the whole task/run JSON); optional live transcript via the `GET …/runs/{id}/stream/` SSE endpoint (left a clean seam, not built — decision was status+final-result only).

**Test note:** full backend suite shows ~22 `PGlite is closed` cleanup failures under the parallel run (pre-existing infra flakiness); all touched files pass clean in isolation (taskQueueProcess 9/9, environments+tasks+environmentService 65/65).

## Session 25 — GitHub page: bug fixes, row actions, unread dots, review-requested PRs

Continuation of the Conductor-parity work, focused on the GitHub page (`GitHubPanel.tsx`) after a full assessment of its bugs/gaps (#1–#9). Landed in four commits:

- **Quick fixes + table polish (#1 #2 #3 #9).** Refresh now triggers a real GitHub force-poll (`repositories.forcePoll()`) then re-reads the cache — previously it only re-read the local DB, so "Refresh" never actually hit GitHub. Added a "Connect GitHub" empty state (via `github.getStatus`) so a disconnected workspace no longer shows the same misleading "no PRs match" message as a connected-but-empty one. Sortable Updated column, live counts on the Open / Needs-attention pills, keyboard-navigable rows, a Task badge that deep-links to its task, and fixed the stale tabs doc comment.
- **Row actions (#8).** Each PR row reveals on hover a squash-merge action (confirm-gated, shown only when GitHub reports the PR mergeable, reusing `pullRequests.merge`) and a create-task action that spins up a `pr_response` task for the PR and jumps to it.
- **Unread indicators (#7).** A blue dot + count on PRs with unread activity. Derived with **zero schema change** from unread `inbox_items` linked to a PR via the existing `data->>'prUrl'` jsonb key (there's no inbox→PR FK). The list route (`GET /pull-requests`) now returns `unreadCount` per row via one grouped query; opening a PR clears the dot and flips its inbox items to read via new `POST /pull-requests/:id/seen`; an `inbox:new` WS event bumps the dot live. +4 route tests.
- **Review-requested PRs (#4).** The monitor previously watched only PRs authored by the connected user. It now also watches PRs where the user is a requested reviewer (`requested_reviewers` from the REST list), persisting a new `review_requested` boolean column (migration `0014`). `pollRepo` widens the filter and threads the flag through `upsertFromBatchResult` → `upsertRow`. `sweepClosed` gained a guard: a review-requested PR drops off the watch list the moment the user reviews it but stays OPEN on GitHub, so we no longer wrongly mark still-open PRs closed. The list route gained a `relationship=authored|review_requested|all` filter, the page a Mine/Review/All pill group, and review-requested rows a purple "Review" badge. +6 tests (3 monitor, 1 route filter, plus sweep-guard + flag assertions).

**Migration note:** `drizzle-kit generate` is currently broken by a pre-existing snapshot collision in `meta/`, unrelated to this change — `0014_pr_review_requested.sql` + the `_journal.json` entry were hand-written to match convention (the runtime postgres migrator only reads the journal + `.sql` files).

**Recovered session:** this work resumed a prior session (`03099785…`) that crashed mid-research on a `thinking`-block API error before writing any code.

## Session 24 — Conductor-parity polish (feed perf, PR diffs, merge, markdown)

Kicked off after comparing the task view against Conductor (conductor.build). Goal: close the "feels buggy / lower quality" gap. Full assessment + remaining backlog in [`docs/QUALITY_PARITY.md`](./QUALITY_PARITY.md). Landed in four commits:

- **Feed performance (the main "sluggish" cause).** Every stream-json `task:event` did an O(n) dedup + O(n log n) re-sort of the whole transcript AND triggered a full React re-render — dozens of times a second during a turn. Now: `task:event` is buffered per task in `useApi.ts` and flushed once per frame (`setTimeout(40ms)` so it survives backgrounding); append is the hot path, re-sort only on a detected out-of-order seq; drains on teardown. `BlockView` in `AgentConversation.tsx` is now `React.memo`'d with a cheap render-affecting signature (`blockSignature`) so a transcript update only re-renders the live streaming tail + any mutating permission card, not every settled block.
- **PR file diffs in-app.** `GET /pull-requests/:id/files` exposes the previously-dead `githubService.getPRFiles`. The `PRDetailSheet` Files tab now fetches the list, shows a changed-files summary (count + total +/-), and renders each file's diff inline via `@pierre/diffs` `PatchDiff` (the same viewer the task Files tab uses) in an expandable accordion. GitHub's hunks-only `patch` is wrapped in a synthesised `diff --git`/`---`/`+++` header (`toUnifiedDiff`) so added/removed files render as pure inserts/deletes. +4 route tests.
- **In-app merge + per-check breakdown.** `POST /pull-requests/:id/merge` (squash default) wraps `githubService.mergePullRequest` and force-refetches so the row flips to merged immediately. The sheet shows a green Merge button only for an open, mergeable PR, behind a two-step confirm. **This deliberately reverses the Phase-7 decision** to make all PR writes deep-links — merge is now the one in-app write path; review/comment composition still deep-links out. Per-check rows (`checkContexts`: name, normalized state, link) are now exposed on the live `PRSummary` detail fetch (data was already normalized for the rollup counts; not persisted to the cached summary, so no DB bloat) and rendered as individual rows in the Checks tab. +1 graphql decode assertion.
- **Richer markdown in the feed.** `renderMarkdownish` (still dependency-free) now covers headings, bullet/numbered lists, blockquotes, horizontal rules, and an inline parser for `**bold**`, `*italic*`, `[links](url)`, and `` `code` ``. Unrecognised input still falls through as a plain paragraph.

**Already-fixed-in-code backlog items** confirmed during the sweep: the "duplicate Stop button" (QueuePanel intentionally renders none — TaskTerminal owns Finish/Abort) and the "non-functional inbox 3-dot menu" (fully wires markRead/archive/delete) were both already resolved.

**Deferred** (need backend contract work — see QUALITY_PARITY.md): composer model picker + attachments (adding non-functional UI would reintroduce the placeholder feeling we're removing), a true simultaneous 3-pane layout (the PR sheet overlay already gives task→PR continuity), and desktop component/E2E test coverage.

## Session 23 — PR / CI tracking rebuild (Phases 1–7)

Replaces the per-PR-REST-fan-out poller + the lone PRListWidget with a batched-GraphQL DB-as-cache pipeline plus a real GitHub page and a task-screen status pill. Inspired by supacode's `batchPullRequests` + `statusCheckRollup` design (see `docs/SUPACODE_COMPARISON.md`).

- **Phase 1 — schema + GraphQL helper.** `pull_requests` table (DB-as-cache: minimal jsonb summary + cursors, no per-check rows, no raw payload). `services/githubGraphql.ts` with `batchPullRequests` (chunks of 25, up to 3 concurrent queries), `normalizeCheckState` (collapses GitHub's three-axis status/conclusion/state into one verdict), `computeBlockingReason` (mergeable + mergeStateStatus + reviewDecision + checks.failed → mergeable | merge_conflicts | changes_requested | checks_failed | blocked | unknown), `computeCheckDigest` (hash of head_sha + sorted check states for cheap "checks changed?" detection).
- **Phase 2 — prCache + cursor deltas.** `services/prCache.ts` with `getOrFetchPRSummary` (TTL hit / GraphQL fetch on miss), `forceFetchAndUpsert` (always GraphQL), `upsertFromBatchResult` (caller already has summary), and pure `computePRDeltas` (walks freshest-first arrays up to the persisted cursor; avoids re-emitting CI-failure on a still-failing PR via digest scan). Rewrote `services/prMonitor.ts`: removed the in-memory state map (lost on every restart, the source of "unread events vanishing on deploy"), per-tick REST list of user-authored open PRs filtered by `currentUserLogin`, batch-fetch stale ones via GraphQL, sweep-closed for rows that disappear from the open list. Same four inbox types preserved.
- **Phase 3 — read routes + WS.** Four `/api/v1/pull-requests` endpoints (list / get / refresh / focus). New `pull_request:updated` WS event fires on every upsert. Detail endpoint returns the persisted row + a fresh GraphQL fetch for recentReviews/comments (cache fallback when GraphQL is down).
- **Phase 4 — task-screen pill.** `widgets/PRStatusPill.tsx` (blocking-reason variants + 5-segment check rollup bar), `widgets/PRDetailSheet.tsx` (slide-in side panel — skeleton in this phase, tabs in Phase 5). Wired into `QueuePanel` task header. `prCache.linkTaskToPullRequest` seeds the row at PR-open time with task_id (race-safe), so the pill resolves the linked PR via `task.metadata.pullRequest.id`.
- **Phase 5 — GitHub page rebuild.** Replaces `PRListWidget` (deleted in Phase 7) with a real table + filter bar (state pills / repo dropdown / needs-attention / search). Side-sheet got Overview / Checks / Reviews / Files tabs. WS-driven row patching (no full refetch on every event).
- **Phase 6 — adaptive polling.** `services/prFocus.ts` — in-memory focus + 5s post-refresh cooldown registry. `prMonitor.filterStale` consults `ttlFor` per row (30s focused / 60s unfocused / Number.MAX_SAFE_INTEGER while in cooldown). Poll tick dropped to 30s. Desktop declares focus from both surfaces (task screen pill + GitHub-page detail sheet).
- **Phase 7 — cleanup.** Deleted `PRListWidget` + `PRDetailModal` + every `api.github.*` PR-management method (list/get/files/checks/create/merge/review/comment) + the matching backend routes. `githubService.createPullRequest` stays (used by `openPullRequestForTask`). Aligned `InboxItemType` with what the backend emits (`pr_review`, `pr_comment`, `ci_failure`, `pr_ready`) — was previously `pr_ci_failure` / `pr_ready_to_merge` and missing `pr_comment` entirely. Added the missing `pr_comment` icon to InboxPanel.

**Tests**: 147 across the new surface (38 GraphQL helpers, 22 prCache + 3 linkTaskToPullRequest, 8 prFocus, 18 prMonitor poll, 18 routes, 6 schema, plus 12 repo CRUD + 12 taskPullRequest + 10 routes/github survivors).

## Session 22 — Hardened auto-commit; refuse to advance silently

Re-litigates the "task hits awaiting_review with uncommitted files in the working tree" symptom. Forensic on the prod DB found two real shapes: (a) `metadata.autoCommit` getting silently overwritten when the commit DID happen — `autoCommitAndSnapshot`'s persist racing with the fire-and-forget `void recordGitCommand` writes from inner `gitService` calls, both doing un-serialized `SELECT metadata → modify → UPDATE`, last writer wins; (b) `commitAll` reporting `no-changes` even on a dirty working tree, with no signal in the UI and the task auto-advancing to `awaiting_review` where Reject would discard the work.

- **Per-task metadata mutex** (`services/taskMetadataMutex.ts`, new): `patchTaskMetadata(taskId, patch)` serializes every metadata RMW per-task. `gitLogService.recordGitCommand`, `taskCommitSnapshot.persistAutoCommitStatus`, `writeFinalFilesSnapshot`, `taskPullRequest.openPullRequestForTask` (success + error paths), and `taskQueue` rollback's `lastScheduleError` writer all route through the same chain. Atomic SQL `||` jsonb merges (agent.ts session_id_captured + runtime tag) stay as-is — they're already safe.

- **Hardened `autoCommitAndSnapshot`** (`services/taskCommitSnapshot.ts`): pre-flight `getPorcelainStatus` snapshot, post-commit verification, branch-ahead check via new `gitService.commitsAhead`. Result type grows an `advanceOk: boolean` contract — callers MUST honour it. New failure modes: `dirty-after-commit` (loud red banner, working tree still dirty after `add -A` + `commit`; most likely cause is wrong cwd or daemon misroute), `no-changes-no-commits` (clean tree but branch has 0 commits ahead of base — the agent didn't actually do anything), `wrong-branch` (couldn't switch HEAD onto the task branch). `no-changes` split into `no-changes-prior-commits` (advanceOk: true — Claude already committed) vs `no-changes-no-commits` (advanceOk: false). Every outcome persists a structured `metadata.autoCommit` record with reason, error message, and a porcelain preview.

- **Block the awaiting_review transition on hard failure**: `agent.handleStructuredExit`, `agent.maybeAutoFinishAgentTask`, and `POST /tasks/:id/ready-for-review` all check `result.advanceOk`. On false they leave the task in `in_progress` (not failed — failed exposes Reject which destroys the dirty tree) and emit `task:status` so the desktop re-renders. The route returns 409 with the reason instead of silently flipping to awaiting_review.

- **UI surface** (`QueuePanel.tsx`): three new banners above the tabs. Loud red on `in_progress + advanceOk=false` with a "Retry auto-commit" button (re-runs `/ready-for-review`, the same code path); subtle green on `awaiting_review + committed` showing sha + message; subtle amber on `awaiting_review + no-changes-prior-commits` ("branch already had commits — nothing new to add"). Hooks up to existing `useTaskActions().readyForReview`.

- **Tests**: `helperServices` autoCommit suite rewritten for the new shape — `advanceOk`, the four new failure modes (dirty-after-commit, no-changes-no-commits, wrong-branch, error), separate prior-commits-vs-no-commits assertions for the no-changes split. `tasksLifecycle` adds the 409 path on `advanceOk=false` and asserts the task stays `in_progress`. `agentLifecycle` mocks updated to the new result shape. All 572 backend tests pass; typecheck + lint clean.

## Session 21 — Split commit off approve; cache diffs on the transition

Moves the auto-commit + file-diff snapshot from `/approve` to the `in_progress → awaiting_review` transition. Motivation: the Files tab used to go blank once the env disconnected (because `getChangedFiles` is a live git query), and the working tree stayed dirty until the user approved, blocking back-to-back tasks on the same repo. With the snapshot persisted on the transition, the Files tab survives env offline, and the approve button shifts role — it's now "Create PR", the terminal step.

- **`autoCommitAndSnapshot(taskId)`** (`services/taskCommitSnapshot.ts`, new): checks out the task branch, regenerates the commit message via `generateCommitMessage`, runs `commitAll`, then persists a `{files[], perFileDiffs}` snapshot on `task.metadata.finalFiles` (per-file diff capped at 50 k chars). Same shape the old approve path wrote; overwrites on each call so follow-up rounds produce a fresh cumulative snapshot. Non-fatal on empty-changeset, env offline, or any git error — callers always transition.

- **Wired into all three `in_progress → awaiting_review` sites**: `POST /tasks/:id/ready-for-review`, `AgentService.handleStructuredExit` (one-shot clean exit), and `AgentService.maybeAutoFinishAgentTask` (interactive turn-complete auto-finish). Replaced the old `prefetchCommitMessage` fire-and-forget at each site; `services/commitMessagePrefetch.ts` and the `GET /tasks/:id/proposed-commit-message` route are gone.

- **`/approve` slimmed to push + PR + completed** (`routes/tasks.ts`): drops commit/snapshot logic (done earlier on the transition). Still calls `autoCommitAndSnapshot` as a safety net on entry — covers pre-refactor tasks, env-was-offline-at-transition tasks, and manual tweaks made in `awaiting_review`. Dirty-tree check remains as a post-push guard.

- **State-aware Files-tab routes** (`GET /tasks/:id/diff/files`, `/diff/file`): `completed` → snapshot only. `awaiting_review` → try live git, fall back to `metadata.finalFiles` if the env's offline or git throws. Everything else (in_progress etc.) → live only (no fallback, to avoid showing stale snapshots from a previous round). New `source: 'live' | 'cache'` field on the response; `useTaskFiles` surfaces it so the UI can indicate offline state later.

- **UI**: `QueuePanel.tsx` "Commit & push" button → "Create PR" (one-click, uses `GitPullRequest` icon). `ApproveTaskModal.tsx` deleted — commit message isn't user-editable anymore since the commit already happened. `api.tasks.approve` drops its `commitMessage` param; `proposeCommitMessage` is gone.

- **Tests**: helperServices — new `autoCommitAndSnapshot` suite covering all five `reason` branches, cumulative-snapshot overwrite on re-run, and non-throwing error surface. routes/tasks — new awaiting_review cache-fallback test, in_progress-doesn't-fall-back-to-stale-cache test, `source: 'live'` assertion on the live path. routes/tasksLifecycle — approve tests rewritten for push+PR semantics (no more commit exit-code scripting), new ready-for-review assertion that autoCommit fires, empty-changeset still transitions. All 564 backend + 98 daemon tests pass.

## Session 20 — Git-centric task flow (Phase 14.2–14.5)

Closes the loop on Phase 14: tasks now own their branch end-to-end, from a synced base at start through commit + push on approve. Landed together so each piece makes sense alongside the next — a partial slice here would leave tasks in a worse state than before.

- **`prepareTaskBranch` with base sync** (`gitService.ts`): one entry point for "start a task on this repo" — fetches the default branch, fast-forwards to origin, then creates `fastowl/<id>-<slug>` off it. Refuses to proceed if the tree is dirty (the slot guard should have prevented it) or if the base has diverged from origin (fails loud rather than branching off stale state). Wired into both `POST /tasks/:id/start` and `taskQueue.processQueue` — previously the scheduler's auto-pick path skipped branch setup entirely and edited whatever happened to be checked out.

- **(env, repo) single-slot guard** (`findTaskHoldingEnvRepoSlot` in `taskQueue.ts`): an `in_progress` or `awaiting_review` task holds the working tree for its `(assignedEnvironmentId, repositoryId)` pair. Scheduler skips queued tasks whose pair is held; `/start` returns 409. Awaiting-review keeps the slot because the working tree is still dirty with its work — approve or reject frees it.

- **`/approve` → commit + push** (`routes/tasks.ts`): new `gitService.commitAll` (staged via base64→stdin for arbitrary messages, no shell-escape concerns) + `pushBranch` + `getDiffStat`. Default commit message comes from `generateCommitMessage` in `services/ai.ts` — Claude Haiku 4.5, same pattern as `generateTaskTitle`, with the diff truncated to 6k chars. User can override via the approve modal's textarea or POST a `commitMessage` field. On push success, check out base and `git branch -D <task branch>` so the slot is free for the next task; remote branch stays.

- **`ApproveTaskModal`** (`components/modals/`): opens on Approve click; fetches the proposed message from `GET /tasks/:id/proposed-commit-message`, shows it in an editable textarea, submits `commitMessage` with the approve call. Shift-click bypasses the modal for users who trust the LLM.

- **`/reject` → stash to backup + reset tree**: new `gitService.stashToBackupRef` captures the current working tree (via `git stash create` + `update-ref`) into `refs/fastowl/rejected/<taskId>`, then `resetToBase` does `checkout -f` / `reset --hard origin/<base>` / `clean -fd`. The task goes back to `queued` with `branch` cleared so retry gets a fresh `prepareTaskBranch`. Rejected work is recoverable with `git checkout -b <name> refs/fastowl/rejected/<taskId>`.

- **Live file-change view** (Files tab). New `taskFileWatcher` service subscribes to `agentStructuredService`'s `event` stream, watches for `tool_use` blocks in `{Edit, Write, MultiEdit, NotebookEdit, Bash}`, debounces 500ms, runs `git diff --numstat` + `ls-files --others` on the task's env, and broadcasts a new `task:files_changed` WS event. New endpoints `GET /:id/diff/files` and `/diff/file?path=...` back the desktop UI. Terminal/Files tabs in the running-task view; Files tab replaces the inline diff in awaiting_review. Per-file diff viewer includes an in-flight-write pulse dot derived from unmatched `tool_use` events, and caps rendering at 2k lines. Old `TaskDiff.tsx` removed — `TaskFilesPanel` supersedes it.

Explicitly deferred: git worktrees (would drop the single-slot constraint but each worktree needs its own `node_modules` — monorepo pain), PR creation button, resume-task-on-different-env. See Phase 14.6/14.7 in ROADMAP.

## Session 19 — Daemon everywhere (Phase 18.5)

One-session refactor that collapses `local`/`ssh`/`daemon`/`coder` env types into `local | remote` with a single transport: every environment is backed by a `@talyn/daemon` process dialling the backend over WebSocket. The immediate trigger: backend restart was SIGPIPE-killing local tasks because the child's stdin was piped directly to the backend process. The daemon now owns those pipes, so backend deploys don't take down in-flight work.

Eight slices, each a landable git push to `main`. Design doc: [`DAEMON_EVERYWHERE.md`](./DAEMON_EVERYWHERE.md) — kept as the live task list throughout.

- **Slice 1 — single-file daemon binary** (`8b26059`): `packages/daemon/scripts/build-binary.sh` + `.github/workflows/build-daemon-binaries.yml` cross-compile `bun build --compile` to five targets (darwin-arm64/x64, linux-x64/arm64, windows-x64) on one Ubuntu runner. `ws` + workspace imports work under `bun --compile`, verified by the smoke test that runs the linux binary with no args and checks the config-resolution error message.

- **Slice 2 — bundle binary in the Electron `.app`** (`4518746`): platform-specific `extraResources` entries in `apps/desktop/package.json` using `${arch}` macros; each packaged build pulls the matching binary from `packages/daemon/dist/fastowl-daemon-*` and drops it at `Contents/Resources/daemon/fastowl-daemon`. Root `npm run package` runs `build:binary:all -w @talyn/daemon` before invoking electron-builder. `publish.yml` gains a `setup-bun` step.

- **Slice 3 — localDaemon install module** (`81bfb4a`): new `apps/desktop/src/main/localDaemon.ts`. macOS writes `~/Library/LaunchAgents/com.fastowl.daemon.plist` (`KeepAlive=true`, `RunAtLoad=true`, logs to `~/Library/Logs/FastOwl/`) and calls `launchctl bootstrap gui/<uid>` — `bootout` first so re-install is idempotent. Linux writes `~/.config/systemd/user/fastowl-daemon.service` with `Restart=always` and runs `systemctl --user daemon-reload && enable --now`. Windows deferred. Dev mode spawns `tsx packages/daemon/src/index.ts` under Electron's lifetime for fast iteration.

- **Slice 4 — auto-pair on first launch** (`806bfef` + fixes): IPC handlers (`daemon:is-paired`, `daemon:host-label`, `daemon:configure-and-start`, `daemon:ensure-running`) in `main.ts`; preload bridge; renderer `useLocalDaemon()` hook in `AuthedApp`. Flow: after login, the hook creates a "This Mac (<hostname>)" env, mints a pairing token, hands it to main, main writes `~/.fastowl/daemon.json` + spawns/installs the daemon. Follow-ups landed same session: (a) daemon accepts `pairingToken` from the config file as a fallback (`141ccd3`); (b) `wss`/`daemonWss` routing fixed — the `{server, path: '/ws'}` auto-handler was aborting every non-`/ws` upgrade with 400, so the local daemon could never connect. Both WSS's are now `noServer: true`, dispatched by path in one handler. (c) `useLocalDaemon` looks up an existing "This Mac" env before creating, so failed pairs don't accumulate orphans (`6677b00`). (d) Local daemon env defaults to `autonomousBypassPermissions: false` (the override is for remote VMs) (`ad4ed76`).

- **Slice 5 — collapse env types** (`7907b35`): `EnvironmentType = 'local' | 'remote'`. Migration `0009_daemon_everywhere.sql` rewrites existing `daemon`-with-"This Mac" name → `local`, other `daemon` → `remote`, deletes stale `ssh`/`coder` rows. `services/environment.ts` rewritten ~200 LOC shorter — no switch on `env.type`, everything routes through `daemonRegistry`. Deleted: `services/ssh.ts`, `services/daemonInstaller.ts`, the SSH auto-install route, `docs/SSH_VM_SETUP.md`, `ssh2` + `@types/ssh2` deps. `AddEnvironmentModal` simplified from 626 → 210 LOC (one flow: name → pair → poll). SettingsPanel branches on `local`/`remote`. Dockerfile drops its `npm rebuild ssh2` step — backend now has zero native deps.

- **Slice 6 — session survival across backend restart** (`0cb795a`): the payoff. Daemon hello now carries `activeSessions: [{sessionId, pid, startedAt}]`. Backend `daemonRegistry` stores `liveSessionIds` per connected daemon, exposes `isSessionLive()` + `connectedEnvironmentIds()`, emits `daemon:connected`. `agent.cleanupStaleAgents` rewritten from "blanket-fail on boot" to a 60s-grace reconcile sweep with a fast path: once every expected env's daemon has dialled in, sweep immediately. Follow-up (`f93267e`): `agentStructuredService.resumeRun()` rehydrates per-run state from `tasks.transcript` + re-subscribes to session events, so surviving agents produce live UI events — not just stay alive. Final polish (`36fcc04`): `permission_token` column on agents + `permissionService.rehydrateRun()`; a child mid-PreToolUse at restart continues to authenticate.

- **Slice 7 — lifecycle surface + uninstall flow** (`02c1b5c`): Settings → Environments "This Mac" card shows launchd install + PID status, refreshes every 5s, has a Restart button. App menu → Daemon submenu with Restart + "Uninstall FastOwl daemon and quit…" (confirm dialog + full wipe). `scripts/fastowl-uninstall.sh` bundled via extraResources — usable from the `.app` or the repo for users who deleted the app before uninstalling.

- **Slice 8 — tests + docs**: new `agentReconcile.test.ts` covering the Slice 6 sweep (survivor kept / non-survivor failed / `isSessionLive` round-trip). Existing `daemonRegistry.test.ts` fixture updated for the new `liveSessionIds` required field. `ARCHITECTURE.md` and `CLAUDE.md` Core Concepts rewritten around the two-type, one-transport model. `ROADMAP.md` marks Phase 18.5 done; SSH + Coder types struck from Phase 1.2's env-type list.

**What this buys**:
- Backend restart / deploy no longer kills running tasks. Verified manually (`pkill -9` on the dev backend; task stays in_progress; output resumes). Single biggest day-to-day reliability win.
- One execution path. Every `env.type === '…'` switch across backend/desktop/cli/mcp is gone. New features touch one surface.
- Backend has zero native deps. `ssh2` + `node-pty` both retired — Dockerfile is lighter; CI stops hitting native-build flakiness.
- Local-daemon UX: zero-click pairing, OS-service lifetime, restart + uninstall from the menu.

**Known limits**: session output during the disconnect window is still dropped (no ring buffer yet — tracked in `DAEMON_EVERYWHERE.md` as a Slice 6 gap). Daemon-process crash still kills its children (Electron crash → local-daemon crash → task dies); rarer than backend deploys, handled by launchd's `KeepAlive=true` auto-restart.

## Session 18 (structured-renderer Slice 4 — daemon/SSH support + PTY deletion)
The big cleanup pass. Structured renderer now covers every env type — local (in-process spawn), daemon (new `stream_spawn` wire op), SSH (ssh2 exec channel with `pty: false`) — and the PTY path is gone. Landed as three commits (4a daemon, 4b SSH, 4c deletion) so each step was revertable on its own.

- **Slice 4a — daemon streaming** (`22a4759`): new `stream_spawn` + `close_stream_input` ops + `session.stderr` event in the daemon wire protocol. `packages/daemon/src/executor.ts` gains a non-PTY `streamSpawn` that `child_process.spawn`s the binary with plain pipes; stdout flows back as `session.data`, stderr as `session.stderr`, exit as `session.close`. `environmentService` grows `spawnStreaming` + `closeStreamInput` that route to local (in-process) or daemon (wire op) based on env type. `agentStructured` refactored to go through env service as the transport — no more direct `child_process.spawn`; start() is now async and takes `environmentId`. Dispatcher drops the local-only gate.

- **Slice 4b — SSH streaming** (`7161994`): `sshService` gains `execStream` / `writeToStream` / `closeStreamInput` / `killStream` / `hasStream`. Uses ssh2's exec channel with `pty: false` so stream-json output isn't wrapped in TTY escapes. Env service forwards `stream:*` events under the same `session:*` names. Dispatcher drops the env-type gate entirely — structured now works on `local`, `daemon`, and `ssh`. Environment routes drop the "local only" guard.

- **Slice 4c — PTY deletion**:
  - **agent.ts** collapsed to a single structured path. Removed: `STATUS_PATTERNS`, `detectStatusFromOutput`, `analyzeOutput` (regex-based PTY output scanning), `handleSessionData` + `handleSessionClose` (PTY-only DB writers for `agents.terminal_output` / `tasks.terminal_output`), `buildFastOwlEnvPrefix` + `shellQuote` (PTY-only shell-quote helpers), the whole PTY dispatcher branch in `startAgent`. `startAgent` is now a thin wrapper over the structured path; no more `startStructuredAgent` split.
  - **environment.ts**: removed `spawnInteractive` + `spawnLocalInteractive` + `localPTYs` map + `node-pty` import. Only `localStreams` + `localProcesses` survive.
  - **ssh.ts**: removed `createPTY` / `writeToPTY` / `closePTY` / `resizePTY` / `PTYSession` / `ptySessions` / `pty:data` + `pty:close` events. Streaming-exec is the only path.
  - **daemon/executor.ts**: removed `spawnInteractive`, `ptySessions`, and the `node-pty` dep.
  - **daemon/wsClient.ts**: dropped the `spawn_interactive` case from dispatch.
  - **shared/daemonProtocol.ts**: removed `SpawnInteractiveRequest` from the request union.
  - **Desktop**: removed `XTerm.tsx`, `@xterm/xterm` + `@xterm/addon-fit` + `@xterm/addon-web-links` deps, `.erb/mocks/xtermMock.js` + matching Jest moduleNameMapper. `TaskTerminal.tsx` always renders `AgentConversation`; the `isStructuredTask` check is gone. `TerminalHistory.tsx` still falls back to a plain `<pre>` for historical `terminal_output` rows that pre-date the structured renderer — those can't be back-filled, so they stay readable as legacy data.
  - **Tests**: deleted `agent.envPrefix.test.ts` + `agent.statusDetection.test.ts` (tested functions that no longer exist). `fakeEnvironment.ts` rewritten to patch `spawnStreaming` + `closeStreamInput` instead of `spawnInteractive`. `gitService` refactored from the PTY-session-event-listener pattern to `environmentService.exec()` (one-shot). Full suite: **94 tests** passing in ~40s.
  - **git.ts**: `executeGitCommand` simplified — dropped the `spawnInteractive` + session-event-listener + 5s timeout dance, now just calls `environmentService.exec()` and returns stdout.
  - **Schema / migration**: `0008_default_structured_renderer.sql` flips the default + back-fills existing rows from `'pty'` to `'structured'`. The column is kept (not dropped) so rollback stays possible — but no code path reads `'pty'` anymore.
  - **Infra**: Dockerfile + `scripts/install-daemon.sh` no longer install `build-essential` / `python3` for node-pty's native build. `ssh2` is the last remaining native dep; its prebuilds cover linux-x64 cleanly.

- **What this buys us**:
  - Single code path for every env type. No more "does this task use PTY or structured?" branches scattered across agent.ts, environment.ts, tasks routes, desktop components.
  - One storage format going forward (`tasks.transcript`). `tasks.terminal_output` is kept read-only for historical rows.
  - Lighter Electron bundle — one fewer native dep (node-pty) + ~3 xterm.js packages gone. Notable on Windows where node-pty was a recurring build-nightmare.
  - Any new agent feature touches one surface (structured) — no parity-between-paths work.

- **Deferred follow-ups**: backend-restart reliability (task #6 — designing keep-alive-across-restarts; not in Slice 4's scope). Optionally dropping `tasks.terminal_output` + `agents.terminal_output` + the `environments.renderer` column once we're confident no rollback is needed.

- **Files**: `packages/shared/src/daemonProtocol.ts`, `packages/backend/src/services/agent.ts`, `agentStructured.ts`, `environment.ts`, `ssh.ts`, `git.ts`, `packages/backend/src/routes/tasks.ts`, `routes/environments.ts`, `packages/backend/src/__tests__/helpers/fakeEnvironment.ts`, `packages/backend/src/__tests__/agent.envPrefix.test.ts` (deleted), `agent.statusDetection.test.ts` (deleted), `packages/backend/src/db/migrations/0008_default_structured_renderer.sql` (new), `packages/backend/src/db/migrations/meta/0008_snapshot.json` (new), `packages/backend/src/db/schema.ts`, `packages/backend/package.json`, `packages/daemon/src/executor.ts`, `wsClient.ts`, `packages/daemon/package.json`, `apps/desktop/package.json`, `apps/desktop/src/renderer/components/panels/TaskTerminal.tsx`, `TerminalHistory.tsx`, `apps/desktop/src/renderer/components/terminal/XTerm.tsx` (deleted), `apps/desktop/.erb/mocks/xtermMock.js` (deleted), `Dockerfile`, `scripts/install-daemon.sh`, `package-lock.json`.

## Session 18 (structured-renderer Slice 3 — interactive multi-turn + reliability polish)
Interactive structured tasks: user-initiated tasks on a structured local env now run against a long-lived `claude -p --input-format stream-json --output-format stream-json` child. User types, child processes a turn, emits a `result` event, we flip status to `idle`, user can type again. Same strict-permission machinery as Slice 2 still applies — hook fires on every tool, UI shows Approve/Deny inline. Plus a batch of reliability / UX polish:

- **Streaming-input mode** in `agentStructured.ts`: new `interactive: boolean` option on `StructuredRunOptions`. When true, args include `--input-format stream-json`, the seed prompt is wrapped as a stream-json `{type:"user", message:...}` envelope, and stdin stays open. New methods:
  - `sendMessage(sessionKey, text)` — writes a user-message JSONL envelope to the child's stdin. Throws if the run is one-shot or stdin is already closed.
  - `closeInput(sessionKey)` — graceful end of conversation. Child finalises current turn, exits with code 0, task → `awaiting_review`.
  - `stop(sessionKey)` unchanged — hard SIGTERM for aborts.
- **Turn-complete signalling**: new `turn_complete` event emitted on each `result`. `agentService` listens and flips agent status back to `idle` for interactive runs so the desktop re-enables the input box.
- **Dispatcher change** (`agent.ts`): dropped the `autonomous && prompt` gate. A structured local env now drives **all** tasks through the structured path — autonomous ones as one-shot, user-initiated ones as interactive. `sendInput(agentId, text)` routes to `agentStructuredService.sendMessage()` for structured sessions, existing `writeToSession()` for PTY.
- **No more timeout on permission prompts**: removed `DECISION_TIMEOUT_MS` + setTimeout from `permissionService`. Pending requests now wait indefinitely. Rationale: matches the "inbox item sits until you look at it" mental model; backend-restart case was already handled by SIGPIPE-on-closed-pipe killing the child regardless; cheapens a queued prompt to a setImmediate-level wait instead of a live-timer.
- **Inbox coalescer for pending prompts** (`packages/backend/src/services/permissionInbox.ts`, ~140 LOC): subscribes to `permissionService` events at backend init. First pending prompt on a task inserts one `agent_question` inbox item. Subsequent prompts bump a counter + swap the summary in place (no new items). Last pending resolved → `status: 'actioned'` + `actionedAt` stamp. Had to add an `insertReady` promise to the tracked entry so concurrent update requests await the initial INSERT — otherwise UPDATEs could silently hit 0 rows against a not-yet-persisted `id`.
- **Boot-time orphan cleanup** (`agent.ts` `cleanupStaleAgents`): extended to also flip the orphaned tasks themselves from `in_progress` → `failed` with `result.error = 'backend restart orphaned the agent'`. Previously `cleanupStaleAgents` only dropped agent rows; tasks would ghost for up to 20 min until `recoverStuckTasks` caught them. Now the post-deploy ghost window is seconds. (Deeper reliability work — keeping children alive across restarts — is queued as a follow-up; not in scope for Slice 3.)
- **Desktop input bar upgrade** (`TaskTerminal.tsx`): old single-line `<input>` replaced with an auto-growing `<textarea>` (1–8 rows). Enter sends; Shift+Enter inserts a newline. Structured tasks: send disabled while the agent is `working` / `tool_use`; placeholder reflects state ("Claude is working…", "Type your response…", etc.). PTY tasks: behaviour unchanged (always enabled — answering TUI prompts needs immediate writes).
- **Deferred to follow-ups** (not in Slice 3 despite being on the original plan):
  - Session resume across process restarts (needs `--session-id` + dropping `--no-session-persistence`). The `handleStructuredExit` path currently writes `failed` on non-zero exit — resuming would require a different lifecycle.
  - Slash-command palette UI (Cmd+K). Not needed: the child's own parser handles `/clear`, `/model`, `/compact`, etc. when we pass the text through as a user message.
  - `@file` refs, image paste, `!shell`. Parity polish; independent from this plumbing.
- **Tests** (+5 inbox, +3 agentStructured): `permissionInbox.test.ts` covers first-request creates item, coalescing with counter, last-resolved auto-actions, per-task separation. `agentStructured.test.ts` extended with `buildClaudeArgs` assertions for interactive flag + strict-mode + interactive combined. Full suite: **109 tests** passing in ~41s.

- **Files**: `packages/backend/src/services/agentStructured.ts`, `packages/backend/src/services/agent.ts`, `packages/backend/src/services/permissionService.ts`, `packages/backend/src/services/permissionInbox.ts` (new), `packages/backend/src/index.ts`, `packages/backend/src/__tests__/permissionInbox.test.ts` (new), `packages/backend/src/__tests__/permissionService.test.ts`, `packages/backend/src/__tests__/agentStructured.test.ts`, `apps/desktop/src/renderer/components/panels/TaskTerminal.tsx`.

## Session 18 (structured-renderer Slice 2 — AgentConversation + per-tool permission UX)
Builds on Slice 1's plumbing. Strict-mode autonomous tasks now run through a `PreToolUse` hook that blocks the CLI on every tool call until the user clicks Approve / Deny in the desktop. "Allow always" persists onto an env-scoped tool allowlist so repeated approvals stop pestering you. The conversation UI replaces Slice 1's interim event dump with a proper block view.

- **Hook mechanism** (`packages/backend/src/services/permissionHook.ts`): a dependency-free CJS script written to `/tmp/fastowl-hook-<random>/permission.cjs` at first strict-mode run. Reads the PreToolUse JSON on stdin, POSTs to the backend with `x-fastowl-permission-token`, writes the `{hookSpecificOutput:{permissionDecision}}` decision to stdout. Defaults to `deny` on any error — a broken backend never silently grants a tool. Script lives for the backend process lifetime; idempotent writer.

- **Permission service** (`packages/backend/src/services/permissionService.ts`, ~200 LOC): in-process state machine. `registerRun()` mints a per-run token (random 24 bytes, hex) the child needs to present for any permission call; `verifyRunToken` is timing-safe. `requestDecision()` short-circuits to `allow` if the tool is on `environments.tool_allowlist`, else registers a pending entry and emits a `request` event, awaiting `respond()`. 10-minute auto-deny timeout. `unregisterRun()` on agent exit denies any still-pending requests so a killed child never leaves the CLI wedged.

- **Routes** (`packages/backend/src/routes/permission.ts`): `POST /api/v1/permission-hook` (unauth'd by JWT, token-auth'd via header) is what the child hook hits. `POST /api/v1/tasks/:id/permission` (JWT-auth'd) is what the desktop hits when the user clicks a button — ownership checked via `tasks → environments.owner_id`. `GET /api/v1/tasks/:id/permission/pending` replays open prompts for reconnect.

- **Schema**: `0007_env_tool_allowlist.sql` adds `environments.tool_allowlist jsonb default '[]'`. Populated by the "Allow always" button. Scoped per-env (not per-task) — one approval sticks for every future task on that machine.

- **Wire protocol**: two new WS event types, `agent:permission_request` and `agent:permission_response`. We *also* inject synthetic `fastowl_permission_request` / `fastowl_permission_response` / `fastowl_permission_auto_allowed` events into the transcript so the renderer has a single ordered stream; the dedicated WS types are kept for future standalone notification patterns. Force-persist on any fastowl-synthetic event so a reconnect mid-prompt sees the pending card (can't wait for the usual every-25-events sample).

- **Dispatcher change** (`packages/backend/src/services/agent.ts`): structured runs now respect `env.autonomousBypassPermissions` — `true` → `--permission-mode bypassPermissions` (no hook), `false` → `--permission-mode default` with the hook. Bypass for throwaway daemons, strict for everything you care about. Strict mode also sets `TALYN_PERMISSION_TOKEN` + `TALYN_AGENT_ID` + `TALYN_ENVIRONMENT_ID` in the child's env so the hook can authenticate and the backend can scope allowlist lookups.

- **Renderer** (`apps/desktop/src/renderer/components/terminal/AgentConversation.tsx`, ~450 LOC): replaces the interim `StructuredTranscript.tsx` (deleted). Collapses the event stream into a block model (text / thinking / tool_use / tool_result / permission / system / result) and renders each block with its own component. Text blocks get a hand-rolled markdown-ish renderer (newlines preserved, fenced code blocks, inline backticks — no new deps). Tool_use / tool_result / thinking blocks are collapsed by default; click to expand to full JSON / raw output. Permission blocks show the tool name + JSON input + three buttons: **Allow once**, **Allow always (tool)**, **Deny**; auto-collapse into a green/red summary when the corresponding `fastowl_permission_response` event arrives. Footer shows cost / tokens / denial count from the `result` event.

- **Desktop API** (`apps/desktop/src/renderer/lib/api.ts`): new `api.tasks.respondToPermission(taskId, requestId, decision, persist)` + `api.tasks.listPendingPermissions(taskId)`.

- **Tests** (+13): `permissionService.test.ts` covers the full state machine — token mint + verify, pre-approved tool auto-allows without emitting a request event, non-approved tool registers pending + fires `request`, allow+persist writes the allowlist, allow-without-persist doesn't, unknown requestId returns false, 10-minute timeout auto-denies, `unregisterRun` resolves pending as denied, `listPendingForTask` scoping. Uses `vi.useFakeTimers()` for the timeout assertion. Full suite: **115 tests** passing in ~30s.

- **Deliberate scope boundaries for Slice 2**:
  - Still autonomous-only on local envs (same gate as Slice 1). Interactive user-initiated tasks land in Slice 3.
  - Allowlist is exact tool-name match (`Read`, `Bash`). Pattern matching like `Bash(git *)` — which the CLI's own `--allowedTools` supports — comes later if users want it.
  - Daemon / SSH envs still use PTY (they don't have the hook script or a streaming-exec op yet). Structured + these env types is a Slice 4 follow-up.
  - No global "allow any of: Read, Grep, Glob" preset — the user has to approve each distinct tool once, then "Allow always" sticks it.

- **Files**: `packages/shared/src/index.ts` (permission types + new WS event types), `packages/backend/src/db/schema.ts`, `packages/backend/src/db/migrations/0007_env_tool_allowlist.sql` (new), `packages/backend/src/db/migrations/meta/0007_snapshot.json` (new), `packages/backend/src/services/permissionService.ts` (new), `packages/backend/src/services/permissionHook.ts` (new), `packages/backend/src/services/agentStructured.ts`, `packages/backend/src/services/agent.ts`, `packages/backend/src/services/environment.ts`, `packages/backend/src/services/websocket.ts`, `packages/backend/src/routes/permission.ts` (new), `packages/backend/src/routes/environments.ts`, `packages/backend/src/routes/index.ts`, `packages/backend/src/__tests__/permissionService.test.ts` (new), `apps/desktop/src/renderer/components/terminal/AgentConversation.tsx` (new), `apps/desktop/src/renderer/components/terminal/StructuredTranscript.tsx` (deleted), `apps/desktop/src/renderer/components/panels/TaskTerminal.tsx`, `apps/desktop/src/renderer/components/panels/TerminalHistory.tsx`, `apps/desktop/src/renderer/lib/api.ts`.

## Session 18 (structured-renderer Slice 1 — stream-json plumbing)
Start of the move from raw-PTY CLI output to a structured conversation renderer. The original plan was to swap the `claude` CLI for `@anthropic-ai/claude-agent-sdk`, but research + a spike showed the SDK is API-key-only by policy — Claude Pro/Max subscription auth is explicitly unsupported, so migrating would force every existing user onto metered API billing. Path C instead: keep spawning the `claude` binary (so OAuth subscription auth continues to work) but switch to `--output-format stream-json --verbose --include-partial-messages`, which emits the same structured events the SDK does. All three planned phases (A autonomous-strict, B autonomous-bypass, C interactive) land on this shared foundation.

- **Spike findings** (documented before coding):
  - `claude -p --output-format stream-json --verbose` emits JSONL for `system` / `assistant` / `user` / `stream_event` / `result` — content blocks include `text`, `thinking`, `tool_use`, `tool_result`. Init event shows `apiKeySource: "none"` confirming OAuth creds from `~/.claude/` are honored.
  - `--include-partial-messages` adds `content_block_delta` events (chunky but usable text streaming).
  - `PreToolUse` hooks configured via `--settings '<inline-json>'` synchronously gate tool use — our eventual permission-callback path for Slice 2.
  - Inline `--settings` JSON works, so no temp-file-per-spawn plumbing needed.

- **Shared types** (`packages/shared/src/index.ts`): `Environment.renderer: 'pty' | 'structured'` + new `EnvironmentRenderer`. `Task.transcript?: AgentEvent[]`. `AgentEvent` defined permissively (mirrors the CLI's own schema — `type`, optional `subtype`, `message`, `event`, `result`, etc., plus our own `seq: number` for ordering). Two new WS event types: `agent:event` and `task:event` with `AgentEventBroadcast` / `TaskEventBroadcast` payloads.

- **DB migration** (`0006_structured_renderer.sql`): `environments.renderer` (text, default `'pty'`), `tasks.transcript` (jsonb nullable). Fresh installs default to `'pty'` — no behavioural change for existing envs/tasks.

- **New service** (`packages/backend/src/services/agentStructured.ts`, ~230 LOC):
  - `AgentStructuredService.start(opts)` non-PTY-spawns `claude` with the stream-json argv, writes the prompt on stdin, and parses stdout line by line via `JsonlLineParser`.
  - Each parsed event gets a monotonic `seq` stamp, appended to an in-memory transcript, broadcast as `agent:event` + `task:event`, and persisted to `tasks.transcript` every 25 events (and unconditionally on `type === 'result'`).
  - Transcripts are capped at `TRANSCRIPT_MAX_EVENTS = 2000`: above the cap, the middle drops out with a `{type: 'system', subtype: 'truncated'}` marker. Prevents one unruly autonomous task from nuking the jsonb column.
  - `stop()` kills the child with SIGTERM; the `completion` promise resolves with whatever exit code the child produces.
  - Stderr from the child is surfaced as synthetic `system/stderr` events so the UI can render CLI misbehaviour.

- **Dispatcher** (`packages/backend/src/services/agent.ts`): `startAgent` checks `env.renderer === 'structured' && env.type === 'local' && autonomous && prompt` — if true, calls the new `startStructuredAgent` path; otherwise the existing PTY path. The structured path inserts the same `agents` / `tasks` rows (so inbox, task list, stop endpoint all keep working uniformly), writes `task.metadata.runtime = 'structured'` so the UI can pick the right renderer, and maps exit code onto the existing `awaiting_review` / `failed` rules via a new `handleStructuredExit`. `stopAgent` routes to `agentStructuredService.stop()` for structured sessions and the existing PTY kill for everyone else.

- **Routes** (`packages/backend/src/routes/environments.ts`): `POST /environments` accepts optional `renderer` on create (defaults to `'pty'`, silently falls back to `'pty'` for non-local envs in Slice 1). `PATCH /environments/:id` honors `renderer` updates with the same guard. Both echo `renderer` in responses. `GET /tasks/:id/terminal` now returns `{ terminalOutput, transcript, runtime }` so callers can pick the right renderer.

- **WS helpers** (`packages/backend/src/services/websocket.ts`): `emitAgentEvent` + `emitTaskEvent` broadcast structured events to workspace subscribers.

- **Desktop**:
  - New `apps/desktop/src/renderer/components/terminal/StructuredTranscript.tsx` (interim Slice-1 renderer): one line per event, colour-coded by type, with a one-line summary (text snippet, `→ tool(args)`, `← ok/err`, cost for `result`). Replaced by Slice 2's `AgentConversation.tsx`.
  - `TaskTerminal.tsx` branches on `task.metadata.runtime === 'structured'` — renders `StructuredTranscript` instead of `XTerm`.
  - `TerminalHistory.tsx` rewritten to fetch `{ terminalOutput, transcript, runtime }` and pick the renderer per-task.
  - `useApi.ts` subscribes to `task:event`, dedups by `seq`, maintains a sorted transcript on the task store entry.

- **Tests**: 12 new unit tests in `agentStructured.test.ts` covering the JSONL parser (partial-line buffering, multi-chunk assembly, blank-line handling, malformed-line tolerance) + `buildClaudeArgs` (bypass mode flag, stream-json defaults, session-persistence disabled). Full suite: **101 tests passing** in ~27s. The end-to-end spawn path is easiest to validate by hand with a running backend — no fake-CLI fixture yet.

- **Deliberate scope boundaries for Slice 1**:
  - Only wired for `autonomous && prompt` tasks on `local` envs. Interactive user-initiated tasks + SSH/daemon envs stay on the existing PTY path until Slice 2/3 and a daemon-side follow-up.
  - Bypass-permissions only. Per-tool Approve/Deny UI comes in Slice 2 via a `PreToolUse` hook invoking an in-process FastOwl endpoint.
  - Interim renderer is deliberately ugly — validates plumbing; Slice 2 builds the markdown + collapsible-tool-call conversation UI.
  - No back-migration of historical `terminal_output` — legacy PTY tasks keep rendering via XTerm forever; the runtime field is sticky per task.

- **Files**: `packages/shared/src/index.ts`, `packages/backend/src/db/schema.ts`, `packages/backend/src/db/migrations/0006_structured_renderer.sql` (new), `packages/backend/src/db/migrations/meta/0006_snapshot.json` (new, regenerated journal), `packages/backend/src/services/agentStructured.ts` (new), `packages/backend/src/services/agent.ts`, `packages/backend/src/services/environment.ts`, `packages/backend/src/services/websocket.ts`, `packages/backend/src/routes/environments.ts`, `packages/backend/src/routes/tasks.ts`, `packages/backend/src/__tests__/agentStructured.test.ts` (new), `apps/desktop/src/renderer/components/terminal/StructuredTranscript.tsx` (new), `apps/desktop/src/renderer/components/panels/TaskTerminal.tsx`, `apps/desktop/src/renderer/components/panels/TerminalHistory.tsx`, `apps/desktop/src/renderer/hooks/useApi.ts`, `apps/desktop/src/renderer/lib/api.ts`.

## Session 17 (failure-cascade hardening — scheduler backoff + stuck-task recovery)
Pass over the Continuous Build scheduler + task queue to close the "runs unattended overnight" part of the DoD. Three cascades fixed: deterministic-failure infinite loop, ghost tasks that never recover from a silent agent death, and the markdown-sync-clobbers-running-task case.

- **Failure counter + backoff + auto-block** (`services/continuousBuild.ts` + `services/backlog/service.ts`):
  - New columns on `backlog_items`: `consecutive_failures` (int, default 0) + `last_failure_at` (timestamptz, nullable). Migration `0004_backlog_failure_tracking.sql`.
  - Scheduler's `onTaskStatus` now distinguishes `failed` (counts as a failure, bumps counter + stamps time) from `cancelled` (user-initiated, doesn't count). Completed/approved resets the counter to 0.
  - Backoff schedule: 1m → 5m → 15m → 60m by failure count. `nextActionableItem` filters on `lastFailureAt <= cutoff` and the scheduler re-checks the backoff window for the candidate. A looping broken TODO can't hog the queue anymore.
  - After 5 consecutive failures the item flips to `blocked`. Human has to fix whatever's deterministically wrong, then unblock it in the UI.
- **Periodic stuck-task recovery** (`services/taskQueue.ts`): `recoverStuckTasks` used to run only at `init()`. Now also runs every 2 minutes on a timer, and the query picks up an extra case — tasks whose `updated_at` hasn't moved in 20 minutes (proxy for "agent silently dropped"). Covers daemon disconnects mid-task, hung processes, etc. — previously those required a service restart to clear.
- **Guard claimed items against sync auto-completion** (`services/backlog/service.ts`): when a backlog item disappears from the markdown source, `syncSource` auto-marks it completed — but only if it's **not currently claimed**. Previously a running task could have its item silently marked complete by a concurrent markdown edit, orphaning the task's work.
- **Tests** (+7 total): 5 scheduler tests (failure → counter bump, backoff window, 5th failure blocks, cancelled doesn't count, complete clears counter, sync-with-claim is no-op), 1 taskQueue test (time-based staleness recovery), 1 backlog test (claim survives sync-side-delete). Full suite stays fast — 74+6 = 80 tests in ~11s.

- **Why these three and not others from the failure-path audit**: the audit (via explore subagent) turned up more — orphaned git branches, fire-and-forget promise paths in agent status updates, approval-reject flow — but these three were the direct blockers for "unattended overnight": an infinite loop is catastrophic, a stuck task needs periodic rescue, and a sync-race is a silent data-loss bug. The others are quality-of-life and can land when they land.

- **Schema note**: `BacklogItem` gains two fields in `@talyn/shared` — `consecutiveFailures: number` + `lastFailureAt?: string`. Renderer components that destructure backlog items keep working (new fields are additive); the UI doesn't render them yet, but they're available for a future "this item has failed N times" badge.

- **Files**: `packages/backend/src/services/continuousBuild.ts`, `packages/backend/src/services/backlog/service.ts`, `packages/backend/src/services/taskQueue.ts`, `packages/backend/src/db/schema.ts`, `packages/backend/src/db/migrations/0004_backlog_failure_tracking.sql` (new), `packages/shared/src/index.ts`, tests across three files.

## Session 17 (test hang fix — daemonRegistry fire-and-forget UPDATE race)
CI (and local `npm test`) had been timing out in `daemonRegistry.test.ts`. Diagnosed as a race between `markEnvConnected` (fired by `register()`) and `markEnvDisconnected` (fired by `unregister()`) — both are fire-and-forget `.update()` calls on the same environment row. Under pglite (the test harness), running two unawaited UPDATEs on the same row concurrently **pins the worker at 100% CPU** inside pglite's WASM scheduler. Bisected down from the whole file → to the fourth test ("disconnecting a daemon rejects its in-flight requests") — the one case that exercises both register+unregister inline — and traced it to a hang at `pglite.waitReady` in the *next* test's `beforeEach` (WASM init starves once the previous test leaves pending in-flight queries behind).

- **Fix**: introduced a private `dbTail: Promise<void>` in `daemonRegistry` that serializes every env-status flip. `markEnvConnected` and `markEnvDisconnected` now `.then()`-append onto `dbTail` so writes happen in order, never concurrently for the same row. Added `flushPending()` and made `shutdown()` `async` + await `flushPending()` so tests cleanly drain before pglite closes.
- **Callers updated**: `packages/backend/src/index.ts` SIGTERM handler + `daemonRegistry.test.ts` afterEach now `await daemonRegistry.shutdown()`.
- **Result**: full backend suite goes from timing out to **74/74 passed in 11.6s**. `daemonRegistry.test.ts` on its own: 5/5 in 4s.
- **Why the race didn't show up on real Postgres**: a real connection supports multiple concurrent statements; pglite serializes through a single WASM instance and the fire-and-forget pattern leaves the worker's microtask queue clogged when the following test tries to spin up a fresh pglite. Production (Supabase) was fine.
- **Files**: `packages/backend/src/services/daemonRegistry.ts`, `packages/backend/src/index.ts`, `packages/backend/src/__tests__/daemonRegistry.test.ts`.

## Session 17 (Phase 18.3.B — SSH auto-install of the daemon)
The "give me SSH creds and I'll do the rest" path. Desktop's Add Environment dialog now has a **Remote VM (FastOwl daemon)** type with two modes: **auto-install over SSH** (backend SSHes in and runs a hosted install script) or **manual** (shows a copy-paste one-liner). Either way, a daemon env is created, a pairing token is minted, and the env flips to `connected` as soon as the daemon dials back — no user JWT ever touches the VM.

- **Shared types**: added `DaemonEnvironmentConfig` (`type: 'daemon'`, `hostname?`, `workingDirectory?`) to the `EnvironmentConfig` union + `InstallDaemonOverSshRequest`/`Response`. Keeps the Environment type honest now that daemon envs are first-class.
- **`scripts/install-daemon.sh`** (new): OS-aware provisioning script served via the backend. Installs Node 22 (NodeSource on Debian/Ubuntu, yum-nodesource on RHEL, `brew` on macOS, nvm fallback), installs `build-essential` + `python3` on Linux for node-pty, clones `Gilbert09/owl`, builds `@talyn/shared` + `@talyn/daemon`, runs the daemon once in foreground with `--pairing-token` to exchange for a device token (watches the on-disk config file for `deviceToken` to appear, times out at 60s), then writes a systemd unit at `/etc/systemd/system/fastowl-daemon.service` (Linux) or a launchd plist at `~/Library/LaunchAgents/dev.fastowl.daemon.plist` (darwin). Idempotent — safe to re-run.
- **Backend public route** (`routes/daemon.ts`): `GET /daemon/install.sh` serves the script. Unauthenticated by design — the credential is the pairing token, not the HTTP request. Dockerfile now `COPY scripts ./scripts` so the script is on disk at runtime.
- **Backend SSH installer** (`services/daemonInstaller.ts`): uses ssh2 to dial the target, supports `password` + `privateKey` auth (raw PEM content, not file paths — the private key gets pasted into the desktop UI and is used once per install), exec's `curl -fsSL <backend>/daemon/install.sh | bash -s -- --backend-url ... --pairing-token ...`, captures stdout+stderr, returns the log. 5-minute timeout.
- **Backend route**: `POST /api/v1/environments/:id/install-daemon` — owner-scoped, validates env type is `daemon`, mints a fresh pairing token on every call, resolves the backend URL from `TALYN_PUBLIC_BACKEND_URL` env var (falls back to `req.protocol://req.host`), hands off to `installDaemonOverSsh`. Returns `{ success, log, exitCode, backendUrl }`.
- **Desktop UI** (`AddEnvironmentModal.tsx`): rewritten around three types. "Remote VM (FastOwl daemon)" is the new default for cloud-backend users; "SSH (legacy)" is kept behind a warning for local-backend users. In daemon/ssh-install mode: host/port/user + (password | pasted PEM key + optional passphrase). In daemon/manual mode: after creation, shows the copy-paste one-liner with a Copy button. Either way, after submit, the modal polls `GET /environments/:id` every 3s and flips to "Daemon connected!" when the backend sees the daemon dial back.
- **Docs**: Roadmap 18.3 flipped to `[x]` for remote install; single-file binary is deferred (git-clone install works end-to-end). Priority queue now has 17.3 (notifications) at the top.

- **Design decisions**:
  - **Git clone, not a prebuilt binary** — the MVP install path shells out to `git clone` + `npm install` + `npm run build` rather than shipping a prebuilt tarball. Reasons: `node-pty` is a native module, and cross-compiling a binary that works on linux/amd64 + linux/arm64 + darwin/arm64 adds a whole CI pipeline. The git-clone path uses whatever Node is on the target, builds native modules in place, and avoids a new release surface. Downside: first install on a VM takes ~2 minutes instead of ~10 seconds. Acceptable for now.
  - **Pasted PEM instead of key file** — the hosted backend can't read the user's `~/.ssh/id_rsa`. The install endpoint accepts the private key contents in the request body, uses it for a single ssh2 connection, and never stores it. Memory-only, dies with the request. Same principle as the install-script one-liner: the credential exists in the path of the install and nowhere else.
  - **One pairing token per install call** — every `POST /install-daemon` invocation mints a fresh token (even for the same env). Avoids the "pairing token reuse" failure mode if the previous install timed out or was interrupted. Tokens expire in 10min anyway, so there's no cleanup debt.
  - **Polling instead of WebSocket for "daemon connected"** — the modal polls the env's status every 3s. Could push an `environment:status` WS event (we already emit them), but the modal is short-lived enough that polling is simpler than hooking into the store and filtering.

- **Still to land (deferred)**:
  - Symmetric uninstall flow (delete env → SSH in → systemctl disable + rm). Not critical.
  - Prebuilt daemon binary (`bun --compile`) — avoids the ~2min first-install npm install step. Nice-to-have.
  - Wire-up streaming install logs to the modal via WS (today we only show the log after the install finishes). UX nit.
  - End-to-end test of the install flow against a real VM. Covered manually; no CI yet.

- **Files touched**: `packages/shared/src/index.ts` (DaemonEnvironmentConfig + install API types); `scripts/install-daemon.sh` (new); `packages/backend/src/routes/daemon.ts` (new); `packages/backend/src/routes/index.ts` (mount `/daemon`); `packages/backend/src/services/daemonInstaller.ts` (new); `packages/backend/src/routes/environments.ts` (install-daemon endpoint); `Dockerfile` (COPY scripts); `apps/desktop/src/renderer/lib/api.ts` (pairingToken + installDaemon helpers); `apps/desktop/src/renderer/components/modals/AddEnvironmentModal.tsx` (rewritten).

- **How to exercise it locally**:
  1. `npm run dev -w @talyn/backend` (local backend on 4747)
  2. Open desktop, Settings → Environments → Add
  3. Pick **Remote VM (FastOwl daemon)** → **Show me the install command** (the SSH path requires a real VM)
  4. Name it, Generate → copy the one-liner
  5. On any VM: paste the command (it'll curl from `http://localhost:4747/daemon/install.sh` which only works from the same network; for a real test, set `TALYN_PUBLIC_BACKEND_URL` to the hosted URL)
  6. Modal flips to "Daemon connected!" when the daemon dials back.

- **Next action**: **Phase 18.2 polish** (proper `fastowl login` PKCE + CLI refresh-token rotation + cross-user HTTP-layer integration test) or **Phase 18.3 polish** (single-file daemon binary via `bun --compile`).

### Phase 17.3 landed in the same session

Desktop OS notification fires when any task transitions into `awaiting_review`. Implementation is surprisingly small — the renderer already subscribes to `task:status` events; added a pre-update status check to detect the transition (to avoid firing on idempotent restates), then `new Notification(...)` in the granted-permission path. Electron bridges the renderer-side `Notification` constructor to the native OS surface — no preload work, no main-process IPC.

- **Preference**: stored in `localStorage` under `fastowl:notify:awaitingReview`. Default on. Toggled from Settings → Appearance → Notifications.
- **Permission**: requested lazily on first-eligible event. Settings toggle also requests eagerly on flip-to-on so the permission prompt doesn't race with the actual event. When the OS-level permission is denied, the settings panel surfaces a "Notifications are blocked at the OS level" hint.
- **Click-through**: `n.onclick = () => window.focus()` brings the app forward. Could later deep-link to the specific task (route + select) but the inbox + queue are both visible on the main screen.
- **Transition semantics**: we grab the previous task from the store BEFORE applying the update, so `wasAwaitingReview` reflects the prior state. If a WS event arrives that re-states `awaiting_review` without a transition (recovery path, duplicate event), no notification fires.
- **Files**: `apps/desktop/src/renderer/hooks/useApi.ts` (new `maybeNotifyAwaitingReview` + pref helpers); `apps/desktop/src/renderer/components/panels/SettingsPanel.tsx` (Notifications card in AppearanceSettings); `docs/ROADMAP.md` + `CLAUDE.md` + this note.
- **Deferred**: per-task-type toggles, digest mode, click-through that deep-links to the task. None block the "production ready" goal.

## Session 16 (Phase 18.3.B foundation — daemon relay layer)
Option-1 relay shipped. Child processes spawned by a daemon (`claude` running a task, `fastowl` CLI calls from within that Claude, any MCP server) now reach the backend through a local HTTP proxy on the daemon, which tunnels each request over the daemon's authenticated WS. No user JWT ever lives on the VM.

- **Protocol**: added `ProxyHttpRequest` / `ProxyHttpResult` to the daemon↔backend wire. Request is { method, path, headers, body (base64) } — full REST round-trip, not a typed RPC surface. Keeps every existing route available to daemon children without duplicating the API.
- **Backend auth refactor**: `requireAuth` now accepts two credential paths. Path 1 (existing): `Authorization: Bearer <Supabase JWT>`. Path 2 (new): `X-Fastowl-Internal-User: <uuid>` + `X-Fastowl-Internal-Token: <secret>`. The secret is minted once at process boot with `randomBytes(48)` and held only in memory — reboot rotates it. Comparison is `timingSafeEqual`. Internal requests resolve the user from the `users` table directly, skipping the Supabase round-trip.
- **Backend proxy dispatcher** (`services/daemonProxyHandler.ts`): when a daemon sends `proxy_http_request` on its WS, backend looks up `env.owner_id`, makes a localhost `fetch` against `http://127.0.0.1:${PORT}${path}` with `internalProxyHeaders(ownerId)`, and ships the response back in a `proxy_http_response`. Drops `authorization`, `cookie`, `host`, and hop-by-hop headers from the inbound side; drops `content-length` / `transfer-encoding` from the outbound response (daemon recomputes).
- **Daemon proxy server** (`proxyServer.ts`): HTTP server bound to `127.0.0.1:0` (random port). Every inbound request is serialized into `proxy_http_request`, sent over the WS, and awaited up to 60s. On daemon start, `TALYN_API_URL=http://127.0.0.1:<port>` is set as a child-env override; `TALYN_AUTH_TOKEN` is always scrubbed from the spawn env so a stale user token can't leak through.
- **Daemon WS client**: now sends daemon→backend `request` messages (previously only events). Tracks its own `pendingProxyRequests` map with 60s timeouts; rejects them all on shutdown.
- **Tests**: `daemonProxy.test.ts` mounts `requireAuth` on a minimal Express app and exercises the internal-header path — valid user, wrong token, unknown user. All four pass; full backend suite is 74/74.

- **Still to land in 18.3.B**:
  - Rewire scheduler / taskQueue so tasks actually execute on `daemon` envs end-to-end (today they still prefer legacy `local`/`ssh`).
  - `fastowl-daemon install` + server-hosted `install.sh` + tarball publication (probably from Railway `/daemon/latest.tar.gz` for MVP).
  - Desktop "Add SSH environment → Install FastOwl daemon" checkbox that SSHes in, runs the install, polls for the daemon to dial back.
  - Ownership propagation: provisioning an env + dispatching a proxy request both hinge on `env.owner_id`; need a regression test that covers user-A-VM cannot proxy as user-B.

- **How to exercise the relay today**:
  1. `npm run dev -w @talyn/backend`
  2. Create a daemon env + pairing token via REST (auth'd with your CLI token as before).
  3. `node packages/daemon/dist/index.js --pairing-token <x> --backend-url http://localhost:4747`
  4. Daemon logs `listening on http://127.0.0.1:<port>`.
  5. From the shell where the daemon is running: `TALYN_API_URL=http://127.0.0.1:<port> TALYN_AUTH_TOKEN= fastowl workspace list` — request hits the local proxy, tunnels over WS, backend answers as the daemon's owner.

- **Follow-up commits landed same session**:
  - `a0000ea` Daemon envs are first-class in scheduling: daemonRegistry updates `environments.status` on register/unregister; `backlogService` and `continuousBuildScheduler` fall back to any connected daemon when no env is pinned; `connectSavedEnvironments` on startup marks daemon envs disconnected until they dial back.
  - `9e82bc7` CI hygiene: `@talyn/daemon` gets `--passWithNoTests` so an empty suite doesn't fail CI; `taskQueueService` gains a `shuttingDown` flag + `runProcessQueue` wrapper that swallows the "DATABASE_URL is not set" noise triggered by floating promises after a test's DB reset; AuthProvider no longer `console.error`s when Supabase env vars are missing (LoginScreen already surfaces a visible warning).

## Session 15 (Phase 18.3.A — daemon package + WS transport)
Foundation for the SSH auto-install flow. Daemon package exists and can dial the hosted backend; backend has a `/daemon-ws` endpoint, a registry that tracks live daemons, and a `daemon` env type that proxies commands through. No UX change yet — Phase 18.3.B bolts the "Install daemon" checkbox onto the Add-SSH-env dialog.

- **Wire protocol** in `@talyn/shared/daemonProtocol.ts`: JSON-framed WS envelopes with `hello` / `hello_ack` / `request` / `response` / `event`. Correlation IDs on request/response. Close codes in the 4xxx range for a daemon to log a clear reason (4401 unauthorized, 4409 duplicate, 4500 server shutdown). Encoded as `JSON.stringify(envelope)` so the same types also work over stdio if we ever need a local test daemon.
- **`packages/daemon`** (new workspace): `executor.ts` wraps `child_process.spawn` + `node-pty`, `git.ts` mirrors backend `gitService` via exec, `wsClient.ts` handles the dial/hello/reconnect loop (exponential backoff capped at 30 s), `config.ts` resolves CLI args / env vars / `~/.fastowl/daemon.json` with that precedence. Bin is `fastowl-daemon`.
- **Schema**: `environments` gets `device_token_hash` (SHA-256 of the long-lived daemon token) and `last_seen_at`, plus a new env type `daemon`. Migration 0003. `0002_snapshot.json` got re-ided because Stage 5's manual copy had a duplicate id that collided with drizzle-kit on regen.
- **Backend**:
  - `services/daemonRegistry.ts` owns pairings (in-memory, 10 min TTL) and live daemon connections. Mints device tokens, matches them on reconnect, issues requests with 30 s timeouts, routes responses by correlation id, forwards events as `session.data` / `session.close` / `status` EventEmitter events. No background timers — pairing expiry is swept inline on each `authenticate` call so tests don't have to deal with open timer handles.
  - `services/daemonWs.ts` accepts connections at `/daemon-ws`, enforces a 5-second hello timeout, hands auth off to the registry, then routes subsequent messages.
  - `services/environment.ts` gained `case 'daemon':` branches for `connect`, `exec`, `spawnInteractive`, `writeToSession`, `killSession`, `getStatus`. Sub-daemon events flow back through the existing `session:data` / `session:close` EventEmitter the rest of the backend already listens for.
  - `index.ts`: separate `WebSocketServer({ noServer: true })` for daemon upgrades, path-dispatched on the HTTP `upgrade` event so the existing `/ws` keeps its own handler.
  - `routes/environments.ts`: new `POST /:id/pairing-token` mints a one-shot pairing token for a daemon env. Validates ownership + env type. 10-minute TTL.
- **Tests**: `daemonRegistry.test.ts` covers pairing-then-device handshake, reconnect-with-device-token, request/response round-trip, in-flight rejection on disconnect, and event forwarding. Uses a `FakeWs` EventEmitter stand-in so no sockets or network. 70/70 green.

- **Deliberately deferred to follow-ups**:
  - Bundled daemon spawn from Electron main — the user has to run the daemon manually (CLI) for now. Next: desktop spawns daemon as a child process on app start, creates a local daemon env, pairs automatically.
  - Liveness heartbeat (periodic `last_seen_at` stamp while connected) — today it's set on register only.
  - UI to create a daemon env + show the `fastowl-daemon --pairing-token X --backend-url Y` command.
  - Legacy `local` / `ssh` env types still exist and still work when the backend runs on the user's laptop; only the `daemon` type works against the hosted backend.

- **How to try it locally** (dev loop):
  1. Point desktop at local backend: `TALYN_API_URL=http://localhost:4747` in `apps/desktop/.env`, rebuild.
  2. Start the backend (`npm run dev -w @talyn/backend`).
  3. Create a daemon env via API: `POST /api/v1/environments` with `{ "type": "daemon", "name": "My Mac", "config": {} }` (requires bearer token from desktop login → Copy CLI token).
  4. Mint a pairing token: `POST /api/v1/environments/:id/pairing-token`.
  5. Run the daemon: `node packages/daemon/dist/index.js --pairing-token <token> --backend-url http://localhost:4747`.
  6. Watch it pair, write `~/.fastowl/daemon.json`, stay connected. Restart with no args and it reconnects using the stored device token.

- **Next action (Phase 18.3.B)**: "Add SSH environment → Install FastOwl daemon" checkbox in the desktop dialog. Backend SSHes in, runs a server-hosted `install.sh`, writes a systemd/launchd unit, starts the service. At that point: one click to onboard a VM.

## Session 14 (Phase 18.4 — backend on Railway)
Backend now live at `https://fastowl-backend-production.up.railway.app`. Health check passes, migrations ran on startup, RLS confirmed on every user-scoped table. Desktop `.env` flipped to point at Railway.

- **Dockerfile** (multi-stage): builder installs the whole workspace + compiles with tsc + prunes to prod deps; runtime copies `node_modules` + `dist/` + migrations. Copying node_modules instead of reinstalling keeps `node-pty` / `ssh2` native bindings intact without needing build tools in the runtime image. `.dockerignore` keeps the build context tight (no desktop release, no .env, no docs).
- **Migrations fix**: `tsc` doesn't copy `.sql` files, so the migrate-on-startup would have crashed in prod. Added `build:copy-migrations` postbuild script (`fs.cpSync` — ESM-safe, no shell) that mirrors `src/db/migrations` → `dist/db/migrations`.
- **railway.toml**: DOCKERFILE builder, healthcheck at `/health` (30s window), restart on failure max 5 retries.
- **CI**: `.github/workflows/deploy-backend.yml` deploys on pushes to main that touch backend/shared/Dockerfile, using `RAILWAY_TOKEN` secret. Path-filtered so desktop-only changes don't redeploy.
- **Two gotchas that bit**:
  1. Railway doesn't route IPv6; Supabase's direct `db.<ref>.supabase.co` resolves IPv6. Fix: use the transaction pooler (`aws-1-eu-west-2.pooler.supabase.com:6543`). Session 12 had the wrong region prefix (`aws-0-` vs `aws-1-` — it's project-specific, copy from the dashboard).
  2. `--ignore-scripts` on `npm ci` in the runtime stage strips node-pty's native binary. Moved the install to the builder stage and copied the resulting `node_modules` across — works without shipping python/build-essential to the runtime image.
- **Env vars on Railway** (service `fastowl-backend`): `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `TALYN_ALLOWED_EMAILS=owerstom@googlemail.com`, `NODE_ENV=production`. `PORT` auto-provided by Railway.
- **Desktop**: `apps/desktop/.env` gains `TALYN_API_URL=https://fastowl-backend-production.up.railway.app`. Commented fallback to `http://localhost:4747` for running against a local backend.
- **Verified**: `GET /health` returns the full service payload; `GET /api/v1/workspaces` without auth returns 401 (middleware enforcing); Supabase query confirms RLS is on for all 10 user-scoped tables, off for `settings`.

- **Still outstanding**:
  - Add `RAILWAY_TOKEN` to GitHub repo secrets (manual; required before the deploy workflow actually runs).
  - Update workspace-integration GitHub OAuth app callback URL if/when we exercise it against the hosted backend.
  - Extra Railway "FastOwl" service auto-created alongside `fastowl-backend` can be deleted via the dashboard — harmless but cluttered.

- **Next action**: **Phase 18.3 — daemon split + SSH auto-install.** With the backend hosted, a VM now has a target to dial out to. Extract env/agent/git services into `packages/daemon`, flip the connection direction, add the "Install FastOwl daemon" checkbox in the Add-SSH-env dialog.

## Session 13 (Phase 18.2 — end-to-end auth)
Wired Supabase GitHub OAuth through backend, desktop, CLI, and MCP in five focused commits. Every REST endpoint and the WebSocket upgrade now require a valid Supabase JWT; data is scoped by `owner_id` at the app layer with RLS as defense in depth.

- **Schema + routes** (`b267d0f`): added `users` table mirroring `auth.users`, added `owner_id` (NOT NULL, FK) on `workspaces` + `environments` — everything else inherits access through its workspace FK. `requireAuth` middleware verifies Supabase JWTs via `auth.getUser(token)`, upserts the user row on first sight, and enforces `TALYN_ALLOWED_EMAILS` if set. Every route got ownership gates (helper: `requireWorkspaceAccess`, `requireTaskAccess`, etc.). `/api/v1/github/callback` stays public — state-token lookup guards it. WebSocket accepts `?token=` on upgrade, verifies, then scopes subscribe requests to the connected user's workspaces.
- **Desktop login** (`3790764`): `AuthProvider` wraps the app. Sign-in opens GitHub OAuth in the system browser via `shell.openExternal`, Supabase redirects to `fastowl://auth-callback#access_token=...`, the main process catches the deep link and forwards over IPC. `api.ts` attaches `Authorization: Bearer` to every REST call and the WS upgrade query. Added `fastowl://` to the `protocols` field in `package.json` for packaged builds.
- **CLI + MCP** (`4591c7a`): CLI reads token from `~/.fastowl/token` (mode 0600) or `TALYN_AUTH_TOKEN`; new `fastowl token set|show|clear|whoami` commands. MCP is env-only (parent agent sets `TALYN_AUTH_TOKEN` on spawn). Desktop Settings gains an Account tab with sign-out and a one-click "Copy CLI token" button — tokens expire hourly so users re-copy as needed. Proper PKCE `fastowl login` deferred.
- **RLS** (`4a9cdd6`): migration enables RLS on all user-scoped tables + policies on `auth.uid()`. Test helper stubs `auth.uid()` so pglite can apply the migration; pglite's superuser connection bypasses RLS the same way the service role does in prod.
- **Docs**: this session note + SETUP.md (Supabase redirect URL, allow-list env var, desktop/CLI env conventions).

- **Key decisions** (ratified with Tom):
  - Ownership lives only on top-level tables (`workspaces`, `environments`) + `users`. Child tables (tasks, agents, inbox, repos, integrations, backlog_sources, backlog_items) cascade access through the workspace FK. Simpler schema, simpler RLS, matches existing mental model.
  - Backend uses the service-role key + app-level owner filtering. Keeps Drizzle usage unchanged; no per-request Supabase client.
  - Electron OAuth = system browser + `fastowl://` deep link. Rejected embedded BrowserWindow (less secure, non-standard).
  - Allow-list env var for single-user mode; invite flow explicitly deferred (documented as TODO in ROADMAP 12.7).

- **Still on the list**:
  - Proper `fastowl login` with PKCE code flow + local callback server (replaces copy-paste token UX).
  - Refresh-token rotation in CLI (right now CLI tokens expire in an hour, user re-copies).
  - Cross-user integration test at the HTTP layer (today's coverage is: migration applies RLS, app-level helpers are structured around owner checks, but we don't spin up two users and assert user A's routes 404 on user B's resources).
  - Invite flow + `workspaces_users` join table once FastOwl needs real multi-tenancy.

- **Files touched**: schema + 2 new migrations; new `middleware/auth.ts` + `services/supabase.ts`; all 8 route files gated; new `renderer/components/auth/{AuthProvider,LoginScreen}.tsx` + `renderer/lib/supabase.ts`; `main/main.ts` + `preload.ts` for deep-link plumbing; CLI `commands/token.ts` + `config.ts`; MCP `client.ts`; Settings panel Account section.

- **Next action**: continue Phase 18.3 (daemon split + auto-install over SSH) or 17.3 (notifications). Auth is done enough to build on top of.

## Session 12 (Hosted backend — Phase A + B landed, Phase C ready to resume)
Started the hosted-backend work from `docs/CONTINUOUS_BUILD_ROADMAP.md`. Phases A + B complete end-to-end on hosted infra. Phase C started then paused to avoid a half-broken main; picks up next session from a known-green state.

- **Phase A (COMPLETED)** — Drizzle ORM scaffolding:
  - `packages/backend/src/db/schema.ts` — Drizzle schema with all 10 tables (workspaces, repositories, integrations, environments, tasks, agents, inboxItems, settings, backlogSources, backlogItems). Upgraded types for Postgres: `jsonb` for structured payloads (settings, config, metadata, result, actions, source, data), `timestamp with time zone` for dates, `boolean` for flags (no more 0/1 ints).
  - `packages/backend/src/db/client.ts` — wraps postgres-js + drizzle-orm, exposes `getDbClient()` singleton + `setDbClient()`/`resetDbClient()` test hooks. Exports `Database` type alias (the Drizzle query builder) that services will consume in Phase C.
  - `packages/backend/drizzle.config.ts` — points schema → `src/db/migrations/`, dialect postgresql, casing snake_case.
  - `packages/backend/src/db/migrations/0000_initial.sql` — generated by `npx drizzle-kit generate --name initial`. 152 lines. This is the target state of the hosted DB; hand-rolled SQLite migrations 001-007 are being retired.
  - Scripts on backend `package.json`: `db:generate`, `db:migrate`, `db:studio`.
  - Deps added: `drizzle-orm@^0.45.2`, `postgres@^3.4.9`, `drizzle-kit@^0.31.10` (dev), `@electric-sql/pglite@^0.4.4` (dev, intended for Phase C tests).
  - `skipLibCheck: true` on `packages/backend/tsconfig.json` (drizzle-orm/sqlite-core ships types that trip strict checks — harmless since we don't use that module).

- **Phase B (COMPLETED)** — Supabase project provisioned via MCP:
  - Organization: `nmgucldojryyubpdxdfg` ("FastOwl")
  - Project: **`fastowl-prod`** — id `xodyzfwlwvgzezwlkrqn`, region `eu-west-2`, status `ACTIVE_HEALTHY`, cost $0/mo
  - Project URL: `https://xodyzfwlwvgzezwlkrqn.supabase.co`
  - All 10 tables live with 0 rows. **RLS is intentionally off** — Phase E turns it on when auth lands.
  - Publishable API keys:
    - anon (legacy JWT) — `eyJhbGciOiJIUzI1NiIs...` (truncated here; full token in Supabase dashboard + MCP)
    - default publishable — `sb_publishable_g6uFDJjjiMG9DNDB9wt_Rg_KsB2nutR`
  - Postgres connection string lives in `packages/backend/.env` as `DATABASE_URL` (format: `postgresql://postgres.xodyzfwlwvgzezwlkrqn:[password]@aws-0-eu-west-2.pooler.supabase.com:6543/postgres`). `.env` is gitignored.

- **Phase C (STARTED, REVERTED, RESUMES NEXT SESSION)** — services rewrite to Drizzle:
  - **Scope discovered**: 128 `db.prepare(...)` call sites across 13 files (routes/workspaces, routes/environments, routes/tasks, routes/agents, routes/inbox, routes/repositories, routes/github, services/environment, services/agent, services/taskQueue, services/github, services/prMonitor, services/backlog/service, services/continuousBuild, plus src/index.ts). Plus ~20 raw-SQL call sites across the test suite (`packages/backend/src/__tests__/`) that seed fixtures.
  - **Attempted this session**: rewrote `db/index.ts` to Drizzle + converted `routes/workspaces.ts` + `routes/environments.ts` as a proof-of-concept pattern.
  - **Why reverted**: mid-rewrite, main won't typecheck — `DB` type and `db.prepare` calls are incompatible between SQLite (remaining 11 files) and Postgres (the 3 rewritten). No clean incremental path because data lives in one DB (flag-day cutover, not strangler-patternable).
  - **Path for next session**:
    1. Resume by re-doing the conversion for `routes/workspaces.ts`, `routes/environments.ts`, and `db/index.ts`. The pattern is: import `Database` from `db/client.ts`; swap `db.prepare('SELECT ...').all()` for `db.select().from(table).where(...)`; swap `db.prepare('INSERT ...').run(...)` for `db.insert(table).values({...}).returning()`; `rowToXxx` helpers shrink since postgres-js auto-parses jsonb and returns Date objects.
    2. Then bulk-convert in this order: `routes/repositories` → `routes/integrations` (if exists) → `routes/tasks` (biggest, ~550 lines) → `routes/agents` → `routes/inbox` → `routes/github` → `routes/backlog` (mostly already delegates to services, small changes).
    3. Then services in dep order: `services/backlog/service` → `services/continuousBuild` → `services/github` → `services/prMonitor` → `services/agent` → `services/environment` (minimal DB) → `services/taskQueue` (biggest).
    4. Update `src/index.ts` — `initDatabase()` now returns the Drizzle client; `connectSavedEnvironments` needs the new query shape.
    5. Rewrite test suite: `__tests__/helpers/fakeEnvironment.ts` + every `describe` block that seeds via `db.prepare(...)`. Use pglite (`@electric-sql/pglite` already installed) for in-process Postgres. Expected test helper: `await createTestDb()` returns a Drizzle client over pglite with the migration applied; tests inject via `setDbClient()`.
    6. Drop `better-sqlite3` + `@types/better-sqlite3` from backend `package.json` + remove SQLite code from `db/index.ts` (the `getMigrations()` + `runMigrations()` functions — their logic is now encoded in the Drizzle schema).
    7. Final checks: `npm run typecheck`, `npm run lint`, `npm test --workspaces --if-present`, run `npm run dev:backend` locally against Supabase to hit the health endpoint.
  - **Estimated effort**: 3-4 hours of focused editing + 1-2 hours for tests. Single session, single atomic commit (no partial commits — keeps main green until it's done).
  - **Don't forget**: `jsonb` columns come back as parsed objects (not JSON strings) → remove `JSON.parse(row.field)`. Booleans come back as `true`/`false` (not `1`/`0`) → remove `=== 1` checks. Dates come back as `Date` instances (not ISO strings) → call `.toISOString()` when serializing to API responses.

- **Docs** landed/updated this session:
  - `docs/CONTINUOUS_BUILD_ROADMAP.md` already has Phase 18.1 + 18.4 (hosted backend) as #1 active — no doc change needed, just execution.
  - This session note.

- **Next action**: start fresh session. Re-read this note. Go through Phase C step-by-step per the plan above.

## Session 11 (Option 3 + fixes + hosting roadmap)
Shipped the "deterministic completion" path for Continuous Build tasks plus four targeted fixes, wrote the production roadmap, and stood up a one-command VM bootstrap script.

- **Option 3 (non-interactive autonomous mode)** (`packages/backend/src/services/agent.ts`):
  - New private `isAutonomousTask(taskId)` — looks up the task row, parses `metadata.backlogItemId`. True when the task was spawned by Continuous Build.
  - `startAgent` branches on this: autonomous tasks spawn `claude --print --permission-mode acceptEdits <quoted-prompt>` via the existing `bash -c` path in `environment.ts` (which already detected `claude --print` and runs accordingly). Process exit now = task done; `handleSessionClose(code=0)` transitions to `awaiting_review`; `code !== 0` transitions to `failed`. No prompt trickery, no hook, no polling.
  - Interactive (user-launched / pr_response / pr_review / manual) tasks unchanged — still PTY-based with prompt written via `writeToSession` after 500ms.
  - Prompt in `continuousBuild.ts:buildPrompt` rewritten: tells Claude to stop responding when done (exit is the signal); removed the "hit Ready for Review" instruction that was meant for humans.

- **Fix: SSH pty exit code** (`packages/backend/src/services/ssh.ts:189`, `agent.ts:178`):
  - ssh2's `stream.on('close', (code, signal) => ...)` does surface an exit code; we were ignoring it and always emitting 0. Now `pty:close` carries the real exit code (or 0 if ssh2 reports null for a normal close). Agent listener forwards it to `handleSessionClose`.

- **Fix: scheduler env-connectivity gate** (`continuousBuild.ts`):
  - New `isSourceEnvironmentReady(source)` — for SSH envs, skips sources whose env isn't `connected`. For local, always ready. Scheduler iterates sources, skips unconnected, tries next. Test covers the disconnect → connect → fire sequence.

- **`scripts/bootstrap-vm.sh`** (new):
  - Idempotent shell script, runnable over SSH (`ssh <host> bash -s -- [opts] < scripts/bootstrap-vm.sh`). Installs Node via nvm if < 18, npm-installs `@anthropic-ai/claude-code`, clones the FastOwl repo, builds shared + cli + mcp-server, npm-links the `fastowl` binary, writes `TALYN_API_URL` into `~/.bashrc` (in a managed block that round-trips safely on re-run). Flags: `--api-url`, `--branch`, `--install-dir`, `--skip-node`, `--skip-claude`, `--dry-run`, `--help`. This is the design target for the automated "Add SSH env → install daemon" flow that lands with Phase 18.3; until then you run it manually.

- **Docs**:
  - `docs/CONTINUOUS_BUILD_ROADMAP.md` — the top-of-queue plan. Three ordered phases: hosted backend (18.1+18.4), daemon split + SSH auto-install (18.3), Agent SDK migration (optional, later). Definition of done for "production ready" is explicit.
  - `docs/SSH_VM_SETUP.md` — fast path now front-loaded at the top pointing at the bootstrap script. Manual option kept below as fallback.

- **Tests**: 64 backend → 66 backend (2 new scheduler tests: env-disconnected skip, metadata.backlogItemId written on spawn). 66 + 7 MCP + 3 CLI + 1 desktop = 77 total.

- **Project doc updates**:
  - Priority queue re-ordered: hosted backend now #1 (active), daemon/auto-install #2, notifications #3. Continuous Build bulk-work moved to "done above." Everything else pushed to "later."
  - This session note.

Deferred: Layer-5 idle-timeout safeguard (nice-to-have — Option 3 means most timeouts are moot for autonomous tasks, only matters for interactive). Agent SDK migration (Phase 18 follow-up).

## Session 10 (Continuous Build — Phase 20)
Shipped the whole "point FastOwl at a TODO doc and it builds it" feature end-to-end, covering 20.1–20.5.

- **Backlog model** (`packages/backend/src/services/backlog/`):
  - `parser.ts` — GitHub-flavored markdown checklist parser with section scoping (`#/##/###`), indentation-based nesting, `(blocked)` / `[blocked]` detection, stable SHA1-based external IDs.
  - `service.ts` — DB helpers + `syncSource(id)` which reads the file via `environmentService.exec` and upserts items in a transaction, retiring vanished items rather than deleting (preserves claimed-task linkage).
  - Migrations 006 (`backlog_sources` + `backlog_items`) and 007 (`repository_id` on sources).
  - REST at `/api/v1/backlog/*` (sources CRUD + sync, items list, schedule trigger).

- **Scheduler** (`packages/backend/src/services/continuousBuild.ts`):
  - New in-process domain bus at `packages/backend/src/services/events.ts`. `emitTaskStatus` now fires on both websocket AND domainEvents.
  - Subscribes to `task:status`: on `completed` marks the claimed backlog item complete; on `failed/cancelled` releases the claim; on `awaiting_review` or any terminal status, re-evaluates `scheduleNext`.
  - `scheduleNext` respects workspace `continuousBuild.enabled/maxConcurrent/requireApproval`. Transactionally inserts a `code_writing` task row (status `queued`), claims the item, emits `task:status`.
  - Periodic 60s tick as safety net for missed events.

- **UI** (`apps/desktop/src/renderer/components/panels/SettingsPanel.tsx`):
  - New "Continuous Build" nav section. Toggle + `maxConcurrent` select + require-approval switch.
  - Source manager: add markdown_file source (path + section + environment), sync button per source, delete button.
  - Items preview with status chips.
  - "Run scheduler" button kicks `POST /backlog/schedule` for the current workspace.

- **`@talyn/cli`** (new workspace `packages/cli`):
  - `fastowl task create|list|ready` + `fastowl backlog sources|sync|items|schedule` + `fastowl ping`.
  - Thin fetch client (`src/client.ts`) using native fetch, unwraps `ApiResponse<T>`, throws typed `ApiError` on failure.
  - Commander-based command setup. Env-aware defaults read `TALYN_API_URL`, `TALYN_WORKSPACE_ID`, `TALYN_TASK_ID`.
  - README at `packages/cli/README.md`, 3 client tests, wired into root `typecheck`.

- **Agent env injection**:
  - `agent.ts` now builds an inline `KEY=val KEY=val claude` prefix via new exported `buildFastOwlEnvPrefix(workspaceId, taskId, { includeApiUrl })`.
  - For **local** envs, `TALYN_API_URL=http://localhost:${PORT}` is included. For **SSH** envs it's omitted — the remote shell supplies it via `.bashrc` (see SSH setup doc).
  - Workspace/task IDs are always included so `fastowl task create` works without flags in the child session.

- **Docs**:
  - `docs/SSH_VM_SETUP.md` — full end-to-end: install Claude CLI + fastowl on the VM, three networking options (SSH reverse tunnel / LAN bind / backend on VM), wire up the SSH env in the desktop app, first task, turn on Continuous Build. Troubleshooting section covers the common cases (`claude: command not found`, `ECONNREFUSED` on child CLI calls, SSH drop).
  - `docs/CONTINUOUS_BUILD.md` — feature-level walkthrough: mental model, backlog file format, task-spawns-task via CLI, "turn it on for FastOwl itself" recipe, known limitations.

- **Tests**: 59 backend → 64 backend + 3 CLI = 67 total Vitest + 1 Jest smoke.
  - Parser: 9 tests (flat, nesting, section scoping, stop-at-heading, blocked detection, stable IDs, blank-skip, case-insensitive heading).
  - Service: 9 tests (round-trip, update, delete, syncSource add/retire/claim-preserved, nextActionableItem, skip-claimed, null-when-empty).
  - Scheduler: 8 tests (disabled no-op, spawn-on-empty, maxConcurrent cap, approval hold, approval-off proceed, task-completed → item-completed, task-failed → item-released, disabled-source skip).
  - Env prefix: 5 tests (API-URL default/override, task id optional, single-quote escape, SSH exclusion).
  - CLI: 3 tests (unwrap success, throw on error, POST body).
  - Extended `fakeEnvironment` helper to stub `exec` in addition to `spawnInteractive` so the backlog service's file-read path is testable without a real shell.

Deferred for 20.6: FastOwl MCP server. Deferred for 20.7: GitHub/Linear sources, priority inference, cross-source scheduling, structured `depends-on` annotations.

## Session 9 (Approval Gates — Phase 16.2 + 16.5)
- **Backend agent close** (`packages/backend/src/services/agent.ts`):
  - Clean exit (code 0) now sets task to `awaiting_review` instead of `completed` (no `completed_at`)
  - Non-zero exit still sets task to `failed`
  - Emits `task:status` WS event for the transition
- **New routes** (`packages/backend/src/routes/tasks.ts`):
  - `POST /tasks/:id/ready-for-review` — stops agent, moves task to awaiting_review (agent tasks only)
  - `POST /tasks/:id/approve` — awaiting_review → completed
  - `POST /tasks/:id/reject` — awaiting_review → queued for another pass
- **Frontend API + hooks** (`apps/desktop/src/renderer/lib/api.ts`, `apps/desktop/src/renderer/hooks/useApi.ts`):
  - `api.tasks.readyForReview/approve/reject` client methods
  - `readyForReview/approveTask/rejectTask` in `useTaskActions`
- **UI**:
  - `TaskTerminal` now has a primary "Ready for Review" button alongside "Stop" (stop = discard; ready = approval flow)
  - `QueuePanel` TaskDetail shows "Approve" and "Reject & Requeue" buttons when `task.status === 'awaiting_review'`

**Deferred**: git diff preview in the approval view, approval comments, push-after-approve automation, automated PR response triggering (16.3), PR review batch-post flow (16.4).

## Session 8 (Task Type System — Phase 16.1)
- **Shared types** (`packages/shared/src/index.ts`):
  - `TaskType` expanded to `'code_writing' | 'pr_response' | 'pr_review' | 'manual'`
  - Added `AGENT_TASK_TYPES` constant and `isAgentTask(type)` helper
- **Migration 005** (`packages/backend/src/db/index.ts`):
  - `UPDATE tasks SET type = 'code_writing' WHERE type = 'automated'`
- **Task queue + routes** (`packages/backend/src/services/taskQueue.ts`, `packages/backend/src/routes/tasks.ts`):
  - Auto-processing check switched from `type === 'automated'` to `isAgentTask(type)` (any non-manual)
  - `/tasks/:id/start` now accepts any agent task type
- **CreateTaskModal**:
  - 4-button type picker (Code / PR Response / PR Review / Manual) with icons
  - Type-specific prompt placeholder and description
  - Switches between prompt-first (agent) and title-first (manual) layouts via `isAgentTask`
- **QueuePanel**:
  - `taskTypeConfig` renders type-specific icon + label in task list items and detail view
  - Replaced `isAutomated` check with `isAgentTask(task.type)` for "Start Now" button gating

**Deferred for 16.2-16.5**: approval gates (awaiting_review status), diff preview, automated PR Response triggering, PR Review batch-post flow, type-specific default prompt templates.

## Session 7 (Task Terminal History Persistence)
- **Migration 004** (`packages/backend/src/db/index.ts`):
  - Added `terminal_output TEXT NOT NULL DEFAULT ''` column to `tasks` table
- **Append-only task output** (`packages/backend/src/services/agent.ts`):
  - `handleSessionData` now appends incoming chunks to `tasks.terminal_output` via `SET terminal_output = terminal_output || ?`
  - Write cost proportional to each chunk rather than the full buffer
  - Agent record is still truncated to last 10k chars; task output grows for full history
  - Session close preserves the task's output (only deletes the stale agents row)
- **Tasks route** (`packages/backend/src/routes/tasks.ts`):
  - `rowToTask` now takes optional `{ includeTerminalOutput }` flag — only the single-task GET pulls the full output to keep list responses small
  - `/tasks/:id/terminal` falls back to `tasks.terminal_output` when no active agent, so completed/failed/cancelled tasks still return history
- **TerminalHistory component** (`apps/desktop/src/renderer/components/panels/TerminalHistory.tsx`):
  - Fetches task terminal output on mount via `api.tasks.getTerminal`
  - Renders in read-only XTerm with collapse/expand toggle and char count
  - Wired into QueuePanel TaskDetail for `completed`, `failed`, `cancelled` statuses

**Deferred for Phase 15.2/15.4**: structured ndJson conversation log, session resume via Claude CLI, collapsible tool-use sections, history search.

## Session 6 (PR Monitoring + Repository Selector)
- Created PR Monitor service (`packages/backend/src/services/prMonitor.ts`):
  - Polls watched repos every 60 seconds for changes
  - Tracks PR state (reviews, comments, CI status, mergeability)
  - Creates inbox items for: new reviews (approved, changes requested), new review comments, new general comments, CI failures, PR becoming mergeable
  - Filters out user's own comments to avoid self-notifications
  - Initializes state on first poll without creating notifications
- Extended GitHub service (`packages/backend/src/services/github.ts`):
  - Added getPRReviews, getPRReviewComments, getPRComments methods
  - Added GitHubReview, GitHubReviewComment, GitHubIssueComment interfaces
  - Added getConnectedWorkspaces method
- Created repository routes (`packages/backend/src/routes/repositories.ts`):
  - GET / — list watched repos for workspace
  - POST / — add watched repo
  - DELETE /:id — remove watched repo
  - POST /poll — force poll refresh
- Added frontend API client for repositories (`apps/desktop/src/renderer/lib/api.ts`):
  - WatchedRepo type
  - list, add, remove, forcePoll methods
- Updated WorkspaceSettings in SettingsPanel:
  - Real watched repositories list from backend
  - Repository selector with GitHub repo search
  - Add/remove repository functionality
  - Manual poll refresh button

## Session 5 (GitHub OAuth Integration)
- Created GitHub service (`packages/backend/src/services/github.ts`):
  - OAuth authorization URL generation with CSRF state
  - Code-to-token exchange
  - Token storage in integrations table
  - REST API methods: getUser, listRepositories, listPullRequests, getPullRequest, getCheckRuns, createPRComment
  - Auto-load tokens on service init
- Created GitHub routes (`packages/backend/src/routes/github.ts`):
  - GET /status — check configuration and connection status
  - POST /connect — start OAuth flow, return auth URL
  - GET /callback — handle OAuth callback, store token
  - POST /disconnect — remove token
  - GET /user — get authenticated user
  - GET /repos — list repositories
  - GET /repos/:owner/:repo/pulls — list PRs
  - GET /repos/:owner/:repo/pulls/:number/checks — get CI status
- Added GitHub API client to frontend (`apps/desktop/src/renderer/lib/api.ts`):
  - Type definitions for GitHubStatus, GitHubUser, GitHubRepo, GitHubPullRequest
  - Methods: getStatus, connect, disconnect, getUser, listRepos, listPullRequests
- Updated IntegrationsSettings in SettingsPanel:
  - Real-time status fetching from backend
  - Connect button opens OAuth in new window
  - Shows connected user (@username)
  - Disconnect button to remove connection
  - Proper error handling and loading states
- Configuration: Set GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GITHUB_REDIRECT_URI env vars

## Session 4 (Task Queue UI + Settings Panel + ESLint + Workspace Editing)
- Created CreateTaskModal (`apps/desktop/src/renderer/components/modals/CreateTaskModal.tsx`):
  - Form fields: title, description, type (automated/manual), priority
  - For automated tasks: agent prompt and preferred environment selection
  - Wired to useTaskActions hook and API
- Updated QueuePanel (`apps/desktop/src/renderer/components/panels/QueuePanel.tsx`):
  - Wired all "Add Task" buttons to open CreateTaskModal
  - Added task action buttons in TaskDetail: Queue, Unqueue, Cancel
  - Actions wired to useTaskActions hook (updateTaskStatus, cancelTask)
- Created SettingsPanel (`apps/desktop/src/renderer/components/panels/SettingsPanel.tsx`):
  - Three sections: Workspace, Integrations, Environments
  - Workspace section: shows name, description, automation settings, repos
  - Integrations section: GitHub, Slack, PostHog connection UI (not wired to backend)
  - Environments section: list environments, test connection, delete
- Updated store to support 'settings' as activePanel
- Wired Settings button in Sidebar footer
- **Fixed ESLint configuration**:
  - Removed broken 'erb' extends from root config
  - Simplified to use eslint:recommended + @typescript-eslint/recommended
  - Removed deprecated ESLint directives from main.ts, util.ts
  - Fixed all unused variable errors across desktop and backend
  - Added varsIgnorePattern and caughtErrorsIgnorePattern for underscore prefix
- **Wired workspace settings editing**:
  - Added useWorkspaceActions hook with updateCurrentWorkspaceSettings
  - Made auto-assign toggle and max agents select interactive in Settings
  - Backend correctly handles partial settings updates (merges with existing)
- Wired agent input sending to agentService in routes/agents.ts

## Session 3 (Terminal + Environment UI)
- Added xterm.js integration (`@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-web-links`)
- Created XTerm component (`apps/desktop/src/renderer/components/terminal/XTerm.tsx`):
  - Dark theme with proper VS Code-like colors
  - Auto-resize with FitAddon
  - Clickable links with WebLinksAddon
  - Efficient output appending (detects incremental updates)
- Created UI components:
  - Dialog, Input, Select, Textarea (`apps/desktop/src/renderer/components/ui/`)
  - StartAgentModal (`apps/desktop/src/renderer/components/modals/StartAgentModal.tsx`)
  - AddEnvironmentModal (`apps/desktop/src/renderer/components/modals/AddEnvironmentModal.tsx`)
- Updated TerminalsPanel to use:
  - XTerm for terminal rendering
  - StartAgentModal for creating new agents
  - Wired stop agent and send input functionality
- Updated Sidebar to show real environments from store with status indicators
- Added skipLibCheck to tsconfig for lucide-react compatibility

## Session 2 (Foundation + Backend Services)
- Restructured to monorepo: `apps/desktop`, `packages/backend`, `packages/shared`
- Created all core types in `@talyn/shared`
- Built backend server with Express + WebSocket, SQLite database with migrations, REST API routes for all entities, WebSocket service for real-time events
- Added Tailwind CSS + PostCSS to renderer
- Created shadcn/ui style components (Button, Card, Badge, ScrollArea)
- Built UI shell with Sidebar (workspace selector, navigation, environment status), InboxPanel (prioritized items, actions, read/unread states), TerminalsPanel (agent list, terminal view, status indicators), QueuePanel (task list, detail view, priority badges)
- Added Zustand store for app state management
- **SSH Service** (`packages/backend/src/services/ssh.ts`): SSH connection management via ssh2, connection pooling and auto-reconnection, PTY support for interactive terminal sessions, command execution on remote environments
- **Environment Service** (`packages/backend/src/services/environment.ts`): Manages local + SSH environments, health checking, interactive session spawning
- **Agent Service** (`packages/backend/src/services/agent.ts`): Spawns Claude CLI processes on environments, output parsing for status detection, auto-creates inbox items when agent needs attention, agent lifecycle management
- **Task Queue Service** (`packages/backend/src/services/taskQueue.ts`): Automatic task assignment to idle agents, priority-based queue processing, respects workspace maxConcurrentAgents setting
- **Frontend API Client** (`apps/desktop/src/renderer/lib/api.ts`): HTTP client for all backend endpoints, WebSocket client with auto-reconnection, real-time event handling
- **React Hooks** (`apps/desktop/src/renderer/hooks/useApi.ts`): `useApiConnection`, `useInitialDataLoad`, `useAgentActions`, `useTaskActions`, `useInboxActions`
- App auto-detects backend availability; falls back to demo data if not running

## Session 1 (Initial)
- Created the initial context document
- Explored Electron boilerplate structure
- Reviewed PostHog's Coder devbox implementation for reference
- Established architecture decisions
- Created initial TODO list

### Local MCP callback tunnel hosts (2026-09-20)

The web development server accepts specific extra hosts from `TALYN_DEV_ALLOWED_HOSTS` in its local environment. Set a comma-separated list in `apps/web/.env.local` for HTTPS tunnel testing. Vite keeps its default host checks. Verified the local and public MCP callback pages return HTTP 200. Web type checking and config lint passed.


### 2026-09-20 — Slack internal app setup

New Slack connections now default to a user token from an internal Slack app.
Both editors include a manifest with user scopes and PKCE, plus steps to enable MCP and install the app.
Existing OAuth connections retain their flow. Pasted tokens use existing encrypted credential storage.
Users must replace expired or revoked tokens manually. The manifest requests access for all supported Slack tools.
Slack administrators can still require approval for internal apps.


### 2026-09-20 — Expanded MCP catalog

Added 14 hosted MCP entries, informed by exe.dev's integration catalog and checked against provider documentation.
The additions cover design, deployments, CI, CRM, analytics, and project management.
Both apps now include catalog search. New logos are bundled for offline display.
Authentication discovery prefers a documented key when OAuth requires a registered client.
See [catalog sources](MCP_CATALOG.md) for endpoints, authentication details, and verification limits.


### 2026-11-06 — Archive all sessions without an open PR

The sidebar session list has a "Sessions" header with an archive button. It archives each live session with no open pull request: no PR, or a merged or closed one.
`archiveAllCandidates` (`apps/desktop/src/renderer/lib/archiveAll.ts`) skips threads, sessions that start, move or work now, and sessions whose linked PR state is unknown. An unknown PR can be an open one.
`archiveWorkbenches` archives four at a time through `archiveWorkbench`, so local worktrees and previews get the usual cleanup. It never discards uncommitted changes in a local worktree.

### 2026-11-06 — Active sessions first in the sidebar

The desktop and web sidebars now put active sessions in one group. Active sessions work now, need attention, contain unshipped changes, or have an open pull request.
Inactive sessions remain grouped by repository. Settings → Sessions → Sidebar can restore repository-only grouping. The selected order stays on the device.

### 2026-11-08 — Failed messages stay in the chat with Retry

Before, a message whose send request failed disappeared from the chat. The text went back to the composer, where a user could easily miss it. A backend outage made this happen to every message.
Now the message stays in the chat with the error and two actions: Retry and Discard. Retry sends the same request again, with the same model, effort, plan mode and attachments. The composer stays empty.
This is client state only: `PendingUserMessage.failed` in `workbenchFormat.ts`, set by `failOutgoingMessage` in both stores. A failed message is shown until it is sent, discarded, or its own event arrives. A page reload or a workspace switch loses it.
A plan limit or a prompt refusal does not use this path. Those still remove the message and restore the draft, because they need a different action from the user.
The first message of a new session with images uses the same path.

### 2026-11-08 — Context rail for workspaces and spaces

Both apps now show a bar on the far left, like Slack's workspace bar, when a person has two or more contexts (workspaces, plus spaces when the `spaces` flag is on). There is one tile per context, in the switcher's order, so ⌘⇧1–9 counts the same tiles. The open context gets a pill and a ring. Every context keeps its red count, including the open context.
The count comes from `GET /workspaces/attention` (`services/workbenches/attention.ts`). The rule is `sessionNeedsAttention` in `packages/shared/src/contextAttention.ts`: a live session or thread that failed, that asks a question, or whose open pull request has conflicts. A running turn or a queued message wins, as in the sidebar. An unread reply is not counted: read state is kept only in the open app. A space session counts for its space and for the aggregate workspace launcher. The rail asks every 30 seconds while the window shows, on window focus, and on a context switch. The two reads are narrow; `contextAttention.test.ts` pins that.
The rail is `ContextRail.tsx` with `lib/contextRail.ts`, in both apps. On macOS desktop, the top strip of the rail is a drag area under the traffic lights.

### 2026-11-08 — A thread hears when a session's pull request merges

Before, a thread woke when a session finished a turn, opened a pull request or needed an answer. A merge did not wake it, so a thread that waited for a merge waited for the person.
Now a merge writes a `pr_merged` card in the thread and queues a Talyn message, the same as `pr_opened`. `notifyThreadsOfMergedPr` (`services/workbenches/threads.ts`) runs after each write that sets a row to `merged`: `closeTrackedRow` (webhook and poll sweep), the merge queue's `recordMerged`, and `reconcileTerminalState`. It runs after the state write, so the no-progress fingerprint sees the new state.
One merge can reach several of these paths. The `threadToldOfMerge` list in the session's `settings` holds the pull request ids it already reported, so each thread wakes one time per merge. The session must own the pull request (`eligiblePr`) and must have linked it before the merge (`linkedBeforeMerge`). The workspace's auto-archive setting does not change this.

### 2026-11-08 — A space session stays out of Personal

Before, a session created in a space also showed in the Personal sidebar. It runs in the creator's home workspace, and the Personal lists showed every session of that workspace. The Personal tile on the context rail also counted it.
Now `inPersonalList` (`lib/spaces.ts`, both apps) keeps a session with a `spaceId` out of the Personal lists: the sidebar, threads, ⌘1–9, the command palette and recent sessions on the new-session page. `useWorkspaceWorkbenches` applies it; `orderedLiveWorkbenches` in `appShortcuts.ts` does the same.
A space session shows in Personal again when the `spaces` flag is off or its space is not in my teams (archived, or I left the team), so it is never lost. While my teams load, it stays out, so it does not show and then go.
History keeps archived space sessions (`useWorkspaceWorkbenches({ withSpaceSessions: true })`), because the space feed leaves archived sessions out.
The store still holds space sessions, so opening one from the space feed needs no fetch. The Personal sidebar still excludes them. The workspace tile is now an aggregate launcher, so its count includes Personal and space sessions.

### 2026-11-08 — CPU and memory charts in the Sandbox tab

The **Resources** section of the Sandbox tab now shows two line charts: CPU and memory use over the last hour. Each chart has its own scale, and a hover shows the value at one time in both charts.
The usage sweep (`billing/usage/sweep.ts`) already reads every running box each minute. It now also writes one row per running session box to `workbench_resource_samples` (migration 0121, backend-pool-only) and deletes rows older than two hours. So the chart needs no extra fleet read. A failure there costs one chart point, never a bill.
`getSandboxStatus` returns the samples as `usage` and adds the live fleet read as the newest point. `resourceSamples.ts` calculates CPU % from the change in the fleet's cumulative `cpuSeconds` between two samples of the same box. It gives no figure across a gap longer than three minutes, a different box or a lower counter (a new VMM).
`cpuSeconds` comes from yetanothersandbox-dev/yas#16. A host that runs an older fleetd sends no counter, and the CPU chart then says that the fleet does not report CPU use yet. Through a gateway, only the per-id read carries the usage figures, not the list; the sweep already reads gateway boxes by id.
The web Sandbox panel also gets the Resources section that only the desktop panel had.

### 2026-11-09 — Threads in spaces

Before, the backend refused a thread in a space. A space held sessions only.
Now `POST /spaces/:id/sessions` takes `kind: "thread"`. A thread runs in the caller's home workspace for the team, like a space session. It takes no `repoFullName`, `branch` or `baseBranch`, and Talyn adds no repository. The public API takes `kind: "thread"` with `space_id` too. It still refuses `thread_id`, `pull_request_id` and `auto_create_pr` with `space_id`.
A session that a thread starts goes in the space of the thread when the caller gives no `spaceId` (`requireThread` in `services/workbenches/create.ts`). This covers `talyn_create_session` from a thread agent, which sends `threadId` to `POST /workbenches`. An explicit `spaceId`, null included, wins.
`PUT /workbenches/:id/space` now moves a thread. It also moves the live sessions of the thread (`thread_id`, same workspace) to the same target, and sends `workbench:updated` for each. Archived sessions of the thread stay where they are.
"Continue as thread" from a session in a space puts the new thread in the same space (`createThread` reads the `spaceId` of `fromSessionId`).
The space list (`spaceSessionsQuery`) now returns sessions and threads, with `kind` and `threadId`. A thread has no repository, so `createViewer` shows it to its owner only. For a teammate it counts in `hiddenCount`. Space events and teammate reads use the same rule. A teammate can see a session of the thread when they can read its repository.

### 2026-11-09 — Opening a session clears its context rail badge

Before, a session that needed me kept its red count on the context rail until the alert itself went away. A pull request with conflicts kept the badge after I opened the session and saw it.
Now opening a session marks its current alert as seen. `sessionAttentionKey` (`packages/shared/src/contextAttention.ts`) names the alert: `error`, `chat_error:<chat>@<turn>`, `reply:<chat>@<turn>` or `conflict:<pr>:<headSha>`. `POST /workbenches/:id/attention/seen` stores the current key in `workbenches.attention_ack` (migration 0126), and `contextAttention` does not count a session whose key equals it. A new alert has a new key, so it counts again: a question in a later turn, a failure in a later turn, or conflicts on a new head.
The route is owner-only through `attentionSessionsQuery`, so a teammate who opens a space session does not clear the owner's badge.
In both apps, `useAttentionSeen` (`lib/contextRail.ts`) runs in `WorkbenchView` when the session opens, when its alert changes while it is open, and on window focus with an alert showing. It then asks the rail again (`refreshContextAttention`), so the badge clears at once.

### 2026-11-12 — Video attachments in sessions

Before, a session took only image attachments. Now the session composer on web, desktop and mobile also takes MP4, MOV and WebM videos.
The types and limits are in `packages/shared/src/workbench.ts` (`WORKBENCH_VIDEO_TYPES`, `WORKBENCH_MAX_VIDEO_BYTES`, `workbenchAttachmentMaxBytes`). An image stays at 10 MB. A video can be 50 MB, because the backend holds the upload in memory and writes it into the sandbox in ~288 KB execs.
`POST /workbenches/:id/attachments` checks the first bytes of a video (`ftyp` and the other QuickTime boxes, or the WebM EBML header). It gives the stored file an extension that agrees with the type (`workbenchAttachmentFileName`), because the raw route reads the type back from the extension.
A video goes up as it is: no re-encoding, and never inline. The JSON body of a message is capped at 2 MB, so the new-session page (web, desktop and mobile) still takes images only. A video can be attached once the session has started.
The agent gets the video path under "Attached files" with `WORKBENCH_VIDEO_PROMPT_NOTE`: it cannot watch a video, but it can extract frames. Codex gets no `--image` for a video.
Web and desktop show a sent video as a chip that loads and plays the file only when it is opened. The CSPs gain `media-src 'self' blob:`. Mobile picks videos from the library only (no recording: the microphone permission is off, and turning it on needs a new binary) and shows a sent video as a tile with no playback, because playback needs a native module.
A local desktop session writes a video over IPC. Main's attachment limit is now the video limit.

### 2026-11-13 — The agent fixes a failed Create PR push

Before, a Create PR turn (or an automatic PR) ended with a red `talyn_pr` line when Talyn's own push or commit failed. A common case was "the remote branch has commits this branch does not have", and the person then had to ask the agent to merge.
Now a failure that the agent can fix queues one more turn with `origin: 'talyn'`, `intent: 'create_pr'` and a new trigger kind `pr_retry` (`{ attempt, error }`, `packages/shared/src/workbenchBackground.ts`). The agent can fix these failures:
- A push that `classifyPushFailure` calls `behind` (`[rejected]`, `fetch first`, `non-fast-forward`).
- The signed-commit path when GitHub has commits that HEAD does not contain.
- A failed commit.
- A title that is empty or too long.
On the backend these throw `AgentFixablePullRequestError` (`services/workbenches/errors.ts`; it is in that file because `pullRequest.ts` is on an import cycle). `openPullRequestFromTurn` returns `fixableError`, and `queuePullRequestRetry` in `turns.ts` sends the turn.
The retry turn gets `buildCreatePrTurnInstructions({ retryError })`. Those instructions replace "do not commit" with "fetch and merge `origin/<branch>`, no rebase or reset", and they still forbid a push, `gh` and `fleet-publish`. The agent ends with a new `talyn-pr` block. Then the usual end-of-turn path opens the PR.
Limits: `PR_RETRY_MAX` (2) retries in a row, counted from the trigger of the turn that just ran. No retry when the person already has a message in the queue. No retry for a 403, a workflow refusal or an unknown push failure.
The desktop local runtime does the same in `LocalTurnController.handleTurnEnd` (`FixablePullRequestError` in `localPullRequest.ts`). It records the user event with `talyn.origin`/`trigger`, so all clients show a system row.
Web and desktop `TriggerRow` show the line with **Show error**. Mobile now shows every triggered Talyn turn (wake-up, job exit, PR retry) as one system line, as web does. Before, it showed these turns as a user bubble.


### 2026-11-14 — PostHog Inbox rules (step 1 of 3)

A new rule source, `posthog_inbox`, acts on PostHog self-driving reports (`SignalReport`). It is behind the new `posthogInboxRules` flag (`posthog-inbox-rules`, fallback OFF, gated). A rule has one event (`report_ready`) and one action (`start_session`, always on the report's own repository).
The engine path: `services/posthogInbox/poller.ts` → `ingestPostHogReport(connection, reportId)` (`ingest.ts`) → `evaluateWorkflows(posthogInboxWorkflowSource, …)`. The ingest reads the report by id every time, so the later webhook receiver can call it with only an id and never trust a pushed payload.
PostHog's list has no "updated after" filter. The poller sorts by `-updated_at`, pages down to its cursor (PostHog's timestamp text, with the report ids at that instant for ties) and handles at most 10 reports per poll, oldest first. Its state is in `posthog_inbox_pollers` (migration 0134). A connection is taken with a conditional UPDATE and a lease, not an advisory lock, because a poll that starts sessions can outlast the lock's hold limit.
The run key is `posthog_inbox:<reportId>:<updated_at>`. The report is claimed in `external_issue_links` (now also for `posthog_inbox`, `connection_id` null), so a new version of a report cannot start a second session beside live work. The merge listener settles the link and writes nothing back to PostHog yet.
Conditions: priorities, actionability (default `immediately_actionable`), source products, scouts (include/exclude), repositories, suggested reviewers (GitHub logins, read from the `suggested_reviewers` artefact only when a rule asks), title, summary and minimum signal count. Every rule refuses a report whose `suppression_source` is `safety_judge`, a report that is not `ready` or already addressed, and a report whose `repo_slug` is not a repository of the workspace. Only the single-report read has `repo_slug`; the list does not.
New: `workflows.max_runs_per_day`, a per-rule daily cap beside the hourly one (default 10 for PostHog Inbox, null for the other sources). The PostHog OAuth grant now asks for `inbox:read inbox:write`; an older grant keeps working for PostHog Code and the editor says "Reconnect PostHog". `GET /workflows/posthog-inbox/status` and `POST /workflows/posthog-inbox/dry-run` back the editor's notice and its preview.
Web and desktop have the editor (`posthogInboxFields.tsx`). Mobile shows the rules read-only. Steps 2 and 3: claim the report in PostHog and attach the pull request, and the PostHog webhook receiver.

### 2026-11-16 — Find in the session transcript (⌘F)

User request (Jovan): "let me do a `cmd` + `f` in the session transcript". Electron has no built-in find, so ⌘F did nothing in the desktop app.
Web and desktop: `transcript.find` (`mod+f`) opens `TranscriptFindBar` over `WorkbenchTranscript` through `OPEN_TRANSCRIPT_FIND_EVENT` with the target `workbenchId` (the open session, or the focused split view pane; `findTargetWorkbenchId`). `lib/transcriptFind.ts` walks the transcript's text nodes and paints matches with the CSS Custom Highlight API (`::highlight(transcript-find)` in `app.css`/`App.css`), so React-owned nodes are not changed. A `MutationObserver` counts again while the agent streams. The transcript is not virtualized, so the search covers every loaded message; collapsed tool output is not in the DOM and is not searched.
Desktop: the menu item is `rendererOnly`, so the Monaco code viewer keeps ⌘F. On both clients ⌘F is left alone in `.xterm`, `.monaco-editor`, `.cm-editor` and `diffs-container`, and on web outside a session (the browser's find).
Mobile: a search button in the session header opens `FindBar` above the conversation. `features/chat/transcriptFind.ts` matches the text each row shows; the current row is tinted and matched words are marked, markdown included.

### 2026-11-16 — The sidebar shows which session the rail badge counts

Before, a context rail tile could say "1 item needs you" while no sidebar row looked different. The server counts a failure, a question, or a pull request with conflicts. The sidebar works out each row's state on the client, and the client can miss these: a space row has no chats and no mergeable state, and a session whose chats are not loaded shows as idle. So the counted row could be a grey dot, far down the list.
Now `GET /workspaces/attention` also sends `sessions`: the counted session ids, each with a reason (`failed`, `reply` or `conflict`, from `attentionReason` in `packages/shared/src/contextAttention.ts`). An older server leaves it out, and the clients then show nothing new.
In both apps, the rail keeps its last answer in `useContextAttentionStore` (`lib/contextRail.ts`), so the sidebar can read it. `withServerAttention` (`lib/sessionState.ts`) gives a counted row the state of its reason. Live work and a failure that the client sees win, because the server's answer can be up to 30 seconds old. The sidebar rows, the thread rows, the space model and the ⌘1–9 order all use it, so a counted row is in the active group.
A "Needs you" section (`SidebarNeedsYou.tsx`) at the top of the Personal and space sidebars lists the counted sessions of that context. Opening one marks it as seen, so it leaves the section. With one context the rail is hidden and does not ask, so the section does not show.
Mobile has no context rail, so it has no change.

### 2026-11-16 — A session started from a PR keeps its PR link

Before, a session started from a pull request (`fromPullRequestId`) linked the PR at create time. The merge backfill (`backfillMergeArchives`, every 10 minutes) then removed the link. The PR was older than the session, and the session pushed none of its commits, so `eligiblePr()` refused it. A manual "Link PR" to an older PR had the same problem.
Now `workbenches.pull_request_link_explicit` (migration 0135) marks a link that a person or a caller chose. `createWorkbench` sets it for `fromPullRequestId`, and a manual link (`trackAndLink` strict) sets it too. `ownsLinkedPr()` (`prEligibility.ts`) accepts an explicit link or an eligible one. The backfill, merge auto-archive and the thread merge notice use it. So a session started from a PR also archives when that PR merges.
The `stamp_workbench_pr_link` trigger clears the flag on an unlink, and on any PR change that does not set the flag. Branch-name links still need the evidence test.
Sessions that lost their link before this fix stay unlinked. Use "Link PR" to link them again.

### 2026-11-16 — PostHog Inbox backlog and "Run selected"

Before, a PostHog Inbox rule acted only on reports that changed after the poller's first poll. Older reports that match a rule stayed untouched. Now a person can browse them and start work on the ones they pick.
Backlog view: `POST /workflows/posthog-inbox/backlog` (`services/posthogInbox/backlog.ts`) lists reports that PostHog created in the last 7, 30 or 90 days, newest first. PostHog filters the list with the rule's conditions. Talyn's matcher (`posthogInboxContentMatches`) then checks each row. Each row has a state (`posthogInboxBacklogState`): not run, running, already run, claimed elsewhere, already addressed, repository not connected or held back.
Run selected: `POST /workflows/:id/posthog-inbox/run` takes up to 20 report ids. For each id it reads the report, checks the state and the conditions, and checks the daily cap. Then `runWorkflowManually` uses the poller's path: same link, same PostHog claim, same session start. The rule must be saved and enabled.
Migration 0141 adds `workflow_runs.trigger_source` (`event` or `manual`), `triggered_by_user_id` and `triggered_by_label`. The run history shows "manual by <who>". MCP has `talyn_list_posthog_inbox_backlog` (also for session tokens) and `talyn_run_posthog_inbox_reports` (not for session tokens). Mobile shows the backlog read-only on the rule screen, with "Started by <who>" on manual runs. It has no run button.
Decisions:
- A manual run that hits a cap records no skipped run. A skipped row would use up the dedupe key, and the report could not run later.
- List rows now carry `repo_slug`, as PostHog's OpenAPI says. Before, only the single-report read had it. When a row has no `repo_slug` key, Talyn reads the report by id.
- The list asks for status `ready,suppressed`, so reports that the safety judge held back show as "Held back for safety". Other suppressed rows are dropped.
- The `search` parameter is a superset filter. PostHog may return rows that do not contain the words, so Talyn's matcher decides.
Left: an editor for these rules on mobile, mobile "Run selected", and an exact count of matching reports. PostHog's `count` is before Talyn's matcher, so the page shows only how many reports Talyn read.

### 2026-11-23 — A session that needs several repositories becomes a thread by default

Before, when a session found that its work needed more than one repository, the agent asked the person if they wanted a thread. The person had to answer before the work went on.
Now the agent calls `talyn_continue_as_thread` with its plan and does not ask first. The briefing (`packages/shared/src/talynBriefing.ts`), the `talyn-multi-repo` skill and the tool description say this.
Decisions:
- A session that is in a thread already, or that another session started, cannot become a thread. It reports the other repository's change in its reply, as the tool's errors already say.
- When the person told the agent to keep the work in one session, the agent starts a session on the other repository with `talyn_create_session`, as before.
- No feature flag: this changes only agent instructions, and the tool already has its own checks.

### 2026-11-17 — A session can turn itself into a thread

Before, only a person could continue a session as a thread, with **Continue as thread** in the session menu. The `talyn` MCP server had no tool for it. A person asked a session to "turn this into a thread", and the agent could only tell them to press the menu item. Nothing happened until they did.
Now `talyn_continue_as_thread` calls the same route, `POST /workbenches/:id/thread`, with an optional `prompt`. The thread's first message recaps the session's chat and then gives the prompt, so the agent hands its plan to the thread. The tool tells the agent to end its turn.
Decisions:
- A session token may call it on itself only. It refuses a thread, and a session that is in a thread already: that thread starts the other sessions.
- It refuses a session at spawn depth 1 or more. A thread starts again at depth 0, so a child session could escape `MAX_SESSION_SPAWN_DEPTH`.
- The briefing tells the agent to call the tool when the person asks for a thread. When the work needs several repositories and the person did not ask, the agent asks first.

### 2026-11-17 — An automation can start its session in a team space

Before, a session from an integration rule (GitHub, Slack, webhook, Linear, GitHub Issues, PostHog Inbox) always started in Personal. To share it, the owner had to move it by hand.
Now the `start_session` action has an optional `spaceId`. The rule editor on web and desktop shows a **Space** picker when Spaces is offered and the person is in a space. Mobile shows the space on the rule's facts. Rules are read-only on mobile.
Decisions:
- The session runs in the rule's own workspace, not in the owner's home workspace for the team. This is the same as a move: a space is a container. So Talyn adds no repository and makes no change to the space's repository list.
- The checks are the move checks, for the rule's owner: the `spaces` flag, team membership and a live space (`services/workflows/ruleSpace.ts`). The route checks only a space that is NEW to the rule. Thus a rule whose space went away can still be renamed or switched off.
- When the rule fires and the space is no longer usable, the session starts in Personal. The run's action detail says why. Personal is visible only to the owner, so this fails closed and the work still happens.

### 2026-11-17 — Agents use `talyn_run_background`, and an open tool call at turn end is explained

A PostHog/posthog session showed "Interrupted" two times. Nobody stopped it, and no limit or sandbox loss occurred. The agent started Claude Code background tasks (Agent subagents and `run_in_background` Bash) and wrote "waiting for the agent's report". `claude -p` stayed alive for those tasks and kept making tool calls. It then emitted `result` and exited while a Bash call was still open. The next turn's `--resume` marked that call as rejected, and the transcript showed "Interrupted".
Changes:
- The briefing has a new **Background work** section. Each command that can take more than about 2 minutes goes to `talyn_run_background`, and the agent ends its turn. Subagents run in the foreground. The agent's own background tasks (`run_in_background`, `&`, `nohup`) are not used, and the agent never ends a turn while one runs. The `talyn-speed` skill and the tool description say the same. The old "poll a log with `nohup` and `sleep 45`" advice is gone.
- `buildBlocks` adds a plain note before a Claude `result` that arrives while a tool call has no result: "The agent ended its turn before a tool call finished. …". Error results (a stop, a lost sandbox) and Codex runs get no note. The next turn still shows "Interrupted" for the same call.

### 2026-11-17 — PostHog Inbox backlog: all time, full pages, exact count and a Reports tab

User request: backfill the PostHog Inbox reports when the integration is connected, and see the reports an automation would have acted on. The person chose to improve the live backlog (#267), not to copy reports into Talyn.
Range: `POSTHOG_INBOX_BACKLOG_DAYS` is now `[7, 30, 90, 'all']`. `'all'` sends no `created_after`. `posthogInboxBacklogDays` reads `"all"`; labels come from `posthogInboxBacklogRangeLabel`/`posthogInboxBacklogRangeText`.
Page: `posthogInboxBacklog` reads PostHog 25 reports at a time until it has 25 matches, PostHog has no more, or it has read `BACKLOG_PAGE_SCAN_LIMIT` (100). A narrow rule no longer shows empty pages. `nextOffset` is the PostHog offset after the last match the page shows, so a read that brings more than 25 matches loses nothing.
Count: `POST /workflows/posthog-inbox/backlog/count` (`posthogInboxBacklogCount`) reads the range 100 reports at a time, up to `MAX_POSTHOG_INBOX_BACKLOG_COUNT_SCAN` (1000), and answers `matched`, `byState`, `scanned`, `total` and `complete`. Same body as the backlog, without `offset`. Link and run states are read once for each PostHog read, not once for each report.
`workspaceRepositoryIds` loads the workspace's repositories once, and `preparePostHogInboxFacts` takes it as `repositoryIds`. The backlog and the count use it, so they do not send one repository query for each report.
Clients: web and desktop show "All time", the count line above the list, and a **Reports** tab on the PostHog Inbox page (`posthogInboxReports.tsx`): an automation picker over the same backlog. Mobile shows the range picker and the count on the rule screen. MCP `talyn_list_posthog_inbox_backlog` takes `days: "all"` and `count: true`.
The mobile `postHogInbox.test.tsx` rule screen tests failed on main (`useTeams` from #282 needs a runtime that the test did not mock). The test now mocks `useFeatures` and `useTeams`.


### 2026-11-20 — New session from a transcript selection

User request (Jovan, Slack): select text in a transcript, then start a new session from it.
Web and desktop: `TranscriptSelectionAction` shows **New session from selection** over a selection in the main chat transcript. It ignores selections outside the transcript and in text fields. The button calls `openNewWorkbench` with the text as a Markdown quote (`transcriptQuotePrompt` in `@talyn/shared`, cut at 8,000 characters) and the session's repository. Nothing is sent; the person types the task under the quote.
Decisions:
- `NewWorkbenchPrefill` has a new `repoFullName`. The space composer (`SpaceHomePage`) now reads the prefill (prompt and repository by name), because a home route in a space renders it, not `NewWorkbenchPage`. The repository id goes in the prefill only when the session is in the shown workspace.
- A thread has no repository, so its prefill has only the prompt. Desktop does not copy the runtime: the person's default runtime applies.
- Mobile: a phone's text selection menu takes no app items without a native module (and a new binary). So the session menu on the detail screen has **New session from copied text**. It reads the clipboard (`expo-clipboard`, already in the binary) and opens `/new` with a new `prompt` route parameter. `NewWorkScreen` now matches the route's repository by id or by full name.
- Analytics: `session_from_selection` with `source_kind`, `chars` and `repository_prefilled`, on all three front ends.
- Later change (Tom): mobile replaces the clipboard item with a long-press menu on user and agent messages (`features/chat/messageMenu.tsx`). Items: **New session from message**, **Copy message**, **Select text**. **Select text** opens the message in a read-only `TextInput`, because a `Text` cannot report its selection and iOS `selectable` text copies only the whole block. The button there uses the selected part (`selectedText`). Inside a conversation the message `Markdown` is not natively selectable (`selectable={false}`), so the native long press and the menu do not both start. On Android the field stays editable with `showSoftInputOnFocus={false}` and drops edits, because a non-editable Android field cannot select. Analytics adds `via: 'message' | 'selection'`.


### 2026-11-27 — Personal notification preferences for team spaces

Settings now has a **Team spaces** group on desktop, web, and mobile.
Each person can mute a space on all their devices without changing a teammate's preferences.
The server stores these preferences and checks them before it sends a phone alert.
Desktop and web also check the preference before showing alerts for that space.
A change sends a private update to the person's other connected devices.

### 2026-11-27 — Switch agents after a credential usage refusal

Chats now switch agents when all accounts reach their usage limit before a turn starts.
The resume sweep can also switch a waiting chat when the other agent becomes available.
The choice checks account usage, account holds, sign-in state, the model, and the workspace quota settings.
It uses the payer's accounts and the existing sandbox, budget, and automatic resume checks.
The existing switch prepares a conversation recap and selects a model from the same capability tier.
This server change applies to web, desktop, and mobile.
Resume checks refresh stale subscription usage before selecting an agent.
A usage wait uses the earliest retry across both supported agents.
Usage refreshes run in sequence, and agent selection reads the saved sign-in state after each batch.
Runtime limits also use account usage resets when scheduling the next check.
Usage availability checks do not consume the allowance for failed turns.
Each check refreshes at most one stale account per candidate agent and stops when an account is usable.
Deferred accounts get another check in one minute, starting with the oldest snapshot.
The shared sweep stops claiming chats after one minute and leaves other chats due for the next tick.
Runtime errors retain their explicit reset time when the vendor probe writes no account hold.

### 2026-11-27 — Open sessions immediately after submission

Web, desktop, and mobile open the regular session view as soon as you submit the composer.
The transcript shows your first message while the server creates the session.
The clients use the same temporary session data and keep it outside their session caches.
The server's response supplies the session ID and enables session actions.
On mobile, the app updates the route without opening a second screen.
If the request fails, Talyn returns to the composer, keeps the draft and attachments, and shows the error.

Validation covered delayed requests, successful navigation, and draft recovery after creation failed.
The targeted suites passed on web (313 tests), desktop (225), and mobile (144).
Type checks and lint passed for the changed code.

## 2026-12-01 — Antigravity fleet agent

Added the Google vendor contract, encrypted CLI sign-in, session runtime, and connect controls across all three clients.
Antigravity remains behind a flag and supports sessions only. No database migration is needed.
The YAS integration, quota wording, API key routing, and model availability need live verification.

### Account settings layout

Web and desktop now show Google Antigravity beside Claude and Codex with the same account rows.
The add control opens a choice between Google sign-in and a Gemini API key.
Mobile shows the same account list and connection choices.
Antigravity accounts support rename, order changes, and removal. Subscription accounts show a reconnect action when needed.
Usage controls remain hidden because Antigravity has no usage bars.
