import type { Workbench } from '@talyn/shared';

import { SessionStateIcon, StatusLine } from '../../components/Status';
import { AppText, Row } from '../../components/UI';
import { usePlanState } from '../nav/data';
import { workbenchState } from '../../lib/status';
import { relativeTimeLabel, shortTime } from '../../lib/time';
import { sessionRoute, threadRoute } from '../../navigation/routes';
import { sans } from '../../theme/tokens';
import { workbenchKind, workbenchTitle } from '../../workflow/model';

/**
 * One session or thread: state mark, title on one line, and when it last changed.
 * The line under the title says the state in words and colour, then the PR number.
 */
export function WorkbenchRow({ item, now, divider = true, onLongPress }: { item: Workbench; now: number; divider?: boolean; onLongPress?(item: Workbench): void }) {
  const state = usePlanState(item.id, workbenchState(item));
  const title = workbenchTitle(item);
  const updated = relativeTimeLabel(item.updatedAt, now);
  return <Row href={workbenchKind(item) === 'thread' ? threadRoute(item.id) : sessionRoute(item.id)} title={title} titleLines={1}
    titleStyle={sans(500)} dense divider={divider}
    onLongPress={onLongPress ? () => onLongPress(item) : undefined} longPressLabel={`Actions for ${title}`}
    accessibilityLabel={[`${title}.`, `${state.label}.`, item.pr ? `Pull request ${item.pr.number}.` : '', updated ? `Updated ${updated}.` : '']
      .filter(Boolean).join(' ')}
    leading={<SessionStateIcon state={state} />}
    subtitle={<StatusLine state={state} pr={item.pr?.number} />}
    trailing={<AppText variant="meta" tone="muted" style={{ fontVariant: ['tabular-nums'] }}>{shortTime(item.updatedAt, now)}</AppText>} />;
}
