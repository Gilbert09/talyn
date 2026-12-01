import { create } from 'zustand';
import type {
  MobileNotificationCategory,
  Space,
  SpaceNotificationPreferences,
  SpacePhoneNotificationCategories,
  SpacePresenceMember,
  SpaceRepository,
  SpaceSessionRow,
  SpacesTeam,
  SpaceTaskRow,
  TaskStatus,
  TeamMember,
  Workbench,
  WorkbenchChat,
} from '@talyn/shared';
import { api } from '../lib/api';
import { useWorkspaceStore } from './workspace';

/** One list of a space (sessions or tasks), with what the caller cannot see. */
export interface SpaceList<T> {
  items: T[];
  hiddenCount: number;
  loaded: boolean;
  error: string | null;
}

const EMPTY_LIST: SpaceList<never> = { items: [], hiddenCount: 0, loaded: false, error: null };

export function emptySpaceList<T>(): SpaceList<T> {
  return EMPTY_LIST as SpaceList<T>;
}

/** The space dialogs, mounted once in the shell. */
export type SpacesDialog =
  | { kind: 'createTeam' }
  | { kind: 'createSpace'; teamId: string }
  | { kind: 'addRepository'; spaceId: string }
  | { kind: 'move'; target: 'session' | 'task'; id: string; spaceId: string | null };

/** A teammate's workbench that was fetched for viewing. */
export type ExtraLoadState = 'loading' | 'failed';

interface SpacesState {
  /** Null until the first load. */
  teams: SpacesTeam[] | null;
  teamsError: string | null;
  /** My Supabase user id, to leave myself out of presence. */
  selfUserId: string | null;
  members: Record<string, TeamMember[]>;
  sessions: Record<string, SpaceList<SpaceSessionRow>>;
  tasks: Record<string, SpaceList<SpaceTaskRow>>;
  repositories: Record<string, SpaceRepository[]>;
  presence: Record<string, SpacePresenceMember[]>;
  extraLoads: Record<string, ExtraLoadState>;
  /** The team Settings → Teams opens on. */
  settingsTeamId: string | null;
  /** The spaces I muted. Mine only; the server keeps it for every device. */
  mutedSpaceIds: string[];
  phoneCategoriesBySpace: Record<string, SpacePhoneNotificationCategories>;
  notificationsLoaded: boolean;
  notificationsError: string | null;
  notificationsSaving: boolean;
  dialog: SpacesDialog | null;

  setTeams: (teams: SpacesTeam[]) => void;
  setTeamsError: (error: string | null) => void;
  upsertTeam: (team: SpacesTeam) => void;
  upsertSpace: (space: Space) => void;
  removeSpace: (spaceId: string) => void;
  setSelfUserId: (id: string | null) => void;
  setMembers: (teamId: string, members: TeamMember[]) => void;
  setSessions: (spaceId: string, list: Partial<SpaceList<SpaceSessionRow>>) => void;
  setTasks: (spaceId: string, list: Partial<SpaceList<SpaceTaskRow>>) => void;
  setRepositories: (spaceId: string, repos: SpaceRepository[]) => void;
  setPresence: (spaceId: string, members: SpacePresenceMember[]) => void;
  setExtraLoad: (workbenchId: string, state: ExtraLoadState | null) => void;
  setSettingsTeamId: (teamId: string | null) => void;
  setMutedSpaceIds: (ids: string[]) => void;
  openDialog: (dialog: SpacesDialog | null) => void;
  /**
   * A `workbench:updated` frame. Patches the row of a space session, and drops
   * it when it left the space. Answers true when the frame names a session in
   * a loaded space that the list does not have yet, so the caller re-lists it
   * (the row needs its creator, which the frame does not carry).
   */
  applyWorkbench: (workbench: Workbench) => boolean;
  applyChat: (chat: WorkbenchChat) => void;
  removeSession: (workbenchId: string) => void;
  applyTaskStatus: (taskId: string, status: TaskStatus) => void;
  /** Answers true when the task moved into a loaded space, so the caller re-lists it. */
  applyTaskUpdate: (taskId: string, updates: Record<string, unknown>) => boolean;
  removeTask: (taskId: string) => void;
}

let notificationReadVersion = 0;
let notificationRefreshPending = false;

