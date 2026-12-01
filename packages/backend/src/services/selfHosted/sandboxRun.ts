import { ANTIGRAVITY_SESSIONS_ONLY } from '@talyn/shared';
import { requireAntigravity } from './antigravityAccess.js';
import { and, eq } from 'drizzle-orm';
import {
  fleetProviderForModel,
  resolveFleetModel,
  topFleetModelForModel,
  fleetAgentForModel,
  SANDBOX_SIZES,
  type FleetAgent,
  type SandboxSize,
} from '@talyn/shared';
import { workspaceAgentModel, workspaceFleetModel } from './fleetModel.js';
import { reconcileDefaultBranch } from '../repoDefaultBranch.js';
import { getDbClient } from '../../db/client.js';
import { repositories as repositoriesTable } from '../../db/schema.js';
import { githubService } from '../github.js';
import {
  FleetCapacityError,
  FleetClient,
  FleetDispatchUncertainError,
  isIdleTtlCeilingRefusal,
  TALYN_SANDBOX_IDLE_TTL_SEC,
  type CreateSandboxInput,
  type CreateSandboxTaskInput,
  type FleetMcpServerInline,
  type FleetSandbox,
} from './client.js';
import { workspaceMayUseMcpServers } from '../mcpServersAccess.js';
import { NoFreeSandboxError, waitForFleetCapacity } from './capacityWait.js';
import { mcpServersForDispatch, type McpServerWithSecret } from '../mcpServers/store.js';
import {
  getSelfHostedCredentials,
  resolveFleetTarget,
  type SelfHostedCredentialOptions,
  type SelfHostedCredentials,
} from './credentials.js';
import { heldBackAgents, heldBackReason } from './exhaustedQuota.js';
import {
  credentialOptionsFor,
  selectFleetAccount,
  type FleetAccountSelection,
} from './accountSelection.js';
import { isWithdrawnModel, replacementFor } from './withdrawnModels.js';
import { isSizeRefusal } from '../workbenches/sandboxSize.js';
import { sandboxPolicyForWorkspace } from './privateRoutes.js';

/**
 * Booting one fleet microVM, for callers that are not a `tasks` row.
 *
 * # Why this exists
 *
 * `dispatchTaskToFleet` grew into the only place that knows how to start a
 * fleet run, and almost none of what it knows is about tasks. It resolves the
 * workspace's credential and refuses rather than sending a blank one; it walks a
 * four-rung model ladder and repairs a model the vendor has withdrawn; it swaps
 * agents when one subscription is spent and reports capacity when neither can
 * run; it suppresses the other vendor's credential at every door the fleet
 * offers; it re-sends the same id when the control plane loses an answer. Every
 * one of those is a paid-for lesson, and a second copy would silently lose
 * exactly one of them.
 *
 * The code-review pipeline needs to boot sandboxes and cannot be a task: three
 * separate guards (`activePrTaskId`, `findReusableTask`, `withTaskLimitGate`)
 * make several concurrent runs on one pull request impossible by design, which
 * is right for tasks and fatal for a review that fans out across lenses. So the
 * vendor knowledge moves here, behind an explicit spec, and the task path
 * becomes a thin adapter over it.
 *
 * # What stayed behind
 *
 * Everything that is about a task row: the `cloudTask.remoteTaskId` idempotence
 * guard, the run-id derivation, the metadata patch, the status write and the
 * websocket emissions. This function touches no table but `repositories`, and it
 * reads that one to answer "what is this repo called and what is its default
 * branch".
 */

