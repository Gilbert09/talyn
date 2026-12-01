import { fleetProviderForModel, ANTIGRAVITY_SESSIONS_ONLY } from '@talyn/shared';
import { v4 as uuid } from 'uuid';
import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  TERMINAL_TASK_STATUSES,
  type TaskPriority,
  type TaskType,
  type TaskSkillInfo,
  type TaskSource,
  type PostHogCodeRuntimeAdapter,
  type WorkflowTriggerEvent,
} from '@talyn/shared';
import { getDbClient, runWithoutScope } from '../db/client.js';
import {
  tasks as tasksTable,
  environments as environmentsTable,
  pullRequests as pullRequestsTable,
  workspaces as workspacesTable,
  repositories as repositoriesTable,
} from '../db/schema.js';
import { billingEnabled, type BoxGateOptions } from './billing/entitlements.js';
import { runBoxGate } from './billing/boxDeferral.js';
import { isUnattendedTask, taskSandboxSize } from './selfHosted/taskSize.js';
import { attachTaskToPullRequestRow } from './prCache.js';
import { bumpSkillUsage } from './skills.js';
import { workspaceHasFeature } from './featureFlags.js';
import { rowToTask } from './taskSerialize.js';
import { emitTaskCreated, emitTaskUpdate } from './websocket.js';

export interface CreateCloudTaskInput {
  workspaceId: string;
  type: TaskType;
  title: string;
  description: string;
  prompt?: string | null;
  priority?: TaskPriority;
  /** Cloud tasks always run against a repository (the provider clones it). */
  repositoryId: string;
  assignedEnvironmentId?: string | null;
  /** When started from a PR, stashes a pointer on metadata + reverse-links the row. */
  pullRequestId?: string | null;
  runtimeAdapter?: PostHogCodeRuntimeAdapter;
  model?: string;
  /**
   * What asked for this run. Persisted to `metadata.source` and stamped on the
   * terminal analytics event, which is the only place the cost of an
   * unattended run can be attributed to the thing that chose to start it.
   *
   * Written in `buildTaskMetadata` rather than only on the insert path, for
   * the reason `loop` is: a reused row (findReusableTask matches on
   * (workspace, PR, type)) must name what asked for the run happening NOW. A
   * merge-queue fix that reuses the watcher's row is a merge-queue run.
   */
  source?: TaskSource;
  /**
   * The agent skill this task runs, if any. The skill's content is already
   * inlined into `prompt`; this descriptor is persisted to `metadata.skill`
   * for display and bumps the workspace's usage stats.
   */
  skill?: TaskSkillInfo;
  /**
   * The workflow that started this task, when one did.
   *
   * Persisted to `metadata.workflow` so the task screen can say what asked for
   * the run, and so a user reading a task can get back to the rule that fired.
   * `workflow_runs.task_id` is the other half of the link.
   */
  workflow?: TaskWorkflowInfo;
  /**
   * The loop firing that started this task, when one did.
   *
   * Persisted to `metadata.loop` so a task screen can say which schedule asked
   * for the run, and so somebody reading a surprising 3am task can get back to
   * the rule that fired it. `loop_runs.task_id` is the other half of the link.
   */
  loop?: TaskLoopInfo;
  /**
   * The code review whose findings this run is fixing, when one is.
   *
   * Persisted to `metadata.codeReview`, and written in `buildTaskMetadata` rather
   * than only on the insert path for the same reason `loop` is: a reused task row
   * must carry the link to the run happening NOW.
   */
  codeReview?: TaskCodeReviewInfo;
  /**
   * Ask the provider for a sandbox that can reach the internet.
   *
   * Only the fleet honours it, and only Loops sets it today. Persisted to
   * `metadata.internetAccess` so it survives a re-dispatch: the executor reads
   * the task, not the loop, and a revived run must get the same posture as the
   * one it replaces rather than quietly dropping to the default.
   */
  internetAccess?: boolean;
  /**
   * MCP servers this run pins, or absent to inherit the workspace's enabled
   * set. Persisted onto `metadata.mcpServerIds` for the reason
   * `internetAccess` is: a revived run must get the posture it HAD, not
   * whatever the loop says today.
   */
  mcpServerIds?: string[] | null;
  /**
   * Whether nobody waits on this run, for the box gate. Defaults from
   * `source` (loops, the merge queue, auto-keep, workflows and review fixes
   * are unattended). A review fix a person pressed passes `false`: it is a
   * `code_review` run, so its box is small, but its refusal is a 402 for that
   * person rather than a deferral.
   */
  unattended?: boolean;
}

