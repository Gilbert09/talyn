import type { ContextAttentionReason, WorkbenchPullRequestSummary } from '@talyn/shared';

import { PLAN_LABEL, PR_FAILED_LABEL, prNumberTone, prReview, prRowStatus, prStatus, sessionPr, sessionState, stateLine, stateTone, withPlanAttention, workbenchState,
  type SessionState, type SessionStateKind } from '../lib/status';
import { chat, pr, session } from './workflowFixtures';

const checks = (patch: Partial<{ total: number; passed: number; failed: number; inProgress: number; skipped: number }> = {}) =>
  ({ total: 4, passed: 4, failed: 0, inProgress: 0, skipped: 0, ...patch });
const linked = (patch: Partial<WorkbenchPullRequestSummary> = {}) =>
  ({ number: 7, url: 'https://github.com/example/project/pull/7', state: 'open', mergeable: 'mergeable', ciStatus: 'success', ...patch } as WorkbenchPullRequestSummary);

describe('session state', () => {
  it.each([
    ['a failed start', session({ status: 'error' }), 'failed'],
    ['a sandbox error', session({ sandboxState: 'error' }), 'failed'],
    ['a failed chat', session({ chats: [chat({ status: 'error' })] }), 'failed'],
    ['provisioning', session({ status: 'provisioning' }), 'starting'],
    ['a creating sandbox', session({ sandboxState: 'creating' }), 'starting'],
    ['a running chat', session({ chats: [chat({ status: 'running' })] }), 'working'],
    ['a queued message', session({ chats: [chat({ queuedMessages: [{ id: 'q', text: 'x', queuedAt: '2026-11-08T10:00:00Z' }] as never })] }), 'working'],
    ['an archived session with a queued message', session({ archivedAt: '2026-11-15T00:00:00Z', chats: [chat({ queuedMessages: [{ id: 'q', text: 'x', queuedAt: '2026-11-08T10:00:00Z' }] as never })] }), 'idle'],
    ['a question for the user', session({ chats: [chat({ status: 'awaiting_input' })] }), 'needs_reply'],
    ['a merged PR', session({ pr: linked({ state: 'merged' }) }), 'merged'],
    ['a closed PR', session({ pr: linked({ state: 'closed' }) }), 'closed'],
    ['conflicts', session({ pr: linked({ mergeable: 'conflicting' }) }), 'pr_attention'],
    ['failing checks', session({ pr: linked({ ciStatus: 'failure' }) }), 'checks_failing'],
    ['a green PR', session({ pr: linked() }), 'ready_to_merge'],
    ['pending checks', session({ pr: linked({ ciStatus: 'pending' }) }), 'pr_waiting'],
    ['unknown mergeability', session({ pr: linked({ mergeable: 'unknown' }) }), 'pr_waiting'],
    ['unshipped changes', session({ diffStat: { files: 2, additions: 3, deletions: 1 } as never }), 'unshipped'],
    ['nothing', session(), 'idle'],
  ])('reads %s', (_name, item, kind) => expect(workbenchState(item).kind).toBe(kind));
  it('prefers failure over live work, and live work over a PR', () => {
    expect(sessionState(session({ status: 'error' }), [chat({ status: 'running' })], null).kind).toBe('failed');
    expect(sessionState(session(), [chat({ status: 'running' })], sessionPr({ pr: linked({ state: 'merged' }) })).kind).toBe('working');
  });
  it('labels the state in plain words', () => {
    expect(workbenchState(session({ pr: linked({ mergeable: 'conflicting' }) })).label).toBe('#7 has conflicts');
    expect(workbenchState(session()).label).toBe('Idle');
  });
  it('uses a held PR row before the workbench summary', () => {
    const row = pr({ number: 9, state: 'merged' });
    expect(sessionPr(session({ pr: linked() }), row)?.number).toBe(9);
    expect(sessionPr(session({ pr: null }))).toBeNull();
  });
  it('shows no PR state for a thread', () => expect(workbenchState(session({ kind: 'thread', pr: linked() })).kind).toBe('idle'));
});

