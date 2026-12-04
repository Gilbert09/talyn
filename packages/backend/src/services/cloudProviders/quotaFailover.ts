import { workspaceHasFeature } from '../featureFlags.js';
import { eq } from 'drizzle-orm';
import {
  type FleetAgent,
  type TaskResult,
} from '@talyn/shared';
import { getDbClient } from '../../db/client.js';
import { tasks as tasksTable } from '../../db/schema.js';
import { patchTaskMetadata } from '../taskMetadataMutex.js';
import { emitTaskStatus, emitTaskUpdate } from '../websocket.js';
import { captureWorkspaceEvent } from '../analytics.js';
import { fleetAgentStatus } from '../selfHosted/credentials.js';
import { workspaceAgentModel } from '../selfHosted/fleetModel.js';
import {
  accountIdsFromHops,
  chooseFleetAccount,
  fleetAccountHop,
  fleetSwitchSettings,
} from '../selfHosted/accountSelection.js';
import {
  agentLabel,
  exhaustedDeadEndSummary,
  failoverSummary,
  heldBackAgents,
  noteExhaustedAgent,
  rateLimitFailoverSummary,
  unconfirmedRefusalSummary,
} from '../selfHosted/exhaustedQuota.js';
import { resolveCloudEnvChain } from '../prCloudFix.js';
import { posthogCodeRetiredForWorkspace } from '../posthogCodeRetirement.js';
import { taskQueueService } from '../taskQueue.js';
import { getCloudProvider } from './registry.js';
import { TRANSCRIPT_FINAL_KEY } from './transcriptStore.js';

/**
 * Moving a run whose vendor said the subscription is spent.
 *
 * The fleet's `finalize` calls this INSTEAD of settling the task as failed,
 * when (and only when) `exhaustedAgentFrom` recognised the vendor's own
 * "you are out" sentence. Everything else still fails the ordinary way.
 *
 * # The order, and why
 *
 * The other fleet agent first, then the rest of the provider chain. The fleet
 * runs on the workspace's OWN subscriptions; PostHog Code spends metered
 * credits. Spending a subscription that is already paid for before reaching
 * for one that bills per token is the whole reason the preference exists, and
 * it is why this cannot simply hand off to `resolveCloudEnvChain` — that
 * resolver thinks in PROVIDERS, and the fleet is one provider with two agents
 * behind it. Skipping straight to the next provider would step over a
 * perfectly good Codex subscription on the way to a bill.
 *
 * Tom's call (2026-09-20): the chain runs all the way to PostHog Code, for
 * unattended work too. This narrows — deliberately — the rule that a pinned
 * provider is never failed over. That rule was written about access being
 * REVOKED, where quietly moving to metered credits hides a thing the user
 * needs to fix. An exhausted quota is a different fact: the setup is correct,
 * the month simply ran out, and the work is still wanted.
 *
 * # Never a loop
 *
 * Each hop is recorded on the task, and a hop already recorded is never tried
 * again for this run. So the worst case is one wasted sandbox boot per
 * connected agent, which is what an exhaustion costs anyway — the run dies on
 * its first API call, before it does any work.
 */

/**
 * A hop already attempted on THIS run. A fleet account is
 * `fleet:<agent>:<accountId>`; the bare `fleet:<agent>` means every account of
 * that agent (older rows, or a run whose account was not recorded).
 */
type Hop = string;

interface FailoverState {
  /** Hops tried and exhausted, oldest first. Never re-tried. */
  tried?: Hop[];
  /** The agent moved AWAY from, for the summary on the final dead end and for
   *  the `failedOverFrom` dimension on dispatch. Named for the case it was
   *  written for; a rate-limited agent lands here too, and is not exhausted.
   *  What the user reads is `note`, which says which of the two happened. */
  exhausted?: FleetAgent;
  /** Where the work went, in the words the user sees. */
  movedTo?: string;
  /** The note the task shows. Lives HERE rather than in `tasks.result`,
   *  because the detail panel paints any `result.success === false` as a red
   *  "Task failed" banner whatever the status says — and this task did not
   *  fail, it moved. Same mistake the needs_human banner exists to avoid. */
  note?: string;
  /** ISO instant of the move. */
  at?: string;
}