/**
 * The code review whose findings a fix run is addressing.
 * See {@link CreateCloudTaskInput.codeReview}.
 */
export interface TaskCodeReviewInfo {
  reviewId: string;
  /** Which cycle's findings these were, so a later cycle cannot be misread. */
  cycle: number;
  findingIds: string[];
}

/** Where a loop-started task came from. See {@link CreateCloudTaskInput.loop}. */
export interface TaskLoopInfo {
  loopId: string;
  runId: string;
  /** The occurrence, not the wall clock — a late firing still names its slot. */
  scheduledFor: string;
}

/** Where a workflow-started task came from. See {@link CreateCloudTaskInput.workflow}. */
export interface TaskWorkflowInfo {
  workflowId: string;
  runId: string;
  event: WorkflowTriggerEvent;
}

export class TaskReferenceError extends Error {}

/**
 * Insert a cloud task as `queued` (the queue's tick picks it up), stash the
 * cloud overrides + PR pointer on metadata, and reverse-link the PR row so the
 * GitHub screen shows a live in-progress indicator. Returns the inserted row.
 *
 * Shared by the `POST /tasks` route and the auto-keep-mergeable watcher so both
 * create identical task rows.
 */
export async function createCloudTask(
  input: CreateCloudTaskInput
): Promise<typeof tasksTable.$inferSelect> {
  if (fleetProviderForModel(input.model) === 'google') throw new TaskReferenceError(ANTIGRAVITY_SESSIONS_ONLY);
  const db = getDbClient();

  // The box gate. Every creation path (routes AND the merge-queue / auto-keep
  // / loop / workflow / review watchers) funnels through here, so the plan has
  // no back door and no exemption. A refusal is a BoxGateError: a 402 on a
  // route, a visible deferral on an unattended path.
  const ownerRows = await db
    .select({ ownerId: workspacesTable.ownerId })
    .from(workspacesTable)
    .where(eq(workspacesTable.id, input.workspaceId))
    .limit(1);
  const ownerId = ownerRows[0]?.ownerId;
  if (!ownerId) {
    throw new Error(`createCloudTask: workspace ${input.workspaceId} not found`);
  }

  const [repository] = await db
    .select({ id: repositoriesTable.id })
    .from(repositoriesTable)
    .where(and(eq(repositoriesTable.id, input.repositoryId), eq(repositoriesTable.workspaceId, input.workspaceId)))
    .limit(1);
  if (!repository) throw new TaskReferenceError('Repository not found in this workspace');

  if (input.pullRequestId) {
    const [pullRequest] = await db
      .select({ id: pullRequestsTable.id })
      .from(pullRequestsTable)
      .where(and(
        eq(pullRequestsTable.id, input.pullRequestId),
        eq(pullRequestsTable.workspaceId, input.workspaceId),
        eq(pullRequestsTable.repositoryId, input.repositoryId),
      ))
      .limit(1);
    if (!pullRequest) throw new TaskReferenceError('Pull request not found in this workspace and repository');
  }

  const gate = await taskBoxGateOptions({
    workspaceId: input.workspaceId,
    repositoryId: input.repositoryId,
    assignedEnvironmentId: input.assignedEnvironmentId ?? null,
    metadata: input.source ? { source: input.source } : {},
  });
  return runBoxGate(
    ownerId,
    { ...gate, ...(input.unattended !== undefined ? { unattended: input.unattended } : {}) },
    async () => {
      const reusable = await findReusableTask(input);
      return reusable ? redispatchCloudTask(reusable, input) : insertCloudTask(input);
    }
  );
}

/**
 * How the box gate sees one task run: the size its box will have (the
 * executor's own rule, so the gate checks what will boot), whether nobody
 * waits on it, and whether it starts a metered box at all.
 *
 * A task pinned to a provider other than the fleet (PostHog Code) runs no
 * Talyn box: it costs no box-hours and is not gated on them. It still counts
 * against the concurrent-box cap while active. A task with no pinned provider
 * is checked as a fleet run, which is where the default chain sends it.
 */
