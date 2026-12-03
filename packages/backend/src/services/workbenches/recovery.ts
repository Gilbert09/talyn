import { stopSandboxScripts } from './scriptStore.js';
import { runWithoutScope } from '../../db/client.js';
import { FleetHibernationLostError, FleetRunNotFoundError } from '../selfHosted/client.js';
import { restoreAgentSession } from './agentBackups.js';
import { emitWorkbenchChat, emitWorkbenchEvents, emitWorkbenchUpdated } from './emit.js';
import { publicWorkbench } from './prLink.js';
import { fleetClientFor, nextSandboxId, recordWorkbenchEvent } from './sandboxRuntime.js';
import { NO_CHECKPOINT_NOTE } from './workCheckpointScripts.js';
import { meterWorkbenchBoxGone } from './usageMeter.js';
import { captureWorkbenchFailed } from './failureAnalytics.js';
import { appendEvents, claimLostWorkbench, failLostWorkbench, listChats, recordBootMetric, rowToChat, updateChat, type WorkbenchRow } from './store.js';

export const SANDBOX_LOST_MESSAGE = 'The sandbox was lost. Talyn is starting a new one.';
/** The message when the session ends in `error` after a loss and no replacement is starting. */
export const SANDBOX_LOST_FAILED_MESSAGE = 'The sandbox was lost. Retry to start a new one.';
/** The note when no checkpoint of the work exists. `recoveryWorkNote` writes the others. */
export const SANDBOX_RESTORED_NOTE = NO_CHECKPOINT_NOTE;

const RETRY_WINDOW_MS = 10 * 60_000;
const attempts = new Map<string, number>();
const recovering = new Map<string, Promise<void>>();

/** Tests start every case with no recent loss. */
export function resetLostRecoveryForTests(): void {
  attempts.clear();
}

/**
 * Before replacing a box, ask the fleet whether it is merely asleep. A
 * `suspended` box (in memory, on disk or hibernated to object storage) is
 * kept, with all its work, and it is NOT resumed: recovery also runs from
 * reads and background work, and only a person's action or a prompt may wake
 * a box. The next exec wakes it (the fleet's `ensureRunning`, or `withWake` in
 * sandboxRuntime.ts for a hibernated box), and a hibernated copy that cannot
 * be restored is replaced then. Only a box the fleet reports as gone, retired
 * or terminal is replaced. An answer that cannot be read keeps the old
 * behaviour: the call that failed already said the box is not there.
 */
async function isSuspended(row: WorkbenchRow & { sandboxId: string }): Promise<boolean> {
  try {
    const client = await fleetClientFor(row.workspaceId, row.fleetHost);
    const { sandbox, terminal, retired } = await client.getSandbox(row.sandboxId);
    return !terminal && !retired && sandbox?.status === 'suspended';
  } catch {
    return false;
  }
}

/** Whether the fleet cannot restore the box's hibernated copy. Recovery treats it as a lost box. */
export function isHibernationLost(err: unknown): err is FleetHibernationLostError {
  return err instanceof FleetHibernationLostError;
}

/** The ids of a box to keep after its hibernated copy is lost: Talyn's id and the fleet's own. */
export function keptSandboxIdsFor(row: Pick<WorkbenchRow, 'sandboxId' | 'settings'>): string[] {
  return [row.sandboxId, row.settings?.fleetSandboxId].filter((id): id is string => !!id);
}

/**
 * Start one replacement for the sandbox that answered as lost. A box whose
 * hibernated copy cannot be restored is replaced the same way, but Talyn keeps
 * the old box: an operator can sometimes recover the copy, and an older fleet
 * build sends the same answer for a transient failure.
 */
export async function recoverLostSandbox(row: WorkbenchRow, err: unknown): Promise<void> {
  if (!(err instanceof FleetRunNotFoundError) || !row.sandboxId) return;
  const pending = recovering.get(row.id);
  if (pending) return pending;
  const sandboxId = row.sandboxId;
  const hibernationLost = isHibernationLost(err);
  const work = runWithoutScope(async () => {
    // A failed resume says the hibernated copy is lost, however the record reads.
    if (!hibernationLost && await isSuspended({ ...row, sandboxId })) {
      recordWorkbenchEvent(row, 'sandbox_kept', `sandbox ${sandboxId} was suspended, not lost; kept it asleep`);
      return;
    }
    await stopSandboxScripts(row.id, sandboxId);
    const now = Date.now();
    if (now - (attempts.get(row.id) ?? 0) < RETRY_WINDOW_MS) {
      const failed = await failLostWorkbench(row.id, sandboxId, 'The sandbox was lost again. Retry this session.');
      if (failed) await meterWorkbenchBoxGone(row, sandboxId, 'vanished');
      if (failed) {
        recordWorkbenchEvent(failed, 'sandbox_lost', `sandbox ${sandboxId} was lost again`, false);
        captureWorkbenchFailed({
          workspaceId: failed.workspaceId,
          workbenchId: failed.id,
          reason: 'sandbox_lost',
          agent: failed.agent,
          requestedModel: failed.model,
          runtime: failed.runtime,
          kind: failed.kind,
          message: failed.statusMessage,
        });
        await recordBootMetric(failed.id, 'lost', { sandboxId, reason: 'repeated' }).catch((error) =>
          console.warn(`[workbench] recording the loss of ${sandboxId} failed:`, error));
        await emitWorkbenchUpdated(await publicWorkbench(failed));
      }
      return;
    }
    const replacementId = nextSandboxId(row);
    const claimed = await claimLostWorkbench(row.id, sandboxId, replacementId, SANDBOX_LOST_MESSAGE, {
      keepSandboxIds: hibernationLost ? keptSandboxIdsFor(row) : undefined,
    });
    if (!claimed) return;
    attempts.set(row.id, now);
    // The replacement opens its own interval when provisioning creates it.
    await meterWorkbenchBoxGone(row, sandboxId, 'vanished');
    try {
      const detail = hibernationLost
        ? `sandbox ${sandboxId} could not be restored from its hibernated copy; kept it for an operator`
        : `sandbox ${sandboxId} was lost`;
      recordWorkbenchEvent(claimed, 'sandbox_lost', detail, false, hibernationLost ? err : undefined);
      await recordBootMetric(claimed.id, 'lost', { sandboxId, reason: hibernationLost ? 'storage' : 'missing' }).catch((error) =>
        console.warn(`[workbench] recording the loss of ${sandboxId} failed:`, error));
      await emitWorkbenchUpdated(await publicWorkbench(claimed));
    } finally {
      const { scheduleProvision } = await import('./lifecycle.js');
      scheduleProvision(row.id);
    }
  }).finally(() => recovering.delete(row.id));
  recovering.set(row.id, work);
  await work;
}

