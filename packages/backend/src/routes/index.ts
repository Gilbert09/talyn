import { Express, NextFunction, Request, Response } from 'express';
import { mobileNotificationRoutes } from './mobileNotifications.js';
import { workspaceRoutes } from './workspaces.js';
import { environmentRoutes } from './environments.js';
import { taskRoutes } from './tasks.js';
import { githubReadRoutes, githubRoutes, githubPublicRoutes } from './github.js';
import { posthogRoutes, posthogPublicRoutes } from './posthog.js';
import { posthogInboxRoutes } from './posthogInbox.js';
import { cloudProviderReadRoutes, cloudProviderRoutes } from './cloudProviders.js';
import { repositoryRoutes } from './repositories.js';
import { skillDiscoveryRoutes, skillRoutes } from './skills.js';
import { pullRequestRoutes } from './pullRequests.js';
import { debugRoutes } from './debug.js';
import { developerRoutes } from './developer.js';
import { fleetPublicRoutes, fleetRoutes } from './fleet.js';
import { adminRoutes } from './admin/index.js';
import { userRoutes } from './users.js';
import { featureRoutes } from './features.js';
import { systemRoutes } from './system.js';
import { modelRoutes } from './models.js';
import { loopRoutes } from './loops.js';
import { workbenchRoutes } from './workbenches.js';
import { spaceRoutes } from './spaces.js';
import { workbenchPullRequestRoutes } from './workbenchPullRequests.js';
import { workbenchAttachmentRoutes } from './workbenchAttachments.js';
import { workbenchBackgroundRoutes } from './workbenchBackground.js';
import { codeReviewRoutes } from './codeReviews.js';
import { mcpServerRoutes, mcpOAuthCallbackRoutes } from './mcpServers.js';
import { workflowRoutes } from './workflows.js';
import { workflowWebhookRoutes } from './workflowWebhooks.js';
import { trunkPullRequestRoutes, trunkRoutes } from './trunk.js';
import { billingPublicRoutes, billingRoutes } from './billing.js';
import { slackPublicRoutes, slackRoutes } from './slack.js';
import { linearPublicRoutes, linearRoutes } from './linear.js';
import { mcpTokenRoutes } from './mcpTokens.js';
import { apiTokenRoutes } from './apiTokens.js';
import { releaseNotesPublicRoutes, releaseNotesRoutes } from './releaseNotes.js';
import { insightsRoutes } from './insights.js';
import { mcpRoutes } from '../mcp/transport.js';
import { requireMcpToken } from '../mcp/requireMcpToken.js';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler, wrapAsyncRoutes } from '../middleware/asyncHandler.js';
import {
  AutoKeepDefaultPlanError,
  AutoReviewPlanError,
  isBoxGateError,
} from '../services/billing/entitlements.js';
import { ownerScope } from '../middleware/ownerScope.js';
import { rateLimit } from '../middleware/rateLimit.js';

