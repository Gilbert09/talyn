import { useState } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { fleetAgentLabel, resolveFleetAgentOrder, type FleetAgent } from '@talyn/shared';
import { api } from '../../lib/api';
import { useWorkspaceStore } from '../../stores/workspace';
import { Button } from '../ui/button';

export function FleetAgentOrder() {
  const workspaceId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const antigravity = useWorkspaceStore((s) => s.features?.antigravity === true);
  const workspace = workspaces.find((item) => item.id === workspaceId);
  const order = resolveFleetAgentOrder(workspace?.settings?.fleetAgentOrder);
  const visible = order.filter((agent) => agent !== 'antigravity' || antigravity);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const move = async (agent: FleetAgent, direction: -1 | 1) => {
    if (!workspaceId || saving) return;
    const adjacent = visible[visible.indexOf(agent) + direction];
    if (!adjacent) return;
    const next = [...order];
    const from = next.indexOf(agent);
    const to = next.indexOf(adjacent);
    [next[from], next[to]] = [next[to], next[from]];
    setSaving(true);
    setError(null);
    try {
      await api.workspaces.update(workspaceId, { settings: { fleetAgentOrder: next } });
      const state = useWorkspaceStore.getState();
      state.setWorkspaces(state.workspaces.map((item) => item.id === workspaceId
        ? { ...item, settings: { ...item.settings, fleetAgentOrder: next } } : item));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save the agent order.');
    } finally {
      setSaving(false);
    }
  };

  return <div className="space-y-2 px-3 py-2 text-[13px]">
    <div>Agent fallback order</div>
    <p className="text-xs text-muted-foreground">
      When an agent reaches its usage limit, Talyn tries other agents in this order.
      Unavailable agents are skipped. Account order within each agent stays the same.
    </p>
    <ol aria-label="Agent fallback order" className="space-y-1">
      {visible.map((agent, index) => <li key={agent} className="flex items-center justify-between gap-3">
        <span>{index + 1}. {fleetAgentLabel(agent)}</span>
        <div className="flex gap-1">
          <Button variant="ghost" size="icon" aria-label={`Move ${fleetAgentLabel(agent)} up`}
            disabled={saving || !workspaceId || index === 0} onClick={() => void move(agent, -1)}>
            <ArrowUp className="h-4 w-4" />
          </Button>
          <Button variant="ghost" size="icon" aria-label={`Move ${fleetAgentLabel(agent)} down`}
            disabled={saving || !workspaceId || index === visible.length - 1} onClick={() => void move(agent, 1)}>
            <ArrowDown className="h-4 w-4" />
          </Button>
        </div>
      </li>)}
    </ol>
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </div>;
}
