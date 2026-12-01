// Line comments on a session's diff. A person leaves them in the Changes tab
// (web, desktop and mobile); they collect as drafts and go to the agent as one
// message. Shared so the three front ends send the same text.

import type { WorkbenchDiffScope } from './workbench.js';

/** Which column of a unified diff a comment is on: the new file or the removed lines of the old one. */
export type DiffCommentSide = 'additions' | 'deletions';

export interface DiffComment {
  id: string;
  path: string;
  /** The side of the first line. */
  side: DiffCommentSide;
  startLine: number;
  /** The side of the last line, when it differs: a range from removed lines into added ones. */
  endSide?: DiffCommentSide;
  endLine: number;
  text: string;
  /** The diff the comment was made in. Older drafts have none. */
  scope?: WorkbenchDiffScope;
  /**
   * The commented lines as the diff showed them. The agent finds the code
   * with them when a later edit has moved the line numbers.
   */
  code?: string[];
  /** How many lines the range had, when `code` keeps fewer (see `diffCommentQuote`). */
  codeLines?: number;
}

/** Lines of code a comment keeps and quotes. A longer range is cut, with a count of what is left out. */
export const DIFF_COMMENT_CODE_LINES = 20;
/** Characters a quoted line keeps. One minified line can be megabytes. */
export const DIFF_COMMENT_CODE_CHARS = 300;

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

