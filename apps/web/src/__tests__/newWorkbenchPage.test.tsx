import { vi, describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Features, Workbench, WorkbenchReadiness, Workspace } from '@talyn/shared';
import type { PRRow } from '../lib/api';
import { RoutedView } from '../components/layout/AppShell';
import { buildAppShortcuts } from '../components/layout/appShortcuts';
import { dispatchKeydown, registerShortcuts } from '../lib/shortcuts';
import { NewWorkbenchPage } from '../pages/NewWorkbenchPage';
import { openNewWorkbench, prefillFromPr } from '../components/workbench/new/openNewWorkbench';
import { defaultRepositoryId } from '../components/workbench/new/lastRepository';
import { useWorkspaceStore } from '../stores/workspace';
import { useWorkbenchStore } from '../stores/workbenches';
import { useNavigationStore } from '../stores/navigation';
import { usePullRequestStore } from '../stores/pullRequests';
import { downscaleImage } from '../lib/imageDownscale';

vi.mock('../lib/supabase', () => ({
  isSupabaseConfigured: () => false,
  supabase: null,
}));
vi.mock('../pages/HomePage', async () => {
  const { NewWorkbenchPage: HomePage } = await import('../pages/NewWorkbenchPage');
  return { HomePage };
});
vi.mock('../components/workbench/terminal/TerminalPanel', () => ({ TerminalPanel: () => null }));
vi.mock('../lib/imageDownscale', () => ({ downscaleImage: vi.fn() }));

const mockReadiness = vi.fn();
const mockCreate = vi.fn();
const mockGet = vi.fn();
const mockSend = vi.fn();
const mockRepositoryFiles = vi.fn();
vi.mock('../lib/api', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/api')>(),
  ApiNetworkError: class ApiNetworkError extends Error {
    online = true;
  },
  api: {
    ws: { on: vi.fn() },
    workbenches: {
      readiness: (...args: unknown[]) => mockReadiness(...args),
      create: (...args: unknown[]) => mockCreate(...args),
      get: (...args: unknown[]) => mockGet(...args),
      updateChat: vi.fn(),
      createChat: vi.fn(),
      sendMessage: (...args: unknown[]) => mockSend(...args),
    },
    repositories: {
      files: (...args: unknown[]) => mockRepositoryFiles(...args),
    },
    pullRequests: {},
  },
}));

const READY: WorkbenchReadiness = {
  sandbox: {
    ok: true,
    reasons: [],
    agents: { claude: { ok: true }, codex: { ok: true } },
  },
};
const NOT_DEPLOYED: WorkbenchReadiness = {
  sandbox: {
    ok: false,
    reasons: [
      {
        code: 'fleet_not_deployed',
        message: 'Talyn Fleet is not deployed: set TALYN_FLEET_URL.',
      },
    ],
    agents: { claude: { ok: false }, codex: { ok: false } },
  },
};
const CODEX_ONLY: WorkbenchReadiness = {
  sandbox: {
    ok: true,
    reasons: [],
    agents: {
      claude: {
        ok: false,
        reason: {
          code: 'agent_not_connected',
          message: 'Connect Claude to Talyn Fleet.',
        },
      },
      codex: { ok: true },
    },
  },
};

const NO_AGENT: WorkbenchReadiness = {
  sandbox: {
    ok: true,
    reasons: [],
    agents: {
      claude: { ok: false, reason: { code: 'agent_not_connected', message: 'Connect Claude to Talyn Fleet.' } },
      codex: { ok: false, reason: { code: 'agent_not_connected', message: 'Connect Codex to Talyn Fleet.' } },
    },
  },
};

const CLAUDE_EXPIRED: WorkbenchReadiness = {
  sandbox: {
    ok: true,
    reasons: [],
    agents: {
      claude: {
        ok: false,
        reason: {
          code: 'agent_reauth_required',
          message: 'The Claude sign-in for this workspace has expired.',
        },
      },
      codex: { ok: true },
    },
  },
};

