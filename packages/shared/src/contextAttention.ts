import type { WorkbenchChatStatus, WorkbenchKind, WorkbenchSandboxState, WorkbenchStatus } from './workbench.js';

/**
 * How many items in each of my workspaces and spaces wait on me. The context
 * rail (the bar on the far left of both apps) shows these on its tiles.
 * `GET /workspaces/attention` answers it.
 *
 * The keys are ids. A workspace or a space with nothing waiting is left out.
 * A session in a space counts for its space and its workspace.
 */
export interface ContextAttentionCounts {
  /** Every session that waits on me in the workspace, in Personal and in its spaces. */
  workspaces: Record<string, number>;
  spaces: Record<string, number>;
  /**
   * The space part of `workspaces`: per workspace, the count of each space.
   * The rail takes away the spaces that have their own tile, so the
   * workspace tile counts the rows of its Personal sidebar. A space session
   * shows in Personal when its space has no tile (Spaces off, or the space
   * is gone), so it stays in the count. An older server leaves it out.
   */
  workspaceSpaces?: Record<string, Record<string, number>>;
  /**
   * The sessions that the counts count, by id, with what each waits on me
   * for. The sidebar marks these rows, so a badge always points at a row.
   * An older server leaves it out.
   */
  sessions?: Record<string, ContextAttentionReason>;
}

/**
 * What a counted session waits on me for. `pr`: the newest turn could not
 * open its pull request (for example, GitHub refused the push).
 */
export type ContextAttentionReason = 'failed' | 'reply' | 'plan' | 'pr';

const KNOWN_REASONS: ReadonlySet<string> = new Set<ContextAttentionReason>(['failed', 'reply', 'plan', 'pr']);

/**
 * The server's answer without the sessions whose reason this client does not
 * know. An older server sends `conflict`, and a newer one can add reasons. A
 * session with an unknown reason must not show in "Needs you" with no text.
 */
export function withKnownAttentionReasons<T extends ContextAttentionCounts>(counts: T): T {
  if (!counts.sessions) return counts;
  const entries = Object.entries(counts.sessions);
  const known = entries.filter(([, reason]) => KNOWN_REASONS.has(reason));
  return known.length === entries.length ? counts : { ...counts, sessions: Object.fromEntries(known) };
}

export interface AttentionSessionInput {
  kind: WorkbenchKind | string;
  status: WorkbenchStatus | string;
  sandboxState: WorkbenchSandboxState | string;
  archivedAt: unknown;
  /**
   * The open chats only. A closed tab is not shown, so it cannot need you.
   * `id` and `turnCount` name the alert in {@link sessionAttentionKey}.
   * `planPending` is true when the agent's latest reply holds a plan that
   * waits for "Approve and build" (a ```talyn-plan block after the last
   * message from a person). `prFailed` is true when the newest turn of an idle
   * chat could not open its pull request.
   */
  chats: {
    id?: string;
    status: WorkbenchChatStatus | string;
    queued: number;
    turnCount?: number;
    planPending?: boolean;
    prFailed?: boolean;
  }[];
}

/**
 * True when a session waits on me. It is the server's half of the sidebar's
 * `sessionState`: a failure, a question for me, a plan that waits for my
 * approval, or a pull request that the agent's turn could not open. The sidebar also counts an unread reply, but read state is kept
 * only in the open app, so the server cannot know it.
 *
 * A pull request with conflicts does not count. The agent can resolve
 * conflicts, and the sidebar row already shows them.
 *
 * Live work wins over a question, as in the sidebar: a session with a running
 * turn shows as working.
 */
export function sessionNeedsAttention(session: AttentionSessionInput): boolean {
  return sessionAttentionKey(session) !== null;
}

/**
 * A name for what the session waits on me for, or null when it waits on
 * nothing. Opening the session does not clear it: the session counts until
 * the key goes null. A new alert has a new key: a question in a later turn
 * has a new turn count.
 */
export function sessionAttentionKey(session: AttentionSessionInput): string | null {
  if (session.archivedAt) return null;
  if (session.status === 'archived') return null;
  if (session.status === 'error' || session.sandboxState === 'error') return 'error';
  const failed = session.chats.filter((c) => c.status === 'error');
  if (failed.length > 0) return chatKey('chat_error', failed);
  if (session.status === 'provisioning' || session.sandboxState === 'creating') return null;
  if (session.chats.some((c) => c.status === 'running' || c.queued > 0)) return null;
  const asking = session.chats.filter((c) => c.status === 'awaiting_input');
  if (asking.length > 0) return chatKey('reply', asking);
  const planning = session.chats.filter((c) => c.planPending && c.status === 'idle');
  if (planning.length > 0) return chatKey('plan', planning);
  const prFailed = session.chats.filter((c) => c.prFailed && c.status === 'idle');
  if (prFailed.length > 0) return chatKey('pr', prFailed);
  return null;
}

/** The reason in a {@link sessionAttentionKey}, or null for no key. */
export function attentionReason(key: string | null): ContextAttentionReason | null {
  if (key === null) return null;
  const head = key.split(':', 1)[0];
  if (head === 'reply') return 'reply';
  if (head === 'plan') return 'plan';
  if (head === 'pr') return 'pr';
  return 'failed';
}

/**
 * Why a session is in "Needs you" and what to do about it, in plain words.
 * The hover card shows it, so a person does not have to open the session to
 * find out.
 */
export function attentionReasonText(reason: ContextAttentionReason): string {
  switch (reason) {
    case 'failed':
      return 'The session or one of its chats failed. Open it to see the error, then retry.';
    case 'reply':
      return 'The agent asked you a question. Open the session to answer it.';
    case 'plan':
      return 'The agent wrote a plan. Open the session to approve it or ask for changes.';
    case 'pr':
      return 'Talyn could not open the pull request. Open the session to see the error.';
  }
}

function chatKey(reason: string, chats: AttentionSessionInput['chats']): string {
  return `${reason}:${chats
    .map((c) => `${c.id ?? ''}@${c.turnCount ?? 0}`)
    .sort()
    .join(',')}`;
}

/** Add one item to a count map. */
function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

/** The counts for a list of sessions that need me, by workspace and by space, and each session's reason. */
export function countContextAttention(
  sessions: { id: string; workspaceId: string; spaceId: string | null; reason: ContextAttentionReason }[],
): Required<ContextAttentionCounts> {
  const out: Required<ContextAttentionCounts> = { workspaces: {}, spaces: {}, workspaceSpaces: {}, sessions: {} };
  for (const s of sessions) {
    bump(out.workspaces, s.workspaceId);
    if (s.spaceId) {
      bump(out.spaces, s.spaceId);
      bump((out.workspaceSpaces[s.workspaceId] ??= {}), s.spaceId);
    }
    out.sessions[s.id] = s.reason;
  }
  return out;
}

/** "99+" above 99, so a tile badge stays small. Null for zero: no badge. */
export function attentionBadgeLabel(count: number | undefined): string | null {
  if (!count || count <= 0) return null;
  return count > 99 ? '99+' : String(count);
}
