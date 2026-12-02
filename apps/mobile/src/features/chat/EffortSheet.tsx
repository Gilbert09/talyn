import type { WorkbenchEffort } from '@talyn/shared';

import { PickerSheet } from '../../components/PickerSheet';
import type { Symbol } from '../../components/UI';
import { EFFORT_CHOICES } from '../../lib/models';

export const EFFORT_SYMBOL: Symbol = { ios: 'speedometer', android: 'speed' };

/** The reasoning effort choice, like web's `EffortPicker`. */
export function EffortSheet({ visible, value, onClose, onChange }: {
  visible: boolean; value: WorkbenchEffort; onClose(): void; onChange(effort: WorkbenchEffort): void;
}) {
  return <PickerSheet visible={visible} title="Reasoning effort" onClose={onClose}
    sections={[{ key: 'efforts', items: EFFORT_CHOICES.map((choice) => ({ key: choice.value, label: choice.label, detail: choice.detail,
      selected: choice.value === value, onPress: () => onChange(choice.value) })) }]} />;
}
