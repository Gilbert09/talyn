import { diffCommentCode, diffCommentLineLabel, type DiffComment, type WorkbenchChangedFile, type WorkbenchDiffScope } from '@talyn/shared';
import { SymbolView } from 'expo-symbols';
import { useMemo, useState, type ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { useNetwork } from '../../auth/AuthProvider';
import { AppText, Banner, Button, IconButton, Input, Spinner } from '../../components/UI';
import { trackEvent } from '../../lib/analytics';
import { errorMessage } from '../../lib/errors';
import { mono, useTheme, withAlpha } from '../../theme/tokens';
import { clipLine, DIFF_PAGE_LINES, gutterDigits, parseUnifiedDiff, visibleDiff, type DiffLine } from './changes';
import { useFileDiff } from './data';
import {
  commentsForFile, commentTarget, diffComments, endSlotKey, lineSlotKey, newCommentId, nextSelection, selectedLines, useDiffComments, type LineSelection,
} from './diffComments';

const LINE_HEIGHT = 18;

function Line({ line, digits, selected = false }: { line: DiffLine; digits: number; selected?: boolean }) {
  const c = useTheme();
  const tint = selected ? withAlpha(c.information, c.mode === 'dark' ? 0.3 : 0.18)
    : line.kind === 'add' ? withAlpha(c.success, c.mode === 'dark' ? 0.16 : 0.1)
      : line.kind === 'del' ? withAlpha(c.destructiveFill, c.mode === 'dark' ? 0.2 : 0.1)
        : line.kind === 'hunk' ? c.paper : 'transparent';
  const color = line.kind === 'hunk' || line.kind === 'note' ? c.muted : c.text;
  const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' ';
  const { text, cut } = clipLine(line.text);
  const gutter = { width: digits * 8 + 8, color: c.muted };
  return <View style={[styles.line, { backgroundColor: tint }]}>
    <Text style={[styles.mono, styles.gutter, gutter]}>{line.oldLine ?? ''}</Text>
    <Text style={[styles.mono, styles.gutter, gutter]}>{line.newLine ?? ''}</Text>
    <Text style={[styles.mono, styles.sign, { color: line.kind === 'add' ? c.success : line.kind === 'del' ? c.destructive : c.muted }]}>
      {line.kind === 'hunk' || line.kind === 'note' ? '' : sign}</Text>
    <Text style={[styles.mono, { color }]}>{text || ' '}{cut ? <Text style={{ color: c.muted }}>{` … ${cut.toLocaleString()} more characters`}</Text> : null}</Text>
  </View>;
}

function lineLabel(line: DiffLine): string {
  if (line.kind === 'add') return `Added line ${line.newLine}: ${line.text}`;
  if (line.kind === 'del') return `Removed line ${line.oldLine}: ${line.text}`;
  if (line.kind === 'context') return `Line ${line.newLine}: ${line.text}`;
  if (line.kind === 'hunk') return `Section ${line.text}`;
  return line.text;
}

function lineHint(selection: LineSelection | null, line: DiffLine): string {
  const target = commentTarget(line);
  if (!selection || !target) return 'Double tap to comment.';
  if (selection.anchor.side === target.side && selection.anchor.line === target.line) {
    return selection.startLine === selection.endLine && !selection.endSide ? 'Double tap to clear the selection.' : 'Double tap to select only this line.';
  }
  return 'Double tap to select up to this line.';
}

/** Line comments in a `PatchView`: a tap on a line selects it, and `slots` go under their lines. */
export interface PatchComments {
  selection: LineSelection | null;
  onLinePress(line: DiffLine): void;
  /** Cards and the composer, keyed by `slotKey` of the line they go under. */
  slots: ReadonlyMap<string, ReactNode>;
}

/**
 * A unified diff: line numbers, tinted added and removed lines, sideways scroll
 * for long lines. With `comments`, a tap on a line selects it for a comment,
 * and the cards and the composer show at full width under their lines.
 */
export function PatchView({ patch, comments }: { patch: string; comments?: PatchComments }) {
  const c = useTheme();
  const lines = useMemo(() => parseUnifiedDiff(patch), [patch]);
  const [limit, setLimit] = useState(DIFF_PAGE_LINES);
  const { shown, hidden } = visibleDiff(lines, limit);
  const digits = gutterDigits(shown);
  const selected = useMemo(() => selectedLines(lines, comments?.selection ?? null), [lines, comments?.selection]);
  // The lines in runs that each scroll sideways, with each slot between two runs, so a card or the composer is never wider than the screen.
  const parts: Array<{ lines: DiffLine[]; start: number; slot?: ReactNode; slotKey?: string }> = [];
  let run: DiffLine[] = [];
  let start = 0;
  shown.forEach((line, index) => {
    run.push(line);
    const key = comments ? lineSlotKey(line) : null;
    const slot = key ? comments?.slots.get(key) : undefined;
    if (key && slot) { parts.push({ lines: run, start, slot, slotKey: key }); run = []; start = index + 1; }
  });
  if (run.length || parts.length === 0) parts.push({ lines: run, start });
  const row = (line: DiffLine, index: number) => {
    if (!comments || !commentTarget(line)) {
      return <View key={index} accessible accessibilityLabel={lineLabel(line)}><Line line={line} digits={digits} /></View>;
    }
    const on = selected.has(line);
    return <Pressable key={index} accessibilityRole="button" accessibilityLabel={lineLabel(line)} accessibilityHint={lineHint(comments.selection, line)}
      accessibilityState={{ selected: on }} onPress={() => comments.onLinePress(line)}>
      {({ pressed }) => <View style={{ opacity: pressed ? 0.7 : 1 }}><Line line={line} digits={digits} selected={on} /></View>}
    </Pressable>;
  };
  return <View style={{ gap: 8 }}>
    <View accessibilityRole="list" accessibilityLabel="Diff" style={[styles.frame, { borderColor: c.border }]}>
      {parts.map((part) => <View key={part.start}>
        {part.lines.length ? <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ minWidth: '100%' }}>
          <View style={{ minWidth: '100%', paddingTop: part.start === 0 ? 4 : 0, paddingBottom: part.slot ? 0 : 4 }}>
            {part.lines.map((line, offset) => row(line, part.start + offset))}
          </View>
        </ScrollView> : null}
        {part.slot ? <View testID={`diff-slot-${part.slotKey}`} style={[styles.slot, { borderColor: c.border, backgroundColor: c.background }]}>{part.slot}</View> : null}
      </View>)}
    </View>
    {hidden ? <View style={styles.more}>
      <AppText variant="meta" tone="muted">{`${hidden.toLocaleString()} more ${hidden === 1 ? 'line' : 'lines'}.`}</AppText>
      <Button variant="secondary" size="sm" title="Show more" onPress={() => setLimit(limit + DIFF_PAGE_LINES)} />
    </View> : null}
  </View>;
}

