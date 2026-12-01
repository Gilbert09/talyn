import type { ReactNode } from 'react';
import { ArrowUpDown, FilterX, Sparkles } from 'lucide-react';
import { parsePullRequestUrl } from '@talyn/shared';
import { cn } from '../../../lib/utils';

export type SortDir = 'asc' | 'desc';

/**
 * The look every control in the PR filter row shares: borderless until hovered,
 * so a row of eight controls reads as one bar and not as eight boxes.
 */
export const filterControlClass =
  'inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground';

/** A native select in the same quiet style as {@link filterControlClass}. */
export const filterSelectClass =
  'h-7 max-w-[200px] truncate rounded-md border border-transparent bg-transparent py-0 pl-2 pr-7 text-xs leading-7 text-muted-foreground transition-colors hover:border-border hover:text-foreground focus:border-border focus:outline-none';

type ChipTone = 'amber' | 'violet' | 'emerald' | 'sky';

const CHIP_TONE: Record<ChipTone, string> = {
  amber: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
  violet: 'bg-violet-500/15 text-violet-700 dark:text-violet-400',
  emerald: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400',
  sky: 'bg-sky-500/15 text-sky-700 dark:text-sky-400',
};

/** A quick on/off filter with its count. Tinted only while it is on. */
export function ToggleChip({
  active,
  onToggle,
  tone,
  count,
  title,
  dataAttr,
  children,
}: {
  active: boolean;
  onToggle: () => void;
  tone: ChipTone;
  count?: number;
  title: string;
  dataAttr?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      data-attr={dataAttr}
      aria-pressed={active}
      onClick={onToggle}
      title={title}
      className={cn(
        'inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs transition-colors',
        active ? CHIP_TONE[tone] : 'text-muted-foreground hover:bg-accent hover:text-foreground'
      )}
    >
      {children}
      {count !== undefined && count > 0 && (
        <span className={cn('tabular-nums', !active && 'opacity-60')}>{count}</span>
      )}
    </button>
  );
}

/**
 * Reset every filter on the page at once — the repo dropdown, the toggles, the
 * saved-filter chips, and the search box. Hidden while no filter other than the
 * search is on: the search box has its own clear button, and a button that
 * shows on each keystroke moves the toolbar.
 */
export function ClearFiltersButton({ active, onClear }: { active: boolean; onClear: () => void }) {
  if (!active) return null;
  return (
    <button
      type="button"
      onClick={onClear}
      className={filterControlClass}
      title="Clear every filter on this page, including the search box"
    >
      <FilterX className="h-3 w-3" />
      Clear
    </button>
  );
}

/** Repo dropdown — native select keeps the bar compact + keyboard-friendly. */
export function RepoFilter({
  value,
  onChange,
  repos,
}: {
  value: string;
  onChange: (v: string) => void;
  repos: Array<{ id: string; name: string }>;
}) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={cn(filterSelectClass, value !== 'all' && 'text-foreground')}
      title="Show one repository"
    >
      <option value="all">All repos</option>
      {repos.map((r) => (
        <option key={r.id} value={r.id}>
          {r.name}
        </option>
      ))}
    </select>
  );
}

/** Created-at sort toggle (newest/oldest first). */
export function SortToggle({ sortDir, onToggle }: { sortDir: SortDir; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className={filterControlClass}
      title={`Sorted by created date — ${
        sortDir === 'desc' ? 'newest first' : 'oldest first'
      }. Click to flip.`}
    >
      <ArrowUpDown className="h-3 w-3" />
      {sortDir === 'desc' ? 'Newest' : 'Oldest'}
    </button>
  );
}

/**
 * How the Reviews page is ordered.
 *
 * A superset of {@link SortDir}'s two states rather than a replacement for it:
 * `SortToggle` is also driven by My PRs, where `sortDir` additionally feeds
 * `buildStackedRows`, and that page is not being reordered. Two controls, one
 * shared comparator for the date modes.
 */
export type ReviewSortMode = 'newest' | 'oldest' | 'priority';

/** The cycle order of {@link ReviewSortToggle}. */
const REVIEW_SORT_CYCLE: ReviewSortMode[] = ['newest', 'oldest', 'priority'];

const REVIEW_SORT_LABEL: Record<ReviewSortMode, string> = {
  newest: 'Newest',
  oldest: 'Oldest',
  priority: 'Priority',
};

/**
 * The Reviews page's sort control — newest / oldest / priority.
 *
 * Cycles rather than showing three segments. The filter bar is a row of compact
 * `h-7` controls and a segmented control unbalances it; cycling also keeps the
 * muscle memory of the two-state toggle this replaces, with the label always
 * naming the mode that is active.
 *
 * `offerPriority` is the feature gate. When it is false the control has exactly
 * two states and behaves identically to `SortToggle` — a user outside the
 * audience sees no trace of the third.
 */
