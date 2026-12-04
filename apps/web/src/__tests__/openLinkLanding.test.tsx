import { StrictMode } from 'react';
import type { Session } from '@supabase/supabase-js';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  signInWithOAuth: vi.fn(),
  trackEvent: vi.fn(),
  openSession: vi.fn(),
  openTask: vi.fn(),
  apiConnection: vi.fn(),
  initialDataLoad: vi.fn(() => ({ loaded: true })),
}));

vi.mock('../lib/supabase', () => ({
  isSupabaseConfigured: () => true,
  getSupabase: () => ({
    auth: {
      getSession: mocks.getSession,
      signInWithOAuth: mocks.signInWithOAuth,
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    },
  }),
}));
vi.mock('../lib/analytics', () => ({ trackEvent: mocks.trackEvent }));
vi.mock('../components/Analytics', () => ({ Analytics: () => null }));
vi.mock('../components/layout/AppShell', () => ({ AppShell: () => null }));
vi.mock('../components/onboarding/OnboardingWizard', () => ({ OnboardingWizard: () => null }));
vi.mock('../components/widgets/BlinkingOwl', () => ({ BlinkingOwl: () => null }));
vi.mock('../components/StartingSpinner', () => ({ StartingSpinner: () => <div>Starting</div> }));
vi.mock('../components/ui/toaster', () => ({ Toaster: () => null }));
vi.mock('../components/ui/title-tooltip', () => ({ TitleTooltipLayer: () => null }));
vi.mock('../hooks/useClosePopupAfterGithub', () => ({ useClosePopupAfterGithub: vi.fn() }));
vi.mock('../hooks/useApi', () => ({
  useApiConnection: mocks.apiConnection,
  useInitialDataLoad: mocks.initialDataLoad,
}));
vi.mock('../stores/workspace', () => ({ useWorkspaceStore: () => true }));
vi.mock('../stores/diffComments', () => ({ useDiffCommentsStore: { getState: () => ({ clearAll: vi.fn() }) } }));
vi.mock('../routes/OpenSession', () => ({
  // A signed-out visitor gets the desktop attempt first; the mock misses it at once.
  OpenSession: ({ onBrowserFallback }: { onBrowserFallback?: () => void }) => {
    mocks.openSession({ signedOut: Boolean(onBrowserFallback) });
    if (onBrowserFallback) queueMicrotask(onBrowserFallback);
    return <div>Session handler</div>;
  },
}));
vi.mock('../routes/OpenTask', () => ({ OpenTask: () => { mocks.openTask(); return <div>Task handler</div>; } }));

const heading = 'This pull request was opened by a Talyn session';
const signedInSession = { user: { id: 'user-1' }, access_token: 'token' } as Session;
const kinds = ['session', 'task'] as const;

function mount() {
  return render(<StrictMode><App /></StrictMode>);
}

function landingViews() {
  return mocks.trackEvent.mock.calls.filter(([event]) => event === 'open_link_landing_viewed');
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ data: { session: null } });
  mocks.signInWithOAuth.mockResolvedValue({ error: null });
  sessionStorage.clear();
});
afterEach(cleanup);

describe('open link landing', () => {
  it.each(kinds)('shows the logged-out %s landing once without opening private content', async (kind) => {
    const path = `/open/${kind}/private-id`;
    window.history.replaceState({}, '', path);
    const view = mount();

    expect(await screen.findByRole('heading', { name: heading })).toBeTruthy();
    expect(screen.getByText(/Talyn runs Claude Code or Codex in cloud sandboxes on your own subscription/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign in to open the session' })).toBeTruthy();
    expect(window.location.pathname).toBe(path);
    expect(landingViews()).toEqual([['open_link_landing_viewed', { kind }]]);
    // A session link tries the desktop app first; that loads no private data either.
    if (kind === 'session') expect(mocks.openSession).toHaveBeenCalledWith({ signedOut: true });
    else expect(mocks.openSession).not.toHaveBeenCalled();
    expect(mocks.openTask).not.toHaveBeenCalled();
    expect(mocks.apiConnection).not.toHaveBeenCalled();
    expect(mocks.initialDataLoad).not.toHaveBeenCalled();
    expect(screen.queryByText('private-id')).toBeNull();

    view.rerender(<StrictMode><App /></StrictMode>);
    expect(landingViews()).toHaveLength(1);

    const link = screen.getByRole('link', { name: 'New to Talyn? See how it works' });
    expect(link.getAttribute('href')).toBe(
      `https://www.talyn.dev/?utm_source=talyn_app&utm_medium=pr_footer&utm_campaign=open_${kind}_link`
    );
    link.addEventListener('click', (event) => event.preventDefault());
    fireEvent.click(link);
    expect(mocks.trackEvent).toHaveBeenCalledWith('open_link_learn_more_clicked', { kind });
  });

  it.each(kinds)('keeps the %s return path through GitHub sign-in', async (kind) => {
    const path = `/open/${kind}/private-id?from=footer`;
    window.history.replaceState({}, '', path);
    mount();

    fireEvent.click(await screen.findByRole('button', { name: 'Sign in to open the session' }));
    await waitFor(() => expect(mocks.signInWithOAuth).toHaveBeenCalledWith({
      provider: 'github',
      options: { redirectTo: `${window.location.origin}/auth/callback` },
    }));
    expect(mocks.trackEvent).toHaveBeenCalledWith('signin_clicked', { source: 'open_link' });
    expect(landingViews()).toHaveLength(1);

    cleanup();
    mocks.getSession.mockResolvedValue({ data: { session: signedInSession } });
    mocks.trackEvent.mockClear();
    window.history.replaceState({}, '', '/auth/callback?code=oauth-code');
    mount();

    await screen.findByText(kind === 'session' ? 'Session handler' : 'Task handler');
    expect(window.location.pathname + window.location.search).toBe(path);
    expect(screen.queryByRole('heading', { name: heading })).toBeNull();
    expect(landingViews()).toHaveLength(0);
  });

  it.each(kinds)('uses the existing %s handler when signed in', async (kind) => {
    mocks.getSession.mockResolvedValue({ data: { session: signedInSession } });
    window.history.replaceState({}, '', `/open/${kind}/private-id`);
    mount();

    await screen.findByText(kind === 'session' ? 'Session handler' : 'Task handler');
    if (kind === 'session') expect(mocks.openSession).toHaveBeenCalledWith({ signedOut: false });
    else expect(mocks.openTask).toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: heading })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign in to open the session' })).toBeNull();
    expect(landingViews()).toHaveLength(0);
  });

  it.each(kinds)('waits for auth before showing the %s landing', (kind) => {
    mocks.getSession.mockReturnValue(new Promise(() => {}));
    window.history.replaceState({}, '', `/open/${kind}/private-id`);
    mount();

    expect(screen.getByText('Starting')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: heading })).toBeNull();
    expect(landingViews()).toHaveLength(0);
    expect(mocks.openSession).not.toHaveBeenCalled();
    expect(mocks.openTask).not.toHaveBeenCalled();
  });

  it('keeps the ordinary login screen', async () => {
    window.history.replaceState({}, '', '/login');
    mount();

    expect(screen.getByRole('heading', { name: 'Talyn' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with GitHub' }));
    await waitFor(() => expect(mocks.signInWithOAuth).toHaveBeenCalled());
    expect(mocks.trackEvent).toHaveBeenCalledWith('signin_clicked');
    expect(landingViews()).toHaveLength(0);
    expect(screen.queryByRole('link', { name: 'New to Talyn? See how it works' })).toBeNull();
  });
});
