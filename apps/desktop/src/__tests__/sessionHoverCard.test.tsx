/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { SpaceSessionRow, Workbench, WorkbenchChat } from '@talyn/shared';

jest.mock('../renderer/lib/api', () => ({ api: { workbenches: {} } }));
jest.mock('../renderer/stores/toast', () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

import { SidebarWorkbenchList } from '../renderer/components/layout/SidebarWorkbenchList';
import { SpaceSessionHoverCard } from '../renderer/components/workbench/SessionHoverCard';
import { SessionStateIcon } from '../renderer/components/workbench/WorkbenchBadges';
import { ConfirmDialog } from '../renderer/components/ui/confirm-dialog';
import { useWorkbenchStore } from '../renderer/stores/workbenches';
import { installNavigation, useNavigationStore } from '../renderer/stores/navigation';
import { usePullRequestStore } from '../renderer/stores/pullRequests';
import { useSessionBackgroundStore } from '../renderer/stores/sessionBackground';
import { useContextAttentionStore } from '../renderer/lib/contextRail';

function wb(id: string, over: Partial<Workbench> = {}): Workbench {
  return {
    id,
    workspaceId: 'ws1',
    repositoryId: 'r1',
    repoFullName: 'acme/app',
    name: id,
    title: 'Add signal sources for incident tables',
    branch: `tom/${id}`,
    baseBranch: 'main',
    runtime: 'sandbox',
    agent: 'claude',
    sandboxState: 'suspended',
    status: 'ready',
    pullRequestId: null,
    diffStat: null,
    archivedAt: null,
    createdAt: '2026-10-13T00:00:00Z',
    updatedAt: '2026-10-13T00:00:00Z',
    ...over,
  } as Workbench;
}

function prRow(over: Record<string, unknown> = {}) {
  return {
    id: 'pr1',
    number: 134522,
    state: 'open',
    mergedAt: null,
    summary: {
      title: 'feat: add signal sources for incident tables',
      author: 'octo',
      draft: false,
      url: 'https://github.com/acme/app/pull/134522',
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'BLOCKED',
      reviewDecision: 'REVIEW_REQUIRED',
      blockingReason: 'checks_failed',
      ciStatus: 'failing_required',
      checks: { total: 14, passed: 10, failed: 2, inProgress: 1, skipped: 1 },
      additions: 120,
      deletions: 30,
      changedFiles: 8,
      ...over,
    },
  };
}

function store() {
  return useWorkbenchStore.getState();
}

function show() {
  render(<SidebarWorkbenchList workbenches={Object.values(store().workbenches)} />);
}

function row() {
  return document.querySelector('[data-attr="sidebar-workbench-row"]') as HTMLElement;
}

function card() {
  return document.querySelector('[data-attr="session-hover-card"]');
}

/** Radix opens a zero-delay tooltip on a zero-length timer: wait one tick. */
async function hover(element: HTMLElement) {
  await act(async () => {
    fireEvent.pointerMove(element, { pointerType: 'mouse' });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeAll(() => {
  installNavigation();
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  // jsdom has no DOMRect.fromRect, which the Radix context menu uses to place itself.
  (globalThis as { DOMRect: unknown }).DOMRect = class {
    constructor(public x = 0, public y = 0, public width = 0, public height = 0) {}
    static fromRect(rect: { x?: number; y?: number; width?: number; height?: number } = {}) {
      return new (globalThis.DOMRect as new (...args: (number | undefined)[]) => DOMRect)(rect.x, rect.y, rect.width, rect.height);
    }
    get left() { return this.x; }
    get top() { return this.y; }
    get right() { return this.x + this.width; }
    get bottom() { return this.y + this.height; }
  };
});

beforeEach(() => {
  useWorkbenchStore.setState({ unread: {}, unseen: {}, chats: {} });
  store().setWorkspace('ws1');
  store().setWorkbenches('ws1', [wb('incidents', { pullRequestId: 'pr1', uncommittedStats: { added: 4, removed: 1, files: 2 } })]);
  useWorkbenchStore.setState({ listLoaded: true, selectedWorkbenchId: null });
  usePullRequestStore.setState({ rows: [prRow()] as never });
  useSessionBackgroundStore.setState({ byWorkbench: {} });
  useContextAttentionStore.setState({ counts: null });
  useNavigationStore.getState().navigate({ view: 'home' });
});

afterEach(() => cleanup());

describe('session hover card', () => {
  it('has no native title, so only the card shows', async () => {
    show();
    expect(row()).not.toHaveAttribute('title');
    expect(card()).toBeNull();
  });

  it('opens on the first hover with the session and pull request at a glance', async () => {
    store().upsertChat({
      id: 'c1',
      workbenchId: 'incidents',
      status: 'idle',
      agent: 'claude',
      model: 'claude-opus-5-5',
      createdAt: '2026-10-13T00:00:00Z',
      updatedAt: '2026-10-13T00:00:00Z',
    } as WorkbenchChat);
    show();
    await hover(row());
    const glance = card();
    expect(glance).not.toBeNull();
    const text = glance!.textContent ?? '';
    expect(text).toContain('Add signal sources for incident tables');
    expect(text).toContain('#134522 open, checks are failing');
    expect(text).toContain('acme/app');
    expect(text).toContain('tom/incidents');
    expect(text).toContain('→ main');
    expect(text).toContain('feat: add signal sources for incident tables');
    expect(text).toContain('Checks: 10 passed, 2 failed, 1 running, 1 skipped');
    expect(text).toContain('+120 −30 in 8 files');
    expect(text).toContain('by @octo');
    expect(text).toContain('Needs approval');
    expect(text).toContain('Uncommitted');
    expect(text).toContain('+4 −1 in 2 files');
    expect(text).toContain('Claude · Opus 5.5');
    expect(text).toContain('Asleep, wakes when you send a message');
    expect(text).toMatch(/⌘1|Ctrl\+1/);
  });

  it('gives assistive tech a plain label', async () => {
    show();
    await hover(row());
    expect(screen.getByRole('tooltip')).toHaveTextContent('Add signal sources for incident tables. #134522 open, checks are failing.');
  });

  it('closes when the pointer goes down on the row', async () => {
    show();
    await hover(row());
    expect(card()).not.toBeNull();
    act(() => {
      fireEvent.pointerDown(row());
    });
    expect(card()).toBeNull();
  });

  it('opens when the row gets keyboard focus', async () => {
    show();
    await act(async () => {
      row().focus();
    });
    expect(card()).not.toBeNull();
  });

  it('stays closed when the row menu opens the archive dialog and gives focus back to the row', async () => {
    show();
    act(() => {
      fireEvent.contextMenu(row());
    });
    act(() => {
      fireEvent.click(screen.getByRole('menuitem', { name: /Archive/ }));
    });
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Archive Add signal sources for incident tables?');
    await act(async () => {
      row().focus();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await hover(row());
    expect(card()).toBeNull();
  });

  it('closes when a dialog opens over it', async () => {
    show();
    await hover(row());
    expect(card()).not.toBeNull();
    await act(async () => {
      render(<ConfirmDialog open title="Archive?" confirmLabel="Archive" onConfirm={() => {}} onCancel={() => {}} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(card()).toBeNull();
  });

  it('falls back to the workbench summary when the PR row is not loaded', async () => {
    usePullRequestStore.setState({ rows: [] as never });
    store().setWorkbenches('ws1', [
      wb('incidents', {
        pullRequestId: 'pr1',
        pr: { number: 77, url: 'https://github.com/acme/app/pull/77', state: 'merged', mergeable: 'unknown', ciStatus: 'none' },
      }),
    ]);
    show();
    await hover(row());
    const text = card()!.textContent ?? '';
    expect(text).toContain('#77');
    expect(text).toContain('Merged pull request');
    expect(text).not.toContain('Checks:');
  });

  it('shows a running background job', async () => {
    useSessionBackgroundStore.setState({
      byWorkbench: {
        incidents: {
          workbenchId: 'incidents',
          jobs: [{ id: 'j1', status: 'running', name: 'npm test' }],
          wakeups: [],
        },
      } as never,
    });
    show();
    await hover(row());
    expect(card()!.textContent).toContain('Running: npm test');
  });

  it.each([
    ['conflict', '#134522 has merge conflicts with its base branch'],
    ['failed', 'failed. Open it to see the error'],
    ['reply', 'The agent asked you a question'],
    ['plan', 'The agent wrote a plan'],
  ] as const)('says why a %s session needs you', async (reason, expected) => {
    useContextAttentionStore.setState({ counts: { workspaces: { ws1: 1 }, spaces: {}, sessions: { incidents: reason } } });
    show();
    await hover(row());
    const box = document.querySelector('[data-attr="session-glance-needs-you"]');
    expect(box).not.toBeNull();
    expect(box!.textContent).toContain('Needs you');
    expect(box!.textContent).toContain(expected);
    expect(screen.getByRole('tooltip')).toHaveTextContent(`Needs you: `);
  });

  it('has no needs-you box when the rail does not count the session', async () => {
    useContextAttentionStore.setState({ counts: { workspaces: {}, spaces: {}, sessions: { other: 'reply' } } });
    show();
    await hover(row());
    expect(card()).not.toBeNull();
    expect(document.querySelector('[data-attr="session-glance-needs-you"]')).toBeNull();
    expect(screen.getByRole('tooltip')).not.toHaveTextContent('Needs you');
  });

  it('says the session failed when this client sees a failure that the rail does not know yet', async () => {
    useContextAttentionStore.setState({ counts: { workspaces: { ws1: 1 }, spaces: {}, sessions: { incidents: 'reply' } } });
    store().upsertChat({
      id: 'c1',
      workbenchId: 'incidents',
      status: 'error',
      agent: 'claude',
      createdAt: '2026-10-13T00:00:00Z',
      updatedAt: '2026-10-13T00:00:00Z',
    } as WorkbenchChat);
    show();
    await hover(row());
    const box = document.querySelector('[data-attr="session-glance-needs-you"]')!;
    expect(box.textContent).toContain('failed. Open it to see the error');
    expect(box.textContent).not.toContain('asked you a question');
  });

  it('has no needs-you box while the session works, because the rail can be stale', async () => {
    useContextAttentionStore.setState({ counts: { workspaces: { ws1: 1 }, spaces: {}, sessions: { incidents: 'reply' } } });
    store().upsertChat({
      id: 'c1',
      workbenchId: 'incidents',
      status: 'running',
      agent: 'claude',
      createdAt: '2026-10-13T00:00:00Z',
      updatedAt: '2026-10-13T00:00:00Z',
    } as WorkbenchChat);
    show();
    await hover(row());
    expect(card()).not.toBeNull();
    expect(document.querySelector('[data-attr="session-glance-needs-you"]')).toBeNull();
  });
});

describe('session hover card: a local session', () => {
  it('says the work is in a local worktree', async () => {
    store().setWorkbenches('ws1', [wb('incidents', { runtime: 'local', sandboxState: 'none' })]);
    show();
    await hover(row());
    expect(card()!.textContent).toContain('Local worktree');
  });
});

describe('space session hover card', () => {
  const spaceRow = {
    id: 's1',
    spaceId: 'sp1',
    workspaceId: 'ws1',
    kind: 'session',
    threadId: null,
    name: 'lisbon',
    title: 'Fix the flaky test',
    status: 'ready',
    sandboxState: 'running',
    running: false,
    repoFullName: 'acme/api',
    branch: 'ana/flaky',
    baseBranch: 'main',
    agent: 'codex',
    model: null,
    pullRequest: { number: 9, state: 'open', url: 'https://github.com/acme/api/pull/9' },
    creator: { userId: 'u2', githubLogin: 'ana', avatarUrl: null },
    lastActivityAt: null,
    archivedAt: null,
    createdAt: '2026-10-13T00:00:00Z',
    updatedAt: '2026-10-13T00:00:00Z',
  } as SpaceSessionRow;

  it('shows who started it, the agent and the pull request', async () => {
    render(
      <SpaceSessionHoverCard row={spaceRow} state={{ kind: 'pr_waiting', label: '#9 open, waiting on checks or review' }}>
        <button type="button">row</button>
      </SpaceSessionHoverCard>
    );
    await hover(screen.getByText('row'));
    const text = card()!.textContent ?? '';
    expect(text).toContain('Fix the flaky test');
    expect(text).toContain('acme/api');
    expect(text).toContain('ana/flaky');
    expect(text).toContain('@ana');
    expect(text).toContain('Codex');
    expect(text).toContain('#9');
    expect(text).toContain('Awake');
  });

  it('says why a space session needs you', async () => {
    useContextAttentionStore.setState({ counts: { workspaces: { ws1: 1 }, spaces: { sp1: 1 }, sessions: { s1: 'conflict' } } });
    render(
      <SpaceSessionHoverCard row={spaceRow} state={{ kind: 'pr_attention', label: '#9 has conflicts' }}>
        <button type="button">row</button>
      </SpaceSessionHoverCard>
    );
    await hover(screen.getByText('row'));
    expect(document.querySelector('[data-attr="session-glance-needs-you"]')!.textContent).toContain(
      '#9 has merge conflicts with its base branch'
    );
  });
});

describe('session hover card: code review', () => {
  function withReview(review: Record<string, unknown>) {
    usePullRequestStore.setState({
      rows: [{ ...prRow(), codeReview: { staleForHead: false, deferredSince: null, openCount: 0, counts: { blocker: 0, major: 0, minor: 0, nit: 0 }, phasePlan: [], ...review } }] as never,
    });
  }
  function reviewLine() {
    return document.querySelector('[data-attr="session-glance-code-review"]');
  }

  it('shows a running review in the row icon and the card', async () => {
    withReview({ phase: 'validating' });
    show();
    expect(document.querySelector('[data-attr="session-state-code-review"]')).not.toBeNull();
    await hover(row());
    expect(card()!.textContent).toContain('#134522: code review running (checking the findings)');
    expect(reviewLine()!.textContent).toBe('Code review running: checking the findings');
  });

  it('keeps the title bold when a reply is unread under a running review', () => {
    withReview({ phase: 'reviewing' });
    store().upsertChat({ id: 'c1', workbenchId: 'incidents', status: 'idle', agent: 'claude', createdAt: '2026-10-13T00:00:00Z', updatedAt: '2026-10-13T00:00:00Z' } as WorkbenchChat);
    useWorkbenchStore.setState({ unread: { c1: true } });
    show();
    expect(document.querySelector('[data-attr="session-state-code-review"]')).not.toBeNull();
    expect(row().querySelector('.font-semibold')).not.toBeNull();
  });

  it('keeps the unread dot on the review icon, where no bold title shows', () => {
    render(<SessionStateIcon state={{ kind: 'code_review', label: '#1: code review running', unread: true }} />);
    expect(document.querySelector('[data-attr="session-state-unread-dot"]')).not.toBeNull();
    expect(screen.getByLabelText('#1: code review running. New reply')).not.toBeNull();
    cleanup();
    render(<SessionStateIcon state={{ kind: 'code_review', label: '#1: code review running' }} />);
    expect(document.querySelector('[data-attr="session-state-unread-dot"]')).toBeNull();
  });

  it.each(['idle', 'unshipped', 'pr_waiting', 'ready_to_merge', 'merged', 'background_job'] as const)(
    'puts the unread dot on the corner of the %s icon',
    (kind) => {
      render(<SessionStateIcon state={{ kind, label: 'State', unread: true }} />);
      expect(document.querySelector('[data-attr="session-state-unread-dot"]')).not.toBeNull();
      expect(screen.getByLabelText('State. New reply')).not.toBeNull();
      cleanup();
      render(<SessionStateIcon state={{ kind, label: 'State' }} />);
      expect(document.querySelector('[data-attr="session-state-unread-dot"]')).toBeNull();
    },
  );

  it('names a phase from a newer backend in the card without throwing', async () => {
    withReview({ phase: 'rethinking' });
    show();
    await hover(row());
    expect(reviewLine()!.textContent).toBe('Code review running: in progress');
  });

  it.each([
    [{ phase: 'preparing', deferredSince: '2026-11-25T00:00:00Z' }, 'Code review waits for a runner'],
    [{ phase: 'failed' }, 'Code review failed'],
    [{ phase: 'ready' }, 'Code review: no open findings'],
    [{ phase: 'ready', openCount: 1, counts: { blocker: 0, major: 1, minor: 0, nit: 0 } }, 'Code review: 1 open finding'],
    [{ phase: 'ready', openCount: 3, counts: { blocker: 2, major: 1, minor: 0, nit: 0 } }, 'Code review: 3 open findings, 2 must fix'],
  ])('says %o in the card', async (review, text) => {
    withReview(review);
    show();
    await hover(row());
    expect(reviewLine()!.textContent).toBe(text);
  });

  it.each([
    ['no review', null],
    ['a stopped review', { phase: 'cancelled' }],
    ['findings for an older commit', { phase: 'ready', openCount: 2, staleForHead: true }],
  ])('shows no review line for %s', async (_name, review) => {
    if (review) withReview(review);
    show();
    await hover(row());
    expect(card()).not.toBeNull();
    expect(reviewLine()).toBeNull();
  });
});
