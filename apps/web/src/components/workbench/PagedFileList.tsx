import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '../ui/button';

const PAGE_SIZE = 100;

/** Keeps the number of mounted file rows bounded. */
export function PagedFileList<T>({ items, label, selectedIndex = -1, revealKey, children }: {
  items: readonly T[];
  label: string;
  selectedIndex?: number;
  /** A new request can reveal the same selected row again. */
  revealKey?: object | null;
  children: (item: T, index: number) => ReactNode;
}) {
  const [page, setPage] = useState(0);
  const startRef = useRef<HTMLDivElement>(null);
  const lastPage = Math.max(0, Math.ceil(items.length / PAGE_SIZE) - 1);
  const current = Math.min(page, lastPage);
  const start = current * PAGE_SIZE;
  useEffect(() => { setPage((value) => Math.min(value, lastPage)); }, [lastPage]);
  useEffect(() => {
    if (selectedIndex >= 0) setPage(Math.floor(selectedIndex / PAGE_SIZE));
  }, [selectedIndex, revealKey]);

  const changePage = (next: number) => {
    startRef.current?.scrollIntoView?.({ block: 'nearest' });
    setPage(next);
  };

  return (
    <>
      <div ref={startRef} />
      {items.length > PAGE_SIZE && (
        <nav aria-label={`${label} pages`} className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b bg-background px-3 py-1 text-xs">
          <Button variant="ghost" size="sm" disabled={current === 0} onClick={() => changePage(current - 1)} aria-label="Previous page">
            Previous
          </Button>
          <span className="text-muted-foreground" aria-live="polite">{start + 1}–{Math.min(start + PAGE_SIZE, items.length)} of {items.length}</span>
          <Button variant="ghost" size="sm" disabled={current === lastPage} onClick={() => changePage(current + 1)} aria-label="Next page">
            Next
          </Button>
        </nav>
      )}
      <ul>{items.slice(start, start + PAGE_SIZE).map((item, index) => children(item, start + index))}</ul>
    </>
  );
}