export interface SandboxRunSpec {
  /**
   * The sandbox id, chosen by the caller and idempotent at the fleet: a repeated
   * id returns the existing sandbox rather than booting a second microVM. It
   * must therefore be unique per run the caller actually wants, and derived
   * rather than random — a random id cannot be re-sent after an uncertain
   * dispatch, which is the one recovery that is always safe.
   */
  runId: string;
  workspaceId: string;
  repositoryId: string;
  /** The fleet's own task-type vocabulary, passed through untouched. */
  taskType: string;
  prompt: string;
  systemPrompt: string;
  /**
   * An explicit model pin. Wins over everything, and is never rewritten on the
   * caller's behalf except when the vendor has withdrawn it: if the pin names a
   * vendor this workspace has not connected, that is a refusal naming the
   * vendor, not a silent swap onto a model nobody picked.
   */
  model?: string;
  /**
   * 'top' swaps the resolved model for the strongest of the SAME vendor.
   *
   * This is what review depth means in practice. Kept as a tier rather than a
   * model id so the caller does not have to know which vendor the workspace
   * connected — that is decided by the ladder below, after this struct is built.
   */
  modelTier?: 'default' | 'top';
  /**
   * A lower-priority suggestion, tried after the workspace's own setting and
   * before the credential-aware default. This is the rung the task path fills
   * from its environment row; a caller with no such notion omits it.
   */
  modelFallback?: string;
  /**
   * Fleet agents the caller knows are limited right now, although no workspace
   * hold says so. A rate limit writes no hold, so a review whose first unit
   * was just refused has no other way to keep its remaining units off that
   * agent.
   *
   * Treated as a hold with one difference. With no other usable agent a HELD
   * agent is refused as capacity, and an AVOIDED one is dispatched anyway: the
   * caller's knowledge is minutes old and the limit may have cleared.
   */
  avoidAgents?: FleetAgent[];
  /**
   * Fleet ACCOUNTS already tried on this run (a failover hop, a review unit's
   * limited account). Never chosen while another account of the agent is free.
   */
  avoidAccountIds?: string[];
  /**
   * A ref to check out instead of the repository's default branch — how a review
   * run reads the pull request rather than trunk.
   *
   * Unset by every task dispatch, deliberately. A golden image's identity is
   * `(repo, baseBranch)`, so asking for a different ref may change which layer
   * the host selects; the task path already tells its agent to check the branch
   * out itself and must not have that behaviour changed underneath it.
   */
  targetRef?: string;
  /**
   * Whether the box may reach the routed internet. Absent and `false` both mean
   * the fleet's default — no routed network, everything through the credential
   * proxy — which is what all but explicitly internet-enabled work sends.
   */
  internetAccess?: boolean;
  /**
   * Which of the workspace's MCP servers to attach. Tri-state and none of the
   * three may be collapsed: `null` or omitted means every enabled server, `[]`
   * means none, and a list means exactly those.
   */
  mcpServerIds?: string[] | null;
  /**
   * Caps the fleet enforces host-side. Talyn sent none of these for its whole
   * history, so an omitted field is the historical behaviour and adding one is
   * always a tightening. Only send a number you can justify: a cap guessed too
   * low truncates good work and saves nothing on the bad.
   */
  budget?: { maxTurns?: number; maxBudgetUsd?: number; timeoutSec?: number };
  /**
   * The box's size, sent as `memMib`/`milliVcpu` so the meter knows its
   * weight. Absent means `standard`. A size above standard that the tenant
   * cannot hold falls back to standard once, as a session's box does.
   */
  size?: SandboxSize;
  /**
   * Absent or true: the host retires the box when its initial task ends. A fix
   * run that may park while CI runs (`ci-park`) sends false, so the box goes
   * idle instead and Talyn can suspend it and give it the next prompt.
   */
  ephemeral?: boolean;
  /**
   * Wait for room at the fleet instead of a capacity refusal, up to 30
   * minutes, as a session's box does. Absent: a full fleet is `capacity: true`
   * at once, and the caller may try another provider.
   */
  capacityWait?: SandboxRunCapacityWait;
}

export interface SandboxRunHandle {
  /** The fleet's own record of the box, as returned by the create. */
  sandbox: FleetSandbox;
  /** Which LLM API this run is spending, which decides its egress route table. */
  provider: 'anthropic' | 'openai' | 'google';
  /** The model actually dispatched, after the ladder, the catalogue and any swap. */
  model: string;
  endpoint: string;
  /**
   * Which box took it, when anybody knows. An authorization input rather than a
   * label: after that host's fleetd restarts it asks us for this run's
   * credentials back, and the answer is only given to the host the run was
   * dispatched to.
   */
  host?: string;
  repoSlug: string;
  baseBranch: string;
  /**
   * Set when a held-back subscription moved this run onto the other agent, so
   * the caller can record the explanation wherever it keeps run history.
   */
  quotaSwap: { from: FleetAgent; to: FleetAgent } | null;
  /**
   * The fleet account (`fleet_accounts.id`) whose credential the run got.
   * Recorded so a re-credential, a host pull and a hot-swap all serve the same
   * account. Absent only when no account id could be resolved.
   */
  accountId?: string;
  /** The size the box was created at, after any fallback. The meter's weight. */
  size: SandboxSize;
}

export type SandboxRunResult =
  | { ok: true; handle: SandboxRunHandle }
  | {
      ok: false;
      error: string;
      /** Nothing is wrong with the work: try elsewhere. Never set after a `capacityWait` ran out. */
      capacity?: boolean;
      /** `capacityWait` only: no runner became free inside the bound. */
      noRoom?: boolean;
      /** `capacityWait` only: the caller's `owned` said no. The queued box is gone, or a new owner waits on it. */
      superseded?: boolean;
    };

/** The words for a run that waited the whole bound for room. */
export const NO_FREE_RUNNER_MESSAGE = 'No runner became free in 30 minutes.';

/**
 * How a run waits for room at the fleet, as a session's box does. The caller
 * owns the record of the wait; this only creates and polls.
 */
export interface SandboxRunCapacityWait {
  /** Who waits, for logs and the warm-pool yield. */
  label: string;
  /** When an earlier run of this wait started (ms epoch). A resumed wait keeps one bound. */
  startedAt?: number | null;
  /** The first wait: the fleet has no room now. Throw {@link SandboxRunSupersededError} when the run moved on. */
  onWait(why: string, sandboxId: string): Promise<void>;
  /** Read after each pause. False ends the wait. The caller can renew a heartbeat here. */
  owned(sandboxId: string): Promise<boolean>;
  /** Nothing runs on `fromId`: the next id, recorded by the caller. Null when the run moved on. */
  nextId(fromId: string): Promise<string | null>;
}

/** A waiting run that is no longer its caller's. */
export class SandboxRunSupersededError extends Error {
  constructor(message = 'the run moved on while it waited for room') {
    super(message);
    this.name = 'SandboxRunSupersededError';
  }
}

