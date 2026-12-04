import { areNotificationsSilenced } from '../lib/notificationSilence';
import { useEffect, useCallback, useState, useRef } from 'react';
import { stopCoderPreview, syncCoderTurn } from '../lib/coderPreview';
import { reconcileLocalArchive } from '../lib/localArchive';
import { isArchivedWorkbench } from '../lib/workbenchActions';
import { api, wsClient } from '../lib/api';
import { prefetchSkills } from '../lib/skillsData';
import { useOnReconnect } from './useOnReconnect';
import {
  useWorkspaceStore,
  onboardingStartedOnThisDevice,
  ACTIVE_STATUS_PARAM,
  HISTORY_STATUS_PARAM,
  HISTORY_TASK_STATUSES,
} from '../stores/workspace';
import type { BillingStatus, Task, TaskStatus, UsageAlertEvent, UsageExhaustedEvent } from '@talyn/shared';
import { maybeHandleBillingLimit, useBillingStore } from '../stores/billing';
import { hasUsageBilling } from '../lib/usageBilling';

/** The usage meter's REST fallback between WS alerts. */
const USAGE_POLL_MS = 5 * 60_000;
import type {
  AgentEvent,
  TaskStatusEvent,
  TaskUpdateEvent,
  TaskEventBroadcast,
  TaskCreatedEvent,
  MergeQueueBlockedEvent,
  MergeQueueReviewWaitEvent,
  AutoKeepNeedsHumanEvent,
  EnvironmentStatusEvent,
  EnvironmentCreatedEvent,
  WorkspaceSettings,
} from '@talyn/shared';
import { workbenchesOffered, type SlackNoticeEvent, type WorkbenchWsPayloads } from '@talyn/shared';
import { toast } from '../stores/toast';
import { notifyMergeQueueReviewWait } from '../lib/mergeQueueReviewWait';
import { trackEvent } from '../lib/analytics';
import { useWorkbenchStore, wellFormedEvents } from '../stores/workbenches';
import { pruneBackground, reconcileBackground, useSessionBackgroundStore } from '../stores/sessionBackground';
import { reconcileWorkbenches } from '../lib/workbenchData';
import { installWorkbenchNotifications, toastPullRequestFailures } from '../lib/workbenchNotify';
import { installDeskPresence } from '../lib/deskPresence';
import { handleSlackNotice, loadSlackPending } from '../lib/slackNotices';
import { getLocalController } from '../lib/localWorkbench';

// ---------------------------------------------------------------------------
// task:event coalescing
//
// A running agent emits a `task:event` per stream-json event — during a
// turn that's dozens per second. The naive handler did an O(n) dedup +
// O(n log n) re-sort of the whole transcript AND triggered a full React
// re-render *per event*. On a long transcript that's O(n²) work plus a
// re-render storm, which is the single biggest source of the "task screen
// feels sluggish" complaint.
//
// Instead we buffer incoming events per task and flush once per frame:
// one merge, one store write, one re-render — no matter how many events
// arrived in that window. Append is the hot path (events almost always
// arrive in order), so we only re-sort when we actually detect an
// out-of-order seq.
// ---------------------------------------------------------------------------

let pendingTaskEvents = new Map<string, AgentEvent[]>();
let taskEventFlushTimer: number | null = null;

/**
 * Merge new events into a task's transcript in the store, deduping on `seq`
 * (reconnects/backfills can replay) and re-sorting only when seqs actually
 * arrive out of order. Shared by the live `task:event` flush and the
 * on-open transcript hydration (TaskTerminal). No-op if nothing changed.
 */
export function mergeTaskTranscript(taskId: string, incoming: AgentEvent[]): void {
  if (incoming.length === 0) return;
  const store = useWorkspaceStore.getState();
  const task = store.tasks.find((t) => t.id === taskId);
  if (!task) return;
  const existing = task.transcript ?? [];
  const seen = new Set(existing.map((e) => e.seq));
  const merged = existing.slice();
  let changed = false;
  for (const ev of incoming) {
    if (seen.has(ev.seq)) continue; // reconnects can replay events
    seen.add(ev.seq);
    merged.push(ev);
    changed = true;
  }
  if (!changed) return;
  // Cheap ordered-check; only pay for a sort when seqs actually arrived
  // out of order (rare — happens across WS reconnects).
  let ordered = true;
  for (let i = 1; i < merged.length; i++) {
    if (merged[i].seq < merged[i - 1].seq) {
      ordered = false;
      break;
    }
  }
  if (!ordered) merged.sort((a, b) => a.seq - b.seq);
  store.updateTask(taskId, { transcript: merged });
}