export const useSpacesStore = create<SpacesState>((set, get) => ({
  teams: null,
  teamsError: null,
  selfUserId: null,
  members: {},
  sessions: {},
  tasks: {},
  repositories: {},
  presence: {},
  extraLoads: {},
  settingsTeamId: null,
  mutedSpaceIds: [],
  phoneCategoriesBySpace: {},
  notificationsLoaded: false,
  notificationsError: null,
  notificationsSaving: false,
  dialog: null,

  setTeams: (teams) => set({ teams, teamsError: null }),
  setTeamsError: (teamsError) => set({ teamsError }),
  upsertTeam: (team) =>
    set((s) => {
      const teams = s.teams ?? [];
      return {
        teams: teams.some((t) => t.id === team.id) ? teams.map((t) => (t.id === team.id ? team : t)) : [...teams, team],
      };
    }),
  upsertSpace: (space) =>
    set((s) => ({
      teams: (s.teams ?? []).map((t) => {
        if (t.id !== space.teamId) return t;
        if (space.archivedAt) return { ...t, spaces: t.spaces.filter((x) => x.id !== space.id) };
        const has = t.spaces.some((x) => x.id === space.id);
        return { ...t, spaces: has ? t.spaces.map((x) => (x.id === space.id ? space : x)) : [...t.spaces, space] };
      }),
    })),
  removeSpace: (spaceId) =>
    set((s) => ({
      teams: (s.teams ?? []).map((t) => ({ ...t, spaces: t.spaces.filter((x) => x.id !== spaceId) })),
    })),
  setSelfUserId: (selfUserId) => {
    if (selfUserId === get().selfUserId) return;
    notificationReadVersion++;
    notificationRefreshPending = false;
    set({ selfUserId, mutedSpaceIds: [], phoneCategoriesBySpace: {}, notificationsLoaded: false, notificationsError: null, notificationsSaving: false });
  },
  setMembers: (teamId, members) => set((s) => ({ members: { ...s.members, [teamId]: members } })),
  setSessions: (spaceId, list) =>
    set((s) => ({ sessions: { ...s.sessions, [spaceId]: { ...(s.sessions[spaceId] ?? EMPTY_LIST), ...list } } })),
  setTasks: (spaceId, list) =>
    set((s) => ({ tasks: { ...s.tasks, [spaceId]: { ...(s.tasks[spaceId] ?? EMPTY_LIST), ...list } } })),
  setRepositories: (spaceId, repos) => set((s) => ({ repositories: { ...s.repositories, [spaceId]: repos } })),
  setPresence: (spaceId, members) => set((s) => ({ presence: { ...s.presence, [spaceId]: members } })),
  setExtraLoad: (workbenchId, state) =>
    set((s) => {
      const extraLoads = { ...s.extraLoads };
      if (state) extraLoads[workbenchId] = state;
      else delete extraLoads[workbenchId];
      return { extraLoads };
    }),
  setSettingsTeamId: (settingsTeamId) => set({ settingsTeamId }),
  setMutedSpaceIds: (mutedSpaceIds) => set({ mutedSpaceIds }),
  openDialog: (dialog) => set({ dialog }),

  applyWorkbench: (wb) => {
    const spaceId = wb.spaceId ?? null;
    let missing = false;
    set((s) => {
      const sessions = { ...s.sessions };
      let changed = false;
      for (const [id, list] of Object.entries(s.sessions)) {
        const index = list.items.findIndex((row) => row.id === wb.id);
        if (index === -1) {
          if (id === spaceId && list.loaded && !wb.archivedAt) missing = true;
          continue;
        }
        changed = true;
        if (id !== spaceId) {
          sessions[id] = { ...list, items: list.items.filter((row) => row.id !== wb.id) };
          continue;
        }
        const items = list.items.slice();
        items[index] = patchSessionRow(items[index], wb);
        sessions[id] = { ...list, items };
      }
      return changed ? { sessions } : s;
    });
    return missing;
  },

  applyChat: (chat) =>
    set((s) => {
      const sessions = { ...s.sessions };
      let changed = false;
      for (const [id, list] of Object.entries(s.sessions)) {
        const index = list.items.findIndex((row) => row.id === chat.workbenchId);
        if (index === -1) continue;
        const running = chat.status === 'running';
        if (list.items[index].running === running) continue;
        const items = list.items.slice();
        items[index] = { ...items[index], running, lastActivityAt: chat.updatedAt ?? items[index].lastActivityAt };
        sessions[id] = { ...list, items };
        changed = true;
      }
      return changed ? { sessions } : s;
    }),

  removeSession: (workbenchId) =>
    set((s) => {
      const sessions = { ...s.sessions };
      let changed = false;
      for (const [id, list] of Object.entries(s.sessions)) {
        if (!list.items.some((row) => row.id === workbenchId)) continue;
        sessions[id] = { ...list, items: list.items.filter((row) => row.id !== workbenchId) };
        changed = true;
      }
      return changed ? { sessions } : s;
    }),

  applyTaskStatus: (taskId, status) => {
    get().applyTaskUpdate(taskId, { status });
  },

  applyTaskUpdate: (taskId, updates) => {
    let missing = false;
    set((s) => {
      const tasks = { ...s.tasks };
      let changed = false;
      const moved = 'spaceId' in updates;
      for (const [id, list] of Object.entries(s.tasks)) {
        const index = list.items.findIndex((row) => row.id === taskId);
        if (index === -1) {
          if (moved && updates.spaceId === id && list.loaded) missing = true;
          continue;
        }
        changed = true;
        if (moved && updates.spaceId !== id) {
          tasks[id] = { ...list, items: list.items.filter((row) => row.id !== taskId) };
          continue;
        }
        const items = list.items.slice();
        const { spaceId: _spaceId, ...rest } = updates;
        items[index] = { ...items[index], ...(rest as Partial<SpaceTaskRow>) };
        tasks[id] = { ...list, items };
      }
      return changed ? { tasks } : s;
    });
    return missing;
  },

  removeTask: (taskId) =>
    set((s) => {
      const tasks = { ...s.tasks };
      let changed = false;
      for (const [id, list] of Object.entries(s.tasks)) {
        if (!list.items.some((row) => row.id === taskId)) continue;
        tasks[id] = { ...list, items: list.items.filter((row) => row.id !== taskId) };
        changed = true;
      }
      return changed ? { tasks } : s;
    }),
}));

