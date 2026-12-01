import type { FleetAgent } from '@talyn/shared';
import type { ExhaustedQuotaRecord } from './credentials.js';
import {
  clearFleetAccountExhausted,
  listFleetAccounts,
  setFleetAccountExhausted,
} from './accounts.js';
import { verifyAgentQuota } from './quotaProbe.js';
import { debugBus } from '../debugBus.js';

/**
 * Learning, at run time, that a workspace's own subscription has nothing left.
 *
 * The fleet runs on the user's Claude or Codex subscription. Both vendors have a
 * private usage endpoint for a signed-in subscription (`usage.ts`), but a
 * pasted key has none, and a reading can fail or lag. The failure itself is the
 * one signal every account gives: the sandbox boots, the agent's FIRST API call
 * is refused, and the run dies having done nothing. So the failure is a feed
 * too — the same shape as `withdrawnModels.ts` next door, learned by
 * observation.
 *
 * What makes this worth acting on rather than just reporting: the work is still
 * wanted, and the workspace usually has somewhere else to run it. A Claude
 * subscription that is spent says nothing about a connected Codex one, and
 * nothing at all about PostHog Code. Failing the task outright spends the
 * user's attention on a decision the backend can make.
 *
 * # Exhausted is not rate-limited
 *
 * These are two different failures and only one of them is worth moving for.
 * A rate limit clears by waiting — the fleet reports those as `rate_limited`
 * and they are the same subscription's answer a few minutes later. An
 * exhausted quota clears only when a person buys more or a billing period
 * rolls over, and every retry against it burns another sandbox boot.
 *
 * Matching is therefore PINNED to sentences that mean "a human must act", not
 * to anything that merely mentions a limit. A looser rule would move work off
 * a subscription that was about to be fine, which on the last hop means
 * spending metered credits to avoid a twenty-minute wait.
 */

/**
 * Anthropic's own sentences, verbatim.
 *
 * `out of extra usage` is what a spent Claude subscription says (observed on a
 * live run, 2026-09-20, as a 400 `invalid_request_error`). `credit balance is
 * too low` is the Console-key equivalent for a workspace that pasted a key
 * rather than signing in. Both require somebody to go and top up.
 *
 * Deliberately NOT here: `rate_limit_error`, "usage limit reached" and the
 * five-hour window messages. Those resolve themselves.
 */
const ANTHROPIC_EXHAUSTED = [
  /out of extra usage/i,
  /credit balance is too low/i,
] as const;

/**
 * OpenAI's equivalents.
 *
 * `insufficient_quota` and "exceeded your current quota" are the documented
 * API-key strings. The ChatGPT-subscription path that Codex-on-the-fleet
 * actually uses has NOT been observed failing this way yet, so this list is
 * the weaker half of the pair: if a Codex exhaustion arrives worded some other
 * way it will be missed and the task will fail exactly as it does today.
 * That is the right way to be wrong here — a missed failover costs one run, a
 * false one moves work off a working subscription.
 */
const OPENAI_EXHAUSTED = [
  /insufficient_quota/i,
  /exceeded your current quota/i,
] as const;

/**
 * The agent whose subscription a failure says is spent, or null when the
 * failure is about anything else.
 *
 * One-sided on purpose: anything unrecognised is left alone and settles as an
 * ordinary failure.
 */
export function exhaustedAgentFrom(detail: string | null | undefined): FleetAgent | null {
  if (typeof detail !== 'string' || !detail) return null;
  if (antigravityQuotaExhausted(detail)) return 'antigravity';
  if (ANTHROPIC_EXHAUSTED.some((re) => re.test(detail))) return 'claude';
  if (OPENAI_EXHAUSTED.some((re) => re.test(detail))) return 'codex';
  return null;
}

