import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { PRRow } from '@talyn/client/native';
import { Alert, Keyboard } from 'react-native';

import { forgetLastRepositories } from '../features/create/model';
import { NewWorkScreen } from '../features/create/NewWorkScreen';
import { PullRequestDetailScreen } from '../features/prs/PullRequestDetailScreen';
import { WorkbenchDetailScreen } from '../features/sessions/WorkbenchDetailScreen';
import { WorkbenchRoute } from '../features/sessions/WorkbenchRoute';
import { WorkbenchListScreen } from '../features/sessions/WorkbenchListScreen';
import { DetailRoute } from '../navigation/DetailRoute';
import { chat, deferred, fixture, pr, session } from './workflowFixtures';

jest.setTimeout(15000);

let mockActive = fixture();
let mockParams: Record<string, string> = { id: 'session-one' };
let mockNetwork = 'online';
let mockWorkspace: { status: string; selected: string | null; choices: unknown[] } = { status: 'ready', selected: 'one', choices: [{ id: 'one', name: 'Test workspace' }] };
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), canGoBack: () => true };
const mockNavigation = { getState: jest.fn(), reset: jest.fn() };
jest.mock('expo-router', () => ({
  useIsFocused: () => true,
  useNavigation: () => mockNavigation,
  useLocalSearchParams: () => mockParams,
  usePathname: () => '/sessions/session-one',
  Link: ({ children }: { children: React.ReactNode }) => children,
  Redirect: ({ href }: { href: string }) => { const { Text } = jest.requireActual('react-native'); return <Text>{`Redirect ${href}`}</Text>; },
  useRouter: () => mockRouter,
  Stack: { Screen: ({ options }: { options?: { headerTitle?: () => React.ReactNode; headerRight?: () => React.ReactNode } }) => {
    const React_ = jest.requireActual('react'); const { View } = jest.requireActual('react-native');
    return React_.createElement(View, null, options?.headerTitle?.(), options?.headerRight?.());
  } },
}));
const mockContext = { getSnapshot: () => mockContextSnapshot, subscribe: () => () => {}, select: jest.fn(async () => {}) };
const mockContextSnapshot = { status: 'ready' as const, spaceId: null };
jest.mock('../auth/AuthProvider', () => ({
  useMobileRuntime: () => ({ workflow: mockActive.store, lifecycle: mockActive.lifecycle, workspace: { getSnapshot: () => mockWorkspace, select: jest.fn() },
    context: mockContext }),
  useNetwork: () => mockNetwork, useAuth: () => ({ user: { id: 'user-one' } }),
  useWorkspace: () => mockWorkspace,
}));
const mockStorage = { getItem: jest.fn(async (_key: string): Promise<string | null> => null), setItem: jest.fn(async (_key: string, _value: string) => {}) };
jest.mock('@react-native-async-storage/async-storage', () => ({ __esModule: true, default: mockStorage }));
beforeEach(() => {
  mockActive.store.dispose(); mockActive = fixture(); mockParams = { id: 'session-one' }; mockNetwork = 'online';
  forgetLastRepositories(); mockStorage.getItem.mockReset().mockResolvedValue(null); mockStorage.setItem.mockClear();
  mockWorkspace = { status: 'ready', selected: 'one', choices: [{ id: 'one', name: 'Test workspace' }] };
  mockNavigation.reset.mockClear();
  Object.values(mockRouter).forEach((value) => { if (jest.isMockFunction(value)) value.mockClear(); });
});
afterEach(() => { mockActive.store.dispose(); jest.restoreAllMocks(); });

const confirmLast = async (alert: jest.SpyInstance, label: string) => {
  const buttons = alert.mock.calls[alert.mock.calls.length - 1][2] as Array<{ text: string; onPress?(): void }>;
  await act(async () => buttons.find((button) => button.text === label)?.onPress?.());
};