function flushTaskEvents() {
  taskEventFlushTimer = null;
  if (pendingTaskEvents.size === 0) return;
  // Swap the buffer for a fresh Map up front so events arriving mid-flush
  // queue cleanly for the next frame rather than being dropped. NOTE: this
  // must reassign, not `.clear()` — clearing the same Map `batch` points at
  // would empty it before we iterate and silently drop every event.
  const batch = pendingTaskEvents;
  pendingTaskEvents = new Map();

  for (const [taskId, incoming] of batch) {
    mergeTaskTranscript(taskId, incoming);
  }
}

function scheduleTaskEventFlush() {
  if (taskEventFlushTimer !== null) return;
  // ~1 frame. setTimeout (not rAF) so it still flushes when the window is
  // backgrounded — a continuous-build run shouldn't silently stall its
  // transcript just because the user tabbed away.
  taskEventFlushTimer = window.setTimeout(flushTaskEvents, 40);
}

// ---------------------------------------------------------------------------
// workbench:event coalescing — the same shape as task:event above. A running
// workbench turn emits an event per stream-json line, so the broadcasts are
// buffered per chat and merged once per ~frame (dedup + ordering happen in
// the store's mergeWorkbenchEvents).
// ---------------------------------------------------------------------------

let pendingWorkbenchEvents = new Map<string, WorkbenchWsPayloads['workbench:event']['events']>();
let workbenchEventFlushTimer: number | null = null;

function flushWorkbenchEvents() {
  workbenchEventFlushTimer = null;
  if (pendingWorkbenchEvents.size === 0) return;
  // Reassign, never clear: see flushTaskEvents.
  const batch = pendingWorkbenchEvents;
  pendingWorkbenchEvents = new Map();
  const store = useWorkbenchStore.getState();
  for (const [chatId, events] of batch) store.appendEvents(chatId, events);
}

function scheduleWorkbenchEventFlush() {
  if (workbenchEventFlushTimer !== null) return;
  workbenchEventFlushTimer = window.setTimeout(flushWorkbenchEvents, 40);
}

// How many finished-history tasks to fetch per page (initial load + each
// infinite-scroll "load more"). Active tasks are always fetched in full.
export const TASK_HISTORY_PAGE_SIZE = 30;

const HISTORY_STATUS_SET = new Set<string>(HISTORY_TASK_STATUSES);

/**
 * Load a workspace's task working set: EVERY active task (pending/queued/
 * in_progress — few and always relevant) plus the first page of finished
 * history (completed/failed/cancelled, newest first). Returns the combined
 * list and whether more history exists beyond this page. The two fetches are
 * independent, so they run in parallel.
 */
async function fetchInitialTasks(
  workspaceId: string,
): Promise<{ tasks: Task[]; hasMore: boolean; historyTotal: number | null }> {
  const [active, history, total] = await Promise.all([
    api.tasks.list({ workspaceId, status: ACTIVE_STATUS_PARAM }),
    api.tasks.list({
      workspaceId,
      status: HISTORY_STATUS_PARAM,
      limit: TASK_HISTORY_PAGE_SIZE,
    }),
    // The denominator for the queue's "COMPLETED n/total". A failure here must
    // not fail the task load — the header falls back to the loaded count.
    api.tasks
      .count({ workspaceId, status: HISTORY_STATUS_PARAM })
      .then((r) => r.total)
      .catch(() => null),
  ]);
  return {
    tasks: [...active, ...history],
    hasMore: history.length === TASK_HISTORY_PAGE_SIZE,
    historyTotal: total,
  };
}

/**
 * Re-count the finished history. The total drifts during a session — a run
 * finishes, a task is deleted — and this is what pulls it straight again.
 *
 * Cheap enough to call on those events: it is a COUNT over one owner's rows
 * and answers a single integer. Best-effort; a failure leaves the last known
 * total in place rather than blanking a number the user is looking at.
 */
export async function refreshTaskHistoryTotal(): Promise<void> {
  const store = useWorkspaceStore.getState();
  const workspaceId = store.currentWorkspaceId;
  if (!workspaceId) return;
  try {
    const { total } = await api.tasks.count({
      workspaceId,
      status: HISTORY_STATUS_PARAM,
    });
    // Guard against the user having switched workspace mid-flight.
    if (useWorkspaceStore.getState().currentWorkspaceId === workspaceId) {
      useWorkspaceStore.getState().setTasksHistoryTotal(total);
    }
  } catch {
    // Keep the previous total.
  }
}

/**
 * Refetch the active workspace's task list and reconcile it into the store.
 * WS broadcasts are fire-and-forget to currently-open sockets only, so any
 * status change (e.g. a cloud run auto-finalising) that lands while the app is
 * asleep / disconnected is lost. Run this on reconnect to catch those up.
 *
 * Only fetches active tasks + the first history page (not the whole table) —
 * reconcileTasks keeps already-loaded older history, so pagination survives a
 * reconnect.
 */