/**
 * The create of a run that waits for room: `queueWhenFull`, 503 and 429 tried
 * again on the same id, a queued box polled until it leaves the queue, and a
 * new id when a fleetd restart lost the queued box. A box that left the queue
 * goes back to the caller in any state: an ephemeral run can finish before the
 * next poll, and the caller's own poller reads how it ended. Null: the run
 * moved on.
 */
async function createWaitingForRoom(
  client: FleetClient,
  body: CreateSandboxInput,
  wait: SandboxRunCapacityWait,
): Promise<{ sandbox: FleetSandbox; host?: string } | null> {
  let currentId = body.id;
  const result = await waitForFleetCapacity<{ sandbox: FleetSandbox; host?: string }>({
    label: wait.label,
    sandboxId: body.id,
    startedAt: wait.startedAt,
    create: (id) => createSandboxRetryingUncertain(client, { ...body, id, queueWhenFull: true }),
    queueOf: (answer) => ({ client, record: answer.sandbox }),
    withRecord: (answer, sandbox) => ({ ...answer, sandbox }),
    booted: (record) => record.status !== 'starting',
    control: {
      draining: () => false,
      lost: () => false,
      owned: () => wait.owned(currentId),
      superseded: () => new SandboxRunSupersededError(),
      isSuperseded: (err) => err instanceof SandboxRunSupersededError,
    },
    onWait: (why) => wait.onWait(why, currentId),
    nextId: async (fromId, _cause, detail) => {
      const next = await wait.nextId(fromId);
      if (!next) throw new SandboxRunSupersededError();
      console.warn(`[fleet] ${wait.label}: ${detail}; creating ${next}`);
      currentId = next;
      return next;
    },
  });
  if (!result) return null;
  // No boot retries are asked for, so the wait answers only `created`.
  return result.kind === 'created' ? result.answer : null;
}

/**
 * How many times a dispatch that got 504 `dispatch_uncertain` is re-sent.
 *
 * The control plane lost the host's answer; the sandbox MAY exist. The only
 * safe move is the SAME id again — the create is idempotent on it — and never
 * another provider, which could run the work twice. Bounded so a gateway that
 * is genuinely down does not hold the caller's tick hostage.
 */
const DISPATCH_UNCERTAIN_RETRIES = 2;
const DISPATCH_UNCERTAIN_DELAY_MS = 2_000;

/**
 * Why a dispatch was refused for want of a credential, said so the reader knows
 * which of the two things to do about it.
 *
 * Two fixes are always available and the message names both, because the
 * cheaper one is usually the one the user wants: connect the vendor this model
 * needs, or run the work on the vendor already connected. A bare "no credential"
 * sends people to the settings screen when switching models would have done.
 */
function missingCredentialError(
  provider: 'anthropic' | 'openai' | 'google',
  model: string,
  creds: { claudeToken?: string; openaiKey?: string },
): string {
  if (provider === 'google') return 'Connect Google Antigravity or a Gemini API key in Settings to run this session.';
  const needed = provider === 'openai' ? 'Codex (ChatGPT) subscription' : 'Claude subscription';
  const other = provider === 'openai' ? 'Claude' : 'Codex';
  const otherConnected = provider === 'openai' ? Boolean(creds.claudeToken) : Boolean(creds.openaiKey);
  return (
    `Talyn Fleet needs your ${needed} to run ${model}, and this workspace has not connected one. ` +
    (otherConnected
      ? `Connect it in Settings → Talyn Fleet, or run this task on ${other} instead.`
      : 'Connect it in Settings → Talyn Fleet.')
  );
}

export type SandboxCredentialsResult =
  | { ok: true; creds: SelfHostedCredentials; githubToken: string }
  | { ok: false; error: string };

/**
 * The workspace's agent credentials and a fresh GitHub token, or the refusal
 * that names what to connect.
 *
 * The GitHub token is fetched fresh each time so a re-connected or rotated
 * one is current. It goes backend -> fleetd only; the fleet's credential proxy
 * injects it host-side and it never enters the microVM (fleet spec §8).
 */
export async function resolveSandboxCredentials(
  workspaceId: string,
  accounts?: SelfHostedCredentialOptions,
): Promise<SandboxCredentialsResult> {
  const creds = await getSelfHostedCredentials(workspaceId, accounts);
  if (!creds) {
    return {
      ok: false,
      error:
        'Talyn Fleet is not configured for this workspace — add your Claude OAuth token in workspace settings.',
    };
  }
  const githubToken = await githubService.getVerifiedAccessToken(workspaceId);
  if (!githubToken) {
    return {
      ok: false,
      error: 'Connect GitHub for this workspace — the fleet uses it to clone the repo and open the PR.',
    };
  }
  return { ok: true, creds, githubToken };
}