describe('session controls', () => {
  it('archives from the header menu after a confirmation and leaves the screen', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    await render(<WorkbenchDetailScreen kind="session" />);
    await fireEvent.press(await screen.findByRole('button', { name: 'Session actions' }));
    expect(screen.getByRole('button', { name: 'Rename' })).toBeVisible();
    await fireEvent.press(screen.getByRole('button', { name: 'Archive' }));
    expect(alert.mock.calls[0][0]).toBe('Archive Current work?');
    expect(mockActive.api.workbenches.archive).not.toHaveBeenCalled();
    await confirmLast(alert, 'Archive');
    expect(mockActive.api.workbenches.archive).toHaveBeenCalledWith('session-one');
    expect(mockRouter.back).toHaveBeenCalled();
  });
  it('hides the next action while the keyboard is open and keeps the title', async () => {
    type Listener = (event: { endCoordinates: { height: number } }) => void;
    // Every listener of an event, as the screen has more than one keyboard reader.
    const added = new Map<string, Listener[]>();
    const listeners = { get: (name: string) => (event: Parameters<Listener>[0]) => added.get(name)?.forEach((listener) => listener(event)) };
    jest.spyOn(Keyboard, 'addListener').mockImplementation(((name: string, listener: Listener) => {
      added.set(name, [...(added.get(name) ?? []), listener]); return { remove: jest.fn() };
    }) as never);
    mockActive.api.workbenches.get.mockResolvedValue(session({ pullRequestId: null, pr: null, diffStat: { files: 1, added: 2, removed: 1 } }));
    await render(<WorkbenchDetailScreen kind="session" />);
    expect(await screen.findByRole('button', { name: 'Create PR' })).toBeVisible();
    await act(async () => listeners.get('keyboardWillShow')?.({ endCoordinates: { height: 300 } }));
    expect(screen.getByRole('header', { name: /^Current work\./ })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Create PR' })).toBeNull();
    await act(async () => listeners.get('keyboardWillHide')?.({ endCoordinates: { height: 0 } }));
    expect(screen.getByRole('button', { name: 'Create PR' })).toBeVisible();
  });
  it('renames through the prompt sheet', async () => {
    await render(<WorkbenchDetailScreen kind="session" />);
    await fireEvent.press(await screen.findByRole('button', { name: 'Session actions' }));
    await fireEvent.press(screen.getByRole('button', { name: 'Rename' }));
    await fireEvent.changeText(screen.getByLabelText('Title'), 'Better name');
    await fireEvent.press(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockActive.api.workbenches.update).toHaveBeenCalledWith('session-one', { title: 'Better name' }));
  });
  it('stops a running agent', async () => {
    mockActive.api.workbenches.get.mockResolvedValue(session({ chats: [{ ...session().chats![0], status: 'running' }] }));
    await render(<WorkbenchDetailScreen kind="session" />);
    await fireEvent.press(await screen.findByRole('button', { name: 'Session actions' }));
    await fireEvent.press(screen.getByRole('button', { name: 'Stop agent' }));
    await waitFor(() => expect(mockActive.api.workbenches.cancel).toHaveBeenCalledWith('chat-one'));
  });
  it('offers Retry on a failed start and shows a box refusal', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    mockActive.api.workbenches.get.mockResolvedValue(session({ status: 'error', error: 'The sandbox did not start.' }));
    mockActive.api.workbenches.retry.mockRejectedValueOnce({ status: 402, code: 'usage_exhausted', details: { notice: { message: 'No box-hours left.' } } });
    await render(<WorkbenchDetailScreen kind="session" />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(retry.props.accessibilityHint).toBe('The sandbox did not start.');
    await fireEvent.press(retry);
    await waitFor(() => expect(alert).toHaveBeenCalledWith('Out of box-hours', 'No box-hours left.', expect.any(Array)));
  });
  it('disables network actions offline', async () => {
    mockNetwork = 'offline';
    await mockActive.store.load('workbench', 'session-one');
    await render(<WorkbenchDetailScreen kind="session" />);
    await fireEvent.press(await screen.findByRole('button', { name: 'Session actions' }));
    expect(screen.getByRole('button', { name: 'Archive' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Share link' })).toBeEnabled();
  });
  it.each(['list', 'details'])('opens a child session menu from the thread %s', async (surface) => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    mockParams = { id: 'thread-one' };
    await render(<WorkbenchDetailScreen kind="thread" />);
    if (surface === 'details') {
      await fireEvent.press(await screen.findByRole('header', { name: /^Planning work\./ }));
    } else {
      await fireEvent.press(await screen.findByRole('button', { name: 'Related sessions (1)' }));
    }
    await fireEvent(await screen.findByRole(surface === 'details' ? 'button' : 'link', { name: /Current work/ }), 'longPress');
    expect(screen.getByRole('header', { name: 'Current work' })).toBeVisible();
    await fireEvent.press(screen.getByRole('button', { name: 'Archive' }));
    await confirmLast(alert, 'Archive');
    expect(mockActive.api.workbenches.archive).toHaveBeenCalledWith('session-one');
    expect(mockRouter.back).not.toHaveBeenCalled();
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });
  it('opens the menu from a long press on a list row', async () => {
    await render(<WorkbenchListScreen kind="session" />);
    const row = await screen.findByRole('link', { name: /Current work/ });
    await fireEvent(row, 'longPress');
    expect(screen.getByRole('header', { name: 'Current work' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Archive' })).toBeVisible();
  });
  it.each([
    [{ workbenches: true }, true],
    [{ workbenches: false }, false],
    [{}, false],
  ])('shows the new session button for features %j: %s', async (features, shown) => {
    mockActive.api.features.get.mockResolvedValue(features);
    await render(<WorkbenchListScreen kind="session" />);
    await screen.findByRole('link', { name: /Current work/ });
    await waitFor(() => expect(mockActive.api.features.get).toHaveBeenCalled());
    if (shown) {
      await fireEvent.press(await screen.findByRole('button', { name: 'New session' }));
      expect(mockRouter.push).toHaveBeenCalledWith({ pathname: '/new', params: { mode: 'session' } });
    } else {
      await act(async () => {});
      expect(screen.queryByRole('button', { name: 'New session' })).toBeNull();
    }
  });
});

describe('pull request actions', () => {
  const mine = () => pr({ authored: true, summary: { ...pr().summary, blockingReason: 'mergeable', mergeable: 'MERGEABLE', reviewDecision: 'APPROVED',
    checks: { total: 3, passed: 2, failed: 1, inProgress: 0, skipped: 0 } } });
  const openMenu = async () => fireEvent.press(await screen.findByRole('button', { name: 'Pull request actions' }));
  beforeEach(() => { mockParams = { id: 'pr-one' }; });

  it('merges after a confirmation', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    mockActive.api.pullRequests.get.mockResolvedValue({ row: mine(), fresh: null });
    await render(<PullRequestDetailScreen />);
    await fireEvent.press(await screen.findByRole('button', { name: 'Merge' }));
    expect(mockActive.api.pullRequests.merge).not.toHaveBeenCalled();
    await confirmLast(alert, 'Merge');
    expect(mockActive.api.pullRequests.merge).toHaveBeenCalledWith('pr-one');
    expect(await screen.findByText('Merged #42.')).toBeVisible();
    expect(screen.getByText('Ready to merge')).toBeVisible();
  });
  it('opens a new session on the pull request from the menu', async () => {
    await render(<PullRequestDetailScreen />);
    await waitFor(() => expect(mockActive.api.features.get).toHaveBeenCalled());
    await openMenu();
    await fireEvent.press(await screen.findByRole('button', { name: 'Open in session' }));
    expect(mockRouter.push).toHaveBeenCalledWith({ pathname: '/new', params: { mode: 'session', pullRequest: 'pr-one' } });
  });
  it.each<[string, Partial<PRRow>, Record<string, boolean>]>([
    ['a pull request with a session', { session: { id: 'session-one', name: 'Current work', status: 'active' } }, { workbenches: true }],
    ['a closed pull request', { state: 'closed' }, { workbenches: true }],
    ['an account without sessions', {}, { workbenches: false }],
  ])('offers no Open in session for %s', async (_name, patch, features) => {
    mockActive.api.features.get.mockResolvedValue(features);
    mockActive.api.pullRequests.get.mockResolvedValue({ row: pr(patch), fresh: null });
    await render(<PullRequestDetailScreen />);
    await waitFor(() => expect(mockActive.api.features.get).toHaveBeenCalled());
    await openMenu();
    expect(await screen.findByRole('button', { name: 'Refresh' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Open in session' })).toBeNull();
  });
  it('toggles the merge queue and auto-keep', async () => {
    mockActive.api.pullRequests.get.mockResolvedValue({ row: mine(), fresh: null });
    await render(<PullRequestDetailScreen />);
    const queue = await screen.findByRole('switch', { name: 'Merge queue' });
    expect(queue.props.accessibilityState).toMatchObject({ checked: false });
    await fireEvent.press(queue);
    expect(mockActive.api.pullRequests.setMergeQueue).toHaveBeenCalledWith('pr-one', true);
    const keep = await screen.findByRole('switch', { name: 'Keep mergeable' });
    await fireEvent.press(keep);
    expect(mockActive.api.pullRequests.setAutoKeepMergeable).toHaveBeenCalledWith('pr-one', true);
  });
  it('starts a fix with the agent picker when the workspace asks', async () => {
    mockActive.api.pullRequests.get.mockResolvedValue({ row: mine(), fresh: null });
    mockActive.api.workspaces.get.mockResolvedValue({ id: 'one', name: 'Test workspace', settings: { defaultCloudProvider: 'ask' }, repos: [] });
    await render(<PullRequestDetailScreen />);
    await waitFor(() => expect(mockActive.api.workspaces.get).toHaveBeenCalled());
    // A ready PR's primary is Merge, so the fix is in the menu.
    await openMenu();
    await fireEvent.press(await screen.findByRole('button', { name: 'Fix with agent' }));
    await fireEvent.press(await screen.findByRole('button', { name: 'PostHog Code' }));
    await waitFor(() => expect(mockActive.api.tasks.create).toHaveBeenCalledWith(expect.objectContaining({ assignedEnvironmentId: 'env-posthog' })));
    expect(await screen.findByText('An agent is working on this pull request.')).toBeVisible();
  });
  it('explains why a clean PR has nothing to fix', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    mockActive.api.pullRequests.get.mockResolvedValue({ row: pr({ authored: true, summary: { ...pr().summary, blockingReason: 'mergeable', mergeable: 'MERGEABLE' } }), fresh: null });
    await render(<PullRequestDetailScreen />);
    await openMenu();
    const item = await screen.findByRole('button', { name: 'Fix with agent' });
    expect(item.props.accessibilityHint).toMatch(/^Nothing to fix/);
    await fireEvent.press(item);
    expect(alert.mock.calls[0][0]).toBe('Nothing to hand to an agent');
    expect(mockActive.api.tasks.create).not.toHaveBeenCalled();
  });
});

describe('start new work', () => {
  const sendButton = (name = 'Start session') => screen.getByRole('button', { name });
  it('starts a session and opens it', async () => {
    await render(<NewWorkScreen />);
    await fireEvent.changeText(await screen.findByLabelText('Task'), 'Fix the flaky test');
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await fireEvent.press(sendButton());
    await waitFor(() => expect(mockActive.api.workbenches.create).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'one', repositoryId: 'repo-one', runtime: 'sandbox', prompt: 'Fix the flaky test' })));
    expect(mockRouter.push).toHaveBeenCalledWith({ pathname: '/sessions/[id]', params: { id: expect.stringMatching(/^creating-/) } });
  });
  const openPushedSession = async (fromComposerRoute: boolean) => {
    const target = mockRouter.push.mock.calls.at(-1)?.[0];
    expect(target.pathname).toBe('/sessions/[id]');
    mockParams = target.params;
    const routes = [
      { name: '(drawer)', key: 'drawer' },
      ...(fromComposerRoute ? [{ name: 'new', key: 'new-composer' }] : []),
      { name: 'sessions/[id]', key: 'detail', params: target.params },
    ];
    mockNavigation.getState.mockReturnValue({ index: routes.length - 1, routes });
    return render(<WorkbenchRoute kind="session" />);
  };

  it.each(['route', 'home'] as const)('opens the session layout before create returns from %s', async (presentation) => {
    const create = deferred<ReturnType<typeof session>>();
    const load = deferred<ReturnType<typeof session>>();
    mockActive.api.workbenches.create.mockReturnValueOnce(create.promise);
    mockActive.api.workbenches.get.mockReturnValue(load.promise);
    await render(<NewWorkScreen presentation={presentation} />);
    await fireEvent.changeText(await screen.findByLabelText('Task'), 'Fix the flaky test');
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await fireEvent.press(sendButton());
    const detail = await openPushedSession(presentation === 'route');
    expect(await screen.findByLabelText('Conversation transcript')).toBeVisible();
    expect(screen.getByRole('header', { name: /^New session\./ })).toBeVisible();
    expect(screen.getByText('Fix the flaky test')).toBeVisible();
    expect(screen.getByLabelText('Message')).toBeVisible();
    expect(screen.getByLabelText('Message').props.editable).toBe(false);
    expect(mockActive.api.workbenches.get).not.toHaveBeenCalled();

    const created = session({ id: 'session-new', title: 'Flaky test fix', chats: [chat({
      workbenchId: 'session-new',
      queuedMessages: [{ id: 'first', text: 'Fix the flaky test', queuedAt: '2026-11-27T00:00:00.000Z' }],
    })] });
    await act(async () => create.resolve(created));
    expect(screen.getByRole('header', { name: /^Flaky test fix\./ })).toBeVisible();
    expect(screen.getByLabelText('Conversation transcript')).toBeVisible();
    expect(screen.getByText('Fix the flaky test')).toBeVisible();
    expect(mockNavigation.reset).toHaveBeenCalledWith(expect.objectContaining({
      index: 1,
      routes: [
        { name: '(drawer)', key: 'drawer' },
        { name: 'sessions/[id]', key: 'detail', params: { id: 'session-new' } },
      ],
    }));
    mockParams = { id: created.id };
    await detail.rerender(<WorkbenchRoute kind="session" />);
    expect(screen.getByText('Fix the flaky test')).toBeVisible();
    await act(async () => load.resolve(created));
  });

  it('returns to the composer with the prompt and the error when the create fails', async () => {
    const create = deferred<ReturnType<typeof session>>();
    mockActive.api.workbenches.create.mockReturnValueOnce(create.promise);
    const composer = await render(<NewWorkScreen />);
    await fireEvent.changeText(await screen.findByLabelText('Task'), 'Fix the flaky test');
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await fireEvent.press(sendButton());
    await openPushedSession(true);
    await act(async () => create.reject(new Error('No box is free.')));
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
    expect(await composer.findByText('No box is free.')).toBeVisible();
    expect(composer.getByLabelText('Task')).toHaveTextContent('Fix the flaky test');
    expect(mockNavigation.reset).not.toHaveBeenCalled();
  });
  const twoRepos = () => mockActive.api.repositories.list.mockResolvedValue([
    { id: 'repo-one', workspaceId: 'one', owner: 'example', repo: 'project', fullName: 'example/project', defaultBranch: 'main' },
    { id: 'repo-two', workspaceId: 'one', owner: 'example', repo: 'second', fullName: 'example/second', defaultBranch: 'main' }]);
  it.each([
    ['the saved repository', 'repo-two', 'example/second', 'repo-two'],
    ['the first repository when nothing is saved', null, 'example/project', 'repo-one'],
    ['the first repository when the saved one is gone', 'repo-gone', 'example/project', 'repo-one'],
  ])('defaults the repository to %s', async (_name, saved, fullName, repositoryId) => {
    twoRepos();
    mockStorage.getItem.mockResolvedValue(saved);
    await render(<NewWorkScreen />);
    expect(await screen.findByRole('button', { name: `Repository: ${fullName}. Change repository` })).toBeVisible();
    expect(mockStorage.getItem).toHaveBeenCalledWith('talyn.new-work-repo.user-one.one');
    await fireEvent.changeText(screen.getByLabelText('Task'), 'Use the default');
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await fireEvent.press(sendButton());
    await waitFor(() => expect(mockActive.api.workbenches.create).toHaveBeenCalledWith(expect.objectContaining({ repositoryId })));
    expect(mockStorage.setItem).toHaveBeenCalledWith('talyn.new-work-repo.user-one.one', repositoryId);
  });
  it('switches to the saved repository when it loads after the list', async () => {
    twoRepos();
    let resolve: (value: string | null) => void = () => {};
    mockStorage.getItem.mockReturnValue(new Promise((done) => { resolve = done; }));
    await render(<NewWorkScreen />);
    expect(await screen.findByRole('button', { name: 'Repository: example/project. Change repository' })).toBeVisible();
    await act(async () => resolve('repo-two'));
    expect(await screen.findByRole('button', { name: 'Repository: example/second. Change repository' })).toBeVisible();
  });
  it('keeps a picked repository when the saved one loads later', async () => {
    twoRepos();
    let resolve: (value: string | null) => void = () => {};
    mockStorage.getItem.mockReturnValue(new Promise((done) => { resolve = done; }));
    await render(<NewWorkScreen />);
    await fireEvent.press(await screen.findByRole('button', { name: 'Repository: example/project. Change repository' }));
    await fireEvent.press(screen.getByRole('button', { name: 'example/second' }));
    await act(async () => resolve('repo-one'));
    expect(await screen.findByRole('button', { name: 'Repository: example/second. Change repository' })).toBeVisible();
  });
  it('starts a thread without a repository', async () => {
    await render(<NewWorkScreen initialMode="thread" />);
    await fireEvent.changeText(await screen.findByLabelText('What to get done'), 'Plan the release');
    await waitFor(() => expect(sendButton('Start thread')).toBeEnabled());
    expect(screen.queryByRole('button', { name: /^Repository/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Base branch/ })).toBeNull();
    await fireEvent.press(sendButton('Start thread'));
    await waitFor(() => expect(mockActive.api.workbenches.create).toHaveBeenCalledWith(expect.objectContaining({ kind: 'thread' })));
  });
  it('switches from a session to a thread in the mode sheet', async () => {
    await render(<NewWorkScreen />);
    await fireEvent.press(await screen.findByRole('button', { name: 'Start a session. Change what to start' }));
    expect(screen.getByRole('header', { name: 'Start' })).toBeVisible();
    await fireEvent.press(screen.getByRole('button', { name: 'Thread' }));
    expect(await screen.findByLabelText('What to get done')).toBeVisible();
    expect(screen.queryByRole('header', { name: 'Start' })).toBeNull();
  });
  it('opens the model sheet and a Codex model switches the agent', async () => {
    await render(<NewWorkScreen />);
    await fireEvent.press(await screen.findByRole('button', { name: /^Model: .*, Claude\. Change model$/ }));
    expect(screen.getByRole('header', { name: 'Model' })).toBeVisible();
    expect(screen.getByRole('header', { name: 'Codex' })).toBeVisible();
    await fireEvent.press(screen.getByRole('button', { name: 'GPT-6 Luna' }));
    expect(await screen.findByRole('button', { name: 'Model: GPT-6 Luna, Codex. Change model' })).toBeVisible();
    await fireEvent.changeText(screen.getByLabelText('Task'), 'Use Codex');
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await fireEvent.press(sendButton());
    await waitFor(() => expect(mockActive.api.workbenches.create).toHaveBeenCalledWith(expect.objectContaining({ agent: 'codex', model: 'gpt-6-luna' })));
  });
  it.each([
    ['claude-sonnet-5-5', 'codex', 'Codex'],
    ['gpt-6-luna', 'claude', 'Claude'],
  ] as const)('uses available subscription usage with %s as the default model', async (fleetModel, agent, label) => {
    const workspace = await mockActive.api.workspaces.get();
    mockActive.api.workspaces.get.mockResolvedValue({ ...workspace, settings: { defaultCloudProvider: 'selfhosted', fleetModel } });
    mockActive.api.workbenches.readiness.mockResolvedValue({
      sandbox: { ok: true, reasons: [], agents: { claude: { ok: true }, codex: { ok: true } }, usageFallback: agent },
    });
    await render(<NewWorkScreen />);
    expect(await screen.findByRole('button', { name: new RegExp(`^Model: .*, ${label}\\. Change model$`) })).toBeVisible();
    await fireEvent.changeText(screen.getByLabelText('Task'), 'Read the code');
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await fireEvent.press(sendButton());
    await waitFor(() => expect(mockActive.api.workbenches.create).toHaveBeenCalledWith(expect.objectContaining({ agent })));
  });
  it('picks the base branch in its sheet', async () => {
    await render(<NewWorkScreen />);
    const chip = await screen.findByRole('button', { name: /^Base branch: .*\. Change what to start from$/ });
    await fireEvent.press(chip);
    await fireEvent.changeText(screen.getByLabelText('Base branch'), 'develop');
    await fireEvent.press(screen.getByRole('button', { name: 'Close' }));
    expect(await screen.findByRole('button', { name: 'Base branch: develop. Change what to start from' })).toBeVisible();
    await fireEvent.changeText(screen.getByLabelText('Task'), 'On develop');
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await fireEvent.press(sendButton());
    await waitFor(() => expect(mockActive.api.workbenches.create).toHaveBeenCalledWith(expect.objectContaining({ baseBranch: 'develop' })));
  });
  it('starts from the pull request the route asks for', async () => {
    await render(<NewWorkScreen initialPullRequestId="pr-one" />);
    expect(await screen.findByRole('button', { name: 'Starts from pull request 42, Review current work. Change what to start from' })).toBeVisible();
    await fireEvent.changeText(screen.getByLabelText('Task'), 'Fix the checks');
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await fireEvent.press(sendButton());
    await waitFor(() => expect(mockActive.api.workbenches.create).toHaveBeenCalledWith(expect.objectContaining({
      repositoryId: 'repo-one', branch: 'tom/example', fromPullRequestId: 'pr-one', baseBranch: 'main', prompt: 'Fix the checks' })));
  });
  it('starts on a new branch when the route asks for a closed pull request', async () => {
    mockActive.api.pullRequests.list.mockResolvedValue([pr({ state: 'closed' })]);
    await render(<NewWorkScreen initialPullRequestId="pr-one" />);
    await waitFor(() => expect(mockActive.api.pullRequests.list).toHaveBeenCalled());
    expect(await screen.findByRole('button', { name: /^Base branch: .*\. Change what to start from$/ })).toBeVisible();
    await fireEvent.changeText(screen.getByLabelText('Task'), 'New work');
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await fireEvent.press(sendButton());
    await waitFor(() => expect(mockActive.api.workbenches.create).toHaveBeenCalled());
    expect(mockActive.api.workbenches.create.mock.calls[0][0]).not.toHaveProperty('fromPullRequestId');
  });
  it('picks a pull request in the Start from sheet, and a typed branch drops it', async () => {
    await render(<NewWorkScreen />);
    await fireEvent.press(await screen.findByRole('button', { name: /^Base branch: .*\. Change what to start from$/ }));
    expect(screen.getByRole('header', { name: 'Start from' })).toBeVisible();
    await fireEvent.press(await screen.findByRole('button', { name: '#42 Review current work' }));
    expect(await screen.findByRole('button', { name: /^Starts from pull request 42/ })).toBeVisible();
    await fireEvent.press(screen.getByRole('button', { name: /^Starts from pull request 42/ }));
    await fireEvent.changeText(screen.getByLabelText('Base branch'), 'develop');
    await fireEvent.press(screen.getByRole('button', { name: 'Close' }));
    expect(await screen.findByRole('button', { name: 'Base branch: develop. Change what to start from' })).toBeVisible();
    await fireEvent.changeText(screen.getByLabelText('Task'), 'On develop');
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await fireEvent.press(sendButton());
    await waitFor(() => expect(mockActive.api.workbenches.create).toHaveBeenCalledWith(expect.objectContaining({ baseBranch: 'develop' })));
    expect(mockActive.api.workbenches.create.mock.calls[0][0]).not.toHaveProperty('fromPullRequestId');
  });
  it('toggles internet access from its chip', async () => {
    await render(<NewWorkScreen />);
    const chip = await screen.findByRole('switch', { name: 'Internet access' });
    expect(chip.props.accessibilityState).toMatchObject({ checked: true });
    await fireEvent.press(chip);
    expect(await screen.findByText('Internet access off. The agent can reach the repository only.')).toBeVisible();
    expect(screen.getByRole('switch', { name: 'Internet access' }).props.accessibilityState).toMatchObject({ checked: false });
    await fireEvent.changeText(screen.getByLabelText('Task'), 'Offline work');
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await fireEvent.press(sendButton());
    await waitFor(() => expect(mockActive.api.workbenches.create).toHaveBeenCalledWith(expect.objectContaining({ internetAccess: false })));
  });
  it('explains a disabled send in its hint', async () => {
    await render(<NewWorkScreen />);
    await waitFor(() => expect(sendButton().props.accessibilityHint).toBe('Describe a task.'));
    expect(sendButton()).toBeDisabled();
  });
  it('offers to connect when no agent can run', async () => {
    mockActive.api.workbenches.readiness.mockResolvedValue({ sandbox: { ok: true, reasons: [], agents: {
      claude: { ok: false, reason: { code: 'agent_not_connected', message: 'Connect Claude in Settings' } },
      codex: { ok: false, reason: { code: 'agent_not_connected', message: 'Connect Codex in Settings' } } } } });
    await render(<NewWorkScreen />);
    expect(await screen.findByText('Claude is not connected. Connect your Claude subscription to start.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Connect' })).toBeVisible();
    expect(screen.queryByText(/Sandbox unavailable/)).toBeNull();
    await fireEvent.changeText(screen.getByLabelText('Task'), 'Something');
    expect(sendButton()).toBeDisabled();
    expect(sendButton().props.accessibilityHint).toBe('Connect Claude in Settings');
  });
  it('keeps the draft and shows a box refusal', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    mockActive.api.workbenches.create.mockRejectedValueOnce({ status: 402, code: 'concurrent_box_limit_reached', message: 'Two boxes already run.' });
    await render(<NewWorkScreen />);
    await fireEvent.changeText(await screen.findByLabelText('Task'), 'Keep me');
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await fireEvent.press(sendButton());
    expect(await screen.findByText('Two boxes already run.')).toBeVisible();
    expect(alert.mock.calls[0][0]).toBe('All your boxes are busy');
    expect(screen.getByDisplayValue('Keep me')).toBeVisible();
  });
  it('blocks a start offline', async () => {
    mockNetwork = 'offline';
    await render(<NewWorkScreen />);
    await fireEvent.changeText(await screen.findByLabelText('Task'), 'Later');
    expect(sendButton()).toBeDisabled();
  });
  it('says when sessions are not offered', async () => {
    mockActive.api.features.get.mockResolvedValue({ workbenches: false });
    await render(<NewWorkScreen />);
    expect(await screen.findByText('Sessions are not available on this account.')).toBeVisible();
  });
});

describe('detail routes on a cold start', () => {
  it.each([
    [{ status: 'loading', selected: null }, false],
    [{ status: 'idle', selected: null }, false],
    [{ status: 'ready', selected: null }, true],
  ])('with workspace %j redirects: %s', async (snapshot, redirects) => {
    mockWorkspace = { ...snapshot, choices: [] };
    await render(<DetailRoute list="/sessions"><></></DetailRoute>);
    expect(screen.queryByText('Redirect /workspaces') !== null).toBe(redirects);
  });
});