async function reconcileTasksFromServer(): Promise<void> {
  const store = useWorkspaceStore.getState();
  const workspaceId = store.currentWorkspaceId;
  if (!workspaceId) return;
  try {
    const { tasks, hasMore, historyTotal } = await fetchInitialTasks(workspaceId);
    store.reconcileTasks(tasks, workspaceId);
    // Only relax hasMore→false; if the user had already paged past the first
    // page, keep their "more available" state rather than resetting it.
    if (!hasMore) store.setTasksHasMore(false);
    if (historyTotal !== null) store.setTasksHistoryTotal(historyTotal);
  } catch (err) {
    console.error('Failed to reconcile tasks after reconnect:', err);
  }
}

/**
 * Infinite-scroll "load more": fetch the next page of finished history older
 * than the oldest history task currently loaded, and append it. Guards against
 * concurrent calls (scroll fires repeatedly) and stops once exhausted.
 */
export async function loadMoreTasks(): Promise<void> {
  const store = useWorkspaceStore.getState();
  const workspaceId = store.currentWorkspaceId;
  if (!workspaceId || store.tasksLoadingMore || !store.tasksHasMore) return;

  // Cursor = the oldest loaded history task's createdAt for this workspace.
  let before: string | undefined;
  for (const t of store.tasks) {
    if (t.workspaceId !== workspaceId || !HISTORY_STATUS_SET.has(t.status)) continue;
    if (before === undefined || t.createdAt < before) before = t.createdAt;
  }

  store.setTasksLoadingMore(true);
  try {
    const older = await api.tasks.list({
      workspaceId,
      status: HISTORY_STATUS_PARAM,
      limit: TASK_HISTORY_PAGE_SIZE,
      before,
    });
    useWorkspaceStore.getState().appendOlderTasks(older);
    useWorkspaceStore.getState().setTasksHasMore(older.length === TASK_HISTORY_PAGE_SIZE);
    // Re-count while the user is looking at the number — paging is exactly
    // when a stale total is most visible.
    void refreshTaskHistoryTotal();
  } catch (err) {
    console.error('Failed to load more tasks:', err);
  } finally {
    useWorkspaceStore.getState().setTasksLoadingMore(false);
  }
}

/**
 * Refetch the environment list on reconnect. Environments only change via
 * `environment:created` / `environment:status` events (e.g. a provider env
 * auto-provisioned while we were offline), so missed broadcasts otherwise
 * leave the list stale until a full reload.
 */
async function reconcileEnvironmentsFromServer(): Promise<void> {
  try {
    const environments = await api.environments.list();
    useWorkspaceStore.getState().setEnvironments(environments);
  } catch (err) {
    console.error('Failed to reconcile environments after reconnect:', err);
  }
}

/**
 * Hook to initialize API connection and real-time updates
 */