const REPOS = [
  {
    id: 'r1',
    workspaceId: 'ws1',
    owner: 'acme',
    repo: 'api',
    fullName: 'acme/api',
  },
  {
    id: 'r2',
    workspaceId: 'ws1',
    owner: 'acme',
    repo: 'web',
    fullName: 'acme/web',
  },
];

function pr(over: Partial<PRRow> = {}): PRRow {
  return {
    id: 'pr42',
    workspaceId: 'ws1',
    repositoryId: 'r1',
    number: 42,
    state: 'open',
    authored: true,
    summary: {
      title: 'Speed up search',
      headBranch: 'feat/search',
      baseBranch: 'develop',
      draft: false,
    },
    ...over,
  } as unknown as PRRow;
}

function wb(id: string, over: Partial<Workbench> = {}): Workbench {
  return {
    id,
    workspaceId: 'ws1',
    repositoryId: 'r1',
    repoFullName: 'acme/api',
    name: id,
    branch: `b-${id}`,
    baseBranch: 'main',
    runtime: 'sandbox',
    agent: 'claude',
    status: 'ready',
    sandboxState: 'running',
    pullRequestId: null,
    archivedAt: null,
    settings: {},
    createdAt: '2026-10-13T00:00:00Z',
    updatedAt: '2026-10-13T00:00:00Z',
    ...over,
  } as Workbench;
}

