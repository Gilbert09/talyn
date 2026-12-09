import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, RotateCcw } from 'lucide-react';
import type {
  InboundDelivery,
  InboundDeliveryOutcome,
  InboundDeliverySummary,
  InboundReplayFailedResult,
} from '@talyn/shared';
import { api } from '../../../lib/api';
import { captureAnalyticsException } from '../../../lib/analytics';
import { toast } from '../../../stores/toast';
import { Badge } from '../../ui/badge';
import { Button } from '../../ui/button';

const PAGE = 25;

const OUTCOME_LABELS: Record<InboundDeliveryOutcome | 'waiting', string> = {
  handled: 'Handled',
  ignored: 'No rule matched',
  failed: 'Failed',
  waiting: 'Waiting',
};

function outcomeVariant(outcome: InboundDeliveryOutcome | null): 'success' | 'error' | 'secondary' {
  if (outcome === 'handled') return 'success';
  if (outcome === 'failed') return 'error';
  return 'secondary';
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function relative(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const secs = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (secs < 60) return 'just now';
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/**
 * Where a deliveries list reads from: a webhook rule's URL, or the PostHog
 * Inbox webhook of a workspace. `key` changes when the list must reload.
 */
export interface DeliverySource {
  key: string;
  list(opts: { limit: number; cursor: string | null }): Promise<InboundDeliverySummary[]>;
  get(deliveryId: string): Promise<InboundDelivery>;
  replay(deliveryId: string): Promise<unknown>;
  /** Replay each failed request whose newest try failed, at most 100. */
  replayFailed(): Promise<InboundReplayFailedResult>;
  /** What the list says before the first request. */
  empty?: string;
}

/** The requests of one webhook rule. */
export function ruleDeliverySource(ruleId: string): DeliverySource {
  return {
    key: `rule:${ruleId}`,
    list: (opts) => api.workflows.deliveries(ruleId, opts),
    get: (deliveryId) => api.workflows.delivery(ruleId, deliveryId),
    replay: (deliveryId) => api.workflows.replayDelivery(ruleId, deliveryId),
    replayFailed: () => api.workflows.replayFailedDeliveries(ruleId),
  };
}

/** The requests PostHog sent to the workspace's PostHog Inbox webhook URL. */
export function posthogInboxDeliverySource(workspaceId: string): DeliverySource {
  return {
    key: `posthog_inbox:${workspaceId}`,
    list: (opts) => api.workflows.posthogInboxDeliveries(workspaceId, opts),
    get: (deliveryId) => api.workflows.posthogInboxDelivery(workspaceId, deliveryId),
    replay: (deliveryId) => api.workflows.replayPostHogInboxDelivery(workspaceId, deliveryId),
    replayFailed: () => api.workflows.replayFailedPostHogInboxDeliveries(workspaceId),
    empty: 'No requests yet. PostHog sends one when an Inbox report becomes ready.',
  };
}

/**
 * Whether a loaded request still failed on its newest try: a request and its
 * replays form one chain, and a chain counts when its newest row failed.
 */
export function hasUnreplayedFailure(rows: InboundDeliverySummary[]): boolean {
  const newest = new Map<string, InboundDeliverySummary>();
  for (const row of rows) {
    const root = row.replayOf ?? row.id;
    const seen = newest.get(root);
    if (!seen || row.receivedAt > seen.receivedAt) newest.set(root, row);
  }
  return [...newest.values()].some((row) => row.outcome === 'failed');
}

function ReplayFailedBar({ source, onReplayed }: { source: DeliverySource; onReplayed: () => void }) {
  const [busy, setBusy] = useState(false);
  const replayFailed = async () => {
    setBusy(true);
    try {
      const { replayed, more } = await source.replayFailed();
      if (replayed.length === 0) {
        toast.info('No failed requests to replay');
      } else {
        const count = `${replayed.length} failed ${replayed.length === 1 ? 'request' : 'requests'}`;
        toast.success(`Replaying ${count}`, more ? 'More failed requests wait. Press Replay failed again.' : undefined);
      }
      onReplayed();
    } catch (err) {
      captureAnalyticsException(err, { flow: 'webhook_replay_failed' });
      toast.error('Could not replay the failed requests', err instanceof Error ? err.message : undefined);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex items-center justify-end px-4 py-2">
      <Button variant="outline" size="sm" className="h-7 px-2 text-xs" disabled={busy} onClick={() => void replayFailed()}>
        {busy ? 'Replaying...' : 'Replay failed'}
      </Button>
    </div>
  );
}

/** One source's stored requests, paged by `receivedAt`, newest first. */
export function useWebhookDeliveries(ruleIdOrSource: string | DeliverySource) {
  const source = typeof ruleIdOrSource === 'string' ? ruleDeliverySource(ruleIdOrSource) : ruleIdOrSource;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const sourceKey = source.key;
  const [deliveries, setDeliveries] = useState<InboundDeliverySummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);

  const fetchPage = useCallback(
    (cursor: string | null) => {
      setLoading(true);
      sourceRef.current
        .list({ limit: PAGE, cursor })
        .then((rows) => {
          setDeliveries((prev) => (cursor ? [...prev, ...rows] : rows));
          setHasMore(rows.length === PAGE);
          setError(null);
        })
        .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Could not load the requests'))
        .finally(() => setLoading(false));
    },
    [sourceKey]
  );

  useEffect(() => {
    setDeliveries([]);
    setHasMore(false);
    fetchPage(null);
  }, [fetchPage]);

  const loadMore = useCallback(() => {
    const last = deliveries[deliveries.length - 1];
    if (last) fetchPage(last.receivedAt);
  }, [deliveries, fetchPage]);

  const reload = useCallback(() => fetchPage(null), [fetchPage]);

  return { deliveries, loading, error, hasMore, loadMore, reload };
}

function DeliveryDetail({ source, deliveryId }: { source: DeliverySource; deliveryId: string }) {
  const [detail, setDetail] = useState<InboundDelivery | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    source
      .get(deliveryId)
      .then((next) => { if (active) setDetail(next); })
      .catch((err: unknown) => { if (active) setError(err instanceof Error ? err.message : 'Could not load this request'); });
    return () => { active = false; };
    // The source object is new on each render; its key names it.
  }, [source.key, deliveryId]);

  if (error) return <p className="text-xs text-red-500">{error}</p>;
  if (!detail) return <p className="text-xs text-muted-foreground">Loading...</p>;

  const headers = Object.entries(detail.headers ?? {});
  const body = typeof detail.payload === 'string' ? detail.payload : JSON.stringify(detail.payload, null, 2);
  return (
    <div className="space-y-2" data-attr="webhook-delivery-detail">
      <div>
        <div className="text-xs font-medium text-muted-foreground">Headers</div>
        {headers.length === 0 ? (
          <p className="text-xs text-muted-foreground">Talyn kept no headers for this request.</p>
        ) : (
          <dl className="mt-1 space-y-0.5 font-mono text-xs">
            {headers.map(([name, value]) => (
              <div key={name} className="flex gap-2">
                <dt className="text-muted-foreground">{name}:</dt>
                <dd className="break-all">{value}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
      <div>
        <div className="text-xs font-medium text-muted-foreground">Body</div>
        <pre className="mt-1 max-h-80 overflow-auto rounded bg-muted p-2 font-mono text-xs" data-testid="webhook-delivery-payload">
          {body}
        </pre>
      </div>
    </div>
  );
}

/**
 * The requests a webhook rule received. Each row opens to show the body and
 * the headers Talyn kept. Replay sends a stored request through the rule again.
 */
export function WebhookDeliveriesList(props: { ruleId: string } | { source: DeliverySource }) {
  const source = 'source' in props ? props.source : ruleDeliverySource(props.ruleId);
  const { deliveries, loading, error, hasMore, loadMore, reload } = useWebhookDeliveries(source);
  const [openId, setOpenId] = useState<string | null>(null);
  const [replaying, setReplaying] = useState<string | null>(null);

  const replay = async (delivery: InboundDeliverySummary) => {
    setReplaying(delivery.id);
    try {
      await source.replay(delivery.id);
      toast.success('Request sent again');
      reload();
    } catch (err) {
      captureAnalyticsException(err, { flow: 'webhook_replay' });
      toast.error('Could not replay', err instanceof Error ? err.message : undefined);
    } finally {
      setReplaying(null);
    }
  };

  if (error) return <p className="p-4 text-sm text-red-500">{error}</p>;
  if (loading && deliveries.length === 0) {
    return <p className="p-4 text-sm text-muted-foreground">Loading requests...</p>;
  }
  if (deliveries.length === 0) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        {source.empty ?? 'No requests yet. Send a POST request to the webhook URL to start this automation.'}
      </p>
    );
  }

  return (
    <div className="divide-y" data-attr="webhook-deliveries">
      {hasUnreplayedFailure(deliveries) && <ReplayFailedBar source={source} onReplayed={reload} />}
      {deliveries.map((delivery) => {
        const open = openId === delivery.id;
        const outcomeKey = delivery.outcome ?? 'waiting';
        return (
          <div key={delivery.id} className="px-4 py-3" data-attr="webhook-delivery-row">
            <div className="flex items-center gap-2 text-sm">
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
                aria-expanded={open}
                aria-label={`Request ${delivery.eventType} ${relative(delivery.receivedAt)}`}
                onClick={() => setOpenId(open ? null : delivery.id)}
              >
                {open ? <ChevronDown className="h-4 w-4 shrink-0" /> : <ChevronRight className="h-4 w-4 shrink-0" />}
                <Badge variant={outcomeVariant(delivery.outcome)}>{OUTCOME_LABELS[outcomeKey]}</Badge>
                <span className="truncate font-medium">{delivery.eventType}</span>
                {delivery.replayOf && <Badge variant="outline">Replay</Badge>}
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                  {delivery.attempts} {delivery.attempts === 1 ? 'attempt' : 'attempts'} · {formatBytes(delivery.payloadBytes)} ·{' '}
                  {relative(delivery.receivedAt)}
                </span>
              </button>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                disabled={replaying !== null}
                aria-label={`Replay request ${delivery.id}`}
                onClick={() => void replay(delivery)}
              >
                <RotateCcw className="mr-1 h-3.5 w-3.5" />
                Replay
              </Button>
            </div>
            {delivery.error && <p className="mt-1 text-xs text-red-500">{delivery.error}</p>}
            {open && (
              <div className="mt-2">
                <DeliveryDetail source={source} deliveryId={delivery.id} />
              </div>
            )}
          </div>
        );
      })}

      {hasMore && (
        <div className="p-3">
          <Button variant="outline" size="sm" onClick={loadMore} disabled={loading}>
            {loading ? 'Loading...' : 'Load more'}
          </Button>
        </div>
      )}
    </div>
  );
}