/**
 * Anthropic's and OpenAI's "slow down", as opposed to "top up".
 *
 * These are the sentences the exhaustion lists above deliberately exclude, and
 * they are matched here for a DIFFERENT purpose — see the note below on why a
 * rate limit is worth moving for after all.
 *
 * `rate_limited:` is the fleet's own failure code, which is what a Talyn task
 * actually shows; the rest are the vendors' wording when it reaches us intact.
 * Kept narrow for the same reason as the exhaustion lists: a looser rule moves
 * work off a subscription that was never limited.
 *
 * "hit your … usage limit" is the Codex CLI's wording on a ChatGPT plan, which
 * reaches us as a `harness_no_output` wrapper (observed 2026-10-06: "You have
 * hit your ChatGPT usage limit (prolite plan). Try again in ~7194 min.").
 * Five days is a long wait, but it is still a wait — the plan's weekly window
 * rolls over by itself — so it moves one hop like any other rate limit.
 */
const RATE_LIMITED = [
  /\brate_limited\b/i,
  /\brate_limit_error\b/i,
  /rate limited by the (anthropic|openai) api/i,
  /reached your usage limit/i,
  /usage limit reached/i,
  /\bhit your (?:\w+ )?usage limit/i,
  /exceed your account['’]s rate limit/i,
] as const;

/**
 * Whether a failure is a rate limit, and on which vendor's API.
 *
 * # Why this exists, when "exhausted is not rate-limited" is the rule above
 *
 * That rule is still right about what it was written about. A rate limit clears
 * by waiting, and the comment's own justification for leaving it alone is that
 * moving "on the last hop means spending metered credits to avoid a
 * twenty-minute wait". That argument is about the LAST hop — PostHog Code, which
 * bills per token. It was never true of the FIRST one.
 *
 * Swapping to the workspace's other fleet agent costs nothing: it is a
 * subscription already paid for, sitting connected and idle, and the work
 * continues now instead of in twenty minutes. Tom asked for exactly that
 * (2026-09-28) after a Claude rate limit failed a run with a connected Codex
 * subscription doing nothing.
 *
 * So a rate limit moves ONE hop, to another fleet agent, and never spills to a
 * metered provider. The caller enforces that — see `failoverRateLimitedRun`.
 *
 * Returns the agent that was limited, so the caller knows which one not to
 * retry, or null for anything else.
 */
export function rateLimitedAgentFrom(detail: string | null | undefined): FleetAgent | null {
  if (typeof detail !== 'string' || !detail) return null;
  // An exhausted quota wins: it is the stronger claim and has its own path,
  // and some vendor strings mention both a limit and a balance.
  if (exhaustedAgentFrom(detail)) return null;
  if (!RATE_LIMITED.some((re) => re.test(detail))) return null;
  // Which vendor. The fleet's own `rate_limited:` line names the API, and an
  // OpenAI- or ChatGPT-worded limit is Codex; everything else that reaches here
  // is Claude, which is the agent the overwhelming majority of these come from.
  // Naming the wrong one is not harmless: the failover marks the OTHER agent
  // as tried and re-runs on the one that is limited.
  return /openai|chatgpt/i.test(detail) ? 'codex' : 'claude';
}

/** How the task explains a move made because one vendor was rate limiting. */
export function rateLimitFailoverSummary(from: FleetAgent, to: string): string {
  return (
    `${agentLabel(from)} was rate limiting this account, so this run moved to ${to}. ` +
    `Nothing is wrong with either subscription and your default agent is unchanged — ` +
    `the limit clears on its own.`
  );
}

/**
 * How the task explains itself after a move. Names the vendor that ran out AND
 * where the work went, because the alternative — a run that quietly used a
 * different vendor than the one picked — is the kind of thing nobody can
 * reconstruct a week later.
 */
export function failoverSummary(from: FleetAgent, to: string): string {
  return (
    `${agentLabel(from)} usage was exhausted, so this run moved to ${to}. ` +
    `Your default agent is unchanged — a spent quota is not a preference.`
  );
}

/**
 * How the task explains a move the vendor would NOT confirm.
 *
 * Deliberately not {@link failoverSummary}: that one tells the user their
 * subscription is spent and to go and top it up, which on 2026-09-21 was false
 * for every run for a day — the credential answered a probe at the same minute
 * it was refusing runs. Saying so plainly is the point. The work still moved,
 * because it is still wanted and the other agent can do it, but nobody should
 * be sent to a billing page over it.
 */
export function unconfirmedRefusalSummary(from: FleetAgent, to: string): string {
  return (
    `${agentLabel(from)} refused this run, but the same credential answered a check moments ` +
    `later — so this is not a spent subscription. The run moved to ${to} while that is looked ` +
    `into; your ${agentLabel(from)} usage was not held back.`
  );
}

/** What the task says when there is nowhere left to move it. */
export function exhaustedDeadEndSummary(from: FleetAgent): string {
  return (
    `${agentLabel(from)} usage is exhausted and no other provider is connected to move this ` +
    `run to. Add usage for ${agentLabel(from)}, or connect another agent or provider.`
  );
}

export function agentLabel(agent: FleetAgent): string {
  return agent === 'antigravity' ? 'Antigravity' : agent === 'codex' ? 'Codex' : 'Claude';
}

// ---------------------------------------------------------------------------
// When it comes back, and remembering until then
// ---------------------------------------------------------------------------

/**
 * The instant the vendor said the quota returns, or null when it did not say.
 *
 * NEVER invents one. A guessed reset is worse than no reset: it is stored, it
 * is believed, and it silently keeps work off a subscription that came back
 * hours ago. The caller treats null as "we do not know" and re-probes on the
 * vendor's published cadence instead — see {@link probeAfter}.
 *
 * Three shapes, because the sentence reaches us through the fleet's own error
 * string and may be prose, a JSON field, or an HTTP hint:
 *   - `resetsAt` / `resets_at` as epoch seconds or an ISO instant
 *   - `retry-after: <seconds>` / `try again in <n> seconds`
 *   - an epoch in `unified-reset`, which is the header Anthropic sends
 */
export function resetInstantFrom(
  detail: string | null | undefined,
  now: Date = new Date(),
): string | null {
  if (typeof detail !== 'string' || !detail) return null;

  const iso = /"?resets?_?At"?\s*[:=]\s*"([0-9T:\-+.Z]{10,})"/i.exec(detail)?.[1];
  if (iso) {
    const at = new Date(iso);
    if (!Number.isNaN(at.getTime())) return at.toISOString();
  }

  const epoch =
    /"?(?:resets?_?At|unified[-_]reset)"?\s*[:=]\s*"?(\d{9,13})"?/i.exec(detail)?.[1];
  if (epoch) {
    // Seconds or milliseconds — 13 digits is milliseconds, 10 is seconds.
    const n = Number(epoch);
    const ms = epoch.length > 11 ? n : n * 1000;
    const at = new Date(ms);
    if (!Number.isNaN(at.getTime())) return at.toISOString();
  }

  // Abbreviated units count: Codex says "try again in ~7194 min", and reading
  // that as seconds would name a reset five days too early.
  const after =
    /(?:retry[-\s]?after|try again in)\D{0,12}?(\d{1,7})\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)?\b/i.exec(
      detail,
    );
  if (after) {
    const n = Number(after[1]);
    const unit = (after[2] ?? 'second').toLowerCase();
    const ms = n * (unit.startsWith('h') ? 3_600_000 : unit.startsWith('min') ? 60_000 : 1000);
    if (ms > 0) return new Date(now.getTime() + ms).toISOString();
  }

  return null;
}