export const FLEET_HOP = (agent: FleetAgent): Hop => `fleet:${agent}`;

function readState(metadata: unknown): FailoverState {
  const raw = (metadata as Record<string, unknown> | null)?.quotaFailover;
  return raw && typeof raw === 'object' ? (raw as FailoverState) : {};
}

/**
 * Re-dispatch `taskId` somewhere its subscription is not spent, or settle it
 * failed when there is nowhere left.
 *
 * Returns true when the task was moved (the caller must NOT also settle it),
 * false when it was settled here as a dead end. Either way the task is left in
 * a coherent terminal-or-queued state — the caller's `finalize` is done with
 * it once this returns.
 *
 * A refusal the vendor does NOT confirm still moves — the work is wanted and
 * the other agent can do it — but it moves as what it is. `noteExhaustedAgent`
 * writes no hold in that case, so the next task tries the first agent again
 * rather than being parked behind a claim nothing could verify, and the note
 * on the task says the credential still works instead of telling the user to
 * go and buy usage they already have (2026-09-21).
 */
export async function failoverExhaustedRun(opts: {
  taskId: string;
  workspaceId: string;
  /** The agent whose quota the vendor just refused. */
  exhausted: FleetAgent;
  /** The vendor's own words. Recorded as the task's `error` on a dead end,
   *  and logged on a move — a move leaves `result` null on purpose. */
  detail: string | null;
  /**
   * Why the run is moving, which decides HOW FAR it may move.
   *
   * `exhausted` (the default) walks the whole chain, ending at a metered
   * provider, because a spent subscription does not come back on its own.
   *
   * `rate_limited` moves to another FLEET AGENT ONLY. The limit clears by
   * waiting, so reaching a per-token provider to avoid a pause is the trade
   * `exhaustedQuota.ts` rightly refuses — but that argument was only ever
   * about the metered hop. Swapping onto a subscription the workspace has
   * already paid for costs nothing, and leaving it idle while the run dies
   * is what Tom reported (2026-09-28). No hold is written either: the
   * subscription is fine, and holding it would keep the NEXT task off an
   * agent that is working again in minutes.
   */
  reason?: 'exhausted' | 'rate_limited';
  /**
   * `null` means "not handled — settle it the ordinary way", which is the
   * contract the poller already reads for the threw case.
   */
}): Promise<boolean | null> {
  const { taskId, workspaceId, exhausted, detail } = opts;
  const reason = opts.reason ?? 'exhausted';
  const rateLimited = reason === 'rate_limited';
  const db = getDbClient();

  const rows = await db
    .select({
      metadata: tasksTable.metadata,
      assignedEnvironmentId: tasksTable.assignedEnvironmentId,
    })
    .from(tasksTable)
    .where(eq(tasksTable.id, taskId))
    .limit(1);
  const row = rows[0];
  if (!row) return false;

  // The ACCOUNT that failed and the model it ran, as the dispatch recorded them.
  const ranExtra = ((row.metadata as Record<string, unknown> | null)?.cloudTask as
    | { extra?: { accountId?: unknown; model?: unknown } }
    | undefined)?.extra;
  const failedAccountId = typeof ranExtra?.accountId === 'string' ? ranExtra.accountId : undefined;
  const ranModel = typeof ranExtra?.model === 'string' ? ranExtra.model : undefined;

  // Remember it BEFORE choosing where to go. This is what stops the next task
  // paying the same discovery cost — dispatch reads the hold and skips the
  // spent agent without booting a microVM to be refused again.
  //
  // It also VERIFIES the claim with the vendor, and answers false when the
  // subscription turns out to be fine. There is then nothing to fail over
  // from: hand the failure back rather than spending the user's other vendor
  // on a refusal that was never about their quota.
  //
  // It also VERIFIES the claim with the vendor. An unconfirmed one still moves
  // the run — the work is wanted and the other agent can do it — but it writes
  // no hold, so the next task asks the first agent again instead of inheriting
  // a claim nothing could verify.
  // Skipped entirely for a rate limit: there is nothing exhausted to remember,
  // and a hold would keep later tasks off a subscription that is fine again in
  // minutes. `confirmed` is then vacuously true — nothing was claimed.
  // With the account known, only that account is held: the agent's other
  // accounts may be fine, and they are the next hop.
  const confirmed = rateLimited
    ? true
    : await noteExhaustedAgent(workspaceId, exhausted, detail, failedAccountId);

  const state = readState(row.metadata);
  const tried = new Set<Hop>(state.tried ?? []);
  // The account that just died counts as tried even on the first hop — the run
  // that failed IS the attempt. Without its id, the whole agent does.
  tried.add(failedAccountId ? fleetAccountHop(exhausted, failedAccountId) : FLEET_HOP(exhausted));

  // The same agent's next account first, for an exhaustion and a rate limit
  // alike: another subscription of the same vendor is the closest substitute.
  const next = await nextHop(workspaceId, tried, {
    fleetOnly: rateLimited,
    sameAgent: exhausted,
    model: ranModel,
  });
  if (!next) {
    // A rate limit with nowhere free to go is NOT a dead end of this module's
    // kind. `settleDeadEnd` tells the user their subscription is spent and to
    // go and top it up, which is false here — the limit clears by itself, and
    // the ordinary failure the poller writes already says re-running is safe.
    // So hand it back rather than replacing a true message with a wrong one.
    if (rateLimited) return null;
    await settleDeadEnd(taskId, workspaceId, exhausted, detail, [...tried]);
    return false;
  }

  const movedTo =
    next.kind === 'fleet'
      ? next.accountLabel && next.agent === exhausted
        ? `${next.accountLabel} (${agentLabel(next.agent)}) on Talyn Fleet`
        : `${agentLabel(next.agent)} on Talyn Fleet`
      : (getCloudProvider(next.providerType)?.displayName ?? next.providerType);

  // Resolved BEFORE the patch: `patchTaskMetadata` takes a synchronous
  // transform (it runs inside the metadata mutex), so a query cannot happen in
  // there. A move to the SAME agent keeps the model the run had.
  const nextModel =
    next.kind === 'fleet'
      ? next.agent === exhausted && ranModel
        ? ranModel
        : await workspaceAgentModel(workspaceId, next.agent)
      : null;

  await patchTaskMetadata(taskId, (existing: Record<string, unknown>) => {
    const meta = { ...existing };
    // Clear the finished run's handles so dispatch starts a fresh one instead
    // of short-circuiting on an id it already knows. Same set the /retry route
    // clears, for the same reason.
    delete meta.posthogTaskId;
    delete meta.posthogRunId;
    delete meta.posthogStatus;
    delete meta.cloudTask;
    // The fleet derives its run id from (task id, attempt) and its create is
    // idempotent on it, so WITHOUT this bump the next dispatch is handed back
    // the sandbox that just died and settles instantly.
    const attempt = typeof meta.runAttempt === 'number' ? meta.runAttempt : 0;
    meta.runAttempt = (Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0) + 1;
    // A fleet hop is a MODEL change, because the model is what carries the
    // vendor — `fleetProviderForModel` reads it and the host builds the
    // microVM's egress table from it.
    //
    // The WORKSPACE's model for that agent, ending at the agent's shipped
    // default. Not a like-for-like tier translation: there is no honest mapping
    // from a Claude tier to an OpenAI one. But there is something better than
    // the default and this used to step over it — the model the workspace
    // picked for the agent being moved ONTO. Every task on Tom's workspace ran
    // gpt-5.6-terra all day on 2026-09-21 while its Codex model was
    // gpt-5.6-sol, which reads as the setting being ignored, because it was.
    if (next.kind === 'fleet') meta.model = nextModel;
    // The dead run's log goes below; its marker has to go with it, or the run
    // this task is about to start inherits "the transcript is already the
    // record" and never fetches its own.
    delete meta[TRANSCRIPT_FINAL_KEY];
    meta.quotaFailover = {
      // A fleet hop is not recorded here: the run it starts records its own
      // account if it fails, and recording the target now would make the
      // dispatch avoid the very account it is moving to.
      tried: next.kind === 'fleet' ? [...tried] : [...tried, next.providerType],
      exhausted,
      movedTo,
      note: rateLimited
        ? rateLimitFailoverSummary(exhausted, movedTo)
        : confirmed
          ? failoverSummary(exhausted, movedTo)
          : unconfirmedRefusalSummary(exhausted, movedTo),
      at: new Date().toISOString(),
    } satisfies FailoverState;
    return meta;
  });

  await db
    .update(tasksTable)
    .set({
      status: 'queued',
      // CLEARED, not set to the failover note. The task detail paints any
      // `result.success === false` as a red "Task failed" banner regardless of
      // status, so leaving a failure-shaped result on a task that is merely
      // re-queued would announce a failure that did not happen. The note lives
      // on `metadata.quotaFailover` and the panel renders it in its own right.
      result: null,
      // The dead run's log, dropped for the same reason `redispatchCloudTask`
      // drops it: what is about to be in progress is a DIFFERENT run, and a
      // transcript ending in the refusal that caused the move reads as the new
      // run's own output.
      transcript: null,
      completedAt: null,
      // A provider hop moves the env marker; a fleet hop stays on the fleet's.
      ...(next.kind === 'provider' ? { assignedEnvironmentId: next.envId } : {}),
      updatedAt: new Date(),
    })
    .where(eq(tasksTable.id, taskId));

  // `queued`, not a terminal status — the run is not over, it is starting
  // again somewhere else. Emitted so an open task view stops showing the
  // failed run rather than waiting for the next poll to contradict it.
  emitTaskStatus(workspaceId, taskId, 'queued', null);
  emitTaskUpdate(workspaceId, taskId, { transcript: [] });

  captureWorkspaceEvent(workspaceId, 'task_quota_failed_over', {
    task_id: taskId,
    exhausted_agent: exhausted,
    // Which of the two failures moved it. A day of rate limits and a day of
    // exhausted subscriptions mean completely different things, and without
    // this they are one number.
    reason,
    to: next.kind === 'fleet' ? `fleet:${next.agent}` : next.providerType,
    same_agent: next.kind === 'fleet' && next.agent === exhausted,
    // Whether the vendor stood behind the refusal when asked directly. An
    // unconfirmed one is a fleet-path failure wearing a quota error's words,
    // and the two need telling apart in the funnel — otherwise a day of them
    // reads as a user who ran out of usage.
    quota_confirmed: confirmed,
  });
  console.warn(
    `[quotaFailover] task ${taskId.slice(0, 8)}: ${agentLabel(exhausted)} ` +
      `${rateLimited ? 'rate limited' : 'usage exhausted'} — moving to ${movedTo}`,
  );

  taskQueueService.runProcessQueue();
  return true;
}

