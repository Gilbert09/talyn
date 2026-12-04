import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FileDiff,
  FileMinus,
  FilePlus,
  FileText,
  Loader2,
  MessageSquare,
  MessageSquarePlus,
  Pencil,
  RefreshCw,
  Trash2,
  SendHorizontal,
  X,
} from 'lucide-react';
import { PatchDiff } from '@pierre/diffs/react';
import type { DiffLineAnnotation } from '@pierre/diffs';
import {
  commentsForFile,
  diffCommentCodeMatches,
  diffCommentOpenScope,
  diffCommentQuote,
  diffCommentLineLabel,
  diffCommentShortLabel,
  formatDiffCommentsMessage,
  normalizeDiffCommentRange,
  type DiffLineRange,
  type DiffComment,
  type Workbench,
  type WorkbenchChangedFile,
  type WorkbenchChanges,
  type WorkbenchChat,
  type WorkbenchDiff,
  type WorkbenchDiffScope,
} from '@talyn/shared';
import { cn } from '../../lib/utils';
import { trackEvent } from '../../lib/analytics';
import { captureWorkbenchFailure } from '../../lib/workbenchAnalytics';
import { needsWake, type WorkbenchOps } from '../../lib/workbenchOps';
import { newClientId } from '../../lib/workbenchBridge';
import { RECONNECTING_TEXT, readWithReconnect } from '../../lib/sandboxReconnect';
import { toast } from '../../stores/toast';
import { useWorkbenchStore } from '../../stores/workbenches';
import { useDiffComments, useDiffCommentsStore } from '../../stores/diffComments';
import { Button } from '../ui/button';
import { createSessionChat } from './createSessionChat';
import { StoredBanner } from './StoredBanner';
import { PagedFileList } from './PagedFileList';
import { maybeHandleBillingLimit } from '../../stores/billing';

/**
 * How often the list refreshes while it is on screen and a turn or a script
 * runs. With nothing running, a poll would only keep an idle sandbox awake:
 * the list then follows the session's `changesEtag` and diff stat instead.
 */
export const CHANGES_REFRESH_MS = 10_000;

/** The selected range, and its code as the diff showed it when selected. */
type Selection = Pick<DiffComment, 'side' | 'startLine' | 'endSide' | 'endLine' | 'code' | 'codeLines'>;

/** What an inline slot under a diff line holds: saved comments, or the box for a new one. */
type CommentSlot = { kind: 'comments'; comments: DiffComment[] } | { kind: 'draft' };

const STATUS_ICON = {
  added: FilePlus,
  deleted: FileMinus,
  renamed: FileDiff,
  modified: FileText,
} as const;

/**
 * The branch's changes against its base: the file list, a unified diff of the
 * chosen file, and line comments. A comment shows under its lines; the drafts
 * collect in a bar and go to the agent as one message. Drafts are kept per
 * session (`stores/diffComments`), so a switch or a reload keeps them.
 */