/**
 * How long to hold a spent agent back before trying it again.
 *
 * # What this number is for, which is not what it used to be for
 *
 * It exists to collapse a BURST into one discovery. A webhook fan-out, a
 * merge-queue pass or a loop firing several tasks can dispatch many runs in
 * the same few seconds, and without a hold each one boots its own microVM to
 * be told the same thing. That is the whole cost being avoided, and a burst is
 * over in minutes.
 *
 * It is NOT an estimate of when the quota returns. It used to be five hours,
 * on the reasoning that both vendors meter consumer subscriptions on a rolling
 * five-hour window. The word doing the damage there is ROLLING: such a window
 * frees capacity continuously as old usage ages out, so a subscription refused
 * at 08:00 can be perfectly usable at 08:20. Observed on 2026-09-21 — Claude
 * reported "out of extra usage" at 08:00:33, the quota was back well before
 * the 13:00 probe, and a 10:00 loop ran on Codex having never asked Claude.
 *
 * # Why minutes rather than hours
 *
 * The two ways of being wrong are not remotely symmetric, and the old number
 * optimised the cheap one:
 *
 *   - Too short costs ONE extra microVM boot per dispatch. The fleet is our
 *     own hardware, so that is seconds of CPU and no metered spend at all.
 *   - Too long runs the user's work on a vendor they did not choose, silently,
 *     for hours — and on a subscription product the vendor IS the choice.
 *
 * So the hold buys back the burst and nothing more. A still-spent quota simply
 * re-arms it on the next refusal, which is the same one-boot cost again.
 */