export function useApiConnection() {
  const {
    currentWorkspaceId,
    updateTask,
    updateEnvironment,
    addEnvironment,
  } = useWorkspaceStore();

  // Desk presence: phone pushes wait while the person uses this computer.
  // Declared before the connect effect so its cleanup sends `away` while the
  // socket is still open.
  useEffect(() => installDeskPresence(), []);

  // Connect to WebSocket on mount. `connect()` is async because it needs
  // to fetch the auth token before opening the socket.
  useEffect(() => {
    // Declared before the first subscribe: the server sends thread rows only to a client that can show them.
    wsClient.setCapabilities(['threads']);
    void wsClient.connect();
    return () => {
      wsClient.disconnect();
    };
  }, []);

  // Subscribe to current workspace
  useEffect(() => {
    if (currentWorkspaceId) {
      wsClient.subscribe(currentWorkspaceId);
      return () => {
        wsClient.unsubscribe(currentWorkspaceId);
      };
    }
  }, [currentWorkspaceId]);

  // Reconnect catch-up: WS broadcasts that fired while we were offline are
  // gone (fire-and-forget to open sockets only). On reconnect, refetch the
  // task + environment lists to reconcile any changes we missed. The first
  // connect is covered by useInitialDataLoad.
  useOnReconnect(() => {
    void reconcileBackground(useWorkbenchStore.getState().workbenches);
    void reconcileTasksFromServer();
    void reconcileEnvironmentsFromServer();
    void useBillingStore.getState().refresh();
    // Workbench broadcasts missed while offline: re-list, and fetch any events
    // past the last seq held for chats whose history is open.
    const workbenchWorkspace = useWorkbenchStore.getState().workspaceId;
    if (workbenchWorkspace && workbenchWorkspace === useWorkspaceStore.getState().currentWorkspaceId) {
      void reconcileWorkbenches(workbenchWorkspace).then(() => {
        pruneBackground(useWorkbenchStore.getState().workbenches);
        getLocalController()?.resetInterruptedTurns();
      });
    }
    if (workbenchesOffered(useWorkspaceStore.getState().features)) void loadSlackPending();
  });

  // Slack requests waiting for a repository, once the sessions UI is on.
  const sessionsOffered = useWorkspaceStore((s) => workbenchesOffered(s.features));
  useEffect(() => {
    if (sessionsOffered) void loadSlackPending();
  }, [sessionsOffered]);

  // Billing snapshot: fetch once on mount, and re-fetch on window focus —
  // the backstop for plan changes made in the browser (checkout / portal)
  // while the WS was down.
  //
  // With usage billing the snapshot also carries the box-hours meter, which
  // moves while the app sits open. The WS alerts cover the thresholds; this
  // slow poll is the fallback between them, and only while the window is
  // visible and the backend actually sends usage (an older backend has
  // nothing that moves, so it is never polled).
  useEffect(() => {
    const refresh = () => void useBillingStore.getState().refresh();
    refresh();
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    const poll = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (!hasUsageBilling(useBillingStore.getState().status)) return;
      refresh();
    }, USAGE_POLL_MS);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(poll);
      useBillingStore.getState().stopCheckoutPollBurst();
    };
  }, []);

  // Handle WebSocket events
  useEffect(() => {
    const unsubscribers: (() => void)[] = [];

    // Task deletions — single source of truth for dropping a task
    // from the local store. `useTaskActions.deleteTask` also calls
    // the store directly as an optimistic step, but this is the
    // authoritative signal (handles multi-client + scheduler-side
    // cleanups consistently).
    unsubscribers.push(
      wsClient.on<{ taskId: string }>('task:deleted', (payload) => {
        useWorkspaceStore.getState().removeTask(payload.taskId);
        void refreshTaskHistoryTotal();
      })
    );

    // Newly-created tasks — the authoritative signal for tasks created on the
    // backend (merge-queue / auto-keep fix runs) that the desktop never created
    // itself. Deduped by id so the optimistic add from useTaskActions.createTask
    // doesn't double it.
    unsubscribers.push(
      wsClient.on<TaskCreatedEvent>('task:created', (payload) => {
        const store = useWorkspaceStore.getState();
        if (!store.tasks.some((t) => t.id === payload.task.id)) {
          store.addTask(payload.task);
        }
      })
    );

    // Task status updates
    unsubscribers.push(
      wsClient.on<TaskStatusEvent>('task:status', (payload) => {
        updateTask(payload.taskId, {
          status: payload.status,
          result: payload.result,
          // Replace (or clear) the completion time, so a reused task does not
          // keep its previous run's. Older backends do not send the key.
          ...('completedAt' in payload ? { completedAt: payload.completedAt ?? undefined } : {}),
        });
        // A run that just ended grew the history by one. Only on the crossing
        // into a terminal status, so an in_progress heartbeat does not put a
        // count request behind every transcript update.
        if (HISTORY_STATUS_SET.has(payload.status)) {
          void refreshTaskHistoryTotal();
        }
      })
    );

    // Arbitrary task field updates — currently fires when the async
    // title refiner completes, but the shape is general.
    unsubscribers.push(
      wsClient.on<TaskUpdateEvent>('task:update', (payload) => {
        updateTask(payload.taskId, payload.updates);
      })
    );

    // Structured-renderer events (stream-json). Buffered per task and
    // flushed once per frame (see scheduleTaskEventFlush) — dedup on
    // `seq` and out-of-order resolution happen in the flush.
    unsubscribers.push(
      wsClient.on<TaskEventBroadcast>('task:event', (payload) => {
        const buf = pendingTaskEvents.get(payload.taskId);
        if (buf) buf.push(payload.event);
        else pendingTaskEvents.set(payload.taskId, [payload.event]);
        scheduleTaskEventFlush();
      })
    );

    // Environment status updates
    unsubscribers.push(
      wsClient.on<EnvironmentStatusEvent>('environment:status', (payload) => {
        updateEnvironment(payload.environmentId, {
          status: payload.status,
          error: payload.error,
        });
      })
    );

    // New environments (e.g. PostHog Code auto-provisioned on integration
    // connect) — add to the store live so they appear without a restart.
    unsubscribers.push(
      wsClient.on<EnvironmentCreatedEvent>('environment:created', (payload) => {
        addEnvironment(payload.environment);
      })
    );

    // A merge-queue PR exhausted its auto-fix retries and now needs a human.
    // This is a top-level (not panel-scoped) listener so the notification
    // fires regardless of which panel is open. Fire-once on the backend's
    // transition signal — see notifyMergeQueueBlocked.
    unsubscribers.push(
      wsClient.on<MergeQueueBlockedEvent>('merge_queue:blocked', (payload) => {
        notifyMergeQueueBlocked(payload);
      })
    );

    unsubscribers.push(
      wsClient.on<MergeQueueReviewWaitEvent>('merge_queue:review_wait', (payload) => {
        notifyMergeQueueReviewWait(payload, getMergeBlockedNotifyEnabled());
      })
    );

    // The auto-keep watcher stood down because the run asked for a person.
    // Same fire-once shape, deliberately different words: nothing was given
    // up on, and Talyn picks the PR back up by itself once the blockers move.
    unsubscribers.push(
      wsClient.on<AutoKeepNeedsHumanEvent>('auto_keep:needs_human', (payload) => {
        notifyAutoKeepNeedsHuman(payload);
      })
    );

    // Workbenches. Rows and chats are upserted whole; a broadcast for another
    // workspace is dropped by the store. Transcript events are buffered and
    // merged once per frame, exactly like task:event.
    unsubscribers.push(
      wsClient.on<WorkbenchWsPayloads['workbench:updated']>('workbench:updated', (payload) => {
        if (isArchivedWorkbench(payload.workbench)) useSessionBackgroundStore.getState().clear(payload.workbench.id);
        if (isArchivedWorkbench(payload.workbench)) stopCoderPreview(payload.workbench.id);
        const store = useWorkbenchStore.getState();
        store.upsertWorkbench(payload.workbench);
        void reconcileLocalArchive(payload.workbench).catch(console.error);
        // The row embeds its open chats; replacing the list is what makes a closed chat disappear.
        const embedded = payload.workbench.chats;
        if (embedded) {
          // Upsert (keeps the running-to-idle notification), then drop the chats the row no longer lists.
          for (const c of embedded) store.upsertChat(c);
          const open = new Set(embedded.map((c) => c.id));
          const current = useWorkbenchStore.getState().chats[payload.workbench.id] ?? [];
          if (current.some((c) => !open.has(c.id))) store.setChats(payload.workbench.id, current.filter((c) => open.has(c.id)));
        }
      }),
      wsClient.on<WorkbenchWsPayloads['workbench:deleted']>('workbench:deleted', (payload) => {
        stopCoderPreview(payload.id);
        useWorkbenchStore.getState().removeWorkbench(payload.id);
        useSessionBackgroundStore.getState().clear(payload.id);
      }),
      wsClient.on<WorkbenchWsPayloads['workbench:chat']>('workbench:chat', (payload) => {
        useWorkbenchStore.getState().upsertChat(payload.chat);
      }),
      wsClient.on<WorkbenchWsPayloads['workbench:event']>('workbench:event', (payload) => {
        const events = wellFormedEvents(payload.events);
        if (events.length === 0) return;
        toastPullRequestFailures(payload.chatId, events);
        syncCoderTurn(payload.chatId, events);
        const buf = pendingWorkbenchEvents.get(payload.chatId);
        if (buf) buf.push(...events);
        else pendingWorkbenchEvents.set(payload.chatId, events);
        scheduleWorkbenchEventFlush();
      }),
      wsClient.on<WorkbenchWsPayloads['workbench:script']>('workbench:script', (payload) => {
        useWorkbenchStore.getState().appendScriptFrame(payload);
      }),
      wsClient.on<WorkbenchWsPayloads['workbench:background']>('workbench:background', (payload) => {
        const workbench = useWorkbenchStore.getState().workbenches[payload.workbenchId];
        if (!workbench || isArchivedWorkbench(workbench)) return;
        useSessionBackgroundStore.getState().applyBackground(payload);
      })
    );
    unsubscribers.push(installWorkbenchNotifications());
    // Slack requests that need a person. The event is not replayed, so the
    // list is also fetched on mount and after a reconnect.
    unsubscribers.push(
      wsClient.on<SlackNoticeEvent>('slack:notice', (payload) => {
        if (workbenchesOffered(useWorkspaceStore.getState().features)) handleSlackNotice(payload);
      })
    );
    // The local runtime's turn stream must be heard even while the panel is
    // closed, or a turn that ends in the background never reports its end.
    getLocalController();

    // Plan changes (Polar webhook applied server-side). Per-user event; also
    // ends the post-checkout poll burst early via setStatus.
    unsubscribers.push(
      wsClient.on<BillingStatus>('subscription:updated', (payload) => {
        useBillingStore.getState().setStatus(payload);
      }),
      // Usage billing: 50/80/100% of the included box-hours, and out of hours
      // and credits. Each refreshes the snapshot and says so once per period.
      wsClient.on<UsageAlertEvent>('billing:usage_alert', (payload) => {
        useBillingStore.getState().handleUsageAlert(payload);
      }),
      wsClient.on<UsageExhaustedEvent>('billing:exhausted', (payload) => {
        useBillingStore.getState().handleExhausted(payload);
      })
    );

    return () => {
      unsubscribers.forEach((unsub) => unsub());
      // Drain any buffered transcript events before tearing down so a
      // teardown mid-burst doesn't drop the tail of a turn.
      if (taskEventFlushTimer !== null) {
        window.clearTimeout(taskEventFlushTimer);
        flushTaskEvents();
      }
      if (workbenchEventFlushTimer !== null) {
        window.clearTimeout(workbenchEventFlushTimer);
        flushWorkbenchEvents();
      }
    };
  }, [updateTask, updateEnvironment, addEnvironment]);
}

