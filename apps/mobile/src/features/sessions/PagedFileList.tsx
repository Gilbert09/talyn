import { useEffect, type ReactNode } from 'react';
import { View } from 'react-native';

import { AppText, Button } from '../../components/UI';

export const FILE_PAGE_SIZE = 100;

/** Keeps the number of mounted file rows bounded. */
export function PagedFileList<T>({ items, label, page, onPageChange, children }: {
  items: readonly T[];
  label: string;
  page: number;
  onPageChange: (page: number) => void;
  children: (item: T, index: number) => ReactNode;
}) {
  const lastPage = Math.max(0, Math.ceil(items.length / FILE_PAGE_SIZE) - 1);
  const current = Math.min(page, lastPage);
  const start = current * FILE_PAGE_SIZE;
  useEffect(() => {
    if (page > lastPage) onPageChange(lastPage);
  }, [page, lastPage, onPageChange]);

  return <View>
    {items.length > FILE_PAGE_SIZE ? <View accessibilityLabel={`${label} pages`} style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
      <Button variant="quiet" size="sm" title="Previous" accessibilityLabel="Previous page" disabled={current === 0} onPress={() => onPageChange(current - 1)} />
      <AppText variant="caption" tone="muted" style={{ flexShrink: 1, textAlign: 'center' }} accessibilityLiveRegion="polite">{`${start + 1}–${Math.min(start + FILE_PAGE_SIZE, items.length)} of ${items.length}`}</AppText>
      <Button variant="quiet" size="sm" title="Next" accessibilityLabel="Next page" disabled={current === lastPage} onPress={() => onPageChange(current + 1)} />
    </View> : null}
    <View accessibilityRole="list">{items.slice(start, start + FILE_PAGE_SIZE).map((item, index) => children(item, start + index))}</View>
  </View>;
}
