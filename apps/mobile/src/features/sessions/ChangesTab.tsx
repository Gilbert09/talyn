import {
  commentsForFile, diffCommentLineLabel, diffCommentOpenScope, diffCommentShortLabel, type DiffComment, type Workbench, type WorkbenchChangedFile,
  type WorkbenchDiffScope,
} from '@talyn/shared';
import { SymbolView } from 'expo-symbols';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Alert, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';

import { useMobileRuntime, useNetwork } from '../../auth/AuthProvider';
import { AppText, Banner, Button, EmptyState, IconButton, Spinner, useToast } from '../../components/UI';
import { trackEvent } from '../../lib/analytics';
import { boxRefusal, errorMessage, showBoxRefusal } from '../../lib/errors';
import { useKeyboardInset } from '../../lib/keyboard';
import { useNow } from '../../lib/time';
import { mono, sans, type, useTheme, withAlpha } from '../../theme/tokens';
import { changeGroups, type ChangeGroup, FILE_STATUS_LETTER, fileLabel, groupTotals, splitPath, storedText } from './changes';
import { useChanges } from './data';
import { diffComments, useDiffComments } from './diffComments';
import { FileDiff } from './DiffView';
import { FILE_PAGE_SIZE, PagedFileList } from './PagedFileList';
import { changesUnavailable, sessionUnavailable } from './model';
import { sendDiffComments } from './sessionPrActions';

function Counts({ added, removed, binary = false }: { added: number; removed: number; binary?: boolean }) {
  const c = useTheme();
  if (binary) return <Text style={[styles.count, { color: c.muted }]}>binary</Text>;
  return <Text style={styles.count}>
    {added > 0 ? <Text style={{ color: c.success }}>+{added}</Text> : null}
    {added > 0 && removed > 0 ? ' ' : null}
    {removed > 0 ? <Text style={{ color: c.destructive }}>−{removed}</Text> : null}
  </Text>;
}

function StatusLetter({ status }: { status: WorkbenchChangedFile['status'] }) {
  const c = useTheme();
  const color = status === 'added' ? c.success : status === 'deleted' ? c.destructive : status === 'renamed' ? c.information : c.warning;
  return <Text style={[styles.letter, { color }]}>{FILE_STATUS_LETTER[status]}</Text>;
}

/** The diffs that have the file now. */
const scopesWith = (groups: readonly ChangeGroup[], path: string): WorkbenchDiffScope[] =>
  groups.filter((group) => group.files.some((file) => file.path === path)).map((group) => group.scope);

const commentCount = (n: number) => `${n} ${n === 1 ? 'comment' : 'comments'}`;

function FileRow({ file, onPress, divider, comments }: { file: WorkbenchChangedFile; onPress(): void; divider: boolean; comments: number }) {
  const c = useTheme();
  const { dir, name } = splitPath(file.path);
  const label = comments ? `${fileLabel(file)} ${comments} draft ${comments === 1 ? 'comment' : 'comments'}.` : fileLabel(file);
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityHint="Shows the diff." onPress={onPress}
    style={({ pressed }) => [styles.file, { borderBottomColor: divider ? c.border : 'transparent', backgroundColor: pressed ? c.paper : 'transparent' }]}>
    <StatusLetter status={file.status} />
    <View style={{ flex: 1, minWidth: 0 }}>
      <Text numberOfLines={1} style={[styles.name, { color: c.text }]}>{name}</Text>
      {dir || file.oldPath ? <Text numberOfLines={1} ellipsizeMode="head" style={[styles.dir, { color: c.muted }]}>
        {file.oldPath ? `from ${file.oldPath}` : dir}</Text> : null}
    </View>
    {comments ? <View testID="file-comment-count" style={[styles.badge, { backgroundColor: withAlpha(c.information, c.mode === 'dark' ? 0.2 : 0.12) }]}>
      <SymbolView name={{ ios: 'text.bubble', android: 'chat_bubble_outline' }} size={11} tintColor={c.information} />
      <Text style={[styles.badgeText, { color: c.information }]}>{comments}</Text>
    </View> : null}
    <Counts added={file.added} removed={file.removed} binary={file.binary} />
  </Pressable>;
}

/**
 * The session's draft comments, over every file. Mirrors web `CommentBar`:
 * "Send to agent" sends them to the chat as one message, and a running turn
 * queues it. Open, it lists the drafts; a tap on one opens its file.
 */
