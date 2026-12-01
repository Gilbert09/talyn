import { create } from 'zustand';
import type { DiffComment } from '@talyn/shared';

const STORAGE_KEY = 'talyn.diffComments.v1';
/** Sessions whose drafts are kept. The oldest go first. */
const MAX_SESSIONS = 50;
const EMPTY: DiffComment[] = [];

function parse(raw: string | null | undefined): Record<string, DiffComment[]> {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, DiffComment[]> = {};
    for (const [id, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(list) && list.length > 0) out[id] = list as DiffComment[];
    }
    return out;
  } catch {
    return {};
  }
}

function load(): Record<string, DiffComment[]> {
  try {
    return parse(globalThis.localStorage?.getItem(STORAGE_KEY));
  } catch {
    return {};
  }
}

/**
 * Writes one session's drafts over the latest stored copy, so a change in
 * this tab keeps what another tab saved for other sessions. Returns every
 * session's drafts as stored.
 */
function save(workbenchId: string, comments: DiffComment[], fallback: Record<string, DiffComment[]>): Record<string, DiffComment[]> {
  let stored = fallback;
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (raw !== undefined) stored = parse(raw);
  } catch {
    // Unreadable: keep this tab's copy.
  }
  const { [workbenchId]: _old, ...rest } = stored;
  const next = comments.length > 0 ? { ...rest, [workbenchId]: comments } : rest;
  const keys = Object.keys(next);
  const kept = keys.length > MAX_SESSIONS ? Object.fromEntries(keys.slice(-MAX_SESSIONS).map((k) => [k, next[k]])) : next;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(kept));
  } catch {
    // Storage full or blocked: the drafts stay in memory for this tab.
  }
  return kept;
}

interface DiffCommentsState {
  /** Draft line comments per session, in the order they were added. */
  byWorkbench: Record<string, DiffComment[]>;
  set: (workbenchId: string, comments: DiffComment[]) => void;
  add: (workbenchId: string, comment: DiffComment) => void;
  update: (workbenchId: string, id: string, text: string) => void;
  remove: (workbenchId: string, id: string) => void;
  /** Forgets every draft, in memory and in storage. Sign-out calls it: drafts quote private code. */
  clearAll: () => void;
}

/**
 * Line comments a person has left on a session's diff and not sent yet. Kept
 * per session and in local storage, so a session switch or a reload does not
 * lose them.
 */
export const useDiffCommentsStore = create<DiffCommentsState>((set, get) => {
  const write = (workbenchId: string, comments: DiffComment[]) => {
    const { [workbenchId]: _old, ...rest } = get().byWorkbench;
    const mine = comments.length > 0 ? { ...rest, [workbenchId]: comments } : rest;
    set({ byWorkbench: save(workbenchId, comments, mine) });
  };
  const list = (workbenchId: string) => get().byWorkbench[workbenchId] ?? EMPTY;
  return {
    byWorkbench: load(),
    set: write,
    add: (workbenchId, comment) => write(workbenchId, [...list(workbenchId), comment]),
    update: (workbenchId, id, text) => write(workbenchId, list(workbenchId).map((c) => (c.id === id ? { ...c, text } : c))),
    remove: (workbenchId, id) => write(workbenchId, list(workbenchId).filter((c) => c.id !== id)),
    clearAll: () => {
      set({ byWorkbench: {} });
      try {
        globalThis.localStorage?.removeItem(STORAGE_KEY);
      } catch {
        // Storage blocked: nothing was stored.
      }
    },
  };
});

// Another tab changed the drafts: take its copy, so this tab neither shows stale drafts nor writes them back.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY || event.key === null) useDiffCommentsStore.setState({ byWorkbench: parse(event.newValue) });
  });
}

export function useDiffComments(workbenchId: string): DiffComment[] {
  return useDiffCommentsStore((s) => s.byWorkbench[workbenchId] ?? EMPTY);
}
