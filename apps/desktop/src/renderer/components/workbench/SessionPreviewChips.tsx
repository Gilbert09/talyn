import { useState } from 'react';
import { ChevronDown, Laptop, Link2, Loader2 } from 'lucide-react';
import { focusPreviewPort, previewPortSource, type Workbench } from '@talyn/shared';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { usePreviewStatusStore, type PreviewPortState } from '../../stores/previewStatus';
import { useSessionPreview } from '../../hooks/useSessionPreview';
import { api } from '../../lib/api';
import { useWorkspaceStore } from '../../stores/workspace';
import { errorText, startCoderPreview } from '../../lib/coderPreview';
import { useWorkbenchStore } from '../../stores/workbenches';
import { toast } from '../../stores/toast';
import type { WorkbenchOps } from '../../lib/workbenchOps';
import { usePreviewActivity } from '../../hooks/usePreviewActivity';
import { coderAction, coderPreviewBridge } from '../../lib/coderPreview';

const NO_CONFIG = { ports: [], reasons: [], source: 'none' as const };

/**
 * The session's preview button. It opens one port: the one that starts, the
 * one the person opened last, or the main one. With more than one port, a menu
 * lists every port with its state and the file it came from.
 */
export function SessionPreviewChips({ workbench, ops }: { workbench: Workbench; ops: WorkbenchOps }) {
  const { config, ports, busy, openPreview, status } = useSessionPreview(workbench);
  const picked = usePreviewStatusStore((s) => s.picked[workbench.id] ?? null);
  const activity = usePreviewActivity(workbench, config);
  const shareable = useWorkspaceStore((s) => Boolean(s.features?.previewLinks));
  const [sharing, setSharing] = useState<number | null>(null);
  const copyShareLink = async (port: number) => {
    setSharing(port);
    try {
      const link = await api.workbenches.previewLink(workbench.id, port);
      await navigator.clipboard.writeText(link.url);
      toast.success('Share link copied', 'It opens this app in any browser. It works once, for 10 minutes.');
    } catch (error) {
      toast.error('Could not copy the share link', error instanceof Error ? error.message : undefined);
    } finally {
      setSharing(null);
    }
  };
  const startCoder = async () => {
    if (!config || activity.status === 'starting') return;
    useWorkbenchStore.getState().setTerminalTab('run');
    useWorkbenchStore.getState().setTerminalOpen(true);
    if (activity.status === 'failed') return;
    try {
      if (activity.status === 'running') await coderAction(workbench.id, () => coderPreviewBridge().open(workbench.id));
      else await startCoderPreview(workbench, config);
    }
    catch (error) { toast.error('Could not start the Coder preview', errorText(error)); }
  };
  if (config?.target === 'coder') return (
    <button
      type="button"
      className="app-region-no-drag inline-flex !max-w-[15rem] shrink-0 items-center gap-1.5 rounded border bg-background px-2 py-0.5 text-xs text-foreground hover:bg-accent disabled:opacity-50"
      disabled={activity.status === 'starting' || Boolean(ops.unavailable)}
      onClick={() => void startCoder()}
      title={ops.unavailable ?? activity.label}
    >
      {activity.status === 'starting' && <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden />}
      {activity.status === 'running' && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" aria-hidden />}
      {activity.status === 'failed' && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-destructive" aria-hidden />}
      <span className="truncate">{activity.status === 'starting' ? `${activity.label}…` : activity.status === 'running' ? 'Coder preview' : activity.status === 'failed' ? 'Coder preview failed' : 'Preview in Coder'}</span>
    </button>
  );
  const focus = focusPreviewPort(ports, (port) => status(port), picked);
  if (!focus) return null;
  const nameOf = (port: number, label?: string) => `${shareable ? `preview :${port}` : `localhost:${port}`}${label ? ` (${label})` : ''}`;
  const chipText = (port: number, label?: string) => {
    const state = activity.portPhase(port);
    const name = nameOf(port, label);
    return state === 'live' ? name : state === 'starting' ? `Starting ${name}…`
      : activity.portStatus(port).status === 'failed' ? `Preview failed :${port}` : `Open ${name}`;
  };
  const { port, label } = focus;
  const state = activity.portPhase(port);
  const portActivity = activity.portStatus(port);
  const others = ports.filter((item) => item.port !== port);
  const otherLive = others.some((item) => activity.portPhase(item.port) === 'live');
  return (
    <span className="inline-flex !max-w-none shrink-0 items-center gap-0.5" data-attr="session-preview">
      <span className="inline-flex shrink-0 items-stretch">
        <button
          type="button"
          className={`app-region-no-drag inline-flex max-w-[15rem] shrink-0 items-center gap-1.5 border bg-background px-2 py-0.5 text-xs text-foreground hover:bg-accent disabled:opacity-50 ${others.length ? 'rounded-l' : 'rounded'}`}
          disabled={(busy && state !== 'starting') || Boolean(ops.unavailable)}
          onClick={() => void openPreview(port, ops)}
          data-attr="session-preview-chip"
          data-state={state ?? (portActivity.status === 'failed' ? 'failed' : 'stopped')}
          title={`${portActivity.label || chipText(port, label)}. ${previewPortSource(config ?? NO_CONFIG, port)}`}
        >
          <PortDot state={state} failed={portActivity.status === 'failed'} />
          <span className="truncate">{chipText(port, label)}</span>
        </button>
        {others.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="app-region-no-drag relative inline-flex shrink-0 items-center gap-0.5 rounded-r border border-l-0 bg-background px-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                disabled={Boolean(ops.unavailable)}
                data-attr="session-preview-ports"
                title={`This repository has ${ports.length} preview ports. Choose one.`}
                aria-label={`Choose a preview port (${ports.length} ports)`}
              >
                <span className="tabular-nums">{ports.length}</span>
                <ChevronDown className="h-3 w-3" aria-hidden />
                {otherLive && <span className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden />}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-72">
              <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                Preview ports. Each port is a separate app in the sandbox.
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              {ports.map((item) => {
                const itemState = activity.portPhase(item.port);
                const failed = activity.portStatus(item.port).status === 'failed';
                return (
                  <DropdownMenuItem
                    key={item.port}
                    disabled={busy && itemState !== 'starting'}
                    onSelect={() => void openPreview(item.port, ops)}
                    data-attr="session-preview-port"
                    className="items-start gap-2"
                  >
                    <span className="mt-1 flex w-3 shrink-0 justify-center"><PortDot state={itemState} failed={failed} /></span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate font-medium">{item.label ?? `Port ${item.port}`}</span>
                        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">:{item.port}</span>
                        {item.primary && <span className="shrink-0 rounded bg-muted px-1 text-[10px] text-muted-foreground">main</span>}
                        <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
                          {itemState === 'live' ? 'Running' : itemState === 'starting' ? 'Starting…' : failed ? 'Failed' : 'Open'}
                        </span>
                      </span>
                      <span className="block text-[11px] text-muted-foreground">{previewPortSource(config ?? NO_CONFIG, item.port)}</span>
                    </span>
                  </DropdownMenuItem>
                );
              })}
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-[11px] font-normal text-muted-foreground">
                To change the ports, set [preview] ports in .talyn/settings.toml.
              </DropdownMenuLabel>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </span>
      {shareable && state === 'live' && (
        <button
          type="button"
          className="app-region-no-drag shrink-0 rounded border bg-background p-1 text-foreground hover:bg-accent disabled:opacity-50"
          disabled={busy || Boolean(ops.unavailable)}
          onClick={() => void openPreview(port, ops, { via: 'localhost' })}
          data-attr="session-preview-localhost"
          title={`Open on localhost:${port} instead. This takes a local port.`}
          aria-label={`Open port ${port} on localhost`}
        >
          <Laptop className="h-3 w-3" aria-hidden />
        </button>
      )}
      {shareable && state === 'live' && (
        <button
          type="button"
          className="app-region-no-drag shrink-0 rounded border bg-background p-1 text-foreground hover:bg-accent disabled:opacity-50"
          disabled={sharing !== null || Boolean(ops.unavailable)}
          onClick={() => void copyShareLink(port)}
          data-attr="session-preview-share"
          title="Copy a link that opens this app in any browser. It works once, for 10 minutes."
          aria-label={`Copy a share link for port ${port}`}
        >
          {sharing === port ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : <Link2 className="h-3 w-3" aria-hidden />}
        </button>
      )}
    </span>
  );
}

function PortDot({ state, failed }: { state: PreviewPortState | null; failed: boolean }) {
  if (state === 'live') return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" aria-hidden />;
  if (state === 'starting') return <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden />;
  if (failed) return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-destructive" aria-hidden />;
  return null;
}
