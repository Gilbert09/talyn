import '@testing-library/jest-dom';
import React from 'react';
import { render, cleanup, waitFor, screen, fireEvent } from '@testing-library/react';
import type { PRRow } from '../renderer/lib/api';
import { trackEvent } from '../renderer/lib/analytics';
import { ConnectAgentModal } from '../renderer/components/modals/ConnectAgentModal';

/**
 * The connect funnel. 29 of 46 active accounts have no agent connected and so
 * cannot delegate anything, and until now this modal — the one surface that
 * asks them at the moment they wanted work done — recorded nothing at all.
 * "We asked and they declined" and "we never asked" were the same absence.
 *
 * Two events, and the pair is the point: `connect_agent_opened` is the ask,
 * `connect_agent_dispatched` is the stashed click actually running afterwards.
 *
 * Duplicated in apps/web on purpose: the renderer is a deliberate fork.
 */

type Harness = {
  open: boolean;
  pending: unknown;
  source: string | null;
  action: string | null;
  providerReady: boolean;
  createPostHogTask: jest.Mock;
  runSkillTask: jest.Mock;
  closeConnectAgent: jest.Mock;
};
// On globalThis, not in module scope: both runners hoist their `mock` calls
// above every import, so a plain const is still in its dead zone when a
// factory first runs.
const h = (): Harness =>
  ((globalThis as unknown as { __talynConnect?: Harness }).__talynConnect ??= {
    open: false,
    pending: null,
    source: null,
    action: null,
    providerReady: false,
    createPostHogTask: jest.fn(async () => true),
    runSkillTask: jest.fn(async () => true),
    closeConnectAgent: jest.fn(),
  });

jest.mock('../renderer/lib/analytics', () => ({ trackEvent: jest.fn() }));
jest.mock('../renderer/components/panels/SettingsPanel', () => ({
  ProviderConnectCards: () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { useMarkSignInWaiting } = require('../renderer/lib/signInFunnel');
    useMarkSignInWaiting('test', (globalThis as unknown as { __signInWaiting?: boolean }).__signInWaiting === true);
    return null;
  },
}));
jest.mock('../renderer/components/panels/github/useGitHubActions', () => ({
  useGitHubActions: () => {
    const s = (globalThis as unknown as { __talynConnect: Harness }).__talynConnect;
    return {
      createPostHogTask: s.createPostHogTask,
      runSkillTask: s.runSkillTask,
      providerReady: s.providerReady,
    };
  },
}));
jest.mock('../renderer/components/widgets/PostHogCodeRetirement', () => ({ usePostHogCodeOffered: () => false }));
jest.mock('../renderer/stores/workspace', () => ({
  useWorkspaceStore: (sel: (s: unknown) => unknown) => {
    const s = (globalThis as unknown as { __talynConnect: Harness }).__talynConnect;
    return sel({
      connectAgentOpen: s.open,
      pendingCloudTask: s.pending,
      connectAgentSource: s.source,
      connectAgentAction: s.action,
      cloudProviders: null,
      closeConnectAgent: s.closeConnectAgent,
    });
  },
}));

const row = { id: 'pr1', owner: 'acme', repo: 'app', number: 7 } as unknown as PRRow;