export function setupRoutes(app: Express): void {
  const api = '/api/v1';

  // Broad per-IP ceiling over the whole API. The desktop client is
  // poll-happy — its densest legitimate consumer is the Debug panel's 3s
  // snapshot (~20 req/min) plus WS-driven refetch bursts on reconnect, so
  // real usage peaks around ~100 req/min from one IP. 1000/min is ~10x that
  // headroom: it never touches a normal desktop but stops a runaway client
  // or scripted abuse from monopolising the backend. (GitHub webhooks mount
  // on the app BEFORE these routes and are not affected.)
  app.use(
    `${api}`,
    rateLimit({
      windowMs: 60_000,
      max: 1000,
      message: 'Too many API requests — slow down.',
    })
  );

  // Every router is wrapped so async handler rejections flow into the
  // arity-4 error middleware below (Express 4 doesn't catch them itself —
  // an unwrapped rejection is a hung request + an unhandledRejection).
  const mount = wrapAsyncRoutes;

  // Public routes: the GitHub OAuth callback is hit by GitHub's browser
  // redirect, not by our authenticated desktop client, so it must stay
  // unauth'd. State-token validation inside the handler prevents CSRF.
  app.use(`${api}/github`, mount(githubPublicRoutes()));

  // Polar's checkout and portal redirects for the mobile app land here (Polar
  // accepts only http(s) URLs) and 302 on to the app's allowlisted scheme.
  // A browser hop with no Authorization header, so it mounts before
  // requireAuth. It reads and writes nothing. See routes/billing.ts.
  app.use(`${api}/billing`, mount(billingPublicRoutes()));

  // PostHog's OAuth redirect lands here at the end of the connect flow — a
  // browser hop with no Authorization header, so it mounts alongside the GitHub
  // callback rather than behind requireAuth. The single-use PKCE state row
  // (posthog_oauth_states) is what authenticates it.
  app.use(`${api}/posthog`, mount(posthogPublicRoutes()));

  // Fleet hosts PUSH their state here every ~15s. The caller is fleetd — a
  // daemon on bare metal with no Supabase session — so this mounts before
  // requireAuth and authenticates with the shared FLEET_REPORT_TOKEN instead.
  // The direction matters: the backend never dials a fleet host to ask, because
  // that would mean a hosted PaaS holding an inbound path to every machine
  // running untrusted code.
  app.use(`${api}/fleet`, mount(fleetPublicRoutes()));

  // The publish workflow POSTs a release's highlights here once the GitHub
  // release exists. Same shape of caller as the fleet report above — a CI job
  // with no Supabase session — so it mounts before requireAuth and
  // authenticates with TALYN_RELEASE_INGEST_SECRET. Its rate limiter is
  // attached to the POST route itself rather than to this mount: the READ
  // routes live at the same path (below, after requireAuth), and a mount-level
  // limiter here would spend the ingest's tight budget on ordinary launches
  // from every client behind one NAT.
  app.use(`${api}/release-notes`, mount(releaseNotesPublicRoutes()));

  // The hosted MCP endpoint authenticates with a personal MCP token (not a
  // Supabase JWT), so it mounts BEFORE requireAuth with its own gate. The
  // tool handlers call the authenticated REST API below over loopback with
  // internal-proxy headers, so owner scoping still applies end-to-end.
  // Every auth attempt on this mount is a DB round-trip (token lookup), so a
  // tighter per-IP limiter sits in FRONT of the gate: 300/min (5/s sustained)
  // is far above what a legitimate MCP client's tool-call cadence needs, but
  // stops an unauthenticated brute force from turning into a DB hammer.
  app.use(
    `${api}/mcp`,
    rateLimit({
      windowMs: 60_000,
      max: 300,
      message: 'Too many MCP requests — slow down.',
    }),
    asyncHandler(requireMcpToken),
    mount(mcpRoutes())
  );

  // The browser can finish a desktop flow without a separate Talyn session.
  app.use(`${api}/mcp-servers/complete`, rateLimit({ windowMs: 60_000, max: 60 }));
  app.use(`${api}/mcp-servers`, mount(mcpOAuthCallbackRoutes()));

  // Slack's OAuth redirect (install and "Sign in with Slack" share it). A
  // browser hop with no session; the single-use state row authenticates it.
  app.use(`${api}/slack`, mount(slackPublicRoutes()));
  // Linear's OAuth redirect. The same shape as Slack's.
  app.use(`${api}/linear`, mount(linearPublicRoutes()));

  // Everything below is authenticated. The middleware populates req.user
  // and refuses requests without a valid Supabase JWT.
  app.use(`${api}`, asyncHandler(requireAuth));

  // Per-USER fair-use limit, on top of the per-IP ceiling above. IP alone
  // gets both directions wrong once there's a browser client: a whole office
  // behind one NAT egress shares a bucket they didn't individually fill,
  // while a single runaway user on a home connection never touches it. Same
  // 1000/min budget, now applied to the entity it was reasoned about — one
  // client peaks around 100 req/min, so this is ~10x headroom for a user
  // with several windows or tabs open.
  //
  // NOTE: the per-IP ceiling above is still 1000/min and is deliberately
  // NOT raised here. It bounds UNAUTHENTICATED work, and the expensive path
  // it protects is the legacy HS256 branch in verifyTokenAndGetUser, which
  // makes an outbound Supabase call per attempt. Revisit it (together with
  // that branch) when app.talyn.dev actually has NAT'd users — raising it
  // speculatively would widen that hole for no present gain.
  app.use(
    `${api}`,
    rateLimit({
      windowMs: 60_000,
      max: 1000,
      keyFn: (req) => req.user?.id ?? req.ip ?? 'unknown',
      message: 'Too many API requests — slow down.',
    })
  );

  // Developer-only internals view (requests, polling, WebSocket). Global,
  // not workspace-scoped — see routes/debug.ts. Mounted BEFORE the owner-scope
  // middleware so it stays a cross-tenant operator surface (and so it never
  // runs inside an owner-scoped transaction).
  app.use(`${api}/debug`, mount(debugRoutes()));

  // The host registry's read side. Admin-only (enforced inside), cross-tenant,
  // and mounted alongside debug for the same reason: it is an operator surface,
  // not a workspace one.
  app.use(`${api}/fleet`, mount(fleetRoutes()));

  // The operator console's API (admin.talyn.dev): the debug surface, fleet
  // operations, cross-tenant product admin, and the audit trail. Admin-gated
  // inside (except GET /admin/me, which answers {admin:false} rather than 403
  // so the console can render a "not an operator" screen).
  //
  // Pre-ownerScope with debug and fleet, and for a sharper reason than either:
  // every read here is deliberately cross-tenant, and ownerScope would not
  // error on them — it would silently return zero rows, which is the worst
  // available failure for a console whose job is to show what is happening
  // across the whole deployment.
  //
  // Its own per-user ceiling on top of the global one. A console page fans out
  // over hosts and polls, so its floor is higher than a product client's, but
  // it is still one human clicking: 300/min is generous for that and well
  // under anything that looks like a script.
  app.use(
    `${api}/admin`,
    rateLimit({
      windowMs: 60_000,
      max: 300,
      keyFn: (req) => req.user?.id ?? req.ip ?? 'unknown',
      message: 'Too many admin requests — slow down.',
    }),
    mount(adminRoutes())
  );

  // Account-level self-service (wipe). Pre-ownerScope: deletes the caller's
  // own users row, which RLS blocks from the authenticated role; handlers
  // hard-scope every query to req.user.id instead. See routes/users.ts.
  app.use(`${api}/users`, mount(userRoutes()));
  app.use(`${api}/mobile`, mount(mobileNotificationRoutes()));

  // Billing (plan status / checkout / portal). Pre-ownerScope on purpose:
  // checkout + portal block on Polar's API, and an owner-scoped transaction
  // would pin a pooled connection for that whole round-trip. Hard-scoped to
  // req.user.id. See routes/billing.ts.
  app.use(`${api}/billing`, mount(billingRoutes()));

  // Slack sessions. Pre-ownerScope like billing: the Slack tables are
  // backend-only, so every read is on the pool and each handler scopes to
  // req.user.id itself. See routes/slack.ts.
  app.use(`${api}/slack`, mount(slackRoutes()));

  // Linear connections. Pre-ownerScope like Slack: `inbound_connections` is
  // backend-pool only, and each handler checks workspace access itself.
  app.use(`${api}/linear`, mount(linearRoutes()));

  // Which allow-listed features this account may see. Pre-ownerScope: the
  // answer is about the caller, not about any workspace's rows, so there is
  // nothing for RLS to filter. See routes/features.ts — and note that hiding a
  // feature here is a courtesy; every gated surface enforces its own gate.
  app.use(`${api}/features`, mount(featureRoutes()));

  // Whether GitHub itself is up (the outage banner's first load). Pre-ownerScope
  // for the same reason as `/features`, and more so: the answer is global and
  // comes from memory. See routes/system.ts.
  app.use(`${api}/system`, mount(systemRoutes()));

  // The agent model catalogue the apps offer. Pre-ownerScope like `/system`:
  // the answer is global and comes from memory. See routes/models.ts.
  app.use(`${api}/models`, mount(modelRoutes()));

  // The "What's new" feed. Pre-ownerScope because the content is global —
  // what shipped in 0.2.61 is the same fact for every user, `release_notes`
  // has no owner column, and an owner-scoped transaction would pin a pooled
  // connection to let RLS filter nothing. See routes/releaseNotes.ts.
  app.use(`${api}/release-notes`, mount(releaseNotesRoutes()));

  // Settings → Developer: the caller's OWN rate limits, agent state and debug
  // activity. An ordinary authenticated surface, unlike `/debug` above. It is
  // pre-ownerScope for the billing reason: the tab polls, `/rate-limits` waits
  // on GitHub, and an owner-scoped transaction would pin a pooled connection
  // for that round trip. Every handler scopes to req.user.id itself. See
  // routes/developer.ts.
  app.use(`${api}/developer`, mount(developerRoutes()));

  // Personal access tokens for the public API (`/v1`), managed from Settings →
  // Developer. Pre-ownerScope: `api_tokens` is a backend-pool-only table, so
  // every handler passes req.user.id itself. See routes/apiTokens.ts.
  app.use(`${api}/api-tokens`, mount(apiTokenRoutes()));

  // Insights: one workspace's usage analytics. Pre-ownerScope for the billing
  // reason: the usage tables are backend-pool-only, so every query runs on the
  // pool and the handler checks that the caller owns the workspace. See
  // routes/insights.ts.
  app.use(`${api}/insights`, mount(insightsRoutes()));

  // Skill discovery (`GET /skills`, `GET /skills/repo/content`). Pre-ownerScope
  // for the billing reason: discovery waits on GitHub, and the apps call it for
  // every watched repository when a workspace opens. On 2026-11-17 four of these
  // held owner transactions for 24 minutes. The platform-skill routes stay
  // below ownerScope. See routes/skills.ts.
  app.use(`${api}/skills`, mount(skillDiscoveryRoutes()));

  // The GitHub reads (`/github/user`, `/installations`, `/coverage`, the repo
  // and branch lists). Pre-ownerScope for the same reason: each one is a wait
  // on GitHub, and the apps call the first three on boot and on every focus.
  // `/status`, `/disconnect` and `/app/install-url` stay below ownerScope.
  // See routes/github.ts.
  app.use(`${api}/github`, mount(githubReadRoutes()));

  // The fleet account list, which waits on the vendors' usage APIs (Settings
  // polls it every 60 s), and the ChatGPT device sign-in, which waits on
  // OpenAI on every poll. The other cloud-provider routes stay below ownerScope.
  // See routes/cloudProviders.ts.
  app.use(`${api}/cloud-providers`, mount(cloudProviderReadRoutes()));

  // Workbenches — a branch with an agent chat, a diff, a terminal and scripts.
  // Pre-ownerScope for the billing reason, and more so: most handlers wait on
  // the fleet (an archive runs a script and a push; the preview proxy can hold
  // a response open), and an owner-scoped transaction would pin a pooled
  // connection for that whole wait. Every handler authorises the workspace and
  // gates on the `workbenches` flag itself. See routes/workbenches.ts.
  // Teams and Spaces: `/teams`, `/spaces`, and the move routes
  // `/workbenches/:id/space` and `/tasks/:id/space`. Pre-ownerScope because
  // the team and space tables are backend-pool-only and a space lists rows
  // from several owners' workspaces. Every handler gates on the `spaces` flag
  // and checks membership itself. Mounted at the API root, so it is before the
  // workbench and task routers on their own paths. See routes/spaces.ts.
  app.use(`${api}`, mount(spaceRoutes()));

  // The PR routes that are not in routes/workbenches.ts. Same prefix and gate, mounted first.
  app.use(`${api}/workbenches`, mount(workbenchPullRequestRoutes()));
  app.use(`${api}/workbenches`, mount(workbenchAttachmentRoutes()));
  // Background jobs and wake-ups use the same prefix as other session routes.
  app.use(`${api}/workbenches`, mount(workbenchBackgroundRoutes()));
  app.use(`${api}/workbenches`, mount(workbenchRoutes()));

  // Owner-scoped DB enforcement for the data routers below: runs each request
  // inside a transaction that drops to the `authenticated` role so Postgres RLS
  // filters every query to req.user (see db/scope.ts).
  app.use(`${api}`, ownerScope);

  app.use(`${api}/workspaces`, mount(workspaceRoutes()));
  app.use(`${api}/environments`, mount(environmentRoutes()));
  app.use(`${api}/tasks`, mount(taskRoutes()));
  app.use(`${api}/github`, mount(githubRoutes()));
  // Generic cloud-provider surface (list + credential CRUD). The
  // `/posthog` routes remain as a back-compat alias for the existing
  // desktop Settings card.
  app.use(`${api}/cloud-providers`, mount(cloudProviderRoutes()));
  app.use(`${api}/posthog`, mount(posthogRoutes()));
  // The PostHog Inbox's own PostHog connection. Not a cloud provider.
  app.use(`${api}/posthog-inbox`, mount(posthogInboxRoutes()));
  app.use(`${api}/repositories`, mount(repositoryRoutes()));
  // Trunk merge ETAs. The PR route shares the prefix and is mounted first.
  app.use(`${api}/pull-requests`, mount(trunkPullRequestRoutes()));
  app.use(`${api}/pull-requests`, mount(pullRequestRoutes()));
  app.use(`${api}/trunk`, mount(trunkRoutes()));
  app.use(`${api}/skills`, mount(skillRoutes()));
  // Workflows — user-defined PR automation. Below ownerScope like every other
  // workspace-scoped router; each handler also gates on the allow-list.
  app.use(`${api}/workflows`, mount(workflowRoutes()));
  // A webhook rule's URL and its stored requests. Its own paths under
  // `/:id/`, gated on the `webhookRules` flag for the caller.
  app.use(`${api}/workflows`, mount(workflowWebhookRoutes()));
  // Loops — recurring prompts on a cron schedule. Same shape as workflows:
  // below ownerScope, and every handler gates on the flag independently of
  // whether the client drew the tab.
  app.use(`${api}/loops`, mount(loopRoutes()));
  // Code review — every review this workspace has run, as a cohort. Same shape
  // as the two above: below ownerScope, and the handler gates on the flag
  // itself rather than trusting that the client drew the nav item.
  app.use(`${api}/code-reviews`, mount(codeReviewRoutes()));
  // MCP servers — the servers a workspace connects and the fleet wires
  // into every run. Same shape again: below ownerScope, every handler gating
  // on the flag whether or not the client drew the tab.
  //
  // Note the neighbour below is a DIFFERENT thing with a confusingly similar
  // name: `/mcp-tokens` mints tokens for Talyn's OWN hosted MCP endpoint, which
  // is Talyn acting as a server. This one is Talyn acting as a client.
  app.use(`${api}/mcp-servers`, mount(mcpServerRoutes()));
  // Personal MCP-token management (mint/list/revoke). The tokens authenticate
  // the `/mcp` endpoint mounted above.
  app.use(`${api}/mcp-tokens`, mount(mcpTokenRoutes()));

  app.use((req, res) => {
    res.status(404).json({ success: false, error: 'Not found' });
  });

  app.use(apiErrorHandler);
}

