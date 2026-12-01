import { normalizeDiffCommentRange, type DiffComment, type DiffCommentSide } from '@talyn/shared';
import { useEffect, useSyncExternalStore } from 'react';

import type { DiffLine } from './changes';

interface Storage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/** The device key, the same name as web's local storage key. */
export const DIFF_COMMENTS_KEY = 'talyn.diffComments.v1';
/** Sessions whose drafts are kept. The oldest go first. */
const MAX_SESSIONS = 50;
const EMPTY: DiffComment[] = [];

function parse(raw: string | null): Record<string, DiffComment[]> {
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

/**
 * Line comments a person has left on a session's diff and not sent yet, like
 * web `stores/diffComments`. Kept per session in memory and on the device, so
 * closing the Changes sheet or restarting the app does not lose them.
 */
export class DiffCommentStore {
  private byWorkbench: Record<string, DiffComment[]> = {};
  // Sessions changed in this run. A late read from the device does not replace them.
  private touched = new Set<string>();
  // Resolves false when the device copy could not be read. The next load reads again.
  private loading: Promise<boolean> | null = null;
  // Goes up on clear, so a read that started before it is dropped.
  private generation = 0;
  private listeners = new Set<() => void>();
  constructor(private storage: () => Storage | null) {}

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private emit() { for (const listener of this.listeners) listener(); }

  list(workbenchId: string): DiffComment[] { return this.byWorkbench[workbenchId] ?? EMPTY; }

  /** Reads the saved drafts once per app run. False when the read failed. */
  load(): Promise<boolean> {
    const generation = this.generation;
    this.loading ??= this.read(generation).then((ok) => {
      if (!ok && this.generation === generation) this.loading = null;
      return ok;
    });
    return this.loading;
  }

  private async read(generation: number): Promise<boolean> {
    let raw: string | null;
    try { raw = (await this.storage()?.getItem(DIFF_COMMENTS_KEY)) ?? null; } catch { return false; }
    if (generation !== this.generation) return true;
    const kept = Object.fromEntries(Object.entries(parse(raw)).filter(([id]) => !this.touched.has(id)));
    if (Object.keys(kept).length === 0) return true;
    this.byWorkbench = { ...kept, ...this.byWorkbench };
    this.emit();
    return true;
  }

  set(workbenchId: string, comments: DiffComment[]) {
    const { [workbenchId]: _old, ...rest } = this.byWorkbench;
    this.byWorkbench = comments.length > 0 ? { ...rest, [workbenchId]: comments } : rest;
    this.touched.add(workbenchId);
    this.emit();
    this.save();
  }
  add(workbenchId: string, comment: DiffComment) { this.set(workbenchId, [...this.list(workbenchId), comment]); }
  update(workbenchId: string, id: string, text: string) { this.set(workbenchId, this.list(workbenchId).map((c) => (c.id === id ? { ...c, text } : c))); }
  remove(workbenchId: string, id: string) { this.set(workbenchId, this.list(workbenchId).filter((c) => c.id !== id)); }

  // Writes after the saved copy is read, so a change made first does not drop the other sessions' drafts.
  private save() {
    void this.load().then((ok) => {
      // The saved copy could not be read. A write now would delete it, so the next change tries again.
      if (!ok) return undefined;
      const keys = Object.keys(this.byWorkbench);
      const kept = keys.length > MAX_SESSIONS ? Object.fromEntries(keys.slice(-MAX_SESSIONS).map((k) => [k, this.byWorkbench[k]])) : this.byWorkbench;
      // Storage full or missing: the drafts stay in memory for this run.
      return this.storage()?.setItem(DIFF_COMMENTS_KEY, JSON.stringify(kept));
    }).catch(() => {});
  }

  /** Deletes every draft, in memory and on the device. For sign-out: drafts quote private code. */
  async clear(): Promise<void> {
    this.generation++;
    this.byWorkbench = {};
    this.touched.clear();
    this.loading = Promise.resolve(true);
    this.emit();
    try { await this.storage()?.removeItem(DIFF_COMMENTS_KEY); } catch { /* Nothing to remove, or storage failed. */ }
  }

  /** Forget everything in memory. For tests. */
  reset() { this.generation++; this.byWorkbench = {}; this.touched.clear(); this.loading = null; this.emit(); }
}

function deviceStorage(): Storage | null {
  try {
    // Loaded on first use, so tests without the native module still run.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return (require('@react-native-async-storage/async-storage') as { default?: Storage }).default ?? null;
  } catch {
    return null;
  }
}

export const diffComments = new DiffCommentStore(deviceStorage);

/** The session's draft comments, in the order they were added. */
export function useDiffComments(workbenchId: string): DiffComment[] {
  useEffect(() => { void diffComments.load(); }, []);
  return useSyncExternalStore(diffComments.subscribe, () => diffComments.list(workbenchId));
}

let sequence = 0;
/** A draft's id. It never leaves the device, so it only needs to be unique here. */
export function newCommentId(): string {
  return `${Date.now().toString(36)}-${(++sequence).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// ---------------------------------------------------------------------------
// Line selection
// ---------------------------------------------------------------------------

/** A selected range in reading order, and the line the first tap was on. */
export interface LineSelection extends Pick<DiffComment, 'side' | 'startLine' | 'endSide' | 'endLine'> {
  anchor: { side: DiffCommentSide; line: number };
}

/**
 * Where a tap on a line puts a comment: added and unchanged lines are on the
 * new file, removed lines on the old one. Null for a line that takes no comment.
 */
export function commentTarget(line: DiffLine): { side: DiffCommentSide; line: number } | null {
  if ((line.kind === 'add' || line.kind === 'context') && line.newLine !== null) return { side: 'additions', line: line.newLine };
  if (line.kind === 'del' && line.oldLine !== null) return { side: 'deletions', line: line.oldLine };
  return null;
}

/**
 * The selection after a tap. The first tap selects one line. A second tap
 * makes a range from the first line to this one, also from removed lines
 * into added ones. A tap on the only selected line clears the selection.
 */
export function nextSelection(patch: string, current: LineSelection | null, target: { side: DiffCommentSide; line: number }): LineSelection | null {
  if (!current) return { side: target.side, startLine: target.line, endLine: target.line, anchor: target };
  const single = current.startLine === current.endLine && (current.endSide ?? current.side) === current.side;
  if (single && current.side === target.side && current.startLine === target.line) return null;
  const { anchor } = current;
  return { ...normalizeDiffCommentRange(patch, { side: anchor.side, start: anchor.line, endSide: target.side, end: target.line }), anchor };
}

/**
 * The lines a selection covers, as the comment's code quotes them. On one
 * side: the lines with a number in the range there. Across sides: every
 * line from the first to the last.
 */
export function selectedLines(lines: readonly DiffLine[], selection: LineSelection | null): Set<DiffLine> {
  const out = new Set<DiffLine>();
  if (!selection) return out;
  const endSide = selection.endSide ?? selection.side;
  if (endSide === selection.side) {
    for (const line of lines) {
      const n = commentTarget(line) ? (selection.side === 'additions' ? line.newLine : line.oldLine) : null;
      if (n !== null && n >= selection.startLine && n <= selection.endLine) out.add(line);
    }
    return out;
  }
  const at = (side: DiffCommentSide, n: number) => lines.findIndex((line) => {
    const target = commentTarget(line);
    return target?.side === side && target.line === n;
  });
  const a = at(selection.side, selection.startLine);
  const b = at(endSide, selection.endLine);
  if (a < 0 || b < 0) return out;
  for (const line of lines.slice(Math.min(a, b), Math.max(a, b) + 1)) if (commentTarget(line)) out.add(line);
  return out;
}

/** The key of the place under a line where cards and the composer go: the side and the line number a tap gives. */
export function slotKey(side: DiffCommentSide, line: number): string { return `${side}:${line}`; }
/** Where a comment or a selection shows: under its last line. */
export function endSlotKey(c: Pick<DiffComment, 'side' | 'endSide' | 'endLine'>): string { return slotKey(c.endSide ?? c.side, c.endLine); }
export function lineSlotKey(line: DiffLine): string | null {
  const target = commentTarget(line);
  return target ? slotKey(target.side, target.line) : null;
}