const PROBE_AFTER_MS = 5 * 60 * 1000;

/** The hold on an account after a rate limit that named no reset. See {@link probeAfter}. */
export const RATE_LIMIT_HOLD_MS = 5 * 60 * 1000;

/**
 * When a record stops holding its agent back: the EARLIER of our own probe and
 * whatever instant the vendor named.
 *
 * `resetsAt` can now only ever shorten the hold. It used to win outright, but
 * a vendor naming a later instant is describing a FULL window reset, which on
 * a rolling limit is pessimistic for exactly the reason above — capacity comes
 * back before the window formally rolls. We would rather spend a boot finding
 * that out than sit out the difference.
 */
export function probeAfter(record: { at: string; resetsAt?: string; kind?: 'rate_limit' }): number {
  if (record.kind === 'rate_limit') {
    // A rate limit clears by waiting, and the vendor's own reset is the truth
    // when it names one. With none, a fixed short hold: long enough that the
    // next turn does not walk into the same 429, short enough that a wrong
    // guess costs one turn on an account that was back.
    const observedAt = new Date(record.at).getTime();
    const vendorAt = record.resetsAt ? new Date(record.resetsAt).getTime() : NaN;
    if (!Number.isNaN(vendorAt)) return vendorAt;
    return (Number.isNaN(observedAt) ? 0 : observedAt) + RATE_LIMIT_HOLD_MS;
  }
  const observed = new Date(record.at).getTime();
  const ours = Number.isNaN(observed) ? 0 : observed + PROBE_AFTER_MS;
  if (!record.resetsAt) return ours;
  const vendor = new Date(record.resetsAt).getTime();
  return Number.isNaN(vendor) ? ours : Math.min(ours, vendor);
}

/** Whether this record still holds its agent back at `now`. */
export function isHeldBack(
  record: { at: string; resetsAt?: string; kind?: 'rate_limit' } | undefined,
  now: Date = new Date(),
): boolean {
  return record ? now.getTime() < probeAfter(record) : false;
}

/**
 * How the hold reads on a refusal.
 *
 * Names {@link probeAfter}, not `resetsAt`. It used to quote the vendor's
 * instant, which since that stopped deciding the hold would have been a time
 * the agent was NOT waiting for — and a refusal that names the wrong moment is
 * worse than one that names none.
 */
export function heldBackReason(agent: FleetAgent, record: { at: string; resetsAt?: string; kind?: 'rate_limit' }): string {
  const retry = new Date(probeAfter(record)).toISOString();
  return `${agentLabel(agent)} usage is exhausted; retrying it after ${retry}.`;
}