function CommentBar({ workbenchId, comments, sending, disabled, onSend, onOpen }: {
  workbenchId: string; comments: DiffComment[]; sending: boolean;
  /** Why the session cannot take a message now, or null. */
  disabled: string | null;
  onSend(): void; onOpen(comment: DiffComment): void;
}) {
  const c = useTheme();
  const [open, setOpen] = useState(false);
  if (comments.length === 0) return null;
  return <View testID="comment-bar" style={[styles.bar, { borderTopColor: c.border, backgroundColor: withAlpha(c.information, c.mode === 'dark' ? 0.14 : 0.07) }]}>
    {open ? <ScrollView style={styles.barList} accessibilityRole="list">
      {comments.map((comment) => <View key={comment.id} style={styles.barItem}>
        <Pressable accessibilityRole="button" accessibilityLabel={`${comment.path}: ${diffCommentLineLabel(comment)}. ${comment.text}`}
          accessibilityHint="Opens the file." onPress={() => { setOpen(false); onOpen(comment); }} style={styles.barOpen}>
          <Text style={[styles.barLabel, { color: c.muted }]}>{diffCommentShortLabel(comment)}</Text>
          <AppText variant="meta" numberOfLines={1} style={{ flex: 1 }}>{comment.text}</AppText>
        </Pressable>
        <IconButton label="Remove the comment" symbol={{ ios: 'xmark', android: 'close' }} size={14} onPress={() => diffComments.remove(workbenchId, comment.id)} />
      </View>)}
    </ScrollView> : null}
    <View style={styles.barRow}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen((value) => !value)} style={styles.barToggle} hitSlop={6}>
        <SymbolView name={open ? { ios: 'chevron.down', android: 'expand_more' } : { ios: 'chevron.up', android: 'expand_less' }} size={13} tintColor={c.muted} />
        <AppText variant="meta" style={sans(600)} numberOfLines={1}>{`${commentCount(comments.length)} ready to send`}</AppText>
      </Pressable>
      {open ? <Button variant="quiet" size="sm" title="Discard all" onPress={() => { diffComments.set(workbenchId, []); setOpen(false); }} /> : null}
      <Button size="sm" title="Send to agent" icon={{ ios: 'paperplane', android: 'send' }} loading={sending} disabled={sending || disabled !== null} onPress={onSend} />
    </View>
    {disabled ? <AppText variant="caption" tone="muted">{disabled}</AppText> : null}
  </View>;
}

function GroupHeader({ label, files, expanded, onToggle }: { label: string; files: WorkbenchChangedFile[]; expanded: boolean; onToggle(): void }) {
  const c = useTheme();
  const totals = groupTotals(files);
  return <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
    accessibilityLabel={`${label}. ${files.length} ${files.length === 1 ? 'file' : 'files'}.`} onPress={onToggle} style={styles.group}>
    <SymbolView name={expanded ? { ios: 'chevron.down', android: 'expand_more' } : { ios: 'chevron.right', android: 'chevron_right' }} size={14} tintColor={c.muted} />
    <AppText variant="section" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>{label}</AppText>
    <AppText variant="caption" tone="muted">{`${files.length} ${files.length === 1 ? 'file' : 'files'}`}</AppText>
    <View style={{ flex: 1 }} />
    <Counts added={totals.added} removed={totals.removed} />
  </Pressable>;
}

/**
 * The Changes tab: the branch's changed files against its base, a unified
 * diff of the chosen file, and line comments, like web `ChangesTab`. Drafts
 * collect in a bar and go to the agent as one message. A sleeping box answers
 * with Talyn's stored copy; only pull to refresh reads the box, which wakes it.
 */