describe('row status line', () => {
  it.each<[string, Parameters<typeof session>[0], string, string]>([
    ['conflicts', { pr: linked({ mergeable: 'conflicting' }) }, 'Has conflicts', 'warning'],
    ['failing checks', { pr: linked({ ciStatus: 'failure' }) }, 'Checks are failing', 'destructive'],
    ['a green PR', { pr: linked() }, 'Ready to merge', 'success'],
    ['pending checks', { pr: linked({ ciStatus: 'pending' }) }, 'Waiting on checks or review', 'muted'],
    ['a merged PR', { pr: linked({ state: 'merged' }) }, 'Merged', 'merged'],
    ['a closed PR', { pr: linked({ state: 'closed' }) }, 'Closed', 'destructive'],
    ['a question', { chats: [chat({ status: 'awaiting_input' })] }, 'Waiting for your answer', 'information'],
    ['a running chat', { chats: [chat({ status: 'running' })] }, 'Working', 'warning'],
    ['a failed start', { status: 'error' }, 'Failed to start', 'destructive'],
    ['provisioning', { status: 'provisioning' }, 'Starting', 'information'],
    ['unshipped changes', { diffStat: { files: 2, additions: 3, deletions: 1 } as never }, 'Changes with no pull request yet', 'muted'],
    ['nothing', {}, 'Idle', 'muted'],
  ])('words and tone for %s', (_name, patch, line, tone) => {
    const state = workbenchState(session(patch));
    expect(stateLine(state)).toBe(line);
    expect(stateTone(state.kind)).toBe(tone);
  });
  it.each<[SessionStateKind, string, string]>([
    ['draft', 'Draft PR #7', 'Draft'],
    ['waiting_ci', '#7: waiting for CI, then the agent continues', 'Waiting for CI, then the agent continues'],
    ['background_job', 'Background job running', 'Background job running'],
    ['wakeup', 'Wake-up scheduled', 'Wake-up scheduled'],
    ['needs_reply', PLAN_LABEL, PLAN_LABEL],
  ])('drops the PR number from %s', (kind, label, line) => expect(stateLine({ kind, label })).toBe(line));
  it('never shows a PR number in the words', () => {
    for (const patch of [{ pr: linked({ mergeable: 'conflicting' }) }, { pr: linked() }, { pr: linked({ ciStatus: 'failure' }) }, { pr: linked({ state: 'merged' }) }]) {
      expect(stateLine(workbenchState(session(patch)))).not.toMatch(/#7/);
    }
  });
});

describe('session state with background work', () => {
  const job = (status: string) => ({ id: `job-${status}`, status }) as never;
  const wakeup = (status: string, ci: unknown = null) => ({ id: `wakeup-${status}`, status, ci }) as never;
  const ci = { pullRequestId: 'pr-one', headSha: 'abc1234' };
  it.each<[string, Parameters<typeof session>[0], { jobs: never[]; wakeups: never[] }, SessionStateKind, string]>([
    ['a running job', {}, { jobs: [job('running')], wakeups: [] }, 'background_job', 'Background job running'],
    ['a running job before a PR', { pr: linked() }, { jobs: [job('running')], wakeups: [] }, 'background_job', 'Background job running'],
    ['an ended job', {}, { jobs: [job('exited')], wakeups: [] }, 'idle', 'Idle'],
    ['a scheduled wake-up', {}, { jobs: [], wakeups: [wakeup('scheduled')] }, 'wakeup', 'Wake-up scheduled'],
    ['a scheduled wake-up before unshipped changes', { diffStat: { files: 2 } as never }, { jobs: [], wakeups: [wakeup('scheduled')] }, 'wakeup', 'Wake-up scheduled'],
    ['a fired wake-up', {}, { jobs: [], wakeups: [wakeup('fired')] }, 'idle', 'Idle'],
    ['a cancelled CI wake-up on a PR', { pr: linked() }, { jobs: [], wakeups: [wakeup('cancelled', ci)] }, 'ready_to_merge', '#7 is ready to merge'],
    ['a CI wake-up on a PR', { pr: linked({ ciStatus: 'pending' }) }, { jobs: [], wakeups: [wakeup('scheduled', ci)] }, 'waiting_ci', '#7: waiting for CI, then the agent continues'],
    ['a timed wake-up on a PR', { pr: linked() }, { jobs: [], wakeups: [wakeup('scheduled')] }, 'ready_to_merge', '#7 is ready to merge'],
    ['a CI wake-up on a merged PR', { pr: linked({ state: 'merged' }) }, { jobs: [], wakeups: [wakeup('scheduled', ci)] }, 'merged', 'Done: #7 merged'],
    ['nothing', {}, { jobs: [], wakeups: [] }, 'idle', 'Idle'],
  ])('reads %s', (_name, patch, background, kind, label) => {
    expect(workbenchState(session(patch), null, background)).toEqual({ kind, label });
  });
  it('prefers live work and questions over background work', () => {
    const background = { jobs: [job('running')], wakeups: [wakeup('scheduled')] };
    expect(sessionState(session(), [chat({ status: 'running' })], null, background).kind).toBe('working');
    expect(sessionState(session(), [chat({ status: 'awaiting_input' })], null, background).kind).toBe('needs_reply');
  });
});

describe('PR status pill', () => {
  it.each([
    ['merged', { state: 'merged' as const }, 'Merged', 'merged'],
    ['closed', { state: 'closed' as const }, 'Closed', 'muted'],
    ['conflicts', { state: 'open' as const, blockingReason: 'merge_conflicts' as const, checks: checks() }, 'Conflicts', 'destructive'],
    ['required failures', { state: 'open' as const, blockingReason: 'checks_failed' as const, checks: checks({ failed: 2, passed: 12, total: 14 }), ciStatus: 'failing_required' as const }, '2/14 failing', 'destructive'],
    ['optional failures', { state: 'open' as const, blockingReason: 'checks_failed_optional' as const, checks: checks({ failed: 1 }) }, '1 non-required', 'success'],
    ['running', { state: 'open' as const, blockingReason: 'mergeable' as const, checks: checks({ inProgress: 3, passed: 1 }) }, '3/4 running', 'information'],
    ['ready', { state: 'open' as const, blockingReason: 'mergeable' as const, checks: checks() }, 'Ready', 'success'],
    ['a person gate', { state: 'open' as const, blockingReason: 'needs_human' as const, checks: checks() }, 'Needs human', 'warning'],
    ['behind', { state: 'open' as const, blockingReason: 'behind' as const, checks: checks() }, 'Behind', 'warning'],
    ['unknown', { state: 'open' as const, blockingReason: 'unknown' as const, checks: checks() }, 'Unknown', 'muted'],
    ['blocked on review, review hidden', { state: 'open' as const, blockingReason: 'blocked' as const, checks: checks(), ciStatus: 'passing' as const }, 'Ready', 'success'],
    ['blocked on review, review shown', { state: 'open' as const, blockingReason: 'blocked' as const, checks: checks(), includeReview: true }, 'Review', 'warning'],
    ['approved but protected', { state: 'open' as const, blockingReason: 'blocked' as const, checks: checks(), includeReview: true, reviewDecision: 'APPROVED' as const }, 'Protected', 'warning'],
    ['changes requested, review shown', { state: 'open' as const, blockingReason: 'changes_requested' as const, checks: checks(), includeReview: true }, 'Changes requested', 'warning'],
    ['a queue testing it', { state: 'open' as const, blockingReason: 'mergeable' as const, checks: checks(), externalQueueState: 'testing' as const }, 'Testing in merge queue', 'information'],
    ['a queue that refused it', { state: 'open' as const, blockingReason: 'mergeable' as const, checks: checks(), externalQueueState: 'rejected' as const }, 'Refused by merge queue', 'destructive'],
    ['a queue holding it with its own reason', { state: 'open' as const, blockingReason: 'merge_conflicts' as const, checks: checks(), externalQueueState: 'not_ready' as const }, 'Conflicts', 'destructive'],
  ])('reads %s', (_name, input, label, tone) => expect(prStatus(input)).toMatchObject({ label, tone }));
  it('merges mergeability and merge state into one answer for a row', () => {
    const row = pr({ summary: { ...pr().summary, mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', blockingReason: 'blocked', ciStatus: 'passing', checks: checks() } });
    expect(prRowStatus(row).label).toBe('Ready');
    expect(prRowStatus(row, true).label).toBe('Review');
  });
});

describe('PR review pill and number', () => {
  it.each([
    ['APPROVED', 'open', 'Approved'], ['CHANGES_REQUESTED', 'open', 'Changes requested'], ['REVIEW_REQUIRED', 'open', 'Needs approval'],
    [null, 'open', null], ['APPROVED', 'merged', null], ['REVIEW_REQUIRED', 'closed', null],
  ] as const)('maps %s on an %s PR', (decision, state, label) => expect(prReview(decision, state)?.label ?? null).toBe(label));
  it.each([['merged', false, 'merged'], ['closed', false, 'destructive'], ['open', true, 'muted'], ['open', false, 'success']] as const)(
    'tints a %s PR (draft %s) %s', (state, draft, tone) => expect(prNumberTone(state, draft)).toBe(tone));
});

describe('plan attention', () => {
  const state = (kind: SessionStateKind, label = kind): SessionState => ({ kind, label });
  it.each<[string, SessionState, ContextAttentionReason | null | undefined, SessionStateKind, string]>([
    ['idle with a plan', state('idle'), 'plan', 'needs_reply', PLAN_LABEL],
    ['an open PR with a plan', state('pr_waiting'), 'plan', 'needs_reply', PLAN_LABEL],
    ['working with a plan', state('working'), 'plan', 'working', 'working'],
    ['starting with a plan', state('starting'), 'plan', 'starting', 'starting'],
    ['failed with a plan', state('failed'), 'plan', 'failed', 'failed'],
    ['idle with no reason', state('idle'), undefined, 'idle', 'idle'],
    ['idle with a null reason', state('idle'), null, 'idle', 'idle'],
    ['idle with another reason', state('idle'), 'reply', 'idle', 'idle'],
    ['idle with a failed pull request', state('idle'), 'pr', 'failed', PR_FAILED_LABEL],
    ['changes with a failed pull request', state('unshipped'), 'pr', 'failed', PR_FAILED_LABEL],
    ['working with a failed pull request', state('working'), 'pr', 'working', 'working'],
    ['starting with a failed pull request', state('starting'), 'pr', 'starting', 'starting'],
    ['failed with a failed pull request', state('failed'), 'pr', 'failed', 'failed'],
    ['a question with a failed pull request', state('needs_reply'), 'pr', 'failed', PR_FAILED_LABEL],
  ])('%s', (_name, input, reason, kind, label) => {
    expect(withPlanAttention(input, reason)).toEqual({ kind, label });
  });
});