/**
 * Terminal API error middleware. Arity-4 is load-bearing: Express only
 * treats a middleware as an error handler when it declares exactly four
 * parameters. Exported so route tests exercise the same status/code mapping
 * production uses.
 */
export function apiErrorHandler(
  err: Error,
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  if (res.headersSent) {
    console.error('API Error:', err);
    next(err);
    return;
  }
  // Central mapping for the plan gates, so the 402 + code contract lives in
  // exactly one place. Expected traffic, not an error: no console spam.
  //
  // Every new box goes through `withBoxGate`, whose refusals are BoxGateErrors:
  // `usage_exhausted` (no included hours, no credits, no auto top-up),
  // `size_requires_pro` (a size the tier cannot start) and
  // `concurrent_box_limit_reached` (the tier's concurrent-box cap). Turning on
  // the auto-keep default throws AutoKeepDefaultPlanError and turning on
  // automatic code review throws AutoReviewPlanError: FEATURE gates with their
  // own codes, so the client pitches Pro instead of quoting a limit.
  //
  // There are no count caps any more (workflows, loops, merge-queue PRs and
  // review cycles were removed with usage billing), and MCP servers were never
  // capped, so none of those has an error to throw.
  //
  // A box refusal also carries its structured notice (limit, period end,
  // allowed sizes), so a client can say more than the message does.
  if (isBoxGateError(err)) {
    res.status(402).json({ success: false, error: err.message, code: err.code, notice: err.notice });
    return;
  }
  if (
    err instanceof AutoKeepDefaultPlanError ||
    err instanceof AutoReviewPlanError
  ) {
    res.status(402).json({ success: false, error: err.message, code: err.code });
    return;
  }
  console.error('API Error:', err);
  res.status(500).json({ success: false, error: err.message });
}
