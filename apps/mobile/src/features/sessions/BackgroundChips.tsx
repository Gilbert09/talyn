import type { WorkbenchBackground } from '@talyn/shared';
import { SymbolView } from 'expo-symbols';
import { Pressable, StyleSheet, View } from 'react-native';

import { AppText } from '../../components/UI';
import { useNow } from '../../lib/time';
import { useTheme } from '../../theme/tokens';
import { StatusDot } from '../chat/Pulse';
import { chatBackground, formatRunTime, wakeupWhen } from './background';

const MAX_JOB_CHIPS = 3;

/**
 * Running background jobs of the session and scheduled wake-ups of this chat,
 * above the composer. A tap opens the Background sheet. Mirrors web `BackgroundChips`.
 */
export function BackgroundChips({ background, chatId, onOpen }: {
  background: WorkbenchBackground | null | undefined; chatId: string | undefined; onOpen(): void;
}) {
  const c = useTheme();
  const now = useNow();
  const { jobs, wakeups } = chatBackground(background, chatId);
  if (!jobs.length && !wakeups.length) return null;
  const hidden = jobs.length - MAX_JOB_CHIPS;
  const chip = [styles.chip, { borderColor: c.border, backgroundColor: c.surface }];
  return <View style={styles.row} testID="background-chips">
    {jobs.slice(0, MAX_JOB_CHIPS).map((job) => {
      const time = formatRunTime(job.startedAt, null, now);
      return <Pressable key={job.id} accessibilityRole="button" testID="job-chip" hitSlop={4} onPress={onOpen} style={chip}
        accessibilityLabel={`Background job ${job.name}: running for ${time}. Open background jobs`}>
        <StatusDot state="running" />
        <AppText variant="caption" numberOfLines={1} style={styles.text}>{job.name}</AppText>
        <AppText variant="caption" tone="muted">{time}</AppText>
      </Pressable>;
    })}
    {hidden > 0 ? <Pressable accessibilityRole="button" testID="job-chip-more" hitSlop={4} onPress={onOpen} style={chip}
      accessibilityLabel={`${hidden} more background ${hidden === 1 ? 'job' : 'jobs'}. Open background jobs`}>
      <AppText variant="caption" tone="muted">+{hidden} more</AppText>
    </Pressable> : null}
    {wakeups.map((wakeup) => {
      const when = wakeupWhen(wakeup, now)[0];
      return <Pressable key={wakeup.id} accessibilityRole="button" testID="wakeup-chip" hitSlop={4} onPress={onOpen} style={chip}
        accessibilityLabel={`${when}: ${wakeup.reason}. Open background jobs`}>
        <SymbolView name={{ ios: 'clock', android: 'schedule' }} size={12} tintColor={c.muted} />
        <AppText variant="caption" tone="muted" numberOfLines={1} style={styles.text}>{`${when}: ${wakeup.reason}`}</AppText>
      </Pressable>;
    })}
  </View>;
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 6 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, maxWidth: '100%', paddingHorizontal: 10, paddingVertical: 4,
    borderRadius: 999, borderWidth: StyleSheet.hairlineWidth },
  text: { flexShrink: 1 },
});
