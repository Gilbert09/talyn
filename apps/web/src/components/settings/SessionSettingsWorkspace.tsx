import type { Workspace } from '@talyn/shared';
import { useActiveSpace } from '../../lib/spaces';
import { useWorkspaceStore } from '../../stores/workspace';
import type { SpaceRef } from '../../stores/spaces';

/**
 * The workspace whose session settings this page edits. A space session runs
 * in my home workspace for the team, so in a space that is the one, when it
 * is mine. Else the current workspace.
 */
export function sessionSettingsWorkspaceId(
  space: Pick<SpaceRef, 'team'> | null,
  workspaces: Pick<Workspace, 'id'>[],
  currentWorkspaceId: string | null,
): string | null {
  const home = space?.team.homeWorkspaceId;
  return home && workspaces.some((w) => w.id === home) ? home : currentWorkspaceId;
}

export function useSettingsWorkspaceId(): string | null {
  const space = useActiveSpace();
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const currentWorkspaceId = useWorkspaceStore((s) => s.currentWorkspaceId);
  return sessionSettingsWorkspaceId(space, workspaces, currentWorkspaceId);
}

/** In a space: one line that names the workspace these settings belong to. */
export function SpaceSettingsNote() {
  const space = useActiveSpace();
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const workspace = space ? workspaces.find((w) => w.id === space.team.homeWorkspaceId) : undefined;
  if (!space || !workspace) return null;
  return (
    <p className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" data-attr="sessions-settings-space-note">
      Sessions you start in {space.space.name} use the settings of {workspace.name}.
    </p>
  );
}