const calls = (name: string) =>
  (trackEvent as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(
    (c) => c[0] === name
  );

beforeEach(() => {
  const s = h();
  s.open = false;
  s.pending = null;
  s.source = null;
  s.action = null;
  s.providerReady = false;
  s.createPostHogTask = jest.fn(async () => true);
  s.runSkillTask = jest.fn(async () => true);
  s.closeConnectAgent = jest.fn();
});
afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe('connect_agent_opened — the ask', () => {
  it('records the surface that asked and what was stashed', () => {
    Object.assign(h(), { open: true, source: 'pr_detail_banner', pending: { kind: 'fix', row } });
    render(<ConnectAgentModal />);
    expect(calls('connect_agent_opened')).toEqual([
      [
        'connect_agent_opened',
        { source: 'pr_detail_banner', pending_kind: 'fix', provider_ready: false },
      ],
    ]);
  });

  it.each([
    ['task_button', { kind: 'fix', row }, 'fix'],
    ['pr_detail_banner', null, 'none'],
  ] as const)('reports source %s with pending_kind %s', (source, pending, kind) => {
    Object.assign(h(), { open: true, source, pending });
    render(<ConnectAgentModal />);
    expect(calls('connect_agent_opened')[0][1]).toMatchObject({
      source,
      pending_kind: kind,
    });
  });

  it('falls back to "unknown" rather than dropping the property', () => {
    Object.assign(h(), { open: true, source: null });
    render(<ConnectAgentModal />);
    expect(calls('connect_agent_opened')[0][1]).toMatchObject({ source: 'unknown' });
  });

  it('counts one ask per open, not one per render', () => {
    Object.assign(h(), { open: true, source: 'task_button' });
    const { rerender } = render(<ConnectAgentModal />);
    rerender(<ConnectAgentModal />);
    rerender(<ConnectAgentModal />);
    expect(calls('connect_agent_opened')).toHaveLength(1);
  });

  it('asks again after the modal has closed and reopened', () => {
    Object.assign(h(), { open: true, source: 'task_button' });
    const { rerender } = render(<ConnectAgentModal />);
    h().open = false;
    rerender(<ConnectAgentModal />);
    h().open = true;
    rerender(<ConnectAgentModal />);
    expect(calls('connect_agent_opened')).toHaveLength(2);
  });

  it('says nothing while it is closed', () => {
    render(<ConnectAgentModal />);
    expect(calls('connect_agent_opened')).toHaveLength(0);
  });

  it('opens from the banner with no stashed task and shows the connect cards', () => {
    Object.assign(h(), { open: true, source: 'banner', pending: null });
    render(<ConnectAgentModal />);
    expect(calls('connect_agent_opened')[0][1]).toMatchObject({ source: 'banner', pending_kind: 'none' });
    expect(screen.getByText('Connect an agent')).toBeTruthy();
    expect(screen.queryByText('Connect an agent to run this')).toBeNull();
  });
});

describe('connect_agent_dispatched — the ask paying off', () => {
  it('fires when the stashed fix runs after a provider connects', async () => {
    Object.assign(h(), { open: true, source: 'pr_detail_banner', pending: { kind: 'fix', row } });
    const { rerender } = render(<ConnectAgentModal />);
    expect(h().createPostHogTask).not.toHaveBeenCalled();

    h().providerReady = true; // the env row lands over the websocket
    rerender(<ConnectAgentModal />);

    await waitFor(() => expect(h().createPostHogTask).toHaveBeenCalledWith(row, undefined, undefined));
    await waitFor(() =>
      expect(calls('connect_agent_dispatched')).toEqual([
        ['connect_agent_dispatched', { source: 'pr_detail_banner', pending_kind: 'fix' }],
      ])
    );
  });

  it('stays silent when the dispatch itself declines to run', async () => {
    Object.assign(h(), {
      open: true,
      source: 'task_button',
      pending: { kind: 'fix', row },
      providerReady: true,
      createPostHogTask: jest.fn(async () => false),
    });
    render(<ConnectAgentModal />);
    await waitFor(() => expect(h().closeConnectAgent).toHaveBeenCalled());
    expect(calls('connect_agent_dispatched')).toHaveLength(0);
  });

  it('never fires on an open with nothing stashed', async () => {
    Object.assign(h(), { open: true, source: 'pr_detail_banner', providerReady: true });
    render(<ConnectAgentModal />);
    await waitFor(() => expect(calls('connect_agent_opened')).toHaveLength(1));
    expect(calls('connect_agent_dispatched')).toHaveLength(0);
    expect(h().createPostHogTask).not.toHaveBeenCalled();
  });
});

describe('agent_required_prompt_viewed: an action that needs an agent', () => {
  it.each([
    ['start_session', 'Connect Claude or ChatGPT so Talyn can run this session.'],
    ['fix_pr', 'Connect Claude or ChatGPT so Talyn can fix this pull request.'],
    ['code_review', 'Connect Claude or ChatGPT so Talyn can review this pull request.'],
    ['loop', 'Connect Claude or ChatGPT so Talyn can run this scheduled rule.'],
  ])('%s: says why in one sentence and records the action', (action, sentence) => {
    Object.assign(h(), { open: true, source: 'agent_required', action });
    render(<ConnectAgentModal />);
    expect(screen.getByText(sentence)).toBeInTheDocument();
    expect(calls('agent_required_prompt_viewed')).toEqual([
      ['agent_required_prompt_viewed', { action, source: 'agent_required' }],
    ]);
  });

  it('records one prompt per open', () => {
    Object.assign(h(), { open: true, source: 'agent_required', action: 'code_review' });
    const { rerender } = render(<ConnectAgentModal />);
    rerender(<ConnectAgentModal />);
    expect(calls('agent_required_prompt_viewed')).toHaveLength(1);
  });

  it('says nothing extra for a plain connect click', () => {
    Object.assign(h(), { open: true, source: 'banner' });
    render(<ConnectAgentModal />);
    expect(calls('agent_required_prompt_viewed')).toHaveLength(0);
  });
});

describe('closing while a Claude sign-in waits for its code', () => {
  const setWaiting = (on: boolean) => { (globalThis as unknown as { __signInWaiting?: boolean }).__signInWaiting = on; };
  const backdrop = () => document.querySelector('.fixed.inset-0.bg-black\\/50') as HTMLElement;
  afterEach(() => setWaiting(false));

  it.each([
    ['waiting', true, false],
    ['not waiting', false, true],
  ])('a backdrop click while %s closes: %s', (_name, waiting, closes) => {
    setWaiting(waiting);
    Object.assign(h(), { open: true, source: 'banner' });
    render(<ConnectAgentModal />);
    fireEvent.click(backdrop());
    expect(h().closeConnectAgent).toHaveBeenCalledTimes(closes ? 1 : 0);
  });

  it('still closes from the X while waiting', () => {
    setWaiting(true);
    Object.assign(h(), { open: true, source: 'banner' });
    render(<ConnectAgentModal />);
    fireEvent.click(screen.getByRole('button', { name: /close/i }));
    expect(h().closeConnectAgent).toHaveBeenCalledTimes(1);
  });
});
