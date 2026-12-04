import { create } from 'zustand';

/**
 * The panels the app can show.
 *
 * Named rather than restated at each use: this file used to carry three
 * hand-written copies of the same union, so adding a panel meant finding all of
 * them and the compiler only complained about the ones it happened to reach.
 * apps/web mirrors this in lib/panels.ts, where it also constrains PANEL_PATHS.
 */
export type ActivePanel =
  | 'queue'
  | 'my_prs'
  | 'reviews'
  | 'merge_queue'
  | 'integrations'
  | 'code_reviews'
  | 'workbenches'
  | 'settings';

/**
 * Where `setActivePanel` / `openSettings` send the app. `stores/navigation.ts`
 * installs it when it loads: the route there is the source of truth, and
 * `activePanel` is derived from it. Without a navigator (a component test that
 * never loads the shell) the two setters just write the fields, as before.
 */
export interface PanelNavigator {
  openPanel: (panel: ActivePanel) => void;
  openSettings: (section: SettingsSection) => void;
}

let panelNavigator: PanelNavigator | null = null;

export function setPanelNavigator(navigator: PanelNavigator | null): void {
  panelNavigator = navigator;
}
import {
  ACTIVE_TASK_STATUSES as SHARED_ACTIVE_TASK_STATUSES,
  TERMINAL_TASK_STATUSES,
} from '@talyn/shared';
import type {
  Workspace,
  Environment,
  Task,
  TaskStatus,
  SkillSummary,
  ReleaseNoteEntry,
  Features,
  GithubHealth,
} from '@talyn/shared';
import type {
  GitHubStatus,
  GitHubUser,
  GitHubInstallation,
  GitHubOwnerCoverage,
  PostHogCodeStatus,
  CloudProviderInfo,
  PRRow,
} from '../lib/api';

/**
 * A task the user tried to start with no cloud provider connected. Stashed when
 * the "connect an agent" modal opens so it can auto-run the instant a provider
 * connects. `providerType` and `model` preserve an explicit picker choice: the
 * menu lists AGENTS, and the fleet's agent is carried by the model, so dropping
 * `model` would re-run the task on the workspace default instead of on what was
 * actually picked.
 */
/**
 * The surfaces that can ask somebody to connect an agent. A closed union
 * rather than a free string: these values are read as a breakdown in the
 * connect funnel, and a typo there is a silently separate bucket.
 */
export type ConnectAgentSource = 'task_button' | 'pr_detail_banner' | 'banner' | 'agent_required' | 'unknown';

/**
 * The action somebody tried that needs an agent. Picks the one sentence the
 * connect modal shows and is the `action` on `agent_required_prompt_viewed`.
 */
export type AgentRequiredAction = 'start_session' | 'fix_pr' | 'run_skill' | 'code_review' | 'loop';

export type PendingCloudTask =
  | { kind: 'fix'; row: PRRow; providerType?: string; model?: string }
  | {
      kind: 'skill';
      row: PRRow;
      skill: SkillSummary;
      localContent?: string;
      providerType?: string;
      model?: string;
    };

/**
 * Task status groups. Active tasks are few and always fully loaded; the finished
 * history is unbounded and paginated. Kept here as the single source of truth so
 * the store, the initial load, and the queue panel agree on the split. Both are
 * exported as comma-joined strings for the `?status=` list the API accepts.
 */
export const ACTIVE_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set(
  SHARED_ACTIVE_TASK_STATUSES
);
export const HISTORY_TASK_STATUSES: readonly TaskStatus[] = TERMINAL_TASK_STATUSES;
export const ACTIVE_STATUS_PARAM = [...ACTIVE_TASK_STATUSES].join(',');
export const HISTORY_STATUS_PARAM = HISTORY_TASK_STATUSES.join(',');

/** Settings sub-sections — kept in the store so other surfaces (the sidebar
 *  provider status, the per-task "Set default" action) can deep-link into a
 *  specific section. */
export type SettingsSection =
  | 'sessions'
  | 'agents'
  | 'repositories'
  | 'sandboxSetup'
  | 'shortcuts'
  | 'pullRequests'
  | 'workspace'
  | 'integrations'
  | 'skills'
  | 'instructions'
  | 'memory'
  | 'codeReview'
  | 'notifications'
  | 'account'
  | 'billing'
  | 'teams'
  | 'appearance'
  | 'developer'
  | 'mcpServers'
  | 'mcp'
  | 'apiTokens'
  | 'about';