export function ChangesTab({
  workbench,
  chat,
  ops,
  visible,
  turnsEnded,
}: {
  workbench: Workbench;
  chat: WorkbenchChat | null;
  ops: WorkbenchOps;
  visible: boolean;
  /** Bumps each time a turn in this workbench ends — a refresh trigger. */
  turnsEnded: number;
}) {
  const comments = useDiffComments(workbench.id);
  const [changes, setChanges] = useState<WorkbenchChanges | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The box sleeps and Talyn has no stored list: say so, and wake it only when the person asks.
  const [asleep, setAsleep] = useState(false);
  const [selection, setSelection] = useState<{ path: string; scope: WorkbenchDiffScope } | null>(null);
  const [collapsed, setCollapsed] = useState<Partial<Record<WorkbenchDiffScope, boolean>>>({});
  const [showMergedDiff, setShowMergedDiff] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const loadingRef = useRef(false);
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  const merged = workbench.pr?.state === 'merged';
  const showChanges = !merged || showMergedDiff;
  // Test doubles may leave `readUnavailable` out: then `unavailable` decides, as before.
  const blocked = ops.readUnavailable !== undefined ? ops.readUnavailable : ops.unavailable;
  const turnRunning = useWorkbenchStore((s) => (s.chats[workbench.id] ?? []).some((c) => c.status === 'running'));
  const scriptRunning = useWorkbenchStore((s) => Object.values(s.scriptOutput[workbench.id] ?? {}).some((o) => o.running));
  const active = turnRunning || scriptRunning || chat?.status === 'running';
  const stored = Boolean(changes?.snapshotAt);
  // A new stored copy, or a new diff stat, means the list moved.
  const moved = `${workbench.changesEtag ?? ''}|${JSON.stringify([workbench.diffStat, workbench.uncommittedStats, workbench.committedStats])}`;

  // Only a person's refresh passes `live`: polls take the stored list of a sleeping box and never wake it.
  const refresh = useCallback(async (live = false) => {
    if (blocked || loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    try {
      const next = await readWithReconnect(() => ops.changes(live ? { live: true } : undefined), {
        onReconnecting: (r) => aliveRef.current && setReconnecting(r),
        isCancelled: () => !aliveRef.current,
      });
      if (live && workbench.sandboxState === 'suspended') trackEvent('session_sandbox_woken', { workbench_id: workbench.id, source: 'user_refresh' });
      setChanges(next);
      setError(null);
      setAsleep(false);
    } catch (err) {
      if (live) captureWorkbenchFailure('refresh_changes', err, workbench.id);
      if (needsWake(err) && !live) {
        setAsleep(true);
        setError(null);
      } else setError(err instanceof Error ? err.message : 'Could not load the changes.');
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }, [ops, blocked]);

  useEffect(() => {
    setChanges(null);
    setAsleep(false);
    setSelection(null);
    setCollapsed({});
    setShowMergedDiff(false);
  }, [workbench.id]);

  useEffect(() => {
    if (visible && showChanges && !blocked) void refresh();
  }, [visible, showChanges, turnsEnded, refresh, blocked, moved]);

  // Poll only while a turn or a script can change files, and never a stored
  // list: a poll of a running box resets its idle clock and keeps it awake.
  useEffect(() => {
    if (!visible || !showChanges || blocked || stored || !active) return undefined;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, CHANGES_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [visible, showChanges, refresh, blocked, stored, active]);

  const groups = useMemo(() => changes?.uncommitted && changes.committed ? [
    { scope: 'uncommitted' as const, label: 'Uncommitted', files: changes.uncommitted, empty: 'No uncommitted changes.' },
    { scope: 'committed' as const, label: 'Committed on this branch', files: changes.committed, empty: 'No committed changes.' },
  ] : [{ scope: 'combined' as const, label: 'Changes against base', files: changes?.files ?? [], empty: 'No changes against the base branch.' }], [changes]);
  const scopesByPath = useMemo(() => {
    const result = new Map<string, WorkbenchDiffScope[]>();
    for (const group of groups) {
      for (const file of group.files) result.set(file.path, [...result.get(file.path) ?? [], group.scope]);
    }
    return result;
  }, [groups]);
  const selected = groups.find((g) => g.scope === selection?.scope)?.files.find((f) => f.path === selection?.path) ?? null;

  const [sending, setSending] = useState(false);
  const [pendingOpen, setPendingOpen] = useState<DiffComment | null>(null);
  // Sends every draft of this session as one message. A running turn queues it.
  const sendComments = async (): Promise<boolean> => {
    const drafts = useDiffCommentsStore.getState().byWorkbench[workbench.id] ?? [];
    if (drafts.length === 0 || sending) return false;
    setSending(true);
    try {
      const target = chat ?? (await createSessionChat(workbench));
      if (!target) return false;
      const res = await ops.send(target, { text: formatDiffCommentsMessage(drafts) });
      // Keep a draft added while the send ran.
      const sent = new Set(drafts.map((c) => c.id));
      const store = useDiffCommentsStore.getState();
      store.set(workbench.id, (store.byWorkbench[workbench.id] ?? []).filter((c) => !sent.has(c.id)));
      trackEvent('session_diff_comments_sent', { workbench_id: workbench.id, count: drafts.length, files: new Set(drafts.map((c) => c.path)).size });
      if (res.queued) toast.info('Queued', 'It runs when the current turn ends.');
      return true;
    } catch (err) {
      if (maybeHandleBillingLimit(err, 'session_comments')) return false;
      toast.error('Could not send the comments', err instanceof Error ? err.message : undefined);
      return false;
    } finally {
      setSending(false);
    }
  };
  // The diffs that hold a file now. A draft whose own diff lost the file shows in these.
  const fileScopes = (path: string) => scopesByPath.get(path) ?? [];
  const openComment = (c: DiffComment) => {
    if (!changes) {
      // The list is not loaded yet (the merged notice was up): open it when it is.
      setPendingOpen(c);
      return;
    }
    const scope = diffCommentOpenScope(c, fileScopes(c.path));
    if (!scope) return;
    setCollapsed((current) => ({ ...current, [scope]: false }));
    setSelection({ path: c.path, scope });
  };
  useEffect(() => {
    if (!changes || !pendingOpen) return;
    setPendingOpen(null);
    openComment(pendingOpen);
  });

  const commentBar = (
    <CommentBar
      workbenchId={workbench.id}
      comments={comments}
      sending={sending}
      disabled={ops.unavailable}
      onSend={() => void sendComments()}
      onOpen={(c) => {
        setShowMergedDiff(true);
        openComment(c);
      }}
    />
  );

  if (merged && !showMergedDiff) {
    // The drafts bar stays: the tab badge still counts the drafts.
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="min-h-0 flex-1 space-y-2 p-3 text-xs text-muted-foreground">
          <p>
            PR #{workbench.pr?.number} merged. Its changes are in {workbench.baseBranch}.
          </p>
          <Button variant="outline" size="sm" onClick={() => setShowMergedDiff(true)}>
            Show the branch diff anyway
          </Button>
        </div>
        {commentBar}
      </div>
    );
  }

  if (blocked) return <p className="p-3 text-xs text-muted-foreground">{blocked}</p>;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between border-b px-3 py-1.5 text-xs text-muted-foreground">
        <span>Changes</span>
        <button
          type="button"
          onClick={() => void refresh(true)}
          className="rounded p-1 hover:bg-accent hover:text-foreground"
          title={stored ? 'Wake the sandbox and refresh' : 'Refresh'}
          aria-label="Refresh the changes"
        >
          <RefreshCw className={cn('h-3 w-3', loading && 'animate-spin')} />
        </button>
      </div>
      {reconnecting ? <p className="px-3 py-1.5 text-[11px] text-muted-foreground" data-testid="sandbox-reconnecting">{RECONNECTING_TEXT}</p> : error && <p className="px-3 py-2 text-xs text-destructive">{error}</p>}
      {asleep && !changes && !loading && (
        <div className="flex items-center gap-2 border-b px-3 py-1.5 text-[11px] text-muted-foreground" data-testid="changes-asleep-empty">
          <span className="min-w-0 flex-1">Sandbox is asleep. Talyn has no stored copy of its changes yet.</span>
          <button type="button" onClick={() => void refresh(true)} className="shrink-0 rounded px-1 underline-offset-2 hover:text-foreground hover:underline">
            Wake the sandbox
          </button>
        </div>
      )}
      {!changes && loading && (
        <div className="flex items-center gap-2 px-3 py-4 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading changes…
        </div>
      )}
      {changes?.snapshotAt && (
        <StoredBanner changes={changes} stale={changes.stale} what="changes" onRefresh={() => void refresh(true)} />
      )}
      {changes && (
        <div
          className={cn(
            'overflow-y-auto border-b',
            selected ? 'max-h-[40%] shrink-0' : 'min-h-0 flex-1',
          )}
          data-testid="changes-file-list"
        >
          {groups.map((group) => (
            <section key={group.scope} aria-label={group.label}>
              <button
                type="button"
                aria-expanded={!collapsed[group.scope]}
                onClick={() => setCollapsed((current) => ({ ...current, [group.scope]: !current[group.scope] }))}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-accent/60"
              >
                {collapsed[group.scope] ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                <span className="font-medium">{group.label}</span>
                <span className="text-muted-foreground">{group.files.length} {group.files.length === 1 ? 'file' : 'files'}</span>
                <span className="ml-auto tabular-nums">
                  <span className="text-success">+{group.files.reduce((n, f) => n + f.added, 0)}</span>{' '}
                  <span className="text-destructive">−{group.files.reduce((n, f) => n + f.removed, 0)}</span>
                </span>
              </button>
              {!collapsed[group.scope] && (group.files.length === 0 ? (
                <p className="px-3 pb-3 text-xs text-muted-foreground">{group.empty}</p>
              ) : (
                <PagedFileList key={`${workbench.id}:${group.scope}`} items={group.files} label={group.label} revealKey={selection}
                  selectedIndex={group.scope === selection?.scope ? group.files.findIndex((file) => file.path === selection.path) : -1}>
                  {(f) => (
                    <FileRow
                      key={f.path}
                      file={f}
                      comments={commentsForFile(comments, f.path, group.scope, fileScopes(f.path)).length}
                      active={f.path === selection?.path && group.scope === selection.scope}
                      onClick={() => setSelection((current) => current?.path === f.path && current.scope === group.scope
                        ? null : { path: f.path, scope: group.scope })}
                    />
                  )}
                </PagedFileList>
              ))}
            </section>
          ))}
        </div>
      )}
      {selected && selection && (
        <div className="min-h-0 flex-1 overflow-auto" data-testid="changes-file-diff">
          <FileDiffView
            key={`${selection.scope}:${selected.path}`}
            file={selected}
            scope={selection.scope}
            ops={ops}
            refreshKey={turnsEnded}
            revision={changes?.headSha ?? ''}
            tooLarge={Boolean(stored && changes?.patch?.tooLarge)}
            workbenchId={workbench.id}
            comments={commentsForFile(comments, selected.path, selection.scope, fileScopes(selected.path))}
            canSend={!sending && ops.unavailable === null}
            onSend={() => sendComments()}
          />
        </div>
      )}
      {commentBar}
    </div>
  );
}

function FileRow({ file, active, comments, onClick }: { file: WorkbenchChangedFile; active: boolean; comments: number; onClick: () => void }) {
  const Icon = STATUS_ICON[file.status];
  return (
    <li className={cn('flex items-center', active ? 'bg-secondary' : 'hover:bg-accent/60')}>
      <button
        type="button"
        onClick={onClick}
        aria-expanded={active}
        className="flex min-w-0 flex-1 items-center gap-2 px-3 py-1 text-left text-xs"
        title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
      >
        <Icon
          className={cn(
            'h-3.5 w-3.5 shrink-0',
            file.status === 'added' && 'text-success',
            file.status === 'deleted' && 'text-destructive',
            (file.status === 'modified' || file.status === 'renamed') && 'text-muted-foreground',
          )}
        />
        <span dir="rtl" className="min-w-0 flex-1 truncate text-left font-mono">
          <bdi>{file.path}</bdi>
        </span>
        {comments > 0 && (
          <span
            className="flex shrink-0 items-center gap-0.5 rounded bg-info/15 px-1 text-[10px] text-info"
            title={`${comments} draft ${comments === 1 ? 'comment' : 'comments'}`}
            data-testid="file-comment-count"
          >
            <MessageSquare className="h-2.5 w-2.5" />
            {comments}
          </span>
        )}
        {file.binary ? (
          <span className="shrink-0 text-[10px] text-muted-foreground">binary</span>
        ) : (
          <span className="shrink-0 text-[11px] tabular-nums">
            {file.added > 0 && <span className="text-success">+{file.added}</span>}
            {file.added > 0 && file.removed > 0 && ' '}
            {file.removed > 0 && <span className="text-destructive">−{file.removed}</span>}
          </span>
        )}
      </button>
    </li>
  );
}


function FileDiffView({
  file,
  scope,
  ops,
  refreshKey,
  revision,
  tooLarge,
  workbenchId,
  comments,
  canSend,
  onSend,
}: {
  file: WorkbenchChangedFile;
  scope: WorkbenchDiffScope;
  ops: WorkbenchOps;
  refreshKey: number;
  /**
   * The branch head. A new head loads the diff again in place, so an open
   * comment box keeps its text (a remount would lose it).
   */
  revision: string;
  /** The stored copy has no diff because it was too large to store. */
  tooLarge: boolean;
  workbenchId: string;
  /** This file's draft comments in this diff. */
  comments: DiffComment[];
  /** False while a send runs or the session cannot take a message: "Add and send" is then hidden. */
  canSend: boolean;
  /** Sends every draft of the session. Resolves true when it went. */
  onSend: () => Promise<boolean>;
}) {
  const [diff, setDiff] = useState<WorkbenchDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [wake, setWake] = useState<'offer' | 'waking' | null>(null);
  const [live, setLive] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const addComment = useDiffCommentsStore((s) => s.add);
  const updateComment = useDiffCommentsStore((s) => s.update);
  const removeComment = useDiffCommentsStore((s) => s.remove);
  const patch = diff?.patch ?? null;

  useEffect(() => {
    let cancelled = false;
    setWake((w) => (w === 'offer' ? null : w));
    readWithReconnect(() => ops.diff(file.path, scope, live ? { live: true } : undefined), {
      onReconnecting: (r) => !cancelled && setReconnecting(r),
      isCancelled: () => cancelled,
    })
      .then((d) => {
        if (cancelled) return;
        setDiff(d);
        setError(null);
        setWake(null);
      })
      .catch((err: Error) => {
        if (cancelled) return;
        if (needsWake(err)) setWake('offer');
        else setError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [file.path, scope, ops, refreshKey, revision, live]);

  // A line-number click (shift-click for a range) or the "+" gutter button (drag for a range) opens the comment box.
  const patchRef = useRef('');
  patchRef.current = patch ?? '';
  const options = useMemo(() => {
    const select = (range: DiffLineRange | null) => {
      if (!range) return;
      // Quote the code now: the diff can load again before the comment is saved.
      const picked = normalizeDiffCommentRange(patchRef.current, range);
      setSelection({ ...picked, ...diffCommentQuote(patchRef.current, picked) });
    };
    return {
      diffStyle: 'unified' as const,
      enableLineSelection: true,
      enableGutterUtility: true,
      onLineSelected: select,
      onGutterUtilityClick: select,
    };
  }, []);

  const annotations = useMemo(() => {
    const bySlot = new Map<string, DiffLineAnnotation<CommentSlot>>();
    for (const c of comments) {
      const side = c.endSide ?? c.side;
      const key = `${side}:${c.endLine}`;
      const slot = bySlot.get(key);
      if (slot?.metadata.kind === 'comments') slot.metadata.comments.push(c);
      else bySlot.set(key, { side, lineNumber: c.endLine, metadata: { kind: 'comments', comments: [c] } });
    }
    const out = [...bySlot.values()];
    if (selection) out.push({ side: selection.endSide ?? selection.side, lineNumber: selection.endLine, metadata: { kind: 'draft' } });
    return out;
  }, [comments, selection]);

  if (error && !reconnecting) return <p className="p-3 text-xs text-destructive">{error}</p>;
  if (wake === 'offer') {
    return (
      <div className="space-y-2 p-3 text-xs text-muted-foreground" data-testid="diff-not-stored">
        <p>{tooLarge ? 'This diff is not stored (too large).' : 'This diff is not stored.'}</p>
        <Button variant="outline" size="sm" onClick={() => { setWake('waking'); setLive(true); }}>
          Wake the sandbox to see it
        </Button>
      </div>
    );
  }
  if (patch === null) {
    return (
      <div className="flex items-center gap-2 p-3 text-xs text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" /> {reconnecting ? RECONNECTING_TEXT : wake === 'waking' ? 'Waking the sandbox to load the diff…' : 'Loading diff…'}
      </div>
    );
  }
  if (!patch.trim()) {
    return (
      <p className="p-3 text-xs text-muted-foreground">
        {file.binary ? 'Binary file — no text diff.' : 'No text changes.'}
      </p>
    );
  }

  // Adds the open draft. Returns false when there is nothing to add.
  const saveDraft = (): boolean => {
    if (!selection || !draft.trim()) return false;
    addComment(workbenchId, {
      id: newClientId(),
      path: file.path,
      scope,
      ...selection,
      text: draft.trim(),
    });
    trackEvent('session_diff_comment_added', { workbench_id: workbenchId, lines: Math.max(selection.codeLines ?? selection.code?.length ?? 0, 1) });
    setDraft('');
    setSelection(null);
    return true;
  };
  const cancelDraft = () => {
    setDraft('');
    setSelection(null);
  };

  const renderAnnotation = (annotation: DiffLineAnnotation<CommentSlot>) => {
    if (annotation.metadata.kind === 'draft') {
      if (!selection) return null;
      return (
        <CommentComposer
          label={`New comment · ${diffCommentLineLabel(selection)}`}
          saveLabel="Add comment"
          value={draft}
          onChange={setDraft}
          onCancel={cancelDraft}
          onSave={saveDraft}
          onSaveAndSend={
            canSend
              ? () => {
                  if (saveDraft()) void onSend();
                }
              : undefined
          }
        />
      );
    }
    return (
      <div className="space-y-1 px-2 py-1.5">
        {annotation.metadata.comments.map((c) =>
          editing?.id === c.id ? (
            <CommentComposer
              key={c.id}
              label={`Edit comment · ${diffCommentLineLabel(c)}`}
              saveLabel="Save"
              value={editing.text}
              onChange={(text) => setEditing({ id: c.id, text })}
              onCancel={() => setEditing(null)}
              onSave={() => {
                if (!editing.text.trim()) return false;
                updateComment(workbenchId, c.id, editing.text.trim());
                setEditing(null);
                return true;
              }}
            />
          ) : (
            <CommentCard
              key={c.id}
              comment={c}
              changed={!diffCommentCodeMatches(patch, c)}
              onEdit={() => setEditing({ id: c.id, text: c.text })}
              onRemove={() => removeComment(workbenchId, c.id)}
            />
          ),
        )}
      </div>
    );
  };

  return (
    <div>
      {diff?.source === 'github' && (
        <p className="border-b px-3 py-1 text-[11px] text-muted-foreground" data-testid="diff-from-github">
          From GitHub{diff.mergeBase ? ` at ${diff.mergeBase.slice(0, 7)}` : ''}.
        </p>
      )}
      <div className="max-w-full overflow-x-auto">
        <PatchDiff
          patch={patch}
          options={options}
          lineAnnotations={annotations}
          renderAnnotation={renderAnnotation}
          selectedLines={
            selection ? { side: selection.side, start: selection.startLine, endSide: selection.endSide, end: selection.endLine } : null
          }
        />
      </div>
      {!selection && (
        <p className="flex items-center gap-1 border-t px-3 py-1.5 text-[11px] text-muted-foreground">
          <MessageSquarePlus className="h-3 w-3" /> Hover a line and click + to comment. Drag the + or shift-click a line number for several lines.
        </p>
      )}
    </div>
  );
}

/** The box for a new comment, or for an edit of a draft. ⌘Enter saves, Escape cancels. */
function CommentComposer({
  label,
  saveLabel,
  value,
  onChange,
  onCancel,
  onSave,
  onSaveAndSend,
}: {
  label: string;
  saveLabel: string;
  value: string;
  onChange: (value: string) => void;
  onCancel: () => void;
  onSave: () => boolean;
  /** Absent on an edit, and while a draft cannot be sent. */
  onSaveAndSend?: () => void;
}) {
  return (
    <div className="m-1.5 space-y-1.5 rounded-md border bg-background p-2 font-sans shadow-sm" data-testid="diff-comment-composer">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <textarea
        autoFocus
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onSave();
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          }
        }}
        rows={2}
        className="block w-full resize-y rounded border bg-background px-2 py-1 text-xs outline-none focus:ring-1 focus:ring-ring"
        placeholder="What should change here? (⌘Enter to add)"
        aria-label="Line comment"
      />
      <div className="flex justify-end gap-1">
        <Button variant="ghost" className="h-6 px-2 text-xs" onClick={onCancel}>
          Cancel
        </Button>
        {onSaveAndSend && (
          <Button variant="outline" className="h-6 px-2 text-xs" onClick={onSaveAndSend} disabled={!value.trim()}>
            Add and send
          </Button>
        )}
        <Button className="h-6 px-2 text-xs" onClick={() => onSave()} disabled={!value.trim()}>
          {saveLabel}
        </Button>
      </div>
    </div>
  );
}

/** A draft comment under its lines, with edit and delete. */
function CommentCard({
  comment,
  changed,
  onEdit,
  onRemove,
}: {
  comment: DiffComment;
  /** The lines no longer hold the code the comment quoted. */
  changed: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  return (
    <div className="group flex items-start gap-2 rounded-md border border-info/30 bg-info/10 px-2 py-1.5 font-sans text-xs" data-testid="diff-comment">
      <MessageSquare className="mt-0.5 h-3 w-3 shrink-0 text-info" />
      <div className="min-w-0 flex-1">
        <div className="text-[10px] text-muted-foreground">{diffCommentLineLabel(comment)} · draft, not sent</div>
        <p className="whitespace-pre-wrap break-words">{comment.text}</p>
        {changed && (
          <p className="mt-0.5 text-[10px] italic text-muted-foreground" data-testid="diff-comment-changed">
            The code here changed after this comment.
          </p>
        )}
      </div>
      <button
        type="button"
        onClick={onEdit}
        className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        aria-label="Edit the comment"
      >
        <Pencil className="h-3 w-3" />
      </button>
      <button
        type="button"
        onClick={onRemove}
        className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-destructive"
        aria-label="Delete the comment"
      >
        <Trash2 className="h-3 w-3" />
      </button>
    </div>
  );
}

/**
 * The session's draft comments, over every file. "Send to agent" sends them
 * to the open chat as one message; a running turn queues it.
 */
function CommentBar({
  workbenchId,
  comments,
  sending,
  disabled,
  onSend,
  onOpen,
}: {
  workbenchId: string;
  comments: DiffComment[];
  sending: boolean;
  /** Why the session cannot take a message now, or null. */
  disabled: string | null;
  onSend: () => void;
  /** Opens the comment's file. */
  onOpen: (comment: DiffComment) => void;
}) {
  const [open, setOpen] = useState(false);
  const remove = useDiffCommentsStore((s) => s.remove);
  const set = useDiffCommentsStore((s) => s.set);
  if (comments.length === 0) return null;
  return (
    <div className="shrink-0 border-t bg-info/10" data-testid="comment-bar">
      {open && (
        <ul className="max-h-40 space-y-1 overflow-y-auto border-b px-3 py-1.5">
          {comments.map((c) => (
            <li key={c.id} className="flex items-start gap-1.5 text-xs">
              <button
                type="button"
                onClick={() => onOpen(c)}
                className="flex min-w-0 flex-1 items-start gap-1.5 text-left hover:text-foreground"
                title={`${c.path}: ${diffCommentLineLabel(c)}`}
              >
                <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{diffCommentShortLabel(c)}</span>
                <span className="min-w-0 flex-1 truncate">{c.text}</span>
              </button>
              <button
                type="button"
                onClick={() => remove(workbenchId, c.id)}
                className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label="Remove the comment"
              >
                <X className="h-3 w-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-center gap-2 px-3 py-1.5 text-xs">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1 text-left text-foreground/90 hover:text-foreground"
          aria-expanded={open}
        >
          {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          {comments.length} {comments.length === 1 ? 'comment' : 'comments'} ready to send
        </button>
        {open && (
          <button
            type="button"
            onClick={() => {
              set(workbenchId, []);
              setOpen(false);
            }}
            className="shrink-0 rounded px-1 text-[11px] text-muted-foreground hover:text-destructive"
          >
            Discard all
          </button>
        )}
        <Button
          className="h-6 gap-1 px-2 text-xs"
          onClick={onSend}
          disabled={sending || disabled !== null}
          title={disabled ?? undefined}
        >
          {sending ? <Loader2 className="h-3 w-3 animate-spin" /> : <SendHorizontal className="h-3 w-3" />} Send to agent
        </Button>
      </div>
    </div>
  );
}
