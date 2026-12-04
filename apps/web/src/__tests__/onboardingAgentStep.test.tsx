import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

/**
 * The agent step of the onboarding wizard: a fleet workspace must connect
 * Claude or Codex, PostHog Code is not offered there, and a workspace with no
 * fleet keeps the PostHog Code path so it is not trapped.
 */

vi.mock('../lib/api', () => ({
  ApiError: class extends Error { status?: number; code?: string },
  loadAllRepos: vi.fn().mockResolvedValue([]),
  mergeRepos: vi.fn(),
  api: {
    github: {
      getStatus: vi.fn().mockResolvedValue({ configured: true, connected: true }),
      listInstallations: vi.fn().mockResolvedValue([]),
      getUser: vi.fn().mockResolvedValue({ login: 'octocat' }),
      installViaApp: vi.fn().mockResolvedValue({ installUrl: 'x', manageUrl: 'y' }),
    },
    repositories: { list: vi.fn().mockResolvedValue([]) },
    workspaces: { list: vi.fn().mockResolvedValue([]), create: vi.fn() },
    environments: { list: vi.fn().mockResolvedValue([]) },
    cloudProviders: {
      list: vi.fn().mockResolvedValue([]),
      fleetAccounts: { list: vi.fn().mockResolvedValue({ accounts: [], switchAtPercent: 95, active: { claude: null, codex: null, antigravity: null } }) },
    },
    posthog: { getStatus: vi.fn().mockResolvedValue({ connected: false }) },
    features: { get: vi.fn().mockResolvedValue(null) },
    ws: { on: vi.fn().mockReturnValue(() => {}) },
  },
}));
vi.mock('../lib/analytics', () => ({ trackEvent: vi.fn() }));

const { OnboardingWizard } = await import('../components/onboarding/OnboardingWizard');

const REPO = { id: 'r1', workspaceId: 'ws1', owner: 'acme', repo: 'app', fullName: 'acme/app' };

function nextButton() {
  return [...document.querySelectorAll('button')].find((b) => /^next/i.test(b.textContent ?? ''));
}

async function setup(options: {
  providers: unknown[];
  posthogConnected?: boolean;
  github?: boolean;
  repos?: unknown[];
  features?: unknown;
}) {
  const { api } = await import('../lib/api');
  const { useWorkspaceStore } = await import('../stores/workspace');
  vi.mocked(api.cloudProviders.list).mockResolvedValue(options.providers as never);
  vi.mocked(api.posthog.getStatus).mockResolvedValue({ connected: options.posthogConnected ?? false } as never);
  vi.mocked(api.github.getStatus).mockResolvedValue({
    configured: true,
    connected: options.github ?? true,
  } as never);
  useWorkspaceStore.setState({
    currentWorkspaceId: 'ws1',
    repositories: (options.repos ?? [REPO]) as never,
    cloudProviders: null,
    posthogStatus: null,
    features: (options.features ?? null) as never,
  });
}

async function walkToAgentStep() {
  render(<OnboardingWizard />);
  await waitFor(() => expect(nextButton()?.hasAttribute('disabled')).toBe(false));
  fireEvent.click(nextButton()!);
  fireEvent.click(nextButton()!);
  await screen.findByText('Connect your agent', { selector: 'h2' });
}

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
});

describe('agent step gating', () => {
  it.each([
    ['claude connected', ['claude'], false, true],
    ['codex connected', ['codex'], false, true],
    ['both connected', ['claude', 'codex'], false, true],
    ['nothing connected', [], false, false],
    ['only PostHog Code connected', [], true, false],
  ])('fleet offered, %s', async (_name, agents, posthogConnected, canAdvance) => {
    await setup({
      providers: [{ type: 'selfhosted', connected: agents.length > 0, connectedAgents: agents }],
      posthogConnected,
    });
    await walkToAgentStep();

    await waitFor(() => expect(screen.queryByText('Checking your agents...')).toBeNull());
    expect(screen.getByRole('button', { name: /Claude/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Codex/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /PostHog Code/ })).toBeNull();
    expect(nextButton()?.hasAttribute('disabled')).toBe(!canAdvance);
    expect(screen.queryByText('Connect Claude or ChatGPT to start sessions, or skip for now.') !== null).toBe(!canAdvance);
  });

  it.each([
    ['connected', true, true],
    ['not connected', false, false],
  ])('no fleet, PostHog Code %s keeps the PostHog Code path', async (_name, posthogConnected, canAdvance) => {
    await setup({ providers: [{ type: 'posthog_code', connected: posthogConnected }], posthogConnected });
    await walkToAgentStep();

    await screen.findByRole('button', { name: /PostHog Code/ });
    expect(screen.queryByRole('button', { name: /Claude/ })).toBeNull();
    expect(nextButton()?.hasAttribute('disabled')).toBe(!canAdvance);
    expect(screen.queryByText('Connect PostHog Code to start sessions, or skip for now.') !== null).toBe(!canAdvance);
  });
});

