import { and, eq, sql } from 'drizzle-orm';
import type { AgentEvent, CloudTaskMetadata, TaskResult, TaskStatus } from '@talyn/shared';
import {
  fleetAgentForModel,
  isSandboxSize,
  parseAwaitCiSentinel,
  parseNeedsHumanSentinel,
  readCloudTaskMeta,
  readCloudTaskProvider,
  sandboxSizeForResources,
  TASK_STATUS_TERMINAL,
  type SandboxSize,
} from '@talyn/shared';
import { getDbClient } from '../../db/client.js';
import { tasks as tasksTable, repositories as repositoriesTable } from '../../db/schema.js';
import {
  captureWorkspaceEvent,
  taskOutcomeEventName,
  taskOutcomeProperties,
} from '../analytics.js';
import { patchTaskMetadata } from '../taskMetadataMutex.js';
import { emitTaskStatus, emitTaskUpdate, emitTaskEvent } from '../websocket.js';
import { linkTaskToPullRequest } from '../prCache.js';
import { clearWatched } from '../cloudProviders/taskWatch.js';
import { markTranscriptFinal, TranscriptCursors } from '../cloudProviders/transcriptStore.js';
import type { CloudTaskRow } from '../cloudProviders/types.js';
import { githubService } from '../github.js';
import { getSelfHostedClient } from './credentials.js';
import { resolveRunCredential } from './accountSelection.js';
import { findHotSwap, forgetHotSwapRun, recordHotSwap } from './hotSwap.js';
import { eventsOfTask, finalTextFromEvents, toAgentEvent } from './eventCursor.js';
import { mcpIntegrationSecrets } from '../mcpServers/dispatch.js';
import { FleetRunNotFoundError, fleetInstant } from './client.js';
import type { FleetClient, FleetEvent, FleetSandbox, FleetSandboxTask } from './client.js';
import { noteWithdrawnModel, withdrawnModelFrom } from './withdrawnModels.js';
import {
  clearExhaustedAccount,
  clearExhaustedAgent,
  exhaustedAgentFrom,
  rateLimitedAgentFrom,
} from './exhaustedQuota.js';
import { failoverExhaustedRun } from '../cloudProviders/quotaFailover.js';
import { meterBoxClosed, meterBoxOpened } from '../billing/usageHooks.js';
import { ciParkFromTask, fleetRunAttempt, fleetRunIdForTask } from './executor.js';
import { parkForCi, readAwaitCi, RESUME_FAILED_SUMMARY } from '../ciPark.js';

// Re-exported, not redeclared. This module and the other providers' pollers
// each had a byte-identical copy of the predicate and the two constants behind
// it; a second definition of one rule is how they drift.
export { shouldPersistTranscript } from '../cloudProviders/transcriptStore.js';

/**
 * How long a task may be `in_progress` with no fleet sandbox before it is failed.
 *
 * Five minutes: long enough that no dispatch in flight could still be inside it
 * (the executor's own request timeout is twenty seconds), short enough that a
 * task nobody will ever finish stops claiming to be running within one coffee.
 */
export const DISPATCH_GRACE_MS = 5 * 60_000;
const FINAL_ASSISTANT_TAIL_EVENTS = 20;

export function finalAssistantTailQuery(taskId: string) {
  return getDbClient()
    .select({
      events: sql<AgentEvent[] | null>`jsonb_path_query_array(${tasksTable.transcript}, ${`$[last - ${FINAL_ASSISTANT_TAIL_EVENTS - 1} to last]`}::jsonpath)`,
    })
    .from(tasksTable)
    .where(eq(tasksTable.id, taskId))
    .limit(1);
}

/** A sandbox is terminal exactly when the fleet says so — it owns the
 *  lifecycle. Terminal = stopped | failed | cancelled (fleet docs/MERGE.md). */
export function isFleetSandboxTerminal(status: string | undefined): boolean {
  return status === 'stopped' || status === 'failed' || status === 'cancelled';
}

/** The initial task on a sandbox — the one Talyn's dispatch created. The
 *  ephemeral policy stops the sandbox after it, so it is the only entry. */
export function initialTaskOf(sandbox: FleetSandbox): FleetSandboxTask | undefined {
  return sandbox.tasks?.[0];
}

/**
 * The task on a sandbox that a Talyn task is following: the one it recorded
 * (`cloudTask.extra.fleetTaskId`, written when a parked run is resumed with
 * the next prompt), else the latest. On an ephemeral sandbox both are the
 * initial task, its only entry.
 */
export function currentTaskOf(
  sandbox: FleetSandbox,
  fleetTaskId?: string | null,
): FleetSandboxTask | undefined {
  const tasks = sandbox.tasks ?? [];
  if (fleetTaskId) {
    const recorded = tasks.find((t) => t.taskId === fleetTaskId);
    if (recorded) return recorded;
  }
  return tasks[tasks.length - 1];
}

/** How long a claimed wake may go without putting the next prompt on the box. */
export const CI_PARK_WAKE_STALE_MS = 15 * 60_000;

/**
 * Map a terminal sandbox onto a local task outcome.
 *
 * The sandbox's own terminal state is not the answer: an EPHEMERAL sandbox
 * stops after its initial task whatever happened, so `stopped` covers success
 * and failure alike. The task history entry is what carries the outcome; the
 * sandbox status is only the fallback for a record with no history (a host
 * mid-rollout, or a guest that died before the task started).
 *
 * `cancelled` stays distinct from `failed` on purpose. Five of the twenty-one
 * failed fleet tasks on record were cancelled runs, so a quarter of the
 * failure count described something that had not failed — and every one of
 * those five was reaped by fleetd's wedge detector, a distinct problem the
 * `failed` label hid. Keeping the two apart is what makes the failure count
 * mean something.
 */
export function taskOutcomeForSandbox(sandbox: FleetSandbox, fleetTaskId?: string | null): TaskStatus {
  const task = currentTaskOf(sandbox, fleetTaskId);
  if (task?.status === 'completed') return 'completed';
  if (task?.status === 'cancelled') return 'cancelled';
  if (task?.status === 'failed') return 'failed';
  // No task history. The sandbox states that name an outcome keep it; a bare
  // `stopped` — or anything unrecognised — reads as failed, because reporting
  // work we cannot account for as done would be the worse lie.
  if (sandbox.status === 'cancelled') return 'cancelled';
  return 'failed';
}