interface PatchRow {
  kind: '+' | '-' | ' ';
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

function patchRows(patch: string): PatchRow[] {
  const rows: PatchRow[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  for (const line of patch.replace(/\r\n/g, '\n').split('\n')) {
    const hunk = HUNK.exec(line);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      inHunk = true;
    } else if (!inHunk || line.startsWith('diff --git ')) {
      inHunk = false;
    } else if (line.startsWith('+')) {
      rows.push({ kind: '+', text: line.slice(1), oldLine: null, newLine: newNo++ });
    } else if (line.startsWith('-')) {
      rows.push({ kind: '-', text: line.slice(1), oldLine: oldNo++, newLine: null });
    } else if (!line.startsWith('\\')) {
      rows.push({ kind: ' ', text: line.slice(1), oldLine: oldNo++, newLine: newNo++ });
    }
  }
  return rows;
}

/** The row a side and number point at: the new file's numbers for `additions`, the old file's for `deletions`. */
function rowIndex(rows: PatchRow[], side: DiffCommentSide, line: number): number {
  return rows.findIndex((r) => (side === 'additions' ? r.newLine : r.oldLine) === line);
}

/** A selected range as the diff view reports it. The ends can come in either order and on different sides. */
export interface DiffLineRange {
  start: number;
  end: number;
  side?: DiffCommentSide;
  endSide?: DiffCommentSide;
}

/**
 * Puts a selection in reading order, first line first. In a unified diff a
 * drag can start on a removed line and end on an added one; then `endSide`
 * keeps the second side. Ends not in the patch are ordered by number.
 */
export function normalizeDiffCommentRange(
  patch: string,
  range: DiffLineRange,
): Pick<DiffComment, 'side' | 'startLine' | 'endSide' | 'endLine'> {
  const side = range.side ?? 'additions';
  const endSide = range.endSide ?? side;
  if (endSide === side) {
    return { side, startLine: Math.min(range.start, range.end), endLine: Math.max(range.start, range.end) };
  }
  const rows = patchRows(patch);
  const a = rowIndex(rows, side, range.start);
  const b = rowIndex(rows, endSide, range.end);
  const swap = a >= 0 && b >= 0 ? b < a : range.end < range.start;
  return swap
    ? { side: endSide, startLine: range.end, endSide: side, endLine: range.start }
    : { side, startLine: range.start, endSide, endLine: range.end };
}

/**
 * The commented lines of `patch`. On one side: the lines numbered
 * `startLine..endLine` there (added and unchanged lines for `additions`,
 * removed and unchanged ones for `deletions`). Across sides: every row from
 * the first line to the last, each with its `-`, `+` or space prefix. Empty
 * when the range is not in the patch.
 */
export function diffCommentCode(patch: string, c: Pick<DiffComment, 'side' | 'startLine' | 'endSide' | 'endLine'>): string[] {
  const rows = patchRows(patch);
  if (c.endSide && c.endSide !== c.side) {
    const a = rowIndex(rows, c.side, c.startLine);
    const b = rowIndex(rows, c.endSide, c.endLine);
    if (a < 0 || b < 0) return [];
    return rows.slice(Math.min(a, b), Math.max(a, b) + 1).map((r) => `${r.kind}${r.text}`);
  }
  const lo = Math.min(c.startLine, c.endLine);
  const hi = Math.max(c.startLine, c.endLine);
  return rows
    .filter((r) => {
      const n = c.side === 'additions' ? r.newLine : r.oldLine;
      return n !== null && n >= lo && n <= hi;
    })
    .map((r) => r.text);
}

/**
 * The code a new comment keeps: at most `DIFF_COMMENT_CODE_LINES` lines of at
 * most `DIFF_COMMENT_CODE_CHARS` characters, so a wide range cannot fill the
 * draft storage. `codeLines` is the full count when lines were left out.
 */
export function diffCommentQuote(
  patch: string,
  c: Pick<DiffComment, 'side' | 'startLine' | 'endSide' | 'endLine'>,
): Pick<DiffComment, 'code' | 'codeLines'> {
  const all = diffCommentCode(patch, c);
  const code = all
    .slice(0, DIFF_COMMENT_CODE_LINES)
    .map((line) => (line.length > DIFF_COMMENT_CODE_CHARS ? `${line.slice(0, DIFF_COMMENT_CODE_CHARS)}…` : line));
  return all.length > code.length ? { code, codeLines: all.length } : { code };
}

/**
 * False when the lines a draft points at in `patch` are not the code it
 * quoted: a later edit moved or changed them. True when they match or the
 * draft has no quote to compare.
 */
export function diffCommentCodeMatches(patch: string, c: DiffComment): boolean {
  if (!c.code || c.code.length === 0) return true;
  const now = diffCommentQuote(patch, c);
  return (now.codeLines ?? now.code?.length) === (c.codeLines ?? c.code.length) && now.code?.every((line, i) => line === c.code![i]) === true;
}

/**
 * The drafts to show in one diff of one file. A draft shows in the diff it was
 * made in. A draft with no scope (an older one) shows in every diff of the
 * file. So does a draft whose diff no longer has the file, for example an
 * uncommitted change the agent has since committed. `fileScopes` lists the
 * diffs that have the file now.
 */
export function commentsForFile(
  comments: readonly DiffComment[],
  path: string,
  scope: WorkbenchDiffScope,
  fileScopes: readonly WorkbenchDiffScope[],
): DiffComment[] {
  return comments.filter((c) => c.path === path && (!c.scope || c.scope === scope || !fileScopes.includes(c.scope)));
}

/** The diff a draft opens in: its own when that diff still has the file, else the first that does. Null when none does. */
export function diffCommentOpenScope(c: DiffComment, fileScopes: readonly WorkbenchDiffScope[]): WorkbenchDiffScope | null {
  if (c.scope && fileScopes.includes(c.scope)) return c.scope;
  return fileScopes[0] ?? null;
}

/** True when a comment runs from removed lines into added ones. Its code then carries diff prefixes. */
export function diffCommentSpansSides(c: Pick<DiffComment, 'side' | 'endSide'>): boolean {
  return Boolean(c.endSide && c.endSide !== c.side);
}

/** "Line 4", "Lines 4-9", with the removed side named. */
export function diffCommentLineLabel(c: Pick<DiffComment, 'side' | 'startLine' | 'endSide' | 'endLine'>): string {
  if (diffCommentSpansSides(c)) {
    const end = (side: DiffCommentSide, n: number) => `line ${n} of the ${side === 'deletions' ? 'old' : 'new'} file`;
    return `From ${end(c.side, c.startLine)} to ${end(c.endSide!, c.endLine)}`;
  }
  const range = c.startLine === c.endLine ? `Line ${c.startLine}` : `Lines ${c.startLine}-${c.endLine}`;
  return c.side === 'deletions' ? `${range} of the old file (removed)` : range;
}

/** A short "file.ts:4-9" label for a list of drafts. A range across sides reads "file.ts:-3 to +4" (old to new line). */
export function diffCommentShortLabel(c: Pick<DiffComment, 'path' | 'side' | 'startLine' | 'endSide' | 'endLine'>): string {
  const name = c.path.split('/').pop() ?? c.path;
  if (diffCommentSpansSides(c)) {
    const mark = (side: DiffCommentSide) => (side === 'deletions' ? '-' : '+');
    return `${name}:${mark(c.side)}${c.startLine} to ${mark(c.endSide!)}${c.endLine}`;
  }
  return `${name}:${c.startLine}${c.endLine !== c.startLine ? `-${c.endLine}` : ''}`;
}

function fence(lines: string[]): string {
  let longest = 2;
  for (const line of lines) for (const run of line.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return '`'.repeat(longest + 1);
}

/**
 * The one message a set of diff comments becomes. Grouped by file, in the
 * order the files were first commented on, sorted by line inside a file. Each
 * comment quotes its code, so the agent can find it after the lines move.
 */
export function formatDiffCommentsMessage(comments: readonly DiffComment[]): string {
  if (comments.length === 0) return '';
  const byPath = new Map<string, DiffComment[]>();
  for (const c of comments) {
    const list = byPath.get(c.path);
    if (list) list.push(c);
    else byPath.set(c.path, [c]);
  }
  const out = [
    comments.length === 1
      ? 'I left a comment on the diff. Address it, then tell me what you changed.'
      : `I left ${comments.length} comments on the diff. Address each one, then tell me what you changed for each.`,
    'The line numbers are from the diff I read. If the code has moved since, find it by the quoted lines.',
  ];
  for (const [path, list] of byPath) {
    out.push('', `### \`${path}\``);
    for (const c of [...list].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine)) {
      out.push('', `**${diffCommentLineLabel(c)}**`);
      const code = c.code ?? [];
      if (code.length > 0) {
        const shown = code.slice(0, DIFF_COMMENT_CODE_LINES);
        const mark = fence(shown);
        out.push(`${mark}${diffCommentSpansSides(c) ? 'diff' : ''}`, ...shown, mark);
        const total = Math.max(c.codeLines ?? 0, code.length);
        if (total > shown.length) out.push(`(${total - shown.length} more lines not shown)`);
      }
      for (const line of c.text.trim().split(/\r?\n/)) out.push(line ? `> ${line}` : '>');
    }
  }
  return out.join('\n');
}