/** A workbench's lower-case mergeable state in GitHub's word, as the space list sends it. */
function githubMergeable(mergeable: NonNullable<Workbench['pr']>['mergeable']): string {
  return mergeable === 'conflicting' ? 'CONFLICTING' : mergeable === 'mergeable' ? 'MERGEABLE' : 'UNKNOWN';
}

function patchSessionRow(row: SpaceSessionRow, wb: Workbench): SpaceSessionRow {
  const running = wb.chats ? wb.chats.some((c) => c.status === 'running') : row.running;
  return {
    ...row,
    kind: wb.kind ?? row.kind,
    threadId: wb.threadId === undefined ? row.threadId : wb.threadId,
    name: wb.name,
    title: wb.title ?? null,
    status: wb.status,
    sandboxState: wb.sandboxState,
    branch: wb.branch,
    baseBranch: wb.baseBranch,
    running,
    pullRequest: wb.pr
      ? { number: wb.pr.number, state: wb.pr.state, url: wb.pr.url, mergeable: githubMergeable(wb.pr.mergeable) }
      : row.pullRequest,
    archivedAt: wb.archivedAt,
    updatedAt: wb.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Loads
// ---------------------------------------------------------------------------

function message(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

export async function loadTeams(): Promise<void> {
  void loadSpaceNotifications();
  try {
    useSpacesStore.getState().setTeams(await api.teams.list());
  } catch (err) {
    const store = useSpacesStore.getState();
    store.setTeamsError(message(err, 'Could not load your teams.'));
    if (store.teams === null) store.setTeams([]);
  }
}

function applySpaceNotifications(prefs: SpaceNotificationPreferences) {
  useSpacesStore.setState({
    mutedSpaceIds: prefs.mutedSpaceIds,
    phoneCategoriesBySpace: prefs.phoneCategoriesBySpace ?? {},
    notificationsLoaded: true,
    notificationsError: null,
  });
}

export async function loadSpaceNotifications(): Promise<void> {
  if (useSpacesStore.getState().notificationsSaving) {
    notificationRefreshPending = true;
    return;
  }
  const version = ++notificationReadVersion;
  try {
    const prefs = await api.spaces.notificationPreferences();
    if (version !== notificationReadVersion) return;
    applySpaceNotifications(prefs);
  } catch {
    if (version !== notificationReadVersion) return;
    useSpacesStore.setState({ notificationsError: 'Could not load space notification settings.' });
  }
}

async function saveSpaceNotifications(
  request: () => Promise<SpaceNotificationPreferences>,
  optimisticMutes?: string[],
): Promise<void> {
  const store = useSpacesStore.getState();
  if (store.notificationsSaving) return;
  const version = ++notificationReadVersion;
  useSpacesStore.setState({
    notificationsSaving: true,
    mutedSpaceIds: optimisticMutes ?? store.mutedSpaceIds,
  });
  try {
    const prefs = await request();
    if (version === notificationReadVersion) applySpaceNotifications(prefs);
  } catch (err) {
    if (version === notificationReadVersion && optimisticMutes) {
      useSpacesStore.setState({ mutedSpaceIds: store.mutedSpaceIds });
    }
    throw err;
  } finally {
    if (version === notificationReadVersion) {
      useSpacesStore.setState({ notificationsSaving: false });
      if (notificationRefreshPending) {
        notificationRefreshPending = false;
        await loadSpaceNotifications();
      }
    }
  }
}

/** Show the choice at once. Restore it if the save fails. */
export function setSpaceMuted(spaceId: string, muted: boolean): Promise<void> {
  const { mutedSpaceIds } = useSpacesStore.getState();
  const next = muted ? [...new Set([...mutedSpaceIds, spaceId])] : mutedSpaceIds.filter((id) => id !== spaceId);
  return saveSpaceNotifications(() => api.spaces.setNotificationsMuted(spaceId, muted), next);
}

export function setSpacePhoneCategory(spaceId: string, category: MobileNotificationCategory, value: boolean | null): Promise<void> {
  return saveSpaceNotifications(() => api.spaces.setPhoneNotificationCategory(spaceId, category, value));
}

export function resetUnlistedSpaceNotifications(scope: 'mutes' | 'phone'): Promise<void> {
  return saveSpaceNotifications(() => api.spaces.resetUnlistedNotifications(scope));
}

/** Whether I muted the space of this session. Personal sessions are never muted. */
export function isSpaceMuted(spaceId: string | null | undefined): boolean {
  return useWorkspaceStore.getState().features?.spaces === true
    && !!spaceId && useSpacesStore.getState().mutedSpaceIds.includes(spaceId);
}

export async function loadMembers(teamId: string): Promise<void> {
  try {
    useSpacesStore.getState().setMembers(teamId, await api.teams.members(teamId));
  } catch {
    /* The settings page shows what it has; a later open retries. */
  }
}

export async function loadSpaceSessions(spaceId: string): Promise<void> {
  try {
    const res = await api.spaces.sessions(spaceId);
    useSpacesStore.getState().setSessions(spaceId, { items: res.items, hiddenCount: res.hiddenCount, loaded: true, error: null });
  } catch (err) {
    useSpacesStore.getState().setSessions(spaceId, { loaded: true, error: message(err, 'Could not load the sessions.') });
  }
}

export async function loadSpaceTasks(spaceId: string): Promise<void> {
  try {
    const res = await api.spaces.tasks(spaceId);
    useSpacesStore.getState().setTasks(spaceId, { items: res.items, hiddenCount: res.hiddenCount, loaded: true, error: null });
  } catch (err) {
    useSpacesStore.getState().setTasks(spaceId, { loaded: true, error: message(err, 'Could not load the tasks.') });
  }
}

export async function loadSpaceRepositories(spaceId: string): Promise<SpaceRepository[]> {
  try {
    const repos = await api.spaces.repositories(spaceId);
    useSpacesStore.getState().setRepositories(spaceId, repos);
    return repos;
  } catch {
    return useSpacesStore.getState().repositories[spaceId] ?? [];
  }
}

// ---------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------

export interface SpaceRef {
  space: Space;
  team: SpacesTeam;
}

export function findSpace(teams: SpacesTeam[] | null, spaceId: string | null | undefined): SpaceRef | null {
  if (!teams || !spaceId) return null;
  for (const team of teams) {
    const space = team.spaces.find((s) => s.id === spaceId);
    if (space) return { space, team };
  }
  return null;
}

/** The session row of a space session, from any loaded space. */
export function findSessionRow(sessions: Record<string, SpaceList<SpaceSessionRow>>, workbenchId: string): SpaceSessionRow | null {
  for (const list of Object.values(sessions)) {
    const row = list.items.find((r) => r.id === workbenchId);
    if (row) return row;
  }
  return null;
}
