import { workspaces } from '@talyn/client/native';
import {
  defaultFleetModelForAgent, fleetAgentForModel, isStoredFleetModelId, storedFleetModelForAgent,
  type FleetAgent, type Workspace, type WorkspaceSettings,
} from '@talyn/shared';
import { useState } from 'react';
import { Alert } from 'react-native';

import { AppText, Group, Row, type SheetRequest } from '../../components/UI';
import { errorMessage } from '../../lib/errors';
import { useFeatures } from '../../lib/features';
import { useFleetModelCatalog } from '../../lib/fleetModelCatalog';
import { agentLabel, modelLabel } from '../../lib/models';

export function AgentModelDefaults({ workspace, refresh, offline, openSheet }: {
  workspace: Workspace; refresh(): Promise<unknown>; offline: boolean; openSheet(request: SheetRequest): void;
}) {
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<WorkspaceSettings['fleetModels']>();
  const { models } = useFleetModelCatalog();
  const antigravity = useFeatures()?.antigravity === true;
  const agents: FleetAgent[] = antigravity ? ['claude', 'codex', 'antigravity'] : ['claude', 'codex'];
  const settings = { ...workspace.settings, ...(pending ? { fleetModels: pending } : {}) };

  const save = async (agent: FleetAgent, model: string) => {
    if (saving || offline) return;
    const fleetModels = { ...settings.fleetModels, [agent]: model };
    const patch = { fleetModels,
      ...(isStoredFleetModelId(settings.fleetModel) && fleetAgentForModel(settings.fleetModel) === agent
        ? { fleetModel: model } : {}),
    };
    setPending(fleetModels);
    setSaving(true);
    try {
      await workspaces.update(workspace.id, { settings: patch });
      await refresh();
    } catch (error) {
      Alert.alert('Could not save the model', errorMessage(error, 'Please try again.'));
    } finally {
      setPending(undefined);
      setSaving(false);
    }
  };

  return <Group title="Default models" footer="New sessions use the model saved for their provider in this workspace.">
    {agents.map((agent, index) => {
      const label = agentLabel(agent);
      const current = storedFleetModelForAgent(settings, agent) ?? defaultFleetModelForAgent(agent);
      return <Row key={agent} title={`${label} model`} chevron disabled={saving || offline}
        divider={index < agents.length - 1}
        accessibilityLabel={`${label} default model. ${modelLabel(current, agent)}.`}
        trailing={<AppText variant="meta" tone="muted">{modelLabel(current, agent)}</AppText>}
        onPress={() => openSheet({ title: `${label} model`, message: `The model for new ${label} sessions.`,
          actions: models.filter((model) => fleetAgentForModel(model.id) === agent).map((model) => ({
            label: model.label, selected: model.id === current,
            onPress: () => { void save(agent, model.id); },
          })) })} />;
    })}
  </Group>;
}