export const SANDBOX_HOST_FAILOVER_MESSAGE = "The sandbox's host is not answering. Talyn is starting a new sandbox.";
export const SANDBOX_MOVE_FAILOVER_MESSAGE = 'The fleet is still moving the sandbox to another host. Talyn is starting a new sandbox.';

/**
 * Replace a box whose fleet host does not answer, before a turn's agent
 * starts. `chatId` is the chat of that turn. No other chat of the session may
 * run: its agent can still run in the old box, so a new box could repeat its
 * work. The same claim as a lost box, but Talyn keeps the old box: the host
 * can come back, and an operator can recover the work on it. There is no
 * fleet read first, because the host does not answer it.
 *
 * Null when no replacement starts: another chat runs, another recovery runs, the box was
 * replaced in the last 10 minutes (no second replacement in a loop: the new
 * box can land on the same host until the fleet skips it), or the session
 * moved on.
 */
export async function replaceSilentHostSandbox(
  row: WorkbenchRow,
  chatId: string,
  cause: 'silent' | 'moving' = 'silent',
): Promise<WorkbenchRow | null> {
  if (!row.sandboxId || recovering.has(row.id)) return null;
  const now = Date.now();
  if (now - (attempts.get(row.id) ?? 0) < RETRY_WINDOW_MS) return null;
  const sandboxId = row.sandboxId;
  let claimed: WorkbenchRow | null = null;
  const work = runWithoutScope(async () => {
    const replacementId = nextSandboxId(row);
    const message = cause === 'moving' ? SANDBOX_MOVE_FAILOVER_MESSAGE : SANDBOX_HOST_FAILOVER_MESSAGE;
    claimed = await claimLostWorkbench(row.id, sandboxId, replacementId, message, {
      keepSandboxIds: keptSandboxIdsFor(row),
      onlyRunningChatId: chatId,
    });
    if (!claimed) return;
    attempts.set(row.id, now);
    await stopSandboxScripts(row.id, sandboxId);
    await meterWorkbenchBoxGone(row, sandboxId, 'vanished');
    try {
      const detail = cause === 'moving'
        ? `the fleet is still moving sandbox ${sandboxId} to another host; kept it for an operator`
        : `the host of sandbox ${sandboxId} does not answer; kept it for an operator`;
      recordWorkbenchEvent(claimed, 'sandbox_lost', detail, false);
      await recordBootMetric(claimed.id, 'lost', { sandboxId, reason: cause === 'moving' ? 'moving' : 'host' }).catch((error) =>
        console.warn(`[workbench] recording the loss of ${sandboxId} failed:`, error));
      await emitWorkbenchUpdated(await publicWorkbench(claimed));
    } finally {
      const { scheduleProvision } = await import('./lifecycle.js');
      scheduleProvision(row.id);
    }
  }).finally(() => recovering.delete(row.id));
  recovering.set(row.id, work);
  await work;
  return claimed;
}

export async function withLostRecovery<T>(row: WorkbenchRow, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (err) {
    if (err instanceof FleetRunNotFoundError) await recoverLostSandbox(row, err).catch(() => undefined);
    throw err;
  }
}

export const AGENT_MEMORY_RESTORED_NOTE = "The agent's memory of this conversation was restored.";
export const AGENT_MEMORY_RECAP_NOTE =
  'The agent does not remember this conversation; the first message below gives it a short summary.';

/**
 * Restore each conversation before the new sandbox accepts turns. `workNote`
 * says what came back of the saved work; absent, nothing was saved.
 */
export async function recordRecoveredTranscript(row: WorkbenchRow, archived = false, workNote?: string): Promise<void> {
  for (const chat of await listChats(row.id)) {
    const restored = await restoreAgentSession(row, chat);
    const updated = await updateChat(chat.id, restored
      ? { recapPending: false }
      : { agentSessionId: null, recapPending: true });
    if (updated) emitWorkbenchChat(chat.workspaceId, rowToChat(updated));
    const base = workNote ?? (archived ? 'This session was restored onto a new sandbox.' : SANDBOX_RESTORED_NOTE);
    const text = `${base} ${restored ? AGENT_MEMORY_RESTORED_NOTE : AGENT_MEMORY_RECAP_NOTE}`;
    const stored = await appendEvents(chat.id, [{
      turn: chat.turnCount,
      event: { type: 'system', subtype: archived ? 'sandbox_restored' : 'sandbox_recovered', text },
    }]);
    emitWorkbenchEvents(chat.workspaceId, chat.id, stored);
  }
}
