import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DiffComment, Workbench, WorkbenchChanges, WorkbenchChat } from '@talyn/shared';
import type { PRRow } from '../lib/api';
import type { WorkbenchOps } from '../lib/workbenchOps';
import { GIT_PANEL_MAX_WIDTH, GIT_PANEL_MIN_WIDTH, readLayout } from '../lib/workbenchLayout';
import { useWorkbenchStore } from '../stores/workbenches';
import { useDiffCommentsStore } from '../stores/diffComments';
import { GitPanel } from '../components/workbench/GitPanel';
import { PullRequestTab, sessionReportText } from '../components/workbench/PullRequestTab';
import { toast } from '../stores/toast';
import { usePullRequestStore } from '../stores/pullRequests';
import { ChangesTab, CHANGES_REFRESH_MS } from '../components/workbench/ChangesTab';

// The real diff draws in a shadow root. The stub exposes the gutter "+" and the inline annotation slots.
vi.mock('@pierre/diffs/react', () => ({
  PatchDiff: (props: {
    options?: { onGutterUtilityClick?: (range: { start: number; end: number; side: string; endSide?: string }) => void };
    lineAnnotations?: Array<{ side: string; lineNumber: number }>;
    renderAnnotation?: (a: unknown) => React.ReactNode;
  }) => (
    <div data-testid="patch-diff">
      <button type="button" onClick={() => props.options?.onGutterUtilityClick?.({ start: 3, end: 2, side: 'additions' })}>gutter 2-3</button>
      <button type="button" onClick={() => props.options?.onGutterUtilityClick?.({ start: 2, end: 2, side: 'deletions' })}>gutter deletions 2</button>
      {/* Dragged upward: from new line 3 to old line 2. */}
      <button type="button" onClick={() => props.options?.onGutterUtilityClick?.({ start: 3, side: 'additions', end: 2, endSide: 'deletions' })}>gutter mixed</button>
      {props.lineAnnotations?.map((a, i) => (
        <div key={i} data-testid={`annotation-${a.side}-${a.lineNumber}`}>{props.renderAnnotation?.(a)}</div>
      ))}
    </div>
  ),
}));