beforeAll(() => {
  (global as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

beforeEach(() => {
  // jsdom has no layout, so no scrollIntoView. The repository list (cmdk) calls it.
  Element.prototype.scrollIntoView = vi.fn();
  vi.clearAllMocks();
  localStorage.clear();
  mockReadiness.mockResolvedValue(READY);
  mockRepositoryFiles.mockResolvedValue({ paths: [] });
  useWorkspaceStore.setState({
    currentWorkspaceId: 'ws1',
    workspaces: [
      {
        id: 'ws1',
        name: 'Acme',
        repos: [
          { id: 'x1', name: 'acme/api', url: '', defaultBranch: 'main' },
          { id: 'x2', name: 'acme/web', url: '', defaultBranch: 'trunk' },
        ],
        settings: {},
      } as unknown as Workspace,
    ],
    repositories: REPOS,
    features: { workbenches: true } as Features,
  });
  useWorkbenchStore.getState().setWorkspace('ws1');
  useWorkbenchStore.getState().setWorkbenches('ws1', []);
  useWorkbenchStore.setState({ newWorkbench: { seq: 0, prefill: null } });
  usePullRequestStore.setState({ rows: [] });
  useNavigationStore.setState({ creation: null });
  useNavigationStore.getState().navigate({ view: 'home' });
});

afterEach(cleanup);

async function renderPage(page = <NewWorkbenchPage />) {
  const utils = render(page);
  await waitFor(() => expect(mockReadiness).toHaveBeenCalledWith('ws1'));
  // useReadiness settles through several promise hops; one macrotask drains them all.
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  return utils;
}

const textarea = () => screen.getByRole('textbox', { name: 'Task' });

const chooseRepo = async (name: string) => {
  fireEvent.click(screen.getByRole('button', { name: 'Repository' }));
  fireEvent.click(await screen.findByRole('option', { name: new RegExp(name) }));
};

describe('repository shortcut', () => {
  it('opens search from the empty composer and selects a repository', async () => {
    await renderPage();
    const unregister = registerShortcuts(buildAppShortcuts());
    try {
      const composer = textarea() as HTMLTextAreaElement;
      const slash = new KeyboardEvent('keydown', { key: '/', code: 'Slash', bubbles: true, cancelable: true });
      Object.defineProperty(slash, 'target', { value: composer });
      act(() => { expect(dispatchKeydown(slash, { menuOwnsChords: false })).toBe(true); });
      const search = await screen.findByPlaceholderText('Find a repository…');
      expect(search).toHaveFocus();
      fireEvent.change(search, { target: { value: 'web' } });
      fireEvent.keyDown(search, { key: 'ArrowDown' });
      fireEvent.keyDown(search, { key: 'Enter' });
      await waitFor(() => expect(composer).toHaveFocus());
      expect(screen.getByRole('button', { name: 'Repository' })).toHaveTextContent('acme/web');
    } finally {
      unregister();
    }
  });

  it('returns focus to the composer on Escape', async () => {
    await renderPage();
    const composer = textarea();
    fireEvent.click(screen.getByRole('button', { name: 'Repository' }));
    const search = await screen.findByPlaceholderText('Find a repository…');
    expect(search).toHaveFocus();
    fireEvent.keyDown(search, { key: 'Escape' });
    await waitFor(() => expect(composer).toHaveFocus());
  });

  it('keeps slash in a composer with text', async () => {
    await renderPage();
    const unregister = registerShortcuts(buildAppShortcuts());
    try {
      const composer = textarea() as HTMLTextAreaElement;
      fireEvent.change(composer, { target: { value: 'text' } });
      const slash = new KeyboardEvent('keydown', { key: '/', code: 'Slash', bubbles: true, cancelable: true });
      Object.defineProperty(slash, 'target', { value: composer });
      expect(dispatchKeydown(slash, { menuOwnsChords: false })).toBe(false);
    } finally {
      unregister();
    }
  });
});

describe('NewWorkbenchPage', () => {
  it('opens the regular session view on Enter before creation completes', async () => {
    let finishCreate: (workbench: Workbench) => void = () => undefined;
    mockCreate.mockReturnValue(new Promise<Workbench>((resolve) => { finishCreate = resolve; }));
    const { container } = await renderPage(<RoutedView />);
    fireEvent.change(textarea(), { target: { value: 'Fix the slow search' } });
    fireEvent.keyDown(textarea(), { key: 'Enter' });

    expect(screen.queryByRole('textbox', { name: 'Task' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'New session' })).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Message the agent' })).toBeDisabled();
    const sessionView = container.querySelector<HTMLElement>('[data-attr="workbench-view"]')!;
    expect(within(sessionView).getByText('Fix the slow search')).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('Creating the session…');
    expect(useNavigationStore.getState().route).toEqual({ view: 'home' });
    expect(mockGet).not.toHaveBeenCalled();

    await act(async () => finishCreate(wb('fast-search', { title: 'Fast search' })));
    expect(useNavigationStore.getState().route).toEqual({ view: 'workbench', id: 'fast-search' });
    expect(screen.getByRole('heading', { name: 'Fast search' })).toBeVisible();
    expect(mockGet).toHaveBeenCalledWith('fast-search');
    expect(screen.getByRole('textbox', { name: 'Message the agent' })).toBeEnabled();
  });

  it('comes back to the draft with the reason when the create fails', async () => {
    let failCreate: (error: Error) => void = () => undefined;
    mockCreate.mockReturnValue(new Promise<Workbench>((_resolve, reject) => { failCreate = reject; }));
    await renderPage(<RoutedView />);
    fireEvent.change(textarea(), { target: { value: 'Add dark mode' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create and start' }));
    expect(screen.getByRole('status')).toHaveTextContent('Creating the session…');

    await act(async () => failCreate(new Error('No boxes left.')));
    expect(await screen.findByRole('alert')).toHaveTextContent('No boxes left.');
    expect(textarea()).toHaveValue('Add dark mode');
    expect(screen.queryByText('Creating the session…')).not.toBeInTheDocument();
  });

  it('lists repository files after @ and inserts the selected path', async () => {
    mockRepositoryFiles.mockResolvedValue({ paths: ['README.md', 'src/app.ts', 'src/other.ts'] });
    await renderPage();

    fireEvent.change(textarea(), { target: { value: 'Update @app' } });

    expect(await screen.findByText('Files')).toBeInTheDocument();
    await waitFor(() => expect(mockRepositoryFiles).toHaveBeenCalledWith('r1'));
    fireEvent.mouseDown(await screen.findByRole('button', { name: 'src/app.ts' }));
    expect(textarea()).toHaveValue('Update @src/app.ts ');
  });

  it('starts a thread when "Any repository" is chosen, and keeps the draft', async () => {
    await renderPage();
    expect(screen.getByRole('heading', { name: 'What do you want to build?' })).toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    fireEvent.change(textarea(), { target: { value: 'Plan a release' } });
    await chooseRepo('Any repository');
    expect(screen.getByRole('button', { name: 'Repository' })).toHaveTextContent('Any repository');
    expect(screen.queryByRole('combobox', { name: 'Base branch' })).not.toBeInTheDocument();
    expect(textarea()).toHaveValue('Plan a release');
    expect(textarea()).toHaveAttribute('placeholder', 'What do you want to get done? A thread can work across repositories.');
    await chooseRepo('acme/api');
    expect(textarea()).toHaveValue('Plan a release');
    expect(screen.getByRole('combobox', { name: 'Base branch' })).toBeInTheDocument();
  });

  it('opens with "Any repository" chosen from New thread', async () => {
    useNavigationStore.setState({ route: { view: 'home', mode: 'thread' } });
    await renderPage();
    expect(screen.getByRole('button', { name: 'Repository' })).toHaveTextContent('Any repository');
  });

  it('creates a thread from the first message', async () => {
    mockCreate.mockResolvedValue(wb('new-thread', { kind: 'thread', repositoryId: null, repoFullName: '' }));
    await renderPage();
    await chooseRepo('Any repository');
    fireEvent.change(textarea(), { target: { value: '  Plan a release  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create and start' }));
    await waitFor(() => expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'ws1', kind: 'thread', runtime: 'sandbox', prompt: 'Plan a release',
    })));
    expect(mockCreate.mock.calls[0][0]).not.toHaveProperty('repositoryId');
    expect(useNavigationStore.getState().route).toEqual({ view: 'workbench', id: 'new-thread' });
  });

  it('sends images with the first thread message', async () => {
    vi.mocked(downscaleImage).mockResolvedValue('data:image/png;base64,aGVsbG8=');
    mockCreate.mockResolvedValue(wb('thread-with-image', { kind: 'thread', repositoryId: null, repoFullName: '', chats: [{ id: 'thread-chat' }] as Workbench['chats'] }));
    mockSend.mockResolvedValue({ queued: true });
    await renderPage();
    await chooseRepo('Any repository');
    fireEvent.drop(textarea(), { dataTransfer: { types: ['Files'], files: [new File(['image'], 'shot.png', { type: 'image/png' })] } });
    await screen.findByText('shot.png');
    fireEvent.change(textarea(), { target: { value: 'Inspect this image' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create and start' }));
    await waitFor(() => expect(mockSend).toHaveBeenCalledWith('thread-chat', expect.objectContaining({
      text: 'Inspect this image',
      attachments: [{ name: 'shot.png', mimeType: 'image/png', dataBase64: 'aGVsbG8=' }],
    })));
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ kind: 'thread', prompt: undefined }));
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('adds a pasted image chip and removes it', async () => {
    vi.mocked(downscaleImage).mockResolvedValue('data:image/png;base64,aGVsbG8=');
    await renderPage();
    const file = new File(['image'], 'shot.png', { type: 'image/png' });
    fireEvent.paste(textarea(), { clipboardData: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }] } });
    expect(await screen.findByText('shot.png')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove shot.png' }));
    expect(screen.queryByText('shot.png')).toBeNull();
  });

  it('sends a dropped image with the first message once', async () => {
    vi.mocked(downscaleImage).mockResolvedValue('data:image/png;base64,aGVsbG8=');
    mockCreate.mockResolvedValue(wb('new-with-image', { chats: [{ id: 'first-chat' }] as Workbench['chats'] }));
    mockSend.mockResolvedValue({ queued: true });
    await renderPage();
    const file = new File(['image'], 'shot.png', { type: 'image/png' });
    fireEvent.drop(textarea(), { dataTransfer: { types: ['Files'], files: [file] } });
    await screen.findByText('shot.png');
    fireEvent.change(textarea(), { target: { value: 'Inspect this image' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create and start' }));
    await waitFor(() => expect(mockSend).toHaveBeenCalledWith('first-chat', expect.objectContaining({
      text: 'Inspect this image',
      attachments: [{ name: 'shot.png', mimeType: 'image/png', dataBase64: 'aGVsbG8=' }],
    })));
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ prompt: undefined }));
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('defaults to the first watched repository and its default branch', async () => {
    await renderPage();
    expect(screen.getByRole('button', { name: 'Repository' })).toHaveTextContent('acme/api');
    expect(screen.getByRole('combobox', { name: 'Base branch' })).toHaveAttribute('placeholder', 'main');
    expect(textarea()).toHaveFocus();
  });

  it('defaults to the repository last used in this workspace', async () => {
    localStorage.setItem('talyn-new-workbench-repo:ws1', 'r2');
    await renderPage();
    expect(screen.getByRole('button', { name: 'Repository' })).toHaveTextContent('acme/web');
    expect(screen.getByRole('combobox', { name: 'Base branch' })).toHaveAttribute('placeholder', 'trunk');
  });

  it('shows no runtime or folder control', async () => {
    await renderPage();
    expect(screen.queryByRole('radiogroup', { name: 'Runtime' })).toBeNull();
    expect(screen.queryByText(/Choose folder/)).toBeNull();
  });

  it('disables Sandbox with the reason when readiness says no', async () => {
    mockReadiness.mockResolvedValue(NOT_DEPLOYED);
    await renderPage();
    expect(screen.getByText(/Sandbox unavailable:/).parentElement).toHaveTextContent(
      'Talyn Fleet is not deployed: set TALYN_FLEET_URL.',
    );
    expect(screen.getByRole('button', { name: 'Create and start' })).toBeDisabled();
  });

  it('says plainly when the server is down, and Retry asks again', async () => {
    mockReadiness.mockRejectedValueOnce(new Error('Could not reach backend: GET /workbenches/readiness'));
    mockReadiness.mockResolvedValue(READY);
    await renderPage();
    const reason = await screen.findByText(/Sandbox unavailable:/);
    expect(reason.parentElement).toHaveTextContent('Talyn’s server is not responding');
    expect(reason.parentElement).not.toHaveTextContent('GET /workbenches');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(/Sandbox unavailable:/)).toBeNull());
    expect(screen.queryByText(/Sandbox unavailable:/)).toBeNull();
  });

  it('moves to an agent that is ready', async () => {
    mockReadiness.mockResolvedValue(CODEX_ONLY);
    await renderPage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Agent' })).toHaveTextContent('Codex'));
  });

  it.each([
    ['claude', 'codex', 'Codex', 'gpt-6-luna'],
    ['codex', 'claude', 'Claude Code', 'claude-sonnet-5-5'],
  ] as const)('starts with %s as the preference and uses %s when it has quota', async (preferred, agent, label, model) => {
    localStorage.setItem('talyn.session.defaults', JSON.stringify({ agent: preferred }));
    const [workspace] = useWorkspaceStore.getState().workspaces;
    useWorkspaceStore.setState({ workspaces: [{ ...workspace, settings: { ...workspace.settings, fleetModels: { [agent]: model } } }] });
    mockReadiness.mockResolvedValue({ sandbox: { ...READY.sandbox, usageFallback: agent } });
    mockCreate.mockResolvedValue(wb('quota-fallback'));
    await renderPage();
    expect(screen.getByRole('button', { name: 'Agent' })).toHaveTextContent(label);
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue(model);
    fireEvent.change(textarea(), { target: { value: 'Read the code' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create and start' }));
    await waitFor(() => expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ agent, model })));
  });

  it('keeps the model and agent selected for the draft when usage changes', async () => {
    await renderPage();
    const modelPicker = screen.getByRole('combobox', { name: 'Model' });
    fireEvent.change(modelPicker, { target: { value: 'claude-opus-5' } });
    mockReadiness.mockResolvedValue({ sandbox: { ...READY.sandbox, usageFallback: 'codex' } });
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(screen.getByRole('button', { name: 'Agent' })).toHaveTextContent('Claude Code');
    expect(modelPicker).toHaveValue('claude-opus-5');
  });

  describe('an agent the workspace has not connected', () => {
    const realOpenSettings = useWorkspaceStore.getState().openSettings;
    afterEach(() => {
      cleanup();
      useWorkspaceStore.setState({ openSettings: realOpenSettings });
    });

    const modelOption = (label: string) =>
      Array.from(screen.getByRole('combobox', { name: 'Model' }).querySelectorAll('option')).find(
        (o) => o.textContent === label,
      );

    it.each([
      [CODEX_ONLY, 'Claude is not connected to this workspace, so Claude models cannot run.', 'Connect Claude'],
      [CLAUDE_EXPIRED, 'The Claude sign-in for this workspace has expired, so Claude models cannot run.', 'Sign in to Claude again'],
    ])('says so under the composer and links to Settings (%#)', async (readiness, text, action) => {
      const openSettings = vi.fn();
      useWorkspaceStore.setState({ openSettings });
      mockReadiness.mockResolvedValue(readiness);
      await renderPage();
      const notice = await screen.findByText(new RegExp(text.replace(/\./g, '\\.')));
      expect(notice).toHaveTextContent(action);
      fireEvent.click(screen.getByRole('button', { name: action }));
      expect(openSettings).toHaveBeenCalledWith('integrations');
    });

    it('lists its models, such as Opus 5.5, as not selectable', async () => {
      mockReadiness.mockResolvedValue(CODEX_ONLY);
      await renderPage();
      await waitFor(() => expect(screen.getByRole('button', { name: 'Agent' })).toHaveTextContent('Codex'));
      const opus = modelOption('Opus 5.5');
      expect(opus).toBeDefined();
      expect(opus).toBeDisabled();
      expect(opus?.parentElement).toHaveAttribute('label', 'Claude: not connected');
      expect(modelOption('GPT-6.1 Terra')).not.toBeDisabled();
    });

    it('makes the agent picker row a link to connect it', async () => {
      const openSettings = vi.fn();
      useWorkspaceStore.setState({ openSettings });
      mockReadiness.mockResolvedValue(CODEX_ONLY);
      await renderPage();
      fireEvent.click(screen.getByRole('button', { name: 'Agent' }));
      const row = await screen.findByRole('option', { name: /Claude Code/ });
      const button = row.querySelector('button')!;
      expect(button).not.toBeDisabled();
      expect(button).toHaveTextContent('Connect');
      fireEvent.click(button);
      expect(openSettings).toHaveBeenCalledWith('integrations');
      expect(screen.getByRole('button', { name: 'Agent' })).toHaveTextContent('Codex');
    });

    it('shows nothing when every agent is connected', async () => {
      await renderPage();
      expect(screen.queryByText(/is not connected to this workspace/)).toBeNull();
      expect(modelOption('GPT-6.1 Terra')).toBeUndefined();
      expect(screen.getByRole('combobox', { name: 'Model' }).querySelector('optgroup')).toBeNull();
    });

    it('with no agent at all, keeps send live and asks to connect one instead of creating', async () => {
      useWorkspaceStore.getState().closeConnectAgent();
      mockReadiness.mockResolvedValue(NO_AGENT);
      await renderPage();
      expect(
        await screen.findByText(/Connect Claude or ChatGPT so Talyn can run this session\. You can still track and merge pull requests\./)
      ).toBeInTheDocument();
      expect(screen.queryByText(/Sandbox unavailable:/)).toBeNull();
      fireEvent.change(textarea(), { target: { value: 'Read the code' } });
      const send = screen.getByRole('button', { name: 'Create and start' });
      expect(send).not.toBeDisabled();
      fireEvent.click(send);
      expect(mockCreate).not.toHaveBeenCalled();
      expect(useWorkspaceStore.getState()).toMatchObject({
        connectAgentOpen: true,
        connectAgentSource: 'agent_required',
        connectAgentAction: 'start_session',
      });
      useWorkspaceStore.getState().closeConnectAgent();
    });

    it('with no agent at all, links to the pull requests', async () => {
      const navigate = vi.fn();
      const realNavigate = useNavigationStore.getState().navigate;
      mockReadiness.mockResolvedValue(NO_AGENT);
      await renderPage();
      useNavigationStore.setState({ navigate } as never);
      fireEvent.click(await screen.findByRole('button', { name: 'Open pull requests' }));
      expect(navigate).toHaveBeenCalledWith({ view: 'prs', tab: 'my_prs' });
      useNavigationStore.setState({ navigate: realNavigate });
  });

  // The backend answers ok: false when no agent is connected. Older backends send no
  // top-level reason; newer ones send agent_not_connected or agent_reauth_required.
  it.each([
    ['an old backend with no reason', [], 'agent_not_connected'],
    ['a backend with the connect reason', [{ code: 'agent_not_connected', message: 'Connect Claude or Codex to start a session.' }], 'agent_not_connected'],
    ['a backend with the reconnect reason', [{ code: 'agent_reauth_required', message: 'Reconnect Claude to start a session. The sign-in has expired.' }], 'agent_reauth_required'],
  ])('with no agent from %s, shows the connect notice and no outage', async (_name, reasons, claudeCode) => {
    mockReadiness.mockResolvedValue({
      sandbox: {
        ok: false,
        reasons,
        agents: {
          claude: { ok: false, reason: { code: claudeCode, message: 'Claude needs a sign-in.' } },
          codex: { ok: false, reason: { code: 'agent_not_connected', message: 'Connect Codex to Talyn Fleet.' } },
        },
      },
    });
    await renderPage();
    expect(
      await screen.findByText(/Connect Claude or ChatGPT so Talyn can run this session\./)
    ).toBeInTheDocument();
    expect(screen.queryByText(/Sandbox unavailable:/)).toBeNull();
    expect(screen.queryByText(/Cloud sessions are unavailable/)).toBeNull();
    });

    it('leaves it to "Sandbox unavailable" when no agent can run', async () => {
      mockReadiness.mockResolvedValue(NOT_DEPLOYED);
      await renderPage();
      expect(screen.getByText(/Sandbox unavailable:/)).toBeInTheDocument();
      expect(screen.queryByText(/is not connected to this workspace/)).toBeNull();
    });
  });

  it('Enter creates on the chosen repository with the text as the first prompt', async () => {
    localStorage.setItem('talyn-new-workbench-repo:ws1', 'r2');
    mockCreate.mockResolvedValue(wb('fix-login', { repositoryId: 'r2', repoFullName: 'acme/web' }));
    await renderPage();
    fireEvent.change(textarea(), {
      target: { value: 'Fix the login redirect' },
    });
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: 'Enter' });
    });
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        repositoryId: 'r2',
        runtime: 'sandbox',
        agent: 'claude',
        prompt: 'Fix the login redirect',
      }),
    );
    expect(useNavigationStore.getState().route).toEqual({
      view: 'workbench',
      id: 'fix-login',
    });
    expect(localStorage.getItem('talyn-new-workbench-repo:ws1')).toBe('r2');
  });

  it('starts with the stored internet default and sends a sandbox override', async () => {
    localStorage.setItem('talyn.session.defaults', JSON.stringify({ internetAccess: false }));
    mockCreate.mockResolvedValue(wb('offline'));
    await renderPage();
    const toggle = screen.getByRole('switch', { name: 'Internet access' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    fireEvent.change(textarea(), { target: { value: 'Read the code' } });
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: 'Enter' });
    });
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ internetAccess: false }));
  });

  it.each([
    ['Shift+Enter', { key: 'Enter', shiftKey: true }],
    ['Enter on an empty composer', { key: 'Enter' }],
  ])('%s does not create', async (label, event) => {
    await renderPage();
    if (label.startsWith('Shift')) fireEvent.change(textarea(), { target: { value: 'something' } });
    fireEvent.keyDown(textarea(), event);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('keeps the text and shows the reason when the create is refused', async () => {
    mockCreate.mockRejectedValue(
      Object.assign(new Error('Connect Claude to Talyn Fleet first.'), {
        status: 409,
      }),
    );
    await renderPage();
    fireEvent.change(textarea(), { target: { value: 'Add dark mode' } });
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: 'Enter' });
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('Connect Claude to Talyn Fleet first.');
    expect(textarea()).toHaveValue('Add dark mode');
    expect(useNavigationStore.getState().route).toEqual({ view: 'home' });
  });

  it('Shift+Tab toggles plan mode', async () => {
    await renderPage();
    const plan = screen.getByRole('button', { name: /Plan/ });
    expect(plan).toHaveAttribute('aria-pressed', 'false');
    fireEvent.keyDown(textarea(), { key: 'Tab', shiftKey: true });
    expect(plan).toHaveAttribute('aria-pressed', 'true');
  });

  it('a PR prefill shows the PR and creates on its branch', async () => {
    usePullRequestStore.setState({ rows: [pr()] });
    mockCreate.mockResolvedValue(wb('search'));
    openNewWorkbench(prefillFromPr(pr()));
    await renderPage();
    expect(screen.getByText('#42')).toBeInTheDocument();
    expect(screen.getByText('Speed up search')).toBeInTheDocument();
    expect(useWorkbenchStore.getState().newWorkbench.prefill).toBeNull();

    fireEvent.change(textarea(), { target: { value: 'Address the review' } });
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: 'Enter' });
    });
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        repositoryId: 'r1',
        branch: 'feat/search',
        baseBranch: 'develop',
        fromPullRequestId: 'pr42',
      }),
    );
  });

  it('Esc drops a prefill and returns to a new branch', async () => {
    usePullRequestStore.setState({ rows: [pr()] });
    openNewWorkbench(prefillFromPr(pr()));
    await renderPage();
    expect(screen.getByText('#42')).toBeInTheDocument();
    fireEvent.keyDown(textarea(), { key: 'Escape' });
    expect(screen.queryByText('#42')).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Base branch' })).toHaveValue('');
  });

  it('lists recent workbenches by creation time and links to History for archived ones', async () => {
    useWorkbenchStore.getState().setWorkbenches('ws1', [
      wb('older', {
        createdAt: '2026-10-10T00:00:00Z',
        updatedAt: '2026-10-15T00:00:00Z',
      }),
      wb('newer', {
        createdAt: '2026-10-14T00:00:00Z',
        updatedAt: '2026-10-14T00:00:00Z',
        repoFullName: 'acme/web',
      }),
      wb('gone', { status: 'archived', archivedAt: '2026-10-12T00:00:00Z' }),
    ]);
    await renderPage();
    const rows = screen.getAllByRole('button').filter((b) => b.getAttribute('data-attr') === 'home-recent-row');
    expect(rows.map((r) => r.textContent?.slice(0, 5))).toEqual(['newer', 'older']);
    fireEvent.click(screen.getByRole('button', { name: /1 archived/ }));
    expect(useNavigationStore.getState().route).toEqual({ view: 'history' });
  });
});

describe('defaultRepositoryId', () => {
  it.each([
    ['stored and still watched', 'r2', 'r2'],
    ['stored but no longer watched', 'gone', 'r1'],
    ['nothing stored', null, 'r1'],
  ])('%s', (_label, stored, expected) => {
    if (stored) localStorage.setItem('talyn-new-workbench-repo:ws1', stored);
    expect(defaultRepositoryId('ws1', REPOS)).toBe(expected);
  });

  it('is empty with no repositories', () => {
    expect(defaultRepositoryId('ws1', [])).toBe('');
  });
});