/** The box for a new comment, or for an edit of a draft. Mirrors web `CommentComposer`. */
function CommentComposer({ label, value, onChange, onCancel, onSave, onSaveAndSend }: {
  label: string; value: string; onChange(value: string): void; onCancel(): void; onSave(): void;
  /** Absent on an edit. */
  onSaveAndSend?(): void;
}) {
  const c = useTheme();
  const empty = !value.trim();
  return <View testID="diff-comment-composer" style={[styles.composer, { borderColor: c.border, backgroundColor: c.elevated }]}>
    <AppText variant="caption" tone="muted">{label}</AppText>
    <Input autoFocus multiline value={value} onChangeText={onChange} accessibilityLabel="Line comment"
      placeholder="What should change here?" style={styles.composerInput} textAlignVertical="top" />
    <View style={styles.composerActions}>
      <Button variant="quiet" size="sm" title="Cancel" onPress={onCancel} />
      {onSaveAndSend ? <Button variant="secondary" size="sm" title="Add and send" disabled={empty} onPress={onSaveAndSend} /> : null}
      <Button size="sm" title={onSaveAndSend ? 'Add comment' : 'Save'} disabled={empty} onPress={onSave} />
    </View>
  </View>;
}

/** A draft comment under its lines, with Edit and Delete. Mirrors web `CommentCard`. */
function CommentCard({ comment, onEdit, onRemove }: { comment: DiffComment; onEdit(): void; onRemove(): void }) {
  const c = useTheme();
  return <View testID="diff-comment" style={[styles.card, { borderColor: withAlpha(c.information, 0.3), backgroundColor: withAlpha(c.information, c.mode === 'dark' ? 0.16 : 0.08) }]}>
    <SymbolView name={{ ios: 'text.bubble', android: 'chat_bubble_outline' }} size={14} tintColor={c.information} style={{ marginTop: 2 }} />
    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
      <AppText variant="caption" tone="muted">{`${diffCommentLineLabel(comment)} · draft, not sent`}</AppText>
      <AppText selectable>{comment.text}</AppText>
    </View>
    <IconButton label="Edit the comment" symbol={{ ios: 'pencil', android: 'edit' }} size={16} onPress={onEdit} />
    <IconButton label="Delete the comment" symbol={{ ios: 'trash', android: 'delete' }} size={16} tone="destructive" onPress={onRemove} />
  </View>;
}

/**
 * One file's diff, loaded from the session, with line comments. Mirrors web
 * `FileDiffView`: a tap on a line (a second tap for a range) opens the
 * composer under it, and drafts show under their end line. With no `onSend`,
 * the diff is read-only.
 */