/**
 * Hook to load initial data
 */
export function useInitialDataLoad() {
  const {
    currentWorkspaceId,
    setCurrentWorkspace,
    setWorkspaces,
    setEnvironments,
    setTasks,
    setTasksHasMore,
    setTasksHistoryTotal,
    setRepositories,
    setOnboardingComplete,
  } = useWorkspaceStore();
  const [loaded, setLoaded] = useState(false);
  // The onboarding migration must reflect whether the user already had
  // workspaces when this session started — not whether the wizard's step 1
  // just created one. So we only evaluate it on the very first load
  // (loadData re-runs when the active workspace changes).
  const migrationCheckedRef = useRef(false);

  const loadData = useCallback(async () => {
    try {
      // Load workspaces and environments (global)
      const [workspaces, environments] = await Promise.all([
        api.workspaces.list(),
        api.environments.list(),
      ]);

      // Has this user been through onboarding? `onboardingComplete` is
      // per-device localStorage, so a returning user on a new machine (or from
      // before the flag shipped) needs to be recognised from server state, and
      // this is the only place holding the fetched list.
      //
      // The signal is a GITHUB CONNECTION, not `workspaces.length > 0`. The
      // backend now bootstraps a workspace for every owner
      // (services/workspaceBootstrap.ts), so a row exists ten seconds after
      // signup and its presence says nothing about setup — keying off it would
      // skip the wizard for every new user, including the REQUIRED GitHub step,
      // and strand them in an app that cannot see any PRs. Connecting GitHub is
      // the one thing the wizard insists on, so it is the honest evidence that
      // it was completed.
      //
      // Only evaluated on the very first load: `loadData` re-runs when the
      // active workspace changes, and connecting GitHub mid-wizard must not
      // retroactively decide the user was already onboarded.
      // Nor may a reload mid-wizard: a device that has shown the wizard resumes
      // it (see onboardingStartedOnThisDevice).
      if (!migrationCheckedRef.current) {
        migrationCheckedRef.current = true;
        const onboarded = useWorkspaceStore.getState().onboardingComplete;
        const githubConnected = workspaces.some((w) => !!w.integrations?.github);
        if (githubConnected && !onboarded && !onboardingStartedOnThisDevice()) {
          setOnboardingComplete(true);
        } else if (!githubConnected && onboarded) {
          // The inverse: a persisted flag says "onboarded" but the server has
          // no GitHub connection (fresh DB, a backend switch, or a disconnect).
          // Without this the user lands in a MainLayout that can never show a
          // PR, with the connect flow buried in Settings. Re-run the wizard.
          setOnboardingComplete(false);
        }
      }

      // Cloud-provider env markers are auto-provisioned by the backend
      // when a provider is connected (Settings → Integrations) — the
      // desktop never creates one.

      setWorkspaces(workspaces);
      setEnvironments(environments);

      // Honor the persisted selection if it still exists; otherwise fall
      // back to the first workspace (e.g. the stored one was deleted).
      let activeWorkspaceId = currentWorkspaceId;
      const stillExists =
        !!activeWorkspaceId && workspaces.some((w) => w.id === activeWorkspaceId);
      if (!stillExists && workspaces.length > 0) {
        activeWorkspaceId = workspaces[0].id;
        setCurrentWorkspace(activeWorkspaceId);
        console.log('Selected workspace:', workspaces[0].name);
      } else if (!stillExists && activeWorkspaceId) {
        // The persisted workspace is gone and there's no fallback — clear it,
        // or every per-workspace fetch 404s against the stale id ("workspace
        // not found" everywhere).
        activeWorkspaceId = null;
        setCurrentWorkspace(null);
      }

      // Load workspace-specific data. Tasks come as active (all) + the first
      // page of finished history; the queue panel lazy-loads older history.
      if (activeWorkspaceId) {
        const [taskPage, repositories] = await Promise.all([
          fetchInitialTasks(activeWorkspaceId),
          api.repositories.list(activeWorkspaceId).catch(() => []), // May not exist
        ]);

        setTasks(taskPage.tasks);
        setTasksHasMore(taskPage.hasMore);
        setTasksHistoryTotal(taskPage.historyTotal);
        setRepositories(repositories);

        // Warm the skills cache (local + per-repo discovery) so the per-PR
        // skill picker opens instantly populated. Fire-and-forget.
        void prefetchSkills(
          activeWorkspaceId,
          repositories.map((r) => r.id)
        ).catch(() => {});
      }
    } catch (err) {
      console.error('Failed to load initial data:', err);
    } finally {
      setLoaded(true);
    }
  }, [
    currentWorkspaceId,
    setCurrentWorkspace,
    setWorkspaces,
    setEnvironments,
    setTasks,
    setTasksHasMore,
    setTasksHistoryTotal,
    setRepositories,
    setOnboardingComplete,
  ]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  return { reload: loadData, loaded };
}

/**
 * Hook for task actions
 */
export function useTaskActions() {
  // Actions only. A bare `useWorkspaceStore()` re-rendered every caller (each
  // GitHub page among them) on every task update.
  const addTask = useWorkspaceStore((s) => s.addTask);
  const updateTask = useWorkspaceStore((s) => s.updateTask);
  const removeTask = useWorkspaceStore((s) => s.removeTask);

  const createTask = useCallback(
    async (data: Parameters<typeof api.tasks.create>[0]) => {
      let task;
      try {
        task = await api.tasks.create(data);
      } catch (err) {
        // Free-plan limit → upgrade modal; still rethrow so the calling
        // surface shows its inline error too.
        maybeHandleBillingLimit(err, 'task_create');
        throw err;
      }
      trackEvent('task_created', {
        task_type: data.type,
        model: data.model,
        runtime_adapter: data.runtimeAdapter,
        from_pr: Boolean(data.pullRequestId),
      });
      addTask(task);
      return task;
    },
    [addTask]
  );

  const updateTaskStatus = useCallback(
    async (taskId: string, status: TaskStatus) => {
      try {
        const task = await api.tasks.update(taskId, { status });
        updateTask(taskId, task);
        return task;
      } catch (err) {
        maybeHandleBillingLimit(err, 'task_requeue'); // re-queueing via PATCH is gated too
        throw err;
      }
    },
    [updateTask]
  );

  const cancelTask = useCallback(
    async (taskId: string) => {
      const task = await api.tasks.update(taskId, { status: 'cancelled' });
      trackEvent('task_cancelled', { task_type: task.type });
      updateTask(taskId, task);
      return task;
    },
    [updateTask]
  );

  const retryTask = useCallback(
    async (taskId: string) => {
      let task;
      try {
        task = await api.tasks.retry(taskId);
      } catch (err) {
        maybeHandleBillingLimit(err, 'task_retry');
        throw err;
      }
      trackEvent('task_retried', { task_type: task.type });
      updateTask(taskId, task);
      return task;
    },
    [updateTask]
  );

  // Task execution control
  const startTask = useCallback(
    async (taskId: string) => {
      let task;
      try {
        task = await api.tasks.start(taskId);
      } catch (err) {
        maybeHandleBillingLimit(err, 'task_start');
        throw err;
      }
      trackEvent('task_started_manually', { task_type: task.type });
      updateTask(taskId, task);
      return task;
    },
    [updateTask]
  );

  const stopTask = useCallback(
    async (taskId: string) => {
      const task = await api.tasks.stop(taskId);
      trackEvent('task_aborted', { task_type: task.type });
      updateTask(taskId, task);
      return task;
    },
    [updateTask]
  );

  const deleteTask = useCallback(
    async (taskId: string) => {
      await api.tasks.delete(taskId);
      trackEvent('task_deleted');
      removeTask(taskId);
    },
    [removeTask]
  );

  return {
    createTask,
    updateTaskStatus,
    cancelTask,
    retryTask,
    startTask,
    stopTask,
    deleteTask,
  };
}

/**
 * Hook for workspace actions
 */
export function useWorkspaceActions() {
  const { setWorkspaces, currentWorkspaceId } = useWorkspaceStore();

  const createWorkspace = useCallback(
    async (data: Parameters<typeof api.workspaces.create>[0]) => {
      const workspace = await api.workspaces.create(data);
      const workspaces = await api.workspaces.list();
      setWorkspaces(workspaces);
      return workspace;
    },
    [setWorkspaces]
  );

  const updateWorkspace = useCallback(
    async (id: string, data: Parameters<typeof api.workspaces.update>[1]) => {
      const workspace = await api.workspaces.update(id, data);
      const workspaces = await api.workspaces.list();
      setWorkspaces(workspaces);
      return workspace;
    },
    [setWorkspaces]
  );

  const deleteWorkspace = useCallback(
    async (id: string) => {
      await api.workspaces.delete(id);
      const workspaces = await api.workspaces.list();
      setWorkspaces(workspaces);
    },
    [setWorkspaces]
  );

  const updateCurrentWorkspaceSettings = useCallback(
    async (settings: Partial<WorkspaceSettings>) => {
      if (!currentWorkspaceId) return null;
      // Cast is safe because backend merges partial settings with existing values
      const workspace = await api.workspaces.update(currentWorkspaceId, {
        settings: settings as WorkspaceSettings,
      });
      const workspaces = await api.workspaces.list();
      setWorkspaces(workspaces);
      return workspace;
    },
    [currentWorkspaceId, setWorkspaces]
  );

  /**
   * Re-fetch the workspace list. Callers trigger this after mutations
   * that change workspace *relations* (e.g., adding/removing a repo)
   * so derived UI like the sidebar's repo count stays in sync.
   */
  const refreshWorkspaces = useCallback(async () => {
    const workspaces = await api.workspaces.list();
    setWorkspaces(workspaces);
  }, [setWorkspaces]);

  return {
    createWorkspace,
    updateWorkspace,
    deleteWorkspace,
    updateCurrentWorkspaceSettings,
    refreshWorkspaces,
  };
}

// ============================================================================
// Notifications
// ============================================================================

const NOTIFY_BLOCKED_KEY = 'fastowl:notify:mergeBlocked';

/** Whether merge-queue-blocked notifications are enabled. Default on. */
export function getMergeBlockedNotifyEnabled(): boolean {
  try {
    const raw = localStorage.getItem(NOTIFY_BLOCKED_KEY);
    return raw === null ? true : raw === 'true';
  } catch {
    return true;
  }
}

/** Persist the merge-queue-blocked notification preference. */
export function setMergeBlockedNotifyEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(NOTIFY_BLOCKED_KEY, enabled ? 'true' : 'false');
  } catch {
    // ignore quota / privacy-mode issues
  }
}

