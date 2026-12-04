import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
/**
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { Features, SpaceSessionRow, Workbench, WorkbenchChat } from '@talyn/shared';
import type { PRRow } from '../lib/api';
import { AppSidebar } from '../components/layout/AppSidebar';
import { SidebarThreadList, SidebarThreadSection } from '../components/layout/SidebarThreadList';
import { useSpacesStore } from '../stores/spaces';
import { useWorkspaceStore } from '../stores/workspace';
import { useWorkbenchStore } from '../stores/workbenches';
import { useNavigationStore } from '../stores/navigation';
import { usePullRequestStore } from '../stores/pullRequests';

vi.mock('../lib/supabase', () => ({ isSupabaseConfigured: () => false, supabase: null }));
vi.mock('../components/auth/AuthProvider', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('../lib/readiness', async () => ({
  ...(await vi.importActual('../lib/readiness')),
  useReadiness: () => ({ sandbox: null, local: null, loading: false, refresh: async () => {} }),
}));

function wb(id: string, over: Partial<Workbench> = {}): Workbench {
  return {
    id,
    workspaceId: 'ws1',
    repositoryId: 'r1',
    repoFullName: 'acme/app',
    name: id,
    branch: `tom/${id}`,
    baseBranch: 'main',
    runtime: 'sandbox',
    agent: 'claude',
    deviceId: null,
    localPath: null,
    sandboxId: null,
    sandboxState: 'running',
    status: 'ready',
    pullRequestId: null,
    settings: {},
    diffStat: null,
    archivedAt: null,
    createdAt: '2026-10-13T00:00:00Z',
    updatedAt: '2026-10-13T00:00:00Z',
    ...over,
  } as Workbench;
}

const thread = (id: string, over: Partial<Workbench> = {}) =>
  wb(id, { kind: 'thread', repositoryId: null, repoFullName: '', branch: '', baseBranch: '', ...over });

const chat = (id: string, workbenchId: string, status: WorkbenchChat['status']) =>
  ({ id, workbenchId, status, createdAt: '2026-10-13T00:00:00Z' }) as WorkbenchChat;

function setWorkbenches(list: Workbench[]) {
  useWorkbenchStore.getState().setWorkspace('ws1');
  useWorkbenchStore.getState().setWorkbenches('ws1', list);
}

beforeAll(() => {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

beforeEach(() => {
  useWorkspaceStore.setState({ features: { workbenches: true } as Features, sidebarCollapsed: false, cloudProviders: [] });
  useWorkbenchStore.setState({ chats: {}, unread: {} });
  usePullRequestStore.setState({ rows: [] });
  useNavigationStore.getState().navigate({ view: 'home' });
  setWorkbenches([
    thread('fleet', { title: 'Talyn fleet hardening', createdAt: '2026-10-10T00:00:00Z' }),
    thread('slack', { title: 'Slack integration', createdAt: '2026-10-11T00:00:00Z' }),
    thread('old', { title: 'Old thread', archivedAt: '2026-10-12T00:00:00Z' }),
    wb('skillpack', { repoFullName: 'gilbert09/talyn', threadId: 'fleet', pullRequestId: null }),
    wb('vsock', { repoFullName: 'yas/yas', threadId: 'fleet', pullRequestId: 'pr7' }),
    wb('flaky', { repoFullName: 'posthog/posthog', threadId: 'slack', title: 'fix flaky insight test' }),
    wb('solo', { repoFullName: 'posthog/posthog' }),
  ]);
  useWorkbenchStore.getState().setChats('skillpack', [chat('c1', 'skillpack', 'running')]);
  useWorkbenchStore.getState().setChats('vsock', [chat('c2', 'vsock', 'running')]);
  usePullRequestStore.setState({
    rows: [{ id: 'pr7', number: 7, state: 'open', summary: { draft: false, ciStatus: 'passing' } } as unknown as PRRow],
  });
});

afterEach(() => cleanup());

describe('Sidebar threads', () => {
  it('lists live threads above the sessions, with a running summary', () => {
    render(<AppSidebar />);
    const section = screen.getByRole('group', { name: 'Threads' });
    const rows = within(section).getAllByRole('button').filter((b) => b.getAttribute('data-attr') === 'sidebar-thread-row');
    expect(rows.map((r) => r.textContent)).toEqual(['Slack integration', 'Talyn fleet hardening2 running']);
    expect(within(section).queryByText('Old thread')).not.toBeInTheDocument();
    // Above the repository groups in document order.
    const sessions = screen.getByRole('group', { name: 'posthog/posthog' });
    expect(section.compareDocumentPosition(sessions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps the unread reply of a thread as a corner dot on the spinner while its sessions run', () => {
    useWorkbenchStore.getState().setChats('fleet', [chat('t1', 'fleet', 'idle')]);
    useWorkbenchStore.setState({ unread: { t1: true } });
    render(<AppSidebar />);
    const row = within(screen.getByRole('group', { name: 'Threads' }))
      .getAllByRole('button')
      .find((b) => b.getAttribute('data-attr') === 'sidebar-thread-row' && b.textContent?.startsWith('Talyn fleet hardening'))!;
    expect(row.querySelector('[data-attr="session-state-unread-dot"]')).not.toBeNull();
    expect(within(row).getByLabelText('2 sessions working. New reply')).toBeInTheDocument();
    expect(within(row).getByText('Talyn fleet hardening')).toHaveClass('font-semibold');
  });

  it('shows each thread session as repo · branch, with its PR mark', () => {
    render(<AppSidebar />);
    const fleet = screen.getByRole('group', { name: 'Sessions of Talyn fleet hardening' });
    const children = within(fleet).getAllByRole('button');
    expect(children.map((c) => c.textContent)).toEqual(['talyn · tom/skillpack', 'yas · tom/vsock#7']);
  });


  it('orders threads and their children by activity', () => {
    setWorkbenches([
      thread('older', { title: 'Older', updatedAt: '2026-10-10T00:00:00Z' }),
      thread('newer', { title: 'Newer', updatedAt: '2026-10-15T00:00:00Z' }),
      wb('old-child', { threadId: 'newer', updatedAt: '2026-10-11T00:00:00Z' }),
      wb('new-child', { threadId: 'newer', updatedAt: '2026-10-16T00:00:00Z' }),
    ]);
    render(<AppSidebar />);
    const section = screen.getByRole('group', { name: 'Threads' });
    const rows = within(section).getAllByRole('button').filter((row) => row.getAttribute('data-attr') === 'sidebar-thread-row');
    expect(rows.map((row) => row.textContent)).toEqual(['Newer', 'Older']);
    const children = within(screen.getByRole('group', { name: 'Sessions of Newer' })).getAllByRole('button');
    expect(children.map((row) => row.textContent)).toEqual(['app · tom/new-child', 'app · tom/old-child']);
  });

  it('opens a thread and a thread session on click', () => {
    render(<AppSidebar />);
    const section = screen.getByRole('group', { name: 'Threads' });
    fireEvent.click(within(section).getByText('Talyn fleet hardening'));
    expect(useNavigationStore.getState().route).toEqual({ view: 'workbench', id: 'fleet' });
    fireEvent.click(within(section).getByText('tom/vsock'));
    expect(useNavigationStore.getState().route).toEqual({ view: 'workbench', id: 'vsock' });
  });

  it('collapses and expands a thread with aria-expanded', () => {
    render(<AppSidebar />);
    const toggle = screen.getByRole('button', { name: 'Hide the sessions of Talyn fleet hardening' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(screen.queryByRole('group', { name: 'Sessions of Talyn fleet hardening' })).not.toBeInTheDocument();
    const again = screen.getByRole('button', { name: 'Show the sessions of Talyn fleet hardening' });
    expect(again).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(again);
    expect(screen.getByRole('group', { name: 'Sessions of Talyn fleet hardening' })).toBeInTheDocument();
  });

  it('keeps thread sessions under their repository, with a thread tag', () => {
    render(<AppSidebar />);
    const repo = screen.getByRole('group', { name: 'posthog/posthog' });
    const rows = within(repo).getAllByRole('button').filter((r) => r.getAttribute('data-attr') === 'sidebar-workbench-row');
    expect(rows.map((r) => r.textContent)).toEqual(['fix flaky insight test', 'solo']);
    expect(within(rows[0]).getByTitle('Part of the thread Slack integration')).toBeInTheDocument();
    // A thread is never a repository group of its own.
    expect(screen.queryByRole('group', { name: '' })).not.toBeInTheDocument();
  });

  it('keeps the section and new-thread button when there are no live threads', () => {
    setWorkbenches([wb('solo'), thread('old', { archivedAt: '2026-10-12T00:00:00Z' })]);
    render(<AppSidebar />);
    const section = screen.getByRole('group', { name: 'Threads' });
    expect(within(section).getByRole('button', { name: 'New thread' })).toBeInTheDocument();
    expect(within(section).queryByRole('button', { name: 'Old thread' })).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'acme/app' })).toBeInTheDocument();
  });

  it('opens the new page in thread mode from the Threads header', () => {
    render(<AppSidebar />);
    fireEvent.click(screen.getByRole('button', { name: 'New thread' }));
    expect(useNavigationStore.getState().route).toEqual({ view: 'home', mode: 'thread' });
  });
});

describe('Thread menu', () => {
  beforeAll(() => {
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

  it.each<[string, boolean, string | null, boolean, boolean]>([
    ['Spaces off', false, null, false, false],
    ['Spaces on, in Personal', true, null, true, false],
    ['Spaces on, in a space', true, 's1', true, true],
  ])('%s: Move to space %s, Move to Personal %s', async (_name, spaces, spaceId, toSpace, toPersonal) => {
    useWorkspaceStore.setState({ features: { workbenches: true, spaces } as Features });
    const list = [thread('plan', { title: 'Plan', spaceId })];
    render(<SidebarThreadList workbenches={list} />);
    fireEvent.contextMenu(screen.getByText('Plan'));
    expect(await screen.findByRole('menuitem', { name: 'Archive…' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Move to space…' }) !== null).toBe(toSpace);
    expect(screen.queryByRole('menuitem', { name: 'Move to Personal' }) !== null).toBe(toPersonal);
    if (toSpace) {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to space…' }));
      expect(useSpacesStore.getState().dialog).toEqual({ kind: 'move', target: 'session', id: 'plan', spaceId });
    }
  });
});


describe('Thread session menu', () => {
  beforeAll(() => {
    (globalThis as { DOMRect: unknown }).DOMRect = class {
      constructor(public x = 0, public y = 0, public width = 0, public height = 0) {}
      static fromRect(rect: DOMRectInit = {}) {
        return new globalThis.DOMRect(rect.x, rect.y, rect.width, rect.height);
      }
      get left() { return this.x; }
      get top() { return this.y; }
      get right() { return this.x + this.width; }
      get bottom() { return this.y + this.height; }
    };
  });

  it.each([
    ['Copy branch name', 'tom/child'],
    ['Copy session ID', 'child'],
  ])('copies the child %s', async (label, value) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<SidebarThreadList workbenches={[thread('parent'), wb('child', { threadId: 'parent' })]} />);
    fireEvent.contextMenu(screen.getByText('tom/child'));
    expect(useNavigationStore.getState().route).toEqual({ view: 'home' });
    fireEvent.click(await screen.findByRole('menuitem', { name: label }));
    expect(writeText).toHaveBeenCalledWith(value);
  });

  it.each([
    ['Rename…', 'Rename session', 'dialog'],
    ['Archive…', 'Archive child?', 'alertdialog'],
  ])('opens %s for the child', async (label, title, role) => {
    render(<SidebarThreadList workbenches={[thread('parent'), wb('child', { threadId: 'parent' })]} />);
    fireEvent.contextMenu(screen.getByText('tom/child'));
    fireEvent.click(await screen.findByRole('menuitem', { name: label }));
    expect(await screen.findByRole(role)).toHaveTextContent(title);
  });

  it.each([false, true])('shows split view when enabled: %s', async (splitView) => {
    useWorkspaceStore.setState({ features: { workbenches: true, splitView } as Features });
    render(<SidebarThreadList workbenches={[thread('parent'), wb('child', { threadId: 'parent' })]} />);
    fireEvent.contextMenu(screen.getByText('tom/child'));
    const open = await screen.findByRole('menuitem', { name: 'Open' });
    expect(screen.queryByRole('menuitem', { name: 'Open in split view' }) !== null).toBe(splitView);
    fireEvent.click(open);
    expect(useNavigationStore.getState().route).toEqual({ view: 'workbench', id: 'child' });
  });

  it.each([true, false])('keeps space moves restricted to the owner: %s', async (owner) => {
    useWorkspaceStore.setState({ currentWorkspaceId: 'ws1', workspaces: [], features: { workbenches: true, spaces: true } as Features });
    const row = { ...wb('child', { threadId: 'parent', spaceId: 's1', workspaceId: owner ? 'ws1' : 'other' }), running: false } as unknown as SpaceSessionRow;
    render(<SidebarThreadSection entries={[{ thread: { id: 'parent', workbench: thread('parent') }, children: [{ id: row.id, workbench: null, row }] }]} onOpen={() => {}} spaceId="s1" />);
    fireEvent.contextMenu(screen.getByText('tom/child'));
    expect(await screen.findByRole('menuitem', { name: 'Open' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Move to space…' }) !== null).toBe(owner);
    expect(screen.queryByRole('menuitem', { name: 'Move to Personal' }) !== null).toBe(owner);
    expect(screen.queryByRole('menuitem', { name: 'Archive…' })).not.toBeInTheDocument();
    if (owner) {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to space…' }));
      expect(useSpacesStore.getState().dialog).toEqual({ kind: 'move', target: 'session', id: 'child', spaceId: 's1' });
    }
  });
});
