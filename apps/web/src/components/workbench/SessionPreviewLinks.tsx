import { useRef, useState } from 'react';
import { ChevronDown, Loader2 } from 'lucide-react';
import { focusPreviewPort, previewPortSource, type Workbench } from '@talyn/shared';
import { api } from '../../lib/api';
import { previewPortAnswers } from '../../lib/previewProbe';
import type { WorkbenchOps } from '../../lib/workbenchOps';
import { toast } from '../../stores/toast';
import { useWorkbenchStore } from '../../stores/workbenches';
import { previewKey, usePreviewStatusStore } from '../../stores/previewStatus';
import { usePreviewActivity, type PreviewActivity } from '../../hooks/usePreviewActivity';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';

const PROBE_EVERY_MS = 1500;
/** A first run installs dependencies before the dev server starts. */
const START_TIMEOUT_MS = 10 * 60_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const runScriptRunning = (workbenchId: string) =>
  useWorkbenchStore.getState().scriptOutput[workbenchId]?.run?.running ?? false;

async function waitForPort(workbenchId: string, port: number): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  // The run script's "running" state arrives over the WebSocket after the start call.
  const graceUntil = Date.now() + 10_000;
  for (;;) {
    if (await previewPortAnswers(workbenchId, port)) return;
    if (Date.now() > graceUntil && !runScriptRunning(workbenchId)) {
      throw new Error('The run script stopped before the app answered. See the Run tab.');
    }
    if (Date.now() > deadline) throw new Error(`Nothing answered on port ${port} after 10 minutes. See the Run tab.`);
    await sleep(PROBE_EVERY_MS);
  }
}

/** Writes a short note into the new tab while the app starts. */
function showWaiting(tab: Window, port: number): void {
  try {
    tab.document.title = 'Starting the preview…';
    tab.document.body.style.font = '15px system-ui, sans-serif';
    tab.document.body.style.padding = '2rem';
    tab.document.body.textContent = `Starting the app on port ${port}. This tab opens it when it answers.`;
  } catch {
    // The tab is no longer ours to write to.
  }
}

/**
 * The "Open preview" button for a sandbox session. It opens one port: the one
 * that starts, the one the person opened last, or the main one. With more than
 * one port, a menu lists every port with its state and its source. The web app has
 * no local forward, so each opens the port on its hosted preview host
 * (`POST /workbenches/:id/ports/:port/ticket`). Hidden when the deployment has
 * no preview domain. Coder previews are desktop only.
 */
export function SessionPreviewLinks({ workbench, ops }: { workbench: Workbench; ops: WorkbenchOps }) {
  const { config, ports, portStatus } = usePreviewActivity(workbench);
  const statusMap = usePreviewStatusStore((s) => s.ports);
  const picked = usePreviewStatusStore((s) => s.picked[workbench.id] ?? null);
  const busy = useRef(false);
  const [opening, setOpening] = useState(false);
  if (!config || config.target === 'coder' || config.target === 'off') return null;

  const open = async (port: number) => {
    if (busy.current || ops.unavailable) return;
    // Open the tab now, while the click still allows a pop-up.
    const tab = window.open('about:blank', '_blank');
    if (!tab) {
      toast.error('Could not open the preview', 'Allow pop-ups for Talyn, then try again.');
      return;
    }
    tab.opener = null;
    busy.current = true;
    setOpening(true);
    usePreviewStatusStore.getState().pick(workbench.id, port);
    usePreviewStatusStore.getState().set(workbench.id, port, 'starting');
    try {
      if (!runScriptRunning(workbench.id)) {
        // Show the install and the dev server coming up.
        useWorkbenchStore.getState().setTerminalTab('run');
        useWorkbenchStore.getState().setTerminalOpen(true);
        showWaiting(tab, port);
        await ops.runScript('run');
      }
      await waitForPort(workbench.id, port);
      usePreviewStatusStore.getState().set(workbench.id, port, 'live');
      const link = await api.workbenches.previewLink(workbench.id, port);
      if (tab.closed) return;
      tab.location.replace(link.url);
    } catch (error) {
      usePreviewStatusStore.getState().set(workbench.id, port, null);
      tab.close();
      toast.error('Could not open the preview', error instanceof Error ? error.message : undefined);
    } finally {
      busy.current = false;
      setOpening(false);
    }
  };

  const focus = focusPreviewPort(ports, (port) => statusMap[previewKey(workbench.id, port)] ?? null, picked);
  if (!focus) return null;
  const { port, label } = focus;
  const status = portStatus(port);
  const others = ports.filter((item) => item.port !== port);
  const otherLive = others.some((item) => portStatus(item.port).status === 'running');
  return (
    <span className="inline-flex shrink-0 items-stretch" data-attr="session-preview">
      <button
        type="button"
        className={`inline-flex !max-w-[15rem] shrink-0 items-center gap-1.5 border bg-background px-2 py-0.5 text-xs text-foreground hover:bg-accent disabled:opacity-50 ${others.length ? 'rounded-l' : 'rounded'}`}
        disabled={opening || Boolean(ops.unavailable)}
        onClick={() => void open(port)}
        data-attr="session-preview-link"
        title={`${status.label}. ${previewPortSource(config, port)}`}
      >
        <StatusDot status={status.status} />
        <span className="truncate">
          {status.status === 'starting' ? `Starting port ${port}…`
            : status.status === 'failed' ? `Preview failed :${port}`
              : `Open preview${others.length || label ? ` (${label ?? port})` : ''}`}
        </span>
      </button>
      {others.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="relative inline-flex shrink-0 items-center gap-0.5 rounded-r border border-l-0 bg-background px-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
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
              const itemStatus = portStatus(item.port).status;
              return (
                <DropdownMenuItem
                  key={item.port}
                  disabled={opening}
                  onSelect={() => void open(item.port)}
                  data-attr="session-preview-port"
                  className="items-start gap-2"
                >
                  <span className="mt-1 flex w-3 shrink-0 justify-center"><StatusDot status={itemStatus} /></span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate font-medium">{item.label ?? `Port ${item.port}`}</span>
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">:{item.port}</span>
                      {item.primary && <span className="shrink-0 rounded bg-muted px-1 text-[10px] text-muted-foreground">main</span>}
                      <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
                        {itemStatus === 'running' ? 'Running' : itemStatus === 'starting' ? 'Starting…' : itemStatus === 'failed' ? 'Failed' : 'Open'}
                      </span>
                    </span>
                    <span className="block text-[11px] text-muted-foreground">{previewPortSource(config, item.port)}</span>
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
  );
}

function StatusDot({ status }: { status: PreviewActivity['status'] }) {
  if (status === 'starting') return <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden />;
  if (status === 'running') return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" aria-hidden />;
  if (status === 'failed') return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-destructive" aria-hidden />;
  return null;
}
