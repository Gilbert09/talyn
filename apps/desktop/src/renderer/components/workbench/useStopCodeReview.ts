import { useState } from 'react';
import { api, type PRRow } from '../../lib/api';
import { toast } from '../../stores/toast';
import { captureAnalyticsException } from '../../lib/analytics';
import { usePullRequestStore } from '../../stores/pullRequests';

/**
 * Stops the code review of the pull request, as the Stop button of the
 * findings tab does. Stopping a fix stops its task, not the review cycle: the
 * findings stay true, so the review goes back to `ready`.
 */
export function useStopCodeReview(pr: Pick<PRRow, 'id' | 'codeReview'> | null): {
  busy: boolean;
  fixing: boolean;
  stop: () => Promise<void>;
} {
  const [busy, setBusy] = useState(false);
  const review = pr?.codeReview ?? null;
  const fixing = review?.phase === 'fixing' && Boolean(review.fixTaskId);
  const stop = async () => {
    if (!pr || busy) return;
    setBusy(true);
    try {
      if (fixing && review?.fixTaskId) {
        await api.tasks.stop(review.fixTaskId);
        const { review: next } = await api.pullRequests.codeReview(pr.id);
        if (next) usePullRequestStore.getState().patchRow(pr.id, { codeReview: next });
      } else {
        const next = await api.pullRequests.cancelCodeReview(pr.id);
        usePullRequestStore.getState().patchRow(pr.id, { codeReview: next });
      }
    } catch (err) {
      captureAnalyticsException(err, { flow: 'code_review_stop' });
      toast.error(
        fixing ? 'Could not stop the fix' : 'Could not stop the code review',
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      setBusy(false);
    }
  };
  return { busy, fixing, stop };
}