/**
 * Map a sandbox onto the run-status vocabulary Talyn's own records use.
 *
 * `cloudTask.status` predates the merge and is read by the desktop, the admin
 * console's run index and the vanished-run bookkeeping, all of which speak
 * queued|running|completed|failed|cancelled. Translating at the fleet boundary
 * keeps every one of those surfaces — and the frontends on top of them —
 * unchanged.
 */
export function cloudStatusForSandbox(
  sandbox: FleetSandbox,
): 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' {
  switch (sandbox.status) {
    case 'queued':
      return 'queued';
    case 'starting':
    case 'idle':
    case 'busy':
    case 'suspended':
      return 'running';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    case 'stopped': {
      // Ephemeral teardown: the outcome lives on the initial task.
      const outcome = taskOutcomeForSandbox(sandbox);
      return outcome === 'completed' || outcome === 'cancelled' ? outcome : 'failed';
    }
    default:
      // A state this build has never heard of is still in flight as far as
      // anyone can prove; the poller keeps watching rather than concluding.
      return 'running';
  }
}

/**
 * Unwrapping the fleet's envelope, and reading an agent's last word, both live
 * in `eventCursor.ts` now — the code-review pipeline needs them and holds no
 * task row to hang a transcript off. Re-exported here because `toAgentEvent` is
 * part of this module's published surface and several callers import it from
 * this path.
 */
export { toAgentEvent } from './eventCursor.js';

class SelfHostedPoller {
  /** taskId → highest fleet `seq` already emitted over WS + persisted. */
  private cursor = new Map<string, number>();
  /** taskId → the live SSE follow, when one is open. */
  private follows = new Map<string, AbortController>();
  /** taskId → transcript accumulated this process lifetime. */
  private transcripts = new Map<string, AgentEvent[]>();
  /** Emission + persistence bookkeeping, shared with every other provider. */
  private cursors = new TranscriptCursors();
  /**
   * taskId → the `adoptedAt` we last re-credentialed that run for.
   *
   * Keyed on the adoption, not the task. This was a bare `Set<string>` of task
   * ids — "do it once" — and once is wrong: credentials live in the fleetd
   * process's memory, so EVERY restart loses them again, and a run adopted a
   * second time found its id already in the set and was skipped forever. Run
   * 98c9698a on 2026-08-05 was re-credentialed on its first adoption at 11:19,
   * silently skipped on its second at 11:52, and spent the next eighteen
   * minutes failing every LLM call before being reported as
   * "guest did not reconnect".
   *
   * fleetd now also pulls its own credentials at adoption, which is the primary
   * repair; this stays correct as the eager path rather than the only one.
   */
  private recredentialed = new Map<string, string>();
  /**
   * Run ids this process saw `suspended`, so the next awake status reopens the
   * meter without an insert on every tick. A suspend this process missed is
   * the meter sweep's to find.
   */
  private meterSuspended = new Set<string>();
  /** Run ids whose interval this process already closed from the backfill branch. */
  private meterClosed = new Set<string>();