export function FileDiff({ workbenchId, file, scope, revision, tooLarge, onSend }: {
  workbenchId: string; file: WorkbenchChangedFile; scope: WorkbenchDiffScope; revision: string;
  /** The stored copy has no diff because it was too large to store. */
  tooLarge: boolean;
  /** Sends every draft of the session. Absent where the diff takes no comments. */
  onSend?(): void;
}) {
  const [live, setLive] = useState(false);
  const offline = useNetwork() === 'offline';
  const state = useFileDiff(workbenchId, file.path, scope, live, revision);
  const all = useDiffComments(workbenchId);
  const comments = useMemo(() => commentsForFile(all, file.path, scope), [all, file.path, scope]);
  const [selection, setSelection] = useState<LineSelection | null>(null);
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const data = state.data;
  const patch = data?.diff?.patch ?? '';

  const slots = useMemo(() => {
    const out = new Map<string, ReactNode>();
    if (!onSend) return out;
    const bySlot = new Map<string, DiffComment[]>();
    for (const comment of comments) {
      const key = endSlotKey(comment);
      bySlot.set(key, [...bySlot.get(key) ?? [], comment]);
    }
    // Adds the open draft. Returns false when there is nothing to add.
    const saveDraft = (): boolean => {
      if (!selection || !draft.trim()) return false;
      const { anchor: _anchor, ...range } = selection;
      const code = diffCommentCode(patch, range);
      diffComments.add(workbenchId, { id: newCommentId(), path: file.path, scope, ...range, text: draft.trim(), code });
      trackEvent('session_diff_comment_added', { workbench_id: workbenchId, lines: Math.max(code.length, 1) });
      setDraft(''); setSelection(null);
      return true;
    };
    const cancelDraft = () => { setDraft(''); setSelection(null); };
    for (const [key, list] of bySlot) {
      out.set(key, <View style={{ gap: 6 }}>{list.map((comment) => editing?.id === comment.id
        ? <CommentComposer key={comment.id} label={`Edit comment · ${diffCommentLineLabel(comment)}`} value={editing.text}
          onChange={(text) => setEditing({ id: comment.id, text })} onCancel={() => setEditing(null)}
          onSave={() => { if (!editing.text.trim()) return; diffComments.update(workbenchId, comment.id, editing.text.trim()); setEditing(null); }} />
        : <CommentCard key={comment.id} comment={comment} onEdit={() => setEditing({ id: comment.id, text: comment.text })}
          onRemove={() => diffComments.remove(workbenchId, comment.id)} />)}</View>);
    }
    if (selection) {
      const key = endSlotKey(selection);
      out.set(key, <View style={{ gap: 6 }}>
        {out.get(key)}
        <CommentComposer label={`New comment · ${diffCommentLineLabel(selection)}`}
          value={draft} onChange={setDraft} onCancel={cancelDraft} onSave={saveDraft}
          onSaveAndSend={() => { if (saveDraft()) onSend(); }} />
      </View>);
    }
    return out;
  }, [comments, selection, draft, editing, onSend, workbenchId, file.path, scope, patch]);

  if (state.status === 'error' || state.status === 'unauthorized' || state.status === 'deleted') {
    return <Banner tone="destructive" message={errorMessage(state.error, 'Could not load the diff.')}
      action="Try again" onAction={() => { void state.refresh(); }} actionDisabled={offline || state.refreshing} />;
  }
  if (state.status === 'offline' && !data) return <Banner message="You are offline. Connect to load this diff." />;
  if (data?.wake) {
    return <View style={{ gap: 8 }}>
      <AppText variant="meta" tone="muted">{tooLarge ? 'This diff is not stored (too large).' : 'This diff is not stored.'}</AppText>
      <View style={{ alignSelf: 'flex-start' }}>
        <Button variant="secondary" size="sm" title="Wake the sandbox to see it" disabled={offline} onPress={() => setLive(true)} />
      </View>
    </View>;
  }
  if (!data) {
    return <View accessibilityState={{ busy: true }} style={styles.loading}><Spinner />
      <AppText variant="meta" tone="muted">{live ? 'Waking the sandbox to load the diff' : 'Loading diff'}</AppText></View>;
  }
  if (!patch.trim()) return <AppText variant="meta" tone="muted">{file.binary ? 'Binary file. No text diff.' : 'No text changes.'}</AppText>;
  const commenting: PatchComments | undefined = onSend ? {
    selection, slots,
    onLinePress: (line) => {
      const target = commentTarget(line);
      if (!target) return;
      const next = nextSelection(patch, selection, target);
      if (!next) setDraft('');
      setSelection(next);
    },
  } : undefined;
  return <View style={{ gap: 8 }}>
    {data.diff?.source === 'github'
      ? <AppText variant="caption" tone="muted">{`From GitHub${data.diff.mergeBase ? ` at ${data.diff.mergeBase.slice(0, 7)}` : ''}.`}</AppText> : null}
    {onSend ? <AppText variant="caption" tone="muted">Tap a line to comment. Tap a second line for a range.</AppText> : null}
    <PatchView patch={patch} comments={commenting} />
  </View>;
}

const styles = StyleSheet.create({
  frame: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 8, overflow: 'hidden' },
  line: { flexDirection: 'row', alignItems: 'flex-start', minHeight: LINE_HEIGHT, paddingRight: 12 },
  mono: { fontSize: 12, lineHeight: LINE_HEIGHT, ...mono(400) },
  gutter: { textAlign: 'right', paddingRight: 8 },
  sign: { width: 14, textAlign: 'center' },
  more: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  loading: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 16 },
  slot: { padding: 8, borderTopWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth },
  composer: { gap: 8, padding: 10, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth },
  composerInput: { minHeight: 72, maxHeight: 200 },
  composerActions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 6 },
  card: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, paddingVertical: 6, paddingLeft: 10, paddingRight: 4, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth },
});
