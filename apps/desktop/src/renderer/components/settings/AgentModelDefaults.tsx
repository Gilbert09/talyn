import { useState } from 'react';
import {
  defaultFleetModelForAgent, fleetAgentForModel, fleetAgentLabel, isStoredFleetModelId, storedFleetModelForAgent,
  type FleetAgent,
} from '@talyn/shared';
import { api } from '../../lib/api';
import { useFleetModelCatalog } from '../../lib/fleetModelCatalog';
import { useWorkspaceStore } from '../../stores/workspace';
import { SettingRow, SettingsSection, SettingsSelect } from '../ui/settings';
import { SpaceSettingsNote, useSettingsWorkspaceId } from './SessionSettingsWorkspace';

export function AgentModelDefaults() {
  const workspaceId = useSettingsWorkspaceId();
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const antigravity = useWorkspaceStore((s) => s.features?.antigravity === true);
  const workspace = workspaces.find((item) => item.id === workspaceId);
  const { models } = useFleetModelCatalog();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const agents: FleetAgent[] = antigravity ? ['claude', 'codex', 'antigravity'] : ['claude', 'codex'];

  const save = async (agent: FleetAgent, model: string) => {
    if (!workspaceId || !workspace || saving) return;
    const fleetModels = { ...workspace.settings?.fleetModels, [agent]: model };
    const settings = { fleetModels,
      ...(isStoredFleetModelId(workspace.settings?.fleetModel) && fleetAgentForModel(workspace.settings.fleetModel) === agent
        ? { fleetModel: model } : {}),
    };
    setSaving(true);
    setError(null);
    try {
      await api.workspaces.update(workspaceId, { settings });
      const state = useWorkspaceStore.getState();
      state.setWorkspaces(state.workspaces.map((item) => item.id === workspaceId
        ? { ...item, settings: { ...item.settings, ...settings } } : item));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save the model.');
    } finally {
      setSaving(false);
    }
  };

  return <>
    <SpaceSettingsNote />
    <SettingsSection title="Default models" description="New sessions use the model saved for their provider in this workspace.">
      {agents.map((agent) => {
        const label = fleetAgentLabel(agent);
        const current = storedFleetModelForAgent(workspace?.settings, agent) ?? defaultFleetModelForAgent(agent);
        const options = models.filter((model) => fleetAgentForModel(model.id) === agent);
        return <SettingRow key={agent} label={label} description={`The model for new ${label} sessions.`}>
          <SettingsSelect value={current} disabled={saving || !workspace}
            aria-label={`${label} default model`} className="w-48"
            onChange={(event) => void save(agent, event.target.value)}>
            {!options.some((model) => model.id === current) && <option value={current}>{current}</option>}
            {options.map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
          </SettingsSelect>
        </SettingRow>;
      })}
    </SettingsSection>
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </>;
}