export type NextHop =
  | { kind: 'fleet'; agent: FleetAgent; accountId?: string; accountLabel?: string }
  | { kind: 'provider'; providerType: string; envId: string };

/**
 * Where the work goes next, or null when nothing is left.
 *
 * `sameAgent` first: that agent's next account that is not over and not tried
 * on this run. Then the fleet's OTHER connected agent — same hardware, same
 * custody, a subscription the workspace has already paid for. An agent needing
 * reauth is skipped: its credential exists but the vendor will not renew it, so
 * moving an exhausted run onto it trades one dead end for another. So is an
 * agent whose every untried account is over.
 *
 * Exported for the code-review pipeline. A review unit is not a task and
 * cannot use `failoverExhaustedRun`, but the rule for where it may move must
 * be this one. It always passes `fleetOnly`.
 */
export async function nextHop(
  workspaceId: string,
  tried: Set<Hop>,
  opts: { fleetOnly?: boolean; sameAgent?: FleetAgent; model?: string; sessions?: boolean } = {},
): Promise<NextHop | null> {
  const { connectedAgents, reauthAgents } = await fleetAgentStatus(workspaceId).catch(() => ({
    connectedAgents: [] as FleetAgent[],
    reauthAgents: [] as FleetAgent[],
  }));
  // Held back for the WORKSPACE, not just tried on this run: another task may
  // have discovered this agent was spent minutes ago, and moving onto it now
  // would buy one more refusal.
  const held = await heldBackAgents(workspaceId).catch(() => ({}) as Record<string, unknown>);
  const triedAccounts = accountIdsFromHops(tried);
  const settings = await fleetSwitchSettings(workspaceId);
  const connected = settings.agentOrder.filter((agent) => connectedAgents.includes(agent));
  const order =
    opts.sameAgent && connectedAgents.includes(opts.sameAgent)
      ? [opts.sameAgent, ...connected.filter((a) => a !== opts.sameAgent)]
      : connected;
  for (const agent of order) {
    if (agent === 'antigravity' && (!opts.sessions || !(await workspaceHasFeature('antigravity', workspaceId)).enabled)) continue;
    if (tried.has(FLEET_HOP(agent))) continue;
    if (reauthAgents.includes(agent)) continue;
    if (held[agent]) continue;
    const model =
      agent === opts.sameAgent
        ? opts.model
        : await workspaceAgentModel(workspaceId, agent).catch(() => undefined);
    // `undefined` = the accounts could not be read: the agent as a whole, as before.
    const account = await chooseFleetAccount(workspaceId, agent, {
      model,
      avoidAccountIds: triedAccounts,
    }).catch(() => undefined);
    if (account === null) continue;
    return {
      kind: 'fleet',
      agent,
      ...(account ? { accountId: account.id, accountLabel: account.label } : {}),
    };
  }

  // A rate limit stops here. The subscriptions are the free hops; the rest of
  // the chain bills per token, and paying that to avoid a wait that ends on its
  // own is the trade `exhaustedQuota.ts` refuses. With no other agent to move
  // to, the run fails exactly as it did before — and its message already says
  // re-running is safe.
  if (opts.fleetOnly) return null;

  // Then the rest of the chain, fleet excluded — every fleet agent worth
  // trying has been by now, and re-entering the fleet here would dispatch at
  // whichever model the ladder picks, including the one that just ran out.
  const chain = await resolveCloudEnvChain(workspaceId);
  for (const link of chain) {
    if (link.provider === 'selfhosted') continue;
    if (tried.has(link.provider)) continue;
    // Retired: the hop stops at the other fleet agent, even for a workspace
    // that chose PostHog Code as its default.
    if (link.provider === 'posthog_code' && (await posthogCodeRetiredForWorkspace(workspaceId))) continue;
    return { kind: 'provider', providerType: link.provider, envId: link.envId };
  }
  return null;
}

