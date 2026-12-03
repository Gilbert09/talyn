import { SymbolView } from 'expo-symbols';
import { ActivityIndicator, Text, View } from 'react-native';

import { prNumberTone, prReview, stateLine, stateTone, type PrIcon, type PrPillVariant, type SessionState } from '../lib/status';
import type { PRReviewDecision, PRState } from '@talyn/client/native';
import { mono, sans, type, useTheme } from '../theme/tokens';
import { Dot, Pill, PrNumber, toneColor, type Symbol, type Tone } from './UI';

export const PR_ICON: Record<Exclude<PrIcon, 'spinner'>, Symbol> = {
  check: { ios: 'checkmark.circle', android: 'check_circle' },
  warning: { ios: 'exclamationmark.triangle', android: 'warning' },
  failed: { ios: 'xmark.circle', android: 'cancel' },
  merged: { ios: 'arrow.triangle.merge', android: 'merge' },
  closed: { ios: 'xmark.circle', android: 'cancel' },
  review: { ios: 'eye', android: 'visibility' },
  unknown: { ios: 'questionmark.circle', android: 'help' },
  protected: { ios: 'lock.shield', android: 'shield' },
  clock: { ios: 'clock', android: 'schedule' },
  behind: { ios: 'arrow.down.to.line', android: 'arrow_downward' },
  person: { ios: 'person', android: 'person' },
  // A numbered list reads as "waiting in line", where a clock read as "slow".
  queue: { ios: 'list.number', android: 'format_list_numbered' },
};
const PR_OPEN: Symbol = { ios: 'arrow.triangle.pull', android: 'fork_right' };
const PR_DRAFT: Symbol = { ios: 'pencil.circle', android: 'draft' };
const TIMER: Symbol = { ios: 'timer', android: 'timer' };

const SIZE = 15;

/**
 * The session row's leading mark. Every state has its own shape and colour,
 * mirroring web `SessionStateIcon`, so states read without colour vision.
 */
export function SessionStateIcon({ state }: { state: SessionState }) {
  const c = useTheme();
  const icon = (name: Symbol, color: string) =>
    <SymbolView accessibilityLabel={state.label} name={name} size={SIZE} tintColor={color} />;
  switch (state.kind) {
    case 'failed': return icon({ ios: 'exclamationmark.circle', android: 'error' }, c.destructive);
    case 'starting': return <ActivityIndicator accessibilityLabel={state.label} size={SIZE - 2} color={c.information} />;
    case 'working': return <ActivityIndicator accessibilityLabel={state.label} size={SIZE - 2} color={c.warning} />;
    case 'needs_reply': return <View accessibilityLabel={state.label}><Dot color={c.information} size={10} /></View>;
    case 'background_job': return icon(TIMER, c.success);
    case 'pr_opened': case 'pr_waiting': return icon(PR_OPEN, c.success);
    case 'pr_attention': return icon({ ios: 'exclamationmark.triangle', android: 'warning' }, c.warning);
    case 'checks_failing': return icon(PR_ICON.failed, c.destructive);
    case 'ready_to_merge': return icon(PR_ICON.check, c.success);
    case 'draft': return icon(PR_DRAFT, c.muted);
    case 'merged': return icon(PR_ICON.merged, c.merged);
    case 'closed': return icon({ ios: 'xmark.circle', android: 'cancel' }, c.destructive);
    case 'unshipped': return <View accessibilityLabel={state.label}><Dot color={c.muted} size={10} dashed /></View>;
    case 'waiting_ci': return icon(PR_ICON.clock, c.information);
    case 'wakeup': return icon(TIMER, c.muted);
    default: return <View accessibilityLabel={state.label}><Dot color={c.muted} size={9} /></View>;
  }
}

/**
 * The line under a row's title: the state in words, in the state's colour,
 * then the PR number and, when given, where the work is. A state that asks
 * for a look is a little bolder.
 */
export function StatusLine({ state, pr, place }: { state: SessionState; pr?: number | null; place?: string | null }) {
  const c = useTheme();
  const tone = stateTone(state.kind);
  return <Text numberOfLines={1} style={[type.meta, { color: c.muted }]}>
    <Text style={[sans(tone === 'muted' ? 400 : 500), { color: toneColor(c, tone as Tone) }]}>{stateLine(state)}</Text>
    {pr ? <>{' · '}<Text style={[mono(400), { fontSize: 12 }]}>#{pr}</Text></> : null}
    {place ? ` · ${place}` : null}
  </Text>;
}

/** One compact PR status pill, from `prStatus` / `prRowStatus`. */
export function PrStatusPill({ variant }: { variant: PrPillVariant }) {
  return <Pill label={variant.label} tone={variant.tone as Tone} spin={variant.icon === 'spinner'}
    icon={variant.icon === 'spinner' ? undefined : PR_ICON[variant.icon]} accessibilityLabel={`Status: ${variant.label}`} />;
}

/** The review verdict pill. Renders nothing when there is nothing to act on, like web `PRReviewPill minimal`. */
export function PrReviewPill({ decision, state }: { decision: PRReviewDecision | undefined; state?: PRState }) {
  const variant = prReview(decision, state);
  if (!variant) return null;
  return <Pill label={variant.label} tone={variant.tone as Tone} icon={PR_ICON[variant.icon as Exclude<PrIcon, 'spinner'>]}
    accessibilityLabel={`Review: ${variant.label}`} />;
}

/** Open, Draft, Merged or Closed, with GitHub's colours: what a person checks first on a PR page. */
export function prStateLabel(state: PRState | string, draft?: boolean): string {
  if (state === 'merged') return 'Merged';
  if (state === 'closed') return 'Closed';
  return draft ? 'Draft' : 'Open';
}
export function PrStateBadge({ state, draft }: { state: PRState | string; draft?: boolean }) {
  const label = prStateLabel(state, draft);
  const icon = state === 'merged' ? PR_ICON.merged : state === 'closed' ? PR_ICON.closed : draft ? PR_DRAFT : PR_OPEN;
  return <Pill label={label} tone={prNumberTone(state, draft) as Tone} icon={icon} accessibilityLabel={`State: ${label}`} />;
}

/** A mono `#123` tinted by PR state, like web `PrPill`. */
export function PrPill({ number, state, draft }: { number: number; state: PRState | string; draft?: boolean }) {
  return <PrNumber number={number} tone={prNumberTone(state, draft) as Tone} />;
}
