import { describe, it, expect } from 'vitest';
import type { Workbench, WorkbenchBackground, WorkbenchChat } from '@talyn/shared';
import type { PRRow } from '../lib/api';
import { isActiveSessionState, sessionPr, sessionState, sessionStateText, spaceSessionState, withServerAttention, type SessionState, type SessionStateKind } from '../lib/sessionState';

type Wb = Pick<Workbench, 'status' | 'sandboxState' | 'diffStat' | 'committedStats' | 'archivedAt'>;
const WB: Wb = { status: 'ready', sandboxState: 'running', diffStat: null, archivedAt: null } as Wb;
const chat = (status: WorkbenchChat['status'], id = 'c1') => ({ id, status }) as Pick<WorkbenchChat, 'id' | 'status'>;

function pr(state: PRRow['state'], summary: Partial<PRRow['summary']> = {}) {
  return {
    number: 7,
    state,
    summary: { url: 'https://github.com/a/b/pull/7', mergeable: 'MERGEABLE', ciStatus: 'passing', draft: false, ...summary },
  } as Pick<PRRow, 'number' | 'state' | 'summary'>;
}

describe('sessionState', () => {
  it.each<[string, Partial<Wb>, ReturnType<typeof chat>[], Record<string, true>, ReturnType<typeof pr> | null, SessionStateKind]>([
    ['a failed start wins over everything', { status: 'error' }, [chat('running')], {}, pr('open'), 'failed'],
    ['a failed box', { sandboxState: 'error' }, [], {}, null, 'failed'],
    ['a failed chat', {}, [chat('error')], {}, pr('merged'), 'failed'],
    ['starting', { status: 'provisioning', sandboxState: 'creating' }, [], {}, null, 'starting'],
    ['moving to a fresh sandbox, with the turn that asked for it', { status: 'moving' }, [chat('running')], {}, pr('open'), 'working'],
    ['working', {}, [chat('running')], {}, pr('open'), 'working'],
    ['a message waits for the sandbox', {}, [{ ...chat('idle'), queuedMessages: [{ id: 'q1', text: 'go', queuedAt: '2026-11-04T00:00:00Z' }] } as ReturnType<typeof chat>], {}, pr('open'), 'working'],
    ['an archived session with a queued message is not working', { archivedAt: '2026-11-15T00:00:00Z' }, [{ ...chat('idle'), queuedMessages: [{ id: 'q1', text: 'go', queuedAt: '2026-11-04T00:00:00Z' }] } as ReturnType<typeof chat>], {}, pr('merged'), 'merged'],
    ['an empty queue is not work', {}, [{ ...chat('idle'), queuedMessages: [] } as ReturnType<typeof chat>], {}, null, 'idle'],
    ['waiting for an answer', {}, [chat('awaiting_input')], {}, pr('open'), 'needs_reply'],
    ['an unread reply keeps the PR state', {}, [chat('idle')], { c1: true }, pr('open'), 'ready_to_merge'],
    ['merged is done', {}, [chat('idle')], {}, pr('merged'), 'merged'],
    ['closed', {}, [], {}, pr('closed'), 'closed'],
    ['draft', {}, [], {}, pr('open', { draft: true }), 'draft'],
    ['conflicts need you', {}, [], {}, pr('open', { mergeable: 'CONFLICTING' }), 'pr_attention'],
    ['failing checks keep the open-PR state', {}, [], {}, pr('open', { ciStatus: 'failing_required' }), 'pr_waiting'],
    ['green is ready to merge', {}, [], {}, pr('open'), 'ready_to_merge'],
    ['running checks wait', {}, [], {}, pr('open', { ciStatus: 'running' }), 'pr_waiting'],
    ['changes with no PR', { diffStat: { files: 2, added: 5, removed: 1 } } as Partial<Wb>, [], {}, null, 'unshipped'],
    ['committed changes with no PR', { committedStats: { files: 1, added: 5, removed: 1 } }, [], {}, null, 'unshipped'],
    ['nothing at all', {}, [], {}, null, 'idle'],
  ])('%s', (_name, over, chats, unread, row, kind) => {
    expect(sessionState({ ...WB, ...over }, chats, unread, row).kind).toBe(kind);
  });

  describe('background work', () => {
    const job = (status: WorkbenchBackground['jobs'][number]['status']) => ({ status }) as WorkbenchBackground['jobs'][number];
    const wakeup = (status: WorkbenchBackground['wakeups'][number]['status']) => ({ status }) as WorkbenchBackground['wakeups'][number];
    const ciWakeup = (status: WorkbenchBackground['wakeups'][number]['status']) =>
      ({ status, ci: { pullRequestId: 'p1', headSha: 'a'.repeat(40) } }) as WorkbenchBackground['wakeups'][number];
    const bg = (jobs: ReturnType<typeof job>[], wakeups: ReturnType<typeof wakeup>[] = []) => ({ jobs, wakeups });

    it.each<[string, Partial<Wb>, ReturnType<typeof chat>[], Record<string, true>, ReturnType<typeof pr> | null, ReturnType<typeof bg> | undefined, SessionStateKind]>([
      ['a running job replaces idle', {}, [chat('idle')], {}, null, bg([job('running')]), 'background_job'],
      ['a running job replaces unshipped changes', { diffStat: { files: 2, added: 5, removed: 1 } } as Partial<Wb>, [], {}, null, bg([job('running')]), 'background_job'],
      ['a running job wins over an open PR', {}, [], {}, pr('open', { ciStatus: 'running' }), bg([job('running')]), 'background_job'],
      ['a running job wins over a merged PR', {}, [], {}, pr('merged'), bg([job('running')]), 'background_job'],
      ['a running chat wins over a running job', {}, [chat('running')], {}, null, bg([job('running')]), 'working'],
      ['a question wins over a running job', {}, [chat('awaiting_input')], {}, null, bg([job('running')]), 'needs_reply'],
      ['an unread reply keeps the running job', {}, [chat('idle')], { c1: true }, null, bg([job('running')]), 'background_job'],
      ['a failure wins over a running job', {}, [chat('error')], {}, null, bg([job('running')]), 'failed'],
      ['a finished job is not work', {}, [], {}, null, bg([job('exited'), job('stopped'), job('lost')]), 'idle'],
      ['a scheduled wake-up replaces idle', {}, [], {}, null, bg([], [wakeup('scheduled')]), 'wakeup'],
      ['a scheduled wake-up replaces unshipped changes', { committedStats: { files: 1, added: 5, removed: 1 } }, [], {}, null, bg([], [wakeup('scheduled')]), 'wakeup'],
      ['an open PR wins over a scheduled wake-up', {}, [], {}, pr('open', { ciStatus: 'running' }), bg([], [wakeup('scheduled')]), 'pr_waiting'],
      ['a merged PR wins over a scheduled wake-up', {}, [], {}, pr('merged'), bg([], [wakeup('scheduled')]), 'merged'],
      ['a running job wins over a scheduled wake-up', {}, [], {}, null, bg([job('running')], [wakeup('scheduled')]), 'background_job'],
      ['a CI wake-up on an open PR waits for CI', {}, [], {}, pr('open', { ciStatus: 'running' }), bg([], [ciWakeup('scheduled')]), 'waiting_ci'],
      ['a CI wake-up wins over failing checks', {}, [], {}, pr('open', { ciStatus: 'failing_required' }), bg([], [ciWakeup('scheduled')]), 'waiting_ci'],
      ['a CI wake-up wins over a draft PR', {}, [], {}, pr('open', { draft: true }), bg([], [ciWakeup('scheduled')]), 'waiting_ci'],
      ['a merged PR wins over a CI wake-up', {}, [], {}, pr('merged'), bg([], [ciWakeup('scheduled')]), 'merged'],
      ['a closed PR wins over a CI wake-up', {}, [], {}, pr('closed'), bg([], [ciWakeup('scheduled')]), 'closed'],
      ['a running job wins over a CI wake-up', {}, [], {}, pr('open'), bg([job('running')], [ciWakeup('scheduled')]), 'background_job'],
      ['a running chat wins over a CI wake-up', {}, [chat('running')], {}, pr('open'), bg([], [ciWakeup('scheduled')]), 'working'],
      ['a fired CI wake-up leaves the PR state', {}, [], {}, pr('open'), bg([], [ciWakeup('fired')]), 'ready_to_merge'],
      ['a CI wake-up with no PR is a wake-up', {}, [], {}, null, bg([], [ciWakeup('scheduled')]), 'wakeup'],
      ['a fired, cancelled or failed wake-up is not work', {}, [], {}, null, bg([], [wakeup('fired'), wakeup('cancelled'), wakeup('failed')]), 'idle'],
      ['no background payload', {}, [], {}, null, undefined, 'idle'],
    ])('%s', (_name, over, chats, unread, row, background, kind) => {
      expect(sessionState({ ...WB, ...over }, chats, unread, row, false, background).kind).toBe(kind);
    });

    it('labels the background states', () => {
      expect(sessionState(WB, [], {}, null, false, bg([job('running')])).label).toBe('Background job running');
      expect(sessionState(WB, [], {}, null, false, bg([], [wakeup('scheduled')])).label).toBe('Wake-up scheduled');
      expect(sessionState(WB, [], {}, pr('open'), false, bg([], [ciWakeup('scheduled')])).label)
        .toMatch(/^#\d+: waiting for CI, then the agent continues$/);
    });
  });

  describe('an unread reply', () => {
    const job = { jobs: [{ status: 'running' }], wakeups: [] } as unknown as WorkbenchBackground;

    it.each<[string, Partial<Wb>, ReturnType<typeof pr> | null, WorkbenchBackground | undefined, SessionState]>([
      ['on an idle session', {}, null, undefined, { kind: 'idle', label: 'Idle', unread: true }],
      ['on unshipped changes', { committedStats: { files: 1, added: 5, removed: 1 } }, null, undefined, { kind: 'unshipped', label: 'Changes with no pull request yet', unread: true }],
      ['on a running job', {}, null, job, { kind: 'background_job', label: 'Background job running', unread: true }],
      ['on a green PR', {}, pr('open'), undefined, { kind: 'ready_to_merge', label: '#7 is ready to merge', unread: true }],
      ['on a PR with conflicts', {}, pr('open', { mergeable: 'CONFLICTING' }), undefined, { kind: 'pr_attention', label: '#7 has conflicts', unread: true }],
      ['on a draft PR', {}, pr('open', { draft: true }), undefined, { kind: 'draft', label: 'Draft PR #7', unread: true }],
      ['on a merged PR', {}, pr('merged'), undefined, { kind: 'merged', label: 'Done: #7 merged', unread: true }],
      ['on a closed PR', {}, pr('closed'), undefined, { kind: 'closed', label: '#7 closed', unread: true }],
    ])('keeps the state and sets the flag %s', (_name, over, row, background, expected) => {
      expect(sessionState({ ...WB, ...over }, [chat('idle')], { c1: true }, row, false, background)).toEqual(expected);
    });

    it.each<[string, ReturnType<typeof chat>[], SessionStateKind]>([
      ['a failed chat', [chat('idle'), chat('error', 'c2')], 'failed'],
      ['a running chat', [chat('idle'), chat('running', 'c2')], 'working'],
      ['a question', [chat('idle'), chat('awaiting_input', 'c2')], 'needs_reply'],
    ])('gives no flag when %s wins', (_name, chats, kind) => {
      const state = sessionState(WB, chats, { c1: true }, pr('open'));
      expect(state.kind).toBe(kind);
      expect(state.unread).toBeUndefined();
    });

    it('shows the PR mark, not the flag, when a new PR is the only news', () => {
      expect(sessionState(WB, [chat('idle')], { c1: true }, pr('open'), true)).toEqual({ kind: 'pr_opened', label: 'Pull request opened: #7' });
    });

    it.each(['idle', 'merged', 'closed'] as SessionStateKind[])('keeps an unread %s row in the active group', (kind) => {
      expect(isActiveSessionState({ kind, label: kind, unread: true })).toBe(true);
    });

    it.each<[SessionState, string]>([
      [{ kind: 'pr_waiting', label: '#7 open', unread: true }, '#7 open. New reply'],
      [{ kind: 'code_review', label: '#7: code review running', unread: true }, '#7: code review running. New reply'],
      [{ kind: 'pr_waiting', label: '#7 open' }, '#7 open'],
      [{ kind: 'needs_reply', label: 'Waiting for your answer' }, 'Waiting for your answer'],
    ])('says %o as text', (state, text) => {
      expect(sessionStateText(state)).toBe(text);
    });

    it("keeps the row and its flag when an older server reports conflicts", () => {
      const row: SessionState = { kind: 'pr_waiting', label: '#7 open', unread: true };
      expect(withServerAttention(row, 'conflict' as never)).toBe(row);
    });
  });

  it('shows an idle session during a sandbox refresh', () => {
    expect(sessionState({ ...WB, status: 'moving' }, [], {}, null).label).toBe('Idle');
  });

  it('names the PR in the label', () => {
    expect(sessionState(WB, [], {}, pr('open', { mergeable: 'CONFLICTING' })).label).toBe('#7 has conflicts');
    expect(sessionState(WB, [], {}, pr('merged')).label).toBe('Done: #7 merged');
  });

  it('uses the embedded merged PR when the open PR store has no row', () => {
    const workbench = {
      ...WB,
      pr: { number: 42, url: 'https://github.com/a/b/pull/42', state: 'merged', mergeable: 'unknown', ciStatus: 'none' },
    } as Workbench;
    expect(sessionState(workbench, [], {}, sessionPr(workbench, null))).toEqual({ kind: 'merged', label: 'Done: #42 merged' });
    expect(sessionPr(workbench, pr('open') as PRRow)?.state).toBe('open');
  });

  it.each([
    ['working', true],
    ['needs_reply', true],
    ['unshipped', true],
    ['background_job', true],
    ['wakeup', true],
    ['pr_waiting', true],
    ['idle', false],
    ['merged', false],
    ['closed', false],
  ] as [SessionStateKind, boolean][])('classifies %s for the active sidebar group', (kind, active) => {
    expect(isActiveSessionState({ kind, label: kind })).toBe(active);
  });
});

describe('spaceSessionState', () => {
  const SPACE_SESSION: Parameters<typeof spaceSessionState>[0] = {
    id: 's1',
    status: 'ready',
    sandboxState: 'running',
    running: false,
    pullRequest: null,
    archivedAt: null,
  };

  it.each([
    ['an idle session', {}, 'idle'],
    ['a failed session', { status: 'error' }, 'failed'],
    ['a starting session', { status: 'provisioning', sandboxState: 'creating' }, 'starting'],
    ['a running turn', { running: true }, 'working'],
    ['an open pull request', { pullRequest: { number: 7, state: 'open', url: 'https://github.com/a/b/pull/7' } }, 'pr_waiting'],
    ['a merged pull request', { pullRequest: { number: 7, state: 'merged', url: 'https://github.com/a/b/pull/7' } }, 'merged'],
    ['a closed pull request', { pullRequest: { number: 7, state: 'closed', url: 'https://github.com/a/b/pull/7' } }, 'closed'],
    ['a pull request with conflicts', { pullRequest: { number: 7, state: 'open', url: 'https://github.com/a/b/pull/7', mergeable: 'CONFLICTING' } }, 'pr_attention'],
    ['a mergeable pull request', { pullRequest: { number: 7, state: 'open', url: 'https://github.com/a/b/pull/7', mergeable: 'MERGEABLE' } }, 'pr_waiting'],
  ] as [string, Partial<typeof SPACE_SESSION>, SessionStateKind][])('%s', (_name, patch, kind) => {
    expect(spaceSessionState({ ...SPACE_SESSION, ...patch }).kind).toBe(kind);
  });
});

describe('withServerAttention', () => {
  const state = (kind: SessionStateKind, label: string = kind): SessionState => ({ kind, label });

  it.each<[string, SessionState, Parameters<typeof withServerAttention>[1], SessionState]>([
    ['no reason keeps the state', state('idle'), undefined, state('idle')],
    ['a question on an idle row', state('idle'), 'reply', { kind: 'needs_reply', label: 'Waiting for your answer' }],
    ['a question on an unread row', { kind: 'pr_waiting', label: '#5 open', unread: true }, 'reply', { kind: 'needs_reply', label: 'Waiting for your answer' }],
    ['a question on an open PR row', state('pr_waiting'), 'reply', { kind: 'needs_reply', label: 'Waiting for your answer' }],
    ['a failure on an idle row', state('idle'), 'failed', { kind: 'failed', label: 'Failed: open it to see why' }],
    ['a failure on a merged row', state('merged'), 'failed', { kind: 'failed', label: 'Failed: open it to see why' }],
    ['a failure the row already shows', state('failed', 'A chat failed'), 'reply', state('failed', 'A chat failed')],
    ['live work wins over an old question', state('working'), 'reply', state('working')],
    ['a starting box wins over an old question', state('starting'), 'reply', state('starting')],
    ["an older server's conflicts keep the row", state('pr_waiting', '#12 open'), 'conflict' as never, state('pr_waiting', '#12 open')],
    ['a plan on an idle row', state('idle'), 'plan', { kind: 'needs_reply', label: 'A plan waits for your approval' }],
    ['a plan on an open PR row', state('pr_waiting'), 'plan', { kind: 'needs_reply', label: 'A plan waits for your approval' }],
    ['live work wins over an old plan', state('working'), 'plan', state('working')],
    ['a failure the row shows wins over a plan', state('failed', 'A chat failed'), 'plan', state('failed', 'A chat failed')],
    ['a failed pull request on an idle row', state('idle'), 'pr', { kind: 'failed', label: 'Could not open the pull request' }],
    ['a failed pull request on a row with changes', state('unshipped'), 'pr', { kind: 'failed', label: 'Could not open the pull request' }],
    ['live work wins over a failed pull request', state('working'), 'pr', state('working')],
    ['a failure the row shows wins over a failed pull request', state('failed', 'A chat failed'), 'pr', state('failed', 'A chat failed')],
    ['an unknown reason keeps the row', state('pr_waiting', '#4 open'), 'later' as never, state('pr_waiting', '#4 open')],
  ])('%s', (_label, given, reason, expected) => {
    expect(withServerAttention(given, reason)).toEqual(expected);
  });

  it.each(['reply', 'plan', 'failed', 'pr'] as const)('puts an idle row flagged for %s in the active group', (reason) => {
    expect(isActiveSessionState(withServerAttention(state('idle'), reason))).toBe(true);
  });
});

describe('code review of the pull request', () => {
  const review = (phase: string, over: Record<string, unknown> = {}) => ({ phase, staleForHead: false, deferredSince: null, ...over }) as never;
  const reviewed = (phase: string, over: Record<string, unknown> = {}, summary: Partial<PRRow['summary']> = {}) => ({
    ...pr('open', summary),
    codeReview: review(phase, over),
  });
  const unreadChat = [chat('idle')];

  it.each<[string, ReturnType<typeof chat>[], Record<string, true>, ReturnType<typeof reviewed>, SessionStateKind]>([
    ['a running review wins over the PR state', [], {}, reviewed('reviewing'), 'code_review'],
    ['a queued review', [], {}, reviewed('queued'), 'code_review'],
    ['a review that waits for a runner', [], {}, reviewed('preparing', { deferredSince: '2026-11-25T00:00:00Z' }), 'code_review'],
    ['a fix run', [], {}, reviewed('fixing'), 'code_review'],
    ['a running review wins over an unread reply', unreadChat, { c1: true }, reviewed('validating'), 'code_review'],
    ['a running review wins over conflicts', [], {}, reviewed('sweeping', {}, { mergeable: 'CONFLICTING' }), 'code_review'],
    ['a running chat wins over a running review', [chat('running')], {}, reviewed('reviewing'), 'working'],
    ['a question wins over a running review', [chat('awaiting_input')], {}, reviewed('reviewing'), 'needs_reply'],
    ['a finished review leaves the PR state', [], {}, reviewed('ready'), 'ready_to_merge'],
    ['a failed review leaves the PR state', [], {}, reviewed('failed'), 'ready_to_merge'],
    ['a stopped review leaves the PR state', [], {}, reviewed('cancelled'), 'ready_to_merge'],
    ['a finished review leaves the PR state with an unread reply', unreadChat, { c1: true }, reviewed('ready'), 'ready_to_merge'],
  ])('%s', (_name, chats, unread, row, kind) => {
    expect(sessionState(WB, chats, unread, row).kind).toBe(kind);
  });

  it('ignores a running review on a merged or closed PR', () => {
    expect(sessionState(WB, [], {}, { ...pr('merged'), codeReview: review('reviewing') }).kind).toBe('merged');
    expect(sessionState(WB, [], {}, { ...pr('closed'), codeReview: review('reviewing') }).kind).toBe('closed');
  });

  it('wins over a running background job', () => {
    const background = { jobs: [{ status: 'running' }], wakeups: [] } as unknown as WorkbenchBackground;
    expect(sessionState(WB, [], {}, reviewed('reviewing'), false, background).kind).toBe('code_review');
  });

  it('says what the review does in the label', () => {
    expect(sessionState(WB, [], {}, reviewed('validating'))).toEqual({
      kind: 'code_review',
      label: '#7: code review running (checking the findings)',
    });
    expect(sessionState(WB, [], {}, reviewed('preparing', { deferredSince: '2026-11-25T00:00:00Z' })).label).toBe(
      '#7: code review waits for a runner'
    );
  });

  it('labels a phase from a newer backend without throwing', () => {
    expect(sessionState(WB, [], {}, reviewed('rethinking')).label).toBe('#7: code review running (in progress)');
  });

  it('keeps the unread reply as a flag', () => {
    expect(sessionState(WB, [chat('idle')], { c1: true }, reviewed('reviewing'))).toMatchObject({ kind: 'code_review', unread: true });
    expect(sessionState(WB, [chat('idle')], { c1: true }, reviewed('reviewing'), true)).toMatchObject({ kind: 'code_review', unread: true });
    expect(sessionState(WB, [], {}, reviewed('reviewing')).unread).toBeUndefined();
  });

  it.each([
    ['reply', 'needs_reply'],
    ['plan', 'needs_reply'],
    ['failed', 'failed'],
    ['pr', 'failed'],
  ] as const)('lets server %s attention win over a running review', (reason, kind) => {
    expect(withServerAttention({ kind: 'code_review', label: 'x' }, reason).kind).toBe(kind);
  });

  it('puts a session with a running review in the active group', () => {
    expect(isActiveSessionState({ kind: 'code_review', label: 'x' })).toBe(true);
  });
});