  /** Entry point the generic cloud poller calls via the provider seam. */
  async reconcileTask(row: CloudTaskRow): Promise<void> {
    // Read the provider from the metadata rather than from the cloud envelope,
    // because a task with NO remote run has no envelope to read it off — and
    // that task is exactly the one this method used to walk away from.
    if (readCloudTaskProvider({ metadata: row.metadata }) !== 'selfhosted') return;

    const cloud = readCloudTaskMeta({ metadata: row.metadata });
    if (!cloud?.remoteTaskId) {
      await this.failUndispatched(row);
      return;
    }
    const runId = cloud.remoteTaskId;

    const client = await getSelfHostedClient(row.workspaceId);
    if (!client) return; // credentials removed mid-run; leave the task as-is.

    // The LOCAL task has already finished. The generic scheduler still hands us
    // a terminal task for TRANSCRIPT_BACKFILL_WINDOW_MS while its stored
    // transcript is not yet the run's record, so the backfill is the ONLY work
    // owed here — and once it is done, saying so is what drops the row out of
    // that window.
    //
    // Nothing below this may run for a finished task. Two separate things go
    // wrong if it does, and the second one has no exit:
    //
    //   - the tail of this method ends in `finalize`, which re-emits the task's
    //     status and re-files its outcome analytics on every tick;
    //   - the `getSandbox` catch below calls `failVanishedRun`, which WRITES
    //     `updatedAt: now`. That is the same column the backfill window is
    //     bounded by, so a vanished run re-armed the window that selected it,
    //     every tick, for ever.
    //
    // On 2026-10-05 fourteen tasks sat in that second loop: one fleet round
    // trip each per poll, three quarters of the backend's entire log volume,
    // and a `cloudPoller:tick` that blew its 300s budget on every single tick
    // and so never finished a pass over the genuinely live tasks. The
    // vanished-run detection added after 2026-08-06 was working perfectly; the
    // loop came back through the backfill branch, which did not exist then.
    // PostHog Code's reconcile has carried the equivalent guard from the start.
    if (TASK_STATUS_TERMINAL[row.status]) {
      // A task that ended without this poller seeing its box stop (a cancel,
      // a failover) stops costing anything now.
      if (!this.meterClosed.has(runId) && (cloud.status === 'queued' || cloud.status === 'running')) {
        if (this.meterClosed.size > 10_000) this.meterClosed.clear();
        this.meterClosed.add(runId);
        await meterBoxClosed({ sandboxId: runId, reason: 'terminal', workspaceId: row.workspaceId });
      }
      await this.syncTranscript(row, client, runId, true);
      await markTranscriptFinal(row.id);
      this.stopFollow(row.id);
      return;
    }

    // Any error here (including the capacity/throttle types) propagates to the
    // generic poller, which logs it and retries next tick. A failed poll must
    // never fail the task — the work is still going on the metal.
    //
    // The exception is a reachable host telling us the sandbox does not exist.
    // That is terminal: the VM is gone (fleetd restarted without adopting it,
    // or it was reclaimed) and no future tick can change the answer. Retrying
    // it is an infinite loop — two tasks sat in it for 21 hours on 2026-08-06,
    // filling the log with one identical failure per tick while the host sat
    // idle. A retired sandbox is NOT this case: the tombstone still answers
    // `{sandbox, terminal, retired: true}` and carries the task outcome.
    let sandbox: FleetSandbox;
    try {
      ({ sandbox } = await client.getSandbox(runId));
    } catch (err) {
      if (err instanceof FleetRunNotFoundError) {
        await this.failVanishedRun(row, runId, err.message);
        return;
      }
      throw err;
    }
    if (sandbox.workspaceId !== row.workspaceId) {
      this.stopStreaming(row.id);
      throw new Error('Fleet sandbox not found in this workspace');
    }
    const terminal = isFleetSandboxTerminal(sandbox.status);
    await this.meterSandbox(row, runId, sandbox, terminal);

    // An ADOPTED sandbox survived a fleetd restart, but its credentials did
    // not: the fleet holds them only in memory, deliberately, so the surviving
    // VM cannot authenticate anything until somebody hands them back. We are
    // the only party that still has them.
    //
    // Done before the transcript sync so the guest is working again as early in
    // this tick as possible — every second it spends un-credentialed is a
    // second of its deadline spent on requests that will 502.
    if (sandbox.adopted && !terminal) {
      await this.recredential(row, client, runId, sandbox.adoptedAt);
    }
    // A run whose account crossed the threshold moves to the next account of
    // the same agent now, not at its next dispatch. Rate limited per run.
    if (!terminal) await this.hotSwap(row, client, runId);

    // Cursor-based, unlike the other providers: the fleet assigns `seq`
    // host-side and serves events past a cursor, so we never refetch the whole
    // transcript. That keeps a long run's egress flat rather than quadratic.
    await this.syncTranscript(row, client, runId, terminal);
    // That call force-flushes on a terminal tick, and the fleet serves its whole
    // event log by cursor, so at this point the column IS the run's record.
    // Saying so is what keeps a finished fleet task out of the generic poller's
    // transcript-backfill window — which would otherwise re-reconcile (and
    // re-finalise) it every tick for half an hour.
    if (terminal) await markTranscriptFinal(row.id);

    // For a task somebody is actually watching, also open a live stream. The
    // poll above still runs and is still what finalises the task — this only
    // shortens the latency from "up to one poll interval" to "as fast as the
    // guest emits". If the stream never opens or dies mid-run, nothing breaks:
    // the poll is holding the same cursor.
    if (row.watched && !terminal) this.ensureFollow(row, client, runId);
    if (terminal) this.stopFollow(row.id);

    // The PR can be reported on the task history entry or on the sandbox
    // record itself, depending on which side of the merge the host is.
    const fleetTaskId = (cloud.extra as { fleetTaskId?: string } | undefined)?.fleetTaskId ?? null;
    const prUrl = sandbox.prUrl ?? currentTaskOf(sandbox, fleetTaskId)?.prUrl ?? cloud.prUrl ?? null;
    // Everything Talyn stores and emits keeps the pre-merge run-status
    // vocabulary — see cloudStatusForSandbox.
    const cloudStatus = cloudStatusForSandbox(sandbox);
    await patchTaskMetadata(row.id, (existing) => {
      const prev = (existing.cloudTask as CloudTaskMetadata | undefined) ?? cloud;
      return {
        ...existing,
        cloudTask: {
          ...prev,
          status: cloudStatus,
          prUrl: prUrl ?? prev.prUrl,
          extra: { ...(prev.extra ?? {}), phase: sandbox.phase, costUsd: sandbox.costUsd },
        },
      };
    });
    emitTaskUpdate(row.workspaceId, row.id, {
      metadata: { cloudTask: { status: cloudStatus, prUrl: prUrl ?? undefined } },
    });

    if (!terminal) {
      // A box that outlives its task (`ci-park`): its turn ending is the
      // moment to park it or finish it, because the fleet will not stop it.
      if (ciParkFromTask(row) && sandbox.ephemeral !== true) {
        await this.settleTurn(row, client, runId, sandbox, fleetTaskId, prUrl);
      }
      return;
    }

    if (prUrl && row.repositoryId) {
      await this.linkPr(row.workspaceId, row.repositoryId, row.id, prUrl);
    }
    await this.finalize(row.id, row.workspaceId, sandbox, prUrl, { fleetTaskId });
  }

  /**
   * The current task on a box that is not ephemeral has ended. Park the run
   * when its last line asks to wait for CI; otherwise finish it the usual way
   * and delete the box, which would otherwise idle on the bill.
   */
  private async settleTurn(
    row: CloudTaskRow,
    client: FleetClient,
    runId: string,
    sandbox: FleetSandbox,
    fleetTaskId: string | null,
    prUrl: string | null,
  ): Promise<void> {
    const current = currentTaskOf(sandbox, fleetTaskId);
    if (!current || current.status === 'running') return;

    const parked = readAwaitCi(row.metadata);
    let finalText: string | null | undefined;
    if (parked && current.taskId === parked.fleetTaskId) {
      // A wake has claimed the task and not yet put the next prompt on the box,
      // so the latest task is still the one that parked. Leave it to the wake,
      // unless the wake died part-way.
      const wakingAt = parked.wakingAt ? Date.parse(parked.wakingAt) : Number.NaN;
      if (Number.isFinite(wakingAt) && Date.now() - wakingAt < CI_PARK_WAKE_STALE_MS) return;
      finalText = null;
    }

    await this.cursors.persistIfDue(row.id, this.transcripts.get(row.id) ?? [], { force: true });
    if (finalText === undefined) {
      finalText = await this.finalAssistantText(row.id, this.transcripts.get(row.id), current.taskId);
      if (current.status === 'completed' && !parseNeedsHumanSentinel(finalText)) {
        const sentinel = parseAwaitCiSentinel(finalText);
        if (sentinel) {
          const done = await parkForCi({
            taskId: row.id,
            workspaceId: row.workspaceId,
            metadata: row.metadata,
            runId,
            client,
            fleetTask: current,
            headSha: sentinel.headSha,
          });
          if (done) {
            // The transcript cursor stays: the next turn continues this ring.
            this.stopFollow(row.id);
            return;
          }
        }
      }
    }

    if (prUrl && row.repositoryId) {
      await this.linkPr(row.workspaceId, row.repositoryId, row.id, prUrl);
    }
    await this.finalize(row.id, row.workspaceId, sandbox, prUrl, {
      fleetTaskId: current.taskId,
      finalText,
      ...(finalText === null && parked ? { summary: RESUME_FAILED_SUMMARY } : {}),
    });
    await markTranscriptFinal(row.id);
    try {
      await client.deleteSandbox(runId);
    } catch (err) {
      console.warn(`[selfhosted] deleting finished box ${runId} failed:`, err instanceof Error ? err.message : err);
    }
    this.meterSuspended.delete(runId);
    await meterBoxClosed({ sandboxId: runId, reason: 'deleted', workspaceId: row.workspaceId });
  }