const getPr = vi.fn();
const startCodeReview = vi.fn();
vi.mock('../lib/api', () => ({
  api: {
    pullRequests: {
      get: (...a: unknown[]) => getPr(...a),
      startCodeReview: (...a: unknown[]) => startCodeReview(...a),
    },
  },
}));
vi.mock('../lib/supabase', () => ({
  isSupabaseConfigured: () => false,
  supabase: null,
}));
vi.mock('../stores/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
const billingLimit = vi.fn((..._a: unknown[]) => false);
vi.mock('../stores/billing', () => ({
  maybeHandleBillingLimit: (...a: unknown[]) => billingLimit(...a),
}));
let features: Record<string, boolean> = { codeReview: true };
vi.mock('../stores/workspace', () => ({
  useWorkspaceStore: (sel: (s: { features: Record<string, boolean> }) => unknown) => sel({ features }),
}));
const setMergeQueue = vi.fn(async () => {});
vi.mock('../components/panels/github/useGitHubActions', () => ({
  useGitHubActions: () => ({ setMergeQueue }),
}));
const autoKeep = {
  posthogConnected: true,
  toggling: false,
  toggle: vi.fn(async () => {}),
};
vi.mock('../components/widgets/PRDetailSheet', () => ({
  PRDetailSheet: ({ pullRequestId, initialTab }: { pullRequestId: string | null; initialTab?: string }) =>
    pullRequestId ? <div data-testid="pr-sheet" data-tab={initialTab} /> : null,
  ReviewsTab: () => <div>reviews</div>,
  MergeQueueSection: () => <div data-testid="merge-queue-section" />,
  usePrAutoKeep: () => autoKeep,
}));
vi.mock('../components/workbench/FilesTab', () => ({
  FilesTab: ({ visible }: { visible: boolean }) => <div data-testid="files-tab" data-visible={String(visible)} />,
}));
vi.mock('../components/workbench/terminal/TerminalPanel', () => ({
  TerminalPanel: () => <div data-testid="terminal-dock" />,
}));

const WB: Workbench = {
  id: 'wb1',
  workspaceId: 'ws1',
  repositoryId: 'r1',
  repoFullName: 'acme/app',
  name: 'lisbon',
  branch: 'lisbon',
  baseBranch: 'main',
  runtime: 'sandbox',
  agent: 'claude',
  deviceId: null,
  localPath: null,
  sandboxId: 'sb1',
  sandboxState: 'running',
  status: 'ready',
  pullRequestId: 'pr1',
  settings: {},
  diffStat: { added: 4, removed: 1, files: 2 },
  archivedAt: null,
  createdAt: '2026-10-13T00:00:00Z',
  updatedAt: '2026-10-13T00:00:00Z',
};

const chat = { id: 'c1', workbenchId: 'wb1', status: 'idle' } as WorkbenchChat;

const PR = {
  id: 'pr1',
  workspaceId: 'ws1',
  owner: 'acme',
  repo: 'app',
  number: 42,
  state: 'open',
  mergeQueued: false,
  autoKeepMergeable: false,
  mergedAt: null,
  summary: {
    title: 'Add a thing',
    url: 'https://github.com/acme/app/pull/42',
    draft: false,
    baseBranch: 'main',
    blockingReason: 'checks_failed',
    reviewDecision: null,
    ciStatus: 'failing_required',
    checks: { total: 3, passed: 1, failed: 1, inProgress: 1, skipped: 0 },
  },
} as unknown as PRRow;

function prWith(over: Partial<PRRow>, summary: Partial<PRRow['summary']> = {}): PRRow {
  return { ...PR, ...over, summary: { ...PR.summary, ...summary } } as PRRow;
}

function changes(files: Array<[string, number]>): WorkbenchChanges {
  return {
    base: 'b',
    headSha: 'h',
    files: files.map(([path, added]) => ({
      path,
      status: 'modified',
      added,
      removed: 0,
      binary: false,
    })),
  };
}

function makeOps(over: Partial<WorkbenchOps> = {}): WorkbenchOps {
  return {
    runtime: 'sandbox',
    unavailable: null,
    changes: vi.fn(async () =>
      changes([
        ['a.ts', 1],
        ['b.ts', 2],
      ]),
    ),
    diff: vi.fn(async (path?: string) => ({ patch: `patch of ${path}` })),
    ...over,
  } as unknown as WorkbenchOps;
}

beforeEach(() => {
  window.localStorage.clear();
  useDiffCommentsStore.setState({ byWorkbench: {} });
  useWorkbenchStore.setState({
    sideTab: 'files',
    rightPanelWidth: 340,
    rightPanelOpen: true,
    drafts: {},
    chats: {},
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('GitPanel', () => {
  it('labels its tabs All files, Changes, Pull request, Sandbox, Background', () => {
    render(<GitPanel workbench={WB} chat={chat} ops={makeOps()} pr={null} />);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['All files', 'Changes2', 'Pull request', 'Sandbox', 'Background']);
  });

  it('warns about uncommitted files when a pull request is open', () => {
    render(<GitPanel workbench={WB} chat={chat} ops={makeOps()} pr={PR} />);
    expect(screen.getByRole('tab', { name: 'Changes 2 uncommitted' })).toHaveAttribute(
      'title',
      '2 uncommitted files are not in the open pull request',
    );
  });

  it('a tab click is remembered across restarts', () => {
    render(<GitPanel workbench={WB} chat={chat} ops={makeOps()} pr={null} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Pull request' }));
    expect(useWorkbenchStore.getState().sideTab).toBe('pr');
    expect(readLayout().gitPanelTab).toBe('pr');
    expect(screen.getByRole('tab', { name: 'Pull request' })).toHaveAttribute('aria-selected', 'true');
    // A visited tab stays mounted, hidden, so its state survives.
    expect(screen.getByTestId('files-tab')).toHaveAttribute('data-visible', 'false');
  });

  it.each([
    ['wider by dragging left', 1000, 900, 440],
    ['narrower by dragging right', 1000, 1050, 290],
    ['never under the minimum', 1000, 1400, GIT_PANEL_MIN_WIDTH],
    ['never over the maximum', 1000, 0, GIT_PANEL_MAX_WIDTH],
  ])('resizes %s, and remembers the width', (_name, from, to, expected) => {
    render(<GitPanel workbench={WB} chat={chat} ops={makeOps()} pr={null} />);
    const handle = screen.getByRole('separator', {
      name: 'Resize the right panel',
    });
    fireEvent(handle, new MouseEvent('pointerdown', { bubbles: true, clientX: from }));
    act(() => {
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: to }));
      window.dispatchEvent(new MouseEvent('pointerup'));
    });
    expect(useWorkbenchStore.getState().rightPanelWidth).toBe(expected);
    expect(readLayout().gitPanelWidth).toBe(expected);
    expect(screen.getByTestId('git-panel')).toHaveStyle({
      width: `${expected}px`,
    });
  });

  it('the keyboard resizes the panel too', () => {
    render(<GitPanel workbench={WB} chat={chat} ops={makeOps()} pr={null} />);
    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize the right panel' }), { key: 'ArrowLeft' });
    expect(useWorkbenchStore.getState().rightPanelWidth).toBe(356);
  });

  it('docks the terminal under the tabs', () => {
    render(<GitPanel workbench={WB} chat={chat} ops={makeOps()} pr={null} />);
    expect(screen.getByTestId('terminal-dock')).toBeInTheDocument();
  });
});

describe('Pull request tab', () => {
  const fresh = {
    checkContexts: [
      {
        name: 'unit',
        state: 'success',
        required: true,
        url: 'https://ci/unit',
      },
      {
        name: 'docs',
        state: 'failure',
        required: false,
        url: 'https://ci/docs',
      },
      {
        name: 'lint',
        state: 'failure',
        required: true,
        url: 'https://ci/lint',
      },
      { name: 'e2e', state: 'in_progress', required: null, url: null },
    ],
  };

  beforeEach(() => {
    features = { codeReview: true };
    autoKeep.posthogConnected = true;
    usePullRequestStore.setState({ rows: [] });
  });

  it('shows the status, the blocking reason and the checks failing first, required before optional', async () => {
    getPr.mockResolvedValue({ row: PR, fresh });
    render(<PullRequestTab workbench={WB} chat={chat} pr={PR} visible turnsEnded={0} />);
    await waitFor(() => expect(screen.getAllByTestId('check-line')).toHaveLength(4));
    expect(screen.getByText('#42')).toBeInTheDocument();
    expect(screen.getByText('Add a thing')).toBeInTheDocument();
    expect(screen.getByTestId('pr-blocking-reason')).toHaveTextContent('Required CI checks failing');
    expect(screen.getByTitle('Open on GitHub')).toHaveAttribute('href', 'https://github.com/acme/app/pull/42');
    expect(screen.getAllByTestId('check-line').map((l) => l.textContent)).toEqual([
      'lintrequired',
      'docsoptional',
      'e2e',
      'unitrequired',
    ]);
    expect(screen.getByTestId('checks-tally')).toHaveTextContent('2 failing (1 required) · 1 running · 1 passed');
    expect(screen.getByText('reviews')).toBeInTheDocument();
  });

  it('"Add to chat" puts one line with the link into the open chat draft', async () => {
    getPr.mockResolvedValue({ row: PR, fresh });
    useWorkbenchStore.setState({ drafts: { c1: 'Please fix' } });
    render(<PullRequestTab workbench={WB} chat={chat} pr={PR} visible turnsEnded={0} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add lint to chat' }));
    expect(useWorkbenchStore.getState().drafts.c1).toBe(
      'Please fix\n\nThe CI check `lint` (required) is failing on #42: https://ci/lint',
    );
  });

  it('with no chat yet, the line goes to the workbench draft', async () => {
    getPr.mockResolvedValue({ row: PR, fresh });
    render(<PullRequestTab workbench={WB} chat={null} pr={PR} visible turnsEnded={0} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add docs to chat' }));
    expect(useWorkbenchStore.getState().drafts['wb:wb1']).toBe(
      'The CI check `docs` (optional) is failing on #42: https://ci/docs',
    );
  });

  it('reads when opened, after a turn ends and on Refresh, never on a timer or while hidden', async () => {
    vi.useFakeTimers();
    try {
      getPr.mockResolvedValue({ row: PR, fresh });
      const { rerender } = render(<PullRequestTab workbench={WB} chat={chat} pr={PR} visible={false} turnsEnded={0} />);
      await act(async () => {});
      expect(getPr).not.toHaveBeenCalled();
      rerender(<PullRequestTab workbench={WB} chat={chat} pr={PR} visible turnsEnded={0} />);
      await act(async () => {});
      expect(getPr).toHaveBeenCalledTimes(1);
      await act(async () => {
        vi.advanceTimersByTime(5 * 60_000);
      });
      expect(getPr).toHaveBeenCalledTimes(1);
      rerender(<PullRequestTab workbench={WB} chat={chat} pr={PR} visible turnsEnded={1} />);
      await act(async () => {});
      expect(getPr).toHaveBeenCalledTimes(2);
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      await act(async () => {});
      expect(getPr).toHaveBeenCalledTimes(3);
      rerender(<PullRequestTab workbench={WB} chat={chat} pr={PR} visible={false} turnsEnded={2} />);
      await act(async () => {});
      expect(getPr).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a check event offers a refresh instead of reading at once', async () => {
    getPr.mockResolvedValue({ row: PR, fresh });
    const first = prWith({}, { checksAt: 100 });
    const { rerender } = render(<PullRequestTab workbench={WB} chat={chat} pr={first} visible turnsEnded={0} />);
    await waitFor(() => expect(getPr).toHaveBeenCalledTimes(1));
    await screen.findAllByTestId('check-line');
    expect(screen.queryByText('The checks changed. Refresh')).not.toBeInTheDocument();
    rerender(<PullRequestTab workbench={WB} chat={chat} pr={prWith({}, { checksAt: 200 })} visible turnsEnded={0} />);
    expect(getPr).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('The checks changed. Refresh'));
    await waitFor(() => expect(getPr).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText('The checks changed. Refresh')).not.toBeInTheDocument());
  });

  it('without a PR it says how to get one, and reads nothing', () => {
    render(<PullRequestTab workbench={{ ...WB, pullRequestId: null }} chat={chat} pr={null} visible turnsEnded={0} />);
    expect(screen.getByText(/once this branch has a pull request/)).toBeInTheDocument();
    expect(getPr).not.toHaveBeenCalled();
  });

  it('while a merged PR loads, it shows the summary the session carries', () => {
    render(
      <PullRequestTab
        workbench={{
          ...WB,
          pr: {
            number: 42,
            url: 'https://github.com/acme/app/pull/42',
            state: 'merged',
            mergeable: 'unknown',
            ciStatus: 'none',
          },
        }}
        chat={chat}
        pr={null}
        visible
        turnsEnded={0}
      />,
    );
    expect(screen.getByText('#42')).toHaveClass('text-merged');
    expect(screen.getByText('Loading the pull request…')).toBeInTheDocument();
    expect(getPr).not.toHaveBeenCalled();
  });

  it.each([
    ['merged', 'Merged into main'],
    ['closed', 'Closed without merging'],
  ] as const)('a %s PR says so, and offers only Details and GitHub', async (state, line) => {
    getPr.mockResolvedValue({ row: PR, fresh: { checkContexts: [] } });
    render(
      <PullRequestTab workbench={WB} chat={chat} pr={prWith({ state, mergeQueued: true })} visible turnsEnded={0} />,
    );
    expect(screen.getByText(line)).toBeInTheDocument();
    expect(screen.queryByTestId('pr-blocking-reason')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /merge queue|Queued/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Auto-keep/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Review/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId('merge-queue-section')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Open details/ })).toBeInTheDocument();
    expect(screen.getByTitle('Open on GitHub')).toBeInTheDocument();
    await screen.findByText(/No checks have run yet|not available right now/);
  });

  it.each([
    [false, 'Add to merge queue', true],
    [true, 'Queued', false],
  ])('the merge queue button (queued %s) reads "%s" and toggles to %s', (queued, label, next) => {
    getPr.mockResolvedValue({ row: PR, fresh });
    const row = prWith({ mergeQueued: queued });
    render(<PullRequestTab workbench={WB} chat={chat} pr={row} visible turnsEnded={0} />);
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(setMergeQueue).toHaveBeenCalledWith(row, next);
    expect(Boolean(screen.queryByTestId('merge-queue-section'))).toBe(queued);
  });

  it.each([
    [{ status: 'blocked', blockedCode: 'agent_needs_human' }, 'Queue needs you'],
    [{ status: 'merging' }, 'Merging…'],
    [{ status: 'queued', position: 3 }, 'Queued #3'],
  ])('a queued PR says where it is: %o', (mergeQueue, label) => {
    getPr.mockResolvedValue({ row: PR, fresh });
    render(
      <PullRequestTab
        workbench={WB}
        chat={chat}
        pr={prWith({
          mergeQueued: true,
          mergeQueue: mergeQueue as PRRow['mergeQueue'],
        })}
        visible
        turnsEnded={0}
      />,
    );
    expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
  });

  it.each([
    [true, false, 'Auto-keep', true],
    [true, true, 'Auto-keeping', false],
  ])('auto-keep (connected %s, on %s) reads "%s" and toggles to %s', (connected, on, label, next) => {
    getPr.mockResolvedValue({ row: PR, fresh });
    autoKeep.posthogConnected = connected;
    render(<PullRequestTab workbench={WB} chat={chat} pr={prWith({ autoKeepMergeable: on })} visible turnsEnded={0} />);
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(autoKeep.toggle).toHaveBeenCalledWith(next);
  });

  it('hides auto-keep without a connected provider', () => {
    getPr.mockResolvedValue({ row: PR, fresh });
    autoKeep.posthogConnected = false;
    render(<PullRequestTab workbench={WB} chat={chat} pr={PR} visible turnsEnded={0} />);
    expect(screen.queryByRole('button', { name: /Auto-keep/ })).not.toBeInTheDocument();
  });

  it('Review starts a code review and stores it on the row', async () => {
    getPr.mockResolvedValue({ row: PR, fresh });
    usePullRequestStore.setState({ rows: [PR] });
    const review = { phase: 'reviewing', openCount: 0 };
    startCodeReview.mockResolvedValue(review);
    render(<PullRequestTab workbench={WB} chat={chat} pr={PR} visible turnsEnded={0} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    await waitFor(() => expect(startCodeReview).toHaveBeenCalledWith('pr1'));
    await waitFor(() => expect(usePullRequestStore.getState().rows[0].codeReview).toBe(review));
  });

  it('a plan limit on Review goes to the billing handler, not a toast', async () => {
    getPr.mockResolvedValue({ row: PR, fresh });
    const err = new Error('limit');
    startCodeReview.mockRejectedValue(err);
    billingLimit.mockReturnValueOnce(true);
    render(<PullRequestTab workbench={WB} chat={chat} pr={PR} visible turnsEnded={0} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    await waitFor(() => expect(billingLimit).toHaveBeenCalledWith(err, 'code_review_start'));
    expect(toast.error).not.toHaveBeenCalled();
  });

  // Code review has no feature flag since 2026-10-26, so the only case left is a review in progress.
  it('offers no Review while one runs', () => {
    getPr.mockResolvedValue({ row: PR, fresh });
    const running = prWith({
      codeReview: {
        phase: 'reviewing',
        phasePlan: ['reviewing'],
        openCount: 0,
      } as unknown as PRRow['codeReview'],
    });
    const { unmount } = render(<PullRequestTab workbench={WB} chat={chat} pr={running} visible turnsEnded={0} />);
    expect(screen.getByRole('button', { name: 'Review' })).toBeDisabled();
    unmount();
  });

  it('a finished review with no findings says so and opens the findings', () => {
    getPr.mockResolvedValue({ row: PR, fresh });
    const done = prWith({
      codeReview: {
        phase: 'ready',
        phasePlan: [],
        openCount: 0,
        counts: { blocker: 0, major: 0, minor: 0, nit: 0 },
      } as unknown as PRRow['codeReview'],
    });
    render(<PullRequestTab workbench={WB} chat={chat} pr={done} visible turnsEnded={0} />);
    expect(screen.getByText('No open findings')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('pr-code-review-open'));
    expect(screen.getByTestId('pr-sheet')).toHaveAttribute('data-tab', 'findings');
  });

  it.each([
    {
      name: 'running',
      review: { phase: 'reviewing', phasePlan: ['reviewing'], openCount: 0, counts: { blocker: 0, major: 0, minor: 0, nit: 0 } },
      noFindings: false,
      counts: [] as string[],
    },
    {
      name: 'failed',
      review: { phase: 'failed', phasePlan: [], openCount: 0, counts: { blocker: 0, major: 0, minor: 0, nit: 0 }, failureReason: 'Boom' },
      noFindings: false,
      counts: [],
    },
    {
      name: 'clean',
      review: { phase: 'ready', phasePlan: [], openCount: 0, counts: { blocker: 0, major: 0, minor: 0, nit: 0 } },
      noFindings: true,
      counts: [],
    },
    {
      name: 'open findings',
      review: { phase: 'ready', phasePlan: [], openCount: 3, counts: { blocker: 2, major: 1, minor: 0, nit: 0 } },
      noFindings: false,
      counts: ['2 must fix', '1 should fix'],
    },
    {
      name: 'open findings with nitpicks below the bar',
      review: { phase: 'ready', phasePlan: [], openCount: 2, counts: { blocker: 0, major: 1, minor: 1, nit: 4 } },
      noFindings: false,
      counts: ['1 should fix', '1 consider'],
    },
  ])('the code review summary when $name', ({ review, noFindings, counts }) => {
    getPr.mockResolvedValue({ row: PR, fresh });
    const row = prWith({ codeReview: { deferredSince: null, staleForHead: false, ...review } as unknown as PRRow['codeReview'] });
    render(<PullRequestTab workbench={WB} chat={chat} pr={row} visible turnsEnded={0} />);
    const section = screen.getByTestId('pr-code-review');
    expect(within(section).queryByText('No open findings') !== null).toBe(noFindings);
    const shown = within(section).queryByTestId('code-review-severity-counts');
    expect(shown ? Array.from(shown.children).map((c) => c.textContent?.trim()) : []).toEqual(counts);
    fireEvent.click(within(section).getByRole('button', { name: 'View findings' }));
    expect(screen.getByTestId('pr-sheet')).toHaveAttribute('data-tab', 'findings');
  });

  const NOW = Date.parse('2026-11-23T12:00:00Z');
  it.each([
    { name: 'to this session just now', report: { workbenchId: 'wb1', sentAt: '2026-11-23T11:59:30Z', findingCount: 2 }, text: 'Talyn sent 2 findings to this session just now.' },
    { name: 'to this session earlier', report: { workbenchId: 'wb1', sentAt: '2026-11-23T10:00:00Z', findingCount: 1 }, text: 'Talyn sent 1 finding to this session 2h ago.' },
    { name: 'to another session', report: { workbenchId: 'wb9', sentAt: '2026-11-23T10:00:00Z', findingCount: 3 }, text: 'Talyn sent 3 findings to another session.' },
  ])('says the findings went $name', ({ report, text }) => {
    expect(sessionReportText(report, 'wb1', NOW)).toBe(text);
  });

  it.each([
    { name: 'shows', sessionReport: { workbenchId: 'wb1', sentAt: new Date().toISOString(), findingCount: 2 }, text: 'Talyn sent 2 findings to this session just now.' },
    { name: 'hides with no report', sessionReport: null, text: null },
    { name: 'hides on an older backend', sessionReport: undefined, text: null },
  ])('the report-back line $name', ({ sessionReport, text }) => {
    getPr.mockResolvedValue({ row: PR, fresh });
    const row = prWith({
      codeReview: {
        phase: 'ready', phasePlan: [], openCount: 2, counts: { blocker: 2, major: 0, minor: 0, nit: 0 },
        deferredSince: null, staleForHead: false, sessionReport,
      } as unknown as PRRow['codeReview'],
    });
    render(<PullRequestTab workbench={WB} chat={chat} pr={row} visible turnsEnded={0} />);
    expect(screen.queryByTestId('pr-code-review-sent')?.textContent ?? null).toBe(text);
  });

  it('Details and the title open the full view on its overview', () => {
    getPr.mockResolvedValue({ row: PR, fresh });
    render(<PullRequestTab workbench={WB} chat={chat} pr={PR} visible turnsEnded={0} />);
    expect(screen.queryByTestId('pr-sheet')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Open details/ }));
    expect(screen.getByTestId('pr-sheet')).toHaveAttribute('data-tab', 'overview');
  });
});

describe('Changes tab', () => {
  it.each([false, true])('pages change groups independently (split: %s)', async (splitGroups) => {
    const data = changes(Array.from({ length: 205 }, (_, i) => [`file-${i}.ts`, 1]));
    if (splitGroups) { data.uncommitted = data.files; data.committed = data.files; }
    const ops = makeOps({ changes: vi.fn(async () => data) });
    render(<ChangesTab workbench={WB} chat={chat} ops={ops} visible turnsEnded={0} />);
    const group = within(await screen.findByRole('region', { name: splitGroups ? 'Uncommitted' : 'Changes against base' }));
    expect(group.getAllByRole('listitem')).toHaveLength(100);
    expect(group.getByText('1–100 of 205')).toBeInTheDocument();
    expect(ops.diff).not.toHaveBeenCalled();
    fireEvent.click(within(group.getByRole('navigation')).getByRole('button', { name: 'Next page' }));
    expect(group.queryByText('file-0.ts')).toBeNull();
    expect(group.getByText('file-100.ts')).toBeInTheDocument();
    if (splitGroups) {
      const other = within(screen.getByRole('region', { name: 'Committed on this branch' }));
      expect(other.getByText('file-0.ts')).toBeInTheDocument();
      expect(other.getByText('1–100 of 205')).toBeInTheDocument();
    }
    fireEvent.click(group.getByText('file-100.ts'));
    await screen.findByTestId('patch-diff');
    expect(ops.diff).toHaveBeenCalledWith('file-100.ts', splitGroups ? 'uncommitted' : 'combined', undefined);
  });

  it('opens a draft from another page and reveals its file row', async () => {
    const data = changes(Array.from({ length: 250 }, (_, i) => [`file-${i}.ts`, 1]));
    useDiffCommentsStore.getState().set(WB.id, [{ id: 'later-page', path: 'file-220.ts', scope: 'combined', side: 'additions', startLine: 1, endLine: 1, text: 'Check this file' }]);
    render(<ChangesTab workbench={WB} chat={chat} ops={makeOps({ changes: vi.fn(async () => data) })} visible turnsEnded={0} />);
    await screen.findByText('file-0.ts');
    const bar = within(screen.getByTestId('comment-bar'));
    fireEvent.click(bar.getByRole('button', { name: /1 comment ready to send/ }));
    fireEvent.click(bar.getByTitle('file-220.ts: Line 1'));
    const list = within(screen.getByTestId('changes-file-list'));
    expect(await list.findByText('201–250 of 250')).toBeInTheDocument();
    expect(list.getByText('file-220.ts')).toBeInTheDocument();
    expect(list.getAllByRole('listitem')).toHaveLength(50);
    expect(list.queryByText('file-0.ts')).toBeNull();
    fireEvent.click(within(list.getByRole('navigation')).getByRole('button', { name: 'Previous page' }));
    expect(list.queryByText('file-220.ts')).toBeNull();
    fireEvent.click(bar.getByTitle('file-220.ts: Line 1'));
    expect(await list.findByText('file-220.ts')).toBeInTheDocument();
  });

  it('shows separate counts and passes the scope for a file in both groups', async () => {
    const data = changes([['both.ts', 5]]);
    data.uncommitted = [{ ...data.files[0], added: 2, removed: 1 }];
    data.committed = [{ ...data.files[0], added: 7, removed: 3 }];
    const ops = makeOps({ changes: vi.fn(async () => data) });
    render(<ChangesTab workbench={WB} chat={chat} ops={ops} visible turnsEnded={0} />);
    const uncommitted = await screen.findByRole('region', { name: 'Uncommitted' });
    const committed = screen.getByRole('region', { name: 'Committed on this branch' });
    const header = within(uncommitted).getByRole('button', { name: /Uncommitted/ });
    expect(header).toHaveTextContent('1 file');
    expect(header).toHaveTextContent('+2');
    expect(header).toHaveTextContent('−1');
    const committedHeader = within(committed).getByRole('button', { name: /Committed on this branch/ });
    expect(committedHeader).toHaveTextContent('1 file');
    expect(committedHeader).toHaveTextContent('+7');
    expect(committedHeader).toHaveTextContent('−3');
    fireEvent.click(within(uncommitted).getByRole('button', { name: /both.ts/ }));
    await waitFor(() => expect(ops.diff).toHaveBeenLastCalledWith('both.ts', 'uncommitted', undefined));
    fireEvent.click(within(committed).getByRole('button', { name: /both.ts/ }));
    await waitFor(() => expect(ops.diff).toHaveBeenLastCalledWith('both.ts', 'committed', undefined));
    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(within(uncommitted).queryByText('both.ts')).not.toBeInTheDocument();
    expect(within(committed).getByText('both.ts')).toBeInTheDocument();
    fireEvent.click(header);
    expect(within(uncommitted).getByText('both.ts')).toBeInTheDocument();
  });

  it.each(['uncommitted', 'committed', 'both'] as const)('shows empty states for %s', async (empty) => {
    const data = changes([['a.ts', 1]]);
    data.uncommitted = empty === 'committed' ? data.files : [];
    data.committed = empty === 'uncommitted' ? data.files : [];
    const ops = makeOps({ changes: vi.fn(async () => data) });
    render(<ChangesTab workbench={WB} chat={chat} ops={ops} visible turnsEnded={0} />);
    await screen.findByRole('region', { name: 'Uncommitted' });
    if (empty !== 'committed') expect(screen.getByText('No uncommitted changes.')).toBeInTheDocument();
    if (empty !== 'uncommitted') expect(screen.getByText('No committed changes.')).toBeInTheDocument();
  });

  it('does not refresh a merged branch while the notice is shown', () => {
    vi.useFakeTimers();
    try {
      const ops = makeOps();
      render(
        <ChangesTab
          workbench={{
            ...WB,
            pr: {
              number: 42,
              url: 'https://github.com/acme/app/pull/42',
              state: 'merged',
              mergeable: 'unknown',
              ciStatus: 'none',
            },
          }}
          chat={chat}
          ops={ops}
          visible
          turnsEnded={0}
        />,
      );
      act(() => vi.advanceTimersByTime(30_000));
      expect(ops.changes).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a merged notice and loads the branch diff only after a click', async () => {
    const ops = makeOps();
    render(
      <ChangesTab
        workbench={{
          ...WB,
          pr: {
            number: 42,
            url: 'https://github.com/acme/app/pull/42',
            state: 'merged',
            mergeable: 'unknown',
            ciStatus: 'none',
          },
        }}
        chat={chat}
        ops={ops}
        visible
        turnsEnded={0}
      />,
    );
    expect(screen.getByText('PR #42 merged. Its changes are in main.')).toBeInTheDocument();
    expect(ops.changes).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /a\.ts/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show the branch diff anyway' }));
    expect(await screen.findByRole('button', { name: /a\.ts/ })).toBeInTheDocument();
    expect(ops.changes).toHaveBeenCalledTimes(1);
  });

  it('a second click on a file row collapses its diff', async () => {
    const ops = makeOps();
    render(
      <ChangesTab workbench={WB} chat={chat} ops={ops} visible turnsEnded={0} />,
    );
    const row = await screen.findByRole('button', { name: /a\.ts/ });
    expect(row).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(row);
    await waitFor(() => expect(row).toHaveAttribute('aria-expanded', 'true'));
    await waitFor(() => expect(ops.diff).toHaveBeenCalled());
    fireEvent.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(screen.getByRole('button', { name: /b\.ts/ }));
    expect(screen.getByRole('button', { name: /b\.ts/ })).toHaveAttribute('aria-expanded', 'true');
  });

  it('gives the file list the full panel until a file opens', async () => {
    render(
      <ChangesTab
        workbench={WB}
        chat={chat}
        ops={makeOps()}
        visible
        turnsEnded={0}
      />,
    );
    const row = await screen.findByRole('button', { name: /a\.ts/ });
    const list = screen.getByTestId('changes-file-list');
    expect(list).toHaveClass('flex-1');
    expect(screen.queryByTestId('changes-file-diff')).not.toBeInTheDocument();

    fireEvent.click(row);
    await screen.findByTestId('changes-file-diff');
    expect(list).toHaveClass('max-h-[40%]');
    expect(list).not.toHaveClass('flex-1');

    fireEvent.click(row);
    expect(screen.queryByTestId('changes-file-diff')).not.toBeInTheDocument();
    expect(list).toHaveClass('flex-1');
  });

  describe('line comments', () => {
    const PATCH = ['@@ -1,3 +1,4 @@', ' one', '-two', '+TWO', '+three', ' four'].join('\n');
    const draft = (over: Partial<DiffComment> = {}): DiffComment => ({
      id: 'x',
      path: 'a.ts',
      scope: 'combined',
      side: 'additions',
      startLine: 2,
      endLine: 2,
      text: 'Rename this',
      ...over,
    });
    const seed = (...list: DiffComment[]) => useDiffCommentsStore.getState().set(WB.id, list);
    const drafts = () => useDiffCommentsStore.getState().byWorkbench[WB.id] ?? [];
    const openFile = async (send?: WorkbenchOps['send']) => {
      const ops = makeOps({ diff: vi.fn(async () => ({ patch: PATCH })), ...(send ? { send } : {}) } as Partial<WorkbenchOps>);
      render(<ChangesTab workbench={WB} chat={chat} ops={ops} visible turnsEnded={0} />);
      fireEvent.click(await screen.findByRole('button', { name: /a\.ts/ }));
      await screen.findByTestId('patch-diff');
      return ops;
    };

    it('the + gutter button opens a box under the range and adds a draft with the quoted code', async () => {
      await openFile();
      fireEvent.click(screen.getByRole('button', { name: 'gutter 2-3' }));
      const box = within(screen.getByTestId('annotation-additions-3')).getByTestId('diff-comment-composer');
      expect(box).toHaveTextContent('New comment · Lines 2-3');
      fireEvent.change(within(box).getByLabelText('Line comment'), { target: { value: '  Merge these  ' } });
      fireEvent.click(within(box).getByRole('button', { name: 'Add comment' }));
      expect(drafts()).toEqual([
        expect.objectContaining({ path: 'a.ts', scope: 'combined', side: 'additions', startLine: 2, endLine: 3, text: 'Merge these', code: ['TWO', 'three'] }),
      ]);
      expect(screen.queryByTestId('diff-comment-composer')).not.toBeInTheDocument();
      expect(within(screen.getByTestId('annotation-additions-3')).getByTestId('diff-comment')).toHaveTextContent('Merge these');
      expect(screen.getByTestId('file-comment-count')).toHaveTextContent('1');
    });

    it('a comment on the removed side quotes the removed line', async () => {
      await openFile();
      fireEvent.click(screen.getByRole('button', { name: 'gutter deletions 2' }));
      const box = screen.getByTestId('diff-comment-composer');
      expect(box).toHaveTextContent('Line 2 of the old file (removed)');
      fireEvent.change(within(box).getByLabelText('Line comment'), { target: { value: 'Why remove it?' } });
      fireEvent.keyDown(within(box).getByLabelText('Line comment'), { key: 'Enter', metaKey: true });
      expect(drafts()[0]).toMatchObject({ side: 'deletions', startLine: 2, endLine: 2, code: ['two'] });
    });

    it('a drag from a removed line into added ones quotes both, in reading order', async () => {
      await openFile();
      fireEvent.click(screen.getByRole('button', { name: 'gutter mixed' }));
      const box = within(screen.getByTestId('annotation-additions-3')).getByTestId('diff-comment-composer');
      expect(box).toHaveTextContent('From line 2 of the old file to line 3 of the new file');
      fireEvent.change(within(box).getByLabelText('Line comment'), { target: { value: 'Keep it one line' } });
      fireEvent.click(within(box).getByRole('button', { name: 'Add comment' }));
      expect(drafts()[0]).toMatchObject({ side: 'deletions', startLine: 2, endSide: 'additions', endLine: 3, code: ['-two', '+TWO', '+three'] });
    });

    it('Escape closes the box without a draft', async () => {
      await openFile();
      fireEvent.click(screen.getByRole('button', { name: 'gutter 2-3' }));
      fireEvent.change(screen.getByLabelText('Line comment'), { target: { value: 'Never mind' } });
      fireEvent.keyDown(screen.getByLabelText('Line comment'), { key: 'Escape' });
      expect(screen.queryByTestId('diff-comment-composer')).not.toBeInTheDocument();
      expect(drafts()).toEqual([]);
    });

    it('edits and deletes a draft in place', async () => {
      seed(draft());
      await openFile();
      const card = within(screen.getByTestId('annotation-additions-2'));
      fireEvent.click(card.getByRole('button', { name: 'Edit the comment' }));
      fireEvent.change(card.getByLabelText('Line comment'), { target: { value: 'Rename it to count' } });
      fireEvent.click(card.getByRole('button', { name: 'Save' }));
      expect(drafts()[0].text).toBe('Rename it to count');
      fireEvent.click(within(screen.getByTestId('annotation-additions-2')).getByRole('button', { name: 'Delete the comment' }));
      expect(drafts()).toEqual([]);
      expect(screen.queryByTestId('comment-bar')).not.toBeInTheDocument();
    });

    // a.ts is in both diffs: uncommitted and committed.
    const split = (): WorkbenchChanges => {
      const data = changes([['a.ts', 1]]);
      return { ...data, uncommitted: data.files, committed: data.files };
    };
    const openSplit = async (scope: 'Uncommitted' | 'Committed on this branch') => {
      const ops = makeOps({ changes: vi.fn(async () => split()), diff: vi.fn(async () => ({ patch: PATCH })) });
      render(<ChangesTab workbench={WB} chat={chat} ops={ops} visible turnsEnded={0} />);
      const region = await screen.findByRole('region', { name: scope });
      fireEvent.click(within(region).getByRole('button', { name: /a\.ts/ }));
      await screen.findByTestId('patch-diff');
    };

    it('shows a draft only in the diff it was made in, while that diff has the file', async () => {
      seed(draft({ scope: 'committed' }));
      await openSplit('Uncommitted');
      expect(screen.queryByTestId('diff-comment')).not.toBeInTheDocument();
      expect(screen.getByTestId('comment-bar')).toHaveTextContent('1 comment ready to send');
      cleanup();
      await openSplit('Committed on this branch');
      expect(screen.getByTestId('diff-comment')).toHaveTextContent('Rename this');
    });

    it('shows a draft whose diff lost the file (the agent committed it) in the diff that has it, and the bar opens it there', async () => {
      seed(draft({ scope: 'uncommitted', path: 'b.ts' }));
      render(<ChangesTab workbench={WB} chat={chat} ops={makeOps({ diff: vi.fn(async () => ({ patch: PATCH })) })} visible turnsEnded={0} />);
      await screen.findByText('a.ts');
      fireEvent.click(screen.getByRole('button', { name: /1 comment ready to send/ }));
      fireEvent.click(screen.getByTitle('b.ts: Line 2'));
      await screen.findByTestId('patch-diff');
      expect(screen.getByTestId('diff-comment')).toHaveTextContent('Rename this');
      expect(within(screen.getByTestId('changes-file-list')).getByTestId('file-comment-count')).toHaveTextContent('1');
    });

    it.each([
      ['the quoted code still matches', ['TWO'], false],
      ['the code changed since', ['old text'], true],
      ['the draft has no quote', undefined, false],
    ])('marks a card when %s', async (_name, code, changed) => {
      seed(draft({ code }));
      await openFile();
      expect(screen.queryByTestId('diff-comment-changed') !== null).toBe(changed);
    });

    it('keeps the selection-time code and the typed text when the diff loads again', async () => {
      const diffFn = vi.fn(async () => ({ patch: PATCH }));
      const ops = makeOps({ diff: diffFn });
      const { rerender } = render(<ChangesTab workbench={WB} chat={chat} ops={ops} visible turnsEnded={0} />);
      fireEvent.click(await screen.findByRole('button', { name: /a\.ts/ }));
      await screen.findByTestId('patch-diff');
      fireEvent.click(screen.getByRole('button', { name: 'gutter 2-3' }));
      fireEvent.change(screen.getByLabelText('Line comment'), { target: { value: 'Half typed' } });
      diffFn.mockImplementation(async () => ({ patch: ['@@ -1,2 +1,3 @@', ' one', '+NEW', '+OTHER'].join('\n') }));
      rerender(<ChangesTab workbench={WB} chat={chat} ops={ops} visible turnsEnded={1} />);
      await waitFor(() => expect(diffFn).toHaveBeenCalledTimes(2));
      expect(screen.getByLabelText('Line comment')).toHaveValue('Half typed');
      fireEvent.click(screen.getByRole('button', { name: 'Add comment' }));
      expect(drafts()[0].code).toEqual(['TWO', 'three']);
    });

    it('keeps an open box when the branch head moves', async () => {
      const diffFn = vi.fn(async () => ({ patch: PATCH }));
      const head = (headSha: string) => makeOps({ diff: diffFn, changes: vi.fn(async () => ({ ...changes([['a.ts', 1]]), headSha })) });
      const ops1 = head('h1');
      const { rerender } = render(<ChangesTab workbench={WB} chat={chat} ops={ops1} visible turnsEnded={0} />);
      fireEvent.click(await screen.findByRole('button', { name: /a\.ts/ }));
      await screen.findByTestId('patch-diff');
      fireEvent.click(screen.getByRole('button', { name: 'gutter 2-3' }));
      fireEvent.change(screen.getByLabelText('Line comment'), { target: { value: 'Half typed' } });
      rerender(<ChangesTab workbench={{ ...WB, changesEtag: 'new' }} chat={chat} ops={ops1} visible turnsEnded={0} />);
      await waitFor(() => expect(ops1.changes).toHaveBeenCalledTimes(2));
      expect(screen.getByLabelText('Line comment')).toHaveValue('Half typed');
    });

    it('stores at most the capped quote of a wide range', async () => {
      const long = ['@@ -1,0 +1,30 @@', ...Array.from({ length: 30 }, (_, i) => `+${'x'.repeat(i === 0 ? 1000 : 3)}`)].join('\n');
      const ops = makeOps({ diff: vi.fn(async () => ({ patch: long })) });
      render(<ChangesTab workbench={WB} chat={chat} ops={ops} visible turnsEnded={0} />);
      fireEvent.click(await screen.findByRole('button', { name: /a\.ts/ }));
      await screen.findByTestId('patch-diff');
      // The stub's gutter selects lines 2-3; a wider range goes through the same quote.
      fireEvent.click(screen.getByRole('button', { name: 'gutter 2-3' }));
      fireEvent.change(screen.getByLabelText('Line comment'), { target: { value: 'x' } });
      fireEvent.click(screen.getByRole('button', { name: 'Add comment' }));
      expect(drafts()[0].code).toEqual(['xxx', 'xxx']);
    });

    it.each([
      ['the session cannot take a message', { unavailable: 'Archived.', readUnavailable: null }],
    ])('hides "Add and send" when %s', async (_name, over) => {
      const ops = makeOps({ diff: vi.fn(async () => ({ patch: PATCH })), ...over } as Partial<WorkbenchOps>);
      render(<ChangesTab workbench={WB} chat={chat} ops={ops} visible turnsEnded={0} />);
      fireEvent.click(await screen.findByRole('button', { name: /a\.ts/ }));
      await screen.findByTestId('patch-diff');
      fireEvent.click(screen.getByRole('button', { name: 'gutter 2-3' }));
      expect(screen.queryByRole('button', { name: 'Add and send' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Add comment' })).toBeInTheDocument();
    });

    it('hides "Add and send" while a send runs', async () => {
      seed(draft({ id: 'y', path: 'b.ts' }));
      let finish: (v: { queued: boolean }) => void = () => {};
      const send = vi.fn(() => new Promise<{ queued: boolean }>((resolve) => { finish = resolve; }));
      await openFile(send as unknown as WorkbenchOps['send']);
      fireEvent.click(screen.getByRole('button', { name: /Send to agent/ }));
      fireEvent.click(screen.getByRole('button', { name: 'gutter 2-3' }));
      expect(screen.queryByRole('button', { name: 'Add and send' })).not.toBeInTheDocument();
      await act(async () => finish({ queued: false }));
      expect(screen.getByRole('button', { name: 'Add and send' })).toBeInTheDocument();
    });

    it('keeps the drafts bar under the merged notice, and a draft opens the branch diff', async () => {
      seed(draft());
      const ops = makeOps({ diff: vi.fn(async () => ({ patch: PATCH })) });
      render(<ChangesTab workbench={{ ...WB, pr: { number: 42, url: 'u', state: 'merged', mergeable: 'unknown', ciStatus: 'none' } }} chat={chat} ops={ops} visible turnsEnded={0} />);
      expect(screen.getByText(/merged/)).toBeInTheDocument();
      expect(screen.getByTestId('comment-bar')).toHaveTextContent('1 comment ready to send');
      fireEvent.click(screen.getByRole('button', { name: /1 comment ready to send/ }));
      fireEvent.click(screen.getByTitle('a.ts: Line 2'));
      await screen.findByTestId('patch-diff');
      expect(screen.getByTestId('diff-comment')).toHaveTextContent('Rename this');
    });

    it('"Add and send" adds the draft and sends every draft as one message', async () => {
      seed(draft({ id: 'y', path: 'b.ts', text: 'Add a test' }));
      const send = vi.fn(async () => ({ queued: false }));
      await openFile(send);
      fireEvent.click(screen.getByRole('button', { name: 'gutter 2-3' }));
      fireEvent.change(screen.getByLabelText('Line comment'), { target: { value: 'Merge these' } });
      fireEvent.click(screen.getByRole('button', { name: 'Add and send' }));
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      const [, input] = send.mock.calls[0] as unknown as [WorkbenchChat, { text: string }];
      expect(input.text).toContain('I left 2 comments on the diff');
      expect(input.text).toContain('Merge these');
      expect(input.text).toContain('Add a test');
      await waitFor(() => expect(drafts()).toEqual([]));
    });

    it('"N comments ready to send" sends them to the agent as one message', async () => {
      seed(draft(), draft({ id: 'y', startLine: 9, endLine: 10, text: 'Add a test' }));
      const send = vi.fn(async () => ({ queued: false }));
      render(<ChangesTab workbench={WB} chat={chat} ops={makeOps({ send } as Partial<WorkbenchOps>)} visible turnsEnded={0} />);
      await screen.findByText('a.ts');
      expect(screen.getByTestId('comment-bar')).toHaveTextContent('2 comments ready to send');
      fireEvent.click(screen.getByRole('button', { name: /Send to agent/ }));
      await waitFor(() => expect(drafts()).toEqual([]));
      expect(send).toHaveBeenCalledTimes(1);
      const [target, input] = send.mock.calls[0] as unknown as [WorkbenchChat, { text: string }];
      expect(target.id).toBe(chat.id);
      expect(input.text).toContain('I left 2 comments on the diff');
      expect(input.text).toContain('Rename this');
      expect(input.text).toContain('Add a test');
      expect(screen.queryByTestId('comment-bar')).not.toBeInTheDocument();
    });

    it('keeps the comments when the send fails', async () => {
      seed(draft());
      const send = vi.fn(async () => {
        throw new Error('Down');
      });
      render(<ChangesTab workbench={WB} chat={chat} ops={makeOps({ send } as Partial<WorkbenchOps>)} visible turnsEnded={0} />);
      await screen.findByText('a.ts');
      fireEvent.click(screen.getByRole('button', { name: /Send to agent/ }));
      await waitFor(() => expect(send).toHaveBeenCalled());
      expect(drafts()).toHaveLength(1);
      expect(toast.error).toHaveBeenCalledWith('Could not send the comments', 'Down');
    });

    it('a draft in the bar opens its file', async () => {
      seed(draft({ path: 'b.ts' }));
      render(<ChangesTab workbench={WB} chat={chat} ops={makeOps()} visible turnsEnded={0} />);
      await screen.findByText('a.ts');
      fireEvent.click(screen.getByRole('button', { name: /1 comment ready to send/ }));
      fireEvent.click(screen.getByTitle('b.ts: Line 2'));
      const list = within(screen.getByTestId('changes-file-list'));
      await waitFor(() => expect(list.getByRole('button', { name: /b\.ts/ })).toHaveAttribute('aria-expanded', 'true'));
    });

    it('keeps drafts per session, across a remount', async () => {
      seed(draft());
      const { unmount } = render(<ChangesTab workbench={WB} chat={chat} ops={makeOps()} visible turnsEnded={0} />);
      await screen.findByTestId('comment-bar');
      unmount();
      render(<ChangesTab workbench={{ ...WB, id: 'other' }} chat={chat} ops={makeOps()} visible turnsEnded={0} />);
      await screen.findByText('a.ts');
      expect(screen.queryByTestId('comment-bar')).not.toBeInTheDocument();
      expect(JSON.parse(window.localStorage.getItem('talyn.diffComments.v1') ?? '{}')[WB.id]).toHaveLength(1);
    });
  });

  describe('a sleeping sandbox', () => {
    const asleep = (agoMs: number): WorkbenchChanges => ({
      ...changes([['a.ts', 1]]),
      snapshotAt: new Date(Date.now() - agoMs).toISOString(),
    });
    const renderTab = (ops: WorkbenchOps) =>
      render(<ChangesTab workbench={WB} chat={chat} ops={ops} visible turnsEnded={0} />);

    it.each([
      [10_000, 'just now'],
      [5 * 60_000, '5m ago'],
      [3 * 3_600_000, '3h ago'],
    ])('says the list is from %i ms ago as "%s"', async (agoMs, text) => {
      renderTab(makeOps({ changes: vi.fn(async () => asleep(agoMs)) }));
      expect(await screen.findByTestId('changes-asleep')).toHaveTextContent(
        `Sandbox is asleep. Showing changes from ${text}.`,
      );
      expect(screen.getByRole('button', { name: /a\.ts/ })).toBeInTheDocument();
    });

    it('shows no asleep line for a live list', async () => {
      renderTab(makeOps());
      await screen.findByRole('button', { name: /a\.ts/ });
      expect(screen.queryByTestId('changes-asleep')).not.toBeInTheDocument();
    });

    const tick = async (ms: number) => {
      await act(async () => {
        vi.advanceTimersByTime(ms);
      });
    };
    const runningChat = (status: string) =>
      useWorkbenchStore.setState({ chats: { [WB.id]: [{ ...chat, status }] as WorkbenchChat[] } });

    it('never polls a stored list, and never asks for live on its own', async () => {
      vi.useFakeTimers();
      try {
        runningChat('running');
        const changesFn = vi.fn(async () => asleep(60_000));
        renderTab(makeOps({ changes: changesFn }));
        for (let i = 0; i < 3; i++) await tick(CHANGES_REFRESH_MS);
        expect(changesFn).toHaveBeenCalledTimes(1);
        expect((changesFn.mock.calls as unknown[][])[0][0]).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ['a turn runs', 'running', true],
      ['nothing runs', 'idle', false],
    ])('polls a live list only while a turn or script runs: %s', async (_name, status, polls) => {
      vi.useFakeTimers();
      try {
        runningChat(status);
        const changesFn = vi.fn(async () => changes([['a.ts', 1]]));
        render(<ChangesTab workbench={WB} chat={null} ops={makeOps({ changes: changesFn })} visible turnsEnded={0} />);
        for (let i = 0; i < 3; i++) await tick(CHANGES_REFRESH_MS);
        if (polls) expect(changesFn.mock.calls.length).toBeGreaterThan(2);
        else expect(changesFn).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('polls a live list while a script runs', async () => {
      vi.useFakeTimers();
      try {
        useWorkbenchStore.setState({ chats: {}, scriptOutput: { [WB.id]: { run: { chunks: [], total: 0, running: true, exitCode: null } } } });
        const changesFn = vi.fn(async () => changes([['a.ts', 1]]));
        render(<ChangesTab workbench={WB} chat={null} ops={makeOps({ changes: changesFn })} visible turnsEnded={0} />);
        for (let i = 0; i < 3; i++) await tick(CHANGES_REFRESH_MS);
        expect(changesFn.mock.calls.length).toBeGreaterThan(2);
      } finally {
        useWorkbenchStore.setState({ scriptOutput: {} });
        vi.useRealTimers();
      }
    });

    it('fetches again when the session gets a new stored copy or a new diff stat', async () => {
      const changesFn = vi.fn(async () => asleep(60_000));
      const ops = makeOps({ changes: changesFn });
      const props = { chat, ops, visible: true, turnsEnded: 0 };
      const view = render(<ChangesTab workbench={{ ...WB, changesEtag: 'e1' }} {...props} />);
      await waitFor(() => expect(changesFn).toHaveBeenCalledTimes(1));
      view.rerender(<ChangesTab workbench={{ ...WB, changesEtag: 'e2' }} {...props} />);
      await waitFor(() => expect(changesFn).toHaveBeenCalledTimes(2));
      view.rerender(<ChangesTab workbench={{ ...WB, changesEtag: 'e2', diffStat: { added: 9, removed: 0, files: 1 } }} {...props} />);
      await waitFor(() => expect(changesFn).toHaveBeenCalledTimes(3));
    });

    it('the banner button wakes the box', async () => {
      const changesFn = vi.fn().mockResolvedValueOnce(asleep(60_000)).mockResolvedValue(changes([['a.ts', 1]]));
      renderTab(makeOps({ changes: changesFn }));
      fireEvent.click(await screen.findByRole('button', { name: 'Refresh from the sandbox' }));
      expect(changesFn).toHaveBeenLastCalledWith({ live: true });
      await waitFor(() => expect(screen.queryByTestId('changes-asleep')).not.toBeInTheDocument());
    });

    it('says an archived session is archived, and offers no wake', async () => {
      renderTab(makeOps({ changes: vi.fn(async () => ({ ...asleep(60_000), storedReason: 'archived' as const })) }));
      expect(await screen.findByTestId('changes-asleep')).toHaveTextContent('This session is archived. Showing changes from 1m ago.');
      expect(screen.queryByRole('button', { name: 'Refresh from the sandbox' })).not.toBeInTheDocument();
    });

    it('the refresh button wakes the box, spins while it runs, then shows the live list', async () => {
      let finish: (value: WorkbenchChanges) => void = () => {};
      const changesFn = vi
        .fn()
        .mockResolvedValueOnce(asleep(60_000))
        .mockImplementationOnce(() => new Promise<WorkbenchChanges>((resolve) => { finish = resolve; }));
      renderTab(makeOps({ changes: changesFn }));
      await screen.findByTestId('changes-asleep');
      const refresh = screen.getByRole('button', { name: 'Refresh the changes' });
      fireEvent.click(refresh);
      expect(changesFn).toHaveBeenLastCalledWith({ live: true });
      await waitFor(() => expect(refresh.querySelector('svg')).toHaveClass('animate-spin'));
      await act(async () => finish(changes([['b.ts', 4]])));
      expect(await screen.findByRole('button', { name: /b\.ts/ })).toBeInTheDocument();
      expect(screen.queryByTestId('changes-asleep')).not.toBeInTheDocument();
      expect(refresh.querySelector('svg')).not.toHaveClass('animate-spin');
    });

    const notStored = () => Object.assign(new Error('The sandbox is asleep.'), { status: 409, code: 'snapshot_unavailable' });

    it('a sleeping box with no stored list says so and wakes only on the button', async () => {
      const changesFn = vi.fn()
        .mockRejectedValueOnce(notStored())
        .mockImplementationOnce(() => new Promise<never>(() => {}));
      renderTab(makeOps({ changes: changesFn }));
      expect(await screen.findByTestId('changes-asleep-empty')).toHaveTextContent('Sandbox is asleep.');
      expect(changesFn).toHaveBeenCalledTimes(1);
      expect(changesFn).toHaveBeenLastCalledWith(undefined);
      expect(screen.queryByText('The sandbox is asleep.')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Wake the sandbox' }));
      expect(changesFn).toHaveBeenLastCalledWith({ live: true });
    });

    it('loads the stored diff of a stored list, with no wake', async () => {
      const ops = makeOps({
        changes: vi.fn(async () => asleep(60_000)),
        diff: vi.fn(() => new Promise<never>(() => {})),
      });
      renderTab(ops);
      fireEvent.click(await screen.findByRole('button', { name: /a\.ts/ }));
      expect(await screen.findByText('Loading diff…')).toBeInTheDocument();
      expect(ops.diff).toHaveBeenCalledWith('a.ts', 'combined', undefined);
    });

    it.each([
      ['not stored', false, 'This diff is not stored.'],
      ['too large to store', true, 'This diff is not stored (too large).'],
    ])('a diff that is %s offers a wake, and the wake reads it live', async (_name, tooLarge, text) => {
      const diff = vi.fn()
        .mockRejectedValueOnce(notStored())
        .mockImplementationOnce(() => new Promise<never>(() => {}));
      renderTab(makeOps({
        changes: vi.fn(async () => ({ ...asleep(60_000), patch: { available: false, ...(tooLarge ? { tooLarge: true } : {}) } })),
        diff,
      }));
      fireEvent.click(await screen.findByRole('button', { name: /a\.ts/ }));
      expect(await screen.findByTestId('diff-not-stored')).toHaveTextContent(text);
      fireEvent.click(screen.getByRole('button', { name: 'Wake the sandbox to see it' }));
      expect(await screen.findByText('Waking the sandbox to load the diff…')).toBeInTheDocument();
      expect(diff).toHaveBeenLastCalledWith('a.ts', 'combined', { live: true });
    });

    it('says a diff came from GitHub', async () => {
      renderTab(makeOps({
        changes: vi.fn(async () => asleep(60_000)),
        diff: vi.fn(async () => ({ patch: 'diff --git a/a.ts b/a.ts\n+x\n', source: 'github' as const, mergeBase: 'abcdef1234' })),
      }));
      fireEvent.click(await screen.findByRole('button', { name: /a\.ts/ }));
      expect(await screen.findByTestId('diff-from-github')).toHaveTextContent('From GitHub at abcdef1.');
    });
  });
});
