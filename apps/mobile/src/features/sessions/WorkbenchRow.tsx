import type { Workbench } from '@talyn/shared';
import { View } from 'react-native';

import { PrPill, SessionStateIcon } from '../../components/Status';
import { AppText, Row } from '../../components/UI';
import { usePlanState } from '../nav/data';
import { workbenchState } from '../../lib/status';
import { relativeTimeLabel, shortTime } from '../../lib/time';
import { sessionRoute, threadRoute } from '../../navigation/routes';
import { workbenchKind, workbenchTitle } from '../../workflow/model';

/**
 * One session or thread: state mark, title, PR number, and when it last changed.
 * `details` adds the repository and state label under the title.
 * `onPress` replaces the link, for a row that must close a sheet first.
 */
export function WorkbenchRow({ item, now, divider = true, details = false, onPress, onLongPress }: {
  item: Workbench; now: number; divider?: boolean; details?: boolean; onPress?(item: Workbench): void; onLongPress?(item: Workbench): void;
}) {
  const state = usePlanState(item.id, workbenchState(item));
  const title = workbenchTitle(item);
  const updated = relativeTimeLabel(item.updatedAt, now);
  const subtitle = details ? [item.repoFullName, state.label].filter(Boolean).join(' · ') : undefined;
  return <Row href={onPress ? undefined : workbenchKind(item) === 'thread' ? threadRoute(item.id) : sessionRoute(item.id)}
    onPress={onPress ? () => onPress(item) : undefined} title={title} subtitle={subtitle} divider={divider}
    onLongPress={onLongPress ? () => onLongPress(item) : undefined} longPressLabel={`Actions for ${title}`}
    accessibilityLabel={[`${title}.`, details && item.repoFullName ? `${item.repoFullName}.` : '', `${state.label}.`,
      item.pr ? `Pull request ${item.pr.number}.` : '', updated ? `Updated ${updated}.` : '']
      .filter(Boolean).join(' ')}
    leading={<SessionStateIcon state={state} />}
    trailing={<View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
      {item.pr ? <PrPill number={item.pr.number} state={item.pr.state} /> : null}
      <AppText variant="meta" tone="muted">{shortTime(item.updatedAt, now)}</AppText>
    </View>} />;
}