  /**
   * Keep the meter in step with what the fleet reports: a stopped box closes
   * at its end time, a suspended one at its suspend time, and a box that woke
   * after this process saw it asleep opens again.
   */
  private async meterSandbox(row: CloudTaskRow, runId: string, sandbox: FleetSandbox, terminal: boolean): Promise<void> {
    if (terminal) {
      this.meterSuspended.delete(runId);
      await meterBoxClosed({
        sandboxId: runId,
        reason: 'terminal',
        endedAt: fleetInstant(sandbox.endedAt),
        workspaceId: row.workspaceId,
      });
      return;
    }
    if (sandbox.status === 'suspended') {
      if (this.meterSuspended.has(runId)) return;
      this.meterSuspended.add(runId);
      await meterBoxClosed({
        sandboxId: runId,
        reason: 'suspended',
        endedAt: fleetInstant(sandbox.suspendedAt),
        workspaceId: row.workspaceId,
      });
      return;
    }
    if (this.meterSuspended.delete(runId)) {
      await meterBoxOpened({
        workspaceId: row.workspaceId,
        subjectKind: 'task',
        subjectId: row.id,
        sandboxId: runId,
        size: taskBoxSize(row, sandbox),
      });
    }
  }

  private async syncTranscript(
    row: CloudTaskRow,
    client: { getEvents: (runId: string, after: number) => Promise<{ events: FleetEvent[] }> },
    runId: string,
    force: boolean,
  ): Promise<void> {
    const after = this.cursor.get(row.id) ?? 0;
    let fetched: FleetEvent[];
    try {
      ({ events: fetched } = await client.getEvents(runId, after));
    } catch (err) {
      console.warn(
        `[selfhosted] getEvents failed for task ${row.id.slice(0, 8)}:`,
        err instanceof Error ? err.message : err,
      );
      return;
    }

    // The fleet's seq is authoritative and monotonic; reuse it rather than
    // re-indexing, so a transcript survives a backend restart mid-run with its
    // numbering intact. `ingest` also drops anything the live stream already
    // delivered, which is what lets both run at once.
    this.ingest(row, fetched);
    await this.cursors.persistIfDue(row.id, this.transcripts.get(row.id) ?? [], { force });
  }

