import type { WorkbenchEffort } from '@talyn/shared';

import { PickerSheet } from '../../components/PickerSheet';
import type { Symbol } from '../../components/UI';
import { effortChoicesFor, effectiveEffort } from '../../lib/models';

export const EFFORT_SYMBOL: Symbol = { ios: 'speedometer', android: 'speed' };

/**
 * The reasoning effort choice, like web's `EffortPicker`. It lists only the efforts that `model` accepts,
 * and marks the effort a turn on it runs at.
 */
export function EffortSheet({ visible, model, agent, value, onClose, onChange }: {
  visible: boolean; model: string | null | undefined; agent: string | null | undefined; value: WorkbenchEffort;
  onClose(): void; onChange(effort: WorkbenchEffort): void;
}) {
  const shown = effectiveEffort(model, agent, value);
  return <PickerSheet visible={visible} title="Reasoning effort" onClose={onClose}
    sections={[{ key: 'efforts', items: effortChoicesFor(model, agent).map((choice) => ({ key: choice.value, label: choice.label,
      detail: choice.detail, selected: choice.value === shown, onPress: () => onChange(choice.value) })) }]} />;
}
