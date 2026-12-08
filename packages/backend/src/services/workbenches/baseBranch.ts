import { and, eq, sql } from 'drizzle-orm';
import { isValidBranchName } from '@talyn/shared';
import { getPoolDbClient } from '../../db/client.js';
import { pullRequests as prTable } from '../../db/schema.js';
import { debugBus } from '../debugBus.js';
import { githubService } from '../github.js';
import { fetchDefaultBranch } from '../repoDefaultBranch.js';
import { emitWorkbenchEvents } from './emit.js';
import { recordWorkbenchEvent } from './sandboxRuntime.js';
import { appendEvents, compareAndSetBaseBranch, getWorkbench, isThread, listChats, type WorkbenchRow } from './store.js';

/**
 * A session's base branch, made true again before a box clones it.
 *
 * `workbenches.base_branch` is written when the session starts. A stacked
 * PR's base is another PR's branch, and GitHub deletes that branch when the
 * lower PR merges, then retargets this PR. Nothing moved the stored base, so
 * the next box's clone fetched a ref that was gone and the session failed.
 *
 * The rules:
 *   1. An open linked PR's current base wins. The webhook refresh keeps
 *      `last_summary.baseBranch` current when GitHub retargets.
 *   2. Otherwise, ask GitHub for the stored base. Only a definite 404, on a
 *      repository GitHub still shows us, moves it to the default branch.
 *   3. Any other failure keeps the stored base.
 */

export type BaseBranchSource = 'pull_request' | 'default_branch';

export type BaseBranchDecision =
  | { change: false; reason: string }
  | { change: true; to: string; source: BaseBranchSource };

/** The linked PR's state and current base, read as two SQL accessors: never the summary blob. */
export function linkedPrBaseQuery(pullRequestId: string, workspaceId: string) {
  return getPoolDbClient()
    .select({
      state: prTable.state,
      baseBranch: sql<string | null>`${prTable.lastSummary} ->> 'baseBranch'`,
    })
    .from(prTable)
    .where(and(eq(prTable.id, pullRequestId), eq(prTable.workspaceId, workspaceId)))
    .limit(1);
}

type DecideRow = Pick<WorkbenchRow, 'id' | 'workspaceId' | 'repoFullName' | 'branch' | 'baseBranch' | 'pullRequestId'>;

export async function decideBaseBranch(row: DecideRow): Promise<BaseBranchDecision> {
  const stored = row.baseBranch;
  if (!stored || stored === row.branch) return { change: false, reason: 'base is the branch' };

  if (row.pullRequestId) {
    const [pr] = await linkedPrBaseQuery(row.pullRequestId, row.workspaceId);
    const prBase = pr?.state === 'open' ? pr.baseBranch?.trim() : '';
    if (prBase && isValidBranchName(prBase) && prBase !== row.branch) {
      return prBase === stored
        ? { change: false, reason: 'matches the pull request' }
        : { change: true, to: prBase, source: 'pull_request' };
    }
  }

  const [owner, repo] = row.repoFullName.split('/');
  if (!owner || !repo) return { change: false, reason: 'unknown repository' };
  let exists: boolean;
  try {
    exists = await githubService.branchExists(row.workspaceId, owner, repo, stored);
  } catch (error) {
    recordWorkbenchEvent(row, 'base_branch_check_failed', `could not check base ${stored}`, false, error);
    return { change: false, reason: 'check failed' };
  }
  if (exists) return { change: false, reason: 'base exists' };
  // A 404 can also mean the credential lost the repository. Only a readable
  // repository proves the branch itself is gone.
  const fallback = await fetchDefaultBranch(row.workspaceId, owner, repo);
  if (!fallback || !isValidBranchName(fallback)) return { change: false, reason: 'repository unreadable' };
  if (fallback === stored || fallback === row.branch) return { change: false, reason: 'no better base' };
  return { change: true, to: fallback, source: 'default_branch' };
}

export function baseBranchNote(from: string, to: string, source: BaseBranchSource): string {
  return source === 'pull_request'
    ? `The pull request now targets ${to}, so the session's base branch moved from ${from} to ${to}.`
    : `The base branch ${from} no longer exists on GitHub, so the session now uses ${to}.`;
}

/**
 * Correct the stored base before a clone. Returns the row with the base the
 * clone must use. Never throws: on any doubt the row comes back unchanged.
 */
export async function reconcileBaseBranch(row: WorkbenchRow): Promise<WorkbenchRow> {
  if (isThread(row) || !row.repositoryId) return row;
  try {
    const decision = await decideBaseBranch(row);
    if (!decision.change) return row;
    const from = row.baseBranch;
    const updated = await compareAndSetBaseBranch(row.id, from, decision.to);
    if (!updated) {
      // Another write moved the base first. Use its value; do not overwrite it.
      const fresh = await getWorkbench(row.id);
      return fresh ? { ...row, baseBranch: fresh.baseBranch } : row;
    }
    recordWorkbenchEvent(row, 'base_branch_changed', `base ${from} -> ${decision.to} (${decision.source})`);
    console.log(`[workbench] ${row.id} base branch ${from} -> ${decision.to} (${decision.source})`);
    await noteBaseBranchChange(row, baseBranchNote(from, decision.to, decision.source));
    return { ...row, baseBranch: updated.baseBranch };
  } catch (error) {
    debugBus.recordEvent({
      service: 'workbenches',
      action: 'base_branch_reconcile_failed',
      summary: `${row.id.slice(0, 8)}: could not reconcile base ${row.baseBranch}`,
      ok: false,
      error,
      workspaceId: row.workspaceId,
    });
    return row;
  }
}

/** Tell the person, in each open chat. Best effort. */
async function noteBaseBranchChange(row: Pick<WorkbenchRow, 'id'>, text: string): Promise<void> {
  try {
    for (const chat of await listChats(row.id)) {
      if (chat.closedAt) continue;
      const stored = await appendEvents(chat.id, [{ turn: chat.turnCount, event: { type: 'system', subtype: 'base_branch_changed', text } }]);
      emitWorkbenchEvents(chat.workspaceId, chat.id, stored);
    }
  } catch (error) {
    console.warn(`[workbench] noting the base branch change of ${row.id} failed:`, error);
  }
}