describe('with PostHog Code retired', () => {
  it.each([
    ['not connected, hidden', false, false],
    ['connected, still shown', true, true],
  ])('no fleet, PostHog Code %s', async (_name, posthogConnected, shown) => {
    await setup({ providers: [{ type: 'posthog_code', connected: posthogConnected }], posthogConnected });
    const { useWorkspaceStore } = await import('../stores/workspace');
    useWorkspaceStore.setState({ features: { posthogCodeRetired: true } as never });
    await walkToAgentStep();

    await waitFor(() => expect(screen.queryByText('Checking your agents...')).toBeNull());
    if (shown) await screen.findByRole('button', { name: /PostHog Code/ });
    else await waitFor(() => expect(screen.queryByRole('button', { name: /PostHog Code/ })).toBeNull());
  });

  it('names only Claude or Codex when nothing can be connected', async () => {
    await setup({ providers: [], posthogConnected: false });
    const { useWorkspaceStore } = await import('../stores/workspace');
    useWorkspaceStore.setState({ features: { posthogCodeRetired: true } as never });
    await walkToAgentStep();

    await screen.findByText(/Sessions run on Claude or Codex\./);
    expect(screen.getByText('Connect Claude or ChatGPT to start sessions, or skip for now.')).toBeTruthy();
    expect(screen.queryByText(/Connect PostHog Code/)).toBeNull();
  });
});

function skipButton() {
  return screen.queryByRole('button', { name: 'Skip for now' });
}

describe('skip at the agent step', () => {
  it('shows Skip for now only while no session agent is connected', async () => {
    await setup({ providers: [{ type: 'selfhosted', connected: true, connectedAgents: ['claude'] }] });
    await walkToAgentStep();
    await waitFor(() => expect(nextButton()?.hasAttribute('disabled')).toBe(false));
    expect(skipButton()).toBeNull();
  });

  it.each([
    ['fleet offered', [{ type: 'selfhosted', connected: false, connectedAgents: [] }]],
    ['no fleet', [{ type: 'posthog_code', connected: false }]],
  ])('%s: skipping tracks the event, opens the pull requests and finishes onboarding', async (_name, providers) => {
    const { trackEvent } = await import('../lib/analytics');
    const { useWorkspaceStore } = await import('../stores/workspace');
    const { useNavigationStore } = await import('../stores/navigation');
    const originalNavigate = useNavigationStore.getState().navigate;
    const navigate = vi.fn();
    useNavigationStore.setState({ navigate } as never);
    await setup({ providers });
    await walkToAgentStep();
    await waitFor(() => expect(screen.queryByText('Checking your agents...')).toBeNull());
    expect(screen.getByText('You can still track and merge pull requests.')).toBeTruthy();

    fireEvent.click(skipButton()!);

    expect(trackEvent).toHaveBeenCalledWith('onboarding_agent_skipped');
    expect(trackEvent).toHaveBeenCalledWith(
      'onboarding_completed',
      expect.objectContaining({ agent_skipped: true, agent_connected: false, agent_mode: 'none' })
    );
    expect(trackEvent).not.toHaveBeenCalledWith('onboarding_step_completed', { step: 'agent' });
    expect(navigate).toHaveBeenCalledWith({ view: 'prs', tab: 'my_prs' }, { replace: true });
    expect(useWorkspaceStore.getState().onboardingComplete).toBe(true);
    expect(useWorkspaceStore.getState().justOnboarded).toBe(true);
    useNavigationStore.setState({ navigate: originalNavigate });
  });

  it('tracks the option the user picks', async () => {
    const { trackEvent } = await import('../lib/analytics');
    await setup({ providers: [{ type: 'selfhosted', connected: false, connectedAgents: [] }] });
    await walkToAgentStep();
    fireEvent.click(await screen.findByRole('button', { name: /Codex/ }));
    expect(trackEvent).toHaveBeenCalledWith('onboarding_agent_option_selected', { agent: 'codex' });
  });
});