// Simplified repository type for store (matches API response)
export interface WatchedRepo {
  id: string;
  workspaceId: string;
  owner: string;
  repo: string;
  fullName: string;
}

export type Theme = 'light' | 'dark' | 'system';
export type SidebarOrder = 'active_first' | 'repository';

// Get initial theme from localStorage or default to 'light'
function getInitialTheme(): Theme {
  if (typeof window !== 'undefined') {
    const stored = localStorage.getItem('fastowl-theme');
    if (stored === 'light' || stored === 'dark' || stored === 'system') {
      return stored;
    }
  }
  return 'light';
}

const ONBOARDING_KEY = 'fastowl-onboarding-complete';

// First-run onboarding gate. Persisted like the theme/debug flags so it
// survives restarts. Defaults to false → the wizard shows on a true first
// run; `useInitialDataLoad` flips it to true for returning users who already
// have at least one workspace, so they never see the wizard.
function readOnboardingFlag(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return localStorage.getItem(ONBOARDING_KEY);
  } catch {
    return null;
  }
}

function getInitialOnboardingComplete(): boolean {
  return readOnboardingFlag() === 'true';
}

/**
 * True when this device has shown the wizard and it was not finished. The
 * wizard persists `'false'` when it mounts, so the key tells apart two users
 * the server cannot: somebody who connected GitHub mid-wizard and then
 * reloaded or relaunched (`'false'`), and a returning user on a new machine
 * (no key at all). Only the second may skip the wizard.
 */
export function onboardingStartedOnThisDevice(): boolean {
  return readOnboardingFlag() === 'false';
}

const SIDEBAR_COLLAPSED_KEY = 'talyn-sidebar-collapsed';
const SIDEBAR_ORDER_KEY = 'talyn-sidebar-order';
const SESSION_GROUPS_KEY = 'talyn-sidebar-collapsed-groups';

/** The session groups a person folded in the sidebar, by group key. Kept on this machine. */
function getInitialCollapsedSessionGroups(): Record<string, true> {
  if (typeof window === 'undefined') return {};
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SESSION_GROUPS_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return {};
    return Object.fromEntries(parsed.filter((key): key is string => typeof key === 'string').map((key) => [key, true]));
  } catch {
    return {};
  }
}

function getInitialSidebarCollapsed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === 'true';
  } catch {
    return false;
  }
}

function getInitialSidebarOrder(): SidebarOrder {
  if (typeof window === 'undefined') return 'active_first';
  try {
    return localStorage.getItem(SIDEBAR_ORDER_KEY) === 'repository' ? 'repository' : 'active_first';
  } catch {
    return 'active_first';
  }
}

const WORKSPACE_PREF_KEY = 'fastowl-current-workspace';

// Last-selected workspace id, so a switch survives an app restart instead of
// snapping back to the first workspace. Validated against the fetched list on
// load (the id may have been deleted elsewhere).
function getInitialWorkspaceId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return localStorage.getItem(WORKSPACE_PREF_KEY);
  } catch {
    return null;
  }
}

function persistWorkspaceId(id: string | null) {
  try {
    if (id) localStorage.setItem(WORKSPACE_PREF_KEY, id);
    else localStorage.removeItem(WORKSPACE_PREF_KEY);
  } catch {
    // ignore quota / privacy-mode issues
  }
}

// A space keeps currentWorkspaceId set to the Personal workspace.
export type AppContext = { kind: 'personal'; workspaceId: string | null } | { kind: 'space'; spaceId: string };

export function contextsEqual(a: AppContext, b: AppContext): boolean {
  if (a.kind === 'personal' && b.kind === 'personal') return a.workspaceId === b.workspaceId;
  if (a.kind === 'space' && b.kind === 'space') return a.spaceId === b.spaceId;
  return false;
}

export const CONTEXT_PREF_KEY = 'talyn-current-context';