export function ChangesTab({ item }: { item: Workbench }) {
  const c = useTheme();
  const now = useNow();
  const { workflow } = useMobileRuntime();
  const offline = useNetwork() === 'offline';
  const toast = useToast(3000);
  const keyboard = useKeyboardInset();
  const comments = useDiffComments(item.id);
  const merged = item.pr?.state === 'merged';
  const [showMerged, setShowMerged] = useState(false);
  const blocked = changesUnavailable(item);
  const enabled = !blocked && (!merged || showMerged);
  const state = useChanges(item, enabled);
  const [selection, setSelection] = useState<{ path: string; scope: WorkbenchDiffScope } | null>(null);
  const [collapsed, setCollapsed] = useState<Partial<Record<WorkbenchDiffScope, boolean>>>({});
  const [pages, setPages] = useState<Partial<Record<WorkbenchDiffScope, number>>>({});
  useEffect(() => { setSelection(null); setCollapsed({}); setPages({}); setShowMerged(false); }, [item.id]);

  const changes = state.data?.changes ?? null;
  const groups = useMemo(() => (changes ? changeGroups(changes) : []), [changes]);
  const scopesByPath = useMemo(() => {
    const result = new Map<string, WorkbenchDiffScope[]>();
    for (const group of groups) {
      for (const file of group.files) result.set(file.path, [...result.get(file.path) ?? [], group.scope]);
    }
    return result;
  }, [groups]);
  const selected = selection ? groups.find((group) => group.scope === selection.scope)?.files.find((file) => file.path === selection.path) ?? null : null;
  const selectedPath = selection?.path;
  const selectedScopes = useMemo(() => (selectedPath ? scopesWith(groups, selectedPath) : []), [groups, selectedPath]);
  const stored = changes ? storedText(changes, now) : null;

  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  // Sends every draft of this session as one message, like web `sendComments`. A running turn queues it.
  const send = useCallback(async () => {
    const drafts = diffComments.list(item.id);
    if (drafts.length === 0 || sendingRef.current) return;
    sendingRef.current = true; setSending(true);
    try {
      const { queued } = await sendDiffComments(workflow, item, drafts);
      // Keep a draft added while the send ran.
      const sent = new Set(drafts.map((comment) => comment.id));
      diffComments.set(item.id, diffComments.list(item.id).filter((comment) => !sent.has(comment.id)));
      trackEvent('session_diff_comments_sent', { workbench_id: item.id, count: drafts.length, files: new Set(drafts.map((comment) => comment.path)).size });
      toast.show(queued ? 'Queued. It runs when the current turn ends.' : 'Sent to the agent.');
    } catch (error) {
      const refusal = boxRefusal(error);
      if (refusal) showBoxRefusal(refusal, 'session_comments');
      else Alert.alert('Could not send the comments', errorMessage(error, 'Please try again.'));
    } finally {
      sendingRef.current = false; setSending(false);
    }
  }, [workflow, item, toast.show]);
  const onSend = useCallback(() => { void send(); }, [send]);
  const sendBlocked = sessionUnavailable(item) ?? (offline ? 'You are offline. Sending needs a connection.' : null);
  const openComment = (comment: DiffComment) => {
    // After a merge, a tap on a draft shows the branch diff it was made on.
    if (merged) setShowMerged(true);
    const scope = diffCommentOpenScope(comment, scopesWith(groups, comment.path));
    if (!scope) return;
    setCollapsed((current) => ({ ...current, [scope]: false }));
    const index = groups.find((group) => group.scope === scope)?.files.findIndex((file) => file.path === comment.path) ?? -1;
    if (index >= 0) setPages((current) => ({ ...current, [scope]: Math.floor(index / FILE_PAGE_SIZE) }));
    setSelection({ path: comment.path, scope });
  };

  const refreshControl = enabled ? <RefreshControl refreshing={state.refreshing && state.data !== undefined}
    onRefresh={() => { void state.reload(!offline && Boolean(changes?.snapshotAt || state.data?.asleep)); }}
    tintColor={c.muted} colors={[c.primaryAction]} progressBackgroundColor={c.elevated} /> : undefined;

  let body: ReactNode;
  if (merged && !showMerged) {
    body = <View style={{ gap: 10 }}>
      <AppText variant="meta" tone="muted">{`PR #${item.pr?.number} merged. Its changes are in ${item.baseBranch}.`}</AppText>
      <View style={{ alignSelf: 'flex-start' }}><Button variant="secondary" size="sm" title="Show the branch diff anyway" onPress={() => setShowMerged(true)} /></View>
    </View>;
  } else if (blocked) {
    body = <AppText variant="meta" tone="muted">{blocked}</AppText>;
  } else if (selected && selection) {
    const { dir, name } = splitPath(selected.path);
    body = <View style={{ gap: 10 }}>
      <Pressable accessibilityRole="button" accessibilityLabel="All changed files" onPress={() => setSelection(null)} hitSlop={6} style={styles.back}>
        <SymbolView name={{ ios: 'chevron.left', android: 'arrow_back' }} size={14} tintColor={c.primaryAction} />
        <AppText variant="meta" style={[sans(600), { color: c.primaryAction }]}>All files</AppText>
      </Pressable>
      <View style={styles.fileHead}>
        <StatusLetter status={selected.status} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text selectable style={[styles.name, { color: c.text }]}>{name}</Text>
          {dir ? <Text selectable style={[styles.dir, { color: c.muted }]}>{dir}</Text> : null}
        </View>
        <Counts added={selected.added} removed={selected.removed} binary={selected.binary} />
      </View>
      <FileDiff key={`${selection.scope}:${selected.path}`} workbenchId={item.id} file={selected} scope={selection.scope} fileScopes={selectedScopes}
        revision={changes?.headSha ?? ''} tooLarge={Boolean(changes?.snapshotAt && changes.patch?.tooLarge)} onSend={onSend}
        canSend={!sending && sendBlocked === null} />
    </View>;
  } else {
    body = <View style={{ gap: 4 }}>
      {state.status === 'error' || state.status === 'unauthorized' || state.status === 'deleted'
        ? <Banner tone="destructive" message={state.data ? 'Could not refresh. Showing earlier changes.' : errorMessage(state.error, 'Could not load the changes.')}
          action="Try again" onAction={() => { void state.reload(); }} actionDisabled={offline || state.refreshing} /> : null}
      {offline && !state.data ? <Banner message="You are offline. Connect to load the changes." /> : null}
      {state.data?.asleep && !changes ? <Banner tone="information" message="Sandbox is asleep. Talyn has no stored copy of its changes yet."
        action="Wake the sandbox" onAction={() => { void state.reload(true); }} actionDisabled={offline || state.refreshing} /> : null}
      {stored ? <Banner tone={changes?.stale ? 'warning' : 'information'} message={stored}
        action={changes?.storedReason === 'archived' ? undefined : 'Refresh from the sandbox'}
        onAction={() => { void state.reload(true); }} actionDisabled={offline || state.refreshing} /> : null}
      {!state.data && (state.status === 'loading' || state.status === 'idle') ? <View accessibilityState={{ busy: true }} style={styles.loading}>
        <Spinner /><AppText variant="meta" tone="muted">Loading changes</AppText></View> : null}
      {changes && changes.files.length === 0 && !changes.uncommitted?.length && !changes.committed?.length
        ? <EmptyState title="No changes yet" detail="Files the agent changes on this branch show here." />
        : groups.map((group) => {
          const open = !collapsed[group.scope];
          return <View key={group.scope}>
            <GroupHeader label={group.label} files={group.files} expanded={open}
              onToggle={() => setCollapsed((current) => ({ ...current, [group.scope]: !current[group.scope] }))} />
            {open ? group.files.length === 0
              ? <AppText variant="meta" tone="muted" style={styles.empty}>{group.empty}</AppText>
              : <PagedFileList key={`${item.id}:${group.scope}`} items={group.files} label={group.label}
                page={pages[group.scope] ?? 0} onPageChange={(page) => setPages((current) => ({ ...current, [group.scope]: page }))}>
                {(file, index) => <FileRow key={file.path} file={file} divider={index < group.files.length - 1}
                  comments={commentsForFile(comments, file.path, group.scope, scopesByPath.get(file.path) ?? []).length}
                  onPress={() => setSelection({ path: file.path, scope: group.scope })} />}
              </PagedFileList> : null}
          </View>;
        })}
    </View>;
  }

  // Drafts stay reachable after a merge: the bar shows with the merged notice.
  const showBar = (merged && !showMerged) || !blocked;
  return <View style={{ flex: 1, paddingBottom: Platform.OS === 'android' ? keyboard.inset : 0 }}>
    <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.content} refreshControl={refreshControl} keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets>
      {body}
    </ScrollView>
    {showBar ? <CommentBar workbenchId={item.id} comments={comments} sending={sending} onSend={onSend} onOpen={openComment}
      disabled={sendBlocked} /> : null}
    {toast.element}
  </View>;
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 40, gap: 8 },
  group: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 40, paddingTop: 8 },
  file: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 48, paddingVertical: 8, paddingHorizontal: 4, borderBottomWidth: StyleSheet.hairlineWidth },
  letter: { width: 14, textAlign: 'center', fontSize: 12, lineHeight: 16, ...mono(500) },
  name: { fontSize: 13, lineHeight: 18, ...mono(500) },
  dir: { fontSize: 12, lineHeight: 16, ...mono(400) },
  count: { ...type.caption, ...mono(400) },
  back: { flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start', minHeight: 32 },
  fileHead: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  empty: { paddingHorizontal: 4, paddingBottom: 8 },
  loading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 24 },
  badge: { flexDirection: 'row', alignItems: 'center', gap: 3, paddingHorizontal: 6, paddingVertical: 2, borderRadius: 8 },
  badgeText: { fontSize: 11, lineHeight: 14, ...sans(600) },
  bar: { borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 16, paddingVertical: 8, gap: 6 },
  barList: { maxHeight: 200 },
  barItem: { flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 40 },
  barOpen: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6 },
  barLabel: { fontSize: 11, lineHeight: 14, ...mono(400) },
  barRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  barToggle: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 36 },
});