export async function taskBoxGateOptions(task: {
  workspaceId: string;
  repositoryId?: string | null;
  assignedEnvironmentId?: string | null;
  metadata?: Record<string, unknown> | null;
}): Promise<Pick<BoxGateOptions, 'size' | 'unattended' | 'unmetered' | 'workspaceId'>> {
  const sized = {
    metadata: task.metadata ?? {},
    repositoryId: task.repositoryId ?? undefined,
    workspaceId: task.workspaceId,
  };
  const unattended = isUnattendedTask(sized);
  // Nothing is enforced without billing, and sizing a repository can read
  // GitHub: skip both reads.
  if (!billingEnabled()) return { size: 'standard', unattended, unmetered: false, workspaceId: task.workspaceId };
  const providerType = await providerTypeFor(task.assignedEnvironmentId);
  return {
    size: await taskSandboxSize(sized),
    unattended,
    unmetered: providerType !== null && providerType !== 'selfhosted',
    workspaceId: task.workspaceId,
  };
}

/**
 * Statuses a task must have settled into before it can be reused. Anything
 * still active is left strictly alone — rewriting a running task's prompt
 * would redirect a run already in flight.
 */
const REUSABLE_STATUSES = TERMINAL_TASK_STATUSES;

/**
 * The most recent finished task for this exact PR and task type, if any.
 *
 * Reuse is keyed on (workspace, PR, type) rather than on the title, which is
 * edited freely, and rather than on the PR alone — a `pr_review` and a
 * `pr_response` on one PR are different pieces of work and must not land in
 * each other's remote session. Reads `tasks.pull_request_id` (indexed), the
 * authoritative link.
 *
 * Note the projection: `tasks.transcript` is the big jsonb column on this
 * table, and this runs on every dispatch. Only the two columns the reuse
 * decision needs are selected.
 */
async function findReusableTask(
  input: CreateCloudTaskInput
): Promise<{ id: string; metadata: unknown } | null> {
  if (!input.pullRequestId) return null;
  const rows = await getDbClient()
    .select({ id: tasksTable.id, metadata: tasksTable.metadata })
    .from(tasksTable)
    .where(
      and(
        eq(tasksTable.workspaceId, input.workspaceId),
        eq(tasksTable.repositoryId, input.repositoryId),
        eq(tasksTable.pullRequestId, input.pullRequestId),
        eq(tasksTable.type, input.type),
        inArray(tasksTable.status, [...REUSABLE_STATUSES])
      )
    )
    .orderBy(desc(tasksTable.createdAt))
    .limit(1);
  return rows[0] ?? null;
}