/**
 * A merge-queue PR gave up after its retry budget. Surface it both as an
 * in-app toast (seen while the app is open) and an OS notification (seen when
 * it's backgrounded). Both honour the Settings toggle; the OS path also needs
 * the user to have granted notification permission, requested lazily on first
 * fire. Electron bridges the renderer `Notification` API to the native center.
 */
function notifyMergeQueueBlocked(p: MergeQueueBlockedEvent): void {
  if (!getMergeBlockedNotifyEnabled()) return;

  const ref = `${p.owner}/${p.repo}#${p.number}`;
  const body = `${ref} can't merge — ${p.reason}. Needs manual intervention.`;

  // In-app toast (error variant lingers longer so there's time to read it).
  toast.error('Merge queue blocked', body);

  // OS notification.
  if (areNotificationsSilenced() || typeof Notification === 'undefined') return;
  const fire = () => {
    if (areNotificationsSilenced()) return;
    try {
      const n = new Notification('Talyn — merge queue blocked', { body, silent: false });
      n.onclick = () => {
        try {
          window.focus();
          // Jump to the Merge Queue page, where the blocked PR's amber badge lives.
          useWorkspaceStore.getState().setActivePanel('merge_queue');
        } catch {
          // ignore
        }
      };
    } catch {
      // Permission denied / renderer weirdness — the toast already covered it.
    }
  };
  if (Notification.permission === 'granted') {
    fire();
  } else if (Notification.permission !== 'denied') {
    Notification.requestPermission()
      .then((perm) => {
        if (perm === 'granted') fire();
      })
      .catch(() => {
        // ignore
      });
  }
}