export function ReviewSortToggle({
  mode,
  onChange,
  offerPriority,
  modelInstalled = false,
  eventsUntilPersonalized,
  nEvents,
}: {
  mode: ReviewSortMode;
  onChange: (next: ReviewSortMode) => void;
  offerPriority: boolean;
  /** Whether a personalized model is serving. Changes the tooltip only. */
  modelInstalled?: boolean;
  /** How many more reviews before a personal model is attempted. */
  eventsUntilPersonalized?: number;
  /** Reviews behind the current model, for the same sentence. */
  nEvents?: number;
}) {
  const cycle = offerPriority
    ? REVIEW_SORT_CYCLE
    : REVIEW_SORT_CYCLE.filter((m) => m !== 'priority');
  // A stored 'priority' can outlive the flag being taken away, so fall back
  // rather than rendering a mode the cycle no longer contains.
  const current = cycle.includes(mode) ? mode : 'newest';
  const next = cycle[(cycle.indexOf(current) + 1) % cycle.length];

  const title =
    current === 'priority'
      ? modelInstalled
        ? `Sorted by what you're most likely to review next — learned from your own review history${
            nEvents ? ` (${nEvents} reviews)` : ''
          }, plus each PR's current state. Click for ${REVIEW_SORT_LABEL[next].toLowerCase()} first.`
        : // Says WHY it is not personalized, and what would change that. A
          // feature that quietly does less than its name promises is worse than
          // one that explains itself.
          `Sorted by each PR's current state, its size, and how long it has waited.${
            eventsUntilPersonalized
              ? ` Personalized ordering turns on after about ${eventsUntilPersonalized} more reviews.`
              : ''
          } Click for ${REVIEW_SORT_LABEL[next].toLowerCase()} first.`
      : `Sorted by created date — ${
          current === 'newest' ? 'newest first' : 'oldest first'
        }. Click for ${REVIEW_SORT_LABEL[next].toLowerCase()}.`;

  return (
    <button
      type="button"
      data-attr="pr-review-sort-toggle"
      onClick={() => onChange(next)}
      className={cn(
        'inline-flex h-7 items-center gap-1.5 border px-2.5 text-xs transition-all',
        current === 'priority'
          ? 'rounded-full border-violet-400/50 bg-gradient-to-r from-violet-500/15 via-fuchsia-500/10 to-sky-500/15 ' +
            'font-medium text-violet-700 shadow-[0_0_14px_-3px_rgba(139,92,246,0.55)] ' +
            'hover:shadow-[0_0_18px_-3px_rgba(139,92,246,0.7)] ' +
            'dark:border-violet-400/40 dark:text-violet-200 ' +
            'dark:shadow-[0_0_14px_-4px_rgba(167,139,250,0.5)]'
          : 'rounded-md border-transparent text-muted-foreground hover:bg-accent hover:text-foreground',
      )}
      title={title}
    >
      {current === 'priority' ? (
        <Sparkles className="h-3.5 w-3.5 text-violet-500 dark:text-violet-300" />
      ) : (
        <ArrowUpDown className="h-3 w-3" />
      )}
      <span
        className={cn(
          current === 'priority' &&
            'bg-gradient-to-r from-violet-600 via-fuchsia-600 to-sky-600 bg-clip-text text-transparent ' +
              'dark:from-violet-300 dark:via-fuchsia-300 dark:to-sky-300',
        )}
      >
        {REVIEW_SORT_LABEL[current]}
      </span>
    </button>
  );
}

/**
 * Whether two PRs are ordered by {@link compareByCreated} under this mode.
 * `priority` has its own comparator and never reaches here.
 */
export function sortDirForMode(mode: ReviewSortMode): SortDir {
  return mode === 'oldest' ? 'asc' : 'desc';
}

/**
 * Whether a PR matches a (lowercased, trimmed) search query by its title,
 * `owner/repo`, `owner/repo#number` ref, or bare PR number. A leading `#` on
 * the query is ignored so both `#123` and `123` match the number. A GitHub PR
 * URL matches only that PR.
 */
export function prMatchesText(
  r: { owner: string; repo: string; number: number; summary: { title?: string } },
  q: string
): boolean {
  const title = r.summary.title?.toLowerCase() ?? '';
  const repo = `${r.owner}/${r.repo}`.toLowerCase();
  const url = parsePullRequestUrl(q);
  if (url) return url.number === r.number && `${url.owner}/${url.repo}`.toLowerCase() === repo;
  const ref = `${repo}#${r.number}`;
  const num = String(r.number);
  return (
    title.includes(q) ||
    ref.includes(q) ||
    num.includes(q.replace(/^#/, ''))
  );
}

/** Order two PRs by when they were opened on GitHub (DB createdAt fallback). */
export function compareByCreated(
  a: { summary: { createdAt?: string }; createdAt: string },
  b: { summary: { createdAt?: string }; createdAt: string },
  sortDir: SortDir
): number {
  const ta = new Date(a.summary.createdAt || a.createdAt).getTime();
  const tb = new Date(b.summary.createdAt || b.createdAt).getTime();
  return sortDir === 'desc' ? tb - ta : ta - tb;
}