export interface SandboxCreateBodySpec {
  /** The caller-chosen, idempotent sandbox id. */
  id: string;
  workspaceId: string;
  /** Which LLM API the box is wired to. Decides its egress route table. */
  provider: 'anthropic' | 'openai' | 'google';
  /** Named in the refusal when the vendor's credential is missing. */
  model: string;
  creds: SelfHostedCredentials;
  githubToken: string;
  internetAccess?: boolean;
  /** Tri-state, never collapsed: null = every enabled server, [] = none, a list = exactly those. */
  mcpServerIds: string[] | null;
  /** Repository access scope for workspace MCP servers. Null means no repository. */
  repositoryId?: string | null;
  /**
   * Servers Talyn adds itself, outside the workspace's set and its flag: a
   * session box's `talyn` server. A workspace server with the same name is
   * left out, so a name means one server.
   */
  extraMcpServers?: FleetMcpServerInline[];
  /** Task dispatch: true. A workbench's long-lived box: omitted. */
  ephemeral?: boolean;
  /** Task dispatch: the initial work order. A bare workbench box: omitted. */
  task?: CreateSandboxTaskInput;
  /**
   * A bare box only: the `owner/name` its GitHub token is scoped to. Ignored
   * when `task` is set, because the task's own repo is the scope there.
   */
  repo?: string;
  /**
   * A bare box with `repo` only: the repository's DEFAULT branch, which picks
   * the golden the fleet boots from (goldens are keyed on `(repo, default
   * branch)`, never on a session's own base). Ignored when `task` is set,
   * because `task.repo.baseBranch` already says it.
   */
  baseBranch?: string;
  /** Who the box's commits are by. Omitted leaves the guest's baked default. */
  gitAuthor?: { name: string; email: string };
}

/**
 * The create body for one fleet sandbox — the ONE place the credential rules
 * live, for task dispatch and for workbenches alike.
 *
 * Refuses rather than sending a body without the key its vendor needs, and
 * always suppresses the other vendor. See the comments inline: each rule is a
 * paid-for lesson, and a second copy of this would silently lose one of them.
 */
export async function buildSandboxCreateBody(
  spec: SandboxCreateBodySpec,
): Promise<{ ok: true; body: CreateSandboxInput } | { ok: false; error: string }> {
  const { provider, creds } = spec;

  // THE KEY FOR THIS DISPATCH'S VENDOR, OR NOTHING HAPPENS.
  //
  // This used to send `creds.openaiKey ?? ''`, and the empty string is the
  // whole problem. The sandbox gateway fills an ABSENT OR BLANK credential
  // from its own tenant's sealed custody — so a workspace with no Codex
  // credential would not fail, it would quietly run on whatever key the
  // Talyn tenant holds, billing one account's subscription for another's
  // work. (Custody is only ever populated for GitHub-born tenants and ours is
  // operator-minted, so there is nothing behind that door today. The fix is
  // not about today: it is one settings change away from being live, and the
  // failure is silent when it arrives.)
  //
  // Refusing is also the more useful answer. "Connect Codex" is something the
  // user can act on; a run that silently spends somebody else's subscription
  // is something nobody finds out about.
  if (provider === 'google') {
    if (spec.task) return { ok: false, error: ANTIGRAVITY_SESSIONS_ONLY };
    await requireAntigravity(spec.workspaceId);
  }
  const agentKey = provider === 'google' ? creds.googleKey : provider === 'openai' ? creds.openaiKey : creds.claudeToken;
  if (!agentKey && !(provider === 'google' && creds.googleState)) {
    return { ok: false, error: missingCredentialError(provider, spec.model, creds) };
  }

  // Resolved before the body is built, so a workspace whose credentials will
  // not open costs a log line here instead of an exception halfway through.
  const extra = spec.extraMcpServers ?? [];
  const mcpServers = [
    ...(await mcpServersFor(spec.workspaceId, spec.mcpServerIds, spec.repositoryId ?? null)).filter(
      (s) => !extra.some((e) => e.name === s.name)
    ),
    ...extra,
  ];

  const policy = await sandboxPolicyForWorkspace(spec.workspaceId, {
    credentials: provider === 'google' ? { anthropic: 'none', openai: 'none' }
      : provider === 'openai' ? { anthropic: 'none', google: 'none' } : { openai: 'none', google: 'none' },
    // Private routes are additive. Public internet keeps the existing mode.
    ...(spec.internetAccess === true ? { egress: { mode: 'open' as const } } : {}),
  });

  const body: CreateSandboxInput = {
    id: spec.id,
    workspaceId: spec.workspaceId,
    ...(spec.ephemeral !== undefined ? { ephemeral: spec.ephemeral } : {}),
    // A task carries its provider on itself; a bare box has nowhere else to
    // say it. Never both: the fleet refuses a disagreement, and one source is
    // what keeps that from being possible.
    ...(spec.task ? { task: spec.task } : { provider }),
    // The same rule for the repository scope. A bare box names it at the top
    // level; a task's repo already is the scope, and a second copy could only
    // disagree with it.
    ...(!spec.task && spec.repo ? { repo: spec.repo } : {}),
    ...(!spec.task && spec.repo && spec.baseBranch ? { baseBranch: spec.baseBranch } : {}),
    githubToken: spec.githubToken,
    // The credential for this dispatch's vendor, and only that one.
    ...(provider === 'google' ? { googleState: creds.googleState, googleKey: creds.googleKey }
      : provider === 'openai' ? { openaiKey: agentKey } : { anthropicKey: agentKey }),
    // SUPPRESS THE OTHER VENDOR, which is what makes the custody door
    // structurally shut rather than shut by our remembering to fill a field.
    //
    // The fleet applies `policy.credentials` at EVERY door a credential can
    // enter a run's proxy — the create body, the /credentials push, the
    // refresh hook, and the adoption re-pull (`internal/fleet/policy.go`
    // `filterCredentials`) — so a suppressed vendor cannot be filled from
    // custody on any of them, including the one that runs when nobody is
    // looking (a fleetd restart).
    //
    // ONE vendor, never both, and never `github`: suppressing everything
    // nulls the refresh hook outright (`allCredentialsSuppressed`), which
    // would strip the key we just sent.
    policy,
    // The workspace's MCP servers, with their credentials, defined on the
    // spot. Omitted entirely when there are none, so a workspace that has
    // connected nothing sends the body it always sent.
    ...(mcpServers.length > 0 ? { mcpServers } : {}),
    ...(spec.gitAuthor
      ? { gitAuthorName: spec.gitAuthor.name, gitAuthorEmail: spec.gitAuthor.email }
      : {}),
    // Every Talyn box, task and session alike: awake time is billed.
    idleTtlSec: TALYN_SANDBOX_IDLE_TTL_SEC,
  };
  return { ok: true, body };
}