describe('hints under a disabled Next', () => {
  it('names the GitHub requirement', async () => {
    await setup({ providers: [], github: false });
    render(<OnboardingWizard />);
    expect(
      await screen.findByText(
        'Connect GitHub and install the Talyn GitHub App on at least one account to continue.'
      )
    ).toBeTruthy();
    expect(nextButton()?.hasAttribute('disabled')).toBe(true);
  });

  it('names the repository requirement', async () => {
    await setup({ providers: [], repos: [] });
    render(<OnboardingWizard />);
    await waitFor(() => expect(nextButton()?.hasAttribute('disabled')).toBe(false));
    fireEvent.click(nextButton()!);
    expect(await screen.findByText('Choose at least one repository to continue.')).toBeTruthy();
    expect(nextButton()?.hasAttribute('disabled')).toBe(true);
  });
});

describe('GitHub status polling during onboarding', () => {
  it('re-checks on an interval until connected, then stops', async () => {
    vi.useFakeTimers();
    try {
      const { api } = await import('../lib/api');
      const { renderHook, act } = await import('@testing-library/react');
      const { useGithubConnection } = await import('../hooks/useGithubConnection');
      const getStatus = vi.mocked(api.github.getStatus);
      getStatus.mockReset();
      getStatus.mockResolvedValueOnce({ configured: true, connected: false } as never);
      getStatus.mockResolvedValue({ configured: true, connected: true } as never);

      const { result } = renderHook(() => useGithubConnection('ws1', { pollMs: 1000 }));
      await act(async () => {});
      expect(result.current.status?.connected).toBe(false);

      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      expect(result.current.status?.connected).toBe(true);

      const calls = getStatus.mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(5000);
      });
      expect(getStatus.mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the desktop app hint', () => {
  const HINT = /Already use Claude Code or Codex on your computer\?/;
  const FLEET = [{ type: 'selfhosted', connected: false, connectedAgents: [] }];

  async function events(name: string) {
    const { trackEvent } = await import('../lib/analytics');
    return vi.mocked(trackEvent).mock.calls.filter(([event]) => event === name);
  }

  it.each([
    ['flag on', { onboardingLocalAgent: true }, true],
    ['flag off', { onboardingLocalAgent: false }, false],
    ['no features', undefined, false],
  ])('%s', async (_name, features, shown) => {
    await setup({ providers: FLEET, features });
    await walkToAgentStep();
    await screen.findByRole('button', { name: /^Codex/ });
    expect(screen.queryByText(HINT) !== null).toBe(shown);
    expect(screen.queryByRole('link', { name: 'Get the desktop app' }) !== null).toBe(shown);
    expect(await events('onboarding_desktop_app_suggested_viewed')).toHaveLength(shown ? 1 : 0);
    // The web app never offers a local option.
    expect(screen.queryByRole('button', { name: /on this computer/ })).toBeNull();
  });

  it('reads the flag from GET /features when the store has none', async () => {
    const { api } = await import('../lib/api');
    vi.mocked(api.features.get).mockResolvedValueOnce({ onboardingLocalAgent: true } as never);
    await setup({ providers: FLEET });
    await walkToAgentStep();
    expect(await screen.findByText(HINT)).toBeTruthy();
  });

  it('links to the download page and tracks the click', async () => {
    await setup({ providers: FLEET, features: { onboardingLocalAgent: true } });
    await walkToAgentStep();
    const link = await screen.findByRole('link', { name: 'Get the desktop app' });
    expect(link.getAttribute('href')).toBe('https://talyn.dev/download');
    expect(link.getAttribute('target')).toBe('_blank');
    fireEvent.click(link);
    expect(await events('onboarding_desktop_app_suggested_clicked')).toHaveLength(1);
  });

  it('reports the view once, also after choosing an agent and coming back', async () => {
    await setup({ providers: FLEET, features: { onboardingLocalAgent: true } });
    await walkToAgentStep();
    fireEvent.click(await screen.findByRole('button', { name: /^Codex/ }));
    expect(screen.queryByText(HINT)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Choose a different agent/ }));
    expect(await screen.findByText(HINT)).toBeTruthy();
    expect(await events('onboarding_desktop_app_suggested_viewed')).toHaveLength(1);
  });
});