/**
 * Nowhere left to go: settle failed, saying so in terms that name the fix.
 *
 * Deliberately `failed` and not `needs_human`. `needs_human` means the AGENT
 * stopped and handed back a judgement call; this run never started, and
 * reading it as a refusal would put a question in front of the user that no
 * answer of theirs resolves.
 */
async function settleDeadEnd(
  taskId: string,
  workspaceId: string,
  exhausted: FleetAgent,
  detail: string | null,
  tried: Hop[],
): Promise<void> {
  const result: TaskResult = {
    success: false,
    summary: exhaustedDeadEndSummary(exhausted),
    error: detail || `${agentLabel(exhausted)} usage exhausted; no provider left to move to`,
  };
  const now = new Date();
  await getDbClient()
    .update(tasksTable)
    .set({ status: 'failed', result, completedAt: null, updatedAt: now })
    .where(eq(tasksTable.id, taskId));
  emitTaskStatus(workspaceId, taskId, 'failed', result);
  captureWorkspaceEvent(workspaceId, 'task_quota_dead_end', {
    task_id: taskId,
    exhausted_agent: exhausted,
    tried_count: tried.length,
  });
  console.warn(
    `[quotaFailover] task ${taskId.slice(0, 8)}: ${agentLabel(exhausted)} usage exhausted and ` +
      `nowhere to move it (tried ${tried.join(', ')})`,
  );
}