export function readStoredContext(): AppContext {
  const personal: AppContext = { kind: 'personal', workspaceId: getInitialWorkspaceId() };
  if (typeof window === 'undefined') return personal;
  try {
    const raw = localStorage.getItem(CONTEXT_PREF_KEY);
    if (!raw) return personal;
    const parsed = JSON.parse(raw) as { kind?: unknown; spaceId?: unknown };
    if (parsed.kind === 'space' && typeof parsed.spaceId === 'string' && parsed.spaceId) {
      return { kind: 'space', spaceId: parsed.spaceId };
    }
  } catch {
    // A broken value reads as Personal.
  }
  return personal;
}

function persistContext(context: AppContext) {
  try {
    if (context.kind === 'space') localStorage.setItem(CONTEXT_PREF_KEY, JSON.stringify(context));
    else localStorage.removeItem(CONTEXT_PREF_KEY);
  } catch {
    // ignore quota / privacy-mode issues
  }
}

// Apply theme to document
function applyTheme(theme: Theme) {
  if (typeof document === 'undefined') return;

  const root = document.documentElement;
  let effectiveTheme = theme;

  if (theme === 'system') {
    effectiveTheme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  if (effectiveTheme === 'dark') {
    root.classList.add('dark');
  } else {
    root.classList.remove('dark');
  }
}

interface WorkspaceState {
  // Current workspace
  currentWorkspaceId: string | null;
  workspaces: Workspace[];
  /** Personal or a space. See {@link AppContext}. */
  currentContext: AppContext;

  // Environments
  environments: Environment[];

  // Tasks. Active tasks (pending/queued/in_progress) are always fully loaded;
  // the finished history (completed/failed/cancelled) is paginated — the first
  // page loads with the workspace and `appendOlderTasks` walks further back.
  tasks: Task[];
  // Whether more finished-history tasks exist server-side beyond what's loaded.
  tasksHasMore: boolean;
  /**
   * How many finished-history tasks exist server-side IN TOTAL — the
   * denominator behind the queue's "COMPLETED n/total". Counted by the server,
   * so it does not grow as infinite scroll pulls pages in; `null` until the
   * first count lands, and the header then shows the loaded number alone
   * rather than inventing a total.
   */
  tasksHistoryTotal: number | null;
  // A "load older history" page fetch is in flight (guards the infinite scroll).
  tasksLoadingMore: boolean;

  // Repositories (watched repos)
  repositories: WatchedRepo[];

  // UI State
  sidebarCollapsed: boolean;
  sidebarOrder: SidebarOrder;
  collapsedSessionGroups: Record<string, true>;
  /** Derived from the route in stores/navigation.ts. Read-only for callers: write through setActivePanel. */
  activePanel: ActivePanel;
  selectedTaskId: string | null;
  theme: Theme;
  // Whether the create-workspace modal is open (triggered from the sidebar
  // switcher and the Settings empty state).
  createWorkspaceOpen: boolean;
  // First-run onboarding gate. When false, App renders the OnboardingWizard
  // instead of AppShell.
  onboardingComplete: boolean;
  // One-shot flag set when the user finishes the wizard (not on the returning-
  // user migration path). The freshly-watched repos haven't been polled yet, so
  // usePullRequestSync consumes this to force a real GitHub poll on first entry
  // instead of a cached list that would land them on an empty state. Transient
  // (never persisted) — cleared immediately after it's consumed.
  justOnboarded: boolean;
  // Integration connection state for the current workspace, preloaded at
  // startup (useSystemStatus) so Settings → Agents renders instantly
  // instead of fetching on open. null = not yet checked.
  githubStatus: GitHubStatus | null;
  /**
   * Whether the backend answered our last status check.
   *
   * null = not determined yet. false means the request never reached it
   * (offline, DNS, backend down) — which is NOT the same as the backend
   * answering "GitHub isn't configured", and must not be rendered as such.
   */
  /** From the GitHub status probe — see `BackendHealth`. */
  backendHealth: 'ok' | 'offline' | 'degraded' | null;
  /**
   * Whether GitHub itself is up, from `GET /system/github-health` and then the
   * `github:health` WebSocket event (see useGithubHealth). Global, not per
   * workspace. null = not loaded yet, which the banner treats as "say nothing".
   */
  githubHealth: GithubHealth | null;
  githubUser: GitHubUser | null;
  // GitHub App installations the connected user can access (one per account/org).
  // Preloaded by useSystemStatus and kept fresh on focus, so the global banner +
  // Settings can tell which watched repos lack an active App install. null = not
  // yet checked (don't flash a "not installed" warning before the first load).
  githubInstallations: GitHubInstallation[] | null;
  // The banner's `/github/coverage` diagnosis for watched owners that are missing
  // from `githubInstallations`. Shared so PR rows can label a repo that is
  // polled rather than live. null = not loaded, failed, or nothing uncovered.
  githubCoverage: GitHubOwnerCoverage[] | null;
  posthogStatus: PostHogCodeStatus | null;
  // Connected cloud providers for the current workspace, preloaded + kept fresh
  // by useSystemStatus (one source of truth, so the Settings cards, the default
  // selector, the sidebar status row, and the per-task picker never disagree or
  // flash a stale "disconnected" on remount). null = not yet checked.
  cloudProviders: CloudProviderInfo[] | null;
  /**
   * Allow-listed features this account may see, from `GET /features`.
   *
   * `null` means STILL LOADING and absent means not offered — the same
   * discipline `cloudProviderOffered` documents. Both render nothing, and
   * conflating them makes the nav item flash in on every launch.
   *
   * Never treated as authorisation: the backend gates every workflow route and
   * the engine itself. This only decides what to draw.
   */
  features: Features | null;
  // "Connect an agent" modal. Task buttons render even with no provider
  // connected (so first-run users can reach them); clicking one with nothing
  // connected opens this instead of silently no-oping. `pendingCloudTask` is
  // the intent to auto-run the moment a provider connects.
  connectAgentOpen: boolean;
  pendingCloudTask: PendingCloudTask | null;
  /**
   * WHERE the modal was opened from, for the connect funnel. The modal itself
   * cannot know — it is mounted once in AppShell and driven by this store —
   * and "how many people who were asked went on to connect" is only an
   * answerable question if the asking is attributed to a surface.
   */
  connectAgentSource: ConnectAgentSource | null;
  /** The action that needs an agent, when an action opened the modal. Null for a plain "connect" click. */
  connectAgentAction: AgentRequiredAction | null;
  // "What's new" modal — the release highlights since the version this client
  // last showed. `whatsNewChecked` lives here rather than in the component
  // because MainLayout remounts on every navigation in the web fork, and a
  // component-local guard would re-run the check (and re-open the modal) on
  // each one.
  whatsNewOpen: boolean;
  whatsNewEntries: ReleaseNoteEntry[];
  whatsNewChecked: boolean;
  // Which Settings sub-section is active. Lifted out of SettingsPanel so other
  // surfaces can deep-link (e.g. clicking the sidebar provider status).
  settingsSection: SettingsSection;

  // Actions
  /** Switching workspace also switches the app to Personal. */
  setCurrentWorkspace: (id: string | null) => void;
  setContext: (context: AppContext) => void;
  setWorkspaces: (workspaces: Workspace[]) => void;
  addWorkspace: (workspace: Workspace) => void;
  setCreateWorkspaceOpen: (open: boolean) => void;
  setOnboardingComplete: (done: boolean) => void;
  setJustOnboarded: (value: boolean) => void;
  setGitHubStatus: (status: GitHubStatus | null) => void;
  setBackendHealth: (health: 'ok' | 'offline' | 'degraded' | null) => void;
  setGithubHealth: (health: GithubHealth | null) => void;
  setGitHubUser: (user: GitHubUser | null) => void;
  setGitHubInstallations: (installations: GitHubInstallation[] | null) => void;
  setGitHubCoverage: (coverage: GitHubOwnerCoverage[] | null) => void;
  setPostHogStatus: (status: PostHogCodeStatus | null) => void;
  setCloudProviders: (providers: CloudProviderInfo[] | null) => void;
  setFeatures: (features: Features | null) => void;
  /** Open the "connect an agent" modal, optionally stashing a task to auto-run
   *  the instant a provider connects. */
  openConnectAgent: (
    pending?: PendingCloudTask | null,
    source?: ConnectAgentSource,
    action?: AgentRequiredAction | null
  ) => void;
  /** Close the modal and drop any stashed task. */
  closeConnectAgent: () => void;
  /** Drop just the stashed task (after it has fired). */
  clearPendingCloudTask: () => void;
  /** Show the "What's new" modal for these releases. */
  openWhatsNew: (entries: ReleaseNoteEntry[]) => void;
  /** Close it. The caller persists the newly-seen version. */
  closeWhatsNew: () => void;
  /** Record that the launch-time check has run, so it runs at most once. */
  markWhatsNewChecked: () => void;
  setSettingsSection: (section: SettingsSection) => void;
  /** Jump to Settings, optionally pre-selecting a sub-section. */
  openSettings: (section?: SettingsSection) => void;

  setEnvironments: (environments: Environment[]) => void;
  updateEnvironment: (id: string, updates: Partial<Environment>) => void;
  addEnvironment: (environment: Environment) => void;

  setTasks: (tasks: Task[]) => void;
  // Reconcile the task list for one workspace against a fresh server fetch,
  // used after a WebSocket reconnect to replay status changes whose broadcasts
  // we missed while offline. Unlike setTasks it preserves locally-loaded rich
  // fields (transcript) the list endpoint omits for egress.
  reconcileTasks: (tasks: Task[], workspaceId: string) => void;
  updateTask: (id: string, updates: Partial<Task>) => void;
  addTask: (task: Task) => void;
  removeTask: (id: string) => void;
  // Append an older page of finished-history tasks (deduped by id) fetched by
  // the infinite-scroll "load more".
  appendOlderTasks: (tasks: Task[]) => void;
  setTasksHasMore: (hasMore: boolean) => void;
  setTasksHistoryTotal: (total: number | null) => void;
  setTasksLoadingMore: (loading: boolean) => void;

  setRepositories: (repos: WatchedRepo[]) => void;

  toggleSidebar: () => void;
  setSidebarOrder: (order: SidebarOrder) => void;
  toggleSessionGroup: (key: string) => void;
  setActivePanel: (panel: ActivePanel) => void;
  selectTask: (id: string | null) => void;
  setTheme: (theme: Theme) => void;
}

export const useWorkspaceStore = create<WorkspaceState>((set) => ({
  // Initial state
  currentWorkspaceId: getInitialWorkspaceId(),
  workspaces: [],
  currentContext: readStoredContext(),
  environments: [],
  tasks: [],
  tasksHasMore: false,
  tasksHistoryTotal: null,
  tasksLoadingMore: false,
  repositories: [],
  sidebarCollapsed: getInitialSidebarCollapsed(),
  sidebarOrder: getInitialSidebarOrder(),
  collapsedSessionGroups: getInitialCollapsedSessionGroups(),
  activePanel: 'workbenches',
  selectedTaskId: null,
  theme: getInitialTheme(),
  createWorkspaceOpen: false,
  onboardingComplete: getInitialOnboardingComplete(),
  justOnboarded: false,
  githubStatus: null,
  backendHealth: null,
  githubHealth: null,
  githubUser: null,
  githubInstallations: null,
  githubCoverage: null,
  posthogStatus: null,
  cloudProviders: null,
  features: null,
  connectAgentOpen: false,
  pendingCloudTask: null,
  connectAgentSource: null,
  connectAgentAction: null,
  whatsNewOpen: false,
  whatsNewEntries: [],
  whatsNewChecked: false,
  settingsSection: 'workspace',

  // Actions
  setCurrentWorkspace: (id) => {
    persistWorkspaceId(id);
    const context: AppContext = { kind: 'personal', workspaceId: id };
    persistContext(context);
    set({ currentWorkspaceId: id, currentContext: context });
  },

  setContext: (context) => {
    if (context.kind === 'personal') {
      const id = context.workspaceId ?? useWorkspaceStore.getState().currentWorkspaceId;
      persistWorkspaceId(id);
      persistContext({ kind: 'personal', workspaceId: id });
      set({ currentWorkspaceId: id, currentContext: { kind: 'personal', workspaceId: id } });
      return;
    }
    persistContext(context);
    set({ currentContext: context });
  },

  setWorkspaces: (workspaces) => set({ workspaces }),

  addWorkspace: (workspace) =>
    set((state) => ({ workspaces: [...state.workspaces, workspace] })),

  setCreateWorkspaceOpen: (createWorkspaceOpen) => set({ createWorkspaceOpen }),

  setOnboardingComplete: (done) => {
    try {
      localStorage.setItem(ONBOARDING_KEY, done ? 'true' : 'false');
    } catch {
      // ignore quota / privacy-mode issues
    }
    set({ onboardingComplete: done });
  },

  setJustOnboarded: (justOnboarded) => set({ justOnboarded }),

  setGitHubStatus: (githubStatus) => set({ githubStatus }),
  setBackendHealth: (backendHealth) => set({ backendHealth }),
  setGithubHealth: (githubHealth) => set({ githubHealth }),

  setGitHubUser: (githubUser) => set({ githubUser }),

  setGitHubInstallations: (githubInstallations) => set({ githubInstallations }),

  setGitHubCoverage: (githubCoverage) => set({ githubCoverage }),

  setPostHogStatus: (posthogStatus) => set({ posthogStatus }),

  setCloudProviders: (cloudProviders) => set({ cloudProviders }),

  setFeatures: (features) => set({ features }),

  openConnectAgent: (pending = null, source = 'unknown', action = null) =>
    set({
      connectAgentOpen: true,
      pendingCloudTask: pending,
      connectAgentSource: source,
      // A stashed task says what it needs the agent for, so its callers need not.
      connectAgentAction: action ?? (pending ? (pending.kind === 'fix' ? 'fix_pr' : 'run_skill') : null),
    }),
  closeConnectAgent: () =>
    set({ connectAgentOpen: false, pendingCloudTask: null, connectAgentSource: null, connectAgentAction: null }),
  clearPendingCloudTask: () => set({ pendingCloudTask: null }),

  openWhatsNew: (whatsNewEntries) => set({ whatsNewOpen: true, whatsNewEntries }),
  // Entries are kept on close so reopening from Settings doesn't flash empty
  // while it refetches.
  closeWhatsNew: () => set({ whatsNewOpen: false }),
  markWhatsNewChecked: () => set({ whatsNewChecked: true }),

  setSettingsSection: (settingsSection) => set({ settingsSection }),

  openSettings: (section) => {
    if (panelNavigator) {
      panelNavigator.openSettings(section ?? useWorkspaceStore.getState().settingsSection);
      return;
    }
    set((state) => ({
      activePanel: 'settings',
      settingsSection: section ?? state.settingsSection,
    }));
  },

  setEnvironments: (environments) => set({ environments }),

  updateEnvironment: (id, updates) =>
    set((state) => ({
      environments: state.environments.map((e) =>
        e.id === id ? { ...e, ...updates } : e
      ),
    })),

  addEnvironment: (environment) =>
    set((state) =>
      state.environments.some((e) => e.id === environment.id)
        ? { environments: state.environments.map((e) => (e.id === environment.id ? environment : e)) }
        : { environments: [...state.environments, environment] }
    ),

  setTasks: (tasks) => set({ tasks }),

  reconcileTasks: (incoming, workspaceId) =>
    set((state) => {
      const localById = new Map(state.tasks.map((t) => [t.id, t]));
      const incomingIds = new Set(incoming.map((t) => t.id));
      // Rebuild in the server's order, re-attaching any rich local-only fields
      // (transcript) the list endpoint drops for egress reasons.
      const next: Task[] = incoming.map((fresh) => {
        const local = localById.get(fresh.id);
        if (!local) return fresh;
        return {
          ...fresh,
          transcript: local.transcript ?? fresh.transcript,
        };
      });
      // Decide what to keep among local tasks the fetch didn't return. The
      // reconnect fetch only covers all ACTIVE tasks + the first page of
      // finished history, so "missing" is ambiguous:
      //   - a different workspace's task → keep (not in scope);
      //   - a this-workspace ACTIVE task absent from the fetch → it changed
      //     server-side (finished/deleted) → drop;
      //   - a this-workspace FINISHED task absent → it's just older history
      //     paginated out of the first page, NOT deleted → keep.
      for (const local of state.tasks) {
        if (incomingIds.has(local.id)) continue;
        const otherWorkspace = local.workspaceId !== workspaceId;
        const active = ACTIVE_TASK_STATUSES.has(local.status);
        if (otherWorkspace || !active) next.push(local);
      }
      return {
        tasks: next,
        // Drop the selection if the selected task vanished server-side.
        selectedTaskId:
          state.selectedTaskId && !next.some((t) => t.id === state.selectedTaskId)
            ? null
            : state.selectedTaskId,
      };
    }),

  updateTask: (id, updates) =>
    set((state) => ({
      tasks: state.tasks.map((t) => {
        if (t.id !== id) return t;
        const merged = { ...t, ...updates };
        // Partial WS updates (the cloud pollers) send only the metadata keys
        // that changed — a shallow replace would drop the rest (the provider
        // marker, the PR pointer), which made the cloud banner vanish and
        // mis-attributed the provider. Deep-merge metadata + its cloudTask.
        if (updates.metadata) {
          const prev = (t.metadata ?? {}) as Record<string, unknown>;
          const next = updates.metadata as Record<string, unknown>;
          merged.metadata = { ...prev, ...next };
          const prevCloud = prev.cloudTask as Record<string, unknown> | undefined;
          const nextCloud = next.cloudTask as Record<string, unknown> | undefined;
          if (prevCloud || nextCloud) {
            (merged.metadata as Record<string, unknown>).cloudTask = {
              ...prevCloud,
              ...nextCloud,
            };
          }
        }
        return merged;
      }),
    })),

  addTask: (task) =>
    set((state) =>
      // Idempotent: a task can arrive from several sources (optimistic create,
      // the task:created broadcast, an on-demand fetch). Skip if we already
      // have it rather than appending a duplicate or clobbering richer local
      // state (e.g. a loaded transcript) the incoming copy lacks.
      state.tasks.some((t) => t.id === task.id)
        ? state
        : { tasks: [...state.tasks, task] }
    ),

  removeTask: (id) =>
    set((state) => ({
      tasks: state.tasks.filter((t) => t.id !== id),
      selectedTaskId: state.selectedTaskId === id ? null : state.selectedTaskId,
    })),

  appendOlderTasks: (older) =>
    set((state) => {
      const have = new Set(state.tasks.map((t) => t.id));
      const add = older.filter((t) => !have.has(t.id));
      return add.length ? { tasks: [...state.tasks, ...add] } : {};
    }),

  setTasksHasMore: (hasMore) => set({ tasksHasMore: hasMore }),
  setTasksHistoryTotal: (total) => set({ tasksHistoryTotal: total }),
  setTasksLoadingMore: (loading) => set({ tasksLoadingMore: loading }),

  setRepositories: (repos) => set({ repositories: repos }),

  toggleSidebar: () =>
    set((state) => {
      const sidebarCollapsed = !state.sidebarCollapsed;
      try {
        localStorage.setItem(SIDEBAR_COLLAPSED_KEY, sidebarCollapsed ? 'true' : 'false');
      } catch {
        // ignore quota / privacy-mode issues
      }
      return { sidebarCollapsed };
    }),

  setSidebarOrder: (sidebarOrder) => {
    try {
      localStorage.setItem(SIDEBAR_ORDER_KEY, sidebarOrder);
    } catch {
      // ignore quota / privacy-mode issues
    }
    set({ sidebarOrder });
  },

  toggleSessionGroup: (key) =>
    set((state) => {
      const collapsedSessionGroups = { ...state.collapsedSessionGroups };
      if (collapsedSessionGroups[key]) delete collapsedSessionGroups[key];
      else collapsedSessionGroups[key] = true;
      try {
        localStorage.setItem(SESSION_GROUPS_KEY, JSON.stringify(Object.keys(collapsedSessionGroups)));
      } catch {
        // ignore quota / privacy-mode issues
      }
      return { collapsedSessionGroups };
    }),

  // An adapter over stores/navigation.ts: the ~25 callers keep their panel
  // vocabulary, and the route decides what is on screen.
  setActivePanel: (panel) => {
    if (panelNavigator) panelNavigator.openPanel(panel);
    else set({ activePanel: panel });
  },

  selectTask: (id) => set({ selectedTaskId: id }),

  setTheme: (theme) => {
    localStorage.setItem('fastowl-theme', theme);
    applyTheme(theme);
    set({ theme });
  },
}));

// Apply initial theme on load
if (typeof window !== 'undefined') {
  const initialTheme = getInitialTheme();
  applyTheme(initialTheme);

  // Listen for system theme changes when in 'system' mode
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    const state = useWorkspaceStore.getState();
    if (state.theme === 'system') {
      applyTheme('system');
    }
  });
}