export function withGithubReadAllRepos(body: CreateSandboxInput): CreateSandboxInput {
  if (body.policy?.credentials?.github === 'none') return body;
  return {
    ...body,
    policy: {
      ...body.policy,
      github: { ...body.policy?.github, readAllRepos: true },
    },
  };
}

/**
 * Boot one ephemeral fleet sandbox and hand back what it is.
 *
 * Every refusal is a returned value, never a throw, and `capacity: true` marks
 * the ones that mean "nothing is wrong with this work, try elsewhere" — a busy
 * or unreachable fleet, and a spent subscription with no other agent to use.
 * That discriminator is what lets a caller fall through to another provider
 * without a microVM ever being booted.
 */
export async function dispatchSandboxRun(spec: SandboxRunSpec): Promise<SandboxRunResult> {
  if (fleetProviderForModel(spec.model) === 'google') return { ok: false, error: ANTIGRAVITY_SESSIONS_ONLY };
  const resolved = await resolveSandboxCredentials(spec.workspaceId);
  if (!resolved.ok) return resolved;
  const { creds, githubToken } = resolved;

  const repo = await resolveRepository(spec.repositoryId, spec.workspaceId);
  if (!repo) {
    return { ok: false, error: 'Could not resolve a GitHub owner/repo for this task’s repository.' };
  }

  try {
    // The TARGET, not just a client: the run's record says which box took it,
    // and "which box" is the registry's answer rather than a string the
    // workspace stored. Reading it off the resolved target is the only way that
    // stays true — a remembered endpoint would name the host that was picked
    // the day the credential was saved.
    const target = await resolveFleetTarget(spec.workspaceId);
    if (!target) return { ok: false, error: 'Talyn Fleet is not configured for this workspace.' };
    const client = new FleetClient(target.endpoint, target.token);

    // The caller's pin, then the workspace's Settings → Talyn Fleet choice, then
    // the caller's fallback, then the default. Explicit rather than letting the
    // SDK decide: an unset model was served by Opus 5 on every turn, which is
    // how fleet runs came to cost ~$15.85 each.
    // The last rung is CREDENTIAL-AWARE. A Codex-only workspace that has never
    // picked a model would otherwise land on Sonnet and be refused below for a
    // Claude key it was never asked for — a dead end reached by doing nothing
    // wrong. An EXPLICIT choice is never rewritten this way.
    // resolveFleetModel wraps the whole ladder, not one rung: a retired Codex id
    // can be pinned at any of them, and all produced the same dead run. OpenAI
    // withdraws models from the ChatGPT sign-in path on its own schedule, so a
    // pin that worked when it was made stops working without anything here
    // changing.
    const resolvedModel = resolveFleetModel(
      spec.model ??
        (await workspaceFleetModel(spec.workspaceId)) ??
        spec.modelFallback ??
        (await workspaceAgentModel(spec.workspaceId, creds.claudeToken ? 'claude' : 'codex')),
    );

    // "Deeper" means a STRONGER MODEL, because there is nothing else it can mean:
    // the create body has no reasoning-effort field and the catalogue has no
    // effort variants. Applied AFTER the ladder rather than by pinning a model at
    // the call site, so the credential-aware rung above still decides the VENDOR
    // — escalating before it would send a Codex-only workspace at a Claude model
    // and get it refused for a key it was never asked for.
    if (fleetProviderForModel(resolvedModel) === 'google') return { ok: false, error: ANTIGRAVITY_SESSIONS_ONLY };
    const tiered =
      spec.modelTier === 'top' ? topFleetModelForModel(resolvedModel) : resolvedModel;

    // A model the vendor has been OBSERVED to withdraw (withdrawnModels.ts).
    // The settings migration on the failure path covers the workspace's stored
    // choice; this covers the places a caller can pin one that the migration
    // cannot reach.
    const catalogued = isWithdrawnModel(tiered) ? replacementFor(tiered) : tiered;

    // An agent whose subscription a vendor has already told us is spent
    // (exhaustedQuota.ts). Without this check every run re-discovers the same
    // exhaustion the expensive way: boot a microVM, make one API call, be
    // refused, fail over. The hold is DURABLE, so it survives the deploy that
    // an in-memory one would not.
    //
    // Two outcomes, and the second is why this sits at dispatch rather than in
    // the failure path. If the OTHER fleet agent is connected and not itself
    // held, swap onto it — the model is what carries the vendor, so a swap is a
    // model change. If it is not, refuse as CAPACITY, which is how a caller is
    // told "nothing is wrong with this work, try the next provider" without a
    // sandbox ever being booted.
    const held: Awaited<ReturnType<typeof heldBackAgents>> = await heldBackAgents(
      spec.workspaceId,
    ).catch(() => ({}));
    const wanted = fleetAgentForModel(catalogued);
    let quotaSwap: { from: FleetAgent; to: FleetAgent } | null = null;
    let model = catalogued;
    const avoided = new Set<FleetAgent>(spec.avoidAgents ?? []);
    const avoidAccountIds = spec.avoidAccountIds ?? [];

    // WHICH ACCOUNT of the agent, by usage: the first one in priority order that
    // is not over the workspace's threshold. When every account is over only by
    // usage (none held, none needing a reconnect), the agent is treated like an
    // avoided one: the other agent takes the run when it can, and otherwise the
    // run goes ahead on the least-bad account rather than to a metered provider.
    const select = (agent: FleetAgent, forModel: string): Promise<FleetAccountSelection | null> =>
      selectFleetAccount(spec.workspaceId, agent, { model: forModel, avoidAccountIds }).catch(
        (err) => {
          console.warn(
            `[fleet] run ${spec.runId}: choosing a ${agent} account failed, using the first one:`,
            err instanceof Error ? err.message : err,
          );
          return null;
        },
      );
    let selection = held[wanted] ? null : await select(wanted, catalogued);
    const allOverByUsage = Boolean(selection && !selection.account && selection.fallback);

    if (held[wanted] || avoided.has(wanted) || allOverByUsage) {
      const other: FleetAgent = wanted === 'claude' ? 'codex' : 'claude';
      // The RESOLVED credential, not merely "is one configured". `creds` has
      // already refreshed what it could, so this asks the question that
      // matters — can we actually run on the other agent right now — and a
      // token whose refresh failed falls through to the capacity refusal
      // instead of being swapped onto and then refused for a missing key,
      // which is a hard failure a chain does not route around.
      const otherToken = other === 'codex' ? creds.openaiKey : creds.claudeToken;
      let otherUsable = !held[other] && !avoided.has(other) && Boolean(otherToken);
      // The workspace's OWN choice for that agent, not the shipped default.
      // A swap is a vendor change, not a licence to ignore the setting: this
      // sent `defaultFleetModelForAgent` and so ran gpt-5.6-terra on a
      // workspace whose Codex model was gpt-5.6-sol, every task, all day
      // (observed 2026-09-21). `workspaceAgentModel` still ends at the shipped
      // default, so a workspace that has chosen nothing is unaffected.
      //
      // The tier is applied again, because the swap replaced the model the
      // tier was applied to. Without it a judging unit that moved would run
      // below the tier its kind asks for.
      let swappedModel: string | null = null;
      let otherSelection: FleetAccountSelection | null = null;
      if (otherUsable) {
        const swapped = await workspaceAgentModel(spec.workspaceId, other);
        swappedModel = spec.modelTier === 'top' ? topFleetModelForModel(swapped) : swapped;
        otherSelection = await select(other, swappedModel);
        // The other agent is over too: no better off there, so stay.
        if (otherSelection && !otherSelection.account) otherUsable = false;
      }
      if (!otherUsable && held[wanted]) {
        return { ok: false, capacity: true, error: heldBackReason(wanted, held[wanted]!) };
      }
      if (otherUsable && swappedModel) {
        model = swappedModel;
        selection = otherSelection;
        quotaSwap = { from: wanted, to: other };
        console.warn(
          `[fleet] run ${spec.runId}: ${wanted} usage is held back, limited or over the ` +
            `threshold, so it dispatches at ${other}`,
        );
      }
    }

    // The model decides the provider, and the provider decides what the microVM
    // can reach: the host builds the sandbox's egress route table from it, so a
    // dispatch at an OpenAI model has no route to Anthropic's API at all.
    // Sent explicitly rather than left to the host's default — the route table
    // should be the one this dispatch chose.
    const provider = fleetProviderForModel(model);
    const runAgent = fleetAgentForModel(model);

    // The chosen account's token, falling through only to that agent's other
    // accounts that are not over. No selection (it failed, or the agent is held
    // with nowhere to go) keeps the first-usable credential resolved above.
    let runCreds: SelfHostedCredentials = creds;
    const account = selection ? (selection.account ?? selection.fallback) : null;
    if (selection && account) {
      const chosen = await getSelfHostedCredentials(
        spec.workspaceId,
        credentialOptionsFor(runAgent, account.id, {
          threshold: selection.threshold,
          model,
          avoidAccountIds,
        }),
      );
      if (chosen) runCreds = chosen;
    }
    const accountId = runAgent === 'claude' ? runCreds.claudeAccountId : runCreds.codexAccountId;

    const built = await buildSandboxCreateBody({
      id: spec.runId,
      workspaceId: spec.workspaceId,
      provider,
      model,
      creds: runCreds,
      githubToken,
      internetAccess: spec.internetAccess,
      mcpServerIds: spec.mcpServerIds ?? null,
      repositoryId: spec.repositoryId,
      // Ephemeral is what a run was: the host stops and retires the sandbox
      // the moment its initial task reaches a terminal state.
      ephemeral: spec.ephemeral ?? true,
      task: {
        taskType: spec.taskType,
        prompt: spec.prompt,
        systemPrompt: spec.systemPrompt,
        model,
        provider,
        repo: {
          slug: repo.slug,
          baseBranch: repo.defaultBranch,
          ...(spec.targetRef ? { targetRef: spec.targetRef } : {}),
        },
        ...(spec.budget?.maxTurns !== undefined ? { maxTurns: spec.budget.maxTurns } : {}),
        ...(spec.budget?.maxBudgetUsd !== undefined
          ? { maxBudgetUsd: spec.budget.maxBudgetUsd }
          : {}),
        ...(spec.budget?.timeoutSec !== undefined ? { timeoutSec: spec.budget.timeoutSec } : {}),
      },
    });
    if (!built.ok) return { ok: false, error: built.error };

    const wantedSize = spec.size ?? 'standard';
    const sized = (size: SandboxSize): CreateSandboxInput => ({
      ...built.body,
      memMib: SANDBOX_SIZES[size].memMib,
      milliVcpu: SANDBOX_SIZES[size].milliVcpu,
    });
    let size = wantedSize;
    // One create, or (with `capacityWait`) a create that waits for room.
    const createAt = async (atSize: SandboxSize): Promise<{ sandbox: FleetSandbox; host?: string } | null> =>
      spec.capacityWait
        ? createWaitingForRoom(client, sized(atSize), spec.capacityWait)
        : createSandboxRetryingUncertain(client, sized(atSize));
    let created: { sandbox: FleetSandbox; host?: string } | null;
    try {
      created = await createAt(wantedSize);
    } catch (err) {
      if (!isSizeRefusal(err) || SANDBOX_SIZES[wantedSize].memMib <= SANDBOX_SIZES.standard.memMib) throw err;
      console.warn(`[fleet] run ${spec.runId}: the tenant refused ${wantedSize}, using standard: ${err.message}`);
      size = 'standard';
      created = await createAt(size);
    }
    if (!created) return { ok: false, error: 'This run moved on while it waited for room.', superseded: true };
    const { sandbox, host } = created;

    // WHICH BOX IS RUNNING THIS, from whichever party actually knows.
    //
    // Dialling a host directly, the registry chose it and `target.host` says so.
    // Through the gateway the registry chose nothing — the gateway placed it —
    // so the name arrives on the create's response and `host` carries it.
    const fleetHost = target.host ?? host;
    if (!fleetHost) {
      // Not fatal — the run is dispatched and will do its work. Said out loud
      // because the consequence surfaces much later and somewhere else: the
      // credential pull after a fleetd restart, refused, with nothing at the
      // refusal naming this moment.
      console.warn(
        `[fleet] dispatch of ${spec.runId} recorded no host (endpoint ${target.endpoint}); ` +
          'a credential pull after a host restart will be refused. ' +
          'The gateway names the host in X-Fleet-Host — is it too old to send one?',
      );
    }

    return {
      ok: true,
      handle: {
        sandbox,
        provider,
        model,
        endpoint: target.endpoint,
        ...(fleetHost ? { host: fleetHost } : {}),
        repoSlug: repo.slug,
        baseBranch: repo.defaultBranch,
        quotaSwap,
        ...(accountId ? { accountId } : {}),
        size,
      },
    };
  } catch (err) {
    if (err instanceof NoFreeSandboxError) {
      console.warn(`[fleet] no room for ${spec.runId} after ${Math.round(err.waitedMs / 1000)} s of waiting`);
      return { ok: false, error: NO_FREE_RUNNER_MESSAGE, noRoom: true };
    }
    if (err instanceof SandboxRunSupersededError) {
      return { ok: false, error: 'This run moved on while it waited for room.', superseded: true };
    }
    if (err instanceof FleetCapacityError) {
      // Availability, not failure: the work is fine and another provider can
      // run it. `capacity` is what a caller routes on (§10.7, §11.6).
      //
      // The message is written FOR A USER and deliberately does not include
      // err.message, which carries the host's private endpoint — a tailnet
      // address has no business in a customer-facing banner. The detail is
      // already in the log line and on the debug bus for whoever is debugging.
      console.warn(`[fleet] capacity refusal dispatching ${spec.runId}: ${err.message}`);
      return {
        ok: false,
        error:
          err.reason === 'unreachable'
            ? 'The self-hosted runners are not reachable right now.'
            : 'All self-hosted runners are busy.',
        capacity: true,
      };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The repo to run against, with its default branch CHECKED rather than trusted.
 *
 * `repositories.default_branch` is hardcoded to 'main' by addWatchedRepo and
 * was never corrected, so a master-defaulted repo carried a branch that does
 * not exist. That is survivable for a run — the agent clones and works it out —
 * and fatal for a golden, whose identity is `(repo, baseBranch)`: the bake
 * cloned `--branch main`, git said "Remote branch main not found", and
 * PostHog/posthog silently never got an image, on every single dispatch.
 *
 * Reconciling here rather than only at add-time is deliberate: every row that
 * already exists is wrong, and a migration cannot ask GitHub. The first
 * dispatch after this ships repairs the row.
 */
export async function resolveRepository(
  repositoryId: string,
  workspaceId: string,
): Promise<{ slug: string; defaultBranch: string } | null> {
  const rows = await getDbClient()
    .select({
      url: repositoriesTable.url,
      name: repositoriesTable.name,
      defaultBranch: repositoriesTable.defaultBranch,
    })
    .from(repositoriesTable)
    .where(and(eq(repositoriesTable.id, repositoryId), eq(repositoriesTable.workspaceId, workspaceId)))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  const slug = parseGitHubSlug(row.url) ?? sanitizeSlug(row.name);
  if (!slug) return null;

  const defaultBranch = await reconcileDefaultBranch({
    repositoryId,
    workspaceId,
    url: row.url,
    stored: row.defaultBranch,
  });
  return { slug, defaultBranch };
}

function parseGitHubSlug(url: string): string | null {
  const match = url.match(/github\.com[/:]([\w.-]+)\/([\w.-]+)/);
  if (!match) return null;
  return `${match[1]}/${match[2].replace(/\.git$/, '')}`;
}

function sanitizeSlug(name: string): string | null {
  return /^[\w.-]+\/[\w.-]+$/.test(name) ? name : null;
}

/**
 * POST the create, re-sending the SAME id on 504 `dispatch_uncertain`.
 *
 * That status means the control plane lost the host's answer: the sandbox may
 * or may not exist, and the create is idempotent on the id, so re-asking is
 * always safe and anything else is not — failing back to another provider here
 * could run the work twice. If the retries run out the error propagates as a
 * plain (non-capacity) failure, which is the honest answer: nobody knows
 * whether the work started, so nothing may re-dispatch it elsewhere.
 */
export async function createSandboxRetryingUncertain(
  client: FleetClient,
  input: CreateSandboxInput,
): Promise<{ sandbox: FleetSandbox; host?: string }> {
  let body = input;
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.createSandbox(body);
    } catch (err) {
      // The tenant's leased idle ceiling is below what Talyn asked for. The
      // fleet refuses rather than clamps; without the field it fits its
      // default to the ceiling, which is shorter still.
      if (body.idleTtlSec !== undefined && isIdleTtlCeilingRefusal(err)) {
        console.warn(`[fleet] create of ${input.id}: idle timeout over the tenant's ceiling, sending none`);
        body = { ...body };
        delete body.idleTtlSec;
        attempt--;
        continue;
      }
      if (!(err instanceof FleetDispatchUncertainError) || attempt >= DISPATCH_UNCERTAIN_RETRIES) {
        throw err;
      }
      console.warn(
        `[fleet] dispatch of ${input.id} uncertain (attempt ${attempt + 1}): ${err.message} — retrying the same id`,
      );
      await new Promise((r) => setTimeout(r, DISPATCH_UNCERTAIN_DELAY_MS));
    }
  }
}

/**
 * The workspace's MCP servers, shaped for the fleet's create body.
 *
 * Returns an empty array when the workspace is not in the feature's audience,
 * and that is the right degradation rather than a refusal: the work is still
 * worth doing. A run without its MCP servers is a smaller run; a run that
 * failed because a flag audience changed is a broken one.
 *
 * No count limit and no truncation. The fleet's own caps were removed rather
 * than worked around, so every enabled server is sent.
 */
async function mcpServersFor(
  workspaceId: string,
  ids: string[] | null,
  repositoryId: string | null,
): Promise<FleetMcpServerInline[]> {
  if (!(await workspaceMayUseMcpServers(workspaceId))) return [];
  const servers = await mcpServersForDispatch(workspaceId, ids, { repositoryId });
  return servers.map((s) => ({
    name: s.name,
    url: s.url,
    transport: 'http' as const,
    ...(s.description ? { description: s.description } : {}),
    ...(s.secret ? { secret: s.secret } : {}),
    // `none` is sent explicitly rather than omitted: the fleet defaults an
    // absent recipe to bearer whenever a secret is present, which is right for
    // nearly every vendor and wrong for the one server that wants no
    // credential at all.
    inject: injectionFor(s),
    // Absent when unrestricted, so the fleet can tell "every tool" from "no
    // tools". Sending `[]` for a server nobody restricted would silently give
    // the agent nothing.
    ...(s.tools === null ? {} : { tools: s.tools }),
  }));
}

function injectionFor(s: McpServerWithSecret): FleetMcpServerInline['inject'] {
  switch (s.authKind) {
    case 'bearer':
      return { kind: 'bearer', ...(s.inject?.extra ? { extra: s.inject.extra } : {}) };
    case 'header':
      return {
        kind: 'header',
        header: s.inject?.header ?? '',
        ...(s.inject?.prefix ? { prefix: s.inject.prefix } : {}),
        ...(s.inject?.extra ? { extra: s.inject.extra } : {}),
      };
    case 'basic':
      return {
        kind: 'basic',
        user: s.inject?.user ?? '',
        ...(s.inject?.extra ? { extra: s.inject.extra } : {}),
      };
    case 'query':
      return {
        kind: 'query',
        param: s.inject?.param ?? '',
        ...(s.inject?.extra ? { extra: s.inject.extra } : {}),
      };
    case 'none':
    default:
      return { kind: '', ...(s.inject?.extra ? { extra: s.inject.extra } : {}) };
  }
}