// ---------------------------------------------------------------------------
// The durable record
// ---------------------------------------------------------------------------

function holdRecord(detail: string | null): ExhaustedQuotaRecord {
  const resetsAt = resetInstantFrom(detail);
  return {
    at: new Date().toISOString(),
    ...(resetsAt ? { resetsAt } : {}),
    ...(detail ? { detail: detail.slice(0, 500) } : {}),
  };
}

/**
 * Remember that `agent` is spent for this workspace — once the vendor has
 * CONFIRMED it.
 *
 * Stored on the fleet account rows, not in memory: the in-memory version dies
 * at the next deploy, which for this repo is every push to main, and a loop
 * firing hourly would then re-discover the same exhaustion all day.
 *
 * With `accountId` only that account is held. Without it every account of the
 * agent is held, which is what the agent-wide hold always meant; callers that
 * know which account ran should pass it.
 *
 * # Why the sentence is no longer enough on its own
 *
 * This used to write the hold straight from the words the failed run came back
 * with, and on 2026-09-21 those words were false about the account they named.
 * Anthropic refused every fleet run with "You're out of extra usage. Add more
 * at claude.ai/settings/usage" while the same stored credential answered 200
 * (`unified-status: allowed`) to a one-token request — from a laptop, from the
 * fleet host, and through the fleet harness's own request builder. Something
 * in the sandbox path is turning a good subscription request into a refusal;
 * until that is found, believing the sentence costs a day of somebody's work
 * running on a vendor they did not choose, plus a notification telling them to
 * go and buy usage they already have.
 *
 * So the vendor is ASKED (`verifyAgentQuota`) before the hold is written, and
 * `available` means no hold and no failover. `unknown` — an unreachable
 * vendor, a credential we cannot read, an unrecognised refusal, or any agent
 * the probe cannot speak for — still writes it: being unsure must not be more
 * decisive than being told, in either direction.
 *
 * Returns whether the agent is actually being held back, so the caller can
 * decide whether moving the work is warranted at all.
 *
 * Best-effort by construction — this runs on the failure path of a run that
 * has already died, and throwing here would replace a useful error with a
 * useless one.
 */
export async function noteExhaustedAgent(
  workspaceId: string,
  agent: FleetAgent,
  detail: string | null,
  accountId?: string,
): Promise<boolean> {
  const verdict = agent === 'antigravity' ? 'unknown' : await verifyAgentQuota(workspaceId, agent, accountId).catch(
    () => 'unknown' as const,
  );
  if (verdict === 'available') {
    console.warn(
      `[exhaustedQuota] ${workspaceId}: a run reported ${agentLabel(agent)} usage exhausted, ` +
        'but the vendor served a probe on the same credential — not holding the agent back. ' +
        `Run's words: ${(detail ?? '').slice(0, 200)}`,
    );
    debugBus.recordEvent({
      service: 'fleet',
      action: 'quota_exhaustion_unconfirmed',
      summary:
        `${agentLabel(agent)} reported exhausted by a run, but the vendor answered a probe — ` +
        'no hold written',
      workspaceId,
      ok: false,
    });
    return false;
  }
  try {
    await setFleetAccountExhausted(
      accountId ? { accountId } : { workspaceId, agent },
      holdRecord(detail),
    );
  } catch (err) {
    console.error(`[exhaustedQuota] could not record ${agent} exhaustion:`, err);
  }
  return true;
}

/**
 * Hold ONE account back, without asking the vendor first.
 *
 * For a caller that already has the evidence — a usage reading at 100%, or a
 * confirmation of its own. Best-effort, like {@link noteExhaustedAgent}.
 */
export async function noteExhaustedAccount(accountId: string, detail: string | null): Promise<void> {
  try {
    await setFleetAccountExhausted({ accountId }, holdRecord(detail));
  } catch (err) {
    console.error(`[exhaustedQuota] could not record exhaustion on account ${accountId}:`, err);
  }
}

