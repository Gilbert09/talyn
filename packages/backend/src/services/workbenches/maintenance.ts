import { sweepAntigravityLogins, detachAntigravityLogins } from '../selfHosted/antigravityLogin.js';
import { runWithoutScope } from '../../db/client.js';
import { debugBus } from '../debugBus.js';
import { backfillMergeArchives, MERGE_BACKFILL_POLLER } from './mergeBackfill.js';
import { reapWorkbenchSandboxes, REAPER_POLLER } from './reaper.js';
import { backfillUsageInsights, USAGE_INSIGHTS_BACKFILL } from '../insights/backfill.js';
import { WARM_POOL, WARM_POOL_POLLER, warmPoolTick } from './warmPool.js';
import { backfillTranscriptSearch, TRANSCRIPT_SEARCH_BACKFILL } from './transcriptSearch.js';

const timers: NodeJS.Timeout[] = [];
export function initWorkbenchMaintenance(): void {
  if (timers.length) return;
  for (const [name, interval, description, run] of [
    ['antigravity_login_cleanup', 60_000, 'Deletes expired Antigravity sign-in sandboxes.', sweepAntigravityLogins],
    [MERGE_BACKFILL_POLLER, 10 * 60_000, 'Removes stale PR links and archives sessions after a merge.', backfillMergeArchives],
    [REAPER_POLLER, 5 * 60_000, 'Deletes unused session sandboxes after the grace period.', reapWorkbenchSandboxes],
    [USAGE_INSIGHTS_BACKFILL, 60_000, 'Fills the Insights usage tables from chats active in the last 30 days, then writes them again with the current model attribution. 40 chats a minute, 01:00 to 06:00 UTC only, once each.', () => backfillUsageInsights()],
    [TRANSCRIPT_SEARCH_BACKFILL, 60_000, 'Copies the text of chats from before transcript search into its table. 40 chats a minute, 01:00 to 06:00 UTC only, once.', () => backfillTranscriptSearch()],
    [WARM_POOL_POLLER, WARM_POOL.sweepMs, 'Keeps each repository\'s warm pool of session boxes filled, awake and current.', warmPoolTick],
  ] as const) {
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      const started = Date.now();
      let error: unknown;
      try { await runWithoutScope(() => run()); } catch (err) { error = err; }
      finally {
        running = false;
        debugBus.pollerTick(name, { durationMs: Date.now() - started, ok: !error, error });
      }
    };
    debugBus.registerPoller(name, interval, description);
    const timer = setInterval(() => void tick(), interval);
    timer.unref();
    timers.push(timer);
    void tick();
  }
}

export function stopWorkbenchMaintenance(): void {
  detachAntigravityLogins();
  for (const timer of timers) clearInterval(timer);
  timers.length = 0;
}