  /**
   * Re-supply an adopted run's credentials.
   *
   * Best effort and deliberately non-fatal: if this fails the run is no worse
   * off than before, and the next tick tries again. Throwing here would fail a
   * reconcile — and therefore stop the transcript sync — over something that is
   * already broken and that we are trying to repair.
   */
  private async recredential(
    row: CloudTaskRow,
    client: FleetClient,
    runId: string,
    adoptedAt: string | undefined,
  ): Promise<void> {
    // The guard is per ADOPTION. A fleetd with no `adoptedAt` on the wire is an
    // older build, and there the safe reading of "unknown" is "not the one we
    // already did" — re-supplying twice is harmless (it writes the same
    // credentials into the same proxy) whereas skipping leaves the run blind.
    const key = adoptedAt ?? '';
    if (adoptedAt && this.recredentialed.get(row.id) === key) return;
    try {
      const githubToken = await githubService.getVerifiedAccessToken(row.workspaceId);
      const extra = (readCloudTaskMeta({ metadata: row.metadata })?.extra ?? {}) as {
        repo?: string;
        llm?: string;
        model?: string;
        accountId?: string;
      };
      // THE VENDOR THIS RUN WAS DISPATCHED ON, not whatever the workspace has.
      //
      // This used to send `anthropicKey` unconditionally, which re-credentialed
      // a Codex run with a Claude key: the guest's route table points at
      // chatgpt.com and has no route to Anthropic at all, so the run would
      // authenticate against a host it cannot reach for the rest of its
      // deadline — reported later as "the guest did not reconnect".
      //
      // A row with no `llm` predates the field. Those are all Anthropic runs
      // (nothing could dispatch an OpenAI model before it existed), so that is
      // a fact rather than a default.
      if (extra.llm === 'google') return;
      const openai = extra.llm === 'openai';
      const agent = openai ? 'codex' : 'claude';
      // And the ACCOUNT it was on. Chosen again only when that account was
      // deleted or needs a reconnect.
      const credential = githubToken
        ? await resolveRunCredential(row.workspaceId, agent, {
            recordedAccountId: extra.accountId,
            model: extra.model,
          })
        : null;
      if (!githubToken || !credential) {
        // Silent returns here were invisible for two sessions: the run went on
        // failing every LLM call and nothing said why.
        console.warn(
          `[selfhosted] cannot re-supply credentials to ${runId}: ` +
            (!githubToken
              ? `no GitHub token for workspace ${row.workspaceId}`
              : `workspace ${row.workspaceId} no longer holds a ${openai ? 'Codex' : 'Claude'} credential`),
        );
        return;
      }
      const agentKey = credential.token;
      // THE TOOL SERVERS' CREDENTIALS TOO, and this is the whole reason the
      // fleet's /credentials endpoint takes them.
      //
      // An inline MCP server's secret is sealed on arrival at the fleet and
      // persisted NOWHERE, so the gateway's own adoption pull — which reads
      // that tenant's STORED servers — has nothing to serve for one. Without
      // this line an adopted box keeps its MCP routes and loses every tool
      // credential, and each tool call 401s for the rest of the run: the exact
      // failure this whole method exists to prevent, one layer down.
      //
      // Reconstructed from the workspace rather than from the create body,
      // which we no longer have. The set can have drifted — a server added
      // since the box booted has no route and its credential is simply unused;
      // one disabled since is dropped here and stops working, which is what
      // disabling it should do.
      const mcpSecrets = await mcpIntegrationSecrets(row);

      await client.setSandboxCredentials(runId, {
        githubToken,
        ...(openai ? { openaiKey: agentKey } : { anthropicKey: agentKey }),
        policy: { credentials: openai ? { anthropic: 'none', google: 'none' } : { openai: 'none', google: 'none' } },
        ...(extra.repo ? { repo: extra.repo } : {}),
        ...(Object.keys(mcpSecrets).length > 0 ? { integrations: mcpSecrets } : {}),
      });
      // Marked only on success, so a failed attempt is retried next tick.
      this.recredentialed.set(row.id, key);
      if (credential.accountId && credential.accountId !== extra.accountId) {
        await this.recordAccount(row, credential.accountId);
      }
      console.log(`[selfhosted] re-supplied credentials to adopted sandbox ${runId}`);
    } catch (err) {
      console.warn(
        `[selfhosted] could not re-supply credentials to ${runId}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  /**
   * Move a running run to the next account of the same agent when its account
   * has crossed the workspace's threshold.
   *
   * The push REPLACES the box's whole credential set, so it carries exactly
   * what `recredential` sends: GitHub, the key for the run's vendor, the repo
   * scope and every MCP secret. Never across vendors: the model chose the
   * vendor, and the box has no route to the other one.
   *
   * Best effort, like `recredential`: a failed check or push leaves the run on
   * the account it has, and the next tick tries again.
   */
  private async hotSwap(row: CloudTaskRow, client: FleetClient, runId: string): Promise<void> {
    try {
      const extra = (readCloudTaskMeta({ metadata: row.metadata })?.extra ?? {}) as {
        repo?: string;
        llm?: string;
        model?: string;
        accountId?: string;
      };
      if (extra.llm === 'google') return;
      const openai = extra.llm === 'openai';
      const decision = await findHotSwap({
        key: row.id,
        workspaceId: row.workspaceId,
        agent: openai ? 'codex' : 'claude',
        model: extra.model,
        currentAccountId: extra.accountId,
      });
      if (!decision) return;
      const githubToken = await githubService.getVerifiedAccessToken(row.workspaceId);
      if (!githubToken) return;
      const mcpSecrets = await mcpIntegrationSecrets(row);
      await client.setSandboxCredentials(runId, {
        githubToken,
        ...(openai ? { openaiKey: decision.token } : { anthropicKey: decision.token }),
        ...(extra.repo ? { repo: extra.repo } : {}),
        ...(Object.keys(mcpSecrets).length > 0 ? { integrations: mcpSecrets } : {}),
      });
      await this.recordAccount(row, decision.to.id, {
        from: decision.from.id,
        to: decision.to.id,
        note: decision.note,
        at: new Date().toISOString(),
      });
      recordHotSwap(row.workspaceId, `task ${row.id.slice(0, 8)}`, decision);
      console.log(`[selfhosted] task ${row.id.slice(0, 8)}: ${decision.note}`);
    } catch (err) {
      console.warn(
        `[selfhosted] account hot-swap check for ${runId} failed:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  /**
   * Record the account a running task is now on, and the note that explains a
   * switch. The note goes on `metadata.accountSwitch`, not on the transcript:
   * the transcript is the fleet's event log, numbered by the fleet.
   */
  private async recordAccount(
    row: CloudTaskRow,
    accountId: string,
    note?: { from: string; to: string; note: string; at: string },
  ): Promise<void> {
    await patchTaskMetadata(row.id, (existing) => {
      const prev = existing.cloudTask as CloudTaskMetadata | undefined;
      if (!prev) return existing;
      return {
        ...existing,
        cloudTask: { ...prev, extra: { ...(prev.extra ?? {}), accountId } },
        ...(note ? { accountSwitch: note } : {}),
      };
    });
    // The poller's own row copy is reused within this tick.
    const cloud = readCloudTaskMeta({ metadata: row.metadata });
    if (cloud) {
      row.metadata = {
        ...(row.metadata ?? {}),
        cloudTask: { ...cloud, extra: { ...(cloud.extra ?? {}), accountId } },
      };
    }
    if (note) {
      emitTaskUpdate(row.workspaceId, row.id, {
        metadata: { accountSwitch: note } as Record<string, unknown>,
      });
    }
  }

  /**
   * Open a live transcript stream, if one is not already running.
   *
   * Deliberately fire-and-forget. The stream is an optimisation over the poll,
   * so awaiting it here would make the reconcile tick block on a connection
   * that is designed to stay open for the life of the run.
   */
  private ensureFollow(
    row: CloudTaskRow,
    client: { followEvents: FleetClient['followEvents'] },
    runId: string,
  ): void {
    if (this.follows.has(row.id)) return;
    const abort = new AbortController();
    this.follows.set(row.id, abort);

    void (async () => {
      try {
        const after = this.cursor.get(row.id) ?? 0;
        for await (const frame of client.followEvents(runId, after, abort.signal)) {
          this.ingest(row, frame.events);
          if (frame.terminal) break;
        }
      } catch (err) {
        // Never surface this. A dropped stream is a latency regression, not a
        // failed run, and the poll underneath is unaffected — treating it as an
        // error would turn a slow transcript into a failed task.
        if (!abort.signal.aborted) {
          console.warn(
            `[selfhosted] transcript stream for ${row.id.slice(0, 8)} ended:`,
            err instanceof Error ? err.message : err,
          );
        }
      } finally {
        // Only clear if this is still the current stream: a stopStreaming that
        // raced a reconnect would otherwise delete somebody else's controller.
        if (this.follows.get(row.id) === abort) this.follows.delete(row.id);
      }
    })();
  }

  private stopFollow(taskId: string): void {
    this.follows.get(taskId)?.abort();
    this.follows.delete(taskId);
  }

  /**
   * Append events and emit them, skipping anything already seen.
   *
   * Shared by the poll and the stream, which is what makes running both at once
   * safe: the fleet's `seq` is authoritative and monotonic, so whichever gets a
   * given event first wins and the other drops it. Without this the two would
   * double-emit every event to the desktop.
   */
  private ingest(row: CloudTaskRow, events: FleetEvent[]): void {
    const transcript = this.transcripts.get(row.id) ?? [];
    let advanced = false;
    for (const ev of events) {
      if (ev.seq <= (this.cursor.get(row.id) ?? 0)) continue;
      transcript.push(toAgentEvent(ev));
      this.cursor.set(row.id, ev.seq);
      emitTaskEvent(row.workspaceId, row.id, transcript[transcript.length - 1]);
      advanced = true;
    }
    if (advanced) this.transcripts.set(row.id, transcript);
  }

  /** Drop the in-memory cursors for a task (stop/delete). */
  stopStreaming(taskId: string): void {
    this.stopFollow(taskId);
    this.cursor.delete(taskId);
    this.recredentialed.delete(taskId);
    forgetHotSwapRun(taskId);
    this.transcripts.delete(taskId);
    this.cursors.forget(taskId);
  }

  private async linkPr(
    workspaceId: string,
    repositoryId: string,
    taskId: string,
    prUrl: string,
  ): Promise<void> {
    const parsed = parsePrUrl(prUrl);
    if (!parsed) return;
    const repoRows = await getDbClient()
      .select({ defaultBranch: repositoriesTable.defaultBranch })
      .from(repositoriesTable)
      .where(and(eq(repositoriesTable.id, repositoryId), eq(repositoriesTable.workspaceId, workspaceId)))
      .limit(1);
    if (!repoRows[0]) return;
    try {
      const rowId = await linkTaskToPullRequest({
        workspaceId,
        repositoryId,
        taskId,
        owner: parsed.owner,
        repo: parsed.repo,
        number: parsed.number,
        url: prUrl,
        title: '',
        author: '',
        headBranch: '',
        baseBranch: repoRows[0]?.defaultBranch || 'main',
        headSha: '',
      });
      await patchTaskMetadata(taskId, (existing) => ({
        ...existing,
        pullRequest: {
          id: rowId,
          number: parsed.number,
          url: prUrl,
          createdAt: new Date().toISOString(),
        },
      }));
    } catch (err) {
      console.warn(
        `[selfhosted] failed to link PR for task ${taskId.slice(0, 8)}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  /**
   * Fail a task that is in progress and has no remote run at all.
   *
   * # Why nothing was reconciling these
   *
   * Every branch of this reconcile needs a run id, so the entry point returned
   * early when there was none. That early return is correct for a task that is
   * not ours; for a task that IS ours and says `in_progress`, it is the poller
   * declining to look at the only tasks it could still help. Two of them sat in
   * that state indefinitely — "Get PostHog/posthog#70991 mergeable" and "#74692"
   * — with no run on any host, no log line, and nothing that would ever move
   * them. A task nobody will finish must not present as a task in progress.
   *
   * # Why a grace period, when the write order already looks safe
   *
   * The executor writes `cloudTask.remoteTaskId` BEFORE it flips the task to
   * `in_progress` (executor.ts), so in principle a task cannot be seen as
   * running before its run id exists. The grace period does not assume that
   * holds: the two writes are separate statements, `patchTaskMetadata`
   * serialises through its own mutex, and a poll tick that landed between them
   * would fail a task whose agent was starting perfectly well. Costing a stuck
   * task five extra minutes is nothing; killing a healthy run is not.
   *
   * Failed rather than requeued, deliberately. Requeueing would dispatch work
   * the user asked for once and has not looked at since — possibly hours ago,
   * possibly against a branch that has moved — and it would do so from a code
   * path that does not know WHY the dispatch was lost. Failing states the
   * position honestly and leaves the retry to the person who wanted it.
   */
  private async failUndispatched(row: CloudTaskRow): Promise<void> {
    // Only in-flight tasks. The generic poller also loads completed revival
    // candidates and completed tasks awaiting a transcript backfill, and
    // neither has any business being failed by this branch — one of them is a
    // finished task whose transcript is merely late.
    if (row.status !== 'in_progress') return;

    const startedAt = row.updatedAt?.getTime();
    if (startedAt !== undefined && Date.now() - startedAt < DISPATCH_GRACE_MS) return;

    this.stopStreaming(row.id);
    clearWatched(row.id);
    this.cursor.delete(row.id);

    // A box can exist when the create succeeded and the bookkeeping did not.
    await meterBoxClosed({
      sandboxId: fleetRunIdForTask(row.id, fleetRunAttempt(row)),
      reason: 'vanished',
      workspaceId: row.workspaceId,
    });

    const summary =
      'This task never reached the fleet: it is marked in progress but carries no run, ' +
      'so no host is working on it and nothing can report back. Retry it to dispatch a fresh run.';
    const result: TaskResult = {
      success: false,
      summary,
      error: 'task is in_progress with no cloudTask.remoteTaskId; the dispatch did not complete',
    };

    await getDbClient()
      .update(tasksTable)
      .set({ status: 'failed', result, completedAt: null, updatedAt: new Date() })
      .where(eq(tasksTable.id, row.id));

    // The cloud status too, for the same reason failVanishedRun stamps it: the
    // operator console falls back to this metadata when there is no live run,
    // and a row left saying `running` keeps offering a Cancel button that can
    // only ever error.
    await patchTaskMetadata(row.id, (existing) => {
      const prev = (existing.cloudTask as CloudTaskMetadata | undefined) ?? undefined;
      return { ...existing, cloudTask: { ...(prev ?? {}), status: 'failed' } };
    });

    // Same reason as `failVanishedRun`: this task never reached a host, so no
    // transcript is coming and the backfill window has nothing to wait for.
    await markTranscriptFinal(row.id);

    emitTaskStatus(row.workspaceId, row.id, 'failed', result);
    console.warn(
      `[selfhosted] task ${row.id.slice(0, 8)}: in_progress with no fleet run — failing it`,
    );
  }

  /**
   * Fail a task whose sandbox no longer exists on the host.
   *
   * Deliberately not routed through `finalize`, which needs a FleetSandbox to
   * derive status and summary from — there is no record to describe. The
   * summary names the cause, because "Fleet run ended failed" would send
   * someone looking for a failure on the metal that never happened.
   */
  private async failVanishedRun(
    row: CloudTaskRow,
    runId: string,
    detail: string,
  ): Promise<void> {
    this.stopStreaming(row.id);
    clearWatched(row.id);
    this.cursor.delete(row.id);

    const summary =
      'The fleet host no longer has this sandbox — it was lost when the host restarted ' +
      'or the microVM was reclaimed. Retry the task to start a fresh one.';
    const result: TaskResult = { success: false, summary, error: `run ${runId} not found: ${detail}` };
    this.meterSuspended.delete(runId);
    await meterBoxClosed({ sandboxId: runId, reason: 'vanished', workspaceId: row.workspaceId });

    const now = new Date();
    await getDbClient()
      .update(tasksTable)
      .set({ status: 'failed', result, completedAt: null, updatedAt: now })
      .where(eq(tasksTable.id, row.id));

    // Stamp the CLOUD status too, not just the task's own.
    //
    // The operator console's run list reads `run?.status ?? task.cloudStatus`
    // (services/admin/runIndex.ts): with the run gone from the host there is no
    // live status, so it falls through to this metadata — which every normal
    // reconcile keeps fresh from the run, and which a vanished run leaves frozen
    // at whatever it last said. Updating only `tasks.status` left the Runs page
    // showing two rows as `queued` and `running` for 32 hours after they had
    // already been failed, with a Cancel button that could only ever error.
    await patchTaskMetadata(row.id, (existing) => {
      const prev = (existing.cloudTask as CloudTaskMetadata | undefined) ?? undefined;
      return {
        ...existing,
        cloudTask: { ...(prev ?? {}), status: 'failed' },
      };
    });

    // Whatever is stored IS the record now, so the generic poller's
    // transcript-backfill window has no reason to hand this row back. The host
    // has no such sandbox: there is no event log left to fetch, and no later
    // tick can change that answer. Without this the row keeps qualifying for
    // the window — and because the write above refreshes `updatedAt`, which is
    // what bounds the window, it re-qualifies for ever. See the terminal guard
    // in `reconcileTask` for the incident.
    await markTranscriptFinal(row.id);

    emitTaskStatus(row.workspaceId, row.id, 'failed', result);
    console.warn(
      `[selfhosted] task ${row.id.slice(0, 8)}: run ${runId.slice(0, 8)} is gone — failing it (${detail})`,
    );
  }

  private async finalize(
    taskId: string,
    workspaceId: string,
    sandbox: FleetSandbox,
    prUrl: string | null,
    turn: {
      fleetTaskId?: string | null;
      /** Already read by `settleTurn`, scoped to the current task. Null means unknown. */
      finalText?: string | null;
      /** Replaces the completed summary. */
      summary?: string;
    } = {},
  ): Promise<void> {
    // Kept before `stopStreaming` deletes it: the sentinel is read from it below.
    const events = this.transcripts.get(taskId);
    this.stopStreaming(taskId);
    clearWatched(taskId);

    // The OUTCOME is the current task's, not the sandbox's own state — an
    // ephemeral sandbox reports `stopped` after success and failure alike.
    const status = taskOutcomeForSandbox(sandbox, turn.fleetTaskId);
    const failureDetail = currentTaskOf(sandbox, turn.fleetTaskId)?.error || sandbox.error;

    // The vendor telling us, the only way it ever will, that a model we offer
    // is no longer usable on a subscription. There is no endpoint for this —
    // see withdrawnModels.ts. Learning it here stops the next run burning on
    // the same id, and moves the workspace's stored choice off it.
    const withdrawnModel = withdrawnModelFrom(failureDetail);
    if (withdrawnModel) await noteWithdrawnModel(workspaceId, withdrawnModel);

    // The vendor saying this workspace's own subscription is spent. The run is
    // over, but the WORK is not: a dead Claude quota says nothing about a
    // connected Codex one, and nothing at all about PostHog Code. Moving it is
    // a decision the backend can make, so it does — see quotaFailover.
    //
    // Only on a genuine failure, and only before the sentinel is read: an
    // agent that stood down deliberately has an answer worth keeping, and
    // re-running it somewhere else would throw that away and bill for the
    // privilege. A rate limit is NOT this (exhaustedQuota.ts draws the line).
    if (status === 'failed') {
      // Two different vendor refusals, moved for two different distances.
      //
      // An exhausted subscription walks the whole chain: it does not come back
      // on its own, so ending at a metered provider is better than not running.
      //
      // A rate limit moves ONE hop, onto another connected fleet agent, and no
      // further. It clears by waiting, so paying per token to avoid the wait is
      // the trade `exhaustedQuota.ts` refuses — but that was always about the
      // metered hop, and it left a paid-for Codex subscription sitting idle
      // while a Claude rate limit killed the run outright.
      const exhausted = exhaustedAgentFrom(failureDetail);
      const limited = exhausted ? null : rateLimitedAgentFrom(failureDetail);
      const moving = exhausted ?? limited;
      if (moving) {
        // `null` is the THREW case AND the "nothing free to move to" case for a
        // rate limit, and both fall through: a failover that breaks must not
        // swallow the failure it was trying to rescue, and a rate limit with
        // nowhere to go deserves its own accurate message rather than a dead
        // end claiming the subscription is spent. Both real answers — moved on,
        // or settled as a dead end — mean the task is fully accounted for and
        // finalize writes nothing.
        const handled = await failoverExhaustedRun({
          taskId,
          workspaceId,
          exhausted: moving,
          detail: failureDetail || null,
          reason: exhausted ? 'exhausted' : 'rate_limited',
        }).catch((err) => {
          console.error(`[selfhosted] quota failover failed for ${taskId.slice(0, 8)}:`, err);
          return null;
        });
        if (handled !== null) return;
      }
    }

    // Did the agent hand back to a person? The fleet has no structured field
    // for it either, so the sentinel is read from the two places its closing
    // words can land: the task's error string, and the last assistant text.
    // Exact match only, so an infra failure is never re-read as a refusal.
    const needsHuman =
      parseNeedsHumanSentinel(failureDetail) ??
      parseNeedsHumanSentinel(
        turn.finalText !== undefined ? turn.finalText : await this.finalAssistantText(taskId, events),
      );

    const outcome: TaskStatus = needsHuman ? 'needs_human' : status;
    const result: TaskResult = needsHuman
      ? {
          success: false,
          summary: needsHuman.reason,
          needsHuman,
        }
      : status === 'completed'
        ? {
            success: true,
            summary: turn.summary ?? (prUrl ? `The fleet opened ${prUrl}` : 'Fleet run completed'),
          }
        : {
            success: false,
            summary: failureDetail || `Fleet run ended ${status}`,
            error: failureDetail || `Sandbox ended with status "${sandbox.status}"`,
          };

    const now = new Date();
    await getDbClient()
      .update(tasksTable)
      .set({
        status: outcome,
        result,
        completedAt: outcome === 'completed' ? now : null,
        updatedAt: now,
      })
      .where(eq(tasksTable.id, taskId));
    emitTaskStatus(workspaceId, taskId, outcome, result);
    void this.captureOutcome(taskId, workspaceId, outcome, result, sandbox, now);
  }

  /**
   * Read the final assistant text from memory when this process has events.
   * Otherwise, read the last 20 stored events. SQL slices the transcript so
   * the database sends only that tail.
   */
  private async finalAssistantText(
    taskId: string,
    events: readonly AgentEvent[] | undefined,
    fleetTaskId?: string,
  ): Promise<string | null> {
    // A box that ran several turns holds them all in one ring. Only the
    // current turn's words count, or a resumed run that said nothing would be
    // read as repeating the previous turn's sentinel.
    const scope = (all: readonly AgentEvent[]) => (fleetTaskId ? eventsOfTask(all, fleetTaskId) : all);
    if (events?.length) return finalTextFromEvents(scope(events));
    try {
      const [row] = await finalAssistantTailQuery(taskId);
      return finalTextFromEvents(scope(row?.events ?? []));
    } catch (err) {
      console.error(`[selfhosted] failed to read transcript tail for ${taskId.slice(0, 8)}:`, err);
      return null;
    }
  }

  private async captureOutcome(
    taskId: string,
    workspaceId: string,
    status: TaskStatus,
    result: TaskResult,
    sandbox: FleetSandbox,
    finishedAt: Date,
  ): Promise<void> {
    try {
      const rows = await getDbClient()
        .select({
          type: tasksTable.type,
          createdAt: tasksTable.createdAt,
          metadata: tasksTable.metadata,
          // Joined, not a second round trip — see the same read in the
          // PostHog Code poller for why the repository earns its place here.
          repository: repositoriesTable.name,
        })
        .from(tasksTable)
        .leftJoin(repositoriesTable, eq(repositoriesTable.id, tasksTable.repositoryId))
        .where(eq(tasksTable.id, taskId))
        .limit(1);
      const row = rows[0];
      if (!row) return;
      const meta = (row.metadata ?? {}) as Record<string, unknown>;
      const cloud = meta.cloudTask as CloudTaskMetadata | undefined;
      // A run that FINISHED proves its vendor is answering again, so any hold
      // recorded against that agent is stale. Without this the hold outlives
      // its truth: the probe run that proved the quota was back would leave
      // the agent sitting out until the window elapsed anyway — the failure
      // mode of every cache that only ever learns bad news.
      //
      // Done HERE rather than in `finalize` because this function already has
      // the row's metadata, and the model on it is what names the agent that
      // actually ran. `completed` only: plenty of failures never reach the
      // model at all, and clearing on those would undo a hold another task had
      // just paid a microVM to discover.
      const ranModel = (cloud?.extra as { model?: string } | undefined)?.model ?? null;
      // One account's success says nothing about the others, so the account
      // that ran is cleared when it is known.
      const ranAccount = (cloud?.extra as { accountId?: string } | undefined)?.accountId;
      if (status === 'completed' && ranAccount) {
        void clearExhaustedAccount(ranAccount);
      } else if (status === 'completed' && ranModel) {
        void clearExhaustedAgent(workspaceId, fleetAgentForModel(ranModel));
      }
      captureWorkspaceEvent(
        workspaceId,
        taskOutcomeEventName(status),
        taskOutcomeProperties({
          taskId,
          taskType: row.type,
          provider: 'selfhosted',
          status,
          result,
          createdAt: new Date(row.createdAt),
          finishedAt,
          metadata: meta,
          repository: row.repository,
          model: ranModel,
          openedPr: Boolean(meta.pullRequest || cloud?.prUrl),
          extra: {
            // The fleet reports what the sandbox actually cost. Note it is the
            // agent's own client-side estimate, so it is for trend and
            // attribution, not for billing.
            ...(sandbox.costUsd ? { cost_usd: sandbox.costUsd } : {}),
          },
        }),
      );
    } catch {
      // Analytics must never affect task processing.
    }
  }
}

/** The size a task's box was created at: what dispatch recorded, else what the fleet reports. */
function taskBoxSize(row: CloudTaskRow, sandbox: FleetSandbox): SandboxSize {
  const recorded = readCloudTaskMeta({ metadata: row.metadata })?.extra?.sandboxSize;
  if (isSandboxSize(recorded)) return recorded;
  return sandboxSizeForResources(sandbox.memMib, sandbox.milliVcpu ?? (sandbox.vcpuCount ? sandbox.vcpuCount * 1000 : null)) ?? 'standard';
}

function parsePrUrl(url: string): { owner: string; repo: string; number: number } | null {
  const match = url.match(/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/);
  if (!match) return null;
  return { owner: match[1], repo: match[2], number: Number(match[3]) };
}

export const selfHostedPoller = new SelfHostedPoller();