/**
 * The watcher is waiting on the user for one specific PR. Reuses the
 * merge-blocked notification toggle: both answer "tell me when a PR stops
 * moving without me", and a second switch for the same question is a setting
 * nobody can predict the meaning of.
 */
function notifyAutoKeepNeedsHuman(p: AutoKeepNeedsHumanEvent): void {
  if (!getMergeBlockedNotifyEnabled()) return;

  const ref = `${p.owner}/${p.repo}#${p.number}`;
  const body = `${ref} needs you — ${p.reason}`;

  // `info`, not `error`: nothing failed. Someone is being asked for something.
  toast.info('A PR needs you', body);

  if (areNotificationsSilenced() || typeof Notification === 'undefined') return;
  const fire = () => {
    if (areNotificationsSilenced()) return;
    try {
      const n = new Notification('Talyn — a PR needs you', { body, silent: false });
      n.onclick = () => {
        try {
          window.focus();
          // 'my_prs' is where a watched PR lives — the same place the
          // amber "Needs you" chip renders on its row.
          useWorkspaceStore.getState().setActivePanel('my_prs');
        } catch {
          // ignore
        }
      };
    } catch {
      // Permission denied / renderer weirdness — the toast already covered it.
    }
  };
  if (Notification.permission === 'granted') {
    fire();
  } else if (Notification.permission !== 'denied') {
    Notification.requestPermission()
      .then((perm) => {
        if (perm === 'granted') fire();
      })
      .catch(() => {
        // ignore
      });
  }
}