/**
 * Hold ONE account back after a rate limit, so the next turn starts on another.
 * Stored on the account row, so a deploy does not forget it. Best-effort.
 */
export async function noteRateLimitedAccount(accountId: string, detail: string | null): Promise<void> {
  try {
    await setFleetAccountExhausted({ accountId }, { ...holdRecord(detail), kind: 'rate_limit' });
  } catch (err) {
    console.error(`[exhaustedQuota] could not record a rate limit on account ${accountId}:`, err);
  }
}

/**
 * Forget that one account was spent — it just ran something successfully, or
 * the user reconnected it.
 */
export async function clearExhaustedAccount(accountId: string): Promise<void> {
  try {
    await clearFleetAccountExhausted({ accountId });
  } catch (err) {
    console.error(`[exhaustedQuota] could not clear exhaustion on account ${accountId}:`, err);
  }
}

/**
 * Forget that `agent` was spent — every account of it. Kept for callers that
 * do not know which account ran; one that does should use
 * {@link clearExhaustedAccount}, because one account's success says nothing
 * about the others.
 *
 * The success path matters as much as the failure one. Without it a hold set
 * at 09:00 keeps its agent out until the probe window elapses even though the
 * 09:05 probe proved it was back, which is the failure mode of every cache
 * that only ever learns bad news.
 */
export async function clearExhaustedAgent(
  workspaceId: string,
  agent: FleetAgent,
): Promise<void> {
  try {
    await clearFleetAccountExhausted({ workspaceId, agent });
  } catch (err) {
    console.error(`[exhaustedQuota] could not clear ${agent} exhaustion:`, err);
  }
}

/**
 * Which of this workspace's accounts are currently held back, by account id.
 *
 * A record whose probe window has elapsed is NOT returned — the next dispatch
 * should try that account again. The stale record is left on disk rather than
 * cleaned up here: this is read on the dispatch path, and a read that writes
 * turns every dispatch into a write.
 */
export async function heldBackAccounts(
  workspaceId: string,
  now: Date = new Date(),
): Promise<Record<string, ExhaustedQuotaRecord>> {
  const accounts = await listFleetAccounts(workspaceId).catch(() => []);
  const out: Record<string, ExhaustedQuotaRecord> = {};
  for (const account of accounts) {
    if (account.quotaExhausted && isHeldBack(account.quotaExhausted, now)) {
      out[account.id] = account.quotaExhausted;
    }
  }
  return out;
}

/**
 * Which of this workspace's fleet AGENTS are held back: those whose every
 * account is. The record returned is the one that lapses FIRST, because that is
 * when the agent can run again.
 */
export async function heldBackAgents(
  workspaceId: string,
  now: Date = new Date(),
): Promise<Partial<Record<FleetAgent, ExhaustedQuotaRecord>>> {
  const accounts = await listFleetAccounts(workspaceId).catch(() => []);
  const out: Partial<Record<FleetAgent, ExhaustedQuotaRecord>> = {};
  for (const agent of ['claude', 'codex', 'antigravity'] as FleetAgent[]) {
    const own = accounts.filter((a) => a.agent === agent);
    if (own.length === 0) continue;
    const records = own.map((a) =>
      a.quotaExhausted && isHeldBack(a.quotaExhausted, now) ? a.quotaExhausted : null,
    );
    if (records.some((r) => r === null)) continue;
    out[agent] = (records as ExhaustedQuotaRecord[]).reduce((soonest, r) =>
      probeAfter(r) < probeAfter(soonest) ? r : soonest,
    );
  }
  return out;
}


// Confirm these patterns against a live CLI refusal before release.
export function antigravityQuotaExhausted(detail: string): boolean {
  return /\b(?:antigravity|gemini)\b[^\n]{0,100}\b(?:quota exhausted|daily quota exceeded|weekly limit reached)\b/i.test(detail);
}
