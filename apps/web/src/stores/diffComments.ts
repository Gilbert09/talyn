import { create } from 'zustand';
import type { DiffComment } from '@talyn/shared';

const STORAGE_KEY = 'talyn.diffComments.v1';
/** Sessions whose drafts are kept. The oldest go first. */
const MAX_SESSIONS = 50;
const EMPTY: DiffComment[] = [];

function load(): Record<string, DiffComment[]> {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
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

function save(byWorkbench: Record<string, DiffComment[]>) {
  try {
    const keys = Object.keys(byWorkbench);
    const kept = keys.length > MAX_SESSIONS ? Object.fromEntries(keys.slice(-MAX_SESSIONS).map((k) => [k, byWorkbench[k]])) : byWorkbench;
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(kept));
  } catch {
    // Storage full or blocked: the drafts stay in memory for this tab.
  }
}

interface DiffCommentsState {
  /** Draft line comments per session, in the order they were added. */
  byWorkbench: Record<string, DiffComment[]>;
  set: (workbenchId: string, comments: DiffComment[]) => void;
  add: (workbenchId: string, comment: DiffComment) => void;
  update: (workbenchId: string, id: string, text: string) => void;
  remove: (workbenchId: string, id: string) => void;
}

/**
 * Line comments a person has left on a session's diff and not sent yet. Kept
 * per session and in local storage, so a session switch or a reload does not
 * lose them.
 */
export const useDiffCommentsStore = create<DiffCommentsState>((set, get) => {
  const write = (workbenchId: string, comments: DiffComment[]) => {
    const { [workbenchId]: _old, ...rest } = get().byWorkbench;
    const byWorkbench = comments.length > 0 ? { ...rest, [workbenchId]: comments } : rest;
    set({ byWorkbench });
    save(byWorkbench);
  };
  const list = (workbenchId: string) => get().byWorkbench[workbenchId] ?? EMPTY;
  return {
    byWorkbench: load(),
    set: write,
    add: (workbenchId, comment) => write(workbenchId, [...list(workbenchId), comment]),
    update: (workbenchId, id, text) => write(workbenchId, list(workbenchId).map((c) => (c.id === id ? { ...c, text } : c))),
    remove: (workbenchId, id) => write(workbenchId, list(workbenchId).filter((c) => c.id !== id)),
  };
});

export function useDiffComments(workbenchId: string): DiffComment[] {
  return useDiffCommentsStore((s) => s.byWorkbench[workbenchId] ?? EMPTY);
}