/** How many runs this row has already had, for the next one to count from. */
function previousRunAttempt(metadata: unknown): number {
  const raw = ((metadata ?? {}) as Record<string, unknown>).runAttempt;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

/** The cloud provider a task is being dispatched to, from its env marker. */
async function providerTypeFor(envId: string | null | undefined): Promise<string | null> {
  if (!envId) return null;
  const rows = await getDbClient()
    .select({ type: environmentsTable.type })
    .from(environmentsTable)
    .where(eq(environmentsTable.id, envId))
    .limit(1);
  return rows[0]?.type ?? null;
}

/**
 * Carry the remote handle from the run being reused onto the new one, so the
 * provider starts another run on the SAME remote task instead of creating a
 * duplicate. What is deliberately NOT carried matters more than what is:
 *
 *  - **the run fields** (`posthogRunId` and friends). The executor treats
 *    "has a task id AND a run id" as "already dispatched" and returns early,
 *    so carrying the run id would wedge the task in `queued` forever.
 *  - **`cloudTask`**. Only PostHog exposes "start another run on this task"
 *    (`POST /tasks/{id}/run/`); Claude and the self-hosted fleet have no such
 *    primitive, and their dispatch guards read `readCloudTaskMeta`, which
 *    falls back to the legacy `posthog*` fields. Handing either of them a
 *    remote id they cannot re-run makes their dispatch a permanent no-op —
 *    which is also why the handle is dropped when the workspace has switched
 *    providers since the last run.
 */
function carryRemoteHandle(
  previous: unknown,
  next: Record<string, unknown>,
  providerType: string | null
): Record<string, unknown> {
  if (providerType !== 'posthog_code') return next;
  const prev = (previous ?? {}) as Record<string, unknown>;
  const remoteTaskId = prev.posthogTaskId;
  if (typeof remoteTaskId !== 'string' || !remoteTaskId) return next;
  return {
    ...next,
    posthogTaskId: remoteTaskId,
    ...(prev.posthogProjectId === undefined ? {} : { posthogProjectId: prev.posthogProjectId }),
    ...(prev.posthogHost === undefined ? {} : { posthogHost: prev.posthogHost }),
  };
}

/** The metadata a freshly dispatched task carries, shared by both paths. */
async function buildTaskMetadata(
  input: CreateCloudTaskInput,
  now: Date
): Promise<Record<string, unknown>> {
  const db = getDbClient();
  // Stash cloud overrides (model / runtime adapter) on metadata — the
  // provider reads them at dispatch.
  const metadata: Record<string, unknown> = {};
  if (input.runtimeAdapter) metadata.runtimeAdapter = input.runtimeAdapter;
  if (input.model) metadata.model = input.model;
  // Written here rather than only on the insert path, because this function runs
  // on the REDISPATCH path too: a reused task row (findReusableTask matches on
  // (workspace, PR, type)) must carry the link to the run that is happening now,
  // not the one that happened last week.
  if (input.workflow) metadata.workflow = input.workflow;
  if (input.loop) metadata.loop = input.loop;
  if (input.codeReview) metadata.codeReview = input.codeReview;
  if (input.source) metadata.source = input.source;
  if (input.internetAccess) metadata.internetAccess = true;
  if (await ciParkApplies(input)) metadata.ciPark = true;
  if (input.skill) {
    metadata.skill = input.skill;
    // Best-effort usage bump for the picker's "frequently used" ordering —
    // never blocks or fails task creation.
    // Off the request scope, because it can settle after the request ends.
    void runWithoutScope(() => bumpSkillUsage(input.workspaceId, input.skill!.key)).catch((err) => {
      console.warn('[taskCreate] failed to bump skill usage:', err);
    });
  }

  // When started FROM a PR, stash a pullRequest pointer up front so the task
  // screen renders its PR pill immediately.
  if (input.pullRequestId) {
    const prRows = await db
      .select()
      .from(pullRequestsTable)
      .where(and(
        eq(pullRequestsTable.id, input.pullRequestId),
        eq(pullRequestsTable.workspaceId, input.workspaceId),
        eq(pullRequestsTable.repositoryId, input.repositoryId),
      ))
      .limit(1);
    const prRow = prRows[0];
    if (prRow && prRow.workspaceId === input.workspaceId) {
      metadata.pullRequest = {
        id: prRow.id,
        number: prRow.number,
        url: (prRow.lastSummary as { url?: string } | null)?.url ?? '',
        createdAt: now.toISOString(),
      };
    }
  }
  return metadata;
}

/**
 * Whether this run may park while CI runs (the `ci-park` flag). Asked once,
 * here, and stamped on the task: a run keeps the posture it started with, and
 * the executor and the poller read only the stamp. Only a fix run on Talyn
 * Fleet can park, because only the fleet can suspend a box and give it the
 * next prompt in the same checkout.
 */
async function ciParkApplies(input: CreateCloudTaskInput): Promise<boolean> {
  if (input.type !== 'pr_response' || !input.pullRequestId) return false;
  if ((await providerTypeFor(input.assignedEnvironmentId)) !== 'selfhosted') return false;
  return (await workspaceHasFeature('ciPark', input.workspaceId)).enabled;
}

/**
 * Re-arm a finished task for another run at the same PR, instead of inserting
 * a new one. Keeps ONE task per (PR, type) in Talyn and — via the carried
 * remote handle — one session per PR at the provider, with the repeat runs
 * hanging off it rather than cluttering the list as separate sessions.
 *
 * The row is reset to what a brand-new task looks like: the new prompt, back
 * to `queued`, and the previous run's output cleared. The transcript goes with
 * it — it is this table's large jsonb column, so accumulating every run's
 * would grow one row without bound, and the provider keeps the older runs.
 */
async function redispatchCloudTask(
  existing: { id: string; metadata: unknown },
  input: CreateCloudTaskInput
): Promise<typeof tasksTable.$inferSelect> {
  const db = getDbClient();
  const now = new Date();
  const providerType = await providerTypeFor(input.assignedEnvironmentId);
  const metadata = carryRemoteHandle(
    existing.metadata,
    {
      ...(await buildTaskMetadata(input, now)),
      // Which run of this row this is. A provider that derives its remote id
      // from the task id needs it to tell this run from the last: the fleet
      // does exactly that, and its create is idempotent on the id, so without
      // a counter a reused task was handed back its PREVIOUS (already
      // finished) sandbox and settled the instant it started.
      runAttempt: previousRunAttempt(existing.metadata) + 1,
    },
    providerType
  );

  await db
    .update(tasksTable)
    .set({
      status: 'queued',
      priority: input.priority || 'medium',
      title: input.title,
      description: input.description,
      prompt: input.prompt ?? null,
      repositoryId: input.repositoryId,
      assignedEnvironmentId: input.assignedEnvironmentId ?? null,
      metadata,
      transcript: null,
      result: null,
      branch: null,
      completedAt: null,
      // Bumped, not preserved. The task list is ordered by `created_at DESC`
      // (it is also the keyset cursor), so a reused row would sit wherever its
      // FIRST run landed — start a fix run on a week-old PR task and it would
      // appear a week down the list. The row now stands for the run it is
      // currently carrying, so this is when that run was queued.
      createdAt: now,
      updatedAt: now,
    })
    .where(eq(tasksTable.id, existing.id));

  // Same reverse link the insert path writes — the previous run may have been
  // superseded on the PR row by a task at another PR.
  if (input.pullRequestId) {
    await attachTaskToPullRequestRow({
      workspaceId: input.workspaceId,
      pullRequestId: input.pullRequestId,
      taskId: existing.id,
    }).catch((err) => {
      console.error('[taskCreate] failed to link task to PR:', err);
    });
  }

  const rows = await db
    .select()
    .from(tasksTable)
    .where(eq(tasksTable.id, existing.id))
    .limit(1);
  const task = rowToTask(rows[0]);

  // BOTH events, and in this order. `task:created` is what puts the task in
  // front of a client that never had it (or has pruned it), but the desktop
  // store's addTask is idempotent by id and SKIPS a task it already holds —
  // so on its own it would leave an existing client showing the finished
  // previous run. The update is what refreshes those, `transcript: []`
  // included, so the old run's log is dropped rather than shown under the
  // new one.
  emitTaskCreated(input.workspaceId, task);
  emitTaskUpdate(input.workspaceId, existing.id, {
    ...task,
    transcript: [],
    // Explicit nulls, because the stores DEEP-MERGE `metadata` on a task
    // update (a partial poller patch must not drop the provider marker). A
    // key we simply left out would therefore be kept from the previous run,
    // so the task screen would go on offering a "view run" link pointing at
    // the run that already finished. Only the scalars can be cleared this
    // way; a stale `cloudTask` survives its own sub-merge until the dispatch
    // writes the new remote ids over it moments later.
    metadata: {
      ...(task.metadata ?? {}),
      posthogRunId: null,
      posthogStatus: null,
      posthogLogUrl: null,
      posthogPrUrl: null,
      posthogModel: null,
    },
  });

  return rows[0];
}

async function insertCloudTask(
  input: CreateCloudTaskInput
): Promise<typeof tasksTable.$inferSelect> {
  const db = getDbClient();
  const id = uuid();
  const now = new Date();
  const initialMetadata = await buildTaskMetadata(input, now);

  await db.insert(tasksTable).values({
    id,
    workspaceId: input.workspaceId,
    type: input.type,
    // Auto-enqueue on create — the cloud scheduler picks up `queued` tasks
    // on its next tick.
    status: 'queued',
    title: input.title,
    description: input.description,
    prompt: input.prompt ?? null,
    priority: input.priority || 'medium',
    repositoryId: input.repositoryId,
    // The authoritative PR link, written with the row rather than by the
    // attach call below: that call is best-effort and its failure is swallowed,
    // and a null here would let a second run be dispatched at the same PR.
    pullRequestId: input.pullRequestId ?? null,
    assignedEnvironmentId: input.assignedEnvironmentId ?? null,
    metadata: Object.keys(initialMetadata).length > 0 ? initialMetadata : undefined,
    createdAt: now,
    updatedAt: now,
  });

  // Link the task to the PR it was started from, so the GitHub screen can show
  // a live in-progress indicator that deep-links back to the run.
  if (input.pullRequestId) {
    await attachTaskToPullRequestRow({
      workspaceId: input.workspaceId,
      pullRequestId: input.pullRequestId,
      taskId: id,
    }).catch((err) => {
      console.error('[taskCreate] failed to link task to PR:', err);
    });
  }

  const rows = await db
    .select()
    .from(tasksTable)
    .where(eq(tasksTable.id, id))
    .limit(1);

  // Announce the new task so the desktop adds it to the Tasks list live —
  // critical for backend-created tasks (merge-queue / auto-keep fix runs) the
  // desktop never sees otherwise. Deduped by id on the client, so the POST
  // /tasks caller that already added it optimistically is unaffected.
  emitTaskCreated(input.workspaceId, rowToTask(rows[0]));

  return rows[0];
}
